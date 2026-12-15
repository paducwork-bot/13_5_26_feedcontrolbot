"""Unified Silero VAD pre-filtering and Whisper ASR / subtitle hallucination sanitizer.

Root-cause defense against Whisper hallucinations on silent, ambient, music-only, and
zero-padded 30-second Mel windows:

1. Pre-ASR Silero VAD (`detect_speech_clip_timestamps` / `transcribe_audio_with_vad`):
   - Skips Whisper completely when no real speech exists in the audio (`clips == []`).
   - Otherwise passes merged VAD speech intervals as `clip_timestamps` to `mlx_whisper`,
     preventing Whisper from hallucinating over silence gaps, beats, or trailing dead air.
2. Post-ASR Segment & Transcript Sanitizer (`sanitize_asr_segments`):
   - Strips known multi-lingual Whisper training-data outros/credits/watermarks
     (e.g. Vietnamese "Ghiền Mì Gõ" / "La La School", Chinese "明镜与点点栏目" /
     "优优独播剧场" / "字幕志愿者 李宗盛" / "中文字幕之舵", Russian "DimaTorzok" /
     "Музыка", English "Amara.org" / "Zither Harp", Korean "MBC 뉴스", Turkish "Altyazı M.K.").
   - Drops out-of-bounds timestamps (`start >= duration`), 30-second Mel-window ghosts,
     intra-segment stutter collapses, adjacent-segment repetition loops (while preserving
     legitimate 2x-4x language-learning drills), Unicode corruption (`\\ufffd`), multi-script
     decoder meltdown, and catastrophic low-confidence chunks.
3. Non-speech SFX Tag Filter (`is_non_speech_sfx_cue`):
   - Optionally filters standalone bracketed sound-effect annotations such as `[Music]`,
     `[musik]`, `[Âm nhạc]`, `[Applause]`, and `[Laughter]` across subtitle tracks.
"""

from __future__ import annotations

import logging
import math
import os
import re
import subprocess
import unicodedata
import warnings
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

LOGGER = logging.getLogger(__name__)

_SILERO_VAD_CACHE: Any = None
_LOCAL_WHISPER_CACHE: dict[str, str] = {}

_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
_KANA_RE = re.compile(r"[\u3040-\u30ff\u31f0-\u31ff]")
_HANGUL_RE = re.compile(r"[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]")
_CYRILLIC_RE = re.compile(r"[\u0400-\u04ff]")
_ARABIC_RE = re.compile(r"[\u0600-\u06ff\u0750-\u077f]")
_HEBREW_RE = re.compile(r"[\u0590-\u05ff]")
_GREEK_RE = re.compile(r"[\u0370-\u03ff]")
_THAI_RE = re.compile(r"[\u0e00-\u0e7f]")
_DEVANAGARI_RE = re.compile(r"[\u0900-\u097f]")
_LATIN_WORD_RE = re.compile(r"[A-Za-zÀ-ÖØ-öø-ÿĀ-žḀ-ỿ]+")
_VI_DIACRITIC_RE = re.compile(
    r"[ăâđêôơưĂÂĐÊÔƠƯàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]"
)
_ALNUM_RE = re.compile(r"[\w\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]", re.UNICODE)
_WORD_NORM_RE = re.compile(
    r"[^\w\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+", re.UNICODE
)

# Always-hallucination Whisper training-data watermarks, outros, credits & audio tags.
# These never represent authentic spoken dialogue in short-form/long-form creator videos.
_ALWAYS_HALLUCINATION_PATTERNS: tuple[re.Pattern[str], ...] = (
    # Vietnamese Whisper training-data outros & fan-sub credits
    re.compile(
        r"hãy\s+(?:subscribe|đăng\s+k[ýí])\s+(?:cho\s+)?kênh\b.*?"
        r"(?:ghiền\s+mì\s+gõ|la\s+la\s+school|faptv|để\s+không\s+bỏ\s+lỡ)",
        re.IGNORECASE,
    ),
    re.compile(
        r"(?:ghiền\s+mì\s+gõ|la\s+la\s+school)\s+để\s+không\s+bỏ\s+lỡ\s+những\s+video\s+hấp\s+dẫn",
        re.IGNORECASE,
    ),
    re.compile(
        r"^\s*(?:người\s+dịch|biên\s+dịch|phụ\s+đề(?:\s+tiếng\s+việt)?\s+bởi)\s*[:：]\s*\S+",
        re.IGNORECASE,
    ),
    # Chinese Whisper training-data outros, Mingjing, YoYo TV, volunteer subtitle credits
    re.compile(r"请不吝点赞[\s,，]*订阅[\s,，]*转发[\s,，]*打赏支持明镜"),
    re.compile(r"打赏支持明镜与点点栏目"),
    re.compile(r"明镜需要您的支持[\s,，]*欢迎订阅明镜"),
    re.compile(r"^\s*(?:请不吝点赞|明镜没有打开|感谢订阅明镜)\s*[.。!！]*\s*$"),
    re.compile(r"优优独播剧场"),
    re.compile(r"yoyo\s+television\s+series\s+exclusive", re.IGNORECASE),
    re.compile(r"^\s*(?:中文)?字幕(?:志愿者|提供|制作|组|校对|翻译|之舵)(?:[\s:：\-].*)?$"),
    re.compile(r"^\s*中文字幕\s+李宗盛\b.*"),
    re.compile(r"^\s*(?:作词|作曲|编曲)(?:[\s/·,，]*(?:作词|作曲|编曲))*\s+李宗盛\b.*"),
    re.compile(r"(?:由\s*amara\.org\s*社[群区].*字幕|字幕由\s*amara\.org)", re.IGNORECASE),
    # Russian Whisper fan-sub credits & audio descriptions
    re.compile(r"субтитры\s+(?:создавал|сделал|делал|подогнал|подготовил)\b", re.IGNORECASE),
    re.compile(r"\bdimatorzok\b", re.IGNORECASE),
    re.compile(r"^\s*редактор\s+субтитров\b", re.IGNORECASE),
    re.compile(r"^\s*музыкальная\s+заставка\s*[.!?…]*\s*$", re.IGNORECASE),
    re.compile(
        r"^\s*(?:(?:динамичная|спокойная|вес[её]лая|тревожная|грустная|ритмичная|мелодичная)\s+)?"
        r"музыка\s*[.!?…]*\s*$",
        re.IGNORECASE,
    ),
    # English Whisper Amara credits & sound tags
    re.compile(r"subtitles?\s+by\s+(?:the\s+)?amara\.org\b", re.IGNORECASE),
    re.compile(r"^\s*(?:subtitled|captioned|transcribed|translated)\s+by\b.*", re.IGNORECASE),
    re.compile(
        r"^\s*(?:zither\s+harp|outro\s+music|intro\s+music|background\s+music|"
        r"music\s+playing|music|intro|foreign|silence|applause|laughter)\s*[.!?…]*\s*$",
        re.IGNORECASE,
    ),
    # Korean Whisper news/credit hallucinations
    re.compile(r"mbc\s*뉴스\s*이덕영", re.IGNORECASE),
    re.compile(r"^\s*이\s*시각\s*세계였습니다\s*[.!?…]*\s*$"),
    re.compile(r"^\s*(?:한글)?자막\s*(?:제공|제작|번역|by)\b.*", re.IGNORECASE),
    # Japanese / Turkish / Spanish / German / French / Portuguese Whisper credits & music tags
    re.compile(r"^\s*(?:音楽|música)\s*[.。!?…]*\s*$", re.IGNORECASE),
    re.compile(r"^\s*altyazı\s+m\.?\s*k\.?\s*$", re.IGNORECASE),
    re.compile(r"^\s*subtítulos\s+realizados\s+por\b.*", re.IGNORECASE),
    re.compile(r"^\s*untertitel\s+(?:der|von)\s+amara\.org\b.*", re.IGNORECASE),
    re.compile(r"^\s*sous-titres\s+réalisés\s+par\b.*", re.IGNORECASE),
    re.compile(r"^\s*legendas\s+pela\s+comunidade\s+amara\.org\b.*", re.IGNORECASE),
)

