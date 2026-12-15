"""Multi-language subtitle translation and non-Latin transliteration for Video Warehouse.

Generates per-video `transcripts/sub_pack.json` (schema `onlydict.subtitle_pack.v1`) and
standard WebVTT sidecars (`transcripts/sub_translated_<lang>.vtt`), designed for instant
loading in `rub-web` and future reuse with `language-extension` (OnlyDict).
"""

from __future__ import annotations

import html
import json
import os
import random
import re
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx

from feedcrawler.zh_simplified import is_chinese_context, to_simplified_chinese

SCHEMA_VERSION = "onlydict.subtitle_pack.v1"
DEFAULT_TARGET_LANGS = ("vi",)
GOOGLE_TRANSLATE_ENDPOINT = "https://translate.googleapis.com/translate_a/single"
BATCH_SEPARATOR = "\n§\n"
SAFE_SECTION_PLACEHOLDER = "‹SEC›"

_TIMESTAMP_RE = re.compile(
    r"^\s*(?:(?P<sh>\d{1,2}):)?(?P<sm>\d{2}):(?P<ss>\d{2})[.,](?P<sms>\d{1,3})"
    r"\s*-->\s*"
    r"(?:(?P<eh>\d{1,2}):)?(?P<em>\d{2}):(?P<es>\d{2})[.,](?P<ems>\d{1,3})"
)
_INLINE_TS_RE = re.compile(r"<(?:(?P<h>\d{1,2}):)?(?P<m>\d{2}):(?P<s>\d{2})[.,](?P<ms>\d{1,3})>")
_INLINE_TAG_RE = re.compile(r"<[^>]+>")
_SPACE_RE = re.compile(r"\s+")
_TRAILING_PAUSE_PUNCT_RE = re.compile(r"[.!?。！？,，;；:：…]$")
_SPEAKER_PREFIX_RE = re.compile(r"^(?:>>|[—–-])+\s*")

# Unicode ranges for non-Latin scripts needing reading/phonetic guides
_HAN_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
_KANA_RE = re.compile(r"[\u3040-\u30ff\u31f0-\u31ff]")
_HANGUL_RE = re.compile(r"[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]")
_CYRILLIC_RE = re.compile(r"[\u0400-\u04ff]")
_ARABIC_RE = re.compile(r"[\u0600-\u06ff\u0750-\u077f]")
_HEBREW_RE = re.compile(r"[\u0590-\u05ff]")
_THAI_RE = re.compile(r"[\u0e00-\u0e7f]")
_DEVANAGARI_RE = re.compile(r"[\u0900-\u097f]")
_OTHER_NONLATIN_RE = re.compile(
    r"[\u0370-\u03ff\u0530-\u058f\u0980-\u0dff\u0e80-\u0eff\u1000-\u10ff\u1200-\u137f\u1780-\u17ff]"
)
_NONLATIN_ANY_RE = re.compile(
    r"[\u0370-\u03ff\u0400-\u04ff\u0530-\u05ff\u0600-\u077f\u0900-\u0eff"
    r"\u1000-\u10ff\u1200-\u137f\u1780-\u17ff\u3040-\u30ff\u3130-\u31ff"
    r"\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]"
)
_VI_DIACRITICS_RE = re.compile(
    r"[ăâđêôơưĂÂĐÊÔƠƯàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]"
)

NON_LATIN_LANG_KINDS: dict[str, str] = {
    "zh": "pinyin",
    "ja": "romaji",
    "ko": "romanization",
    "ru": "transliteration",
    "uk": "transliteration",
    "bg": "transliteration",
    "be": "transliteration",
    "sr": "transliteration",
    "mk": "transliteration",
    "kk": "transliteration",
    "ky": "transliteration",
    "mn": "transliteration",
    "el": "transliteration",
    "ar": "transliteration",
    "fa": "transliteration",
    "ur": "transliteration",
    "ps": "transliteration",
    "he": "transliteration",
    "yi": "transliteration",
    "th": "transliteration",
    "lo": "transliteration",
    "km": "transliteration",
    "my": "transliteration",
    "hi": "transliteration",
    "bn": "transliteration",
    "mr": "transliteration",
    "ne": "transliteration",
    "pa": "transliteration",
    "gu": "transliteration",
    "ta": "transliteration",
    "te": "transliteration",
    "kn": "transliteration",
    "ml": "transliteration",
    "si": "transliteration",
    "ka": "transliteration",
    "hy": "transliteration",
    "am": "transliteration",
}


@dataclass
class SubtitleCue:
    id: str
    start: float
    end: float
    text: str
    source_transliteration: str | None = None


def _utc_now() -> str:
    return datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def normalize_lang_code(raw: str | None) -> str | None:
    if not raw:
        return None
    cleaned = raw.strip().replace("_", "-").lower()
    if not cleaned or cleaned in {"und", "unknown", "none", "auto"}:
        return None
    if "/" in cleaned:
        cleaned = cleaned.split("/", 1)[0].strip()
    if cleaned in {"zh-hans", "zh-cn", "zh-sg", "cmn", "chinese"}:
        return "zh"
    if cleaned in {"zh-hant", "zh-tw", "zh-hk"}:
        return "zh-Hant"
    base = cleaned.split("-", 1)[0]
    if base in {"zh", "ja", "ko", "vi", "en", "de", "fr", "es", "ru", "pt", "it", "th", "ar", "hi"}:
        return base
    return cleaned if len(cleaned) <= 12 else base


def base_lang(code: str | None) -> str:
    norm = normalize_lang_code(code)
    if not norm:
        return "auto"
    return norm.lower().split("-", 1)[0]


def to_google_lang_code(code: str | None) -> str:
    norm = normalize_lang_code(code)
    if not norm:
        return "auto"
    low = norm.lower()
    if low == "zh":
        return "zh-CN"
    if low == "zh-hant":
        return "zh-TW"
    return norm


def has_non_latin_script(text: str) -> bool:
    return bool(_NONLATIN_ANY_RE.search(text or ""))


def detect_script_language(text: str) -> str | None:
    if not text:
        return None
    kana = len(_KANA_RE.findall(text))
    han = len(_HAN_RE.findall(text))
    hangul = len(_HANGUL_RE.findall(text))
    cyrillic = len(_CYRILLIC_RE.findall(text))
    thai = len(_THAI_RE.findall(text))
    arabic = len(_ARABIC_RE.findall(text))
    hebrew = len(_HEBREW_RE.findall(text))
    devanagari = len(_DEVANAGARI_RE.findall(text))

    if kana >= 2 and (kana + han) >= 3:
        return "ja"
    if hangul >= 3 and hangul >= han:
        return "ko"
    if han >= 2:
        return "zh"
    if cyrillic >= 4:
        return "ru"
    if thai >= 4:
        return "th"
    if arabic >= 4:
        return "ar"
    if hebrew >= 4:
        return "he"
    if devanagari >= 4:
        return "hi"
    if len(_VI_DIACRITICS_RE.findall(text)) >= 3:
        return "vi"
    return None


def resolve_transliteration_info(
    source_lang: str | None, sample_text: str
) -> tuple[bool, str | None]:
    b = base_lang(source_lang)
    if b in NON_LATIN_LANG_KINDS:
        return True, NON_LATIN_LANG_KINDS[b]
    if has_non_latin_script(sample_text):
        detected = detect_script_language(sample_text)
        if detected and detected in NON_LATIN_LANG_KINDS:
            return True, NON_LATIN_LANG_KINDS[detected]
        if _OTHER_NONLATIN_RE.search(sample_text):
            return True, "transliteration"
        return True, "transliteration"
    return False, None


def _parse_ts(h: str | None, m: str, s: str, ms: str) -> float:
    ms_val = int(ms.ljust(3, "0")[:3])
    return int(h or 0) * 3600.0 + int(m) * 60.0 + int(s) + ms_val / 1000.0


def _clean_cue_line(raw_line: str) -> str:
    stripped = _INLINE_TAG_RE.sub("", raw_line)
    unescaped = html.unescape(stripped)
    return _SPACE_RE.sub(" ", unescaped).strip()


