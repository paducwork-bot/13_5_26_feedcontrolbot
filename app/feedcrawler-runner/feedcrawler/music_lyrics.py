"""Local vocal detection, song identification, and verified lyrics alignment for Video Warehouse.

100% free, local-first pipeline:
1. Local vocal vs instrumental classification using Demucs (htdemucs) + Silero VAD.
   Instrumental tracks are flagged ``lyrics_status = "instrumental"`` so rub-web hides
   hallucinated ASR subtitles without destroying provenance files on disk.
2. Metadata-first song lookup: when TikTok/Douyin ``metadata.txt`` contains a genuine
   song title (not "original sound" / "nhạc nền" / "原声"), fetch lyrics directly by
   name before touching audio fingerprinting.
3. Free Shazam audio fingerprinting (``shazamio``) with automatic de-speedup (0.85x)
   and de-slowed (1.15x) retries for pitched/tempo-shifted TikTok/Douyin audio.
4. Free lyrics fetch via LRCLIB REST API, ``syncedlyrics`` (LRCLIB, NetEase, Musixmatch,
   Genius), and Shazam inline lyrics.
5. Subsequence matching, affine LRC offset+tempo alignment / monotonic DP alignment, and
   cross-verification against vocal ASR so wrong songs never pollute subtitles.
"""

from __future__ import annotations

import asyncio
import difflib
import gc
import hashlib
import json
import logging
import math
import os
import re
import subprocess
import sys
import tempfile
import time
import unicodedata
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

import httpx

LOGGER = logging.getLogger(__name__)

# Generic platform sound placeholders that do NOT name an actual song.
_GENERIC_MUSIC_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"^\s*original\s+(sound|audio)\b", re.IGNORECASE),
    re.compile(r"^\s*nhạc\s*nền\b", re.IGNORECASE),
    re.compile(r"^\s*âm\s*thanh\s*gốc\b", re.IGNORECASE),
    re.compile(r"^\s*sonido\s+original\b", re.IGNORECASE),
    re.compile(r"^\s*som\s+original\b", re.IGNORECASE),
    re.compile(r"^\s*son\s+original\b", re.IGNORECASE),
    re.compile(r"^\s*suono\s+originale\b", re.IGNORECASE),
    re.compile(r"^\s*originalton\b", re.IGNORECASE),
    re.compile(r"^\s*suara\s+asli\b", re.IGNORECASE),
    re.compile(r"^\s*オリジナル楽曲", re.IGNORECASE),
    re.compile(r"^\s*오리지널\s*사운드", re.IGNORECASE),
    re.compile(r"^\s*оригинальный\s+звук", re.IGNORECASE),
    re.compile(r"创作的原声\s*$"),
    re.compile(r"^\s*原声\s*$"),
    re.compile(r"^\s*原始声音\s*$"),
)

_INSTRUMENTAL_TITLE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"纯音乐|纯旋律|纯伴奏|无损伴奏|钢琴纯音乐|轻音乐"),
    re.compile(
        r"\b(instrumental|karaoke|beat\s+only|no\s+vocals|backing\s+track)\b", re.IGNORECASE
    ),
    re.compile(
        r"[(\[（【]\s*(?:bgm|inst\.?|instrumental|纯旋律|纯音乐|伴奏)\s*[)\]）】]", re.IGNORECASE
    ),
)

_TITLE_EDITION_NOISE_RE = re.compile(
    r"(?:\s*[(\[（【][^)\]）】]*(?:"
    r"sped\s*up|speed\s*up|slowed|reverb|remix|dj版?|完整版|降调版|尾奏|加快版|"
    r"tiktok|douyin|official|lyric|audio|video|ver\.?|version|live|cover|edit|cut|片段|纯享"
    r")[^)\]）】]*[)\]）】]"
    r"|\s*[-–—|]\s*(?:sped\s*up|slowed(?:\s*\+\s*reverb)?|remix|tiktok\s*version|official\s*audio).*$)",
    re.IGNORECASE,
)

_FEAT_RE = re.compile(r"\s*[(\[]?\s*(?:feat\.?|ft\.?|featuring)\s+[^)\]]+[)\]]?", re.IGNORECASE)

_LRC_TIMESTAMP_RE = re.compile(r"\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]")
_LRC_META_TAG_RE = re.compile(r"^\[[a-zA-Z]{2,8}:.*\]$")
_CREDIT_LINE_RE = re.compile(
    r"^\s*(?:作词|作曲|编曲|制作人|演唱|歌手|混音|母带|和声|吉他|贝斯|鼓|录音|监制|出品|"
    r"词|曲|原唱|翻唱|统筹|企划|文案|封面|鸣谢|发行|宣传|OP|SP|Lyrics?\s*by|Composed\s*by|"
    r"Produced\s*by|Written\s*by)\s*[:：\-]",
    re.IGNORECASE,
)
_PURE_INSTRUMENTAL_LYRIC_RE = re.compile(
    r"^\s*(?:纯音乐[,，\s]*请欣赏|pure\s+music|instrumental(?:\s+only)?|♪+|♫+)\s*$",
    re.IGNORECASE,
)
_BRACKET_SECTION_RE = re.compile(r"^\s*[\[(【][^\]）】]{1,32}[\])】]\s*$")

_HALLUCINATION_EXACT: frozenset[str] = frozenset(
    {
        "foreign",
        "music",
        "music playing",
        "music.",
        "thank you",
        "thank you.",
        "thanks for watching",
        "thanks for watching.",
        "thank you for watching",
        "thank you for watching.",
        "please subscribe",
        "bye",
        "bye.",
        "you",
        "the end",
        "subtitles by the amara.org community",
        "mbc 뉴스 이덕영입니다",
        "ご視聴ありがとうございました",
        "谢谢观看",
        "感谢观看",
        "请不吝点赞 订阅 转发 打赏支持明镜与点点栏目",
        "양파",
    }
)

_VIETNAMESE_CHARS_RE = re.compile(
    r"[ăâđêôơưĂÂĐÊÔƠƯàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]"
)
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_KANA_RE = re.compile(r"[\u3040-\u30ff]")
_HANGUL_RE = re.compile(r"[\uac00-\ud7af]")
_PUNCT_RE = re.compile(r"[^\w\s\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]", re.UNICODE)

_MUSIC_HASHTAG_RE = re.compile(
    r"#(?:lyrics?|music|song|nhachay|nhacviet|nhactre|bgm|cover|singing|karaoke|ost|mv|音乐|歌词|翻唱)\b",
    re.IGNORECASE,
)

_REUPLOADER_AUTHOR_HINTS = (
    "lyrics",
    "lyric",
    "nhac",
    "music",
    "songs",
    "bgm",
    "tiktok",
    "douyin",
    "xuhuong",
    "audio",
    "sound",
    "speedup",
    "spedup",
    "slowed",
)

# Module-level lazy caches so Demucs, Silero VAD, HTTP client & Whisper path load once per process.
_DEMUCS_SEPARATOR_CACHE: dict[str, Any] = {}
_SILERO_VAD_MODEL_CACHE: Any = None
_HTTP_CLIENT_CACHE: httpx.Client | None = None
_LOCAL_WHISPER_PATH_CACHE: dict[str, str] = {}
_LAST_SHAZAM_CALL_MONO: float = 0.0
_SHAZAM_COOLDOWN_UNTIL_MONO: float = 0.0


class ShazamRateLimitError(RuntimeError):
    """Raised when Shazam returns HTTP 429 or times out under rate-limit throttling."""


def _get_http_client() -> httpx.Client:
    global _HTTP_CLIENT_CACHE
    if _HTTP_CLIENT_CACHE is None or _HTTP_CLIENT_CACHE.is_closed:
        _HTTP_CLIENT_CACHE = httpx.Client(
            timeout=8.0,
            headers={"User-Agent": "FeedControlBot/1.0 (local-warehouse-lyrics-sync)"},
            follow_redirects=True,
        )
    return _HTTP_CLIENT_CACHE


@dataclass(frozen=True)
class SongHint:
    raw_title: str
    raw_artist: str
    search_title: str
    search_artist: str
    hint_instrumental: bool = False
    artist_looks_like_reuploader: bool = False


@dataclass(frozen=True)
class VocalAnalysis:
    duration_sec: float
    music_energy_ratio: float
    vocal_rms_db: float
    vad_active_sec: float
    vad_active_ratio: float
    vocal_frame_ratio: float
    has_music_backing: bool
    has_vocals: bool
    method: str = "demucs_silero"
    vad_segments: list[dict[str, float]] = field(default_factory=list)
    vocals_wav_path: str | None = None


@dataclass(frozen=True)
class LyricLine:
    text: str
    time_sec: float | None = None


@dataclass(frozen=True)
class LyricsCandidate:
    title: str
    artist: str
    source: str
    synced: bool
    lines: list[LyricLine]
    raw_text: str
    instrumental: bool = False
    duration_sec: float | None = None


@dataclass(frozen=True)
class SongIdentification:
    title: str
    artist: str
    match_source: str  # "platform_metadata" | "shazam" | "lyrics_search"
    offset_sec: float | None = None
    tempo_scale: float = 1.0  # 1.0 normal, >1.0 video sped up, <1.0 slowed
    shazam_key: str | None = None
    isrc: str | None = None
    shazam_lyrics: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class AlignmentResult:
    accepted: bool
    reason: str
    alignment_method: str
    overall_similarity: float
    median_line_similarity: float
    line_match_ratio: float
    tempo_estimate: float
    offset_estimate: float | None
    segments: list[dict[str, Any]]
    language: str | None = None


def strip_diacritics(text: str) -> str:
    """Fold Latin/Vietnamese diacritics for accent-tolerant lyric similarity matching."""
    if not text:
        return ""
    replaced = text.replace("đ", "d").replace("Đ", "D")
    decomposed = unicodedata.normalize("NFD", replaced)
    return "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")


