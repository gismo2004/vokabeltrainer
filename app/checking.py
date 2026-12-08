"""Answer checking: alternatives, optional parts and typo tolerance."""

import re
import unicodedata

# Alternatives inside one field: "laufen | rennen" or "laufen / rennen".
_ALT_SPLIT = re.compile(r"\s*\|\s*|\s+/\s+")
_PARENS = re.compile(r"\([^)]*\)")
_SPACES = re.compile(r"\s+")
_TRAILING = re.compile(r"[.!?,;:]+$")


def alternatives(field: str) -> list[str]:
    """Split a vocabulary field into its accepted alternatives."""
    return [a for a in (p.strip() for p in _ALT_SPLIT.split(field)) if a]


def display(field: str) -> str:
    return " / ".join(alternatives(field))


def speech_text(field: str) -> str:
    """Text to read aloud: alternatives as a list, brackets dropped."""
    return ", ".join(a.replace("(", "").replace(")", "") for a in alternatives(field))


def normalize(text: str) -> str:
    text = unicodedata.normalize("NFC", text)
    text = text.replace("’", "'").replace("‘", "'").replace("`", "'")
    text = _SPACES.sub(" ", text.strip().lower())
    return _TRAILING.sub("", text).strip()


def _variants(alt: str, lang: str) -> set[str]:
    """Accepted spellings of one alternative.

    A bracketed part is optional: "(sich) freuen" accepts "freuen" and
    "sich freuen". English verbs listed as "to go" also accept "go".
    """
    without = _SPACES.sub(" ", _PARENS.sub("", alt)).strip()
    with_ = _SPACES.sub(" ", alt.replace("(", "").replace(")", "")).strip()
    out = {normalize(v) for v in (alt, without, with_) if v}
    if lang == "en":
        out |= {v[3:] for v in out if v.startswith("to ") and len(v) > 3}
    return {v for v in out if v}


def levenshtein(a: str, b: str) -> int:
    if len(a) < len(b):
        a, b = b, a
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def _tolerance(length: int) -> int:
    if length >= 9:
        return 2
    if length >= 4:
        return 1
    return 0


def check(answer: str, expected_field: str, lang: str) -> str:
    """Return "correct", "almost" (small typo) or "wrong"."""
    given = normalize(answer)
    if not given:
        return "wrong"
    variants = set()
    for alt in alternatives(expected_field):
        variants |= _variants(alt, lang)
    if given in variants:
        return "correct"
    for v in variants:
        if levenshtein(given, v) <= _tolerance(len(v)):
            return "almost"
    return "wrong"
