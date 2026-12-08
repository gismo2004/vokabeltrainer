"""English text-to-speech through an OpenAI-compatible speech endpoint (Kokoro).

Audio is generated once per text and voice and kept on disk.
"""

import hashlib
import logging
import queue
import threading
from pathlib import Path

import httpx

log = logging.getLogger(__name__)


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
        """Changes with voice and speed; part of the audio URL so browsers
        never keep playing a recording made with old settings."""
        return hashlib.sha1(f"{self.voice}|{self.speed}".encode()).hexdigest()[:10]

    def path_for(self, text: str) -> Path:
        key = hashlib.sha1(f"{self.voice}|{self.speed}|{text}".encode()).hexdigest()
        return self.cache_dir / f"{key}.mp3"

    def _lock(self, key: str) -> threading.Lock:
        with self._locks_guard:
            return self._locks.setdefault(key, threading.Lock())

    def get(self, text: str) -> Path | None:
        """Return the cached mp3 for text, generating it if needed."""
        if not self.enabled or not text:
            return None
        path = self.path_for(text)
        if path.exists():
            return path
        with self._lock(path.name):
            if path.exists():
                return path
            try:
                r = httpx.post(
                    f"{self.url}/v1/audio/speech",
                    json={
                        "model": "kokoro",
                        "input": text,
                        "voice": self.voice,
                        "speed": self.speed,
                        "response_format": "mp3",
                        "stream": False,
                    },
                    timeout=60,
                )
                r.raise_for_status()
            except httpx.HTTPError as e:
                log.warning("TTS failed for %r: %s", text, e)
                return None
            tmp = path.with_suffix(".part")
            tmp.write_bytes(r.content)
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

    def _worker(self) -> None:
        while True:
            text = self._queue.get()
            try:
                self.get(text)
            except Exception:  # keep the worker alive
                log.exception("prefetch failed")
