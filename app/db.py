"""SQLite storage: lessons, words, learners and per-direction progress."""

import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS lessons (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS words (
    id INTEGER PRIMARY KEY,
    lesson_id INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
    en TEXT NOT NULL,
    de TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS words_lesson ON words(lesson_id);
CREATE TABLE IF NOT EXISTS learners (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS progress (
    learner_id INTEGER NOT NULL REFERENCES learners(id) ON DELETE CASCADE,
    word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('de_en', 'en_de')),
    box INTEGER NOT NULL DEFAULT 1,
    correct INTEGER NOT NULL DEFAULT 0,
    almost INTEGER NOT NULL DEFAULT 0,
    wrong INTEGER NOT NULL DEFAULT 0,
    last_seen TEXT,
    PRIMARY KEY (learner_id, word_id, direction)
);
"""


class Database:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self._conn.row_factory = sqlite3.Row
        self._lock = threading.Lock()
        # Pragmas only take effect outside a transaction.
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA foreign_keys=ON")
        self._conn.executescript(SCHEMA)

    @contextmanager
    def tx(self):
        with self._lock:
            self._conn.execute("BEGIN")
            try:
                yield self._conn
            except BaseException:
                self._conn.execute("ROLLBACK")
                raise
            self._conn.execute("COMMIT")

    def query(self, sql: str, args=()) -> list[sqlite3.Row]:
        with self._lock:
            return self._conn.execute(sql, args).fetchall()

    def one(self, sql: str, args=()):
        rows = self.query(sql, args)
        return rows[0] if rows else None

    def import_lesson(self, name: str, words: list[tuple[str, str]]) -> dict:
        """Create a lesson, or update one with the same name.

        On update, words that stay (same English and German) keep their id and
        so their learning progress; new ones are added, missing ones removed.
        """
        with self.tx() as c:
            row = c.execute("SELECT id FROM lessons WHERE name = ?", (name,)).fetchone()
            if row is None:
                lesson_id = c.execute("INSERT INTO lessons(name) VALUES (?)", (name,)).lastrowid
                existing = {}
            else:
                lesson_id = row["id"]
                existing = {
                    (r["en"], r["de"]): r["id"]
                    for r in c.execute("SELECT id, en, de FROM words WHERE lesson_id = ?", (lesson_id,))
                }
            kept = set()
            added = 0
            for pos, (en, de) in enumerate(words):
                wid = existing.get((en, de))
                if wid is None:
                    c.execute(
                        "INSERT INTO words(lesson_id, en, de, position) VALUES (?, ?, ?, ?)",
                        (lesson_id, en, de, pos),
                    )
                    added += 1
                else:
                    kept.add(wid)
                    c.execute("UPDATE words SET position = ? WHERE id = ?", (pos, wid))
            removed = [wid for wid in existing.values() if wid not in kept]
            c.executemany("DELETE FROM words WHERE id = ?", [(w,) for w in removed])
        return {
            "lesson_id": lesson_id,
            "updated": row is not None,
            "added": added,
            "kept": len(kept),
            "removed": len(removed),
        }
