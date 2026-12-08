"""English text-to-speech through Kokoro-FastAPI.

Kokoro speaks isolated short words badly (a stray "the" or "it's", "purple"
as "purpled"). So each word is spoken at the end of a carrier sentence,
"The next word is: <word>.", and cut out again using Kokoro's word
timestamps. Measured with Whisper on 34 words: 34/34 clean with af_heart this
way, 26/34 for bf_emma spoken alone.

Audio is generated once per text and setting and kept on disk as WAV.
"""

import array
import base64
import hashlib
import io
import logging
import queue
import re
import threading
import time
import wave
from pathlib import Path

import httpx

log = logging.getLogger(__name__)

CARRIER = "The next word is: "
# Bump when the way audio is made changes, so cached files and browser
# caches are replaced.
METHOD = "carrier-1"
LEAD = 0.05  # seconds kept before the word
TAIL = 0.15  # seconds kept after it
FADE = 0.03  # fade in/out against clicks


def cut_word(wav: bytes, timestamps: list[dict]) -> bytes:
    """Keep only what follows the carrier's colon, with a short margin."""
    colon = next(i for i, t in enumerate(timestamps) if t["word"] == ":")
    words = [t for t in timestamps[colon + 1 :] if re.search(r"\w", t["word"])]
    if not words:
        raise ValueError("no word after the carrier")
    with wave.open(io.BytesIO(wav)) as w:
        # Kokoro's WAV header carries a streaming placeholder length, so only
        # the format is taken over, not the frame count.
        channels, width, rate = w.getnchannels(), w.getsampwidth(), w.getframerate()
        samples = array.array("h", w.readframes(w.getnframes()))
    start = max(0, int((words[0]["start_time"] - LEAD) * rate))
    end = min(len(samples), int((words[-1]["end_time"] + TAIL) * rate))
    part = samples[start:end]
    fade = min(int(FADE * rate), len(part) // 2)
    for i in range(fade):
        f = i / fade
        part[i] = int(part[i] * f)
        part[-1 - i] = int(part[-1 - i] * f)
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(width)
        w.setframerate(rate)
        w.writeframes(part.tobytes())
    return out.getvalue()


class Speech:
    def __init__(self, url: str, voice: str, speed: float, cache_dir: Path):
        self.url = url.rstrip("/") if url else ""
        self.voice = voice
        self.speed = speed
        self.cache_dir = cache_dir
        cache_dir.mkdir(parents=True, exist_ok=True)
        self._locks: dict[str, threading.Lock] = {}
        self._locks_guard = threading.Lock()
        self._queue: queue.Queue[str] = queue.Queue()
        if self.url:
            threading.Thread(target=self._worker, daemon=True, name="tts-prefetch").start()

    @property
    def enabled(self) -> bool:
        return bool(self.url)

    @property
    def version(self) -> str:
        """Changes with voice, speed and method; part of the audio URL so
        browsers never keep playing a recording made with old settings."""
        return hashlib.sha1(f"{self.voice}|{self.speed}|{METHOD}".encode()).hexdigest()[:10]

    def path_for(self, text: str) -> Path:
        key = hashlib.sha1(f"{self.voice}|{self.speed}|{METHOD}|{text}".encode()).hexdigest()
        return self.cache_dir / f"{key}.wav"

    def _lock(self, key: str) -> threading.Lock:
        with self._locks_guard:
            return self._locks.setdefault(key, threading.Lock())

    def _synthesize(self, text: str) -> bytes:
        sentence = CARRIER + text
        if not sentence.rstrip().endswith((".", "?", "!")):
            sentence += "."
        r = httpx.post(
            f"{self.url}/dev/captioned_speech",
            json={
                "model": "kokoro",
                "input": sentence,
                "voice": self.voice,
                "speed": self.speed,
                "response_format": "wav",
                "stream": False,
                "return_timestamps": True,
            },
            timeout=60,
        )
        r.raise_for_status()
        body = r.json()
        return cut_word(base64.b64decode(body["audio"]), body["timestamps"])

    def get(self, text: str) -> Path | None:
        """Return the cached recording for text, generating it if needed."""
        if not self.enabled or not text:
            return None
        path = self.path_for(text)
        if path.exists():
            return path
        with self._lock(path.name):
            if path.exists():
                return path
            try:
                audio = self._synthesize(text)
            except (httpx.HTTPError, KeyError, StopIteration, ValueError, wave.Error) as e:
                log.warning("TTS failed for %r: %s", text, e)
                return None
            tmp = path.with_suffix(".part")
            tmp.write_bytes(audio)
            tmp.replace(path)
            return path

    def prune(self, texts: list[str]) -> int:
        """Delete cached files not needed for texts; return how many."""
        keep = {self.path_for(t).name for t in texts}
        removed = 0
        for f in self.cache_dir.glob("*"):
            if f.name not in keep:
                f.unlink(missing_ok=True)
                removed += 1
        return removed

    def prefetch(self, texts: list[str]) -> None:
        for t in texts:
            if self.enabled and t and not self.path_for(t).exists():
                self._queue.put(t)

    def _ready(self) -> bool:
        try:
            return httpx.get(f"{self.url}/v1/audio/voices", timeout=10).is_success
        except httpx.HTTPError:
            return False

    def _worker(self) -> None:
        while True:
            text = self._queue.get()
            # Kokoro starts slower than the app (sidecar): wait for it instead
            # of giving up on everything queued at startup.
            while not self._ready():
                time.sleep(5)
            try:
                self.get(text)
            except Exception:  # keep the worker alive
                log.exception("prefetch failed")