def _refine_cue_start_from_inline_tag(start: float, end: float, raw_first_line: str) -> float:
    m = _INLINE_TS_RE.search(raw_first_line)
    if m is None:
        return start
    first_inline_ts = _parse_ts(m.group("h"), m.group("m"), m.group("s"), m.group("ms"))
    if not (start < first_inline_ts < end):
        return start

    leading_text = _clean_cue_line(raw_first_line[: m.start()])
    max_allowed_start = end - 0.25
    if not leading_text:
        adjusted = max(start, first_inline_ts - 0.12)
        if adjusted > start + 0.15 and adjusted < max_allowed_start:
            return adjusted
        return start

    # When the leading word ends with clause/sentence punctuation, the gap before the
    # next word is often an after-word pause rather than pre-speech silence.
    if _TRAILING_PAUSE_PUNCT_RE.search(leading_text):
        return start
    if first_inline_ts - start < 0.85:
        return start

    spoken_lead = _SPEAKER_PREFIX_RE.sub("", leading_text).strip()
    max_lead_dur = min(0.75, 0.22 + 0.045 * len(spoken_lead))
    adjusted = first_inline_ts - max_lead_dur - 0.12
    if adjusted > start + 0.25 and adjusted < max_allowed_start:
        return adjusted
    return start


def parse_subtitle_cues(raw_text: str) -> list[SubtitleCue]:
    """Parse VTT/SRT content into deduplicated, clean, single-utterance cues.

    Properly collapses YouTube auto-caption rolling 2-line duplicates and 10ms
    transition frames while tightening early cue starts using inline word timestamps.
    """
    normalized = raw_text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    blocks = re.split(r"\n{2,}", normalized.strip())
    raw_cues: list[tuple[float, float, list[str], list[str]]] = []

    for block in blocks:
        lines = [ln for ln in block.split("\n") if ln.strip() != ""]
        if not lines:
            continue
        first_upper = lines[0].strip().upper()
        if first_upper.startswith(("WEBVTT", "NOTE", "STYLE", "REGION", "KIND:", "LANGUAGE:")):
            continue
        ts_idx = -1
        ts_match: re.Match[str] | None = None
        for idx, ln in enumerate(lines[:2]):
            m = _TIMESTAMP_RE.match(ln)
            if m:
                ts_idx = idx
                ts_match = m
                break
        if ts_match is None:
            continue
        start = _parse_ts(
            ts_match.group("sh"),
            ts_match.group("sm"),
            ts_match.group("ss"),
            ts_match.group("sms"),
        )
        end = _parse_ts(
            ts_match.group("eh"),
            ts_match.group("em"),
            ts_match.group("es"),
            ts_match.group("ems"),
        )
        if end <= start:
            end = start + 0.05
        text_lines: list[str] = []
        kept_raw_lines: list[str] = []
        for raw_ln in lines[ts_idx + 1 :]:
            cleaned = _clean_cue_line(raw_ln)
            if cleaned and (not text_lines or text_lines[-1] != cleaned):
                text_lines.append(cleaned)
                kept_raw_lines.append(raw_ln)
        if not text_lines:
            continue
        raw_cues.append((start, end, text_lines, kept_raw_lines))

    # Deduplicate rolling captions (e.g. YouTube auto-VTT repeating line 1)
    deduped: list[SubtitleCue] = []
    prev_last_line = ""
    prev_full_text = ""

    for start, end, text_lines, raw_lines in raw_cues:
        duration = end - start
        joined = " ".join(text_lines).strip()

        # Skip tiny <= 60ms bridge cues that only repeat the previous line
        if duration <= 0.06 and (joined == prev_last_line or joined == prev_full_text):
            if deduped and end > deduped[-1].end:
                deduped[-1].end = round(end, 3)
            continue

        effective_lines = text_lines
        effective_raw_lines = raw_lines
        if len(text_lines) >= 2 and prev_last_line and text_lines[0] == prev_last_line:
            effective_lines = text_lines[1:]
            effective_raw_lines = raw_lines[1:]

        cue_text = " ".join(effective_lines).strip()
        if not cue_text:
            continue

        refined_start = (
            _refine_cue_start_from_inline_tag(start, end, effective_raw_lines[0])
            if effective_raw_lines
            else start
        )

        if deduped and cue_text == deduped[-1].text and refined_start <= deduped[-1].end + 0.25:
            deduped[-1].end = round(max(deduped[-1].end, end), 3)
        else:
            deduped.append(
                SubtitleCue(
                    id=f"c{len(deduped)}",
                    start=round(refined_start, 3),
                    end=round(max(end, refined_start + 0.05), 3),
                    text=cue_text,
                )
            )

        prev_last_line = text_lines[-1]
        prev_full_text = joined

    return deduped


def format_vtt_timestamp(seconds: float) -> str:
    safe = max(0.0, float(seconds))
    total_ms = int(round(safe * 1000))
    ms = total_ms % 1000
    total_sec = total_ms // 1000
    s = total_sec % 60
    total_min = total_sec // 60
    m = total_min % 60
    h = total_min // 60
    return f"{h:02d}:{m:02d}:{s:02d}.{ms:03d}"


def build_webvtt(cues: list[SubtitleCue], texts: list[str], language: str) -> str:
    out = ["WEBVTT", f"Language: {language}", ""]
    for cue, line in zip(cues, texts, strict=False):
        clean = (line or "").strip()
        if not clean:
            continue
        out.append(f"{format_vtt_timestamp(cue.start)} --> {format_vtt_timestamp(cue.end)}")
        out.append(clean)
        out.append("")
    return "\n".join(out).rstrip() + "\n"


def _parse_google_sentences(data: dict[str, Any]) -> tuple[str, str, str | None]:
    sentences = data.get("sentences") or []
    trans_parts: list[str] = []
    translit_parts: list[str] = []
    for item in sentences:
        if not isinstance(item, dict):
            continue
        t = item.get("trans")
        if isinstance(t, str) and t:
            trans_parts.append(t)
        r = item.get("src_translit")
        if isinstance(r, str) and r:
            translit_parts.append(r)
    detected = data.get("src") if isinstance(data.get("src"), str) else None
    return "".join(trans_parts).strip(), "".join(translit_parts).strip(), detected


def _split_aligned(raw: str, expected_len: int) -> list[str] | None:
    if not raw:
        return None
    parts = [p.strip().replace(SAFE_SECTION_PLACEHOLDER, "§") for p in raw.split("§")]
    if len(parts) == expected_len:
        return parts
    return None


class RateLimitError(RuntimeError):
    """Raised when an upstream translation endpoint returns HTTP 429."""


