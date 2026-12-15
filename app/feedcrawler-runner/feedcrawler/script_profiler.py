"""Stage 7 offline linguistic profiler (`en` + `zh`) for Video Warehouse scripts.

Builds a standalone read-only SQLite sidecar (`DATA_DIR/warehouse/warehouse_linguistics.sqlite3`)
from clean Stage 6 `transcripts/sub_pack.json` packs without mutating `warehouse.sqlite3` or
per-bundle `manifest.json`. Uses incremental fingerprinting (`sub_pack_sha256`, `profiler_version`)
and optional read-only OnlyDict local dictionaries (`ECDICT` / `CC-CEDICT`) with deterministic
offline fallbacks.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sqlite3
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from feedcrawler.zh_simplified import to_simplified_chinese

PROFILER_VERSION = "linguistics.v1.1"
SUPPORTED_PROFILE_LANGS = ("en", "zh")
LINGUISTICS_DB_FILENAME = "warehouse_linguistics.sqlite3"

EN_BAND_CODES = ("A1", "A2", "B1", "B2", "C1", "C2")
ZH_BAND_CODES = ("HSK1", "HSK2", "HSK3", "HSK4", "HSK5", "HSK6")

_HAN_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
_HAN_RUN_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+")
_KANA_RE = re.compile(r"[\u3040-\u30ff\u31f0-\u31ff]")
_HANGUL_RE = re.compile(r"[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]")
_VI_DIACRITICS_RE = re.compile(
    r"[ăâđêôơưĂÂĐÊÔƠƯàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]"
)
_EN_WORD_RE = re.compile(r"[A-Za-z]+(?:'[A-Za-z]+)?")
_SFX_ONLY_RE = re.compile(r"^[\[\(（【].*[\]\)）】]$")

LINGUISTICS_SCHEMA_SQL = """
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS profiler_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS video_linguistics (
  video_key TEXT PRIMARY KEY,
  language TEXT NOT NULL,
  metadata_language TEXT,
  secondary_language TEXT,
  is_bilingual_mixed INTEGER NOT NULL DEFAULT 0,
  scale_id TEXT NOT NULL,
  band_code TEXT NOT NULL,
  band_index INTEGER NOT NULL,
  difficulty_0_1 REAL NOT NULL,
  active_speech_sec REAL NOT NULL,
  speech_rate_spm REAL NOT NULL,
  duration_sec REAL,
  duration_tier TEXT NOT NULL,
  cue_count INTEGER NOT NULL,
  clean_cue_count INTEGER NOT NULL,
  token_count INTEGER NOT NULL,
  unique_vocab_count INTEGER NOT NULL,
  known_dict_ratio REAL NOT NULL,
  band_histogram_json TEXT NOT NULL,
  top_vocab_json TEXT NOT NULL,
  patterns_json TEXT NOT NULL,
  best_windows_json TEXT NOT NULL,
  audio_type TEXT,
  cloze_eligible INTEGER NOT NULL DEFAULT 0,
  cloze_candidate_count INTEGER NOT NULL DEFAULT 0,
  profiler_confidence REAL NOT NULL,
  profiler_version TEXT NOT NULL,
  sub_pack_sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS video_vocab_index (
  language TEXT NOT NULL,
  normalized_term TEXT NOT NULL,
  video_key TEXT NOT NULL REFERENCES video_linguistics(video_key) ON DELETE CASCADE,
  occurrence_count INTEGER NOT NULL,
  term_band TEXT NOT NULL,
  term_band_index INTEGER NOT NULL,
  cue_indices_json TEXT NOT NULL,
  PRIMARY KEY (language, normalized_term, video_key)
);

CREATE TABLE IF NOT EXISTS video_pattern_index (
  language TEXT NOT NULL,
  pattern_id TEXT NOT NULL,
  video_key TEXT NOT NULL REFERENCES video_linguistics(video_key) ON DELETE CASCADE,
  occurrence_count INTEGER NOT NULL,
  cue_indices_json TEXT NOT NULL,
  PRIMARY KEY (language, pattern_id, video_key)
);

CREATE INDEX IF NOT EXISTS idx_vl_lang_band ON video_linguistics(language, band_index);
CREATE INDEX IF NOT EXISTS idx_vl_lang_duration ON video_linguistics(language, duration_tier);
CREATE INDEX IF NOT EXISTS idx_vocab_lang_term ON video_vocab_index(language, normalized_term);
CREATE INDEX IF NOT EXISTS idx_vocab_video ON video_vocab_index(video_key);
CREATE INDEX IF NOT EXISTS idx_pattern_lang_id ON video_pattern_index(language, pattern_id);
CREATE INDEX IF NOT EXISTS idx_pattern_video ON video_pattern_index(video_key);
"""

# Function words excluded from vocabulary indexing (still counted for speech rate & language ID).
_EN_STOPWORDS = frozenset(
    {
        "a",
        "an",
        "the",
        "and",
        "or",
        "but",
        "if",
        "so",
        "of",
        "to",
        "in",
        "on",
        "at",
        "by",
        "for",
        "with",
        "from",
        "as",
        "is",
        "am",
        "are",
        "was",
        "were",
        "be",
        "been",
        "being",
        "do",
        "does",
        "did",
        "have",
        "has",
        "had",
        "i",
        "you",
        "he",
        "she",
        "it",
        "we",
        "they",
        "me",
        "him",
        "her",
        "us",
        "them",
        "my",
        "your",
        "his",
        "its",
        "our",
        "their",
        "this",
        "that",
        "these",
        "those",
        "there",
        "here",
        "what",
        "which",
        "who",
        "whom",
        "when",
        "where",
        "why",
        "how",
        "all",
        "some",
        "any",
        "no",
        "not",
        "yes",
        "up",
        "out",
        "into",
        "over",
        "then",
        "than",
        "too",
        "very",
        "just",
        "now",
        "well",
        "oh",
        "uh",
        "um",
        "yeah",
        "ok",
        "okay",
        "like",
        "can",
        "will",
        "would",
        "could",
        "should",
        "may",
        "might",
        "must",
        "don't",
        "doesn't",
        "didn't",
        "won't",
        "can't",
        "i'm",
        "you're",
        "it's",
        "that's",
        "we're",
        "they're",
        "i've",
        "you've",
        "he's",
        "she's",
        "there's",
        "let's",
        "isn't",
        "aren't",
        "wasn't",
        "weren't",
        "gonna",
        "wanna",
        "gotta",
        "about",
        "more",
        "most",
        "one",
        "two",
        "get",
        "got",
        "go",
        "going",
        "went",
        "really",
        "right",
        "actually",
    }
)

_EN_LANG_INDICATORS = frozenset(
    {
        "the",
        "and",
        "that",
        "have",
        "for",
        "with",
        "this",
        "you",
        "are",
        "not",
        "from",
        "what",
        "they",
        "will",
        "would",
        "there",
        "their",
        "about",
        "because",
        "people",
        "think",
        "just",
        "like",
        "into",
    }
)

_ZH_STOPWORDS = frozenset(
    {
        "的",
        "了",
        "在",
        "是",
        "我",
        "有",
        "和",
        "就",
        "不",
        "人",
        "都",
        "一",
        "一个",
        "上",
        "也",
        "很",
        "到",
        "说",
        "要",
        "去",
        "你",
        "会",
        "着",
        "没有",
        "看",
        "好",
        "自己",
        "这",
        "那",
        "这个",
        "那个",
        "我们",
        "你们",
        "他们",
        "她们",
        "它",
        "啊",
        "呢",
        "吧",
        "吗",
        "嘛",
        "哦",
        "嗯",
        "呀",
        "啦",
        "哈",
        "哈哈",
        "哈哈哈",
        "就是",
        "然后",
        "什么",
        "怎么",
        "这样",
        "那样",
        "其实",
        "但是",
        "因为",
        "所以",
        "如果",
        "可以",
        "一下",
        "一点",
        "这里",
        "那里",
        "这么",
        "那么",
        "还是",
        "或者",
        "而且",
        "不是",
        "可能",
        "已经",
        "现在",
        "时候",
        "东西",
        "大家",
        "今天",
        "非常",
        "真的",
        "觉得",
        "知道",
    }
)

_CORE_LEXICON_PATH = Path(__file__).resolve().parent / "lexicons" / "script_lexicon_core.json"


def _load_core_lexicons() -> tuple[dict[str, int], dict[str, int], dict[str, int]]:
    payload = json.loads(_CORE_LEXICON_PATH.read_text(encoding="utf-8"))
    en_bands: dict[str, int] = {}
    for lvl_str, words in (payload.get("en_bands") or {}).items():
        lvl = int(lvl_str)
        for w in words:
            en_bands[str(w)] = lvl
    zh_hsk: dict[str, int] = {}
    for lvl_str, words in (payload.get("zh_hsk") or {}).items():
        lvl = int(lvl_str)
        for w in words:
            zh_hsk[str(w)] = lvl
    zh_char_hsk: dict[str, int] = {}
    for word, band in zh_hsk.items():
        for ch in word:
            if _HAN_RE.match(ch):
                prev = zh_char_hsk.get(ch)
                if prev is None or band < prev:
                    zh_char_hsk[ch] = band
    return en_bands, zh_hsk, zh_char_hsk


_BUILTIN_EN_BANDS, _BUILTIN_ZH_HSK, _BUILTIN_ZH_CHAR_HSK = _load_core_lexicons()


# Grammar / sentence pattern detectors (`en` and `zh`).
_EN_PATTERNS: tuple[tuple[str, str, re.Pattern[str]], ...] = (
    (
        "en:connector_contrast",
        "Contrast connectors (however/although/despite/whereas)",
        re.compile(
            r"\b(?:however|nevertheless|nonetheless|although|even though|"
            r"whereas|despite|in spite of|on the other hand)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "en:connector_cause_effect",
        "Cause & effect connectors (therefore/consequently/due to/as a result)",
        re.compile(
            r"\b(?:therefore|consequently|as a result|due to|leads to|results in|hence|thus)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "en:conditional_hypothetical",
        "Conditionals (if...would/unless/provided that/as long as)",
        re.compile(
            r"\b(?:unless|provided that|as long as|even if)\b|"
            r"\bif\b[^.!?]{2,60}\b(?:would|could|might)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "en:present_perfect",
        "Present perfect (have/has + past participle)",
        re.compile(
            r"\b(?:have|has|'ve)\s+(?:already\s+|never\s+|ever\s+|just\s+)?"
            r"(?:been|seen|done|made|taken|given|found|known|become|shown|"
            r"built|written|learned|changed|created|worked|used|tried)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "en:passive_voice",
        "Passive voice (be + past participle)",
        re.compile(
            r"\b(?:is|are|was|were|been|being)\s+"
            r"(?:often\s+|usually\s+|widely\s+|already\s+)?"
            r"(?:made|built|created|used|designed|known|called|considered|"
            r"found|given|taken|shown|written|caused|driven|affected|"
            r"required|expected)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "en:modal_past",
        "Past modals (should/could/might/must have)",
        re.compile(
            r"\b(?:should|could|might|must|would)\s+(?:not\s+)?have\b",
            re.IGNORECASE,
        ),
    ),
    (
        "en:phrasal_verb_core",
        "High-frequency phrasal verbs (figure out/come up with/end up/turn out...)",
        re.compile(
            r"\b(?:figure out|come up with|end up|carry out|turn out|"
            r"break down|give up|take over|look forward to|put off|"
            r"run out of|get rid of|point out|deal with|set up|"
            r"keep up with|work out|find out|bring up|pick up)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "en:academic_hedging",
        "Academic & IELTS writing hedging (tend to/arguably/significantly/suggests that)",
        re.compile(
            r"\b(?:tend to|tends to|appear to|appears to|suggests that|"
            r"arguably|to some extent|significantly|predominantly|"
            r"in particular|for instance|in contrast|moreover|furthermore)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "en:used_to_habit",
        "Past/adapted habits (used to / get used to)",
        re.compile(
            r"\b(?:used to|get used to|getting used to|am used to|is used to|are used to)\b",
            re.IGNORECASE,
        ),
    ),
)

_ZH_PATTERNS: tuple[tuple[str, str, re.Pattern[str]], ...] = (
    (
        "zh:suiran_danshi",
        "虽然…但是/可是/却 (Mặc dù… nhưng)",
        re.compile(r"虽然.{1,28}?(?:但是|可是|却|不过)"),
    ),
    (
        "zh:yinwei_suoyi",
        "因为…所以 (Bởi vì… cho nên)",
        re.compile(r"因为.{1,28}?所以"),
    ),
    (
        "zh:budan_erqie",
        "不但/不仅…而且/还 (Không những… mà còn)",
        re.compile(r"(?:不但|不仅|不只).{1,24}?(?:而且|还|也|并且)"),
    ),
    (
        "zh:ruguo_jiu",
        "如果/要是…就/的话 (Nếu… thì)",
        re.compile(r"(?:如果|要是|假如).{1,24}?(?:就|的话|那)"),
    ),
    (
        "zh:zhiyao_jiu",
        "只要…就 (Chỉ cần… là)",
        re.compile(r"只要.{1,24}?就"),
    ),
    (
        "zh:zhiyou_cai",
        "只有…才 (Chỉ có… mới)",
        re.compile(r"只有.{1,24}?才"),
    ),
    (
        "zh:yue_yue",
        "越…越… (Càng… càng…)",
        re.compile(r"越.{1,22}?越"),
    ),
    (
        "zh:yibian_yibian",
        "一边…一边… (Vừa… vừa…)",
        re.compile(r"一边.{1,14}?一边"),
    ),
    (
        "zh:ba_construction",
        "Câu chữ 把 (把 + tân ngữ + động từ)",
        re.compile(r"把[\u4e00-\u9fff]{1,10}[给到成完好掉走放拿看说做写]"),
    ),
    (
        "zh:bei_passive",
        "Câu bị động 被",
        re.compile(r"被[\u4e00-\u9fff]{1,10}"),
    ),
    (
        "zh:lian_dou",
        "连…都/也 (Ngay cả… cũng)",
        re.compile(r"连.{1,14}?(?:都|也)"),
    ),
    (
        "zh:wulun_dou",
        "无论/不管…都/也 (Bất kể… đều)",
        re.compile(r"(?:无论|不管).{1,20}?(?:都|也)"),
    ),
    (
        "zh:jishi_ye",
        "即使/哪怕…也 (Cho dù… cũng)",
        re.compile(r"(?:即使|哪怕|就算).{1,20}?(?:也|还|都)"),
    ),
    (
        "zh:chufei_cai",
        "除非…才/否则 (Trừ khi… mới)",
        re.compile(r"除非.{1,20}?(?:才|否则|不然)"),
    ),
)


@dataclass
class LexicalDictionaries:
    en_bands: dict[str, int]
    en_lemmas: dict[str, str]
    zh_words: set[str]
    zh_chengyu: set[str]
    zh_hsk: dict[str, int]
    zh_char_hsk: dict[str, int]
    loaded_external_dict: bool = False


def default_local_dictionary_path() -> Path | None:
    """Locate sibling OnlyDict read-only `dictionary.sqlite` if available locally."""
    env_dir = (
        os.environ.get("ONLYDICT_LOCAL_DICTIONARY_DIR")
        or os.environ.get("RUB_LOCAL_DICTIONARY_DIR")
        or ""
    ).strip()
    repo_root = Path(__file__).resolve().parents[3]
    candidates: list[Path] = []
    if env_dir:
        p = Path(env_dir).expanduser()
        candidates.append(p if p.suffix == ".sqlite" else p / "dictionary.sqlite")
    candidates.append(
        repo_root.parent.parent
        / "learning"
        / "language-extension"
        / ".tmp"
        / "local-dictionary"
        / "dictionary.sqlite"
    )
    for cand in candidates:
        try:
            if cand.is_file():
                return cand
        except OSError:
            continue
    return None


def _ecdict_row_to_band(
    freq_score: float | None,
    freq_json_raw: str | None,
    raw_entry_raw: str | None,
) -> tuple[int, str | None]:
    """Map ECDICT metadata to a native CEFR band index (1=A1..6=C2) + optional lemma."""
    bnc = 0
    frq = int(freq_score) if freq_score and freq_score > 0 else 0
    collins = 0
    oxford = 0
    tags: set[str] = set()
    lemma: str | None = None

    if freq_json_raw:
        try:
            fj = json.loads(freq_json_raw)
            if isinstance(fj, dict):
                bnc = int(fj.get("bncRank") or 0)
                frq = int(fj.get("ecdictFrequency") or frq or 0)
                collins = int(fj.get("collins") or 0)
                oxford = int(fj.get("oxford") or 0)
        except Exception:
            pass

    if raw_entry_raw:
        try:
            rj = json.loads(raw_entry_raw)
            if isinstance(rj, dict):
                tag_str = str(rj.get("tag") or "").strip().lower()
                if tag_str:
                    tags = set(tag_str.split())
                exch = str(rj.get("exchange") or "")
                for part in exch.split("/"):
                    if part.startswith("0:"):
                        cand = part[2:].strip().lower()
                        if cand and cand.isalpha():
                            lemma = cand
                        break
        except Exception:
            pass

    ranks = [r for r in (bnc, frq) if r > 0]
    best_rank = min(ranks) if ranks else 0

    if tags:
        if "zk" in tags:
            if best_rank > 0 and best_rank <= 550 and "ielts" not in tags and "toefl" not in tags:
                band = 1
            elif best_rank > 0 and best_rank <= 3200:
                band = 2
            else:
                band = 3
        elif "gk" in tags:
            if best_rank > 0 and best_rank <= 900 and "cet6" not in tags and "ielts" not in tags:
                band = 2
            elif bool(tags & {"ielts", "toefl", "gre"}) and (best_rank == 0 or best_rank >= 2500):
                band = 4
            else:
                band = 3
        elif "cet4" in tags:
            if (
                bool(tags & {"cet6", "ielts", "toefl", "gre"})
                or best_rank == 0
                or best_rank >= 1800
            ):
                band = 4
            else:
                band = 3
        elif bool(tags & {"cet6", "ielts", "toefl", "ky"}):
            band = 4 if (best_rank > 0 and best_rank <= 3000) else 5
        elif "gre" in tags:
            band = 5 if (best_rank > 0 and best_rank <= 9000) else 6
        else:
            band = 4
    elif best_rank > 0:
        if best_rank <= 450:
            band = 1
        elif best_rank <= 1400:
            band = 2
        elif best_rank <= 3200:
            band = 3
        elif best_rank <= 7500:
            band = 4
        elif best_rank <= 15000:
            band = 5
        else:
            band = 6
    else:
        if oxford == 1 or collins >= 4:
            band = 2
        elif collins == 3:
            band = 3
        elif collins == 2:
            band = 4
        elif collins == 1:
            band = 5
        else:
            band = 6

    return band, lemma


def load_lexical_dictionaries(
    dictionary_db_path: str | Path | None = None,
    *,
    allow_external: bool = True,
) -> LexicalDictionaries:
    """Load offline + optional read-only OnlyDict ECDICT/CC-CEDICT lexical tables."""
    en_bands = dict(_BUILTIN_EN_BANDS)
    en_lemmas: dict[str, str] = {}
    zh_hsk = dict(_BUILTIN_ZH_HSK)
    zh_char_hsk = dict(_BUILTIN_ZH_CHAR_HSK)
    zh_words = set(_BUILTIN_ZH_HSK.keys())
    zh_chengyu: set[str] = set()
    loaded_external = False

    db_path: Path | None = None
    if dictionary_db_path is not None:
        p = Path(dictionary_db_path)
        if p.is_file():
            db_path = p
    elif allow_external:
        db_path = default_local_dictionary_path()

    if db_path is not None:
        try:
            conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
            try:
                cur = conn.execute(
                    """
                    SELECT normalized_term, frequency_score, frequency_json, raw_entry_json
                    FROM dictionary_entries
                    WHERE source_id = 'ecdict'
                      AND language = 'en'
                      AND (
                        (frequency_score IS NOT NULL AND frequency_score > 0)
                        OR frequency_json != '{}'
                      )
                    """
                )
                for term_raw, freq_score, freq_json, raw_entry in cur:
                    term = str(term_raw or "").strip().lower()
                    if not term or " " in term or "-" in term or len(term) < 2:
                        continue
                    band, lemma = _ecdict_row_to_band(freq_score, freq_json, raw_entry)
                    if term not in _BUILTIN_EN_BANDS:
                        en_bands[term] = band
                    if lemma and lemma != term:
                        en_lemmas[term] = lemma

                cur_zh = conn.execute(
                    """
                    SELECT normalized_term
                    FROM dictionary_entries
                    WHERE source_id = 'cc_cedict'
                      AND language = 'zh'
                    """
                )
                for (term_raw,) in cur_zh:
                    simp = to_simplified_chinese(str(term_raw or "").strip())
                    if not simp or not _HAN_RUN_RE.fullmatch(simp):
                        continue
                    n = len(simp)
                    if 2 <= n <= 4:
                        zh_words.add(simp)
                        if n == 4:
                            zh_chengyu.add(simp)
                loaded_external = True
            finally:
                conn.close()
        except Exception:
            loaded_external = False

    return LexicalDictionaries(
        en_bands=en_bands,
        en_lemmas=en_lemmas,
        zh_words=zh_words,
        zh_chengyu=zh_chengyu,
        zh_hsk=zh_hsk,
        zh_char_hsk=zh_char_hsk,
        loaded_external_dict=loaded_external,
    )


def _en_lemmatize(word: str, dicts: LexicalDictionaries) -> str:
    w = word.lower().strip("'")
    if not w:
        return ""
    if w in dicts.en_lemmas:
        return dicts.en_lemmas[w]
    if w in dicts.en_bands:
        return w
    if w.endswith("'s") and len(w) > 3:
        base = w[:-2]
        if base in dicts.en_bands:
            return base
    candidates: list[str] = []
    if w.endswith("ies") and len(w) > 4:
        candidates.append(w[:-3] + "y")
    if w.endswith("ves") and len(w) > 4:
        candidates.extend([w[:-3] + "f", w[:-3] + "fe"])
    if w.endswith("es") and len(w) > 3:
        candidates.append(w[:-2])
    if w.endswith("s") and not w.endswith("ss") and len(w) > 3:
        candidates.append(w[:-1])
    if w.endswith("ing") and len(w) > 5:
        stem = w[:-3]
        candidates.extend([stem, stem + "e"])
        if len(stem) >= 3 and stem[-1] == stem[-2]:
            candidates.append(stem[:-1])
    if w.endswith("ied") and len(w) > 4:
        candidates.append(w[:-3] + "y")
    if w.endswith("ed") and len(w) > 4:
        stem = w[:-2]
        candidates.extend([stem, stem + "e"])
        if len(stem) >= 3 and stem[-1] == stem[-2]:
            candidates.append(stem[:-1])
    if w.endswith("er") and len(w) > 4:
        candidates.extend([w[:-2], w[:-2] + "e"])
    if w.endswith("est") and len(w) > 5:
        candidates.extend([w[:-3], w[:-3] + "e"])
    if w.endswith("ly") and len(w) > 4:
        stem = w[:-2]
        candidates.append(stem)
        if stem.endswith("i"):
            candidates.append(stem[:-1] + "y")
    for cand in candidates:
        if cand in dicts.en_lemmas:
            return dicts.en_lemmas[cand]
        if cand in dicts.en_bands:
            return cand
    return w


def _estimate_en_band(lemma: str, dicts: LexicalDictionaries) -> tuple[int, bool]:
    if lemma in dicts.en_bands:
        return dicts.en_bands[lemma], True
    # Conservative morphological fallback for unknown English words
    n = len(lemma)
    if n <= 4:
        return 2, False
    if n <= 6:
        return 3, False
    if n <= 9:
        return 4, False
    if n <= 12:
        return 5, False
    return 6, False


def _segment_zh_run(run: str, dicts: LexicalDictionaries) -> list[str]:
    """Forward Maximum Matching (max length 4) over CC-CEDICT + HSK lexicon."""
    tokens: list[str] = []
    n = len(run)
    i = 0
    words = dicts.zh_words
    while i < n:
        matched: str | None = None
        max_l = min(4, n - i)
        for length in range(max_l, 1, -1):
            sub = run[i : i + length]
            if sub in words:
                matched = sub
                break
        if matched is not None:
            tokens.append(matched)
            i += len(matched)
        else:
            tokens.append(run[i])
            i += 1
    return tokens


def _estimate_zh_band(term: str, dicts: LexicalDictionaries) -> tuple[int, bool]:
    if term in dicts.zh_hsk:
        return dicts.zh_hsk[term], True
    if len(term) == 4 and term in dicts.zh_chengyu:
        return 6, True
    char_levels = [dicts.zh_char_hsk[ch] for ch in term if ch in dicts.zh_char_hsk]
    in_dict = term in dicts.zh_words
    if len(term) == 1:
        if char_levels:
            return char_levels[0], True
        return 5, False
    if char_levels:
        avg_c = sum(char_levels) / len(char_levels)
        max_c = max(char_levels)
        missing_chars = len(term) - len(char_levels)
        if missing_chars > 0:
            est = min(6, max(4, int(round(max_c + 1))))
        else:
            len_bump = 0.6 if len(term) >= 3 else 0.2
            est = min(6, max(2, int(round(0.55 * max_c + 0.45 * avg_c + len_bump))))
        return est, in_dict
    return (5 if in_dict else 6), in_dict


def _clean_cue_text(raw: str) -> str:
    txt = str(raw or "").replace("\u200b", "").replace("\ufeff", "").strip()
    txt = re.sub(r"\s+", " ", txt)
    return txt


def _is_clean_speech_cue(text: str) -> bool:
    if not text or len(text) < 2:
        return False
    if _SFX_ONLY_RE.match(text):
        return False
    # Reject pure punctuation/digits
    if not (_HAN_RE.search(text) or re.search(r"[A-Za-z]", text)):
        return False
    return True


def detect_script_languages(
    cues: list[dict[str, Any]],
    *,
    metadata_language: str | None = None,
    pack_language: str | None = None,
) -> tuple[str | None, str | None, bool]:
    """Detect true script language ('en' | 'zh' | None), secondary language, and bilingual flag."""
    sample = " ".join(_clean_cue_text(str(c.get("text") or "")) for c in cues[:80])
    if not sample.strip():
        return None, None, False
    if _KANA_RE.search(sample) or _HANGUL_RE.search(sample):
        return None, None, False

    han_count = len(_HAN_RE.findall(sample))
    vi_diac_count = len(_VI_DIACRITICS_RE.findall(sample))
    latin_words = _EN_WORD_RE.findall(sample)
    latin_char_count = sum(len(w) for w in latin_words)
    en_word_hits = sum(1 for w in latin_words if w.lower() in _EN_LANG_INDICATORS)

    # Weight each Han character roughly equal to ~2.8 Latin letters for language share.
    han_weight = han_count * 2.8
    total_weight = han_weight + latin_char_count
    if total_weight <= 0:
        return None, None, False

    han_share = han_weight / total_weight
    latin_share = latin_char_count / total_weight
    vi_ratio = vi_diac_count / max(1, latin_char_count)

    meta_base = (metadata_language or "").strip().lower().split("-")[0]
    pack_base = (pack_language or "").strip().lower().split("-")[0]

    if han_count >= 12 and len(latin_words) >= 8 and han_share >= 0.2 and latin_share >= 0.2:
        if vi_ratio < 0.04:
            if han_share >= latin_share:
                return "zh", "en", True
            return "en", "zh", True

    if han_count >= 6 and han_share >= 0.45:
        return "zh", None, False

    if latin_share >= 0.6 and vi_ratio < 0.03:
        if meta_base == "en" or pack_base == "en":
            return "en", None, False
        if len(latin_words) >= 8 and (en_word_hits / len(latin_words)) >= 0.08:
            return "en", None, False

    return None, None, False


def _compute_active_speech_sec(
    cues: list[dict[str, Any]],
    duration_sec: float | None,
) -> float:
    intervals: list[tuple[float, float]] = []
    for cue in cues:
        try:
            start = max(0.0, float(cue.get("start") or 0.0))
            end = float(cue.get("end") or 0.0)
        except (TypeError, ValueError):
            continue
        if end <= start:
            continue
        # Cap individual cue length at 15s to ignore broken trailing timestamps.
        clamped_end = min(end, start + 15.0)
        if duration_sec and duration_sec > 0:
            if start >= duration_sec:
                continue
            clamped_end = min(clamped_end, duration_sec)
        if clamped_end > start:
            intervals.append((start, clamped_end))
    if not intervals:
        return max(1.0, float(duration_sec or 0.0))
    intervals.sort()
    merged_total = 0.0
    cur_s, cur_e = intervals[0]
    for s, e in intervals[1:]:
        if s <= cur_e + 0.35:
            cur_e = max(cur_e, e)
        else:
            merged_total += cur_e - cur_s
            cur_s, cur_e = s, e
    merged_total += cur_e - cur_s
    return round(max(1.0, merged_total), 2)


def _resolve_duration_tier(duration_sec: float | None, active_speech_sec: float) -> str:
    ref = float(duration_sec) if duration_sec and duration_sec > 0 else active_speech_sec
    if ref < 30:
        return "micro"
    if ref < 90:
        return "short"
    if ref < 180:
        return "medium"
    return "long"


def _percentile(sorted_vals: list[float], p: float) -> float:
    if not sorted_vals:
        return 3.0
    idx = max(0.0, min(len(sorted_vals) - 1, p * (len(sorted_vals) - 1)))
    lo = int(math.floor(idx))
    hi = int(math.ceil(idx))
    if lo == hi:
        return float(sorted_vals[lo])
    frac = idx - lo
    return float(sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac)


def _select_best_learning_windows(
    cues: list[dict[str, Any]],
    cue_scores: list[float],
    duration_sec: float | None,
) -> list[dict[str, Any]]:
    """Select up to 3 non-overlapping 45-60s clean learning windows for longer videos."""
    if len(cues) < 10:
        return []
    total_dur = float(duration_sec or 0.0)
    if total_dur < 90.0:
        try:
            total_dur = max(float(c.get("end") or 0.0) for c in cues)
        except ValueError:
            total_dur = 0.0
    if total_dur < 90.0:
        return []

    window_sec = 50.0
    step_sec = 25.0
    candidates: list[dict[str, Any]] = []
    win_start = 0.0
    while win_start + 25.0 <= total_dur:
        win_end = min(total_dur, win_start + window_sec)
        indices = [
            idx
            for idx, c in enumerate(cues)
            if float(c.get("end") or 0.0) > win_start and float(c.get("start") or 0.0) < win_end
        ]
        if len(indices) >= 4:
            score = sum(cue_scores[i] for i in indices) / max(1.0, (win_end - win_start) / 10.0)
            candidates.append(
                {
                    "startSec": round(win_start, 1),
                    "endSec": round(win_end, 1),
                    "cueStartIdx": indices[0],
                    "cueEndIdx": indices[-1],
                    "cueCount": len(indices),
                    "score": round(score, 3),
                }
            )
        win_start += step_sec

    candidates.sort(key=lambda item: item["score"], reverse=True)
    picked: list[dict[str, Any]] = []
    for cand in candidates:
        if any(
            not (cand["endSec"] <= ex["startSec"] or cand["startSec"] >= ex["endSec"])
            for ex in picked
        ):
            continue
        picked.append(cand)
        if len(picked) >= 3:
            break
    picked.sort(key=lambda item: item["startSec"])
    return picked


def profile_cues(
    *,
    video_key: str,
    cues: list[dict[str, Any]],
    dicts: LexicalDictionaries,
    metadata_language: str | None = None,
    pack_language: str | None = None,
    duration_sec: float | None = None,
    audio_type: str | None = None,
    sub_pack_sha256: str = "",
) -> dict[str, Any] | None:
    """Compute a complete native-scale linguistic profile for a video's cues (`en` or `zh`)."""
    lang, secondary_lang, is_bilingual = detect_script_languages(
        cues,
        metadata_language=metadata_language,
        pack_language=pack_language,
    )
    if lang not in SUPPORTED_PROFILE_LANGS:
        return None

    scale_id = "en_cefr" if lang == "en" else "zh_hsk"
    band_codes = EN_BAND_CODES if lang == "en" else ZH_BAND_CODES
    clean_cues: list[tuple[int, dict[str, Any], str]] = []
    for idx, cue in enumerate(cues):
        raw_text = _clean_cue_text(str(cue.get("text") or ""))
        if lang == "zh":
            raw_text = to_simplified_chinese(raw_text)
        if _is_clean_speech_cue(raw_text):
            clean_cues.append((idx, cue, raw_text))

    if not clean_cues:
        return None

    active_speech_sec = _compute_active_speech_sec([c for _, c, _ in clean_cues], duration_sec)
    duration_tier = _resolve_duration_tier(duration_sec, active_speech_sec)

    vocab_counts: Counter[str] = Counter()
    vocab_cues: dict[str, list[int]] = defaultdict(list)
    vocab_bands: dict[str, int] = {}
    band_token_counts: Counter[int] = Counter()
    pattern_cues: dict[str, list[int]] = defaultdict(list)
    pattern_labels: dict[str, str] = {}

    total_speech_units = 0
    total_content_tokens = 0
    known_dict_tokens = 0
    content_band_samples: list[float] = []
    cue_scores: list[float] = [0.0] * len(cues)
    cloze_candidate_count = 0

    for cue_idx, _cue, text in clean_cues:
        cue_content_hits = 0
        if lang == "en":
            raw_words = _EN_WORD_RE.findall(text)
            total_speech_units += len(raw_words)
            if 4 <= len(raw_words) <= 16:
                word_seen_in_cue: Counter[str] = Counter()
                for rw in raw_words:
                    low = rw.lower()
                    if low in _EN_STOPWORDS or len(low) < 3:
                        continue
                    lem = _en_lemmatize(low, dicts)
                    if lem and lem not in _EN_STOPWORDS and len(lem) >= 3:
                        word_seen_in_cue[lem] += 1
                if any(cnt == 1 for cnt in word_seen_in_cue.values()):
                    cloze_candidate_count += 1

            for rw in raw_words:
                low = rw.lower()
                if low in _EN_STOPWORDS or len(low) < 2:
                    continue
                lemma = _en_lemmatize(low, dicts)
                if not lemma or lemma in _EN_STOPWORDS or len(lemma) < 2:
                    continue
                band_i, known = _estimate_en_band(lemma, dicts)
                total_content_tokens += 1
                cue_content_hits += 1
                if known:
                    known_dict_tokens += 1
                vocab_counts[lemma] += 1
                vocab_bands[lemma] = band_i
                band_token_counts[band_i] += 1
                content_band_samples.append(float(band_i))
                if len(vocab_cues[lemma]) < 24 and (
                    not vocab_cues[lemma] or vocab_cues[lemma][-1] != cue_idx
                ):
                    vocab_cues[lemma].append(cue_idx)

            for pid, plabel, pat in _EN_PATTERNS:
                if pat.search(text):
                    pattern_labels[pid] = plabel
                    if len(pattern_cues[pid]) < 24 and (
                        not pattern_cues[pid] or pattern_cues[pid][-1] != cue_idx
                    ):
                        pattern_cues[pid].append(cue_idx)
        else:
            han_runs = _HAN_RUN_RE.findall(text)
            han_len = sum(len(r) for r in han_runs)
            total_speech_units += han_len
            cue_terms: list[str] = []
            for run in han_runs:
                cue_terms.extend(_segment_zh_run(run, dicts))

            if 6 <= han_len <= 28:
                seen_zh: Counter[str] = Counter(
                    t for t in cue_terms if t not in _ZH_STOPWORDS and len(t) >= 2
                )
                if any(cnt == 1 for cnt in seen_zh.values()):
                    cloze_candidate_count += 1

            for term in cue_terms:
                if term in _ZH_STOPWORDS:
                    continue
                if len(term) == 1 and term not in dicts.zh_hsk:
                    continue
                band_i, known = _estimate_zh_band(term, dicts)
                total_content_tokens += 1
                cue_content_hits += 1
                if known:
                    known_dict_tokens += 1
                vocab_counts[term] += 1
                vocab_bands[term] = band_i
                band_token_counts[band_i] += 1
                content_band_samples.append(float(band_i))
                if len(vocab_cues[term]) < 24 and (
                    not vocab_cues[term] or vocab_cues[term][-1] != cue_idx
                ):
                    vocab_cues[term].append(cue_idx)
                if len(term) == 4 and term in dicts.zh_chengyu:
                    pid = "zh:chengyu_4char"
                    pattern_labels[pid] = "Thành ngữ 4 chữ (成语)"
                    if len(pattern_cues[pid]) < 24 and (
                        not pattern_cues[pid] or pattern_cues[pid][-1] != cue_idx
                    ):
                        pattern_cues[pid].append(cue_idx)

            for pid, plabel, pat in _ZH_PATTERNS:
                if pat.search(text):
                    pattern_labels[pid] = plabel
                    if len(pattern_cues[pid]) < 24 and (
                        not pattern_cues[pid] or pattern_cues[pid][-1] != cue_idx
                    ):
                        pattern_cues[pid].append(cue_idx)

        cue_scores[cue_idx] = min(5.0, cue_content_hits / 2.5)

    if total_content_tokens == 0:
        return None

    speech_rate_spm = round(total_speech_units / max(active_speech_sec / 60.0, 0.05), 1)
    known_dict_ratio = round(known_dict_tokens / max(1, total_content_tokens), 3)

    content_band_samples.sort()
    if lang == "en":
        # Spoken English follows a steep Zipf curve (~50% everyday tokens even in native podcasts);
        # anchor lexical CEFR difficulty on upper-tail token & unique-lemma bands.
        unique_bands = sorted(float(b) for b in vocab_bands.values())
        p85_tok = _percentile(content_band_samples, 0.85)
        p75_uniq = _percentile(unique_bands, 0.75)
        lexical_raw = 0.50 * p85_tok + 0.50 * p75_uniq  # 1.0 .. 6.0
        rate_score = 1.0 + 5.0 * max(0.0, min(1.0, (speech_rate_spm - 80.0) / 140.0))
    else:
        p75_band = _percentile(content_band_samples, 0.75)
        p50_band = _percentile(content_band_samples, 0.50)
        lexical_raw = 0.68 * p75_band + 0.32 * p50_band  # 1.0 .. 6.0
        rate_score = 1.0 + 5.0 * max(0.0, min(1.0, (speech_rate_spm - 110.0) / 210.0))

    avg_units_per_cue = total_speech_units / max(1, len(clean_cues))
    if lang == "en":
        clause_score = 1.0 + 5.0 * max(0.0, min(1.0, (avg_units_per_cue - 4.0) / 14.0))
    else:
        clause_score = 1.0 + 5.0 * max(0.0, min(1.0, (avg_units_per_cue - 6.0) / 22.0))

    combined_band = 0.68 * lexical_raw + 0.20 * rate_score + 0.12 * clause_score
    combined_band = max(1.0, min(6.0, combined_band))
    difficulty_0_1 = round((combined_band - 1.0) / 5.0, 4)
    band_index = max(1, min(6, int(round(combined_band))))
    band_code = band_codes[band_index - 1]

    # Honest profiler_confidence (0.0..1.0)
    length_factor = min(1.0, total_content_tokens / 35.0)
    speech_factor = min(1.0, active_speech_sec / 18.0)
    dict_factor = 0.45 + 0.55 * known_dict_ratio
    meta_base = (metadata_language or "").strip().lower().split("-")[0]
    meta_factor = 1.0 if (not meta_base or meta_base == lang) else 0.84
    bilingual_factor = 0.82 if is_bilingual else 1.0
    audio_norm = (audio_type or "").strip().lower()
    audio_factor = 0.35 if audio_norm in {"music_only", "music", "ambient", "no_audio"} else 1.0
    confidence = round(
        max(
            0.1,
            min(
                0.98,
                (0.45 * length_factor + 0.25 * speech_factor + 0.30 * dict_factor)
                * meta_factor
                * bilingual_factor
                * audio_factor,
            ),
        ),
        3,
    )

    cloze_eligible = int(
        audio_norm not in {"music_only", "music", "ambient", "no_audio"}
        and confidence >= 0.7
        and cloze_candidate_count >= 1
    )

    histogram = {
        band_codes[b - 1]: round(band_token_counts.get(b, 0) / total_content_tokens, 4)
        for b in range(1, 7)
    }

    # Rank informative vocab terms (prefer higher-band & repeated content words).
    ranked_vocab = sorted(
        vocab_counts.items(),
        key=lambda kv: (vocab_bands[kv[0]] * (1.0 + 0.4 * math.log1p(kv[1])), kv[1], kv[0]),
        reverse=True,
    )
    top_vocab = [
        {
            "term": term,
            "count": count,
            "band": band_codes[vocab_bands[term] - 1],
            "bandIndex": vocab_bands[term],
            "cues": vocab_cues[term][:8],
        }
        for term, count in ranked_vocab[:25]
    ]

    patterns = [
        {
            "id": pid,
            "label": pattern_labels.get(pid, pid),
            "count": len(cidx),
            "cues": cidx[:12],
        }
        for pid, cidx in sorted(pattern_cues.items(), key=lambda kv: (-len(kv[1]), kv[0]))
    ]

    best_windows = _select_best_learning_windows(cues, cue_scores, duration_sec)

    vocab_rows = [
        (
            lang,
            term,
            video_key,
            int(count),
            band_codes[vocab_bands[term] - 1],
            int(vocab_bands[term]),
            json.dumps(vocab_cues[term][:16], separators=(",", ":")),
        )
        for term, count in vocab_counts.items()
    ]
    pattern_rows = [
        (
            lang,
            pid,
            video_key,
            len(cidx),
            json.dumps(cidx[:16], separators=(",", ":")),
        )
        for pid, cidx in pattern_cues.items()
    ]

    return {
        "row": {
            "video_key": video_key,
            "language": lang,
            "metadata_language": metadata_language,
            "secondary_language": secondary_lang,
            "is_bilingual_mixed": int(is_bilingual),
            "scale_id": scale_id,
            "band_code": band_code,
            "band_index": band_index,
            "difficulty_0_1": difficulty_0_1,
            "active_speech_sec": active_speech_sec,
            "speech_rate_spm": speech_rate_spm,
            "duration_sec": float(duration_sec) if duration_sec is not None else None,
            "duration_tier": duration_tier,
            "cue_count": len(cues),
            "clean_cue_count": len(clean_cues),
            "token_count": total_content_tokens,
            "unique_vocab_count": len(vocab_counts),
            "known_dict_ratio": known_dict_ratio,
            "band_histogram_json": json.dumps(histogram, ensure_ascii=False, separators=(",", ":")),
            "top_vocab_json": json.dumps(top_vocab, ensure_ascii=False, separators=(",", ":")),
            "patterns_json": json.dumps(patterns, ensure_ascii=False, separators=(",", ":")),
            "best_windows_json": json.dumps(
                best_windows, ensure_ascii=False, separators=(",", ":")
            ),
            "audio_type": audio_type,
            "cloze_eligible": cloze_eligible,
            "cloze_candidate_count": cloze_candidate_count,
            "profiler_confidence": confidence,
            "profiler_version": PROFILER_VERSION,
            "sub_pack_sha256": sub_pack_sha256,
            "updated_at": (
                datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")
            ),
        },
        "vocab_rows": vocab_rows,
        "pattern_rows": pattern_rows,
    }


def _file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def init_linguistics_db(linguistics_db_path: Path) -> sqlite3.Connection:
    linguistics_db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(linguistics_db_path), timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 30000;")
    conn.executescript(LINGUISTICS_SCHEMA_SQL)
    conn.execute(
        """
        INSERT INTO profiler_meta(key, value) VALUES('profiler_version', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        """,
        (PROFILER_VERSION,),
    )
    conn.commit()
    return conn


def profile_warehouse_scripts(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    languages: list[str] | tuple[str, ...] | None = None,
    video_keys: list[str] | None = None,
    limit: int | None = None,
    force: bool = False,
    dictionary_db_path: str | Path | None = None,
    allow_external_dict: bool = True,
) -> dict[str, Any]:
    """Run Stage 7 offline script profiling into `warehouse_linguistics.sqlite3`.

    Incremental by `(sub_pack_sha256, profiler_version)`: already-profiled unchanged bundles are
    skipped immediately. Never mutates `warehouse.sqlite3` or per-bundle `manifest.json`.
    """
    from feedcrawler.warehouse import init_warehouse, resolve_relpath

    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=data_dir)
    warehouse_db = root / "warehouse.sqlite3"
    linguistics_db = root / LINGUISTICS_DB_FILENAME
    target_langs = {
        str(lang).strip().lower()
        for lang in (languages or SUPPORTED_PROFILE_LANGS)
        if str(lang).strip().lower() in SUPPORTED_PROFILE_LANGS
    } or set(SUPPORTED_PROFILE_LANGS)

    wconn = sqlite3.connect(f"file:{warehouse_db}?mode=ro", uri=True, timeout=30.0)
    wconn.row_factory = sqlite3.Row
    try:
        query = """
            SELECT
              v.video_key,
              v.video_language,
              v.duration_sec,
              v.audio_type,
              v.has_transcript,
              a.relpath AS sub_pack_relpath,
              a.sha256 AS sub_pack_sha256
            FROM videos v
            JOIN assets a
              ON a.video_key = v.video_key
             AND a.role = 'subtitle_pack'
            WHERE v.source_status = 'complete'
        """
        params: list[Any] = []
        if video_keys:
            placeholders = ",".join("?" for _ in video_keys)
            query += f" AND v.video_key IN ({placeholders})"
            params.extend(video_keys)
        query += " ORDER BY v.video_key ASC"
        candidates = [dict(r) for r in wconn.execute(query, tuple(params)).fetchall()]
    finally:
        wconn.close()

    if limit is not None and limit >= 0:
        candidates = candidates[:limit]

    lconn = init_linguistics_db(linguistics_db)
    existing_fingerprints: dict[str, tuple[str, str]] = {}
    try:
        for row in lconn.execute(
            "SELECT video_key, sub_pack_sha256, profiler_version FROM video_linguistics"
        ).fetchall():
            existing_fingerprints[str(row["video_key"])] = (
                str(row["sub_pack_sha256"]),
                str(row["profiler_version"]),
            )

        dicts: LexicalDictionaries | None = None
        scanned = 0
        profiled = 0
        skipped_unchanged = 0
        skipped_unsupported_lang = 0
        skipped_missing_or_empty = 0
        failed: list[dict[str, str]] = []
        by_lang_band: Counter[str] = Counter()

        for cand in candidates:
            scanned += 1
            vk = str(cand["video_key"])
            relpath = str(cand["sub_pack_relpath"] or "")
            if not relpath:
                skipped_missing_or_empty += 1
                continue
            pack_path = resolve_relpath(root, relpath)
            if not pack_path.is_file():
                skipped_missing_or_empty += 1
                continue
            pack_sha = str(cand.get("sub_pack_sha256") or "") or _file_sha256(pack_path)

            if not force:
                prev = existing_fingerprints.get(vk)
                if prev == (pack_sha, PROFILER_VERSION):
                    skipped_unchanged += 1
                    continue

            try:
                pack_data = json.loads(pack_path.read_text(encoding="utf-8"))
            except Exception as exc:
                failed.append({"video_key": vk, "error": f"invalid_sub_pack: {exc}"})
                continue

            cues = pack_data.get("cues") if isinstance(pack_data, dict) else None
            if not isinstance(cues, list) or not cues:
                skipped_missing_or_empty += 1
                continue

            if dicts is None:
                dicts = load_lexical_dictionaries(
                    dictionary_db_path=dictionary_db_path,
                    allow_external=allow_external_dict,
                )

            result = profile_cues(
                video_key=vk,
                cues=cues,
                dicts=dicts,
                metadata_language=cand.get("video_language"),
                pack_language=pack_data.get("source_language")
                if isinstance(pack_data, dict)
                else None,
                duration_sec=cand.get("duration_sec"),
                audio_type=cand.get("audio_type"),
                sub_pack_sha256=pack_sha,
            )
            if result is None or result["row"]["language"] not in target_langs:
                skipped_unsupported_lang += 1
                continue

            row_data = result["row"]
            with lconn:
                lconn.execute(
                    """
                    INSERT INTO video_linguistics (
                      video_key, language, metadata_language, secondary_language,
                      is_bilingual_mixed, scale_id, band_code, band_index, difficulty_0_1,
                      active_speech_sec, speech_rate_spm, duration_sec, duration_tier,
                      cue_count, clean_cue_count, token_count, unique_vocab_count,
                      known_dict_ratio, band_histogram_json, top_vocab_json, patterns_json,
                      best_windows_json, audio_type, cloze_eligible, cloze_candidate_count,
                      profiler_confidence, profiler_version, sub_pack_sha256, updated_at
                    ) VALUES (
                      :video_key, :language, :metadata_language, :secondary_language,
                      :is_bilingual_mixed, :scale_id, :band_code, :band_index, :difficulty_0_1,
                      :active_speech_sec, :speech_rate_spm, :duration_sec, :duration_tier,
                      :cue_count, :clean_cue_count, :token_count, :unique_vocab_count,
                      :known_dict_ratio, :band_histogram_json, :top_vocab_json, :patterns_json,
                      :best_windows_json, :audio_type, :cloze_eligible, :cloze_candidate_count,
                      :profiler_confidence, :profiler_version, :sub_pack_sha256, :updated_at
                    )
                    ON CONFLICT(video_key) DO UPDATE SET
                      language = excluded.language,
                      metadata_language = excluded.metadata_language,
                      secondary_language = excluded.secondary_language,
                      is_bilingual_mixed = excluded.is_bilingual_mixed,
                      scale_id = excluded.scale_id,
                      band_code = excluded.band_code,
                      band_index = excluded.band_index,
                      difficulty_0_1 = excluded.difficulty_0_1,
                      active_speech_sec = excluded.active_speech_sec,
                      speech_rate_spm = excluded.speech_rate_spm,
                      duration_sec = excluded.duration_sec,
                      duration_tier = excluded.duration_tier,
                      cue_count = excluded.cue_count,
                      clean_cue_count = excluded.clean_cue_count,
                      token_count = excluded.token_count,
                      unique_vocab_count = excluded.unique_vocab_count,
                      known_dict_ratio = excluded.known_dict_ratio,
                      band_histogram_json = excluded.band_histogram_json,
                      top_vocab_json = excluded.top_vocab_json,
                      patterns_json = excluded.patterns_json,
                      best_windows_json = excluded.best_windows_json,
                      audio_type = excluded.audio_type,
                      cloze_eligible = excluded.cloze_eligible,
                      cloze_candidate_count = excluded.cloze_candidate_count,
                      profiler_confidence = excluded.profiler_confidence,
                      profiler_version = excluded.profiler_version,
                      sub_pack_sha256 = excluded.sub_pack_sha256,
                      updated_at = excluded.updated_at
                    """,
                    row_data,
                )
                lconn.execute("DELETE FROM video_vocab_index WHERE video_key = ?", (vk,))
                lconn.execute("DELETE FROM video_pattern_index WHERE video_key = ?", (vk,))
                if result["vocab_rows"]:
                    lconn.executemany(
                        """
                        INSERT INTO video_vocab_index (
                          language, normalized_term, video_key, occurrence_count,
                          term_band, term_band_index, cue_indices_json
                        ) VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        result["vocab_rows"],
                    )
                if result["pattern_rows"]:
                    lconn.executemany(
                        """
                        INSERT INTO video_pattern_index (
                          language, pattern_id, video_key, occurrence_count, cue_indices_json
                        ) VALUES (?, ?, ?, ?, ?)
                        """,
                        result["pattern_rows"],
                    )

            profiled += 1
            by_lang_band[f"{row_data['language']}:{row_data['band_code']}"] += 1

        now_iso = datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        lconn.execute(
            """
            INSERT INTO profiler_meta(key, value) VALUES('last_run_at', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (now_iso,),
        )
        total_indexed = int(lconn.execute("SELECT COUNT(*) FROM video_linguistics").fetchone()[0])
        lconn.commit()
    finally:
        lconn.close()

    return {
        "profiler_version": PROFILER_VERSION,
        "linguistics_db": str(linguistics_db),
        "external_dict_loaded": bool(dicts.loaded_external_dict) if dicts is not None else False,
        "scanned": scanned,
        "profiled": profiled,
        "skipped_unchanged": skipped_unchanged,
        "skipped_unsupported_lang": skipped_unsupported_lang,
        "skipped_missing_or_empty": skipped_missing_or_empty,
        "failed_count": len(failed),
        "failed": failed[:20],
        "total_indexed": total_indexed,
        "profiled_by_band": dict(sorted(by_lang_band.items())),
    }