def normalize_lyric_text(text: str, *, fold_accents: bool = False) -> str:
    """Normalize a lyric or ASR line for robust cross-lingual comparison."""
    cleaned = unicodedata.normalize("NFKC", str(text or "")).lower()
    cleaned = re.sub(r"\[[^\]]{0,40}\]", " ", cleaned)
    cleaned = _PUNCT_RE.sub(" ", cleaned)
    if fold_accents:
        cleaned = strip_diacritics(cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def _has_cjk(text: str) -> bool:
    return bool(_CJK_RE.search(text) or _KANA_RE.search(text) or _HANGUL_RE.search(text))


def _compact_for_ratio(norm_text: str) -> str:
    if _has_cjk(norm_text):
        return re.sub(r"\s+", "", norm_text)
    return norm_text


def _word_sequence_similarity(words_a: list[str], words_b: list[str]) -> float:
    """Order-preserving word-level similarity with typo/homophone tolerance.

    Unlike raw character Levenshtein (which has a ~0.42 random noise floor on
    English text due to 26-letter alphabet collisions), word-level similarity
    drops unrelated songs in the same language to ~0.05-0.12 while scoring
    misheard vocal ASR of the true song at ~0.60-0.98.
    """
    if not words_a or not words_b:
        return 0.0
    from rapidfuzz import fuzz

    # 1. Exact ordered word-sequence ratio (zero random letter noise)
    seq_ratio = difflib.SequenceMatcher(None, words_a, words_b).ratio()

    # 2. Fuzzy word-level LCS-style alignment (allows single-word mishearings
    #    like "that lo" <-> "that long" or "says" <-> "said", while rejecting
    #    unrelated words like "romeo" <-> "story")
    m, n = len(words_a), len(words_b)
    # Cap O(m*n) cost on very long paragraphs by bucketing via exact SequenceMatcher
    if m * n <= 16_000:
        prev = [0.0] * (n + 1)
        for wa in words_a:
            curr = [0.0] * (n + 1)
            for j, wb in enumerate(words_b, start=1):
                if wa == wb:
                    w_sim = 1.0
                elif abs(len(wa) - len(wb)) <= 3 and len(wa) >= 2 and len(wb) >= 2:
                    r = fuzz.ratio(wa, wb) / 100.0
                    w_sim = r if r >= 0.72 else 0.0
                else:
                    w_sim = 0.0
                diag = prev[j - 1] + w_sim
                best = diag if diag >= prev[j] else prev[j]
                if curr[j - 1] > best:
                    best = curr[j - 1]
                curr[j] = best
            prev = curr
        fuzzy_word_ratio = (2.0 * prev[n]) / float(m + n)
        return max(seq_ratio, fuzzy_word_ratio)
    return seq_ratio


def text_similarity(a: str, b: str) -> float:
    """Return 0.0..1.0 similarity tuned for Vietnamese/Latin word-level & CJK scripts."""
    norm_a = normalize_lyric_text(a, fold_accents=False)
    norm_b = normalize_lyric_text(b, fold_accents=False)
    if not norm_a or not norm_b:
        return 0.0

    from rapidfuzz import fuzz

    cmp_a = _compact_for_ratio(norm_a)
    cmp_b = _compact_for_ratio(norm_b)

    if _has_cjk(cmp_a) or _has_cjk(cmp_b):
        exact_ratio = fuzz.ratio(cmp_a, cmp_b) / 100.0
        partial = fuzz.partial_ratio(cmp_a, cmp_b) / 100.0
        len_penalty = min(len(cmp_a), len(cmp_b)) / max(len(cmp_a), len(cmp_b))
        return max(exact_ratio, partial * (0.65 + 0.35 * len_penalty))

    words_exact_a = norm_a.split()
    words_exact_b = norm_b.split()
    words_fold_a = normalize_lyric_text(a, fold_accents=True).split()
    words_fold_b = normalize_lyric_text(b, fold_accents=True).split()

    exact_word_sim = _word_sequence_similarity(words_exact_a, words_exact_b)
    fold_word_sim = _word_sequence_similarity(words_fold_a, words_fold_b)
    return 0.35 * exact_word_sim + 0.65 * fold_word_sim


def detect_lyrics_language(text: str, fallback: str | None = None) -> str:
    """Infer ISO 639-1 language code from official lyrics script/text."""
    sample = str(text or "").strip()
    if not sample:
        return fallback or "und"
    hangul_n = len(_HANGUL_RE.findall(sample))
    kana_n = len(_KANA_RE.findall(sample))
    cjk_n = len(_CJK_RE.findall(sample))
    vi_n = len(_VIETNAMESE_CHARS_RE.findall(sample))
    alpha_n = sum(1 for ch in sample if ch.isalpha())

    if hangul_n >= 4 and hangul_n >= max(kana_n, cjk_n):
        return "ko"
    if kana_n >= 4:
        return "ja"
    if cjk_n >= 6 and cjk_n >= alpha_n * 0.25:
        return "zh"
    if vi_n >= 4:
        return "vi"
    try:
        from langdetect import detect

        code = str(detect(sample) or "").strip().lower()
        if code.startswith("zh"):
            return "zh"
        if re.fullmatch(r"[a-z]{2}", code):
            return code
    except Exception:
        pass
    if fallback and re.fullmatch(r"[a-z]{2}", str(fallback).strip().lower()):
        return str(fallback).strip().lower()
    return "en"


def is_generic_music_title(title: str, *, account_handle: str | None = None) -> bool:
    """Return True if TikTok/Douyin Music title is a generic original-sound placeholder."""
    cleaned = str(title or "").strip()
    if not cleaned:
        return True
    for pat in _GENERIC_MUSIC_PATTERNS:
        if pat.search(cleaned):
            return True
    if cleaned.startswith("@") and ("原声" in cleaned or "original" in cleaned.lower()):
        return True
    if account_handle:
        norm_title = normalize_lyric_text(cleaned, fold_accents=True)
        norm_handle = normalize_lyric_text(account_handle, fold_accents=True)
        if norm_handle and norm_title == norm_handle:
            return True
    return False


def clean_song_title_for_search(raw_title: str) -> str:
    """Strip edition/speed-up/remix suffixes for clean lyrics database queries."""
    cleaned = str(raw_title or "").strip()
    cleaned = _TITLE_EDITION_NOISE_RE.sub("", cleaned)
    cleaned = _FEAT_RE.sub("", cleaned)
    cleaned = re.sub(r"^[《「『\"']+|[》」』\"']+$", "", cleaned.strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" -–—|")
    return cleaned or str(raw_title or "").strip()


def extract_song_metadata(
    bundle_dir: Path,
    *,
    account_handle: str | None = None,
) -> SongHint | None:
    """Parse genuine song title & artist from ``metadata/metadata.txt`` if present."""
    meta_file = bundle_dir / "metadata" / "metadata.txt"
    if not meta_file.is_file():
        return None
    music_title = ""
    music_author = ""
    author_field = account_handle or ""
    try:
        for line in meta_file.read_text(encoding="utf-8", errors="replace").splitlines():
            if ":" not in line:
                continue
            key, val = line.split(":", 1)
            k = key.strip().lower()
            v = val.strip()
            if not v:
                continue
            if k == "music" and not music_title:
                music_title = v
            elif k == "music author" and not music_author:
                music_author = v
            elif k in {"author", "channel", "profile name"} and not author_field:
                author_field = v
    except Exception:
        return None

    if not music_title or is_generic_music_title(music_title, account_handle=author_field):
        return None

    hint_instrumental = any(p.search(music_title) for p in _INSTRUMENTAL_TITLE_PATTERNS)
    search_title = clean_song_title_for_search(music_title)
    if not search_title:
        return None

    norm_ma = normalize_lyric_text(music_author, fold_accents=True)
    norm_au = normalize_lyric_text(author_field, fold_accents=True)
    reuploader = (
        not norm_ma
        or (bool(norm_au) and norm_ma == norm_au)
        or any(tok in norm_ma for tok in _REUPLOADER_AUTHOR_HINTS)
        or len(norm_ma) <= 2
    )
    search_artist = "" if reuploader else clean_song_title_for_search(music_author)

    return SongHint(
        raw_title=music_title,
        raw_artist=music_author,
        search_title=search_title,
        search_artist=search_artist,
        hint_instrumental=hint_instrumental,
        artist_looks_like_reuploader=reuploader,
    )


def is_likely_whisper_hallucination(
    segments: list[dict[str, Any]],
    duration_sec: float | None = None,
) -> bool:
    """Detect classic Whisper hallucinations on instrumental/beat-only tracks."""
    texts = [str(s.get("text") or "").strip() for s in segments]
    non_empty = [t for t in texts if t]
    if not non_empty:
        return True

    joined = " ".join(non_empty)
    norm_joined = normalize_lyric_text(joined, fold_accents=False)
    if not norm_joined:
        return True

    # Exact known hallucination phrase
    if norm_joined in _HALLUCINATION_EXACT:
        return True
    if all(normalize_lyric_text(t, fold_accents=False) in _HALLUCINATION_EXACT for t in non_empty):
        return True

    # Very sparse gibberish over a non-trivial video (e.g. 1-2 stray hallucinated words)
    compact = re.sub(r"\s+", "", norm_joined)
    tokens = norm_joined.split()
    if duration_sec and duration_sec >= 8.0:
        if len(compact) <= 10:
            return True
        if not _has_cjk(compact) and len(tokens) <= 2 and len(compact) <= 18:
            return True

    # High token/segment repetition (e.g., "양파 | 양파 | 양파 | 양파")
    if len(non_empty) >= 3:
        norm_segs = [normalize_lyric_text(t, fold_accents=False) for t in non_empty]
        norm_segs = [t for t in norm_segs if t]
        if norm_segs:
            top_count = max(norm_segs.count(t) for t in set(norm_segs))
            if top_count >= 3 and (top_count / len(norm_segs)) >= 0.65:
                return True

    if len(tokens) >= 6:
        unique_ratio = len(set(tokens)) / len(tokens)
        if unique_ratio < 0.25:
            return True
    return False


def parse_srt_segments(srt_text: str) -> list[dict[str, Any]]:
    """Parse SRT/VTT cue blocks into ``[{start, end, text}, ...]``."""
    ts_re = re.compile(
        r"(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})"
    )
    segments: list[dict[str, Any]] = []
    blocks = re.split(r"\r?\n\s*\r?\n", str(srt_text or "").strip())
    for block in blocks:
        lines = [ln.strip() for ln in block.splitlines() if ln.strip()]
        if not lines:
            continue
        match = None
        text_start_idx = 0
        for idx, ln in enumerate(lines):
            m = ts_re.search(ln)
            if m:
                match = m
                text_start_idx = idx + 1
                break
        if not match:
            continue
        sh, sm, ss, sms, eh, em, es, ems = (int(x) for x in match.groups())
        start = sh * 3600 + sm * 60 + ss + sms / 1000.0
        end = eh * 3600 + em * 60 + es + ems / 1000.0
        text = " ".join(lines[text_start_idx:]).strip()
        text = re.sub(r"<[^>]+>", "", text).strip()
        if text:
            segments.append(
                {"start": round(start, 3), "end": round(max(end, start + 0.1), 3), "text": text}
            )
    return segments


def load_existing_asr_segments(bundle_dir: Path) -> tuple[list[dict[str, Any]], str | None]:
    """Load existing ASR segments and language from ``asr_mlx_whisper.json`` or SRT."""
    tr_dir = bundle_dir / "transcripts"
    json_path = tr_dir / "asr_mlx_whisper.json"
    if json_path.is_file():
        try:
            payload = json.loads(json_path.read_text(encoding="utf-8"))
            raw_segs = payload.get("segments") or []
            segs = [
                {
                    "start": float(s.get("start") or 0.0),
                    "end": float(s.get("end") or 0.0),
                    "text": str(s.get("text") or "").strip(),
                }
                for s in raw_segs
                if str(s.get("text") or "").strip()
            ]
            lang = payload.get("language")
            if segs:
                return segs, str(lang) if lang else None
        except Exception:
            pass

    for name in ("asr_mlx_whisper.srt",):
        p = tr_dir / name
        if p.is_file():
            segs = parse_srt_segments(p.read_text(encoding="utf-8", errors="replace"))
            if segs:
                return segs, None
    return [], None


def _decode_audio_pcm_44100_stereo(audio_path: Path, max_seconds: float = 180.0) -> tuple[Any, int]:
    """Decode any media/audio file to float32 stereo numpy array at 44100Hz via ffmpeg."""
    import numpy as np

    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(audio_path),
        "-t",
        str(max_seconds),
        "-vn",
        "-ac",
        "2",
        "-ar",
        "44100",
        "-f",
        "f32le",
        "pipe:1",
    ]
    proc = subprocess.run(cmd, capture_output=True, check=False, timeout=90)
    if proc.returncode != 0 or not proc.stdout:
        err = proc.stderr.decode("utf-8", errors="replace").strip()[:200]
        raise RuntimeError(f"ffmpeg_decode_failed:{err}")
    raw = np.frombuffer(proc.stdout, dtype=np.float32)
    frames = raw.size // 2
    if frames <= 0:
        raise RuntimeError("ffmpeg_empty_audio")
    stereo = raw[: frames * 2].reshape(frames, 2).T.copy()  # (2, N)
    return stereo, 44100


def _write_wav_16k_mono(samples_16k: Any, wav_path: Path) -> Path:
    import numpy as np
    from scipy.io import wavfile

    clipped = np.clip(samples_16k, -1.0, 1.0)
    pcm16 = (clipped * 32767.0).astype(np.int16)
    wav_path.parent.mkdir(parents=True, exist_ok=True)
    wavfile.write(str(wav_path), 16000, pcm16)
    return wav_path


def _get_demucs_separator(model_name: str = "htdemucs") -> Any:
    import torch
    from demucs.api import Separator

    device = "mps" if torch.backends.mps.is_available() else "cpu"
    key = f"{model_name}:{device}"
    if key not in _DEMUCS_SEPARATOR_CACHE:
        try:
            _DEMUCS_SEPARATOR_CACHE[key] = Separator(
                model=model_name,
                device=device,
                shifts=1,
                overlap=0.25,
                split=True,
                progress=False,
            )
        except Exception:
            key = f"{model_name}:cpu"
            if key not in _DEMUCS_SEPARATOR_CACHE:
                _DEMUCS_SEPARATOR_CACHE[key] = Separator(
                    model=model_name,
                    device="cpu",
                    shifts=1,
                    overlap=0.25,
                    split=True,
                    progress=False,
                )
    return _DEMUCS_SEPARATOR_CACHE[key]


def _get_silero_vad_model() -> Any:
    global _SILERO_VAD_MODEL_CACHE
    if _SILERO_VAD_MODEL_CACHE is None:
        from silero_vad import load_silero_vad

        _SILERO_VAD_MODEL_CACHE = load_silero_vad()
    return _SILERO_VAD_MODEL_CACHE