class GoogleTranslateWebClient:
    """Thread-safe Google Translate Web client with HTTP POST and global pacing."""

    def __init__(
        self,
        timeout_sec: float = 12.0,
        max_retries: int = 3,
        min_interval_sec: float = 0.45,
    ) -> None:
        self._timeout = timeout_sec
        self._max_retries = max_retries
        self._min_interval = min_interval_sec
        self._local = threading.local()
        self._pace_lock = threading.Lock()
        self._next_allowed_at = 0.0
        self._cooldown_until = 0.0

    def is_in_cooldown(self) -> bool:
        return time.monotonic() < self._cooldown_until

    def _client(self) -> httpx.Client:
        client = getattr(self._local, "client", None)
        if client is None:
            client = httpx.Client(
                timeout=self._timeout,
                headers={"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"},
                follow_redirects=True,
            )
            self._local.client = client
        return client

    def _pace(self) -> None:
        with self._pace_lock:
            now = time.monotonic()
            if now < self._next_allowed_at:
                time.sleep(self._next_allowed_at - now)
                now = time.monotonic()
            self._next_allowed_at = now + self._min_interval

    def _request_once(
        self, text: str, source_lang: str, target_lang: str
    ) -> tuple[str, str, str | None]:
        params = [
            ("client", "gtx"),
            ("dj", "1"),
            ("ie", "UTF-8"),
            ("sl", source_lang),
            ("tl", target_lang),
            ("dt", "t"),
            ("dt", "rm"),
        ]
        last_err: Exception | None = None
        for attempt in range(self._max_retries):
            if self.is_in_cooldown():
                raise RateLimitError("google_translate_cooldown")
            self._pace()
            try:
                resp = self._client().post(
                    GOOGLE_TRANSLATE_ENDPOINT,
                    params=params,
                    data={"q": text},
                )
                if resp.status_code == 429:
                    self._cooldown_until = time.monotonic() + 300.0
                    raise RateLimitError("google_translate_http_429")
                if resp.status_code >= 500:
                    backoff = (0.8 * (2**attempt)) + random.uniform(0.1, 0.5)
                    time.sleep(backoff)
                    last_err = RuntimeError(f"http_{resp.status_code}")
                    continue
                resp.raise_for_status()
                return _parse_google_sentences(resp.json())
            except RateLimitError:
                raise
            except Exception as exc:  # noqa: BLE001
                last_err = exc
                backoff = (0.6 * (2**attempt)) + random.uniform(0.1, 0.4)
                time.sleep(backoff)
        raise RuntimeError(f"google_translate_failed: {last_err}")

    def translate_batch(
        self,
        lines: list[str],
        source_lang: str,
        target_lang: str,
        *,
        need_transliteration: bool = False,
        _depth: int = 0,
    ) -> tuple[list[str], list[str | None], str | None]:
        """Translate a list of cue strings with guaranteed 1-to-1 alignment."""
        if not lines:
            return [], [], None

        if len(lines) == 1:
            t, r, det = self._request_once(lines[0], source_lang, target_lang)
            return [t or lines[0]], [r or None], det

        sanitized = [ln.replace("§", SAFE_SECTION_PLACEHOLDER) for ln in lines]
        joined = BATCH_SEPARATOR.join(sanitized)
        trans_raw, translit_raw, detected = self._request_once(joined, source_lang, target_lang)

        trans_parts = _split_aligned(trans_raw, len(lines))
        translit_parts: list[str | None] | None
        if need_transliteration:
            split_r = _split_aligned(translit_raw, len(lines))
            if split_r is not None:
                translit_parts = [p or None for p in split_r]
            elif not translit_raw:
                translit_parts = [None] * len(lines)
            else:
                translit_parts = None
        else:
            translit_parts = [None] * len(lines)

        if trans_parts is not None and translit_parts is not None:
            return trans_parts, translit_parts, detected

        if _depth >= 2:
            fallback_t = [
                (trans_parts[i] if trans_parts and i < len(trans_parts) else lines[i]) or lines[i]
                for i in range(len(lines))
            ]
            fallback_r = [
                (translit_parts[i] if translit_parts and i < len(translit_parts) else None)
                if need_transliteration
                else None
                for i in range(len(lines))
            ]
            return fallback_t, fallback_r, detected

        mid = len(lines) // 2
        lt, lr, ldet = self.translate_batch(
            lines[:mid],
            source_lang,
            target_lang,
            need_transliteration=need_transliteration,
            _depth=_depth + 1,
        )
        rt, rr, rdet = self.translate_batch(
            lines[mid:],
            source_lang,
            target_lang,
            need_transliteration=need_transliteration,
            _depth=_depth + 1,
        )
        return lt + rt, lr + rr, ldet or rdet or detected


def _build_llm_translation_prompts(
    lines: list[str],
    source_lang: str,
    target_lang: str,
    need_transliteration: bool,
) -> tuple[str, str]:
    if need_transliteration:
        system_prompt = (
            "You are a subtitle translator and phonetic transcriber. "
            'Translate every line in "lines" into natural, concise target_lang subtitles '
            'AND provide phonetic reading in "r" for every non-Latin line: '
            'Chinese -> toned Mandarin Pinyin (e.g. "Nǐ yě děng zhè bān"), '
            'Japanese -> Hepburn Romaji (e.g. "Konnichiwa sekai"), '
            'Korean -> Revised Romanization (e.g. "Annyeonghaseyo"), '
            "Russian/Cyrillic/Thai/Arabic/Indic -> Latin transliteration; "
            'use "" for purely Latin/numeric lines. '
            'Return ONLY compact valid JSON: {"t":["..."],"r":["..."]} where '
            "len(t)==len(r)==len(lines) in exact order. Never merge, split, or skip lines."
        )
    else:
        system_prompt = (
            "You are a subtitle translator. "
            'Translate every line in "lines" into natural, concise target_lang subtitles. '
            'Return ONLY compact valid JSON: {"t":["..."]} where len(t)==len(lines) '
            "in exact order. Never merge, split, or skip lines."
        )

    user_payload = json.dumps(
        {
            "source_lang": source_lang,
            "target_lang": target_lang,
            "count": len(lines),
            "lines": lines,
        },
        ensure_ascii=False,
    )
    return system_prompt, user_payload


def _parse_llm_translation_json(
    content: str,
    *,
    need_transliteration: bool,
    has_non_latin: bool,
) -> tuple[list[str], list[str | None]]:
    cleaned = str(content or "").strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError:
        first_brace = cleaned.find("{")
        last_brace = cleaned.rfind("}")
        if first_brace >= 0 and last_brace > first_brace:
            parsed = json.loads(cleaned[first_brace : last_brace + 1])
        else:
            raise
    if not isinstance(parsed, dict):
        raise RuntimeError("llm_non_dict_json")

    t_list: list[str] | None = None
    r_list: list[str | None] | None = None
    if isinstance(parsed.get("t"), list):
        t_list = [str(x or "").strip() for x in parsed["t"]]
        raw_r = parsed.get("r")
        if need_transliteration and isinstance(raw_r, list):
            r_list = [str(x).strip() if isinstance(x, str) and x.strip() else None for x in raw_r]
        else:
            r_list = [None] * len(t_list)
    elif isinstance(parsed.get("items"), list):
        items = parsed["items"]
        t_list = []
        r_list = []
        for item in items:
            if isinstance(item, dict):
                t_list.append(str(item.get("t") or "").strip())
                r_raw = item.get("r")
                r_list.append(
                    str(r_raw).strip()
                    if need_transliteration and isinstance(r_raw, str) and r_raw.strip()
                    else None
                )
            else:
                t_list.append(str(item or "").strip())
                r_list.append(None)

    if t_list is None or r_list is None:
        raise RuntimeError("llm_missing_t_array")
    if has_non_latin and not any(r_list):
        raise RuntimeError("llm_missing_transliteration")
    return t_list, r_list


