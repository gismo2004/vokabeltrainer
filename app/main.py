"""Vokabeltrainer: web API and static frontend."""

import logging
import os
import random
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import checking, spelling, wordlist
from .db import Database
from .tts import Speech

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

DATA_DIR = Path(os.environ.get("DATA_DIR", "./data"))
MAX_UPLOAD = 2 * 1024 * 1024
# Leitner boxes 1-5: a word in box 1 comes up 16x as often as one in box 5.
BOX_WEIGHT = {1: 16, 2: 8, 3: 4, 4: 2, 5: 1}
DIRECTIONS = ("de_en", "en_de")

db = Database(DATA_DIR / "vokabeln.db")
speech = Speech(
    url=os.environ.get("TTS_URL", ""),
    voice=os.environ.get("TTS_VOICE", "af_heart"),
    speed=float(os.environ.get("TTS_SPEED", "1.0")),
    cache_dir=DATA_DIR / "audio",
)


def _all_speech_texts() -> list[str]:
    return [checking.speech_text(r["en"]) for r in db.query("SELECT en FROM words")]


def refresh_audio():
    """Drop cached audio no word needs any more (deleted words, an old voice
    or speed) and generate what is missing in the background."""
    texts = _all_speech_texts()
    removed = speech.prune(texts)
    if removed:
        logging.getLogger(__name__).info("removed %d unused audio files", removed)
    speech.prefetch(texts)


@asynccontextmanager
async def lifespan(_app):
    refresh_audio()
    yield


app = FastAPI(title="Vokabeltrainer", docs_url=None, redoc_url=None, lifespan=lifespan)


@app.get("/healthz")
def healthz():
    db.one("SELECT 1")
    return {"ok": True}


@app.get("/api/config")
def config():
    return {"tts": speech.enabled, "spelling": spelling.enabled(), "audio_version": speech.version}


# --- learners -------------------------------------------------------------


class LearnerIn(BaseModel):
    name: str = Field(min_length=1, max_length=40)


@app.get("/api/learners")
def learners():
    return [dict(r) for r in db.query("SELECT id, name FROM learners ORDER BY name")]


@app.post("/api/learners")
def add_learner(body: LearnerIn):
    name = body.name.strip()
    if not name:
        raise HTTPException(400, "Name fehlt.")
    with db.tx() as c:
        row = c.execute("SELECT id FROM learners WHERE name = ?", (name,)).fetchone()
        lid = row["id"] if row else c.execute("INSERT INTO learners(name) VALUES (?)", (name,)).lastrowid
    return {"id": lid, "name": name}


# --- lessons --------------------------------------------------------------


@app.get("/api/lessons")
def lessons():
    rows = db.query(
        """SELECT l.id, l.name, l.created_at, COUNT(w.id) AS words
           FROM lessons l LEFT JOIN words w ON w.lesson_id = l.id
           GROUP BY l.id ORDER BY l.created_at DESC, l.id DESC"""
    )
    return [dict(r) for r in rows]


@app.post("/api/lessons/read")
async def read_file(file: UploadFile = File(...), order: str = Form("en_de")):
    """Read an uploaded word list for the editor; nothing is saved yet."""
    data = await file.read(MAX_UPLOAD + 1)
    if len(data) > MAX_UPLOAD:
        raise HTTPException(413, "Die Datei ist zu groß (max. 2 MB).")
    if order not in DIRECTIONS:
        raise HTTPException(400, "Unbekannte Spaltenreihenfolge.")
    try:
        words, skipped = wordlist.parse(data, file.filename or "", order)
    except wordlist.WordListError as e:
        raise HTTPException(400, str(e)) from e
    return {
        "name": Path(file.filename or "Lektion").stem,
        "words": [{"en": en, "de": de} for en, de in words],
        "skipped": skipped,
    }


class WordIn(BaseModel):
    en: str = Field(max_length=200)
    de: str = Field(max_length=200)


class SpellIn(BaseModel):
    words: list[WordIn] = Field(max_length=2000)


@app.post("/api/spellcheck")
def spellcheck(body: SpellIn):
    """Unknown words per row and field, with suggestions."""
    return [
        {"en": spelling.check_field(w.en, "en"), "de": spelling.check_field(w.de, "de")}
        for w in body.words
    ]


class LessonIn(BaseModel):
    id: int | None = None
    name: str = Field(min_length=1, max_length=80)
    words: list[WordIn] = Field(max_length=2000)