def analyze_audio_vocals(
    audio_path: Path,
    *,
    vocals_output_path: Path | None = None,
    max_seconds: float = 180.0,
    demucs_model: str = "htdemucs",
) -> VocalAnalysis:
    """Separate vocals from accompaniment locally via Demucs + Silero VAD."""
    import numpy as np
    import torch
    from scipy.signal import resample_poly
    from silero_vad import get_speech_timestamps

    stereo, sr = _decode_audio_pcm_44100_stereo(audio_path, max_seconds=max_seconds)
    duration_sec = float(stereo.shape[1]) / float(sr)

    separator = _get_demucs_separator(demucs_model)
    wav_tensor = torch.from_numpy(stereo)
    try:
        _, stems = separator.separate_tensor(wav_tensor, sr=sr)
    except Exception:
        # Fallback to CPU if MPS hits an edge-case tensor shape error
        cpu_sep = _DEMUCS_SEPARATOR_CACHE.get(f"{demucs_model}:cpu")
        if cpu_sep is None:
            from demucs.api import Separator

            cpu_sep = Separator(model=demucs_model, device="cpu", shifts=1, progress=False)
            _DEMUCS_SEPARATOR_CACHE[f"{demucs_model}:cpu"] = cpu_sep
        _, stems = cpu_sep.separate_tensor(wav_tensor, sr=sr)

    vocals_t = stems["vocals"].detach().cpu().numpy()  # (C, N)
    accomp_parts = [stems[k].detach().cpu().numpy() for k in stems if k != "vocals"]
    accomp_t = sum(accomp_parts) if accomp_parts else np.zeros_like(vocals_t)

    vocal_mono = vocals_t.mean(axis=0).astype(np.float32)
    accomp_mono = accomp_t.mean(axis=0).astype(np.float32)

    vocal_power = float(np.mean(vocal_mono**2))
    accomp_power = float(np.mean(accomp_mono**2))
    total_power = vocal_power + accomp_power + 1e-12
    music_energy_ratio = accomp_power / total_power
    vocal_rms = math.sqrt(max(vocal_power, 1e-12))
    vocal_rms_db = 20.0 * math.log10(max(vocal_rms, 1e-9))

    # Frame-level active vocal ratio (50ms frames): catches reverb singing while rejecting bleed
    frame_len = max(1, int(sr * 0.05))
    n_frames = len(vocal_mono) // frame_len
    vocal_frame_ratio = 0.0
    if n_frames > 0:
        v_frames = vocal_mono[: n_frames * frame_len].reshape(n_frames, frame_len)
        a_frames = accomp_mono[: n_frames * frame_len].reshape(n_frames, frame_len)
        v_p = np.mean(v_frames**2, axis=1)
        a_p = np.mean(a_frames**2, axis=1)
        v_db = 10.0 * np.log10(np.maximum(v_p, 1e-12))
        active_mask = (v_db > -32.0) & ((v_p / (a_p + 1e-9)) > 0.08)
        vocal_frame_ratio = float(np.mean(active_mask))

    # Downsample vocals stem to 16kHz mono for Silero VAD & clean-vocal ASR
    vocal_16k = resample_poly(vocal_mono, 160, 441).astype(np.float32)
    vad_model = _get_silero_vad_model()
    raw_vad = get_speech_timestamps(
        torch.from_numpy(vocal_16k),
        vad_model,
        threshold=0.35,
        sampling_rate=16000,
        min_speech_duration_ms=200,
        min_silence_duration_ms=150,
        return_seconds=True,
    )
    # Filter out VAD segments that are just faint instrumental bleed (<-38 dBFS)
    vad_segments: list[dict[str, float]] = []
    for seg in raw_vad:
        s_t = float(seg["start"])
        e_t = float(seg["end"])
        i0 = max(0, int(s_t * 16000))
        i1 = min(len(vocal_16k), int(e_t * 16000))
        if i1 <= i0:
            continue
        seg_rms = float(np.sqrt(np.mean(vocal_16k[i0:i1] ** 2)))
        seg_db = 20.0 * math.log10(max(seg_rms, 1e-9))
        if seg_db > -38.0:
            vad_segments.append({"start": round(s_t, 3), "end": round(e_t, 3)})

    vad_active_sec = sum(max(0.0, s["end"] - s["start"]) for s in vad_segments)
    vad_active_ratio = vad_active_sec / max(duration_sec, 0.1)

    has_music_backing = music_energy_ratio >= 0.12
    has_vocals = (
        vocal_rms_db > -33.0
        and music_energy_ratio < 0.95
        and (
            (vad_active_sec >= 1.2 and vad_active_ratio >= 0.06 and vocal_frame_ratio >= 0.10)
            or (vad_active_sec >= 0.7 and vocal_frame_ratio >= 0.18 and vocal_rms_db > -28.0)
            or (vocal_frame_ratio >= 0.30 and vocal_rms_db > -25.0 and vad_active_sec >= 0.4)
        )
    )

    saved_wav: str | None = None
    if has_vocals and vocals_output_path is not None:
        _write_wav_16k_mono(vocal_16k, vocals_output_path)
        saved_wav = str(vocals_output_path)

    return VocalAnalysis(
        duration_sec=round(duration_sec, 3),
        music_energy_ratio=round(music_energy_ratio, 4),
        vocal_rms_db=round(vocal_rms_db, 2),
        vad_active_sec=round(vad_active_sec, 3),
        vad_active_ratio=round(vad_active_ratio, 4),
        vocal_frame_ratio=round(vocal_frame_ratio, 4),
        has_music_backing=has_music_backing,
        has_vocals=has_vocals,
        method="demucs_silero",
        vad_segments=vad_segments,
        vocals_wav_path=saved_wav,
    )


def _extract_audio_clip(
    audio_path: Path,
    output_path: Path,
    *,
    start_sec: float,
    duration_sec: float = 12.0,
    rate_scale: float = 1.0,
) -> Path:
    """Slice an audio clip and optionally reverse speed-up/slowed pitch+tempo shift."""
    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        f"{max(0.0, start_sec):.3f}",
        "-i",
        str(audio_path),
        "-t",
        f"{max(3.0, duration_sec):.3f}",
        "-vn",
    ]
    if abs(rate_scale - 1.0) > 0.01:
        # TikTok speed-up shifts pitch+tempo together; asetrate reverses both cleanly.
        target_sr = int(round(44100 * rate_scale))
        cmd.extend(["-af", f"aresample=44100,asetrate={target_sr},aresample=44100"])
    else:
        cmd.extend(["-ar", "44100"])
    cmd.extend(["-ac", "1", "-c:a", "aac", "-b:a", "128k", str(output_path)])
    proc = subprocess.run(cmd, capture_output=True, check=False, timeout=45)
    if proc.returncode != 0 or not output_path.is_file() or output_path.stat().st_size == 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()[:200]
        raise RuntimeError(f"ffmpeg_clip_failed:{err}")
    return output_path


def _parse_shazam_response(
    payload: dict[str, Any],
    *,
    clip_start_sec: float,
    rate_scale: float,
) -> SongIdentification | None:
    if not isinstance(payload, dict):
        return None
    track = payload.get("track")
    if not isinstance(track, dict):
        return None
    title = str(track.get("title") or "").strip()
    artist = str(track.get("subtitle") or "").strip()
    if not title:
        return None

    # tempo_scale = (video playback rate) / (original song rate)
    # If we applied rate_scale=0.85 to slow the clip down so Shazam recognized it,
    # then the original video was sped up by 1 / 0.85 ≈ 1.176x.
    video_tempo_scale = 1.0 / rate_scale if rate_scale > 0 else 1.0

    offset_sec: float | None = None
    matches = payload.get("matches")
    if isinstance(matches, list) and matches:
        raw_offset = matches[0].get("offset")
        if isinstance(raw_offset, (int, float)) and math.isfinite(raw_offset):
            # Offset returned by Shazam is where `clip_start_sec` lands in the original track.
            # Extrapolate back to t=0 of the video.
            offset_sec = round(float(raw_offset) - (clip_start_sec * video_tempo_scale), 3)

    shazam_lyrics: list[str] = []
    for sec in track.get("sections") or []:
        if isinstance(sec, dict) and str(sec.get("type") or "").upper() == "LYRICS":
            raw_lines = sec.get("text")
            if isinstance(raw_lines, list):
                shazam_lyrics = [str(ln).strip() for ln in raw_lines if str(ln).strip()]
            break

    return SongIdentification(
        title=title,
        artist=artist,
        match_source="shazam",
        offset_sec=offset_sec,
        tempo_scale=round(video_tempo_scale, 4),
        shazam_key=str(track.get("key") or "") or None,
        isrc=str(track.get("isrc") or "") or None,
        shazam_lyrics=shazam_lyrics,
    )


async def _identify_song_shazam_async(
    audio_path: Path,
    duration_sec: float,
    *,
    vocal_segments: list[dict[str, float]] | None = None,
    try_tempo_variants: bool = True,
) -> SongIdentification | None:
    global _LAST_SHAZAM_CALL_MONO, _SHAZAM_COOLDOWN_UNTIL_MONO
    if time.monotonic() < _SHAZAM_COOLDOWN_UNTIL_MONO:
        raise ShazamRateLimitError("shazam_cooldown_active")

    from aiohttp_retry import ExponentialRetry
    from shazamio import Shazam
    from shazamio.client import HTTPClient

    # Pick optimal probe window (avoid fade-in at t=0 when clip is long enough)
    win_start = 2.0 if duration_sec > 16.0 else 0.0
    if vocal_segments:
        longest = max(vocal_segments, key=lambda s: float(s["end"]) - float(s["start"]))
        win_start = max(0.0, float(longest["start"]) - 0.5)
        if duration_sec > 14.0:
            win_start = min(win_start, max(0.0, duration_sec - 12.0))

    # Bounded retries (default shazamio uses attempts=20 / max_timeout=60s which stalls on 429)
    http_client = HTTPClient(
        retry_options=ExponentialRetry(
            attempts=2,
            start_timeout=1.5,
            max_timeout=4.0,
            statuses={500, 502, 503, 504, 429},
        )
    )
    shazam = Shazam(http_client=http_client)

    async def _recognize_paced(clip_path: Path, rate_scale: float) -> dict[str, Any]:
        global _LAST_SHAZAM_CALL_MONO, _SHAZAM_COOLDOWN_UNTIL_MONO
        gap = 2.5 - (time.monotonic() - _LAST_SHAZAM_CALL_MONO)
        if gap > 0:
            await asyncio.sleep(gap)
        _LAST_SHAZAM_CALL_MONO = time.monotonic()
        try:
            resp = await asyncio.wait_for(shazam.recognize(str(clip_path)), timeout=12.0)
            return resp if isinstance(resp, dict) else {}
        except Exception as exc:
            msg = str(exc)
            is_rate_limit = (
                isinstance(exc, TimeoutError)
                or "429" in msg
                or "Too Many" in msg
                or "Failed to decode json" in msg
            )
            if is_rate_limit:
                _SHAZAM_COOLDOWN_UNTIL_MONO = time.monotonic() + 600.0
                raise ShazamRateLimitError(msg or type(exc).__name__) from exc
            LOGGER.debug("shazam recognize error (%.2fx): %s", rate_scale, exc)
            return {}

    try:
        with tempfile.TemporaryDirectory(prefix="fc-shazam-") as tmp:
            tmp_dir = Path(tmp)
            # Pass 1: normal speed 1.0x on primary vocal window
            clip_1x = tmp_dir / "clip_1x.m4a"
            _extract_audio_clip(
                audio_path, clip_1x, start_sec=win_start, duration_sec=12.0, rate_scale=1.0
            )
            resp = await _recognize_paced(clip_1x, 1.0)
            parsed = _parse_shazam_response(resp, clip_start_sec=win_start, rate_scale=1.0)
            if parsed is not None:
                return parsed

            # Pass 2: TikTok/Douyin sped-up recovery (~1.18x -> 0.85x)
            if try_tempo_variants:
                clip_85 = tmp_dir / "clip_85.m4a"
                _extract_audio_clip(
                    audio_path, clip_85, start_sec=win_start, duration_sec=14.0, rate_scale=0.85
                )
                resp = await _recognize_paced(clip_85, 0.85)
                parsed = _parse_shazam_response(resp, clip_start_sec=win_start, rate_scale=0.85)
                if parsed is not None:
                    return parsed
    finally:
        try:
            await http_client.close()
        except Exception:
            pass
    return None


def identify_song_shazam(
    audio_path: Path,
    duration_sec: float,
    *,
    vocal_segments: list[dict[str, float]] | None = None,
    try_tempo_variants: bool = True,
) -> SongIdentification | None:
    """Synchronous wrapper around free ``shazamio`` audio fingerprinting."""
    return asyncio.run(
        _identify_song_shazam_async(
            audio_path,
            duration_sec,
            vocal_segments=vocal_segments,
            try_tempo_variants=try_tempo_variants,
        )
    )