class OpenAICompatibleBatchTranslator:
    """High-accuracy LLM batch subtitle translator using runner's configured LLM_BASE_URL."""

    def __init__(
        self,
        *,
        api_key: str,
        base_url: str,
        model: str,
        timeout_sec: float = 90.0,
        max_retries: int = 3,
        cooldown_sec: float = 180.0,
    ) -> None:
        self._api_key = api_key.strip()
        self._base_url = base_url.strip().rstrip("/")
        self._model = model.strip()
        self._timeout = timeout_sec
        self._max_retries = max_retries
        self._cooldown_sec = cooldown_sec
        self._cooldown_until = 0.0
        self._local = threading.local()

    def is_in_cooldown(self) -> bool:
        return time.monotonic() < self._cooldown_until

    @classmethod
    def from_env(cls) -> OpenAICompatibleBatchTranslator | None:
        from feedcrawler.video_classifier import load_runner_env

        load_runner_env()
        api_key = os.environ.get("LLM_API_KEY", "").strip()
        base_url = os.environ.get("LLM_BASE_URL", "").strip()
        model = (
            os.environ.get("SUBTITLE_LLM_MODEL", "").strip()
            or os.environ.get("LLM_MODEL", "").strip()
        )
        if not (api_key and base_url and model):
            return None
        return cls(api_key=api_key, base_url=base_url, model=model)

    def _client(self) -> httpx.Client:
        client = getattr(self._local, "client", None)
        if client is None:
            client = httpx.Client(timeout=self._timeout, follow_redirects=True)
            self._local.client = client
        return client

    def _call_json(
        self,
        lines: list[str],
        source_lang: str,
        target_lang: str,
        need_transliteration: bool,
    ) -> tuple[list[str], list[str | None]]:
        system_prompt, user_payload = _build_llm_translation_prompts(
            lines, source_lang, target_lang, need_transliteration
        )
        has_non_latin = need_transliteration and any(
            bool(_NONLATIN_ANY_RE.search(ln)) for ln in lines
        )
        last_err: Exception | None = None
        for attempt in range(self._max_retries):
            try:
                resp = self._client().post(
                    f"{self._base_url}/chat/completions",
                    headers={
                        "Authorization": f"Bearer {self._api_key}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": self._model,
                        "temperature": 0.1,
                        "response_format": {"type": "json_object"},
                        "messages": [
                            {"role": "system", "content": system_prompt},
                            {"role": "user", "content": user_payload},
                        ],
                    },
                )
                if resp.status_code == 429 or resp.status_code >= 500:
                    last_err = RuntimeError(f"llm_http_{resp.status_code}")
                    if attempt + 1 >= self._max_retries:
                        self._cooldown_until = time.monotonic() + self._cooldown_sec
                        break
                    time.sleep((1.2 * (2**attempt)) + random.uniform(0.2, 0.7))
                    continue
                resp.raise_for_status()
                content = str(resp.json()["choices"][0]["message"]["content"]).strip()
                return _parse_llm_translation_json(
                    content,
                    need_transliteration=need_transliteration,
                    has_non_latin=has_non_latin,
                )
            except Exception as exc:  # noqa: BLE001
                last_err = exc
                time.sleep((0.8 * (2**attempt)) + random.uniform(0.1, 0.5))
        raise RuntimeError(f"llm_translate_failed: {last_err}")

    def translate_batch(
        self,
        lines: list[str],
        source_lang: str,
        target_lang: str,
        *,
        need_transliteration: bool = False,
        _depth: int = 0,
    ) -> tuple[list[str], list[str | None], str | None]:
        if not lines:
            return [], [], None
        t_raw, r_raw = self._call_json(lines, source_lang, target_lang, need_transliteration)
        if len(t_raw) == len(lines) and len(r_raw) == len(lines):
            t_out = [t_raw[i] or lines[i] for i in range(len(lines))]
            r_out = [r_raw[i] if need_transliteration else None for i in range(len(lines))]
            return t_out, r_out, None

        if len(lines) == 1 or _depth >= 2:
            t_out = [(t_raw[i] if i < len(t_raw) else "") or lines[i] for i in range(len(lines))]
            r_out = [
                (r_raw[i] if i < len(r_raw) else None) if need_transliteration else None
                for i in range(len(lines))
            ]
            return t_out, r_out, None

        mid = len(lines) // 2
        lt, lr, _ = self.translate_batch(
            lines[:mid],
            source_lang,
            target_lang,
            need_transliteration=need_transliteration,
            _depth=_depth + 1,
        )
        rt, rr, _ = self.translate_batch(
            lines[mid:],
            source_lang,
            target_lang,
            need_transliteration=need_transliteration,
            _depth=_depth + 1,
        )
        return lt + rt, lr + rr, None


class AgyCliSubtitleTranslator:
    """Batch subtitle translator backed by Antigravity CLI (`agy`) failover."""

    def __init__(
        self,
        *,
        agy_bin: str,
        model: str,
        timeout_sec: float = 90.0,
        max_retries: int = 2,
    ) -> None:
        self._agy_bin = agy_bin
        self._model = model
        self._timeout = timeout_sec
        self._max_retries = max_retries

    @classmethod
    def from_env(cls) -> AgyCliSubtitleTranslator | None:
        from feedcrawler.intelligence.content_assessor import (
            DEFAULT_AGY_MODEL,
            agy_fallback_enabled,
            resolve_agy_cli_bin,
        )

        if not agy_fallback_enabled():
            return None
        agy_bin = resolve_agy_cli_bin()
        if not agy_bin:
            return None
        model = (
            os.environ.get("SUBTITLE_AGY_MODEL", "").strip()
            or os.environ.get("LLM_AGY_MODEL", "").strip()
            or DEFAULT_AGY_MODEL
        )
        return cls(agy_bin=agy_bin, model=model)

    def _call_json(
        self,
        lines: list[str],
        source_lang: str,
        target_lang: str,
        need_transliteration: bool,
    ) -> tuple[list[str], list[str | None]]:
        import tempfile

        from feedcrawler.intelligence.content_assessor import (
            _extract_agy_response_text,
            _run_agy_cli_subprocess,
            _sanitized_agy_env,
        )

        system_prompt, user_payload = _build_llm_translation_prompts(
            lines, source_lang, target_lang, need_transliteration
        )
        has_non_latin = need_transliteration and any(
            bool(_NONLATIN_ANY_RE.search(ln)) for ln in lines
        )
        combined_prompt = (
            f"{system_prompt}\n\n"
            "EXECUTION INSTRUCTIONS:\n"
            "Do NOT call any tools. Reply with ONLY the single valid JSON object "
            "matching the schema above (no markdown fences, no commentary).\n\n"
            f"{user_payload}"
        )
        last_err: Exception | None = None
        for attempt in range(self._max_retries):
            try:
                with tempfile.TemporaryDirectory(prefix="feedcrawler-agy-sub-") as tmp_dir:
                    cmd = [
                        self._agy_bin,
                        "--disable-slash-commands",
                        "--sandbox",
                        "--model",
                        self._model,
                        "--output-format",
                        "json",
                        "--print-timeout",
                        f"{int(self._timeout)}s",
                        f"--print={combined_prompt}",
                    ]
                    proc = _run_agy_cli_subprocess(
                        cmd,
                        cwd=tmp_dir,
                        env=_sanitized_agy_env(),
                        timeout=self._timeout + 30.0,
                    )
                if proc.returncode != 0:
                    detail = (proc.stderr or proc.stdout or "").strip()[:160]
                    last_err = RuntimeError(f"agy_exit_{proc.returncode}: {detail}")
                    continue
                resp_text = _extract_agy_response_text(proc.stdout)
                return _parse_llm_translation_json(
                    resp_text,
                    need_transliteration=need_transliteration,
                    has_non_latin=has_non_latin,
                )
            except Exception as exc:  # noqa: BLE001
                last_err = exc
                if attempt + 1 < self._max_retries:
                    time.sleep(1.0 + random.uniform(0.1, 0.4))
        raise RuntimeError(f"agy_translate_failed: {last_err}")

    def translate_batch(
        self,
        lines: list[str],
        source_lang: str,
        target_lang: str,
        *,
        need_transliteration: bool = False,
        _depth: int = 0,
    ) -> tuple[list[str], list[str | None], str | None]:
        if not lines:
            return [], [], None
        t_raw, r_raw = self._call_json(lines, source_lang, target_lang, need_transliteration)
        if len(t_raw) == len(lines) and len(r_raw) == len(lines):
            t_out = [t_raw[i] or lines[i] for i in range(len(lines))]
            r_out = [r_raw[i] if need_transliteration else None for i in range(len(lines))]
            return t_out, r_out, None

        if len(lines) == 1 or _depth >= 1:
            t_out = [(t_raw[i] if i < len(t_raw) else "") or lines[i] for i in range(len(lines))]
            r_out = [
                (r_raw[i] if i < len(r_raw) else None) if need_transliteration else None
                for i in range(len(lines))
            ]
            return t_out, r_out, None

        mid = len(lines) // 2
        lt, lr, _ = self.translate_batch(
            lines[:mid],
            source_lang,
            target_lang,
            need_transliteration=need_transliteration,
            _depth=_depth + 1,
        )
        rt, rr, _ = self.translate_batch(
            lines[mid:],
            source_lang,
            target_lang,
            need_transliteration=need_transliteration,
            _depth=_depth + 1,
        )
        return lt + rt, lr + rr, None