# Context-sensitive generic Whisper outro / filler phrases.
# Only dropped when they occur as a 30s-window fill, past video end, in non-speech audio,
# or when they make up the entire transcript (never dropped mid-sentence in real speech).
_CONTEXTUAL_HALLUCINATION_EXACT: frozenset[str] = frozenset(
    {
        "thank you",
        "thanks for watching",
        "thank you for watching",
        "thank you for watching this",
        "please subscribe",
        "like and subscribe",
        "we ll be right back",
        "well be right back",
        "we ll see you next time",
        "well see you next time",
        "see you next time",
        "the end",
        "bye",
        "bye bye",
        "you",
        "oh",
        "uh",
        "um",
        "ah",
        "hm",
        "hmm",
        "and",
        "so",
        "suscríbete al canal",
        "gracias por ver",
        "gracias por ver el video",
        "terima kasih telah menonton",
        "jangan lupa subscribe",
        "ご視聴ありがとうございました",
        "チャンネル登録お願いします",
        "ありがとうございました",
        "다음 영상에서 만나요",
        "시청해주셔서 감사합니다",
        "시청해 주셔서 감사합니다",
        "구독과 좋아요 부탁드립니다",
        "감사합니다",
        "谢谢观看",
        "感谢观看",
        "感谢收看",
        "谢谢大家",
        "谢谢收看",
        "продолжение следует",
        "спасибо за просмотр",
        "подписывайтесь на канал",
        "điểm đăng ký kênh để nhận thêm những video mới nhất",
        "đăng ký kênh để ủng hộ kênh của mình nhé",
        "cảm ơn các bạn đã theo dõi",
        "cảm ơn bạn đã theo dõi",
        "cảm ơn các bạn đã theo dõi và hẹn gặp lại",
        "vielen dank fürs zuschauen",
        "merci d avoir regardé",
        "양파",
        "ん",
    }
)

# Tokens notorious for Whisper repetition loops (drop runs >= 3).
_REPEAT_HALLUCINATION_TOKENS: frozenset[str] = frozenset(
    {"양파", "ん", "oh", "uh", "ah", "um", "hm", "hmm", "mhm", "the", "that", "we", "i", "you"}
)

# Standalone bracketed sound-effect / non-speech tags (e.g. YouTube auto-captions `[musik]`).
_SFX_TAG_BODY_RE = re.compile(
    r"^(?:"
    r"music|musik|âm\s*nhạc|nhạc|nhạc\s*nền|音乐|音楽|음악|música|музыка|"
    r"singing|singen|ca\s*hát|hát|chơi\s*nhạc|"
    r"applause|applaus|vỗ\s*tay|tiếng\s*vỗ\s*tay|掌声|"
    r"laughter|laughing|gelächter|lachen|cười|tiếng\s*cười|cười\s*khịt\s*mũi|笑声|"
    r"cheering|jubel|reo\s*hò|hoan\s*hô|"
    r"sighs?|seufzt|thở\s*dài|gasps?|japst|thở\s*hổn\s*hển|"
    r"sighs?\s+and\s+gasps?|cheering\s+and\s+applause|"
    r"snorts?|schnauben|khịt\s*mũi|clears?\s+throat|hắng\s*giọng(?:\s+và\s+khịt\s*mũi)?|"
    r"schreien|screaming|gào\s*thét|glocke|bell|chuông|"
    r"coughing|coughs?|ho|sneezing|hắt\s*hơi|silence|im\s*lặng|chỉ\s*có\s*nhạc|"
    r"foreign|inaudible|unintelligible|♪+|♫+"
    r")$",
    re.IGNORECASE,
)
_BRACKET_TOKEN_RE = re.compile(r"[\[\(【（]([^\]\)】）]{1,40})[\]\)】）]")
_PURE_NOTES_RE = re.compile(r"^[\s♪♫🎵🎶\-–—•*.,!?:;…~]+$")

# Intra-segment stutter / decoder collapse regexes.
_CHAR_STUTTER_RE = re.compile(r"(.)\1{11,}")
_UNIT_STUTTER_RE = re.compile(r"([^\s]{2,8})\1{5,}")
_WORD_STUTTER_RE = re.compile(r"\b(\w+(?:[\s,，]+\w+){0,2})(?:[\s,，]+\1){5,}\b", re.IGNORECASE)
_SPACE_SINGLE_CHAR_STUTTER_RE = re.compile(
    r"([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\w])(?:\s+\1){6,}",
    re.IGNORECASE,
)