@app.post("/api/lessons")
def save_lesson(body: LessonIn):
    name = body.name.strip()
    if not name:
        raise HTTPException(400, "Die Lektion braucht einen Namen.")
    words, seen = [], set()
    for w in body.words:
        pair = (w.en.strip(), w.de.strip())
        if all(pair) and pair not in seen:
            seen.add(pair)
            words.append(pair)
    if not words:
        raise HTTPException(400, "Die Lektion enthält keine vollständige Zeile.")
    try:
        result = db.save_lesson(body.id, name, words)
    except ValueError as e:
        raise HTTPException(409, f"Es gibt schon eine Lektion „{name}“.") from e
    except LookupError as e:
        raise HTTPException(404, "Lektion nicht gefunden.") from e
    speech.prefetch([checking.speech_text(en) for en, _ in words])
    return {**result, "name": name}


@app.delete("/api/lessons/{lesson_id}")
def delete_lesson(lesson_id: int):
    with db.tx() as c:
        c.execute("DELETE FROM lessons WHERE id = ?", (lesson_id,))
    return {"ok": True}


@app.get("/api/lessons/{lesson_id}/words")
def lesson_words(lesson_id: int):
    """Words as stored (with | and brackets), plus a display form."""
    rows = db.query("SELECT id, en, de FROM words WHERE lesson_id = ? ORDER BY position", (lesson_id,))
    return [
        {
            "id": r["id"],
            "en": r["en"],
            "de": r["de"],
            "en_display": checking.display(r["en"]),
            "de_display": checking.display(r["de"]),
        }
        for r in rows
    ]


# --- practice -------------------------------------------------------------


def _lesson_ids(lessons_param: str) -> list[int]:
    try:
        ids = [int(x) for x in lessons_param.split(",") if x.strip()]
    except ValueError as e:
        raise HTTPException(400, "Ungültige Lektionen.") from e
    if not ids:
        raise HTTPException(400, "Bitte mindestens eine Lektion wählen.")
    return ids


def _int_list(param: str) -> set[int]:
    try:
        return {int(x) for x in param.split(",") if x.strip()}
    except ValueError as e:
        raise HTTPException(400, "Ungültige Liste.") from e


def _pairs(param: str) -> set[tuple[int, str]]:
    """'12:de_en,15:en_de' -> {(12, 'de_en'), (15, 'en_de')}"""
    out = set()
    for item in param.split(","):
        if not item.strip():
            continue
        wid, _, direction = item.partition(":")
        if direction not in DIRECTIONS or not wid.isdigit():
            raise HTTPException(400, "Ungültige Wortliste.")
        out.add((int(wid), direction))
    return out


@app.get("/api/next")
def next_word(
    learner: int,
    lessons: str,
    mode: str = "random",
    exclude: str = "",
    last: int | None = None,
    only: str = "",
):
    """Pick the next word, weighted towards low Leitner boxes.

    exclude: word ids already asked in this round (skipped while others remain),
    last: the word just asked (never twice in a row if avoidable),
    only: "id:direction" pairs to restrict the round to (repeat the mistakes).
    """
    if mode not in (*DIRECTIONS, "random"):
        raise HTTPException(400, "Unbekannter Modus.")
    ids = _lesson_ids(lessons)
    marks = ",".join("?" * len(ids))
    words = db.query(f"SELECT id, en, de FROM words WHERE lesson_id IN ({marks})", ids)
    if not words:
        raise HTTPException(404, "Die gewählten Lektionen enthalten keine Vokabeln.")
    boxes = {
        (r["word_id"], r["direction"]): r["box"]
        for r in db.query(
            f"""SELECT p.word_id, p.direction, p.box FROM progress p
                JOIN words w ON w.id = p.word_id
                WHERE p.learner_id = ? AND w.lesson_id IN ({marks})""",
            [learner, *ids],
        )
    }
    if only:
        wanted = _pairs(only)
        pool = [(w, d) for w in words for d in DIRECTIONS if (w["id"], d) in wanted]
    else:
        directions = DIRECTIONS if mode == "random" else (mode,)
        pool = [(w, d) for w in words for d in directions]
    if not pool:
        raise HTTPException(404, "Keine passenden Vokabeln gefunden.")
    skip = _int_list(exclude)
    fresh = [(w, d) for w, d in pool if w["id"] not in skip]
    pool = fresh or pool
    if last is not None and len({w["id"] for w, _ in pool}) > 1:
        pool = [(w, d) for w, d in pool if w["id"] != last]
    weights = [BOX_WEIGHT[boxes.get((w["id"], d), 1)] for w, d in pool]
    word, direction = random.choices(pool, weights=weights)[0]
    prompt_field = word["de"] if direction == "de_en" else word["en"]
    return {
        "word_id": word["id"],
        "direction": direction,
        "prompt": checking.display(prompt_field),
        "box": boxes.get((word["id"], direction), 1),
    }


class AnswerIn(BaseModel):
    learner: int
    word_id: int
    direction: str
    answer: str = Field(max_length=200)