class HybridSubtitleTranslator:
    """Routes translation batches across Google Translate Web, HTTP LLM, and `agy` CLI failover."""

    def __init__(
        self,
        *,
        provider: str = "auto",
        google_client: GoogleTranslateWebClient | None = None,
        llm_client: OpenAICompatibleBatchTranslator | None = None,
        agy_client: AgyCliSubtitleTranslator | None = None,
    ) -> None:
        self.provider = provider if provider in {"auto", "google", "llm", "agy"} else "auto"
        self.google = google_client or GoogleTranslateWebClient()
        self.llm = llm_client
        self.agy = agy_client
        self.last_provider = (
            "agy_cli"
            if self.provider == "agy"
            else ("llm_batch" if self.provider == "llm" else "google_translate_web")
        )

    def translate_batch(
        self,
        lines: list[str],
        source_lang: str,
        target_lang: str,
        *,
        need_transliteration: bool = False,
    ) -> tuple[list[str], list[str | None], str | None]:
        if self.provider == "agy":
            if self.agy is None:
                raise RuntimeError("agy_provider_not_available")
            self.last_provider = "agy_cli"
            return self.agy.translate_batch(
                lines, source_lang, target_lang, need_transliteration=need_transliteration
            )

        if self.provider == "llm":
            if self.llm is None:
                raise RuntimeError("llm_provider_not_configured")
            self.last_provider = "llm_batch"
            return self.llm.translate_batch(
                lines, source_lang, target_lang, need_transliteration=need_transliteration
            )

        if self.provider == "google":
            self.last_provider = "google_translate_web"
            return self.google.translate_batch(
                lines, source_lang, target_lang, need_transliteration=need_transliteration
            )

        # auto: prefer Google -> HTTP LLM -> agy CLI failover on rate limits / 5xx outages
        if not self.google.is_in_cooldown():
            try:
                self.last_provider = "google_translate_web"
                return self.google.translate_batch(
                    lines, source_lang, target_lang, need_transliteration=need_transliteration
                )
            except RateLimitError:
                if self.llm is None and self.agy is None:
                    raise

        if self.llm is not None and not self.llm.is_in_cooldown():
            try:
                self.last_provider = "llm_batch"
                return self.llm.translate_batch(
                    lines, source_lang, target_lang, need_transliteration=need_transliteration
                )
            except Exception:
                if self.agy is None:
                    raise

        if self.agy is not None:
            self.last_provider = "agy_cli"
            return self.agy.translate_batch(
                lines, source_lang, target_lang, need_transliteration=need_transliteration
            )

        if self.llm is not None:
            self.last_provider = "llm_batch"
            return self.llm.translate_batch(
                lines, source_lang, target_lang, need_transliteration=need_transliteration
            )

        self.last_provider = "google_translate_web"
        return self.google.translate_batch(
            lines, source_lang, target_lang, need_transliteration=need_transliteration
        )


def _chunk_cues(
    cues: list[SubtitleCue],
    max_chars: int = 2400,
    max_items: int = 45,
    indices: list[int] | None = None,
) -> list[list[int]]:
    chunks: list[list[int]] = []
    current: list[int] = []
    current_chars = 0
    target_indices = indices if indices is not None else list(range(len(cues)))
    for idx in target_indices:
        cue = cues[idx]
        ln_len = len(cue.text) + len(BATCH_SEPARATOR)
        if current and (current_chars + ln_len > max_chars or len(current) >= max_items):
            chunks.append(current)
            current = []
            current_chars = 0
        current.append(idx)
        current_chars += ln_len
    if current:
        chunks.append(current)
    return chunks


def choose_primary_subtitle_asset(
    subtitle_assets: list[dict[str, Any]],
    *,
    video_language: str | None = None,
    transcript_sources: dict[str, str | None] | None = None,
    translated_names: set[str] | None = None,
) -> dict[str, Any] | None:
    """Select the canonical original source subtitle file for a video bundle.

    Priority order:
    0. Verified lyrics (`lyrics_verified*`)
    1. Original platform subtitles (not `asr_*` and not `platform_translated`)
    2. Local Whisper ASR (`asr_*`)
    3. Platform machine-translated tracks (`platform_translated`), only if nothing else exists
    """
    candidates: list[dict[str, Any]] = []
    for asset in subtitle_assets:
        rel = str(asset.get("relpath") or "")
        ext = Path(rel).suffix.lower()
        if ext not in {".vtt", ".srt"}:
            continue
        base = Path(rel).name.lower()
        if base.startswith("sub_translated_"):
            continue
        if int(asset.get("size_bytes") or 0) <= 0:
            continue
        candidates.append(asset)
    if not candidates:
        return None

    # Deduplicate same stem preferring .vtt over .srt
    by_stem: dict[str, dict[str, Any]] = {}
    for asset in candidates:
        rel = str(asset["relpath"])
        stem = rel[: -len(Path(rel).suffix)].lower()
        existing = by_stem.get(stem)
        if existing is None or (
            rel.lower().endswith(".vtt") and str(existing["relpath"]).lower().endswith(".srt")
        ):
            by_stem[stem] = asset

    target_base = base_lang(video_language) if video_language else None
    sources_map = transcript_sources or {}
    translated_set = {name.lower() for name in (translated_names or set())}

    def _is_translated(rel: str) -> bool:
        if sources_map.get(rel) == "platform_translated":
            return True
        name = Path(rel).name
        if name.lower() in translated_set:
            return True
        stem = Path(rel).stem.lower()
        return any(
            sources_map.get(k) == "platform_translated" and Path(k).stem.lower() == stem
            for k in sources_map
        )

    def _sort_key(asset: dict[str, Any]) -> tuple[int, int, str]:
        rel = str(asset["relpath"])
        base = Path(rel).name.lower()
        if base.startswith("lyrics_verified"):
            prio = 0
        elif _is_translated(rel):
            prio = 3
        elif not base.startswith("asr_"):
            prio = 1
        else:
            prio = 2
        lang_bonus = 0
        if prio != 3 and target_base and target_base != "auto":
            if re.search(rf"(?:^|[._-]){re.escape(target_base)}(?:$|[._-])", base):
                lang_bonus = -1
        return (prio, lang_bonus, rel)

    return sorted(by_stem.values(), key=_sort_key)[0]


def resolve_source_language(
    *,
    subtitle_relpath: str,
    transcript_languages: dict[str, str | None],
    video_language: str | None,
    sample_text: str,
) -> str:
    from feedcrawler.warehouse import infer_subtitle_language

    script_lang = detect_script_language(sample_text)
    file_lang = normalize_lang_code(infer_subtitle_language(Path(subtitle_relpath).name))
    tr_lang = normalize_lang_code(transcript_languages.get(subtitle_relpath))
    vid_lang = normalize_lang_code(video_language)

    # Strong non-Latin script signal beats noisy metadata when metadata is missing or generic
    if script_lang in {"zh", "ja", "ko", "ru", "th", "ar", "he", "hi"}:
        if file_lang and base_lang(file_lang) == base_lang(script_lang):
            return file_lang
        if tr_lang and base_lang(tr_lang) == base_lang(script_lang):
            return tr_lang
        return script_lang

    return file_lang or tr_lang or vid_lang or script_lang or "auto"


def parse_target_langs_env(raw: str | None = None) -> list[str]:
    val = raw if raw is not None else os.environ.get("SUBTITLE_TARGET_LANGS", "vi")
    langs: list[str] = []
    for part in str(val).split(","):
        norm = normalize_lang_code(part)
        if norm and norm not in langs:
            langs.append(norm)
    return langs or list(DEFAULT_TARGET_LANGS)


TranslateBatchFn = Callable[
    [list[str], str, str, bool], tuple[list[str], list[str | None], str | None]
]