def parse_lrc_lines(
    raw_text: str,
    *,
    title: str = "",
    artist: str = "",
) -> tuple[list[LyricLine], bool, bool]:
    """Parse LRC or plain lyrics into clean LyricLine list.

    Returns ``(lines, is_synced, is_instrumental_placeholder)``.
    """
    if not raw_text or not raw_text.strip():
        return [], False, False

    norm_title = normalize_lyric_text(title, fold_accents=True)
    norm_artist = normalize_lyric_text(artist, fold_accents=True)

    timed_lines: list[LyricLine] = []
    plain_lines: list[LyricLine] = []
    saw_instrumental_marker = False

    for raw_line in raw_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if _LRC_META_TAG_RE.match(line):
            continue

        timestamps = list(_LRC_TIMESTAMP_RE.finditer(line))
        body = _LRC_TIMESTAMP_RE.sub("", line).strip()
        if not body:
            continue
        if _PURE_INSTRUMENTAL_LYRIC_RE.match(body):
            saw_instrumental_marker = True
            continue
        if _CREDIT_LINE_RE.match(body) or _BRACKET_SECTION_RE.match(body):
            continue

        if timestamps:
            for match in timestamps:
                mins = int(match.group(1))
                secs = int(match.group(2))
                frac_raw = match.group(3) or "0"
                if len(frac_raw) == 2:
                    frac = int(frac_raw) / 100.0
                elif len(frac_raw) == 3:
                    frac = int(frac_raw) / 1000.0
                else:
                    frac = int(frac_raw) / (10 ** len(frac_raw))
                t_sec = round(mins * 60.0 + secs + frac, 3)

                # Drop NetEase-style header cue at t <= 2.5s that only states "Title - Artist"
                if t_sec <= 2.5 and norm_title:
                    norm_body = normalize_lyric_text(body, fold_accents=True)
                    if norm_body == norm_title or (
                        norm_title in norm_body and norm_artist and norm_artist in norm_body
                    ):
                        continue
                timed_lines.append(LyricLine(text=body, time_sec=t_sec))
        else:
            plain_lines.append(LyricLine(text=body, time_sec=None))

    if timed_lines:
        timed_lines.sort(key=lambda ln: ln.time_sec if ln.time_sec is not None else 0.0)
        return timed_lines, True, False
    if plain_lines:
        return plain_lines, False, False
    return [], False, saw_instrumental_marker


def _fetch_lrclib_candidates(
    title: str,
    artist: str,
    *,
    timeout: float = 8.0,
    exact_only: bool = False,
) -> list[LyricsCandidate]:
    """Query free LRCLIB REST API (exact get + fuzzy search)."""
    raw_items: list[dict[str, Any]] = []
    try:
        client = _get_http_client()
        if title and artist:
            resp = client.get(
                "https://lrclib.net/api/get",
                params={"track_name": title, "artist_name": artist},
                timeout=timeout,
            )
            if resp.status_code == 200:
                data = resp.json()
                if isinstance(data, dict) and (data.get("syncedLyrics") or data.get("plainLyrics")):
                    raw_items.append(data)

        if not (exact_only and raw_items):
            query = f"{title} {artist}".strip() if artist else title
            if query:
                resp = client.get(
                    "https://lrclib.net/api/search", params={"q": query}, timeout=timeout
                )
                if resp.status_code == 200:
                    items = resp.json()
                    if isinstance(items, list):
                        raw_items.extend(it for it in items[:8] if isinstance(it, dict))

        # Only retry title-only search when exact_only=False and combined query missed completely
        if not exact_only and not raw_items and title and artist:
            resp = client.get(
                "https://lrclib.net/api/search", params={"track_name": title}, timeout=timeout
            )
            if resp.status_code == 200:
                items = resp.json()
                if isinstance(items, list):
                    raw_items.extend(it for it in items[:10] if isinstance(it, dict))
    except Exception as exc:
        LOGGER.debug("lrclib request failed for %r / %r: %s", title, artist, exc)
        return []

    scored: list[tuple[float, LyricsCandidate]] = []
    seen_hashes: set[str] = set()
    for item in raw_items:
        cand_title = str(item.get("trackName") or title).strip()
        cand_artist = str(item.get("artistName") or artist).strip()
        is_inst = bool(item.get("instrumental"))
        synced_raw = str(item.get("syncedLyrics") or "").strip()
        plain_raw = str(item.get("plainLyrics") or "").strip()

        raw_lyrics = synced_raw or plain_raw
        if not raw_lyrics and not is_inst:
            continue
        lines, is_synced, inst_marker = parse_lrc_lines(
            raw_lyrics, title=cand_title, artist=cand_artist
        )
        if not lines and not (is_inst or inst_marker):
            continue
        digest = hashlib.sha256(f"{is_synced}:{raw_lyrics}".encode()).hexdigest()[:16]
        if digest in seen_hashes:
            continue
        seen_hashes.add(digest)

        t_sim = text_similarity(title, cand_title) if title else 0.5
        a_sim = text_similarity(artist, cand_artist) if artist else 0.65
        if title and t_sim < 0.35:
            continue
        score = t_sim * 0.65 + a_sim * 0.25 + (0.15 if is_synced else 0.0)
        dur = item.get("duration")
        scored.append(
            (
                score,
                LyricsCandidate(
                    title=cand_title,
                    artist=cand_artist,
                    source="lrclib",
                    synced=is_synced,
                    lines=lines,
                    raw_text=raw_lyrics,
                    instrumental=is_inst or inst_marker,
                    duration_sec=float(dur) if isinstance(dur, (int, float)) else None,
                ),
            )
        )

    scored.sort(key=lambda pair: pair[0], reverse=True)
    return [cand for _, cand in scored[:8]]


def _fetch_syncedlyrics_candidates(
    title: str,
    artist: str,
) -> list[LyricsCandidate]:
    """Query fast free synced providers via ``syncedlyrics`` (NetEase, Musixmatch)."""
    import syncedlyrics

    query = f"{title} {artist}".strip() if artist else title
    if not query:
        return []

    # NetEase is fast & essential for CJK/Douyin; Musixmatch covers global/V-Pop fallback.
    provider_groups: list[tuple[str, list[str]]] = (
        [("netease", ["NetEase"]), ("musixmatch", ["Musixmatch"])]
        if _has_cjk(query)
        else [("musixmatch", ["Musixmatch"]), ("netease", ["NetEase"])]
    )

    candidates: list[LyricsCandidate] = []
    seen_hashes: set[str] = set()
    for src_name, provs in provider_groups:
        try:
            raw = syncedlyrics.search(query, providers=provs)
        except Exception as exc:
            LOGGER.debug("syncedlyrics %s failed for %r: %s", src_name, query, exc)
            raw = None
        if not raw and artist and src_name == "netease" and _has_cjk(title):
            try:
                raw = syncedlyrics.search(title, providers=provs)
            except Exception:
                raw = None
        if not raw:
            continue
        lines, is_synced, inst_marker = parse_lrc_lines(raw, title=title, artist=artist)
        if not lines and not inst_marker:
            continue
        digest = hashlib.sha256(f"{is_synced}:{raw}".encode()).hexdigest()[:16]
        if digest in seen_hashes:
            continue
        seen_hashes.add(digest)
        candidates.append(
            LyricsCandidate(
                title=title,
                artist=artist,
                source=f"syncedlyrics:{src_name}",
                synced=is_synced,
                lines=lines,
                raw_text=raw,
                instrumental=inst_marker,
            )
        )
        if is_synced:
            break
    return candidates


def _resolve_canonical_artists_itunes(title: str, *, timeout: float = 6.0) -> list[tuple[str, str]]:
    """Resolve top canonical ``(track, artist)`` pairs for cover/ambiguous titles via iTunes API."""
    if not title:
        return []
    out: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    try:
        client = _get_http_client()
        resp = client.get(
            "https://itunes.apple.com/search",
            params={"term": title, "entity": "song", "limit": 5},
            timeout=timeout,
        )
        if resp.status_code != 200:
            return []
        for item in (resp.json() or {}).get("results") or []:
            if not isinstance(item, dict):
                continue
            t_name = clean_song_title_for_search(str(item.get("trackName") or "").strip())
            a_name = str(item.get("artistName") or "").strip()
            key = (t_name.lower(), a_name.lower())
            if t_name and a_name and key not in seen and text_similarity(title, t_name) >= 0.45:
                seen.add(key)
                out.append((t_name, a_name))
    except Exception as exc:
        LOGGER.debug("itunes search failed for %r: %s", title, exc)
    return out[:2]


def fetch_lyrics_candidates(
    title: str,
    artist: str,
    *,
    shazam_lyrics: list[str] | None = None,
) -> list[LyricsCandidate]:
    """Gather deduplicated lyrics candidates from free providers (LRCLIB, NetEase, Shazam...)."""
    candidates: list[LyricsCandidate] = []
    clean_t = clean_song_title_for_search(title)
    clean_a = clean_song_title_for_search(artist) if artist else ""

    exact_artist_hits = _fetch_lrclib_candidates(clean_t, clean_a)
    candidates.extend(exact_artist_hits)

    # If artist is missing or returned no close artist match (e.g. Douyin cover uploader),
    # resolve top 2 canonical popular artists via free iTunes Search (exact_only LRCLIB lookup).
    has_artist_match = bool(clean_a) and any(
        text_similarity(clean_a, c.artist) >= 0.55 for c in exact_artist_hits
    )
    if clean_t and not has_artist_match:
        seen_sigs = {
            hashlib.sha256(f"{c.synced}:{c.raw_text}".encode()).hexdigest()[:16] for c in candidates
        }
        for canon_title, canon_artist in _resolve_canonical_artists_itunes(clean_t):
            if clean_a and text_similarity(clean_a, canon_artist) >= 0.85:
                continue
            for cand in _fetch_lrclib_candidates(canon_title, canon_artist, exact_only=True)[:2]:
                sig = hashlib.sha256(f"{cand.synced}:{cand.raw_text}".encode()).hexdigest()[:16]
                if sig not in seen_sigs:
                    seen_sigs.add(sig)
                    candidates.append(cand)

    has_synced = any(c.synced and c.lines for c in candidates)
    if not has_synced or _has_cjk(clean_t):
        candidates.extend(_fetch_syncedlyrics_candidates(clean_t, clean_a))

    if shazam_lyrics:
        raw_shazam = "\n".join(shazam_lyrics)
        lines, is_synced, inst_marker = parse_lrc_lines(raw_shazam, title=title, artist=artist)
        if lines:
            candidates.append(
                LyricsCandidate(
                    title=title,
                    artist=artist,
                    source="shazam_lyrics",
                    synced=is_synced,
                    lines=lines,
                    raw_text=raw_shazam,
                    instrumental=inst_marker,
                )
            )

    # Sort: synced with lines first, then plain with lines, then instrumental markers
    candidates.sort(
        key=lambda c: (
            0 if (c.synced and c.lines) else (1 if c.lines else 2),
            0 if c.source == "lrclib" else 1,
        )
    )
    return candidates


def search_song_by_vocal_lyrics(
    vocal_segments: list[dict[str, Any]],
    *,
    timeout: float = 10.0,
) -> list[tuple[SongIdentification, LyricsCandidate]]:
    """Fallback: search LRCLIB by clean vocal lyric snippet when metadata & Shazam miss."""
    clean_lines = [
        str(s.get("text") or "").strip()
        for s in vocal_segments
        if len(normalize_lyric_text(str(s.get("text") or ""))) >= 8
    ]
    if not clean_lines:
        return []

    # Try longest/middle 1-2 lines as search snippet
    queries: list[str] = []
    if len(clean_lines) >= 2:
        queries.append(f"{clean_lines[0]} {clean_lines[1]}"[:100])
        mid = len(clean_lines) // 2
        if mid > 0:
            queries.append(
                f"{clean_lines[mid]} {clean_lines[min(mid + 1, len(clean_lines) - 1)]}"[:100]
            )
    else:
        queries.append(clean_lines[0][:100])

    headers = {"User-Agent": "FeedControlBot/1.0 (local-warehouse-lyrics-sync)"}
    out: list[tuple[SongIdentification, LyricsCandidate]] = []
    seen: set[tuple[str, str]] = set()
    try:
        with httpx.Client(timeout=timeout, headers=headers, follow_redirects=True) as client:
            for q in queries[:2]:
                resp = client.get("https://lrclib.net/api/search", params={"q": q})
                if resp.status_code != 200:
                    continue
                items = resp.json()
                if not isinstance(items, list):
                    continue
                for item in items[:5]:
                    if not isinstance(item, dict):
                        continue
                    t_name = str(item.get("trackName") or "").strip()
                    a_name = str(item.get("artistName") or "").strip()
                    key = (t_name.lower(), a_name.lower())
                    if not t_name or key in seen:
                        continue
                    raw_lrc = str(item.get("syncedLyrics") or item.get("plainLyrics") or "").strip()
                    if not raw_lrc:
                        continue
                    lines, is_synced, inst_marker = parse_lrc_lines(
                        raw_lrc, title=t_name, artist=a_name
                    )
                    if not lines or inst_marker:
                        continue
                    seen.add(key)
                    ident = SongIdentification(
                        title=t_name,
                        artist=a_name,
                        match_source="lyrics_search",
                    )
                    cand = LyricsCandidate(
                        title=t_name,
                        artist=a_name,
                        source="lrclib_search",
                        synced=is_synced,
                        lines=lines,
                        raw_text=raw_lrc,
                    )
                    out.append((ident, cand))
    except Exception as exc:
        LOGGER.debug("lrclib lyrics search failed: %s", exc)
    return out