# Short ASCII brand / tech acronyms that legitimately appear inside non-Latin speech.
_SHORT_TECH_ACRONYM_RE = re.compile(r"^[A-Z0-9]{1,5}$")


@dataclass(frozen=True)
class SanitizeResult:
    segments: list[dict[str, Any]] = field(default_factory=list)
    raw_count: int = 0
    dropped_count: int = 0
    reasons: dict[str, int] = field(default_factory=dict)
    whole_transcript_rejected: bool = False


def normalize_for_hallucination_check(text: str) -> str:
    """Normalize text for exact hallucination phrase comparison."""
    s = unicodedata.normalize("NFKC", str(text or "")).strip().lower()
    s = _WORD_NORM_RE.sub(" ", s)
    return re.sub(r"\s+", " ", s).strip()


def is_always_hallucination_text(text: str) -> bool:
    """Return True if *text* matches a known Whisper watermark/outro/credit hallucination."""
    cleaned = unicodedata.normalize("NFKC", str(text or "")).strip()
    if not cleaned:
        return True
    for pat in _ALWAYS_HALLUCINATION_PATTERNS:
        if pat.search(cleaned):
            return True
    return False


def is_contextual_hallucination_text(text: str) -> bool:
    """Return True if *text* is a generic outro/filler phrase when isolated or in silence."""
    norm = normalize_for_hallucination_check(text)
    if not norm:
        return True
    return norm in _CONTEXTUAL_HALLUCINATION_EXACT


def is_non_speech_sfx_cue(text: str) -> bool:
    """Return True if *text* contains only sound-effect tags (`[Music]`, `[musik]`, `♪`, etc.)."""
    raw = unicodedata.normalize("NFKC", str(text or "")).strip()
    if not raw:
        return True
    if _PURE_NOTES_RE.match(raw):
        return True
    tokens = _BRACKET_TOKEN_RE.findall(raw)
    if not tokens:
        return False
    remainder = _BRACKET_TOKEN_RE.sub("", raw).strip()
    if remainder and not _PURE_NOTES_RE.match(remainder):
        return False
    return all(bool(_SFX_TAG_BODY_RE.match(tok.strip())) for tok in tokens)


def _has_cjk_or_kana(text: str) -> bool:
    return bool(_CJK_RE.search(text) or _KANA_RE.search(text) or _HANGUL_RE.search(text))


def _has_intra_segment_stutter(text: str) -> bool:
    """Detect runaway single-char, n-gram, or word repetition loops inside a single cue."""
    cleaned = re.sub(r"\s+", " ", unicodedata.normalize("NFKC", text)).strip()
    if len(cleaned) < 8:
        return False
    if _CHAR_STUTTER_RE.search(cleaned):
        return True
    if _UNIT_STUTTER_RE.search(cleaned):
        return True
    if _WORD_STUTTER_RE.search(cleaned):
        return True
    if _SPACE_SINGLE_CHAR_STUTTER_RE.search(cleaned):
        return True
    return False


def _script_families(text: str) -> set[str]:
    """Identify distinct script families present in *text* (grouping Han+Kana as 'cjk')."""
    families: set[str] = set()
    if _CJK_RE.search(text) or _KANA_RE.search(text):
        families.add("cjk")
    if _HANGUL_RE.search(text):
        families.add("hangul")
    if _CYRILLIC_RE.search(text):
        families.add("cyrillic")
    if _ARABIC_RE.search(text):
        families.add("arabic")
    if _HEBREW_RE.search(text):
        families.add("hebrew")
    if _GREEK_RE.search(text):
        families.add("greek")
    if _THAI_RE.search(text):
        families.add("thai")
    if _DEVANAGARI_RE.search(text):
        families.add("devanagari")
    latin_words = _LATIN_WORD_RE.findall(text)
    # Ignore tiny uppercase acronyms (AI, TV, CEO, MBC, iOS) when computing script mixing
    meaningful_latin = [
        w
        for w in latin_words
        if len(w) >= 3 and not _SHORT_TECH_ACRONYM_RE.match(w) and w.lower() not in {"ios", "app"}
    ]
    if meaningful_latin:
        if _VI_DIACRITIC_RE.search(text):
            families.add("latin_vi")
        else:
            families.add("latin")
    return families


def _is_multiscript_gibberish(text: str, avg_logprob: float | None = None) -> bool:
    """Detect Whisper multilingual decoder meltdowns (mixed incompatible scripts in one cue)."""
    if "\ufffd" in text:
        return True
    cleaned = text.strip()
    if len(cleaned) > 100:
        return False
    fams = _script_families(cleaned)
    if len(fams) >= 3:
        return True
    if len(fams) == 2:
        # CJK + Latin is common in bilingual tech speech; only flag when logprob is poor
        if fams == {"cjk", "latin"}:
            return avg_logprob is not None and avg_logprob <= -1.6
        # Hangul + Latin / Vietnamese + Latin are also used in bilingual videos; flag if low logprob
        if fams in ({"hangul", "latin"}, {"latin_vi", "latin"}):
            return avg_logprob is not None and avg_logprob <= -1.2
        # Any other two-script mix (e.g. Cyrillic+CJK, Greek+Latin, Arabic+CJK, CJK+Vietnamese)
        # in a short ASR cue (<= 65 chars) is a Whisper hallucination artifact.
        if len(cleaned) <= 65:
            return True
    return False


def _is_punct_or_empty(text: str) -> bool:
    return not bool(_ALNUM_RE.search(text))


def _segment_duration(seg: dict[str, Any]) -> float:
    return max(0.0, float(seg.get("end") or 0.0) - float(seg.get("start") or 0.0))