def build_subtitle_pack_for_video(
    *,
    video_key: str,
    source_relpath: str,
    source_sha256: str,
    raw_subtitle_text: str,
    source_language: str,
    target_langs: list[str],
    existing_pack: dict[str, Any] | None = None,
    force: bool = False,
    translate_fn: TranslateBatchFn | None = None,
    client: GoogleTranslateWebClient | HybridSubtitleTranslator | None = None,
    provider_label: str = "google_translate_web",
    chunk_executor: ThreadPoolExecutor | None = None,
    chunk_max_items: int = 30,
    chunk_max_chars: int = 2400,
    duration_sec: float | None = None,
    audio_type: str | None = None,
) -> tuple[dict[str, Any], bool]:
    """Generate or update `onlydict.subtitle_pack.v1` for a single video.

    Returns `(pack_dict, changed)`.
    """
    from feedcrawler.asr_filter import is_non_speech_sfx_cue, sanitize_asr_segments

    is_asr_source = Path(source_relpath).name.lower().startswith("asr_")
    reuse_existing = (
        not force
        and isinstance(existing_pack, dict)
        and existing_pack.get("schema_version") == SCHEMA_VERSION
        and existing_pack.get("source_relpath") == source_relpath
        and existing_pack.get("source_sha256") == source_sha256
        and isinstance(existing_pack.get("cues"), list)
    )

    if reuse_existing:
        cues = [
            SubtitleCue(
                id=str(c.get("id") or f"c{idx}"),
                start=float(c.get("start") or 0.0),
                end=float(c.get("end") or 0.0),
                text=str(c.get("text") or ""),
                source_transliteration=(
                    str(c["sourceTransliteration"]).strip()
                    if c.get("sourceTransliteration")
                    else None
                ),
            )
            for idx, c in enumerate(existing_pack["cues"])  # type: ignore[index]
        ]
        translations: dict[str, Any] = dict(existing_pack.get("translations") or {})  # type: ignore[union-attr]
        resolved_source_lang = str(existing_pack.get("source_language") or source_language)  # type: ignore[union-attr]
    else:
        parsed_cues = parse_subtitle_cues(raw_subtitle_text)
        if is_asr_source:
            san = sanitize_asr_segments(
                [{"start": c.start, "end": c.end, "text": c.text} for c in parsed_cues],
                duration_sec=duration_sec,
                audio_type=audio_type,
            )
            cues = [
                SubtitleCue(
                    id=f"c{idx}",
                    start=float(seg["start"]),
                    end=float(seg["end"]),
                    text=str(seg["text"]),
                )
                for idx, seg in enumerate(san.segments)
            ]
        else:
            filtered_cues = [c for c in parsed_cues if not is_non_speech_sfx_cue(c.text)]
            cues = [
                SubtitleCue(id=f"c{idx}", start=c.start, end=c.end, text=c.text)
                for idx, c in enumerate(filtered_cues)
            ]
        translations = {}
        resolved_source_lang = source_language

    sample_text = "\n".join(c.text for c in cues[:40])
    simplified_changed = False
    if is_chinese_context(resolved_source_lang, sample_text):
        for cue in cues:
            simp_text = to_simplified_chinese(cue.text)
            if simp_text != cue.text:
                cue.text = simp_text
                simplified_changed = True
        if resolved_source_lang.lower().replace("_", "-") in {
            "zh-hant",
            "zh-tw",
            "zh-hk",
            "zh-mo",
        }:
            resolved_source_lang = "zh-Hans"
            simplified_changed = True
        sample_text = "\n".join(c.text for c in cues[:40])

    needs_translit, translit_kind = resolve_transliteration_info(resolved_source_lang, sample_text)
    if (
        needs_translit
        and base_lang(resolved_source_lang) not in NON_LATIN_LANG_KINDS
        and not any(has_non_latin_script(c.text) for c in cues)
    ):
        needs_translit = False
        translit_kind = None

    if not cues:
        pack = {
            "schema_version": SCHEMA_VERSION,
            "video_key": video_key,
            "source_relpath": source_relpath,
            "source_sha256": source_sha256,
            "source_language": resolved_source_lang,
            "needs_transliteration": needs_translit,
            "transliteration_kind": translit_kind,
            "cues": [],
            "translations": {},
        }
        return pack, not reuse_existing

    if needs_translit:
        if force:
            missing_translit_indices = [
                idx for idx, c in enumerate(cues) if has_non_latin_script(c.text)
            ]
        else:
            missing_translit_indices = [
                idx
                for idx, c in enumerate(cues)
                if has_non_latin_script(c.text) and not (c.source_transliteration or "").strip()
            ]
    else:
        missing_translit_indices = []
    need_fetch_translit = bool(missing_translit_indices)

    meta_changed = reuse_existing and (
        bool(existing_pack.get("needs_transliteration")) != needs_translit  # type: ignore[union-attr]
        or existing_pack.get("transliteration_kind") != translit_kind  # type: ignore[union-attr]
    )

    missing_targets: list[str] = []
    for tl in target_langs:
        if base_lang(tl) == base_lang(resolved_source_lang):
            continue
        existing_tr = translations.get(tl)
        if (
            not force
            and isinstance(existing_tr, dict)
            and isinstance(existing_tr.get("cues"), list)
            and len(existing_tr["cues"]) == len(cues)
        ):
            continue
        missing_targets.append(tl)

    if (
        reuse_existing
        and not missing_targets
        and not need_fetch_translit
        and not simplified_changed
        and not meta_changed
    ):
        return existing_pack, False  # type: ignore[return-value]

    def _run_batch(
        batch_lines: list[str], sl: str, tl: str, want_rm: bool
    ) -> tuple[list[str], list[str | None], str | None]:
        if translate_fn is not None:
            return translate_fn(batch_lines, sl, tl, want_rm)
        active_client = client or GoogleTranslateWebClient()
        return active_client.translate_batch(batch_lines, sl, tl, need_transliteration=want_rm)

    sl_param = to_google_lang_code(resolved_source_lang)
    chunks = _chunk_cues(cues, max_chars=chunk_max_chars, max_items=chunk_max_items)
    detected_from_api: str | None = None

    def _run_chunks(
        sl: str,
        tl: str,
        want_rm: bool,
        target_chunks: list[list[int]] | None = None,
    ) -> list[tuple[list[int], list[str], list[str | None], str | None]]:
        active_chunks = target_chunks if target_chunks is not None else chunks
        if chunk_executor is not None:
            futures = [
                (
                    chunk,
                    chunk_executor.submit(
                        _run_batch, [cues[i].text for i in chunk], sl, tl, want_rm
                    ),
                )
                for chunk in active_chunks
            ]
            results: list[tuple[list[int], list[str], list[str | None], str | None]] = []
            for chunk, fut in futures:
                t_out, r_out, det = fut.result()
                results.append((chunk, t_out, r_out, det))
            return results
        results = []
        for chunk in active_chunks:
            t_out, r_out, det = _run_batch([cues[i].text for i in chunk], sl, tl, want_rm)
            results.append((chunk, t_out, r_out, det))
        return results

    # Translate every missing target language (piggybacking transliteration on the first pass)
    for target_idx, tl in enumerate(missing_targets):
        tl_param = to_google_lang_code(tl)
        want_rm = need_fetch_translit and target_idx == 0
        translated_lines: list[str] = [""] * len(cues)
        for chunk, t_out, r_out, det in _run_chunks(sl_param, tl_param, want_rm):
            if det and not detected_from_api:
                detected_from_api = normalize_lang_code(det)
            for pos, cue_idx in enumerate(chunk):
                translated_lines[cue_idx] = (t_out[pos] or "").strip()
                if want_rm and r_out[pos]:
                    cues[cue_idx].source_transliteration = str(r_out[pos]).strip()
        if want_rm:
            missing_translit_indices = [
                idx
                for idx in missing_translit_indices
                if not (cues[idx].source_transliteration or "").strip()
            ]
            need_fetch_translit = bool(missing_translit_indices)
        effective_provider = (
            client.last_provider if isinstance(client, HybridSubtitleTranslator) else provider_label
        )
        translations[tl] = {
            "provider": effective_provider,
            "generated_at": _utc_now(),
            "cues": translated_lines,
        }

    # If source_lang == target_lang (or partial Pinyin backfill): fetch ONLY missing non-Latin cues
    if need_fetch_translit and missing_translit_indices:
        probe_tl = "en" if base_lang(resolved_source_lang) != "en" else "vi"
        rm_chunks = _chunk_cues(
            cues,
            max_chars=chunk_max_chars,
            max_items=chunk_max_items,
            indices=missing_translit_indices,
        )
        for chunk, _, r_out, det in _run_chunks(sl_param, probe_tl, True, target_chunks=rm_chunks):
            if det and not detected_from_api:
                detected_from_api = normalize_lang_code(det)
            for pos, cue_idx in enumerate(chunk):
                if r_out[pos]:
                    cues[cue_idx].source_transliteration = str(r_out[pos]).strip()

    if resolved_source_lang == "auto" and detected_from_api:
        resolved_source_lang = detected_from_api
        needs_translit, translit_kind = resolve_transliteration_info(
            resolved_source_lang, sample_text
        )

    pack_cues: list[dict[str, Any]] = []
    for cue in cues:
        entry: dict[str, Any] = {
            "id": cue.id,
            "start": cue.start,
            "end": cue.end,
            "text": cue.text,
        }
        if cue.source_transliteration:
            entry["sourceTransliteration"] = cue.source_transliteration
        pack_cues.append(entry)

    pack = {
        "schema_version": SCHEMA_VERSION,
        "video_key": video_key,
        "source_relpath": source_relpath,
        "source_sha256": source_sha256,
        "source_language": resolved_source_lang,
        "needs_transliteration": needs_translit,
        "transliteration_kind": translit_kind,
        "cues": pack_cues,
        "translations": translations,
    }
    return pack, True


