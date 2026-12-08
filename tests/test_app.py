import importlib
import io

import pytest
from fastapi.testclient import TestClient

from app import checking, spelling, wordlist


# --- checking -------------------------------------------------------------


@pytest.mark.parametrize(
    "answer, field, lang, expected",
    [
        ("der hund", "der Hund", "de", "almost"),
        ("Der Hund", "der Hund", "de", "almost"),
        ("I", "I", "en", "correct"),
        ("monday", "Monday", "en", "almost"),
        ("gehen", "gehen | fahren", "de", "correct"),
        ("fahren", "gehen | fahren", "de", "correct"),
        ("Fahren ", "gehen / fahren", "de", "almost"),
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
    assert checking.check(answer, field, lang)[0] == expected


def test_check_hints():
    assert checking.check("der hund", "der Hund", "de") == ("almost", "case")
    assert checking.check("der Hunf", "der Hund", "de") == ("almost", "typo")
    assert checking.check("der Hund", "der Hund", "de") == ("correct", "")


def test_speech_text():
    assert checking.speech_text("(to) go | to drive") == "to go, to drive"


# --- csv ------------------------------------------------------------------


def test_csv_header_any_order():
    data = "Deutsch;Englisch\ngehen;to go\nder Hund;the dog\n".encode()
    words, skipped = wordlist.parse(data, "x.csv", "en_de")
    assert words == [("to go", "gehen"), ("the dog", "der Hund")]
    assert skipped == 0


def test_csv_no_header_cp1252_and_skips():
    data = "the bridge;die Brücke\n;leer\nthe bridge;die Brücke\nstreet;Straße\n".encode("cp1252")
    words, skipped = wordlist.parse(data, "x.csv", "en_de")
    assert words == [("the bridge", "die Brücke"), ("street", "Straße")]
    assert skipped == 2


def test_csv_de_en_order_comma_quoted():
    data = b'Hund,dog\n"laufen, rennen",to run\n'
    words, _ = wordlist.parse(data, "x.csv", "de_en")
    assert words == [("dog", "Hund"), ("to run", "laufen, rennen")]


def test_csv_empty():
    with pytest.raises(wordlist.WordListError):
        wordlist.parse(b"  \n", "x.csv", "en_de")
    with pytest.raises(wordlist.WordListError):
        wordlist.parse(b"\xd0\xcf\x11\xe0", "alt.xls", "en_de")


def _xlsx(rows):
    from openpyxl import Workbook

    wb = Workbook()
    for r in rows:
        wb.active.append(r)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def test_xlsx():
    data = _xlsx([["Deutsch", "Englisch"], ["Hund", "dog"], [None, None], ["Jahr", 2026], ["Katze", "cat"]])
    words, skipped = wordlist.parse(data, "unit.xlsx", "en_de")
    assert words == [("dog", "Hund"), ("2026", "Jahr"), ("cat", "Katze")]
    assert skipped == 0


needs_dicts = pytest.mark.skipif(
    not (spelling._dicts.get("de") and spelling._dicts.get("en")), reason="hunspell dictionaries missing"
)


@needs_dicts
def test_spelling():
    assert spelling.check_field("the squirrel | grey / gray", "en") == []
    assert spelling.check_field("to look after sb/sth", "en") == []
    bad = spelling.check_field("the squirel", "en")
    assert bad[0]["word"] == "squirel" and "squirrel" in bad[0]["suggestions"]
    assert spelling.check_field("das Eichhörnchen | der Jänner", "de") == []
    assert spelling.check_field("etw. (jdm) geben", "de") == []
    bad = spelling.check_field("der hund", "de")
    assert bad[0]["word"] == "hund" and bad[0]["suggestions"][0] == "Hund"
    assert spelling.check_field("grau2", "de") == [{"word": "grau2", "suggestions": ["grau"]}]
    assert spelling.check_field("im Jahr 2026", "de") == []
    assert spelling.check_field("asdfgh", "de")[0]["word"] == "asdfgh"


# --- api ------------------------------------------------------------------


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.delenv("TTS_URL", raising=False)
    import app.main as main

    importlib.reload(main)
    with TestClient(main.app) as c:
        yield c


def upload(client, text, name="Unit 1", lesson_id=None):
    read = client.post(
        "/api/lessons/read",
        files={"file": ("unit.csv", text.encode(), "text/csv")},
        data={"order": "en_de"},
    )
    assert read.status_code == 200, read.text
    return client.post("/api/lessons", json={"id": lesson_id, "name": name, "words": read.json()["words"]})


def test_flow(client):
    learner = client.post("/api/learners", json={"name": "Max"}).json()["id"]
    r = upload(client, "en;de\nto go;gehen\nthe dog;der Hund\n").json()
    assert (r["added"], r["created"]) == (2, True)
    lesson = r["lesson_id"]

    nxt = client.get("/api/next", params={"learner": learner, "lessons": lesson, "mode": "de_en"}).json()
    assert nxt["direction"] == "de_en"
    word = next(w for w in client.get(f"/api/lessons/{lesson}/words").json() if w["id"] == nxt["word_id"])

    ok = client.post("/api/answer", json={"learner": learner, "word_id": word["id"], "direction": "de_en", "answer": word["en"]}).json()
    assert ok == {"result": "correct", "hint": "", "expected": word["en"], "box": 2}
    bad = client.post("/api/answer", json={"learner": learner, "word_id": word["id"], "direction": "de_en", "answer": "xyz"}).json()
    assert (bad["result"], bad["box"]) == ("wrong", 1)

    stats = client.get("/api/stats", params={"learner": learner, "lessons": lesson}).json()
    top = stats[0]
    assert (top["id"], top["correct"], top["wrong"]) == (word["id"], 1, 1)

    # Saving the lesson again keeps progress of unchanged words, and may rename it.
    r2 = upload(client, "en;de\nto go;gehen\nthe cat;die Katze\n", name="Unit 1b", lesson_id=lesson).json()
    assert (r2["created"], r2["added"], r2["kept"], r2["removed"]) == (False, 1, 1, 1)
    assert [l["name"] for l in client.get("/api/lessons").json()] == ["Unit 1b"]
    stats = client.get("/api/stats", params={"learner": learner, "lessons": lesson}).json()
    if word["en"] == "to go":
        assert next(s for s in stats if s["en"] == "to go")["wrong"] == 1

    # No TTS configured: audio is unavailable, the frontend falls back to the browser.
    kept = next(s for s in stats if s["en"] == "to go")["id"]
    assert client.get(f"/api/audio/{kept}").status_code == 503
    assert client.delete(f"/api/lessons/{lesson}").json() == {"ok": True}
    assert client.get("/api/lessons").json() == []


def test_save_rules(client):
    assert upload(client, "a;b\n", name="X").status_code == 200
    assert upload(client, "c;d\n", name="X").status_code == 409  # name taken
    r = client.post("/api/lessons", json={"name": "Y", "words": [{"en": "a", "de": ""}]})
    assert r.status_code == 400
    r = client.post("/api/lessons", json={"id": 999, "name": "Z", "words": [{"en": "a", "de": "b"}]})
    assert r.status_code == 404


def test_spellcheck_endpoint(client):
    r = client.post("/api/spellcheck", json={"words": [{"en": "the dog", "de": "der Hund"}]}).json()
    assert r == [{"en": [], "de": []}]


def test_next_excludes_last_word(client):
    learner = client.post("/api/learners", json={"name": "A"}).json()["id"]
    lesson = upload(client, "a;b\nc;d\n").json()["lesson_id"]
    first = client.get("/api/next", params={"learner": learner, "lessons": lesson}).json()["word_id"]
    for _ in range(20):
        nxt = client.get("/api/next", params={"learner": learner, "lessons": lesson, "last": first}).json()
        assert nxt["word_id"] != first


def test_round_features(client):
    learner = client.post("/api/learners", json={"name": "A"}).json()["id"]
    lesson = upload(client, "a;b\nc;d\ne;f\n").json()["lesson_id"]
    words = {w["en"]: w["id"] for w in client.get(f"/api/lessons/{lesson}/words").json()}
    p = {"learner": learner, "lessons": lesson, "mode": "de_en"}
    # each word once: excluded pairs are skipped while others remain
    seen = []
    for _ in range(3):
        r = client.get("/api/next", params={**p, "exclude": ",".join(seen)}).json()
        seen.append(f"{r['word_id']}:{r['direction']}")
    assert sorted(int(x.split(":")[0]) for x in seen) == sorted(words.values())
    # mixed mode: every word once in each direction
    seen = []
    for _ in range(6):
        r = client.get("/api/next", params={**p, "mode": "random", "exclude": ",".join(seen)}).json()
        seen.append(f"{r['word_id']}:{r['direction']}")
    assert len(set(seen)) == 6
    # repeat mistakes: only the given pairs, in their direction
    for _ in range(10):
        r = client.get("/api/next", params={**p, "only": f"{words['c']}:en_de"}).json()
        assert (r["word_id"], r["direction"], r["prompt"]) == (words["c"], "en_de", "c")
    assert client.get("/api/next", params={**p, "only": "x:y"}).status_code == 400
    # rounds are stored per learner, newest first
    for c in (3, 5):
        client.post("/api/rounds", json={"learner": learner, "lessons": "Farben", "mode": "random", "correct": c, "almost": 1, "wrong": 0})
    got = client.get("/api/rounds", params={"learner": learner}).json()
    assert [r["correct"] for r in got] == [5, 3]
    bad = {"learner": learner, "lessons": "x", "mode": "random", "correct": 0, "almost": 0, "wrong": 0}
    assert client.post("/api/rounds", json=bad).status_code == 400


def test_upload_errors(client):
    r = client.post("/api/lessons/read", files={"file": ("u.csv", b"nur eine spalte\n", "text/csv")})
    assert r.status_code == 400
    assert client.get("/api/next", params={"learner": 1, "lessons": ""}).status_code == 400


def test_cut_word():
    import array
    import wave

    from app.tts import cut_word

    rate = 1000
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(array.array("h", [1000] * 3000).tobytes())
    ts = [
        {"word": "The", "start_time": 0.0, "end_time": 0.2},
        {"word": "is", "start_time": 0.5, "end_time": 0.7},
        {"word": ":", "start_time": 0.7, "end_time": 0.8},
        {"word": "purple", "start_time": 1.0, "end_time": 2.0},
        {"word": ".", "start_time": 2.0, "end_time": 2.2},
    ]
    with wave.open(io.BytesIO(cut_word(buf.getvalue(), ts))) as w:
        frames = array.array("h", w.readframes(w.getnframes()))
    # 0.95 s .. 2.15 s, faded at both ends
    assert len(frames) == 1200
    assert frames[0] == 0 and frames[600] == 1000 and frames[-1] < 100