def sanitize_asr_segments(
    segments: list[dict[str, Any]],
    *,
    duration_sec: float | None = None,
    audio_type: str | None = None,
    filter_sfx_tags: bool = True,
) -> SanitizeResult:
    """Filter hallucinated, corrupted, looping, and out-of-bounds Whisper ASR segments.

    Preserves all valid spoken cues and clamps trailing timestamps to ``duration_sec``.
    """
    raw_non_empty = [
        dict(s) for s in segments if isinstance(s, dict) and str(s.get("text") or "").strip()
    ]
    raw_count = len(raw_non_empty)
    if raw_count == 0:
        return SanitizeResult(segments=[], raw_count=0, dropped_count=0)

    dur = float(duration_sec) if duration_sec is not None and duration_sec > 0 else None
    reasons: Counter[str] = Counter()
    kept: list[dict[str, Any]] = []

    for seg in raw_non_empty:
        text = re.sub(r"\s+", " ", str(seg.get("text") or "")).strip()
        start = float(seg.get("start") or 0.0)
        end = float(seg.get("end") or start)
        span = max(0.0, end - start)

        nsp = seg.get("no_speech_prob")
        alp = seg.get("avg_logprob")
        nsp_f = float(nsp) if nsp is not None else None
        alp_f = float(alp) if alp is not None else None

        # 1. Punctuation-only / empty / pure SFX tag
        if _is_punct_or_empty(text):
            reasons["punct_only"] += 1
            continue
        if filter_sfx_tags and is_non_speech_sfx_cue(text):
            reasons["sfx_tag"] += 1
            continue

        # 2. Always-hallucination Whisper watermark/outro/credit phrases
        if is_always_hallucination_text(text):
            reasons["known_hallucination"] += 1
            continue

        # 3. Unicode corruption / multi-script decoder meltdown / extreme low confidence
        if "\ufffd" in text:
            reasons["unicode_replacement"] += 1
            continue
        if nsp_f is not None and nsp_f >= 0.75:
            reasons["high_no_speech_prob"] += 1
            continue
        if alp_f is not None and alp_f <= -7.5:
            reasons["extreme_low_logprob"] += 1
            continue
        if _is_multiscript_gibberish(text, avg_logprob=alp_f):
            reasons["multiscript_gibberish"] += 1
            continue

        # 4. Out-of-bounds timestamps & 30-second Mel-window ghosts
        if dur is not None:
            if start >= dur - 0.15:
                reasons["past_duration"] += 1
                continue
            if (dur - start) < 1.0 and (end - dur) >= 4.0:
                reasons["tail_window_ghost"] += 1
                continue

        overshot_dur = dur is not None and end > dur + 1.5
        is_long_window = span >= 24.0
        norm = normalize_for_hallucination_check(text)
        compact = re.sub(r"\s+", "", norm)
        words = norm.split()

        if is_contextual_hallucination_text(text) and (
            is_long_window or overshot_dur or audio_type in {"ambient_only", "silent"}
        ):
            reasons["contextual_outro_window"] += 1
            continue

        if is_long_window:
            if overshot_dur and len(compact) <= 25:
                reasons["long_window_overshoot"] += 1
                continue
            if len(compact) <= 4 or (
                not _has_cjk_or_kana(compact) and len(words) <= 2 and len(compact) <= 14
            ):
                reasons["long_window_sparse"] += 1
                continue

        # 5. Intra-segment stutter collapse
        if _has_intra_segment_stutter(text):
            reasons["intra_segment_stutter"] += 1
            continue

        # 6. Low-logprob stray non-CJK fragment (protects real short CJK lines in noisy chunks)
        if (
            alp_f is not None
            and alp_f <= -2.0
            and not _has_cjk_or_kana(compact)
            and len(words) <= 1
            and len(compact) <= 4
        ):
            reasons["low_logprob_fragment"] += 1
            continue

        # Clamp valid segment timestamps cleanly within [0, duration_sec]
        clean_start = max(0.0, round(start, 3))
        clean_end = max(clean_start + 0.05, round(end, 3))
        if dur is not None and clean_end > dur:
            clean_end = round(max(clean_start + 0.05, dur), 3)

        cleaned_seg = dict(seg)
        cleaned_seg["start"] = clean_start
        cleaned_seg["end"] = clean_end
        cleaned_seg["text"] = text
        kept.append(cleaned_seg)

    # 7. Adjacent-segment consecutive identical-cue loop removal (iterated to fixed point so
    # removing an inner loop also catches outer runs that become adjacent).
    # Preserves 2x-4x language-learning vocabulary drills (~1-2s/cue) while removing
    # runaway Whisper decoder loops (>=6 repeats, rapid-fire >=4 repeats, or repeat noise tokens).
    deduped = kept
    while True:
        next_deduped: list[dict[str, Any]] = []
        removed_in_pass = 0
        idx = 0
        while idx < len(deduped):
            norm_i = normalize_for_hallucination_check(str(deduped[idx]["text"]))
            j = idx + 1
            while (
                j < len(deduped)
                and normalize_for_hallucination_check(str(deduped[j]["text"])) == norm_i
            ):
                j += 1
            run = deduped[idx:j]
            run_len = len(run)
            avg_d = sum(_segment_duration(x) for x in run) / max(run_len, 1)
            is_loop = (
                run_len >= 6
                or (run_len >= 4 and avg_d <= 0.65)
                or (run_len >= 3 and avg_d <= 0.25)
                or (run_len >= 3 and norm_i in _REPEAT_HALLUCINATION_TOKENS)
                or (run_len >= 3 and is_contextual_hallucination_text(norm_i))
            )
            if is_loop:
                reasons["consecutive_repeat_loop"] += run_len
                removed_in_pass += run_len
            else:
                next_deduped.extend(run)
            idx = j
        deduped = next_deduped
        if removed_in_pass == 0:
            break

    # 8. Whole-transcript residual hallucination gate
    whole_rejected = False
    if deduped and _is_residual_transcript_hallucination(
        deduped,
        raw_count=raw_count,
        dropped_count=raw_count - len(deduped),
        duration_sec=dur,
        audio_type=audio_type,
    ):
        reasons["residual_transcript_hallucination"] += len(deduped)
        deduped = []
        whole_rejected = True

    return SanitizeResult(
        segments=deduped,
        raw_count=raw_count,
        dropped_count=raw_count - len(deduped),
        reasons=dict(reasons),
        whole_transcript_rejected=whole_rejected,
    )