def translate_warehouse_subtitles(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    target_langs: list[str] | None = None,
    video_keys: list[str] | None = None,
    limit: int | None = None,
    concurrency: int = 6,
    force: bool = False,
    provider: str = "auto",
    translate_fn: TranslateBatchFn | None = None,
    verbose: bool = False,
) -> dict[str, Any]:
    """Batch-generate `sub_pack.json` and `sub_translated_<lang>.vtt` across the warehouse."""
    from feedcrawler.warehouse import (
        _load_manifest,
        _sync_manifest_to_db,
        _upsert_asset_entry,
        _write_text_atomic,
        checksum,
        connect_db,
        init_warehouse,
        load_bundle_subtitle_sources,
        relpath_posix,
        resolve_relpath,
    )

    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    resolved_targets = [
        lang
        for lang in (normalize_lang_code(t) for t in (target_langs or parse_target_langs_env()))
        if lang
    ]
    if not resolved_targets:
        resolved_targets = list(DEFAULT_TARGET_LANGS)

    with connect_db(root) as conn:
        video_query = """
            SELECT video_key, bundle_relpath, video_language, has_vocals, lyrics_status,
                   duration_sec, audio_type
            FROM videos
        """
        params: list[Any] = []
        if video_keys:
            placeholders = ",".join("?" for _ in video_keys)
            video_query += f" WHERE video_key IN ({placeholders})"
            params.extend(video_keys)
        video_query += " ORDER BY video_key ASC"
        video_rows = [dict(r) for r in conn.execute(video_query, tuple(params)).fetchall()]

        asset_rows = [
            dict(r)
            for r in conn.execute(
                """
                SELECT video_key, role, relpath, sha256, size_bytes, media_type
                FROM assets
                WHERE role IN ('subtitle', 'subtitle_pack', 'subtitle_translation')
                ORDER BY relpath ASC
                """
            ).fetchall()
        ]
        transcript_rows = [
            dict(r)
            for r in conn.execute(
                "SELECT video_key, relpath, language, source FROM transcripts"
            ).fetchall()
        ]

    assets_by_vk: dict[str, list[dict[str, Any]]] = {}
    for row in asset_rows:
        assets_by_vk.setdefault(str(row["video_key"]), []).append(row)

    tr_langs_by_vk: dict[str, dict[str, str | None]] = {}
    tr_sources_by_vk: dict[str, dict[str, str | None]] = {}
    for row in transcript_rows:
        vk_key = str(row["video_key"])
        rel_key = str(row["relpath"])
        tr_langs_by_vk.setdefault(vk_key, {})[rel_key] = row.get("language")
        tr_sources_by_vk.setdefault(vk_key, {})[rel_key] = row.get("source")

    # Prepare work items
    work_items: list[dict[str, Any]] = []
    skipped_instrumental = 0
    skipped_no_sub = 0
    skipped_already_done = 0

    for vrow in video_rows:
        vk = str(vrow["video_key"])
        if vrow.get("lyrics_status") == "instrumental" or vrow.get("has_vocals") == 0:
            skipped_instrumental += 1
            continue
        vk_assets = assets_by_vk.get(vk) or []
        sub_assets = [a for a in vk_assets if a.get("role") == "subtitle"]
        bundle_dir = resolve_relpath(root, str(vrow["bundle_relpath"]))
        bundle_sub_sources = (
            load_bundle_subtitle_sources(
                bundle_dir, [str(a.get("relpath") or "") for a in sub_assets]
            )
            if len(sub_assets) > 1
            else {}
        )
        translated_names = {
            name for name, src in bundle_sub_sources.items() if src == "platform_translated"
        }
        primary = choose_primary_subtitle_asset(
            sub_assets,
            video_language=vrow.get("video_language"),
            transcript_sources=tr_sources_by_vk.get(vk),
            translated_names=translated_names,
        )
        if not primary:
            skipped_no_sub += 1
            continue
        if vrow.get("audio_type") == "ambient_only" and Path(
            str(primary["relpath"])
        ).name.lower().startswith("asr_"):
            skipped_instrumental += 1
            continue

        sub_path = resolve_relpath(root, str(primary["relpath"]))
        if not sub_path.is_file():
            skipped_no_sub += 1
            continue

        pack_path = bundle_dir / "transcripts" / "sub_pack.json"
        existing_pack: dict[str, Any] | None = None
        if pack_path.is_file():
            try:
                existing_pack = json.loads(pack_path.read_text(encoding="utf-8"))
            except Exception:
                existing_pack = None

        # Fast skip check before queuing network work
        if (
            not force
            and isinstance(existing_pack, dict)
            and existing_pack.get("schema_version") == SCHEMA_VERSION
            and existing_pack.get("source_relpath") == str(primary["relpath"])
            and existing_pack.get("source_sha256") == str(primary["sha256"])
        ):
            src_lang_existing = str(existing_pack.get("source_language") or "")
            cues_existing = existing_pack.get("cues") or []
            tr_existing = existing_pack.get("translations") or {}
            needs_rm_existing = bool(existing_pack.get("needs_transliteration"))
            has_non_latin_cues = any(
                isinstance(c, dict) and has_non_latin_script(str(c.get("text") or ""))
                for c in cues_existing
            )
            missing_non_latin_rm = any(
                isinstance(c, dict)
                and has_non_latin_script(str(c.get("text") or ""))
                and not str(c.get("sourceTransliteration") or "").strip()
                for c in cues_existing
            )
            bogus_needs_rm = (
                needs_rm_existing
                and not has_non_latin_cues
                and base_lang(src_lang_existing) not in NON_LATIN_LANG_KINDS
            )
            all_targets_ready = all(
                base_lang(tl) == base_lang(src_lang_existing)
                or (
                    isinstance(tr_existing.get(tl), dict)
                    and len(tr_existing[tl].get("cues") or []) == len(cues_existing)
                )
                for tl in resolved_targets
            )
            if (
                all_targets_ready
                and (not needs_rm_existing or not missing_non_latin_rm)
                and not bogus_needs_rm
            ):
                # A previous run may have stopped after writing JSON but before
                # publishing its sidecars or committing the asset index.
                expected = [pack_path] + [
                    pack_path.parent / f"sub_translated_{lang}.vtt"
                    for lang, translation in tr_existing.items()
                    if isinstance(translation, dict) and translation.get("cues")
                ]
                indexed = {a["relpath"]: a["sha256"] for a in vk_assets}
                manifest = _load_manifest(bundle_dir)
                recorded = (
                    {a["relpath"]: a.get("sha256") for a in manifest.get("assets", [])}
                    if manifest
                    else indexed
                )
                if cues_existing and all(
                    path.is_file()
                    and indexed.get(relpath_posix(root, path))
                    == recorded.get(relpath_posix(root, path))
                    == checksum(path)
                    for path in expected
                ):
                    skipped_already_done += 1
                    continue

        work_items.append(
            {
                "video_key": vk,
                "bundle_dir": bundle_dir,
                "source_relpath": str(primary["relpath"]),
                "source_sha256": str(primary["sha256"]),
                "sub_path": sub_path,
                "pack_path": pack_path,
                "existing_pack": existing_pack,
                "video_language": vrow.get("video_language"),
                "duration_sec": vrow.get("duration_sec"),
                "audio_type": vrow.get("audio_type"),
                "tr_langs": tr_langs_by_vk.get(vk) or {},
            }
        )

    # Process smaller subtitles first so zero-API & short videos persist immediately,
    # while large multi-chunk videos fan out across the shared chunk_executor.
    work_items.sort(key=lambda item: int(item["sub_path"].stat().st_size))

    if limit is not None and limit >= 0:
        work_items = work_items[:limit]

    summary: dict[str, Any] = {
        "target_langs": resolved_targets,
        "selected": len(work_items),
        "processed": 0,
        "translated_videos": 0,
        "transliterated_videos": 0,
        "skipped_already_done": skipped_already_done,
        "skipped_instrumental": skipped_instrumental,
        "skipped_no_subtitle": skipped_no_sub,
        "failed": [],
    }
    if not work_items:
        return summary

    llm_client = (
        OpenAICompatibleBatchTranslator.from_env()
        if translate_fn is None and provider in {"auto", "llm"}
        else None
    )
    agy_client = (
        AgyCliSubtitleTranslator.from_env()
        if translate_fn is None and provider in {"auto", "agy"}
        else None
    )
    client = HybridSubtitleTranslator(
        provider=provider, llm_client=llm_client, agy_client=agy_client
    )
    provider_label = (
        "agy_cli"
        if provider == "agy"
        else ("llm_batch" if provider == "llm" else "google_translate_web")
    )
    db_lock = threading.Lock()
    progress_count = 0
    chunk_workers = max(1, min(32, int(concurrency)))
    video_workers = chunk_workers
    use_google_chunks = provider == "google" or (
        provider == "auto" and llm_client is None and agy_client is None
    )
    use_agy_chunks = provider == "agy" or (provider == "auto" and agy_client is not None)
    chunk_max_items = 90 if use_google_chunks else (80 if use_agy_chunks else 25)
    chunk_max_chars = 3800 if use_google_chunks else (5600 if use_agy_chunks else 2400)

    def _process_one(
        item: dict[str, Any], chunk_executor: ThreadPoolExecutor | None
    ) -> tuple[str, dict[str, Any] | None, str | None]:
        vk = item["video_key"]
        try:
            raw_text = item["sub_path"].read_text(encoding="utf-8", errors="replace")
            cues_preview = parse_subtitle_cues(raw_text)
            sample = "\n".join(c.text for c in cues_preview[:40])
            source_lang = resolve_source_language(
                subtitle_relpath=item["source_relpath"],
                transcript_languages=item["tr_langs"],
                video_language=item["video_language"],
                sample_text=sample,
            )
            pack, _ = build_subtitle_pack_for_video(
                video_key=vk,
                source_relpath=item["source_relpath"],
                source_sha256=item["source_sha256"],
                raw_subtitle_text=raw_text,
                source_language=source_lang,
                target_langs=resolved_targets,
                existing_pack=item["existing_pack"],
                force=force,
                translate_fn=translate_fn,
                client=client,
                provider_label=provider_label,
                chunk_executor=chunk_executor,
                chunk_max_items=chunk_max_items,
                chunk_max_chars=chunk_max_chars,
                duration_sec=item.get("duration_sec"),
                audio_type=item.get("audio_type"),
            )
            if not (pack.get("cues") or []):
                return vk, pack, None

            # Write sub_pack.json + per-language WebVTT sidecars atomically
            pack_path: Path = item["pack_path"]
            pack_sha, pack_size = _write_text_atomic(
                pack_path, json.dumps(pack, ensure_ascii=False, separators=(",", ":")) + "\n"
            )
            pack_rel = relpath_posix(root, pack_path)

            cues_objs = [
                SubtitleCue(
                    id=str(c["id"]),
                    start=float(c["start"]),
                    end=float(c["end"]),
                    text=str(c["text"]),
                    source_transliteration=c.get("sourceTransliteration"),
                )
                for c in pack.get("cues") or []
            ]

            written_vtts: list[tuple[str, str, int]] = []
            for tl, tr_data in (pack.get("translations") or {}).items():
                if not re.fullmatch(r"[A-Za-z0-9_-]+", tl):
                    raise ValueError("invalid_translation_language")
                tr_cues = tr_data.get("cues") if isinstance(tr_data, dict) else None
                if not isinstance(tr_cues, list) or not tr_cues:
                    continue
                vtt_text = build_webvtt(cues_objs, [str(x) for x in tr_cues], tl)
                vtt_path = item["bundle_dir"] / "transcripts" / f"sub_translated_{tl}.vtt"
                vtt_sha, vtt_size = _write_text_atomic(vtt_path, vtt_text)
                written_vtts.append((relpath_posix(root, vtt_path), vtt_sha, vtt_size))

            # Commit manifest + warehouse SQLite safely under lock
            now = _utc_now()
            with db_lock:
                bundle_dir: Path = item["bundle_dir"]
                manifest = _load_manifest(bundle_dir)
                if manifest:
                    assets_list = manifest.setdefault("assets", [])
                    _upsert_asset_entry(
                        assets_list,
                        role="subtitle_pack",
                        relpath=pack_rel,
                        sha256=pack_sha,
                        size_bytes=pack_size,
                        media_type="application/json",
                        verified_at=now,
                    )
                    for vtt_rel, vtt_sha, vtt_size in written_vtts:
                        _upsert_asset_entry(
                            assets_list,
                            role="subtitle_translation",
                            relpath=vtt_rel,
                            sha256=vtt_sha,
                            size_bytes=vtt_size,
                            media_type="text/vtt",
                            verified_at=now,
                        )
                    manifest["updated_at"] = now
                    _write_text_atomic(
                        bundle_dir / "manifest.json",
                        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
                    )
                    with connect_db(root) as conn:
                        _sync_manifest_to_db(conn, root, manifest)
                        conn.commit()
                else:
                    # Fallback if manifest.json missing: upsert asset rows directly
                    with connect_db(root) as conn:
                        conn.execute(
                            """
                            INSERT INTO assets (
                              asset_id, video_key, role, relpath, sha256,
                              size_bytes, media_type, verified_at
                            )
                            VALUES (?, ?, 'subtitle_pack', ?, ?, ?, 'application/json', ?)
                            ON CONFLICT(relpath) DO UPDATE SET
                              role=excluded.role, sha256=excluded.sha256,
                              size_bytes=excluded.size_bytes, media_type=excluded.media_type,
                              verified_at=excluded.verified_at
                            """,
                            (f"{vk}:{pack_rel}", vk, pack_rel, pack_sha, pack_size, now),
                        )
                        for vtt_rel, vtt_sha, vtt_size in written_vtts:
                            conn.execute(
                                """
                                INSERT INTO assets (
                                  asset_id, video_key, role, relpath, sha256,
                                  size_bytes, media_type, verified_at
                                )
                                VALUES (?, ?, 'subtitle_translation', ?, ?, ?, 'text/vtt', ?)
                                ON CONFLICT(relpath) DO UPDATE SET
                                  role=excluded.role, sha256=excluded.sha256,
                                  size_bytes=excluded.size_bytes, media_type=excluded.media_type,
                                  verified_at=excluded.verified_at
                                """,
                                (f"{vk}:{vtt_rel}", vk, vtt_rel, vtt_sha, vtt_size, now),
                            )
                        conn.execute(
                            "UPDATE videos SET updated_at = ? WHERE video_key = ?", (now, vk)
                        )
                        conn.commit()

            return vk, pack, None
        except Exception as exc:  # noqa: BLE001
            return vk, None, str(exc)

    with (
        ThreadPoolExecutor(max_workers=chunk_workers) as chunk_executor,
        ThreadPoolExecutor(max_workers=video_workers) as video_executor,
    ):
        futures = [
            video_executor.submit(_process_one, item, chunk_executor if chunk_workers > 1 else None)
            for item in work_items
        ]
        for fut in as_completed(futures):
            vk, pack, err = fut.result()
            progress_count += 1
            if err:
                summary["failed"].append({"video_key": vk, "error": err[:240]})
            elif pack is not None:
                summary["processed"] += 1
                if pack.get("translations"):
                    summary["translated_videos"] += 1
                if any(c.get("sourceTransliteration") for c in pack.get("cues") or []):
                    summary["transliterated_videos"] += 1
            if verbose and (progress_count % 25 == 0 or progress_count == len(work_items)):
                print(
                    f"[subtitle-translate] {progress_count}/{len(work_items)} "
                    f"ok={summary['processed']} tr={summary['translated_videos']} "
                    f"rm={summary['transliterated_videos']} fail={len(summary['failed'])}",
                    flush=True,
                )

    return summary
