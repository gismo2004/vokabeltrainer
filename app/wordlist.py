"""Read vocabulary lists from Excel (.xlsx) and CSV files."""

import csv
import io
import zipfile

EN_NAMES = {"en", "eng", "englisch", "english"}
DE_NAMES = {"de", "ger", "deu", "deutsch", "german"}


class WordListError(ValueError):
    pass


def decode(data: bytes) -> str:
    for enc in ("utf-8-sig", "utf-16"):
        try:
            text = data.decode(enc)
        except UnicodeDecodeError:
            continue
        if enc == "utf-16" and not data.startswith((b"\xff\xfe", b"\xfe\xff")):
            continue
        return text
    # German Excel saves "CSV (Trennzeichen-getrennt)" as Windows-1252.
    return data.decode("cp1252", errors="replace")


def _delimiter(text: str) -> str:
    sample = "\n".join(text.splitlines()[:20])
    counts = {d: sample.count(d) for d in (";", "\t", ",")}
    return max(counts, key=lambda d: counts[d]) if any(counts.values()) else ";"


def _xlsx_rows(data: bytes) -> list[list[str]]:
    from openpyxl import load_workbook

    try:
        wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    except (zipfile.BadZipFile, KeyError, ValueError) as e:
        raise WordListError("Die Excel-Datei lässt sich nicht lesen.") from e
    ws = wb.worksheets[0]
    rows = []
    for row in ws.iter_rows(values_only=True):
        rows.append(["" if v is None else str(v) for v in row])
    wb.close()
    return rows


def _csv_rows(data: bytes) -> list[list[str]]:
    text = decode(data)
    return list(csv.reader(io.StringIO(text), delimiter=_delimiter(text)))


def parse(data: bytes, filename: str = "", order: str = "en_de") -> tuple[list[tuple[str, str]], int]:
    """Return ([(english, german), ...], skipped_rows).

    Excel files are read from their first sheet. A header row naming the
    columns (Englisch/Deutsch, English/German, en/de) decides the order;
    without one, `order` does ("en_de" or "de_en").
    """
    if filename.lower().endswith(".xls"):
        raise WordListError(
            "Alte .xls-Dateien gehen nicht. Bitte in Excel als .xlsx (Excel-Arbeitsmappe) speichern."
        )
    if data[:4] == b"PK\x03\x04":
        rows = _xlsx_rows(data)
    else:
        rows = _csv_rows(data)
    rows = [[c.strip() for c in r] for r in rows if any(c.strip() for c in r)]
    if not rows:
        raise WordListError("Die Datei ist leer.")

    en_col, de_col = (0, 1) if order == "en_de" else (1, 0)
    header = [c.lower() for c in rows[0]]
    en_hits = [i for i, c in enumerate(header) if c in EN_NAMES]
    de_hits = [i for i, c in enumerate(header) if c in DE_NAMES]
    if en_hits and de_hits:
        en_col, de_col = en_hits[0], de_hits[0]
        rows = rows[1:]

    words, skipped, seen = [], 0, set()
    for r in rows:
        if len(r) <= max(en_col, de_col) or not r[en_col] or not r[de_col]:
            skipped += 1
            continue
        pair = (r[en_col], r[de_col])
        if pair in seen:
            skipped += 1
            continue
        seen.add(pair)
        words.append(pair)
    if not words:
        raise WordListError(
            "Keine Vokabeln gefunden. Erwartet werden zwei Spalten: Englisch und Deutsch."
        )
    return words, skipped
