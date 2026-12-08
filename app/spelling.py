"""Spell checking of vocabulary fields with Hunspell dictionaries (via Enchant).

A word passes if any dictionary of its language knows it: British or American
English, Austrian or German German. Without Enchant or the dictionaries the
check is switched off and reports nothing.
"""

import logging
import re

from .checking import alternatives

log = logging.getLogger(__name__)

LANGS = {"en": ("en_GB", "en_US"), "de": ("de_AT", "de_DE")}
# Abbreviations common in vocabulary lists, unknown to the dictionaries.
ALLOWED = {
    "en": {"sb", "sth", "sb's", "smb", "smth", "e.g", "etc", "pl", "adj", "adv"},
    "de": {"jdn", "jdm", "jds", "jd", "etw", "usw", "z.b", "o.ä", "pl", "sg"},
}
# Tokens as typed, digits included, so "grau2" is checked as "grau2" and not as "grau".
_TOKEN = re.compile(r"[\w'’.-]+", re.UNICODE)

_dicts: dict[str, list] = {}
try:
    import enchant

    for lang, codes in LANGS.items():
        _dicts[lang] = [enchant.Dict(c) for c in codes if enchant.dict_exists(c)]
except Exception as e:  # library or dictionaries missing
    log.warning("spell checking disabled: %s", e)


def enabled() -> bool:
    return any(_dicts.values())


def _known(word: str, lang: str) -> bool:
    if word.lower().rstrip(".") in ALLOWED[lang]:
        return True
    if any(d.check(word) for d in _dicts.get(lang, ())):
        return True
    # Hyphenated compounds: accept when every part is known.
    parts = word.split("-")
    return len(parts) > 1 and all(p and _known(p, lang) for p in parts)


def _suggest(word: str, lang: str) -> list[str]:
    seen: list[str] = []
    for d in _dicts.get(lang, ()):
        for s in d.suggest(word):
            if s not in seen and " " not in s and not s.startswith("-"):
                seen.append(s)
    return seen[:4]


def check_field(field: str, lang: str) -> list[dict]:
    """Unknown words in a field: [{"word": ..., "suggestions": [...]}]."""
    if not _dicts.get(lang):
        return []
    issues, seen = [], set()
    for alt in alternatives(field):
        for m in _TOKEN.finditer(alt.replace("(", " ").replace(")", " ")):
            word = m.group().replace("’", "'").strip(".-'_")
            if not word or word in seen or word.isdigit():
                continue
            seen.add(word)
            if any(ch.isdigit() or ch == "_" for ch in word):
                letters = "".join(ch for ch in word if ch.isalpha())
                issues.append({"word": word, "suggestions": [letters] if letters and _known(letters, lang) else []})
            elif not _known(word, lang):
                issues.append({"word": word, "suggestions": _suggest(word, lang)})
    return issues
