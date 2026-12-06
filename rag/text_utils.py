"""Text normalization, language detection, and lightweight Banglish handling."""

from __future__ import annotations

import hashlib
import re
import unicodedata

_BANGLA_RE = re.compile(r"[\u0980-\u09FF]")
_WHITESPACE_RE = re.compile(r"\s+")
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")

# Lightweight romanized-Bangla (Banglish) -> Bangla agricultural & common terms.
# Used to augment retrieval queries without altering the user's preferred reply language.
BANGLISH_GLOSSARY: dict[str, str] = {
    "dhan": "ধান",
    "dhaner": "ধানের",
    "alu": "আলু",
    "alur": "আলুর",
    "begun": "বেগুন",
    "beguner": "বেগুনের",
    "morich": "মরিচ",
    "moricher": "মরিচের",
    "gom": "গম",
    "gomer": "গমের",
    "aam": "আম",
    "amer": "আমের",
    "paat": "পাট",
    "pater": "পাটের",
    "mosur": "মসুর",
    "sorisha": "সরিষা",
    "bhutta": "ভুট্টা",
    "tomato": "টমেটো",
    "pata": "পাতা",
    "patay": "পাতায়",
    "rog": "রোগ",
    "roge": "রোগে",
    "rogtir": "রোগটির",
    "poka": "পোকা",
    "pokar": "পোকার",
    "sar": "সার",
    "shaar": "সার",
    "chash": "চাষ",
    "bij": "বীজ",
    "beej": "বীজ",
    "chara": "চারা",
    "protikar": "প্রতিকার",
    "oshudh": "ওষুধ",
    "oushodh": "ওষুধ",
    "spray": "স্প্রে",
    "matra": "মাত্রা",
    "blast": "ব্লাস্ট",
    "blight": "ব্লাইট",
    "wilt": "ঢলে পড়া",
    "kemon": "কেমন",
    "acho": "আছো",
    "achen": "আছেন",
    "bhalo": "ভালো",
    "valo": "ভালো",
    "dhole": "ঢলে",
    "pora": "পড়া",
    "pocha": "পচা",
    "pochon": "পচন",
    "korbo": "করবো",
    "korle": "করলে",
    "kivabe": "কিভাবে",
    "kibhabe": "কিভাবে",
    "kon": "কোন",
    "ki": "কি",
    "ar": "আর",
    "sylhet": "সিলেট",
    "chittagong": "চট্টগ্রাম",
    "barisal": "বরিশাল",
    "noakhali": "নোয়াখালী",
    "rangpur": "রংপুর",
    "mymensingh": "ময়মনসিংহ",
    "rajshahi": "রাজশাহী",
    "kishoreganj": "কিশোরগঞ্জ",
    "tangail": "টাঙ্গাইল",
    "bhasha": "BanglaDial আঞ্চলিক ভাষা",
}

_BANGLISH_MARKERS = (
    frozenset(BANGLISH_GLOSSARY.keys())
    - {
        "spray",
        "blast",
        "blight",
        "wilt",
        "tomato",
        "dialect",
        "sylhet",
        "chittagong",
        "barisal",
        "noakhali",
        "rangpur",
        "mymensingh",
        "rajshahi",
        "kishoreganj",
        "tangail",
    }
) | {
    "amar",
    "tomar",
    "apnar",
    "tumi",
    "ami",
    "eta",
    "ota",
    "hoy",
    "hobe",
    "ache",
    "nei",
    "nai",
    "kono",
    "jonyo",
    "jonno",
    "theke",
    "diye",
    "korar",
    "upay",
    "chaitesi",
    "lagbe",
    "dorkar",
    "kothay",
    "kobe",
    "koto",
    "keno",
    "kichu",
    "dao",
}

_BN_TO_EN_REGION: dict[str, str] = {
    "চট্টগ্রাম": "Chittagong",
    "নোয়াখালী": "Noakhali",
    "সিলেট": "Sylhet",
    "বরিশাল": "Barisal",
    "কিশোরগঞ্জ": "Kishoreganj",
    "টাঙ্গাইল": "Tangail",
    "রংপুর": "Rangpur",
    "রাজশাহী": "Rajshahi",
    "ময়মনসিংহ": "Mymensingh",
    "নড়াইল": "Narail",
    "নরসিংদী": "Narsingdi",
    "প্রমিত": "Standard_Bangla",
}


def normalize_bangla_nfc(text: str) -> str:
    """Apply Unicode NFC normalization and strip control/extra whitespace."""
    if not text:
        return ""
    cleaned = _CONTROL_RE.sub(" ", text)
    normalized = unicodedata.normalize("NFC", cleaned)
    return _WHITESPACE_RE.sub(" ", normalized).strip()


def detect_language(text: str) -> str:
    """Return 'bn', 'banglish', or 'en' based on script and lexical markers."""
    cleaned = normalize_bangla_nfc(text)
    if _BANGLA_RE.search(cleaned):
        return "bn"

    tokens = re.findall(r"[a-zA-Z]+", cleaned.lower())
    if not tokens:
        return "en"

    hits = sum(1 for tok in tokens if tok in _BANGLISH_MARKERS)
    if hits >= 2 or (hits == 1 and len(tokens) <= 4):
        return "banglish"
    return "en"


def expand_banglish_terms(text: str) -> str:
    """Append Bangla equivalents (and BanglaDial region hints) for Banglish tokens."""
    tokens = re.findall(r"[a-zA-Z]+", text.lower())
    mapped = [BANGLISH_GLOSSARY[t] for t in tokens if t in BANGLISH_GLOSSARY]
    region_tokens = {
        "sylhet",
        "chittagong",
        "barisal",
        "noakhali",
        "rangpur",
        "mymensingh",
        "rajshahi",
        "kishoreganj",
        "tangail",
        "narail",
        "narsingdi",
    }
    if any(t in region_tokens for t in tokens):
        mapped.extend(["BanglaDial", "dialect", "আঞ্চলিক ভাষা"])
    if not mapped:
        return text
    unique_mapped = list(dict.fromkeys(mapped))
    return f"{text} ({' '.join(unique_mapped)})"


def augment_bangla_region_terms(text: str) -> str:
    """Append English region names when Bangla district/dialect names appear."""
    matched = [en for bn, en in _BN_TO_EN_REGION.items() if bn in text]
    if not matched:
        return text
    return f"{text} ({' '.join(dict.fromkeys(matched))})"


# A record's identity in the agriculture KB is not its text alone. Two crops can
# share a treatment sentence; dropping the second one silently removes it from
# the retrieval graph. Keep the attribution fields in the fingerprint too, so a
# reference change re-indexes the record rather than leaving a stale citation.
def record_fingerprint(
    *,
    chunk_id: str,
    crop_en: str,
    crop_bn: str,
    disease_en: str,
    disease_bn: str,
    reference: str,
    text: str,
) -> str:
    """Hash a KB record's text together with the metadata that identifies it."""
    fields = (chunk_id, crop_en, crop_bn, disease_en, disease_bn, reference, text)
    return hashlib.sha256("\x1f".join(fields).encode("utf-8")).hexdigest()