def _estimate_line_end_times(
    lines: list[LyricLine], default_step: float = 3.5
) -> list[tuple[float, float, str]]:
    """Convert timed LyricLine sequence into ``(start, end, text)`` intervals."""
    timed = [ln for ln in lines if ln.time_sec is not None]
    out: list[tuple[float, float, str]] = []
    for idx, ln in enumerate(timed):
        start = float(ln.time_sec or 0.0)
        if idx + 1 < len(timed):
            nxt = float(timed[idx + 1].time_sec or (start + default_step))
            end = min(nxt, start + 8.0) if nxt > start + 0.25 else start + default_step
        else:
            end = start + default_step
        out.append((start, max(end, start + 0.4), ln.text))
    return out


def _score_offset_lrc_alignment(
    lrc_intervals: list[tuple[float, float, str]],
    vocal_segments: list[dict[str, Any]],
    *,
    offset_sec: float,
    tempo_scale: float,
    clip_duration: float,
) -> tuple[float, float, float, list[dict[str, Any]]]:
    """Project LRC intervals onto video time via ``(t_lrc - offset) / tempo_scale``."""
    projected: list[dict[str, Any]] = []
    for l_start, l_end, text in lrc_intervals:
        v_start = (l_start - offset_sec) / tempo_scale
        v_end = (l_end - offset_sec) / tempo_scale
        if v_end <= 0.15 or v_start >= clip_duration - 0.15:
            continue
        clamped_start = max(0.0, v_start)
        clamped_end = min(clip_duration, max(v_end, clamped_start + 0.4))
        projected.append(
            {
                "start": round(clamped_start, 3),
                "end": round(clamped_end, 3),
                "text": text,
                "_lrc_start": l_start,
            }
        )

    if not projected:
        return 0.0, 0.0, 0.0, []

    line_sims: list[float] = []
    matched_count = 0
    for cue in projected:
        c_s, c_e = cue["start"], cue["end"]
        overlapping = [
            str(s["text"])
            for s in vocal_segments
            if float(s["end"]) > c_s - 0.8 and float(s["start"]) < c_e + 0.8
        ]
        if not overlapping:
            line_sims.append(0.0)
            continue
        best_sim = max(
            text_similarity(cue["text"], " ".join(overlapping)),
            max(text_similarity(cue["text"], t) for t in overlapping),
        )
        line_sims.append(best_sim)
        if best_sim >= 0.35:
            matched_count += 1

    # Also compute global concatenated text similarity (guards against partial overlap cheating)
    proj_joined = " ".join(c["text"] for c in projected)
    vocal_joined = " ".join(str(s["text"]) for s in vocal_segments)
    overall_sim = text_similarity(proj_joined, vocal_joined)
    sorted_sims = sorted(line_sims)
    median_sim = sorted_sims[len(sorted_sims) // 2] if sorted_sims else 0.0
    match_ratio = matched_count / len(projected)
    clean_cues = [{"start": c["start"], "end": c["end"], "text": c["text"]} for c in projected]
    return overall_sim, median_sim, match_ratio, clean_cues


def _find_best_lyric_window(
    lines: list[LyricLine],
    vocal_segments: list[dict[str, Any]],
    *,
    preferred_offset_sec: float | None = None,
) -> tuple[int, int, float]:
    """Slide over official lyric lines to find the best contiguous window matching vocal ASR."""
    if not lines or not vocal_segments:
        return 0, 0, 0.0

    vocal_joined = " ".join(str(s["text"]) for s in vocal_segments)
    vocal_len = max(
        1, len(_compact_for_ratio(normalize_lyric_text(vocal_joined, fold_accents=True)))
    )
    n_lines = len(lines)
    line_lens = [
        max(1, len(_compact_for_ratio(normalize_lyric_text(ln.text, fold_accents=True))))
        for ln in lines
    ]

    best_score = -1.0
    best_span = (0, min(n_lines, max(1, len(vocal_segments))))

    # Pre-score individual lines to avoid scanning dead verses on very long songs
    seg_texts = [str(s["text"]) for s in vocal_segments]
    for i in range(n_lines):
        acc_len = 0
        for j in range(i + 1, min(n_lines + 1, i + max(24, len(vocal_segments) * 3 + 4))):
            acc_len += line_lens[j - 1]
            # Prune windows way shorter or way longer than the clip's vocal transcript
            if acc_len < vocal_len * 0.45 and j < n_lines:
                continue
            if acc_len > vocal_len * 2.15 and j > i + 1:
                break

            window_text = " ".join(lines[k].text for k in range(i, j))
            sim = text_similarity(window_text, vocal_joined)

            # Small tie-breaker bonus if line[i] is close to Shazam's known song offset
            bonus = 0.0
            if preferred_offset_sec is not None and lines[i].time_sec is not None:
                dist = abs(float(lines[i].time_sec) - preferred_offset_sec)
                if dist <= 12.0:
                    bonus = 0.04 * (1.0 - dist / 12.0)

            # Small anchor bonus for first/last segment alignment
            if seg_texts:
                head_sim = text_similarity(lines[i].text, seg_texts[0])
                tail_sim = text_similarity(lines[j - 1].text, seg_texts[-1])
                bonus += 0.05 * (head_sim + tail_sim)

            score = sim + bonus
            if score > best_score:
                best_score = score
                best_span = (i, j)

    return best_span[0], best_span[1], max(0.0, best_score)


def _fit_affine_lrc_to_video(
    window_lines: list[LyricLine],
    vocal_segments: list[dict[str, Any]],
) -> tuple[float, float, float, int] | None:
    """Fit ``t_video = slope * t_lrc + intercept`` robustly from high-confidence anchor lines.

    Returns ``(slope, intercept, median_residual_sec, anchor_count)`` where
    ``tempo_scale = 1 / slope`` automatically recovers TikTok speed-up/slowed rate!
    """
    timed_indices = [idx for idx, ln in enumerate(window_lines) if ln.time_sec is not None]
    if len(timed_indices) < 2 or not vocal_segments:
        return None

    # Find strong monotonic anchor pairs (t_lrc, t_seg_start)
    anchors: list[tuple[float, float, float]] = []
    last_seg_idx = -1
    for idx in timed_indices:
        ln = window_lines[idx]
        best_sim = 0.0
        best_s_idx = -1
        for s_idx in range(last_seg_idx + 1, len(vocal_segments)):
            sim = text_similarity(ln.text, str(vocal_segments[s_idx]["text"]))
            if sim > best_sim:
                best_sim = sim
                best_s_idx = s_idx
        if best_sim >= 0.45 and best_s_idx >= 0:
            anchors.append(
                (float(ln.time_sec or 0.0), float(vocal_segments[best_s_idx]["start"]), best_sim)
            )
            last_seg_idx = best_s_idx

    if len(anchors) < 2:
        return None

    # Robust Theil-Sen median pairwise slope constrained to realistic playback speeds [0.65..1.45]
    slopes: list[float] = []
    for a_i in range(len(anchors)):
        for a_j in range(a_i + 1, len(anchors)):
            dt_lrc = anchors[a_j][0] - anchors[a_i][0]
            dt_vid = anchors[a_j][1] - anchors[a_i][1]
            if dt_lrc >= 1.5 and dt_vid > 0.2:
                s = dt_vid / dt_lrc
                if 0.65 <= s <= 1.45:
                    slopes.append(s)

    if not slopes:
        return None
    slopes.sort()
    slope = slopes[len(slopes) // 2]
    # Snap near-1.0 slopes to 1.0 to avoid tiny jitter on normal-speed songs
    if 0.96 <= slope <= 1.04:
        slope = 1.0

    intercepts = sorted(t_vid - slope * t_lrc for t_lrc, t_vid, _ in anchors)
    intercept = intercepts[len(intercepts) // 2]
    residuals = sorted(abs((slope * t_lrc + intercept) - t_vid) for t_lrc, t_vid, _ in anchors)
    median_residual = residuals[len(residuals) // 2]
    return slope, intercept, median_residual, len(anchors)


def _monotonic_dp_align(
    window_lines: list[LyricLine],
    vocal_segments: list[dict[str, Any]],
    clip_duration: float,
) -> list[dict[str, Any]]:
    """Align official lyric lines onto vocal segment timestamps via monotonic DP."""
    m = len(window_lines)
    k = len(vocal_segments)
    if m == 0 or k == 0:
        return []

    # DP table dp[i][j] = max score aligning first i lyric lines with first j vocal segments.
    # Transitions:
    # - (1, 1): 1 lyric line <-> 1 vocal segment
    # - (2, 1): 2 lyric lines <-> 1 vocal segment (split segment proportionally by char length)
    # - (1, 2): 1 lyric line <-> 2 vocal segments (merge segment span)
    # - (1, 0): skip lyric line (small penalty)
    # - (0, 1): skip vocal segment (small penalty)
    neg_inf = -1e9
    dp = [[neg_inf] * (k + 1) for _ in range(m + 1)]
    back: list[list[tuple[int, int] | None]] = [[None] * (k + 1) for _ in range(m + 1)]
    dp[0][0] = 0.0

    skip_l_pen = -0.18
    skip_s_pen = -0.12

    for i in range(m + 1):
        for j in range(k + 1):
            cur = dp[i][j]
            if cur <= neg_inf / 2:
                continue
            # Skip lyric line
            if i + 1 <= m and cur + skip_l_pen > dp[i + 1][j]:
                dp[i + 1][j] = cur + skip_l_pen
                back[i + 1][j] = (i, j)
            # Skip vocal segment
            if j + 1 <= k and cur + skip_s_pen > dp[i][j + 1]:
                dp[i][j + 1] = cur + skip_s_pen
                back[i][j + 1] = (i, j)
            # 1-to-1
            if i + 1 <= m and j + 1 <= k:
                sim = text_similarity(window_lines[i].text, str(vocal_segments[j]["text"]))
                val = cur + sim
                if val > dp[i + 1][j + 1]:
                    dp[i + 1][j + 1] = val
                    back[i + 1][j + 1] = (i, j)
            # 2 lyric lines <-> 1 vocal segment
            if i + 2 <= m and j + 1 <= k:
                combined_l = f"{window_lines[i].text} {window_lines[i + 1].text}"
                sim = text_similarity(combined_l, str(vocal_segments[j]["text"]))
                val = cur + sim * 1.65
                if val > dp[i + 2][j + 1]:
                    dp[i + 2][j + 1] = val
                    back[i + 2][j + 1] = (i, j)
            # 1 lyric line <-> 2 vocal segments
            if i + 1 <= m and j + 2 <= k:
                combined_s = f"{vocal_segments[j]['text']} {vocal_segments[j + 1]['text']}"
                sim = text_similarity(window_lines[i].text, combined_s)
                val = cur + sim * 1.15
                if val > dp[i + 1][j + 2]:
                    dp[i + 1][j + 2] = val
                    back[i + 1][j + 2] = (i, j)

    # Backtrack path
    steps: list[tuple[int, int, int, int]] = []
    ci, cj = m, k
    while ci > 0 or cj > 0:
        prev = back[ci][cj]
        if prev is None:
            break
        pi, pj = prev
        steps.append((pi, ci, pj, cj))
        ci, cj = pi, pj
    steps.reverse()

    cues: list[dict[str, Any]] = []
    for i0, i1, j0, j1 in steps:
        if i1 == i0 or j1 == j0:
            continue
        t_start = max(0.0, float(vocal_segments[j0]["start"]))
        t_end = min(clip_duration, max(float(vocal_segments[j1 - 1]["end"]), t_start + 0.4))
        n_matched_lines = i1 - i0
        if n_matched_lines == 1:
            cues.append(
                {
                    "start": round(t_start, 3),
                    "end": round(t_end, 3),
                    "text": window_lines[i0].text,
                }
            )
        else:
            # Split time proportionally by normalized character count
            span = max(0.4, t_end - t_start)
            weights = [max(1, len(window_lines[idx].text)) for idx in range(i0, i1)]
            total_w = float(sum(weights))
            cursor = t_start
            for offset_idx, w in enumerate(weights):
                dur = span * (w / total_w)
                c_end = t_end if offset_idx == len(weights) - 1 else min(t_end, cursor + dur)
                cues.append(
                    {
                        "start": round(cursor, 3),
                        "end": round(max(c_end, cursor + 0.25), 3),
                        "text": window_lines[i0 + offset_idx].text,
                    }
                )
                cursor = c_end

    # Ensure strictly monotonic non-overlapping cue boundaries
    for idx in range(1, len(cues)):
        if cues[idx]["start"] < cues[idx - 1]["end"]:
            mid = round((cues[idx - 1]["end"] + cues[idx]["start"]) / 2.0, 3)
            cues[idx - 1]["end"] = max(cues[idx - 1]["start"] + 0.2, mid)
            cues[idx]["start"] = cues[idx - 1]["end"]
            if cues[idx]["end"] <= cues[idx]["start"]:
                cues[idx]["end"] = round(min(clip_duration, cues[idx]["start"] + 0.4), 3)
    return cues


def align_and_verify_lyrics(
    candidate: LyricsCandidate,
    vocal_segments: list[dict[str, Any]],
    *,
    clip_duration: float,
    match_source: str,
    shazam_offset_sec: float | None = None,
    shazam_tempo_scale: float = 1.0,
    fallback_lang: str | None = None,
) -> AlignmentResult:
    """Slice official lyrics to the exact video clip, align timestamps, and cross-verify."""
    clean_vocal = [
        {
            "start": max(0.0, float(s.get("start") or 0.0)),
            "end": max(float(s.get("end") or 0.0), float(s.get("start") or 0.0) + 0.1),
            "text": str(s.get("text") or "").strip(),
        }
        for s in vocal_segments
        if str(s.get("text") or "").strip()
    ]
    if not candidate.lines or not clean_vocal:
        return AlignmentResult(
            accepted=False,
            reason="missing_lyrics_or_vocals",
            alignment_method="none",
            overall_similarity=0.0,
            median_line_similarity=0.0,
            line_match_ratio=0.0,
            tempo_estimate=1.0,
            offset_estimate=None,
            segments=[],
        )

    eff_duration = max(
        clip_duration,
        max(float(s["end"]) for s in clean_vocal),
        1.0,
    )

    best_cues: list[dict[str, Any]] = []
    best_method = "none"
    best_overall = 0.0
    best_median = 0.0
    best_match_ratio = 0.0
    best_tempo = shazam_tempo_scale
    best_offset = shazam_offset_sec

    # Strategy 1: Direct Shazam offset + synced LRC with fine delta search [-4.0s .. +4.0s]
    if candidate.synced and shazam_offset_sec is not None:
        lrc_intervals = _estimate_line_end_times(candidate.lines)
        best_s1_score = -1.0
        for delta_step in range(-16, 17):
            cand_offset = shazam_offset_sec + delta_step * 0.25
            o_sim, m_sim, r_match, cues = _score_offset_lrc_alignment(
                lrc_intervals,
                clean_vocal,
                offset_sec=cand_offset,
                tempo_scale=shazam_tempo_scale,
                clip_duration=eff_duration,
            )
            composite = 0.55 * o_sim + 0.30 * m_sim + 0.15 * r_match
            if cues and composite > best_s1_score:
                best_s1_score = composite
                best_cues = cues
                best_method = "lrc_shazam_offset"
                best_overall = o_sim
                best_median = m_sim
                best_match_ratio = r_match
                best_tempo = shazam_tempo_scale
                best_offset = round(cand_offset, 3)

    # Strategy 2: Sliding-window subsequence match -> affine LRC fit OR monotonic DP
    win_i, win_j, _ = _find_best_lyric_window(
        candidate.lines,
        clean_vocal,
        preferred_offset_sec=shazam_offset_sec,
    )
    window_lines = candidate.lines[win_i:win_j]

    # 2a. If synced LRC, try robust affine fit t_video = slope * t_lrc + intercept
    if candidate.synced and len(window_lines) >= 2:
        fit = _fit_affine_lrc_to_video(window_lines, clean_vocal)
        if fit is not None:
            slope, intercept, median_res, anchor_count = fit
            if median_res <= 1.35 and anchor_count >= 2:
                tempo_est = round(1.0 / slope, 4)
                offset_est = round(-intercept / slope, 3)
                lrc_intervals = _estimate_line_end_times(candidate.lines)
                o_sim, m_sim, r_match, cues = _score_offset_lrc_alignment(
                    lrc_intervals,
                    clean_vocal,
                    offset_sec=offset_est,
                    tempo_scale=tempo_est,
                    clip_duration=eff_duration,
                )
                s2a_comp = 0.55 * o_sim + 0.30 * m_sim + 0.15 * r_match
                cur_comp = 0.55 * best_overall + 0.30 * best_median + 0.15 * best_match_ratio
                if cues and s2a_comp > cur_comp + 0.02:
                    best_cues = cues
                    best_method = "lrc_affine_fit"
                    best_overall = o_sim
                    best_median = m_sim
                    best_match_ratio = r_match
                    best_tempo = tempo_est
                    best_offset = offset_est

    # 2b. Monotonic DP alignment directly onto vocal segment timestamps
    dp_cues = _monotonic_dp_align(window_lines, clean_vocal, eff_duration)
    if dp_cues:
        vocal_joined = " ".join(s["text"] for s in clean_vocal)
        dp_joined = " ".join(c["text"] for c in dp_cues)
        dp_overall = text_similarity(dp_joined, vocal_joined)
        dp_line_sims: list[float] = []
        dp_matched = 0
        for cue in dp_cues:
            overlapping = [
                s["text"]
                for s in clean_vocal
                if s["end"] > cue["start"] - 0.5 and s["start"] < cue["end"] + 0.5
            ]
            sim = (
                max(
                    text_similarity(cue["text"], " ".join(overlapping)),
                    max(text_similarity(cue["text"], t) for t in overlapping),
                )
                if overlapping
                else 0.0
            )
            dp_line_sims.append(sim)
            if sim >= 0.35:
                dp_matched += 1
        dp_sorted = sorted(dp_line_sims)
        dp_median = dp_sorted[len(dp_sorted) // 2] if dp_sorted else 0.0
        dp_ratio = dp_matched / len(dp_cues)

        dp_comp = 0.55 * dp_overall + 0.30 * dp_median + 0.15 * dp_ratio
        cur_comp = 0.55 * best_overall + 0.30 * best_median + 0.15 * best_match_ratio
        # Slightly prefer LRC timing (+0.03) when tied because LRC rhythm is cleaner
        lrc_preference = 0.03 if best_method.startswith("lrc_") else 0.0
        if dp_comp > cur_comp + lrc_preference:
            best_cues = dp_cues
            best_method = "dp_segment_align"
            best_overall = dp_overall
            best_median = dp_median
            best_match_ratio = dp_ratio

    # Cross-verification gate (strictly prevents wrong-song subtitle pollution)
    if not best_cues:
        return AlignmentResult(
            accepted=False,
            reason="no_aligned_cues",
            alignment_method=best_method,
            overall_similarity=0.0,
            median_line_similarity=0.0,
            line_match_ratio=0.0,
            tempo_estimate=best_tempo,
            offset_estimate=best_offset,
            segments=[],
        )

    if match_source == "shazam":
        accepted = (best_overall >= 0.36 and best_median >= 0.30 and best_match_ratio >= 0.35) or (
            best_overall >= 0.28 and best_median >= 0.38 and best_match_ratio >= 0.50
        )
    else:
        accepted = (best_overall >= 0.44 and best_median >= 0.35 and best_match_ratio >= 0.40) or (
            best_overall >= 0.38 and best_median >= 0.48 and best_match_ratio >= 0.55
        )

    lang = detect_lyrics_language("\n".join(c["text"] for c in best_cues), fallback=fallback_lang)
    return AlignmentResult(
        accepted=accepted,
        reason="verified" if accepted else "rejected_low_similarity",
        alignment_method=best_method,
        overall_similarity=round(best_overall, 4),
        median_line_similarity=round(best_median, 4),
        line_match_ratio=round(best_match_ratio, 4),
        tempo_estimate=round(best_tempo, 4),
        offset_estimate=best_offset,
        segments=best_cues,
        language=lang,
    )


def _resolve_local_whisper_model(model: str) -> str:
    """Resolve HF repo to local cache directory once so mlx_whisper skips repeated hub pings."""
    if model in _LOCAL_WHISPER_PATH_CACHE:
        return _LOCAL_WHISPER_PATH_CACHE[model]
    if Path(model).exists():
        _LOCAL_WHISPER_PATH_CACHE[model] = model
        return model
    try:
        from huggingface_hub import snapshot_download

        local_dir = snapshot_download(repo_id=model, local_files_only=True)
        _LOCAL_WHISPER_PATH_CACHE[model] = local_dir
        return local_dir
    except Exception:
        return model


def _default_vocal_transcribe(vocals_wav: Path, model: str) -> dict[str, Any]:
    import mlx_whisper  # type: ignore[import-not-found]

    resolved = _resolve_local_whisper_model(model)
    return mlx_whisper.transcribe(
        str(vocals_wav),
        path_or_hf_repo=resolved,
        condition_on_previous_text=False,
    )


def _bundle_has_music_caption_hint(bundle_dir: Path, title: str | None) -> bool:
    if title and _MUSIC_HASHTAG_RE.search(title):
        return True
    content_file = bundle_dir / "metadata" / "content.txt"
    if content_file.is_file():
        try:
            text = content_file.read_text(encoding="utf-8", errors="replace")[:600]
            if _MUSIC_HASHTAG_RE.search(text):
                return True
        except Exception:
            pass
    return False


def select_music_candidates(
    conn: Any,
    root: Path,
    *,
    scope: str = "music",
    video_keys: list[str] | None = None,
    force: bool = False,
    limit: int | None = None,
    allow_shazam: bool = True,
) -> list[dict[str, Any]]:
    """Select warehouse video rows eligible for vocal filtering & verified lyrics sync."""
    if video_keys:
        placeholders = ",".join("?" for _ in video_keys)
        rows = conn.execute(
            f"""
            SELECT video_key, platform, post_id, bundle_relpath, account_handle, title,
                   duration_sec, audio_type, content_format, music_subtype,
                   has_audio_stream, has_extracted_audio, lyrics_status
            FROM videos
            WHERE video_key IN ({placeholders})
            ORDER BY video_key
            """,
            tuple(video_keys),
        ).fetchall()
        selected = [dict(r) for r in rows]
        return selected[:limit] if limit is not None else selected

    rows = conn.execute("""
        SELECT video_key, platform, post_id, bundle_relpath, account_handle, title,
               duration_sec, audio_type, content_format, music_subtype,
               has_audio_stream, has_extracted_audio, lyrics_status
        FROM videos
        WHERE has_video = 1 AND has_audio_stream = 1
        ORDER BY
          CASE WHEN audio_type = 'music_only' THEN 0
               WHEN audio_type = 'unknown' THEN 1
               ELSE 2 END,
          CASE WHEN lyrics_status IS NULL THEN 0
               WHEN lyrics_status = 'pending_shazam' THEN 1
               ELSE 2 END,
          duration_sec ASC NULLS LAST,
          video_key ASC
        """).fetchall()

    skip_statuses = {
        "verified",
        "instrumental",
        "skipped_speech",
        "unmatched",
        "rejected_mismatch",
    }
    if not allow_shazam:
        skip_statuses.add("pending_shazam")

    selected = []
    for raw in rows:
        row = dict(raw)
        if not force and row.get("lyrics_status") in skip_statuses:
            continue
        if scope == "pending_shazam":
            if row.get("lyrics_status") == "pending_shazam":
                selected.append(row)
                if limit is not None and len(selected) >= limit:
                    break
            continue
        bundle_dir = root / row["bundle_relpath"]
        audio_type = str(row.get("audio_type") or "unknown")
        content_format = str(row.get("content_format") or "")

        if scope == "all":
            selected.append(row)
        elif scope == "music":
            if audio_type == "music_only":
                selected.append(row)
            elif audio_type == "unknown" and extract_song_metadata(
                bundle_dir, account_handle=row.get("account_handle")
            ):
                selected.append(row)
        elif scope == "music_and_suspect":
            if audio_type == "music_only":
                selected.append(row)
            elif audio_type in {"unknown", "speech"}:
                has_song_meta = (
                    extract_song_metadata(bundle_dir, account_handle=row.get("account_handle"))
                    is not None
                )
                suspect_format = content_format in {
                    "performance",
                    "visual_montage",
                    "cinematic",
                    "text_overlay",
                }
                if (
                    has_song_meta
                    or suspect_format
                    or _bundle_has_music_caption_hint(bundle_dir, row.get("title"))
                ):
                    selected.append(row)
                else:
                    asr_segs, _ = load_existing_asr_segments(bundle_dir)
                    if asr_segs and is_likely_whisper_hallucination(
                        asr_segs, row.get("duration_sec")
                    ):
                        selected.append(row)

        if limit is not None and len(selected) >= limit:
            break

    return selected


def sync_video_lyrics(
    root: Path,
    bundle_dir: Path,
    manifest: dict[str, Any],
    *,
    dry_run: bool = False,
    use_demucs: bool = True,
    use_vocal_asr: bool = True,
    allow_shazam: bool = True,
    whisper_model: str | None = None,
    vocal_analyzer_fn: Callable[..., VocalAnalysis] | None = None,
    vocal_transcribe_fn: Callable[[Path, str], dict[str, Any]] | None = None,
    shazam_fn: Callable[..., SongIdentification | None] | None = None,
    lyrics_fetcher_fn: Callable[..., list[LyricsCandidate]] | None = None,
    lyrics_search_fn: Callable[..., list[tuple[SongIdentification, LyricsCandidate]]] | None = None,
) -> dict[str, Any]:
    """Process one warehouse bundle: filter vocals, identify song, fetch & align verified lyrics."""
    from feedcrawler.warehouse import (
        DEFAULT_WHISPER_MODEL,
        _rebuild_script_file,
        _upsert_asset_entry,
        _write_text_atomic,
        extract_audio_from_video,
        relpath_posix,
        resolve_relpath,
        segments_to_srt,
        subtitle_to_script_text,
        utc_now_iso,
    )

    vk = str(manifest.get("video_key") or "")
    assets = manifest.setdefault("assets", [])
    probe = manifest.get("media_probe") or {}
    duration_sec = float(probe.get("duration_sec") or 0.0)
    audio_type = str(manifest.get("audio_type") or "unknown")

    # Locate audio file
    audio_path: Path | None = None
    for a in assets:
        if a.get("role") == "audio":
            cand = resolve_relpath(root, a["relpath"])
            if cand.is_file():
                audio_path = cand
                break
    if audio_path is None:
        for a in assets:
            if a.get("role") == "video":
                vpath = resolve_relpath(root, a["relpath"])
                if vpath.is_file():
                    audio_path = extract_audio_from_video(vpath, bundle_dir / "audio") or vpath
                    break

    if audio_path is None or not audio_path.is_file():
        return {"video_key": vk, "status": "skipped_no_audio"}

    song_hint = extract_song_metadata(bundle_dir, account_handle=manifest.get("account_handle"))
    existing_asr_segs, existing_lang = load_existing_asr_segments(bundle_dir)

    analyzer = vocal_analyzer_fn or analyze_audio_vocals
    shazam_runner = shazam_fn or identify_song_shazam
    fetcher = lyrics_fetcher_fn or fetch_lyrics_candidates
    lyric_searcher = lyrics_search_fn or search_song_by_vocal_lyrics
    chosen_model = whisper_model or os.environ.get("WHISPER_MODEL") or DEFAULT_WHISPER_MODEL

    with tempfile.TemporaryDirectory(prefix="fc-lyrics-") as tmp:
        vocals_wav = Path(tmp) / "vocals_16k.wav"

        # Fast resume: if bundle is `pending_shazam` with cached vocal_analysis & vocal_segments
        # in song_match.json, skip Demucs and clean-vocal Whisper completely!
        cached_match: dict[str, Any] = {}
        match_json_path = bundle_dir / "transcripts" / "song_match.json"
        if manifest.get("lyrics_status") == "pending_shazam" and match_json_path.is_file():
            try:
                parsed_cache = json.loads(match_json_path.read_text(encoding="utf-8"))
                if isinstance(parsed_cache, dict) and parsed_cache.get("has_vocals") is True:
                    cached_match = parsed_cache
            except Exception:
                cached_match = {}

        # Step 1: Vocal vs Instrumental local analysis
        vocal_analysis: VocalAnalysis | None = None
        if cached_match and isinstance(cached_match.get("vocal_analysis"), dict):
            cva = cached_match["vocal_analysis"]
            vocal_analysis = VocalAnalysis(
                duration_sec=float(cva.get("duration_sec") or duration_sec or 0.0),
                music_energy_ratio=float(cva.get("music_energy_ratio") or 0.5),
                vocal_rms_db=float(cva.get("vocal_rms_db") or -20.0),
                vad_active_sec=float(cva.get("vad_active_sec") or 5.0),
                vad_active_ratio=float(cva.get("vad_active_ratio") or 0.3),
                vocal_frame_ratio=float(cva.get("vocal_frame_ratio") or 0.3),
                has_music_backing=bool(cva.get("has_music_backing", True)),
                has_vocals=True,
                method=str(cva.get("method") or "demucs_silero_cached"),
                vad_segments=list(cva.get("vad_segments") or []),
                vocals_wav_path=None,
            )
            if duration_sec <= 0:
                duration_sec = vocal_analysis.duration_sec
        elif use_demucs or vocal_analyzer_fn is not None:
            vocal_analysis = analyzer(audio_path, vocals_output_path=vocals_wav)
            if duration_sec <= 0:
                duration_sec = vocal_analysis.duration_sec

            # Skip pure speech videos (or speech-over-quiet-BGM) when running broad scopes
            is_speech_over_quiet_bgm = (
                audio_type == "speech"
                and vocal_analysis.music_energy_ratio < 0.30
                and song_hint is None
                and bool(existing_asr_segs)
                and not is_likely_whisper_hallucination(existing_asr_segs, duration_sec)
            )
            if (
                audio_type != "music_only"
                and vocal_analysis.has_vocals
                and (not vocal_analysis.has_music_backing or is_speech_over_quiet_bgm)
            ):
                return _finalize_song_match(
                    root=root,
                    bundle_dir=bundle_dir,
                    manifest=manifest,
                    dry_run=dry_run,
                    status="skipped_speech",
                    has_vocals=True,
                    vocal_analysis=vocal_analysis,
                    song_hint=song_hint,
                    ident=None,
                    candidate=None,
                    alignment=None,
                )

            # Instrumental music video -> mark instrumental so rub-web hides ASR subtitles
            # Extra safety: only mark speech-labeled videos instrumental if strongly music-dominated
            if not vocal_analysis.has_vocals:
                if audio_type == "speech" and vocal_analysis.music_energy_ratio < 0.40:
                    return _finalize_song_match(
                        root=root,
                        bundle_dir=bundle_dir,
                        manifest=manifest,
                        dry_run=dry_run,
                        status="skipped_speech",
                        has_vocals=True,
                        vocal_analysis=vocal_analysis,
                        song_hint=song_hint,
                        ident=None,
                        candidate=None,
                        alignment=None,
                    )
                return _finalize_song_match(
                    root=root,
                    bundle_dir=bundle_dir,
                    manifest=manifest,
                    dry_run=dry_run,
                    status="instrumental",
                    has_vocals=False,
                    vocal_analysis=vocal_analysis,
                    song_hint=song_hint,
                    ident=None,
                    candidate=None,
                    alignment=None,
                )
        else:
            # Lightweight fallback when --no-demucs is passed
            if (song_hint and song_hint.hint_instrumental) or is_likely_whisper_hallucination(
                existing_asr_segs, duration_sec
            ):
                return _finalize_song_match(
                    root=root,
                    bundle_dir=bundle_dir,
                    manifest=manifest,
                    dry_run=dry_run,
                    status="instrumental",
                    has_vocals=False,
                    vocal_analysis=None,
                    song_hint=song_hint,
                    ident=None,
                    candidate=None,
                    alignment=None,
                )

        # Step 2: Obtain clean-vocal ASR segments for cross-verification & alignment
        cached_vocal_segs = cached_match.get("cached_vocal_segments") if cached_match else None
        if isinstance(cached_vocal_segs, list) and cached_vocal_segs:
            vocal_segments = list(cached_vocal_segs)
            vocal_lang = str(cached_match.get("cached_vocal_lang") or "") or existing_lang
        else:
            vocal_segments = list(existing_asr_segs)
            vocal_lang = existing_lang
        if (
            use_vocal_asr
            and vocal_analysis is not None
            and vocal_analysis.vocals_wav_path
            and Path(vocal_analysis.vocals_wav_path).is_file()
        ):
            tr_runner = vocal_transcribe_fn or _default_vocal_transcribe
            try:
                out = tr_runner(Path(vocal_analysis.vocals_wav_path), chosen_model)
                raw_segs = out.get("segments") or []
                clean_segs = [
                    {
                        "start": round(float(s.get("start") or 0.0), 3),
                        "end": round(float(s.get("end") or 0.0), 3),
                        "text": str(s.get("text") or "").strip(),
                    }
                    for s in raw_segs
                    if str(s.get("text") or "").strip()
                ]
                if clean_segs and not is_likely_whisper_hallucination(clean_segs, duration_sec):
                    vocal_segments = clean_segs
                    vocal_lang = str(out.get("language") or "") or vocal_lang
            except Exception as exc:
                LOGGER.debug("clean-vocal ASR fallback to existing ASR for %s: %s", vk, exc)

        if not vocal_segments or is_likely_whisper_hallucination(vocal_segments, duration_sec):
            # Demucs saw vocal energy, yet ASR still heard no valid words (likely instrumental)
            if vocal_analysis is not None and (
                vocal_analysis.vad_active_ratio < 0.14 or vocal_analysis.vocal_frame_ratio < 0.20
            ):
                return _finalize_song_match(
                    root=root,
                    bundle_dir=bundle_dir,
                    manifest=manifest,
                    dry_run=dry_run,
                    status="instrumental",
                    has_vocals=False,
                    vocal_analysis=vocal_analysis,
                    song_hint=song_hint,
                    ident=None,
                    candidate=None,
                    alignment=None,
                )

        best_ident: SongIdentification | None = None
        best_candidate: LyricsCandidate | None = None
        best_alignment: AlignmentResult | None = None

        def _try_ident(
            ident: SongIdentification, preloaded: list[LyricsCandidate] | None = None
        ) -> bool:
            nonlocal best_ident, best_candidate, best_alignment
            cands = (
                preloaded
                if preloaded is not None
                else fetcher(ident.title, ident.artist, shazam_lyrics=ident.shazam_lyrics)
            )
            found_accepted = False
            for cand in cands:
                if cand.instrumental and not cand.lines:
                    continue
                aln = align_and_verify_lyrics(
                    cand,
                    vocal_segments,
                    clip_duration=duration_sec,
                    match_source=ident.match_source,
                    shazam_offset_sec=ident.offset_sec,
                    shazam_tempo_scale=ident.tempo_scale,
                    fallback_lang=vocal_lang,
                )
                is_better = (
                    best_alignment is None
                    or (aln.accepted and not best_alignment.accepted)
                    or (
                        aln.accepted == best_alignment.accepted
                        and (aln.overall_similarity + 0.5 * aln.median_line_similarity)
                        > (
                            best_alignment.overall_similarity
                            + 0.5 * best_alignment.median_line_similarity
                        )
                    )
                )
                if is_better:
                    best_ident = ident
                    best_candidate = cand
                    best_alignment = aln
                if aln.accepted:
                    found_accepted = True
                    if aln.overall_similarity >= 0.85:
                        break
            return found_accepted

        # Step 3A: METADATA-FIRST fast path (if TikTok/Douyin already named the song!)
        verified = False
        if song_hint is not None and not song_hint.hint_instrumental:
            meta_ident = SongIdentification(
                title=song_hint.search_title,
                artist=song_hint.search_artist,
                match_source="platform_metadata",
            )
            verified = _try_ident(meta_ident)

        # Step 3B: Free Shazam audio fingerprinting (with speed-up recovery & 429 circuit-breaker)
        shazam_deferred = False
        if not verified:
            if not allow_shazam:
                shazam_deferred = True
            else:
                try:
                    shazam_ident = shazam_runner(
                        audio_path,
                        duration_sec or 30.0,
                        vocal_segments=vocal_analysis.vad_segments if vocal_analysis else None,
                    )
                except ShazamRateLimitError:
                    shazam_deferred = True
                    shazam_ident = None
                if shazam_ident is not None:
                    verified = _try_ident(shazam_ident)
                    if not verified and best_ident is None:
                        best_ident = shazam_ident

        # Step 3C: Optional lyrics snippet search fallback (only when custom searcher is supplied)
        if not verified and vocal_segments and lyrics_search_fn is not None:
            for s_ident, s_cand in lyric_searcher(vocal_segments):
                if _try_ident(s_ident, preloaded=[s_cand]):
                    verified = True
                    break

        if verified and best_ident and best_candidate and best_alignment:
            if not dry_run:
                now = utc_now_iso()
                tr_dir = bundle_dir / "transcripts"
                tr_dir.mkdir(parents=True, exist_ok=True)
                lang_code = best_alignment.language or vocal_lang or "und"
                srt_text = segments_to_srt(best_alignment.segments)
                srt_path = tr_dir / f"lyrics_verified_{lang_code}.srt"
                srt_sha, srt_size = _write_text_atomic(srt_path, srt_text)
                srt_rel = relpath_posix(root, srt_path)

                # Clean up any stale lyrics_verified_*.srt with a different language suffix
                for old_file in tr_dir.glob("lyrics_verified_*.srt"):
                    if old_file != srt_path:
                        old_rel = relpath_posix(root, old_file)
                        old_file.unlink(missing_ok=True)
                        manifest["assets"] = [
                            a for a in manifest.get("assets", []) if a.get("relpath") != old_rel
                        ]
                        manifest["transcripts"] = [
                            t
                            for t in manifest.get("transcripts", [])
                            if t.get("relpath") != old_rel
                        ]

                _upsert_asset_entry(
                    manifest.setdefault("assets", []),
                    role="subtitle",
                    relpath=srt_rel,
                    sha256=srt_sha,
                    size_bytes=srt_size,
                    media_type="application/x-subrip",
                    verified_at=now,
                )

                clean_script = subtitle_to_script_text(srt_text)
                transcripts = [
                    t
                    for t in manifest.setdefault("transcripts", [])
                    if t.get("source") != "lyrics_verified" and t.get("relpath") != srt_rel
                ]
                transcripts.append(
                    {
                        "source": "lyrics_verified",
                        "language": lang_code,
                        "coverage": "full" if clean_script else "empty",
                        "relpath": srt_rel,
                        "script_relpath": None,
                        "char_count": len(clean_script),
                        "model_version": f"{best_ident.match_source}:{best_candidate.source}",
                        "created_at": now,
                    }
                )
                manifest["transcripts"] = transcripts
                _rebuild_script_file(root, bundle_dir, manifest, now)

            return _finalize_song_match(
                root=root,
                bundle_dir=bundle_dir,
                manifest=manifest,
                dry_run=dry_run,
                status="verified",
                has_vocals=True,
                vocal_analysis=vocal_analysis,
                song_hint=song_hint,
                ident=best_ident,
                candidate=best_candidate,
                alignment=best_alignment,
            )

        if shazam_deferred:
            return _finalize_song_match(
                root=root,
                bundle_dir=bundle_dir,
                manifest=manifest,
                dry_run=dry_run,
                status="pending_shazam",
                has_vocals=True,
                vocal_analysis=vocal_analysis,
                song_hint=song_hint,
                ident=best_ident,
                candidate=best_candidate,
                alignment=best_alignment,
                cached_vocal_segments=vocal_segments,
                cached_vocal_lang=vocal_lang,
            )

        fail_status = "rejected_mismatch" if best_alignment is not None else "unmatched"
        return _finalize_song_match(
            root=root,
            bundle_dir=bundle_dir,
            manifest=manifest,
            dry_run=dry_run,
            status=fail_status,
            has_vocals=True,
            vocal_analysis=vocal_analysis,
            song_hint=song_hint,
            ident=best_ident,
            candidate=best_candidate,
            alignment=best_alignment,
        )


def _finalize_song_match(
    *,
    root: Path,
    bundle_dir: Path,
    manifest: dict[str, Any],
    dry_run: bool,
    status: str,
    has_vocals: bool,
    vocal_analysis: VocalAnalysis | None,
    song_hint: SongHint | None,
    ident: SongIdentification | None,
    candidate: LyricsCandidate | None,
    alignment: AlignmentResult | None,
    cached_vocal_segments: list[dict[str, Any]] | None = None,
    cached_vocal_lang: str | None = None,
) -> dict[str, Any]:
    from feedcrawler.warehouse import (
        _upsert_asset_entry,
        _write_json_atomic,
        checksum,
        relpath_posix,
        utc_now_iso,
    )

    now = utc_now_iso()
    vk = str(manifest.get("video_key") or "")
    song_title = (
        (candidate.title if candidate and alignment and alignment.accepted else None)
        or (ident.title if ident else None)
        or (song_hint.raw_title if song_hint else None)
    )
    song_artist = (
        (
            candidate.artist
            if candidate and alignment and alignment.accepted and candidate.artist
            else None
        )
        or (ident.artist if ident else None)
        or (song_hint.raw_artist if song_hint else None)
    )

    record: dict[str, Any] = {
        "video_key": vk,
        "status": status,
        "has_vocals": has_vocals,
        "song_title": song_title,
        "song_artist": song_artist,
        "match_source": ident.match_source if ident else None,
        "lyrics_source": candidate.source if candidate else None,
        "shazam_key": ident.shazam_key if ident else None,
        "isrc": ident.isrc if ident else None,
        "metadata_hint": asdict(song_hint) if song_hint else None,
        "vocal_analysis": (
            {
                "duration_sec": vocal_analysis.duration_sec,
                "music_energy_ratio": vocal_analysis.music_energy_ratio,
                "vocal_rms_db": vocal_analysis.vocal_rms_db,
                "vad_active_sec": vocal_analysis.vad_active_sec,
                "vad_active_ratio": vocal_analysis.vad_active_ratio,
                "vocal_frame_ratio": vocal_analysis.vocal_frame_ratio,
                "has_music_backing": vocal_analysis.has_music_backing,
                "has_vocals": vocal_analysis.has_vocals,
                "method": vocal_analysis.method,
                **(
                    {"vad_segments": vocal_analysis.vad_segments[:32]}
                    if status == "pending_shazam" and vocal_analysis.vad_segments
                    else {}
                ),
            }
            if vocal_analysis
            else None
        ),
        **(
            {
                "cached_vocal_segments": cached_vocal_segments[:120],
                "cached_vocal_lang": cached_vocal_lang,
            }
            if status == "pending_shazam" and cached_vocal_segments
            else {}
        ),
        "alignment": (
            {
                "accepted": alignment.accepted,
                "reason": alignment.reason,
                "method": alignment.alignment_method,
                "overall_similarity": alignment.overall_similarity,
                "median_line_similarity": alignment.median_line_similarity,
                "line_match_ratio": alignment.line_match_ratio,
                "tempo_estimate": alignment.tempo_estimate,
                "offset_estimate": alignment.offset_estimate,
                "language": alignment.language,
                "cue_count": len(alignment.segments),
            }
            if alignment
            else None
        ),
        "updated_at": now,
    }

    if not dry_run:
        tr_dir = bundle_dir / "transcripts"
        tr_dir.mkdir(parents=True, exist_ok=True)
        # If a --force re-sync moves a previously verified video to non-verified,
        # remove stale lyrics_verified_*.srt and rebuild script.txt from original ASR.
        if status != "verified":
            removed_any = False
            for old_file in tr_dir.glob("lyrics_verified_*.srt"):
                old_rel = relpath_posix(root, old_file)
                old_file.unlink(missing_ok=True)
                manifest["assets"] = [
                    a for a in manifest.get("assets", []) if a.get("relpath") != old_rel
                ]
                manifest["transcripts"] = [
                    t
                    for t in manifest.get("transcripts", [])
                    if t.get("relpath") != old_rel and t.get("source") != "lyrics_verified"
                ]
                removed_any = True
            if removed_any:
                from feedcrawler.warehouse import _rebuild_script_file

                _rebuild_script_file(root, bundle_dir, manifest, now)

        match_path = tr_dir / "song_match.json"
        _write_json_atomic(match_path, record)
        match_rel = relpath_posix(root, match_path)
        _upsert_asset_entry(
            manifest.setdefault("assets", []),
            role="lyrics_meta",
            relpath=match_rel,
            sha256=checksum(match_path),
            size_bytes=match_path.stat().st_size,
            media_type="application/json",
            verified_at=now,
        )
        manifest["has_vocals"] = has_vocals
        manifest["lyrics_status"] = status
        manifest["song_title"] = song_title if status == "verified" else None
        manifest["song_artist"] = song_artist if status == "verified" else None
        manifest["updated_at"] = now

    return record


def sync_warehouse_lyrics(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    scope: str = "music",
    video_keys: list[str] | None = None,
    limit: int | None = None,
    force: bool = False,
    dry_run: bool = False,
    use_demucs: bool = True,
    use_vocal_asr: bool = True,
    allow_shazam: bool = True,
    whisper_model: str | None = None,
    delay_sec: float = 0.25,
    verbose: bool = False,
    vocal_analyzer_fn: Callable[..., VocalAnalysis] | None = None,
    vocal_transcribe_fn: Callable[[Path, str], dict[str, Any]] | None = None,
    shazam_fn: Callable[..., SongIdentification | None] | None = None,
    lyrics_fetcher_fn: Callable[..., list[LyricsCandidate]] | None = None,
    lyrics_search_fn: Callable[..., list[tuple[SongIdentification, LyricsCandidate]]] | None = None,
) -> dict[str, Any]:
    """Batch-sync vocal filtering and verified lyrics across selected warehouse videos."""
    from feedcrawler.warehouse import (
        _load_manifest,
        _sync_manifest_to_db,
        _write_json_atomic,
        connect_db,
        init_warehouse,
        resolve_relpath,
    )

    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    with connect_db(root) as conn:
        candidates = select_music_candidates(
            conn,
            root,
            scope=scope,
            video_keys=video_keys,
            force=force,
            limit=limit,
            allow_shazam=allow_shazam,
        )

    counts: dict[str, int] = {
        "verified": 0,
        "instrumental": 0,
        "pending_shazam": 0,
        "unmatched": 0,
        "rejected_mismatch": 0,
        "skipped_speech": 0,
        "skipped_no_audio": 0,
        "failed": 0,
    }
    items: list[dict[str, Any]] = []
    failed: list[dict[str, str]] = []

    for idx, row in enumerate(candidates):
        vk = str(row["video_key"])
        bundle_dir = resolve_relpath(root, row["bundle_relpath"])
        manifest = _load_manifest(bundle_dir)
        if not manifest:
            counts["failed"] += 1
            failed.append({"video_key": vk, "error": "missing_manifest"})
            continue

        try:
            rec = sync_video_lyrics(
                root,
                bundle_dir,
                manifest,
                dry_run=dry_run,
                use_demucs=use_demucs,
                use_vocal_asr=use_vocal_asr,
                allow_shazam=allow_shazam,
                whisper_model=whisper_model,
                vocal_analyzer_fn=vocal_analyzer_fn,
                vocal_transcribe_fn=vocal_transcribe_fn,
                shazam_fn=shazam_fn,
                lyrics_fetcher_fn=lyrics_fetcher_fn,
                lyrics_search_fn=lyrics_search_fn,
            )
            if not dry_run and rec.get("status") != "skipped_no_audio":
                with connect_db(root) as conn:
                    _sync_manifest_to_db(conn, root, manifest)
                    conn.commit()
                _write_json_atomic(bundle_dir / "manifest.json", manifest)

            st = str(rec.get("status") or "failed")
            counts[st] = counts.get(st, 0) + 1
            item_summary = {
                "video_key": vk,
                "status": st,
                "has_vocals": rec.get("has_vocals"),
                "song_title": rec.get("song_title"),
                "song_artist": rec.get("song_artist"),
                "match_source": rec.get("match_source"),
                "lyrics_source": rec.get("lyrics_source"),
                "similarity": (rec.get("alignment") or {}).get("overall_similarity"),
                "alignment_method": (rec.get("alignment") or {}).get("method"),
                "cue_count": (rec.get("alignment") or {}).get("cue_count"),
            }
            items.append(item_summary)
            if verbose:
                extra = ""
                if item_summary["song_title"]:
                    extra = f" | {item_summary['song_title']}"
                    if item_summary["song_artist"]:
                        extra += f" - {item_summary['song_artist']}"
                    if item_summary["similarity"] is not None:
                        extra += f" (sim={item_summary['similarity']:.2f})"
                print(
                    f"[{idx + 1}/{len(candidates)}] {vk} -> {st}{extra}",
                    file=sys.stderr,
                    flush=True,
                )
        except Exception as exc:
            counts["failed"] += 1
            failed.append({"video_key": vk, "error": str(exc)[:240]})
            if verbose:
                print(
                    f"[{idx + 1}/{len(candidates)}] {vk} -> FAILED: {str(exc)[:120]}",
                    file=sys.stderr,
                    flush=True,
                )

        if (idx + 1) % 25 == 0:
            gc.collect()
            try:
                import torch

                if torch.backends.mps.is_available():
                    torch.mps.empty_cache()
            except Exception:
                pass

        if delay_sec > 0 and idx + 1 < len(candidates):
            time.sleep(delay_sec)

    return {
        "scope": scope,
        "dry_run": dry_run,
        "selected": len(candidates),
        "counts": counts,
        "items": items,
        "failed": failed,
    }