def _is_residual_transcript_hallucination(
    segments: list[dict[str, Any]],
    *,
    raw_count: int,
    dropped_count: int,
    duration_sec: float | None,
    audio_type: str | None,
) -> bool:
    """Detect when the entire remaining ASR transcript is residual hallucination noise."""
    texts = [str(s.get("text") or "").strip() for s in segments if str(s.get("text") or "").strip()]
    if not texts:
        return True

    norm_segs = [normalize_for_hallucination_check(t) for t in texts]
    norm_segs = [t for t in norm_segs if t]
    if not norm_segs:
        return True

    # Entire transcript consists solely of contextual outro/filler phrases
    if all(t in _CONTEXTUAL_HALLUCINATION_EXACT for t in norm_segs):
        return True
    joined = " ".join(norm_segs)
    if joined in _CONTEXTUAL_HALLUCINATION_EXACT:
        return True

    compact = re.sub(r"\s+", "", joined)
    tokens = joined.split()

    # If the vast majority of segments were already dropped as hallucinations and almost nothing
    # remains, do not keep 1-2 tiny stray fragments (respecting higher CJK information density).
    residual_char_limit = 6 if _has_cjk_or_kana(compact) else 14
    if (
        raw_count >= 5
        and (dropped_count / raw_count) >= 0.75
        and len(segments) <= 2
        and len(compact) <= residual_char_limit
    ):
        return True

    # Very sparse gibberish over a non-trivial video (e.g. 1-2 stray hallucinated words)
    if duration_sec is not None and duration_sec >= 8.0:
        if audio_type in {"speech", "speech_with_music"}:
            if len(compact) <= 3:
                return True
        else:
            if len(compact) <= 10:
                return True
            if not _has_cjk_or_kana(compact) and len(tokens) <= 2 and len(compact) <= 18:
                return True

    # Ambient-only videos with sparse/single-word ASR noise
    if audio_type == "ambient_only" and (len(segments) <= 3 or len(compact) <= 25):
        return True

    # High repetition across the entire remaining transcript (e.g., alternating hallucination loops)
    if len(norm_segs) >= 3:
        top_count = max(norm_segs.count(t) for t in set(norm_segs))
        avg_dur = sum(_segment_duration(s) for s in segments) / len(segments)
        if top_count >= 3 and (top_count / len(norm_segs)) >= 0.65:
            # Allow genuine 3-4 cue language drills or speech skits with varied lines
            is_short_drill = len(norm_segs) <= 4 and avg_dur >= 0.8 and len(compact) >= 12
            is_varied_speech = (
                audio_type in {"speech", "speech_with_music"}
                and len(set(norm_segs)) >= 3
                and len(compact) >= 15
            )
            if not is_short_drill and not is_varied_speech:
                return True

    # Low unique-token ratio on SHORT transcripts only (guards against Heaps' law on long podcasts)
    if 6 <= len(tokens) <= 60 and len(set(tokens)) <= 6:
        unique_ratio = len(set(tokens)) / len(tokens)
        if unique_ratio < 0.25:
            return True

    return False


def is_likely_whisper_hallucination(
    segments: list[dict[str, Any]],
    duration_sec: float | None = None,
    *,
    audio_type: str | None = None,
) -> bool:
    """Return True if *segments* contain no reliable non-hallucinated speech."""
    res = sanitize_asr_segments(segments, duration_sec=duration_sec, audio_type=audio_type)
    return len(res.segments) == 0


def _resolve_local_whisper_model(model: str) -> str:
    """Resolve HF repo to local cache directory once so mlx_whisper skips repeated hub pings."""
    if model in _LOCAL_WHISPER_CACHE:
        return _LOCAL_WHISPER_CACHE[model]
    if Path(model).exists():
        _LOCAL_WHISPER_CACHE[model] = model
        return model
    try:
        from huggingface_hub import snapshot_download  # type: ignore[import-not-found]

        local_dir = snapshot_download(repo_id=model, local_files_only=True)
        _LOCAL_WHISPER_CACHE[model] = local_dir
        return local_dir
    except Exception:
        return model


def _get_silero_vad_model() -> Any:
    global _SILERO_VAD_CACHE
    if _SILERO_VAD_CACHE is None:
        from silero_vad import load_silero_vad  # type: ignore[import-not-found]

        with warnings.catch_warnings():
            warnings.filterwarnings("ignore", category=FutureWarning)
            _SILERO_VAD_CACHE = load_silero_vad()
    return _SILERO_VAD_CACHE


def _decode_audio_16k_mono(audio_path: Path, timeout_sec: float = 90.0) -> tuple[Any, float]:
    """Decode *audio_path* to 16kHz float32 mono numpy array via ffmpeg."""
    import numpy as np  # type: ignore[import-not-found]

    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(audio_path),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "f32le",
        "pipe:1",
    ]
    proc = subprocess.run(cmd, capture_output=True, check=False, timeout=timeout_sec)
    if proc.returncode != 0 or not proc.stdout:
        raise RuntimeError(f"ffmpeg_decode_16k_failed:{proc.returncode}")
    samples = np.frombuffer(proc.stdout, dtype=np.float32).copy()
    duration_sec = float(samples.size) / 16000.0
    return samples, duration_sec


def merge_vad_intervals_to_clip_timestamps(
    raw_segments: list[dict[str, float]],
    *,
    duration_sec: float,
    pad_sec: float = 0.15,
    merge_gap_sec: float = 0.80,
) -> list[float]:
    """Pad, clamp, and merge speech intervals into flat `[s1, e1, s2, e2, ...]` clip timestamps."""
    merged: list[list[float]] = []
    for seg in sorted(raw_segments, key=lambda x: float(x.get("start") or 0.0)):
        st = max(0.0, float(seg.get("start") or 0.0) - pad_sec)
        en = min(duration_sec, float(seg.get("end") or st) + pad_sec)
        if en - st < 0.05:
            continue
        if merged and (st - merged[-1][1]) <= merge_gap_sec:
            merged[-1][1] = max(merged[-1][1], en)
        else:
            merged.append([st, en])
    flat: list[float] = []
    for st, en in merged:
        flat.append(round(st, 3))
        flat.append(round(en, 3))
    return flat


