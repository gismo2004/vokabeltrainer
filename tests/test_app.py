import importlib
import os

import pytest
from fastapi.testclient import TestClient

from app import checking, csvimport


# --- checking -------------------------------------------------------------


@pytest.mark.parametrize(
    "answer, field, lang, expected",
    [
        ("gehen", "gehen | fahren", "de", "correct"),
        ("fahren", "gehen | fahren", "de", "correct"),
        ("Fahren ", "gehen / fahren", "de", "correct"),
        ("go", "to go", "en", "correct"),
        ("to go", "to go", "en", "correct"),
        ("look forward to", "(to) look forward to", "en", "correct"),
        ("sich freuen", "(sich) freuen", "de", "correct"),
        ("freuen", "(sich) freuen", "de", "correct"),
        ("dont", "don't", "en", "almost"),
        ("don’t", "don't", "en", "correct"),
        ("wheather", "weather", "en", "almost"),
        ("the wether", "the weather", "en", "almost"),
        ("Hund", "der Hund", "de", "wrong"),
        ("cat", "dog", "en", "wrong"),
        ("", "dog", "en", "wrong"),
        ("de", "do", "en", "wrong"),  # short words get no typo tolerance
    ],
)
def test_check(answer, field, lang, expected):
    assert checking.check(answer, field, lang) == expected


def test_speech_text():
    assert checking.speech_text("(to) go | to drive") == "to go, to drive"


# --- csv ------------------------------------------------------------------


def test_csv_header_any_order():
    data = "Deutsch;Englisch\ngehen;to go\nder Hund;the dog\n".encode()
    words, skipped = csvimport.parse(data, "en_de")
    assert words == [("to go", "gehen"), ("the dog", "der Hund")]
    assert skipped == 0


def test_csv_no_header_cp1252_and_skips():
    data = "the bridge;die Brücke\n;leer\nthe bridge;die Brücke\nstreet;Straße\n".encode("cp1252")
    words, skipped = csvimport.parse(data, "en_de")
    assert words == [("the bridge", "die Brücke"), ("street", "Straße")]
    assert skipped == 2


def test_csv_de_en_order_comma_quoted():
    data = b'Hund,dog\n"laufen, rennen",to run\n'
    words, _ = csvimport.parse(data, "de_en")
    assert words == [("dog", "Hund"), ("to run", "laufen, rennen")]


def test_csv_empty():
    with pytest.raises(csvimport.CsvError):
        csvimport.parse(b"  \n", "en_de")


# --- api ------------------------------------------------------------------


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.delenv("TTS_URL", raising=False)
    import app.main as main

    importlib.reload(main)
    return TestClient(main.app)


def upload(client, text, name="Unit 1"):
    return client.post(
        "/api/lessons",
        files={"file": ("unit.csv", text.encode(), "text/csv")},
        data={"name": name, "order": "en_de"},
    )


def test_flow(client):
    learner = client.post("/api/learners", json={"name": "Max"}).json()["id"]
    r = upload(client, "en;de\nto go;gehen\nthe dog;der Hund\n").json()
    assert (r["added"], r["updated"]) == (2, False)
    lesson = r["lesson_id"]

    nxt = client.get("/api/next", params={"learner": learner, "lessons": lesson, "mode": "de_en"}).json()
    assert nxt["direction"] == "de_en"
    word = next(w for w in client.get(f"/api/lessons/{lesson}/words").json() if w["id"] == nxt["word_id"])

    ok = client.post("/api/answer", json={"learner": learner, "word_id": word["id"], "direction": "de_en", "answer": word["en"]}).json()
    assert ok == {"result": "correct", "expected": word["en"], "box": 2}
    bad = client.post("/api/answer", json={"learner": learner, "word_id": word["id"], "direction": "de_en", "answer": "xyz"}).json()
    assert (bad["result"], bad["box"]) == ("wrong", 1)

    stats = client.get("/api/stats", params={"learner": learner, "lessons": lesson}).json()
    top = stats[0]
    assert (top["id"], top["correct"], top["wrong"]) == (word["id"], 1, 1)

    # Re-upload under the same name keeps progress of unchanged words.
    r2 = upload(client, "en;de\nto go;gehen\nthe cat;die Katze\n").json()
    assert (r2["updated"], r2["added"], r2["kept"], r2["removed"]) == (True, 1, 1, 1)
    stats = client.get("/api/stats", params={"learner": learner, "lessons": lesson}).json()
    if word["en"] == "to go":
        assert next(s for s in stats if s["en"] == "to go")["wrong"] == 1

    # No TTS configured: audio is unavailable, the frontend falls back to the browser.
    kept = next(s for s in stats if s["en"] == "to go")["id"]
    assert client.get(f"/api/audio/{kept}").status_code == 503
    assert client.delete(f"/api/lessons/{lesson}").json() == {"ok": True}
    assert client.get("/api/lessons").json() == []


def test_next_excludes_last_word(client):
    learner = client.post("/api/learners", json={"name": "A"}).json()["id"]
    lesson = upload(client, "a;b\nc;d\n").json()["lesson_id"]
    first = client.get("/api/next", params={"learner": learner, "lessons": lesson}).json()["word_id"]
    for _ in range(20):
        nxt = client.get("/api/next", params={"learner": learner, "lessons": lesson, "exclude": first}).json()
        assert nxt["word_id"] != first


def test_upload_errors(client):
    assert upload(client, "nur eine spalte\n").status_code == 400
    assert client.get("/api/next", params={"learner": 1, "lessons": ""}).status_code == 400