@app.post("/api/answer")
def answer(body: AnswerIn):
    if body.direction not in DIRECTIONS:
        raise HTTPException(400, "Unbekannte Richtung.")
    word = db.one("SELECT en, de FROM words WHERE id = ?", (body.word_id,))
    if word is None:
        raise HTTPException(404, "Vokabel nicht gefunden.")
    expected, lang = (word["en"], "en") if body.direction == "de_en" else (word["de"], "de")
    result, hint = checking.check(body.answer, expected, lang)
    with db.tx() as c:
        c.execute(
            """INSERT OR IGNORE INTO progress(learner_id, word_id, direction)
               VALUES (?, ?, ?)""",
            (body.learner, body.word_id, body.direction),
        )
        if result == "correct":
            sql = "box = MIN(box + 1, 5), correct = correct + 1"
        elif result == "almost":
            sql = "almost = almost + 1"
        else:
            sql = "box = 1, wrong = wrong + 1"
        c.execute(
            f"""UPDATE progress SET {sql}, last_seen = datetime('now')
                WHERE learner_id = ? AND word_id = ? AND direction = ?""",
            (body.learner, body.word_id, body.direction),
        )
        box = c.execute(
            "SELECT box FROM progress WHERE learner_id = ? AND word_id = ? AND direction = ?",
            (body.learner, body.word_id, body.direction),
        ).fetchone()["box"]
    return {"result": result, "hint": hint, "expected": checking.display(expected), "box": box}


@app.get("/api/stats")
def stats(learner: int, lessons: str):
    ids = _lesson_ids(lessons)
    marks = ",".join("?" * len(ids))
    rows = db.query(
        f"""SELECT w.id, w.en, w.de, l.name AS lesson,
                   p_de.box AS box_de_en, p_en.box AS box_en_de,
                   COALESCE(p_de.correct, 0) + COALESCE(p_en.correct, 0) AS correct,
                   COALESCE(p_de.almost, 0) + COALESCE(p_en.almost, 0) AS almost,
                   COALESCE(p_de.wrong, 0) + COALESCE(p_en.wrong, 0) AS wrong
            FROM words w JOIN lessons l ON l.id = w.lesson_id
            LEFT JOIN progress p_de ON p_de.word_id = w.id AND p_de.learner_id = ? AND p_de.direction = 'de_en'
            LEFT JOIN progress p_en ON p_en.word_id = w.id AND p_en.learner_id = ? AND p_en.direction = 'en_de'
            WHERE w.lesson_id IN ({marks})
            ORDER BY wrong DESC, almost DESC, w.position""",
        [learner, learner, *ids],
    )
    out = []
    for r in rows:
        d = dict(r)
        d["en"], d["de"] = checking.display(r["en"]), checking.display(r["de"])
        out.append(d)
    return out


# --- rounds (practice sessions) ------------------------------------------


class RoundIn(BaseModel):
    learner: int
    lessons: str = Field(max_length=500)
    mode: str = Field(max_length=20)
    correct: int = Field(ge=0)
    almost: int = Field(ge=0)
    wrong: int = Field(ge=0)


@app.post("/api/rounds")
def save_round(body: RoundIn):
    if body.correct + body.almost + body.wrong == 0:
        raise HTTPException(400, "Leere Runde.")
    with db.tx() as c:
        rid = c.execute(
            """INSERT INTO rounds(learner_id, lessons, mode, correct, almost, wrong)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (body.learner, body.lessons, body.mode, body.correct, body.almost, body.wrong),
        ).lastrowid
    return {"id": rid}


@app.get("/api/rounds")
def rounds(learner: int, limit: int = 15):
    rows = db.query(
        """SELECT id, finished_at, lessons, mode, correct, almost, wrong FROM rounds
           WHERE learner_id = ? ORDER BY id DESC LIMIT ?""",
        (learner, min(max(limit, 1), 100)),
    )
    return [dict(r) for r in rows]


# --- audio ----------------------------------------------------------------


@app.get("/api/audio/{word_id}")
def audio(word_id: int):
    word = db.one("SELECT en FROM words WHERE id = ?", (word_id,))
    if word is None:
        raise HTTPException(404, "Vokabel nicht gefunden.")
    path = speech.get(checking.speech_text(word["en"]))
    if path is None:
        raise HTTPException(503, "Sprachausgabe nicht verfügbar.")
    # Safe to cache: a word id never changes its text, and the URL carries
    # ?v=<voice/speed version> from /api/config.
    return FileResponse(path, media_type="audio/wav", headers={"Cache-Control": "public, max-age=86400"})


app.mount("/", StaticFiles(directory=Path(__file__).parent / "static", html=True), name="static")