def detect_speech_segments(
    audio_path: Path,
    *,
    threshold: float = 0.38,
    min_speech_ms: int = 150,
    min_silence_ms: int = 220,
    min_rms_db: float = -42.0,
    min_total_speech_sec: float = 0.35,
    _decoded_samples: Any | None = None,
    _decoded_duration_sec: float | None = None,
) -> tuple[list[dict[str, float]] | None, dict[str, Any]]:
    """Run Silero VAD on *audio_path* and return unmerged ``[{"start", "end"}, ...]`` windows.

    Returns:
      - `segments = []` when VAD confirms there is no speech.
      - `segments = [{"start": s, "end": e}, ...]` for detected vocal/speech intervals.
      - `segments = None` when Silero VAD / torch / ffmpeg is unavailable (graceful fallback).
    """
    try:
        import numpy as np  # type: ignore[import-not-found]
        import torch  # type: ignore[import-not-found]
        from silero_vad import get_speech_timestamps  # type: ignore[import-not-found]
    except Exception as exc:
        return None, {"vad_applied": False, "reason": f"vad_unavailable:{type(exc).__name__}"}

    try:
        if _decoded_samples is not None and _decoded_duration_sec is not None:
            samples, duration_sec = _decoded_samples, float(_decoded_duration_sec)
        else:
            samples, duration_sec = _decode_audio_16k_mono(audio_path)
        if samples.size == 0 or duration_sec <= 0.05:
            return [], {"vad_applied": True, "audio_duration_sec": 0.0, "vad_speech_sec": 0.0}

        vad_model = _get_silero_vad_model()
        raw_ts = get_speech_timestamps(
            torch.from_numpy(samples),
            vad_model,
            threshold=threshold,
            sampling_rate=16000,
            min_speech_duration_ms=min_speech_ms,
            min_silence_duration_ms=min_silence_ms,
            return_seconds=True,
        )

        # Reject ultra-quiet noise-floor blips
        loud_ts: list[dict[str, float]] = []
        for seg in raw_ts:
            st = float(seg["start"])
            en = float(seg["end"])
            i0 = max(0, int(st * 16000))
            i1 = min(samples.size, int(en * 16000))
            if i1 <= i0:
                continue
            rms = float(np.sqrt(np.mean(samples[i0:i1] ** 2)))
            rms_db = 20.0 * math.log10(max(rms, 1e-9))
            if rms_db >= min_rms_db:
                loud_ts.append({"start": round(st, 3), "end": round(en, 3)})

        speech_sec = sum(max(0.0, s["end"] - s["start"]) for s in loud_ts)
        if speech_sec < min_total_speech_sec:
            return [], {
                "vad_applied": True,
                "audio_duration_sec": round(duration_sec, 3),
                "vad_speech_sec": round(speech_sec, 3),
                "vad_segment_count": 0,
            }

        return loud_ts, {
            "vad_applied": True,
            "audio_duration_sec": round(duration_sec, 3),
            "vad_speech_sec": round(speech_sec, 3),
            "vad_segment_count": len(loud_ts),
        }
    except Exception as exc:
        LOGGER.debug("Silero VAD fallback for %s: %s", audio_path.name, exc)
        return None, {"vad_applied": False, "reason": f"vad_error:{type(exc).__name__}"}


