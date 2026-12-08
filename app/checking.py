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


def normalize(text: str, fold_case: bool = True) -> str:
    text = unicodedata.normalize("NFC", text)
    text = text.replace("’", "'").replace("‘", "'").replace("`", "'")
    text = _SPACES.sub(" ", text.strip())
    if fold_case:
        text = text.lower()
    return _TRAILING.sub("", text).strip()


def _variants(alt: str, lang: str, fold_case: bool = True) -> set[str]:
    """Accepted spellings of one alternative.

    A bracketed part is optional: "(sich) freuen" accepts "freuen" and
    "sich freuen". English verbs listed as "to go" also accept "go".
    """
    without = _SPACES.sub(" ", _PARENS.sub("", alt)).strip()
    with_ = _SPACES.sub(" ", alt.replace("(", "").replace(")", "")).strip()
    out = {normalize(v, fold_case) for v in (alt, without, with_) if v}
    if lang == "en":
        out |= {v[3:] for v in out if v.lower().startswith("to ") and len(v) > 3}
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


def check(answer: str, expected_field: str, lang: str) -> tuple[str, str]:
    """Return (result, hint): result is "correct", "almost" or "wrong".

    Upper and lower case count (German nouns!), but a case slip is only
    "almost", like a small typo; hint then says which of the two it was.
    """
    alts = alternatives(expected_field)
    exact = set().union(*(_variants(a, lang, fold_case=False) for a in alts))
    folded = set().union(*(_variants(a, lang) for a in alts))
    if normalize(answer, fold_case=False) in exact:
        return "correct", ""
    given = normalize(answer)
    if not given:
        return "wrong", ""
    if given in folded:
        return "almost", "case"
    for v in folded:
        if levenshtein(given, v) <= _tolerance(len(v)):
            return "almost", "typo"
    return "wrong", ""
