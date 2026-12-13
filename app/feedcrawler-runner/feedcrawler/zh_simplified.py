"""Deterministic Traditional-to-Simplified Chinese (`zh-Hans`) converter.

Backed by the compact Unicode `Unihan_Variants` (`kSimplifiedVariant`) + CC-CEDICT
mapping table stored in `feedcrawler/data/zh_simplified.json` with phrase-level
disambiguation (e.g. 著名, 乾隆, 瞭望, 慰藉, 覆盖).
"""

from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path

_HAN_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
_KANA_RE = re.compile(r"[\u3040-\u30ff\u31f0-\u31ff]")
_HANGUL_RE = re.compile(r"[\uac00-\ud7af\u1100-\u11ff]")
_DATA_PATH = Path(__file__).resolve().parent / "data" / "zh_simplified.json"


@lru_cache(maxsize=1)
def _load_tables() -> tuple[dict[str, str], dict[str, str]]:
    payload = json.loads(_DATA_PATH.read_text(encoding="utf-8"))
    trad_str = str(payload.get("t") or "")
    simp_str = str(payload.get("s") or "")
    char_map = dict(zip(trad_str, simp_str, strict=False))
    raw_phrases = payload.get("p") or {}
    phrase_map = {str(k): str(v) for k, v in raw_phrases.items()}
    return char_map, phrase_map


def is_chinese_context(lang: str | None, sample_text: str | None = None) -> bool:
    """Return True when language or script is Chinese (never Japanese or Korean)."""
    cleaned = (lang or "").strip().replace("_", "-").lower().split("/")[0].strip()
    base = cleaned.split("-")[0] if cleaned else ""
    if base in {"zh", "cmn", "yue", "chinese", "zho"}:
        return True
    if base and base not in {"auto", "und", "unknown", "none"}:
        return False
    if not sample_text:
        return False
    if _KANA_RE.search(sample_text) or _HANGUL_RE.search(sample_text):
        return False
    return bool(_HAN_RE.search(sample_text))


def to_simplified_chinese(text: str) -> str:
    """Convert Traditional Chinese text to Simplified Chinese (`zh-Hans`)."""
    if not text or not _HAN_RE.search(text):
        return text
    char_map, phrase_map = _load_tables()
    out: list[str] = []
    n = len(text)
    i = 0
    changed = False
    while i < n:
        matched = False
        for length in (4, 3, 2):
            if i + length <= n:
                sub = text[i : i + length]
                repl = phrase_map.get(sub)
                if repl is not None:
                    if repl != sub:
                        changed = True
                    out.append(repl)
                    i += length
                    matched = True
                    break
        if not matched:
            ch = text[i]
            mapped = char_map.get(ch)
            if mapped is not None:
                changed = True
                out.append(mapped)
            else:
                out.append(ch)
            i += 1
    return "".join(out) if changed else text