def detect_speech_clip_timestamps(
    audio_path: Path,
    *,
    threshold: float = 0.38,
    min_speech_ms: int = 150,
    min_silence_ms: int = 220,
    min_rms_db: float = -42.0,
    min_total_speech_sec: float = 0.35,
    pad_sec: float = 0.15,
    merge_gap_sec: float = 0.80,
    _decoded_samples: Any | None = None,
    _decoded_duration_sec: float | None = None,
) -> tuple[list[float] | None, dict[str, Any]]:
    """Run Silero VAD on *audio_path* and return `(clip_timestamps, vad_meta)`.

    Returns:
      - `clips = []` when VAD confirms there is no speech (caller should skip Whisper).
      - `clips = [s1, e1, ...]` when VAD detects speech windows for `mlx_whisper`.
      - `clips = None` when Silero VAD / torch / ffmpeg is unavailable (graceful fallback).
    """
    speech_segs, vad_meta = detect_speech_segments(
        audio_path,
        threshold=threshold,
        min_speech_ms=min_speech_ms,
        min_silence_ms=min_silence_ms,
        min_rms_db=min_rms_db,
        min_total_speech_sec=min_total_speech_sec,
        _decoded_samples=_decoded_samples,
        _decoded_duration_sec=_decoded_duration_sec,
    )
    if speech_segs is None:
        return None, vad_meta
    if not speech_segs:
        return [], {**vad_meta, "vad_clip_count": 0}

    duration_sec = float(vad_meta.get("audio_duration_sec") or 0.0)
    clips = merge_vad_intervals_to_clip_timestamps(
        speech_segs,
        duration_sec=duration_sec,
        pad_sec=pad_sec,
        merge_gap_sec=merge_gap_sec,
    )
    return clips, {**vad_meta, "vad_clip_count": len(clips) // 2}


_CLAUSE_END_PUNCT_RE = re.compile(r"[.!?。！？,，;；:：、…\"”’)\]]+$")


def refine_asr_segments_with_words(
    segments: list[dict[str, Any]],
    *,
    duration_sec: float | None = None,
    pause_split_sec: float = 0.70,
    max_cue_sec: float = 5.5,
    hard_max_cue_sec: float = 8.0,
    lead_in_sec: float = 0.10,
    tail_pad_sec: float = 0.10,
    min_cue_sec: float = 0.25,
) -> list[dict[str, Any]]:
    """Split Whisper segments on word-level pauses and snap start/end to real speech onset.

    Eliminates Whisper's segment-level quirk where ``cue[i].start`` is pinned to ``cue[i-1].end``
    even across multi-second pauses, and breaks overly long multi-sentence segments cleanly.
    """
    dur = float(duration_sec) if duration_sec is not None and duration_sec > 0 else None
    refined: list[dict[str, Any]] = []
    from_words_flags: list[bool] = []

    for seg in segments:
        if not isinstance(seg, dict):
            continue
        raw_words = seg.get("words")
        valid_words: list[dict[str, Any]] = []
        if isinstance(raw_words, list):
            for w in raw_words:
                if not isinstance(w, dict):
                    continue
                w_text = str(w.get("word") or "")
                if not w_text.strip():
                    continue
                try:
                    ws = float(w.get("start"))
                    we = float(w.get("end"))
                except (TypeError, ValueError):
                    continue
                if not (math.isfinite(ws) and math.isfinite(we)):
                    continue
                ws = max(0.0, ws)
                we = max(ws, we)
                valid_words.append({"word": w_text, "start": ws, "end": we})

        if not valid_words:
            base = {k: v for k, v in seg.items() if k != "words"}
            refined.append(base)
            from_words_flags.append(False)
            continue

        # Partition word stream at real inter-word silence pauses or overly long spans
        chunks: list[list[dict[str, Any]]] = []
        current: list[dict[str, Any]] = []
        for w in valid_words:
            if current:
                prev = current[-1]
                gap = w["start"] - prev["end"]
                chunk_span = w["end"] - current[0]["start"]
                prev_punct = bool(_CLAUSE_END_PUNCT_RE.search(prev["word"].strip()))
                should_split = (
                    gap >= pause_split_sec
                    or (chunk_span >= max_cue_sec and prev_punct and gap >= 0.08)
                    or (chunk_span >= hard_max_cue_sec and len(current) >= 2)
                )
                if should_split:
                    chunks.append(current)
                    current = []
            current.append(w)
        if current:
            chunks.append(current)

        meta_fields = {
            k: seg[k] for k in ("no_speech_prob", "avg_logprob", "compression_ratio") if k in seg
        }

        for chunk in chunks:
            raw_text = "".join(str(w["word"]) for w in chunk)
            text = re.sub(r"\s+", " ", raw_text).strip()
            if not text:
                continue
            w0 = chunk[0]
            first_start = w0["start"]
            # Guard against Whisper DTW stretching a short first word across prior silence
            if (w0["end"] - w0["start"]) > 0.90 and len(w0["word"].strip()) <= 8:
                first_start = max(w0["start"], w0["end"] - 0.50)
            last_end = max(chunk[-1]["end"], first_start + min_cue_sec)
            if dur is not None:
                first_start = min(first_start, max(0.0, dur - 0.05))
                last_end = min(dur, max(last_end, first_start + 0.05))

            refined.append(
                {
                    **meta_fields,
                    "start": round(max(0.0, first_start), 3),
                    "end": round(max(last_end, first_start + 0.05), 3),
                    "text": text,
                }
            )
            from_words_flags.append(True)

    # Apply subtle pre-roll / tail padding strictly clamped against neighboring cues
    for idx, seg in enumerate(refined):
        if not from_words_flags[idx]:
            continue
        st = float(seg["start"])
        en = float(seg["end"])
        min_start = 0.0
        if idx > 0:
            prev_end = float(refined[idx - 1]["end"])
            min_start = prev_end + 0.02 if st > prev_end + 0.02 else prev_end
        new_start = max(min_start, st - lead_in_sec)

        max_end = dur if dur is not None else float("inf")
        if idx + 1 < len(refined):
            next_start = float(refined[idx + 1]["start"])
            if next_start > en + 0.02:
                max_end = min(max_end, next_start - 0.02)
            else:
                max_end = min(max_end, max(en, next_start))
        new_end = min(max_end, en + tail_pad_sec)
        new_end = max(new_end, new_start + 0.05)

        seg["start"] = round(new_start, 3)
        seg["end"] = round(new_end, 3)

    return refined


def tighten_segments_with_vad(
    segments: list[dict[str, Any]],
    vad_segments: list[dict[str, float]],
    *,
    duration_sec: float | None = None,
    lead_in_sec: float = 0.12,
    tail_pad_sec: float = 0.18,
    min_lead_trim_sec: float = 0.22,
    min_tail_trim_sec: float = 0.45,
    min_cue_sec: float = 0.30,
    carryover_max_sec: float = 0.35,
    carryover_gap_sec: float = 0.45,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Tighten cue ``start``/``end`` inward to actual Silero VAD speech onset/offset.

    Strictly contracts each cue within ``[orig_start, orig_end]`` so it preserves 1-to-1 cue
    count/order (zero translation/gloss drift), never creates overlaps, and is 100% idempotent.
    Also detects short trailing carryover tails from the previous cue spilling across ``orig_start``
    before a real silence gap so early-appearing cues snap accurately to the true speech onset.
    """
    clean_vad = sorted(
        (
            {"start": float(v["start"]), "end": float(v["end"])}
            for v in vad_segments
            if isinstance(v, dict)
            and float(v.get("end") or 0.0) > float(v.get("start") or 0.0) + 0.02
        ),
        key=lambda x: x["start"],
    )
    stats: dict[str, Any] = {
        "total_cues": len(segments),
        "adjusted_cues": 0,
        "lead_trimmed_cues": 0,
        "tail_trimmed_cues": 0,
        "total_lead_trimmed_sec": 0.0,
        "total_tail_trimmed_sec": 0.0,
        "max_lead_trimmed_sec": 0.0,
    }
    if not segments or not clean_vad:
        return [dict(s) for s in segments], stats

    dur = float(duration_sec) if duration_sec is not None and duration_sec > 0 else None
    out: list[dict[str, Any]] = []
    vad_ptr = 0
    n_vad = len(clean_vad)

    for seg in segments:
        copy = dict(seg)
        orig_start = max(0.0, float(seg.get("start") or 0.0))
        orig_end = max(orig_start + 0.05, float(seg.get("end") or orig_start + 0.05))
        if dur is not None and orig_end > dur:
            orig_end = max(orig_start + 0.05, dur)

        # Advance pointer to first VAD segment that could overlap orig_start
        while vad_ptr < n_vad and clean_vad[vad_ptr]["end"] <= orig_start + 0.05:
            vad_ptr += 1

        overlaps: list[dict[str, float]] = []
        k = vad_ptr
        while k < n_vad and clean_vad[k]["start"] < orig_end - 0.05:
            ov_start = max(clean_vad[k]["start"], orig_start)
            ov_end = min(clean_vad[k]["end"], orig_end)
            if ov_end - ov_start >= 0.05:
                overlaps.append(clean_vad[k])
            k += 1

        if not overlaps:
            out.append(copy)
            continue

        # Ignore tiny carryover speech tail from the previous cue if followed by real silence
        first_idx = 0
        while first_idx + 1 < len(overlaps):
            v0 = overlaps[first_idx]
            v1 = overlaps[first_idx + 1]
            spill = v0["end"] - orig_start
            gap = v1["start"] - v0["end"]
            next_inside = min(v1["end"], orig_end) - max(v1["start"], orig_start)
            if (
                v0["start"] < orig_start - 0.15
                and spill <= carryover_max_sec
                and gap >= carryover_gap_sec
                and next_inside >= max(0.20, spill)
            ):
                first_idx += 1
            else:
                break

        # Ignore tiny spillover onset of the next cue at the very end if preceded by real silence
        last_idx = len(overlaps) - 1
        while last_idx - 1 >= first_idx:
            v_last = overlaps[last_idx]
            v_prev = overlaps[last_idx - 1]
            spill = orig_end - v_last["start"]
            gap = v_last["start"] - v_prev["end"]
            prev_inside = min(v_prev["end"], orig_end) - max(v_prev["start"], orig_start)
            if (
                v_last["end"] > orig_end + 0.15
                and spill <= carryover_max_sec
                and gap >= carryover_gap_sec
                and prev_inside >= max(0.20, spill)
            ):
                last_idx -= 1
            else:
                break

        speech_start = max(orig_start, overlaps[first_idx]["start"])
        speech_end = min(orig_end, overlaps[last_idx]["end"])

        new_start = orig_start
        lead_silence = speech_start - orig_start
        if lead_silence >= min_lead_trim_sec:
            cand_start = max(orig_start, speech_start - lead_in_sec)
            max_allowed_start = min(speech_end - 0.10, orig_end - min_cue_sec)
            if cand_start <= max_allowed_start and (cand_start - orig_start) >= 0.08:
                new_start = round(cand_start, 3)

        new_end = orig_end
        tail_silence = orig_end - speech_end
        if tail_silence >= min_tail_trim_sec:
            cand_end = min(orig_end, speech_end + tail_pad_sec)
            min_allowed_end = max(new_start + min_cue_sec, speech_end)
            if cand_end >= min_allowed_end and (orig_end - cand_end) >= 0.15:
                new_end = round(cand_end, 3)

        lead_delta = max(0.0, new_start - orig_start)
        tail_delta = max(0.0, orig_end - new_end)
        if lead_delta > 0.0 or tail_delta > 0.0:
            copy["start"] = new_start
            copy["end"] = new_end
            stats["adjusted_cues"] += 1
            if lead_delta > 0.0:
                stats["lead_trimmed_cues"] += 1
                stats["total_lead_trimmed_sec"] = round(
                    stats["total_lead_trimmed_sec"] + lead_delta, 3
                )
                stats["max_lead_trimmed_sec"] = round(
                    max(stats["max_lead_trimmed_sec"], lead_delta), 3
                )
            if tail_delta > 0.0:
                stats["tail_trimmed_cues"] += 1
                stats["total_tail_trimmed_sec"] = round(
                    stats["total_tail_trimmed_sec"] + tail_delta, 3
                )

        out.append(copy)

    return out, stats


def transcribe_audio_with_vad(
    audio_path: Path,
    model: str,
    *,
    enable_vad: bool | None = None,
    word_timestamps: bool | None = None,
) -> dict[str, Any]:
    """Run local mlx-whisper with Silero VAD gating + word-level timing alignment."""
    import mlx_whisper  # type: ignore[import-not-found]

    use_vad = (
        enable_vad
        if enable_vad is not None
        else os.environ.get("WHISPER_DISABLE_VAD", "").strip().lower() not in {"1", "true", "yes"}
    )
    use_word_ts = (
        word_timestamps
        if word_timestamps is not None
        else os.environ.get("WHISPER_DISABLE_WORD_TIMESTAMPS", "").strip().lower()
        not in {"1", "true", "yes"}
    )

    vad_meta: dict[str, Any] = {"vad_applied": False}
    clips: list[float] | None = None
    speech_segs: list[dict[str, float]] | None = None
    decoded_samples: Any | None = None
    decoded_dur: float | None = None
    if use_vad:
        try:
            decoded_samples, decoded_dur = _decode_audio_16k_mono(audio_path)
            speech_segs, vad_meta = detect_speech_segments(
                audio_path,
                _decoded_samples=decoded_samples,
                _decoded_duration_sec=decoded_dur,
            )
        except Exception:
            decoded_samples = None
            decoded_dur = None
            speech_segs, vad_meta = detect_speech_segments(audio_path)
        if speech_segs == []:
            return {
                "language": None,
                "text": "",
                "segments": [],
                "vad": {**vad_meta, "vad_clip_count": 0},
            }
        if speech_segs:
            dur_val = float(vad_meta.get("audio_duration_sec") or decoded_dur or 0.0)
            clips = merge_vad_intervals_to_clip_timestamps(speech_segs, duration_sec=dur_val)
            vad_meta = {**vad_meta, "vad_clip_count": len(clips) // 2}

    resolved_model = _resolve_local_whisper_model(model)
    kwargs: dict[str, Any] = {
        "path_or_hf_repo": resolved_model,
        "condition_on_previous_text": False,
    }
    if clips:
        kwargs["clip_timestamps"] = clips

    # Reuse the already-decoded 16kHz float32 PCM array so mlx_whisper skips a 2nd ffmpeg decode.
    audio_input: Any = decoded_samples if decoded_samples is not None else str(audio_path)
    word_ts_applied = False
    if use_word_ts:
        try:
            result = mlx_whisper.transcribe(
                audio_input,
                **kwargs,
                word_timestamps=True,
                hallucination_silence_threshold=1.5,
            )
            word_ts_applied = True
        except Exception as exc:
            LOGGER.warning(
                "mlx_whisper word_timestamps fallback for %s (%s): %s",
                audio_path.name,
                type(exc).__name__,
                exc,
            )
            result = mlx_whisper.transcribe(audio_input, **kwargs)
    else:
        result = mlx_whisper.transcribe(audio_input, **kwargs)

    if isinstance(result, dict):
        result = dict(result)
        raw_segs = result.get("segments")
        if isinstance(raw_segs, list) and raw_segs:
            dur_val = decoded_dur or (
                float(vad_meta["audio_duration_sec"])
                if vad_meta.get("audio_duration_sec")
                else None
            )
            refined = (
                refine_asr_segments_with_words(raw_segs, duration_sec=dur_val)
                if word_ts_applied
                else raw_segs
            )
            if speech_segs:
                refined, tighten_stats = tighten_segments_with_vad(
                    refined, speech_segs, duration_sec=dur_val
                )
                vad_meta = {
                    **vad_meta,
                    "word_timestamps_applied": word_ts_applied,
                    "timing_tightened_cues": tighten_stats["adjusted_cues"],
                }
            else:
                vad_meta = {**vad_meta, "word_timestamps_applied": word_ts_applied}
            result["segments"] = refined
        else:
            vad_meta = {**vad_meta, "word_timestamps_applied": word_ts_applied}
        result["vad"] = vad_meta
    return result
