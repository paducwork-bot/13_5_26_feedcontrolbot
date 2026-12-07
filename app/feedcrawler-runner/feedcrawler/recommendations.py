"""Runner-side new-account recommendation pipeline (Method A: new external accounts only)."""

from __future__ import annotations

import json
import logging
import math
import os
import re
import shutil
import unicodedata
import uuid
from collections.abc import Callable
from typing import Any
from urllib.parse import quote

import httpx

from feedcrawler.account_sample_sender import send_account_sample_posts
from feedcrawler.taste_profile import extract_handle_key, normalize_account_url

LOGGER = logging.getLogger(__name__)

MAX_QUERIES_PER_PLATFORM = 4
MAX_SEARCH_RESULTS_PER_QUERY = 20
MAX_LLM_PRELIM_CANDIDATES = 30
MAX_DEEP_CANDIDATES = 6
MAX_FINAL_RECOMMENDATIONS = 5
DEFAULT_LEASE_SECONDS = 300
MAX_PRELIM_NEGATIVE_PENALTY = 0.6
MAX_SOFT_NEGATIVE_PENALTY = 1.2

HIGH_REACH_PATTERN = re.compile(
    r"\b("
    r"view|views|luot\s*xem|like|likes|tha\s*tim|luot\s*thich|deu\s*dan|on\s*dinh|tuong\s*tac|"
    r"follow|followers?|sub|subs|subscriber|subscribers|"
    r"dang\s*ky|kenh\s*lon|noi\s*tieng|chat\s*luong|uy\s*tin|viral|popular|"
    r"high\s*quality|high\s*view|established|big\s*channel"
    r")\b",
    re.IGNORECASE,
)

LANGUAGE_DISPLAY_NAMES = {
    "vi": ("Vietnamese", "tiếng Việt"),
    "en": ("English", "tiếng Anh"),
    "de": ("German", "Deutsch"),
    "zh": ("Chinese", "中文"),
    "ja": ("Japanese", "日本語"),
    "ko": ("Korean", "한국어"),
    "fr": ("French", "français"),
    "es": ("Spanish", "español"),
    "th": ("Thai", "ภาษาไทย"),
    "id": ("Indonesian", "Bahasa Indonesia"),
    "ru": ("Russian", "русский"),
    "it": ("Italian", "italiano"),
    "pt": ("Portuguese", "português"),
    "ar": ("Arabic", "العربية"),
}

TARGET_LANGUAGE_HINTS: dict[str, tuple[str, ...]] = {
    "en": (
        "english",
        "englisch",
        "tieng anh",
        "ielts",
        "toeic",
        "vokabeln",
        "grammar",
        "speaking",
        "英语",
        "英文",
    ),
    "de": ("german", "deutsch", "tieng duc", "goethe", "testdaf", "德语", "德文"),
    "zh": (
        "chinese",
        "mandarin",
        "putonghua",
        "hsk",
        "tieng trung",
        "tieng hoa",
        "中文",
        "汉语",
        "普通话",
    ),
    "ja": ("japanese", "nihongo", "jlpt", "tieng nhat", "日本語", "日语"),
    "ko": ("korean", "topik", "hangul", "tieng han", "한국어", "韩语"),
    "fr": ("french", "francais", "delf", "tieng phap", "法语"),
    "es": ("spanish", "espanol", "dele", "tieng tay ban nha", "西班牙语"),
    "vi": ("vietnamese", "tieng viet", "越南语"),
}

TARGET_LANGUAGE_TOPICS: dict[str, set[str]] = {
    "en": {"education-english-learning"},
    "zh": {"education-chinese-learning"},
}

LOCATION_GROUPS: dict[str, tuple[str, ...]] = {
    "de": (
        "de",
        "duc",
        "germany",
        "deutschland",
        "berlin",
        "munich",
        "munchen",
        "hamburg",
        "frankfurt",
        "cologne",
        "koln",
        "bayern",
        "stuttgart",
        "德国",
    ),
    "us": (
        "us",
        "usa",
        "my",
        "hoa ky",
        "united states",
        "america",
        "new york",
        "california",
        "los angeles",
        "texas",
        "chicago",
        "美国",
    ),
    "gb": (
        "gb",
        "uk",
        "anh",
        "vuong quoc anh",
        "united kingdom",
        "britain",
        "england",
        "london",
        "英国",
    ),
    "vn": (
        "vn",
        "viet nam",
        "vietnam",
        "ha noi",
        "hanoi",
        "sai gon",
        "saigon",
        "ho chi minh",
        "tp hcm",
        "da nang",
        "越南",
    ),
    "jp": ("jp", "nhat ban", "nhat", "japan", "tokyo", "osaka", "kyoto", "日本"),
    "cn": (
        "cn",
        "trung quoc",
        "china",
        "beijing",
        "shanghai",
        "guangzhou",
        "shenzhen",
        "中国",
        "北京",
        "上海",
        "广东",
        "浙江",
        "四川",
        "江苏",
        "福建",
        "湖南",
        "山东",
        "河南",
        "湖北",
    ),
    "kr": ("kr", "han quoc", "han", "korea", "south korea", "seoul", "busan", "한국", "韩国"),
    "fr": ("fr", "phap", "france", "paris", "lyon", "法国"),
    "au": ("au", "uc", "australia", "sydney", "melbourne", "澳大利亚", "澳洲"),
    "ca": ("ca", "canada", "toronto", "vancouver", "加拿大"),
    "sg": ("sg", "singapore", "新加坡"),
    "th": ("th", "thai lan", "thailand", "bangkok", "泰国"),
    "tw": ("tw", "dai loan", "taiwan", "taipei", "台灣", "台湾"),
}

LATIN_STOPWORDS: dict[str, set[str]] = {
    "de": {
        "der",
        "die",
        "das",
        "und",
        "ich",
        "nicht",
        "mit",
        "fur",
        "auf",
        "eine",
        "einen",
        "einer",
        "heute",
        "lernen",
        "deutsch",
        "wie",
        "ist",
        "wir",
        "sie",
        "aber",
        "auch",
        "zum",
        "zur",
        "hier",
        "sehr",
        "kann",
        "wird",
        "sagt",
        "man",
        "englisch",
        "oder",
        "wenn",
        "jetzt",
        "immer",
        "schon",
        "noch",
        "euch",
        "mein",
        "dein",
        "haben",
    },
    "en": {
        "the",
        "and",
        "you",
        "this",
        "that",
        "with",
        "from",
        "your",
        "how",
        "what",
        "learn",
        "today",
        "about",
        "here",
        "have",
        "are",
        "for",
        "not",
        "will",
        "can",
        "english",
        "speak",
        "words",
        "lesson",
        "because",
        "would",
        "could",
        "should",
        "they",
    },
    "fr": {
        "les",
        "des",
        "une",
        "dans",
        "pour",
        "avec",
        "nous",
        "vous",
        "est",
        "pas",
        "mais",
        "cette",
        "bonjour",
        "apprendre",
        "tres",
        "comme",
        "tout",
        "sont",
        "etre",
        "avoir",
    },
    "es": {
        "los",
        "las",
        "una",
        "para",
        "con",
        "pero",
        "como",
        "hola",
        "aprender",
        "esto",
        "que",
        "muy",
        "porque",
        "tambien",
        "esta",
        "aqui",
        "todo",
        "cuando",
        "sobre",
    },
}

UNVERIFIED_FIELD_VI_LABELS = {
    "spoken_language": "ngôn ngữ nói",
    "instruction_language": "ngôn ngữ giảng dạy",
    "target_language": "ngôn ngữ mục tiêu",
    "location": "địa điểm/khu vực",
    "format": "định dạng bài đăng",
    "exclude_no_music_only": "lời nói trong video",
    "exclude_no_dubbing": "giọng thật / không lồng tiếng",
}


def fold_text(value: str | None) -> str:
    raw = str(value or "")
    decomposed = unicodedata.normalize("NFD", raw)
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    return stripped.replace("đ", "d").replace("Đ", "d").lower().strip()


def detect_text_language(text: str | None) -> str | None:
    """Detect language from spoken transcript/caption via script/stopword heuristics."""
    raw = str(text or "").strip()
    if len(raw) < 6:
        return None
    cleaned = re.sub(r"#[^\s]+|https?://\S+", " ", raw).strip()
    if len(cleaned) < 6:
        return None

    # Script checks first (reliable even on very short text).
    hiragana_katakana = len(re.findall(r"[\u3040-\u30ff]", cleaned))
    if hiragana_katakana >= 2:
        return "ja"
    hangul = len(re.findall(r"[\uac00-\ud7af]", cleaned))
    if hangul >= 2:
        return "ko"
    cjk = len(re.findall(r"[\u4e00-\u9fff]", cleaned))
    if cjk >= 3:
        return "zh"
    thai = len(re.findall(r"[\u0e00-\u0e7f]", cleaned))
    if thai >= 4:
        return "th"
    cyrillic = len(re.findall(r"[\u0400-\u04ff]", cleaned))
    if cyrillic >= 4:
        return "ru"
    viet_chars = len(
        re.findall(
            r"[ăâêôơưđĂÂÊÔƠƯĐàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]", cleaned
        )
    )
    if viet_chars >= 3:
        return "vi"

    # Distinctive Latin stopwords / umlauts for short transcripts.
    tokens = re.findall(r"[a-z]+", fold_text(cleaned))
    if len(tokens) >= 3:
        scores: dict[str, int] = {}
        for lang_code, stops in LATIN_STOPWORDS.items():
            scores[lang_code] = sum(1 for tok in tokens if tok in stops)
        if re.search(r"[äöüßÄÖÜ]", cleaned):
            scores["de"] = scores.get("de", 0) + 2
        best_lang, best_score = max(scores.items(), key=lambda kv: kv[1])
        second_score = sorted(scores.values(), reverse=True)[1]
        if best_score >= 2 and best_score >= second_score + 1:
            return best_lang

    # Fallback to langdetect when text is longer.
    if len(cleaned) >= 30:
        try:
            from langdetect import DetectorFactory, detect_langs

            DetectorFactory.seed = 0
            candidates = detect_langs(cleaned)
            if candidates and candidates[0].prob >= 0.85:
                code = candidates[0].lang.lower()
                if code in {"zh-cn", "zh-tw"}:
                    return "zh"
                if len(code) == 2:
                    return code
        except Exception:
            pass
    return None


def _location_group(value: str | None) -> str | None:
    folded = fold_text(value)
    raw = str(value or "").strip()
    if not folded:
        return None
    for group_code, aliases in LOCATION_GROUPS.items():
        for alias in aliases:
            folded_alias = fold_text(alias)
            if not folded_alias:
                continue
            if re.fullmatch(r"[a-z0-9 ]+", folded_alias):
                if re.search(rf"(?:^|[^a-z0-9]){re.escape(folded_alias)}(?:$|[^a-z0-9])", folded):
                    return group_code
            elif alias in raw:
                return group_code
    return None


class ExclusionFilter:
    """Method A strict exclusion filter removing any account already in Accounts or Links."""

    def __init__(self, exclusions: dict[str, Any] | None = None):
        ex = exclusions if isinstance(exclusions, dict) else {}
        self.profile_urls: set[str] = {
            norm
            for raw in (ex.get("profile_urls") or [])
            if (norm := normalize_account_url(str(raw)))
        }
        self.account_keys: set[str] = {
            str(k).strip().lower() for k in (ex.get("account_keys") or []) if str(k).strip()
        }
        self.handles: set[tuple[str, str]] = set()
        for item in ex.get("handles") or []:
            if isinstance(item, dict) and item.get("platform") and item.get("handle"):
                self.handles.add(
                    (
                        str(item["platform"]).strip().lower(),
                        str(item["handle"]).strip().lstrip("@").lower(),
                    )
                )
        for raw_url in ex.get("profile_urls") or []:
            hk = extract_handle_key(str(raw_url))
            if hk:
                self.handles.add(hk)

    def is_excluded(
        self,
        *,
        platform: str | None,
        profile_url: str | None,
        account_id: str | None = None,
        handle: str | None = None,
    ) -> bool:
        norm_url = normalize_account_url(profile_url)
        if norm_url and norm_url in self.profile_urls:
            return True
        plat = str(platform or "").strip().lower()
        aid = str(account_id or "").strip()
        if plat and aid and f"{plat}:{aid}".lower() in self.account_keys:
            return True
        hk = extract_handle_key(profile_url, plat or None, handle)
        if hk and hk in self.handles:
            return True
        return False


def _deterministic_queries_for_platform(
    platform: str,
    raw_query: str,
    constraints: dict[str, Any],
    mode: str,
    taste_profile: dict[str, Any],
) -> list[str]:
    queries: list[str] = []
    topic = str(constraints.get("topic") or "").strip()
    spoken = str(
        constraints.get("spoken_language") or constraints.get("instruction_language") or ""
    ).strip()
    target = str(constraints.get("target_language") or "").strip()
    location = str(constraints.get("location") or "").strip()
    style = str(constraints.get("style_notes") or "").strip()
    is_cn_platform = platform in {"douyin", "bilibili"}

    if mode == "similar_only":
        stats = taste_profile.get("deterministic_stats") or {}
        top_topics = list((stats.get("topics") or {}).keys())[:3]
        for tid in top_topics:
            human_topic = tid.replace("-", " ")
            queries.append(human_topic)
        if not queries:
            queries.append("educational creator" if not is_cn_platform else "知识 干货 分享")
        return list(dict.fromkeys(q.strip()[:120] for q in queries if q.strip()))[
            :MAX_QUERIES_PER_PLATFORM
        ]

    if target and spoken and target != spoken:
        target_name = LANGUAGE_DISPLAY_NAMES.get(target, (target, target))[0]
        spoken_native = LANGUAGE_DISPLAY_NAMES.get(spoken, (spoken, spoken))[1]
        if spoken == "de" and target == "en":
            queries.append("Englisch lernen auf Deutsch")
            queries.append("Englisch für Anfänger Deutsch")
        elif is_cn_platform or spoken == "zh":
            queries.append(f"{target_name} 教学 {spoken_native}")
            queries.append(f"学{target_name} {topic}".strip())
        else:
            queries.append(f"learn {target_name} {spoken_native}")
            queries.append(f"{target_name} lesson {spoken_native}")

    if topic:
        base = topic
        if location and fold_text(location) not in fold_text(base):
            base = f"{base} {location}"
        queries.append(base)
        if spoken and spoken in LANGUAGE_DISPLAY_NAMES:
            native = LANGUAGE_DISPLAY_NAMES[spoken][1]
            queries.append(f"{topic} {native}")
    elif raw_query:
        queries.append(raw_query[:100])

    if style and topic:
        queries.append(f"{topic} {style.split(',')[0].strip()}")

    if not queries:
        queries.append(raw_query[:100] or "creator")

    return list(dict.fromkeys(q.strip()[:120] for q in queries if q.strip()))[
        :MAX_QUERIES_PER_PLATFORM
    ]


def _llm_config() -> tuple[str, str, str] | None:
    base_url = os.environ.get("LLM_BASE_URL", "").strip().rstrip("/")
    api_key = os.environ.get("LLM_API_KEY", "").strip()
    model = (
        os.environ.get("LLM_ACCOUNT_MODEL", "").strip()
        or os.environ.get("LLM_VIDEO_MODEL", "").strip()
        or os.environ.get("LLM_MODEL", "").strip()
    )
    if not (base_url and api_key and model):
        return None
    return base_url, api_key, model


def _safe_nonneg_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and value >= 0:
        return int(value)
    if isinstance(value, str):
        cleaned = value.strip().replace(",", "")
        if cleaned.isdigit():
            return int(cleaned)
    return None


def _percentile(sorted_values: list[int], q: float) -> float:
    """Linearly interpolated percentile for a non-empty sorted list of ints."""
    if len(sorted_values) == 1:
        return float(sorted_values[0])
    pos = (len(sorted_values) - 1) * max(0.0, min(1.0, q))
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return float(sorted_values[lo])
    frac = pos - lo
    return sorted_values[lo] * (1.0 - frac) + sorted_values[hi] * frac


def _avg_post_views(snapshot: dict[str, Any]) -> int | None:
    views = [
        v
        for p in (snapshot.get("posts") or [])
        if isinstance(p, dict) and (v := _safe_nonneg_int(p.get("views"))) is not None and v > 0
    ]
    if not views:
        return None
    return int(round(sum(views) / len(views)))


def compute_channel_engagement_metrics(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Compute follower, median view/like, and consistency signals from a Level-2 snapshot."""
    posts = [p for p in (snapshot.get("posts") or []) if isinstance(p, dict)]
    views = sorted(
        v for p in posts if (v := _safe_nonneg_int(p.get("views"))) is not None and v > 0
    )
    likes = sorted(
        lv for p in posts if (lv := _safe_nonneg_int(p.get("likes"))) is not None and lv > 0
    )

    followers = _safe_nonneg_int(snapshot.get("followers"))
    total_likes = _safe_nonneg_int(snapshot.get("total_likes"))
    avg_views = int(round(sum(views) / len(views))) if views else None
    median_views = int(round(_percentile(views, 0.5))) if views else None
    p25_views = int(round(_percentile(views, 0.25))) if len(views) >= 3 else None
    median_likes = int(round(_percentile(likes, 0.5))) if likes else None
    p25_likes = int(round(_percentile(likes, 0.25))) if len(likes) >= 3 else None

    view_consistency = (
        round(min(1.0, p25_views / median_views), 3)
        if p25_views is not None and median_views and median_views > 0
        else None
    )
    like_consistency = (
        round(min(1.0, p25_likes / median_likes), 3)
        if p25_likes is not None and median_likes and median_likes > 0
        else None
    )
    view_spike_ratio = (
        round(avg_views / median_views, 2)
        if len(views) >= 3 and avg_views and median_views and median_views > 0
        else None
    )

    steady_views = bool(
        view_consistency is not None and view_consistency >= 0.45 and (median_views or 0) >= 2000
    )
    steady_likes = bool(
        like_consistency is not None and like_consistency >= 0.45 and (median_likes or 0) >= 100
    )

    return {
        "followers": followers,
        "total_likes": total_likes,
        "post_views_count": len(views),
        "post_likes_count": len(likes),
        "avg_post_views": avg_views,
        "median_post_views": median_views,
        "p25_post_views": p25_views,
        "median_post_likes": median_likes,
        "p25_post_likes": p25_likes,
        "view_consistency": view_consistency,
        "like_consistency": like_consistency,
        "view_spike_ratio": view_spike_ratio,
        "steady_views": steady_views,
        "steady_likes": steady_likes,
    }


def _format_compact_count(value: int | None) -> str | None:
    if value is None or value <= 0:
        return None
    if value >= 1_000_000:
        return f"{value / 1_000_000:.1f}M".replace(".0M", "M")
    if value >= 1_000:
        return f"{value / 1_000:.1f}K".replace(".0K", "K")
    return str(value)


def wants_high_reach(raw_query: str, constraints: dict[str, Any]) -> bool:
    blob = fold_text(
        f"{raw_query or ''} {constraints.get('topic') or ''} {constraints.get('style_notes') or ''}"
    )
    return bool(HIGH_REACH_PATTERN.search(blob))


def _compute_reach_bonus(
    followers: int | None,
    views: int | None,
    *,
    high_reach: bool,
    max_bonus: float,
    likes: int | None = None,
) -> float:
    """Log-scaled reach & engagement bonus favoring high-follower, high-view, high-like channels."""
    f_score = 0.0
    if followers is not None and followers >= 500:
        # 1K -> ~0.20, 10K -> ~0.48, 100K -> ~0.76, 1M -> ~1.04, 10M -> ~1.32
        f_score = max(0.0, (math.log10(followers) - 2.3) * 0.28)
    v_score = 0.0
    if views is not None and views >= 500:
        # 1K -> ~0.15, 10K -> ~0.37, 100K -> ~0.59, 1M -> ~0.81
        v_score = max(0.0, (math.log10(views) - 2.3) * 0.22)
    l_score = 0.0
    if likes is not None and likes >= 50:
        # 100 -> ~0.11, 1K -> ~0.29, 10K -> ~0.47, 100K -> ~0.65
        l_score = max(0.0, (math.log10(likes) - 1.4) * 0.18)
    ratio_bonus = 0.0
    if views is not None and likes is not None and views >= 500 and likes >= 20:
        like_rate = likes / views
        if like_rate >= 0.02:
            ratio_bonus = min(0.20, like_rate * 3.0)
    raw_bonus = f_score + v_score + l_score + ratio_bonus
    scale = 1.15 if high_reach else 0.90
    return round(min(max_bonus, raw_bonus * scale), 4)


def _compute_channel_quality_bonus(
    metrics: dict[str, Any],
    *,
    high_reach: bool,
) -> float:
    """Score follower scale plus steady median views and likes (penalizing 1-hit wonders)."""
    followers = metrics.get("followers")
    effective_views = metrics.get("median_post_views") or metrics.get("avg_post_views")
    effective_likes = metrics.get("median_post_likes")
    if effective_likes is None and metrics.get("total_likes") and (followers or 0) > 0:
        # Light fallback when per-post likes are unavailable on a platform.
        est_like_signal = int(metrics["total_likes"] / 40)
        if est_like_signal >= 50:
            effective_likes = est_like_signal

    base = _compute_reach_bonus(
        followers,
        effective_views,
        likes=effective_likes,
        high_reach=high_reach,
        max_bonus=3.6 if high_reach else 2.8,
    )

    steadiness = 0.0
    view_cons = metrics.get("view_consistency")
    med_views = metrics.get("median_post_views") or 0
    if view_cons is not None and med_views >= 2000:
        if view_cons >= 0.45:
            steadiness += 0.55
        elif view_cons >= 0.25:
            steadiness += 0.25

    like_cons = metrics.get("like_consistency")
    med_likes = metrics.get("median_post_likes") or 0
    if like_cons is not None and med_likes >= 100:
        if like_cons >= 0.45:
            steadiness += 0.45
        elif like_cons >= 0.25:
            steadiness += 0.20

    spike_ratio = metrics.get("view_spike_ratio")
    if spike_ratio is not None and spike_ratio >= 5.0 and med_views < 2000:
        # Classic one-hit wonder (one viral post masking low baseline views).
        steadiness -= 0.45

    max_total = 4.5 if high_reach else 3.8
    return round(max(-0.5, min(max_total, base + steadiness)), 4)


def _extract_json_obj(raw: str) -> dict[str, Any]:
    cleaned = raw.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.I)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start == -1 or end == -1 or end < start:
        raise ValueError("No JSON object in LLM response")
    parsed = json.loads(cleaned[start : end + 1])
    if not isinstance(parsed, dict):
        raise ValueError("Expected JSON object")
    return parsed


def expand_search_queries(
    *,
    raw_query: str,
    constraints: dict[str, Any],
    mode: str,
    selected_platforms: list[str],
    taste_profile: dict[str, Any],
    llm_post: Callable[..., Any] | None = None,
) -> dict[str, list[str]]:
    """Generate 2-4 native platform search queries per platform without altering constraints."""
    fallback = {
        plat: _deterministic_queries_for_platform(plat, raw_query, constraints, mode, taste_profile)
        for plat in selected_platforms
    }

    cfg = _llm_config()
    if not cfg or not selected_platforms:
        return fallback
    base_url, api_key, model = cfg

    system_prompt = (
        "You generate native social-media search keywords to discover NEW accounts matching a "
        "user's hard constraints and soft taste profile.\n"
        "Rules:\n"
        "1. NEVER relax, ignore, or contradict hard constraints (e.g., if spoken_language='de', "
        "generate queries that find German-speaking creators even if the taste profile is "
        "English).\n"
        "2. If the user asks for multiple topics (e.g. 'AI or philosophy, science'), generate "
        "separate focused native queries covering EACH distinct topic instead of mashing them "
        "into one long sentence.\n"
        "3. Use natural native-language keywords appropriate for each platform (Chinese for "
        "douyin/bilibili, target/spoken language for tiktok/youtube).\n"
        "4. Return valid JSON ONLY mapping each requested platform name to an array of 2-4 "
        "short search queries."
    )
    user_payload = json.dumps(
        {
            "mode": mode,
            "raw_query": raw_query,
            "hard_constraints": constraints,
            "selected_platforms": selected_platforms,
            "taste_profile_text": str(taste_profile.get("profile_text") or "")[:1200],
            "taste_topics": list(
                (taste_profile.get("deterministic_stats") or {}).get("topics", {}).keys()
            )[:6],
        },
        ensure_ascii=False,
    )
    post_fn = llm_post or httpx.post
    try:
        resp = post_fn(
            f"{base_url}/chat/completions",
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json={
                "model": model,
                "temperature": 0.2,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_payload},
                ],
            },
            timeout=45.0,
        )
        resp.raise_for_status()
        parsed = _extract_json_obj(resp.json()["choices"][0]["message"]["content"])
        result: dict[str, list[str]] = {}
        for plat in selected_platforms:
            raw_list = parsed.get(plat)
            cleaned_list = (
                list(
                    dict.fromkeys(
                        str(q).strip()[:120]
                        for q in raw_list
                        if isinstance(q, str) and str(q).strip()
                    )
                )[:MAX_QUERIES_PER_PLATFORM]
                if isinstance(raw_list, list)
                else []
            )
            result[plat] = cleaned_list or fallback[plat]
        return result
    except Exception as exc:
        LOGGER.warning("Recommendation query expansion LLM fallback (%s)", type(exc).__name__)
        return fallback


def score_preliminary_candidate(
    candidate: dict[str, Any],
    *,
    raw_query: str,
    constraints: dict[str, Any],
    taste_profile: dict[str, Any],
) -> float:
    """Cheap pre-filter score before spending Level 2 deep inspection budget (cap 6)."""
    score = 0.0
    text_blob = fold_text(
        " ".join(str(candidate.get(k) or "") for k in ("matched_caption", "display_name", "handle"))
    )
    matched_kind = str(candidate.get("matched_kind") or "unknown")
    fmt = str(constraints.get("format") or "any")
    excludes = set(constraints.get("exclude_traits") or [])

    if fmt == "video" and matched_kind == "video":
        score += 3.0
    elif fmt == "video" and matched_kind == "image_album":
        score -= 5.0
    elif fmt == "image_album" and matched_kind == "image_album":
        score += 4.0
    elif fmt == "image_album" and matched_kind == "video":
        score -= 4.0

    if "no_slideshow" in excludes and matched_kind == "image_album":
        score -= 6.0

    # Overlap with query tokens
    query_terms = [
        tok
        for tok in re.findall(
            r"[a-z0-9]{3,}", fold_text(f"{constraints.get('topic') or ''} {raw_query}")
        )
        if tok not in {"kenh", "video", "khong", "tieng", "bang", "chude", "ngon", "ngu"}
    ]
    if query_terms:
        hits = sum(1 for tok in set(query_terms) if tok in text_blob)
        score += min(4.0, hits * 0.8)

    # Target language clue in matched caption
    target_lang = constraints.get("target_language")
    if target_lang and target_lang in TARGET_LANGUAGE_HINTS:
        if any(hint in text_blob for hint in TARGET_LANGUAGE_HINTS[target_lang]):
            score += 2.5

    # Soft boost from taste profile topics (never overrides negative format/exclude penalties)
    stats = taste_profile.get("deterministic_stats") or {}
    pos_topics = stats.get("topics") or {}
    for tid in list(pos_topics.keys())[:5]:
        for word in tid.split("-"):
            if len(word) >= 4 and word in text_blob:
                score += 0.4
                break

    # Gentle soft nudge from dismissed candidates (capped lightly, never overrides explicit query)
    neg_signals = stats.get("negative_signals") or {}
    neg_topics = neg_signals.get("topics") or {}
    if neg_topics:
        explicit_query_blob = fold_text(
            f"{constraints.get('topic') or ''} {constraints.get('style_notes') or ''} {raw_query}"
        )
        prelim_penalty = 0.0
        for tid, nw in neg_topics.items():
            if float(pos_topics.get(tid, 0.0)) >= float(nw):
                continue
            words = [w for w in tid.split("-") if len(w) >= 4]
            if any(w in explicit_query_blob for w in words):
                continue
            if any(w in text_blob for w in words):
                prelim_penalty += 0.3
        score -= min(MAX_PRELIM_NEGATIVE_PENALTY, prelim_penalty)

    # Reach & quality bonus from search metadata (followers, views, likes) — always a strong signal.
    high_reach = wants_high_reach(raw_query, constraints)
    score += _compute_reach_bonus(
        _safe_nonneg_int(candidate.get("author_followers")),
        _safe_nonneg_int(candidate.get("matched_views")),
        likes=_safe_nonneg_int(candidate.get("matched_likes")),
        high_reach=high_reach,
        max_bonus=3.2 if high_reach else 2.2,
    )

    if candidate.get("matched_post_id"):
        score += 0.5
    return score


def rerank_preliminary_candidates_with_llm(
    candidates: list[dict[str, Any]],
    *,
    raw_query: str,
    constraints: dict[str, Any],
    mode: str,
    taste_profile: dict[str, Any],
    llm_post: Callable[..., Any] | None = None,
) -> dict[int, float]:
    """Batch-score up to 30 raw search candidates with 1 lightweight cross-lingual LLM call."""
    cfg = _llm_config()
    if not cfg or not candidates:
        return {}
    base_url, api_key, model = cfg
    high_reach = wants_high_reach(raw_query, constraints)

    compact_items = [
        {
            "idx": idx,
            "platform": c.get("platform"),
            "handle": str(c.get("handle") or "")[:60],
            "display_name": str(c.get("display_name") or "")[:80],
            "matched_kind": c.get("matched_kind") or "unknown",
            "matched_caption": str(c.get("matched_caption") or "")[:200],
            "matched_views": _safe_nonneg_int(c.get("matched_views")),
            "matched_likes": _safe_nonneg_int(c.get("matched_likes")),
            "author_followers": _safe_nonneg_int(c.get("author_followers")),
        }
        for idx, c in enumerate(candidates)
    ]

    system_prompt = (
        "You rerank raw social-media search candidates before deeper inspection.\n"
        "Score each candidate from 0 to 10 based on:\n"
        "1. Cross-lingual semantic fit to the user's request & hard_constraints (e.g. Vietnamese "
        "'triet hoc' matches German 'Philosophie', 'khoa hoc' matches 'Wissenschaft', 'AI' matches "
        "'KI').\n"
        "2. Respect hard_constraints strictly (language, format, exclusions).\n"
        "3. Always favor established high-quality channels with higher followers, views, and "
        "likes when metrics are available (even more strongly when prefer_high_reach is true).\n"
        "4. Use taste_profile_text only as a gentle secondary preference.\n"
        'Return valid JSON ONLY: {"rankings": [{"idx": 0, "score": 8.5}, ...]}.'
    )
    user_payload = json.dumps(
        {
            "mode": mode,
            "raw_query": raw_query[:600],
            "hard_constraints": constraints,
            "prefer_high_reach": high_reach,
            "taste_profile_text": str(taste_profile.get("profile_text") or "")[:800],
            "candidates": compact_items,
        },
        ensure_ascii=False,
    )
    post_fn = llm_post or httpx.post
    try:
        resp = post_fn(
            f"{base_url}/chat/completions",
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json={
                "model": model,
                "temperature": 0,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_payload},
                ],
            },
            timeout=45.0,
        )
        resp.raise_for_status()
        parsed = _extract_json_obj(resp.json()["choices"][0]["message"]["content"])
        raw_rankings = parsed.get("rankings")
        if not isinstance(raw_rankings, list):
            return {}
        scores: dict[int, float] = {}
        for row in raw_rankings:
            if not isinstance(row, dict):
                continue
            idx = row.get("idx")
            val = row.get("score")
            if (
                isinstance(idx, int)
                and 0 <= idx < len(candidates)
                and isinstance(val, (int, float))
                and not isinstance(val, bool)
            ):
                scores[idx] = round(max(0.0, min(10.0, float(val))), 3)
        return scores
    except Exception as exc:
        LOGGER.warning("Preliminary LLM rerank fallback (%s)", type(exc).__name__)
        return {}


def select_candidates_for_deep_eval(
    raw_candidates: list[dict[str, Any]],
    *,
    raw_query: str,
    constraints: dict[str, Any],
    taste_profile: dict[str, Any],
    limit: int = MAX_DEEP_CANDIDATES,
    mode: str = "query_with_taste",
    llm_post: Callable[..., Any] | None = None,
) -> list[dict[str, Any]]:
    """Select up to `limit` best candidates using deterministic + LLM batch rerank & diversity."""
    det_scored = [
        (
            score_preliminary_candidate(
                c,
                raw_query=raw_query,
                constraints=constraints,
                taste_profile=taste_profile,
            ),
            idx,
            c,
        )
        for idx, c in enumerate(raw_candidates)
    ]
    det_scored.sort(key=lambda item: (-item[0], item[1]))

    # Build a platform-balanced shortlist for 1 LLM batch call (scales when limit is large).
    shortlist_cap = max(MAX_LLM_PRELIM_CANDIDATES, limit + 10)
    shortlist_entries: list[tuple[float, int, dict[str, Any]]] = []
    seen_shortlist: set[str] = set()
    by_plat_det: dict[str, list[tuple[float, int, dict[str, Any]]]] = {}
    for entry in det_scored:
        by_plat_det.setdefault(str(entry[2].get("platform") or ""), []).append(entry)

    per_plat_quota = max(1, shortlist_cap // max(1, len(by_plat_det)))
    for plat_entries in by_plat_det.values():
        for entry in plat_entries[:per_plat_quota]:
            key = normalize_account_url(entry[2].get("profile_url"))
            if key not in seen_shortlist:
                seen_shortlist.add(key)
                shortlist_entries.append(entry)
    for entry in det_scored:
        if len(shortlist_entries) >= shortlist_cap:
            break
        key = normalize_account_url(entry[2].get("profile_url"))
        if key not in seen_shortlist:
            seen_shortlist.add(key)
            shortlist_entries.append(entry)
    shortlist_entries = shortlist_entries[:shortlist_cap]

    llm_scores = rerank_preliminary_candidates_with_llm(
        [entry[2] for entry in shortlist_entries],
        raw_query=raw_query,
        constraints=constraints,
        mode=mode,
        taste_profile=taste_profile,
        llm_post=llm_post,
    )

    scored = [
        (
            round(det_score + (llm_scores[short_idx] * 0.8 if short_idx in llm_scores else 0.0), 4),
            llm_scores.get(short_idx),
            orig_idx,
            cand,
        )
        for short_idx, (det_score, orig_idx, cand) in enumerate(shortlist_entries)
    ]
    scored.sort(key=lambda item: (-item[0], item[2]))

    # Preserve platform diversity by taking top-1 viable candidate per platform first, then fill.
    selected: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    by_platform: dict[str, list[tuple[float, float | None, int, dict[str, Any]]]] = {}
    for entry in scored:
        by_platform.setdefault(str(entry[3].get("platform") or ""), []).append(entry)

    for plat_items in by_platform.values():
        if len(selected) >= limit:
            break
        _, first_llm, _, first = plat_items[0]
        if first_llm is not None and first_llm < 3.0:
            continue
        key = normalize_account_url(first.get("profile_url"))
        if key not in seen_urls:
            seen_urls.add(key)
            selected.append(first)

    for _, _, _, cand in scored:
        if len(selected) >= limit:
            break
        key = normalize_account_url(cand.get("profile_url"))
        if key not in seen_urls:
            seen_urls.add(key)
            selected.append(cand)

    return selected[:limit]


def verify_candidate_constraints(
    constraints: dict[str, Any],
    snapshot: dict[str, Any],
    assessment: dict[str, Any],
) -> dict[str, Any]:
    """Verify hard constraints transparently using Level 2 evidence.

    Rules:
    - Direct contradiction with observed evidence -> passed=False (hard fail).
    - Missing evidence (e.g., empty region on YouTube/Bilibili, missing transcripts) ->
      NEVER marked verified; field added to unverified_fields and status='partial_unverified'.
    """
    posts = list(snapshot.get("posts") or [])
    fail_reasons: list[str] = []
    unverified_fields: list[str] = []
    verified_notes: list[str] = []

    spoken_transcripts = [
        str(p.get("transcript_excerpt") or "").strip()
        for p in posts
        if str(p.get("transcript_excerpt") or "").strip()
    ]
    detected_spoken_langs: list[str] = []
    for tr in spoken_transcripts:
        lang = detect_text_language(tr)
        if lang:
            detected_spoken_langs.append(lang)

    all_written_parts: list[str] = [
        str(snapshot.get("bio") or ""),
        str(snapshot.get("display_name") or ""),
        str(assessment.get("style_summary") or ""),
    ]
    for p in posts:
        if p.get("caption"):
            all_written_parts.append(str(p["caption"]))
        if p.get("ocr_excerpt"):
            all_written_parts.append(str(p["ocr_excerpt"]))
        if p.get("tags"):
            all_written_parts.append(" ".join(str(t) for t in p["tags"]))
    combined_text_raw = "\n".join(part for part in all_written_parts if part)
    combined_text_folded = fold_text(combined_text_raw)

    # 1. Spoken language & instruction language
    req_spoken = constraints.get("spoken_language")
    req_instr = constraints.get("instruction_language")
    if req_spoken:
        if detected_spoken_langs:
            if req_spoken in detected_spoken_langs:
                verified_notes.append(f"Ngôn ngữ nói khớp {req_spoken} (qua transcript/ASR)")
            else:
                fail_reasons.append(
                    f"spoken_language_mismatch:expected={req_spoken},observed={','.join(sorted(set(detected_spoken_langs)))}"
                )
        else:
            unverified_fields.append("spoken_language")

    if req_instr and req_instr != req_spoken:
        if detected_spoken_langs:
            if req_instr in detected_spoken_langs:
                verified_notes.append(f"Ngôn ngữ giảng khớp {req_instr}")
            else:
                fail_reasons.append(f"instruction_language_mismatch:expected={req_instr}")
        else:
            unverified_fields.append("instruction_language")

    # 2. Target language (language being taught)
    req_target = constraints.get("target_language")
    if req_target:
        topics = set(assessment.get("topics") or [])
        topic_match = bool(topics & TARGET_LANGUAGE_TOPICS.get(req_target, set()))
        hints = TARGET_LANGUAGE_HINTS.get(req_target, (req_target,))
        full_evidence_folded = fold_text(combined_text_raw + "\n" + "\n".join(spoken_transcripts))
        text_match = any(
            (
                fold_text(h) in full_evidence_folded
                if re.fullmatch(r"[a-z0-9 ]+", fold_text(h))
                else h in combined_text_raw
            )
            for h in hints
        )
        if topic_match or text_match:
            verified_notes.append(f"Ngôn ngữ dạy khớp {req_target}")
        elif len(posts) >= 3 and len(full_evidence_folded) >= 80:
            fail_reasons.append(f"target_language_mismatch:expected={req_target}")
        else:
            unverified_fields.append("target_language")

    # 3. Location + location_scope
    req_location = str(constraints.get("location") or "").strip()
    req_scope = constraints.get("location_scope")
    if req_location:
        req_group = _location_group(req_location)
        req_loc_folded = fold_text(req_location)
        observed_region = str(snapshot.get("region") or "").strip()
        observed_region_group = _location_group(observed_region)
        post_locations = [str(p.get("location") or "").strip() for p in posts if p.get("location")]
        creator_loc_blob = "\n".join(
            [observed_region, str(snapshot.get("bio") or ""), *post_locations]
        )
        creator_loc_folded = fold_text(creator_loc_blob)

        def _matches_loc(text_raw: str, text_folded: str, group_val: str | None) -> bool:
            if req_group and group_val == req_group:
                return True
            if req_group:
                for alias in LOCATION_GROUPS.get(req_group, ()):
                    fa = fold_text(alias)
                    if re.fullmatch(r"[a-z0-9 ]+", fa) and len(fa) >= 3:
                        if re.search(
                            rf"(?:^|[^a-z0-9]){re.escape(fa)}(?:$|[^a-z0-9])", text_folded
                        ):
                            return True
                    elif alias in text_raw:
                        return True
            return bool(
                req_loc_folded and len(req_loc_folded) >= 2 and req_loc_folded in text_folded
            )

        if req_scope == "creator_location":
            if _matches_loc(creator_loc_blob, creator_loc_folded, observed_region_group):
                verified_notes.append(f"Vị trí creator khớp {req_location}")
            elif (
                observed_region
                and req_group
                and observed_region_group
                and observed_region_group != req_group
            ):
                fail_reasons.append(
                    f"creator_location_mismatch:expected={req_group},observed={observed_region_group}"
                )
            else:
                # Missing region (common on YouTube/Bilibili) MUST be marked unverified.
                unverified_fields.append("location")
        else:
            # content_location or unspecified
            if _matches_loc(
                combined_text_raw, combined_text_folded, _location_group(combined_text_raw)
            ):
                verified_notes.append(f"Nội dung có đề cập {req_location}")
            else:
                unverified_fields.append("location")

    # 4. Format constraint
    req_format = str(constraints.get("format") or "any")
    known_kinds = [str(p.get("kind")) for p in posts if p.get("kind") in {"video", "image_album"}]
    if req_format == "video":
        if known_kinds:
            album_ratio = sum(1 for k in known_kinds if k == "image_album") / len(known_kinds)
            if album_ratio >= 0.8:
                fail_reasons.append("format_mismatch:mostly_image_album")
            else:
                verified_notes.append("Định dạng video phù hợp")
        else:
            unverified_fields.append("format")
    elif req_format == "image_album":
        if known_kinds:
            if not any(k == "image_album" for k in known_kinds):
                fail_reasons.append("format_mismatch:no_image_album")
            else:
                verified_notes.append("Có bài đăng dạng ảnh/slide")
        else:
            unverified_fields.append("format")

    # 5. Exclude traits
    excludes = list(constraints.get("exclude_traits") or [])
    for trait in excludes:
        if trait == "no_slideshow":
            if known_kinds:
                album_ratio = sum(1 for k in known_kinds if k == "image_album") / len(known_kinds)
                if album_ratio >= 0.5:
                    fail_reasons.append("excluded_slideshow")
                else:
                    verified_notes.append("Không phải kênh ảnh/slideshow")
        elif trait == "no_hard_sell":
            if assessment.get("commercial_intent") == "hard_sell":
                fail_reasons.append("excluded_hard_sell")
        elif trait == "no_reup":
            if assessment.get("creator_type") == "aggregator_or_faceless":
                fail_reasons.append("excluded_reup")
        elif trait == "no_music_only":
            depth = str(snapshot.get("evidence_depth") or "metadata_only")
            if spoken_transcripts:
                verified_notes.append("Có lời nói rõ ràng trong video")
            elif depth == "deep_video_sample":
                fail_reasons.append("excluded_music_only")
            else:
                unverified_fields.append("exclude_no_music_only")
        elif trait == "no_dubbing":
            if re.search(
                r"\b(ai\s*voice|text\s*to\s*speech|tts|long\s*tieng|giong\s*doc\s*ai|voiceover)\b",
                combined_text_folded,
            ):
                fail_reasons.append("excluded_dubbing")
            elif str(snapshot.get("evidence_depth") or "metadata_only") == "metadata_only":
                unverified_fields.append("exclude_no_dubbing")
        elif trait == "no_shorts":
            durations = [
                p.get("duration_ms")
                for p in posts
                if isinstance(p.get("duration_ms"), int) and p["duration_ms"] > 0
            ]
            if durations and all(d <= 65_000 for d in durations):
                fail_reasons.append("excluded_shorts_only")
        elif trait == "no_long_video":
            durations = [
                p.get("duration_ms")
                for p in posts
                if isinstance(p.get("duration_ms"), int) and p["duration_ms"] > 0
            ]
            if durations and all(d >= 300_000 for d in durations):
                fail_reasons.append("excluded_long_video_only")

    deduped_unverified = list(dict.fromkeys(unverified_fields))
    passed = len(fail_reasons) == 0
    verification_status = (
        "verified" if (passed and not deduped_unverified) else "partial_unverified"
    )

    return {
        "passed": passed,
        "fail_reasons": fail_reasons,
        "verification_status": verification_status,
        "unverified_fields": deduped_unverified,
        "verified_notes": verified_notes,
        "observed_spoken_languages": sorted(set(detected_spoken_langs)),
    }


def compute_gentle_negative_penalty(
    *,
    constraints: dict[str, Any],
    raw_query: str,
    snapshot: dict[str, Any],
    assessment: dict[str, Any],
    taste_profile: dict[str, Any],
) -> float:
    """Compute a bounded, gentle soft-ranking penalty from dismissed recommendations.

    Never hard-excludes, never overrides strong positive taste, and never penalizes
    topics or keywords explicitly requested in the current query.
    """
    stats = taste_profile.get("deterministic_stats") or {}
    summary = taste_profile.get("profile_summary") or {}
    neg_signals = stats.get("negative_signals") or {}
    neg_topics = neg_signals.get("topics") or {}
    neg_creators = neg_signals.get("creator_types") or {}
    soft_avoid_keywords = summary.get("soft_avoid_keywords") or []

    if not neg_topics and not neg_creators and not soft_avoid_keywords:
        return 0.0

    explicit_query_blob = fold_text(
        f"{constraints.get('topic') or ''} {constraints.get('style_notes') or ''} {raw_query}"
    )
    pos_topics = stats.get("topics") or {}
    pos_creators = stats.get("creator_types") or {}

    # 1. Gentle topic penalty (only for net-negative topics not requested in query)
    topic_penalty = 0.0
    for tid in assessment.get("topics") or []:
        nw = float(neg_topics.get(tid, 0.0))
        pw = float(pos_topics.get(tid, 0.0))
        if nw <= 0.0 or pw >= nw:
            continue
        words = [w for w in str(tid).split("-") if len(w) >= 4]
        if any(w in explicit_query_blob for w in words):
            continue
        topic_penalty += min(0.6, 0.25 + 0.15 * nw)
    topic_penalty = min(0.6, topic_penalty)

    # 2. Gentle creator_type penalty (requires >= 2 dismissals and net-negative balance)
    creator_penalty = 0.0
    acc_creator_type = str(assessment.get("creator_type") or "")
    if acc_creator_type:
        nw_c = float(neg_creators.get(acc_creator_type, 0.0))
        pw_c = float(pos_creators.get(acc_creator_type, 0.0))
        if nw_c >= 2.0 and nw_c > pw_c:
            creator_penalty = 0.3

    # 3. Gentle style keyword penalty (from LLM soft_avoid_keywords, capped at 0.5)
    keyword_penalty = 0.0
    if isinstance(soft_avoid_keywords, list) and soft_avoid_keywords:
        style_blob = fold_text(
            " ".join(
                [
                    str(snapshot.get("bio") or ""),
                    str(assessment.get("style_summary") or ""),
                ]
            )
        )
        for kw in soft_avoid_keywords:
            if not isinstance(kw, str):
                continue
            folded_kw = fold_text(kw)
            if len(folded_kw) < 3 or folded_kw in explicit_query_blob:
                continue
            if folded_kw in style_blob:
                keyword_penalty += 0.25
        keyword_penalty = min(0.5, keyword_penalty)

    total_penalty = topic_penalty + creator_penalty + keyword_penalty
    return round(min(MAX_SOFT_NEGATIVE_PENALTY, total_penalty), 4)


def score_verified_candidate(
    *,
    constraints: dict[str, Any],
    raw_query: str,
    snapshot: dict[str, Any],
    assessment: dict[str, Any],
    taste_profile: dict[str, Any],
) -> tuple[float, list[str]]:
    """Score a candidate that ALREADY passed hard constraints using query fit + taste profile."""
    score = 0.0
    reasons: list[str] = []

    # 1. Evidence depth & account consistency
    depth = str(snapshot.get("evidence_depth") or "metadata_only")
    if depth == "deep_video_sample":
        score += 2.0
    elif depth == "subtitles_sample":
        score += 1.0

    consistency = assessment.get("consistency_score")
    if isinstance(consistency, (int, float)):
        score += (float(consistency) / 100.0) * 2.0

    # 2. Query & style relevance
    topic_text = fold_text(
        f"{constraints.get('topic') or ''} {constraints.get('style_notes') or ''} {raw_query}"
    )
    acc_blob = fold_text(
        " ".join(
            [
                str(snapshot.get("bio") or ""),
                str(assessment.get("style_summary") or ""),
                str(assessment.get("evidence_summary") or ""),
                " ".join(assessment.get("topics") or []),
                " ".join(
                    str(p.get("caption") or "")[:300] for p in (snapshot.get("posts") or [])[:5]
                ),
            ]
        )
    )
    query_tokens = {
        tok
        for tok in re.findall(r"[a-z0-9]{3,}", topic_text)
        if tok
        not in {"kenh", "video", "khong", "tieng", "bang", "chude", "ngon", "ngu", "dinh", "dang"}
    }
    if query_tokens:
        overlap = sum(1 for tok in query_tokens if tok in acc_blob)
        score += min(4.0, overlap * 0.6)

    # 3. Taste profile alignment (soft ranking only; NEVER overrides hard constraints)
    stats = taste_profile.get("deterministic_stats") or {}
    taste_topics = stats.get("topics") or {}
    acc_topics = list(assessment.get("topics") or [])
    matched_taste_topics = [t for t in acc_topics if t in taste_topics]
    if matched_taste_topics:
        taste_topic_weight = sum(float(taste_topics[t]) for t in matched_taste_topics)
        score += min(3.0, 1.0 + taste_topic_weight * 0.5)
        reasons.append(f"hợp gu chủ đề ({', '.join(matched_taste_topics[:2])})")

    taste_creators = stats.get("creator_types") or {}
    acc_creator_type = str(assessment.get("creator_type") or "")
    if acc_creator_type and acc_creator_type in taste_creators:
        score += 1.0
        reasons.append(f"kiểu creator quen thuộc ({acc_creator_type})")

    # Only use taste spoken-language affinity when user did NOT pin an explicit spoken_language.
    if not constraints.get("spoken_language") and not constraints.get("instruction_language"):
        taste_langs = stats.get("spoken_languages") or {}
        acc_langs = list(assessment.get("language") or [])
        matched_langs = [lang for lang in acc_langs if lang in taste_langs]
        if matched_langs:
            score += 0.8

    # 4. Channel quality signal: high followers + steady median views & likes (always active)
    high_reach = wants_high_reach(raw_query, constraints)
    metrics = compute_channel_engagement_metrics(snapshot)
    score += _compute_channel_quality_bonus(metrics, high_reach=high_reach)

    # 5. Gentle negative de-ranking from previously dismissed recommendations (capped at 1.2)
    neg_penalty = compute_gentle_negative_penalty(
        constraints=constraints,
        raw_query=raw_query,
        snapshot=snapshot,
        assessment=assessment,
        taste_profile=taste_profile,
    )
    if neg_penalty > 0:
        score -= neg_penalty

    return round(score, 4), reasons


def judge_verified_candidates_with_llm(
    survivors: list[dict[str, Any]],
    *,
    raw_query: str,
    constraints: dict[str, Any],
    mode: str,
    taste_profile: dict[str, Any],
    llm_post: Callable[..., Any] | None = None,
) -> dict[int, dict[str, Any]]:
    """Batch-judge Level-2 verified candidates on true topic/intent fit and quality."""
    cfg = _llm_config()
    if not cfg or not survivors:
        return {}
    base_url, api_key, model = cfg
    high_reach = wants_high_reach(raw_query, constraints)

    compact_survivors: list[dict[str, Any]] = []
    for idx, item in enumerate(survivors):
        snap = item["snapshot"]
        asmt = item["assessment"]
        posts = list(snap.get("posts") or [])
        sample_captions = [
            str(p.get("caption") or "").strip()[:140]
            for p in posts
            if str(p.get("caption") or "").strip()
        ][:3]
        sample_transcripts = [
            str(p.get("transcript_excerpt") or "").strip()[:180]
            for p in posts
            if str(p.get("transcript_excerpt") or "").strip()
        ][:2]
        metrics = compute_channel_engagement_metrics(snap)
        compact_survivors.append(
            {
                "idx": idx,
                "platform": snap.get("platform"),
                "handle": snap.get("handle"),
                "display_name": snap.get("display_name"),
                "bio": str(snap.get("bio") or "")[:240],
                "followers": metrics.get("followers"),
                "total_likes": metrics.get("total_likes"),
                "avg_post_views": metrics.get("avg_post_views"),
                "median_post_views": metrics.get("median_post_views"),
                "median_post_likes": metrics.get("median_post_likes"),
                "view_consistency": metrics.get("view_consistency"),
                "like_consistency": metrics.get("like_consistency"),
                "topics": list(asmt.get("topics") or [])[:6],
                "creator_type": asmt.get("creator_type"),
                "style_summary": str(asmt.get("style_summary") or "")[:240],
                "sample_captions": sample_captions,
                "sample_transcripts": sample_transcripts,
            }
        )

    system_prompt = (
        "You evaluate deeply-inspected social media channels against a user's search request.\n"
        "For each channel, judge:\n"
        "- topic_match: 'strong' (clearly about one of the requested topics/needs), 'partial' "
        "(somewhat related or occasional overlap), or 'off_topic' (unrelated content such as "
        "personal diary/pets when user asked for AI/science/philosophy/language lessons).\n"
        "- relevance_score: number from 0 to 10 reflecting overall topic fit + content quality, "
        "always favoring established channels with higher followers and steady/consistent "
        "median_post_views and median_post_likes (higher view_consistency/like_consistency) over "
        "tiny or one-hit-wonder accounts (even more strongly when prefer_high_reach is true).\n"
        "- vi_reason: 1 concise Vietnamese sentence (max 150 chars) explaining why this channel "
        "fits or misses the user's request.\n"
        "In mode='similar_only', score alignment with taste_profile_text and never mark "
        "'off_topic'.\n"
        'Return valid JSON ONLY: {"judgments": [{"idx": 0, "topic_match": "strong", '
        '"relevance_score": 8.5, "vi_reason": "..."}]}.'
    )
    user_payload = json.dumps(
        {
            "mode": mode,
            "raw_query": raw_query[:600],
            "hard_constraints": constraints,
            "prefer_high_reach": high_reach,
            "taste_profile_text": str(taste_profile.get("profile_text") or "")[:800],
            "candidates": compact_survivors,
        },
        ensure_ascii=False,
    )
    post_fn = llm_post or httpx.post
    try:
        resp = post_fn(
            f"{base_url}/chat/completions",
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json={
                "model": model,
                "temperature": 0,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_payload},
                ],
            },
            timeout=45.0,
        )
        resp.raise_for_status()
        parsed = _extract_json_obj(resp.json()["choices"][0]["message"]["content"])
        raw_judgments = parsed.get("judgments")
        if not isinstance(raw_judgments, list):
            return {}
        judgments: dict[int, dict[str, Any]] = {}
        for row in raw_judgments:
            if not isinstance(row, dict):
                continue
            idx = row.get("idx")
            rel = row.get("relevance_score")
            tmatch = str(row.get("topic_match") or "partial").strip().lower()
            if tmatch not in {"strong", "partial", "off_topic"}:
                tmatch = "partial"
            if (
                isinstance(idx, int)
                and 0 <= idx < len(survivors)
                and isinstance(rel, (int, float))
                and not isinstance(rel, bool)
            ):
                judgments[idx] = {
                    "topic_match": tmatch,
                    "relevance_score": round(max(0.0, min(10.0, float(rel))), 3),
                    "vi_reason": re.sub(r"\s+", " ", str(row.get("vi_reason") or "")).strip()[:180],
                }
        return judgments
    except Exception as exc:
        LOGGER.warning("Verified candidate LLM judge fallback (%s)", type(exc).__name__)
        return {}


def rank_verified_candidates(
    evaluated: list[dict[str, Any]],
    *,
    constraints: dict[str, Any],
    raw_query: str,
    taste_profile: dict[str, Any],
    limit: int = MAX_FINAL_RECOMMENDATIONS,
    mode: str = "query_with_taste",
    llm_post: Callable[..., Any] | None = None,
) -> list[dict[str, Any]]:
    """Rank hard-constraint survivors: verified above partial_unverified, then LLM+fit+taste."""
    passed_items = [item for item in evaluated if item["verification"].get("passed")]
    if not passed_items:
        return []

    judgments = judge_verified_candidates_with_llm(
        passed_items,
        raw_query=raw_query,
        constraints=constraints,
        mode=mode,
        taste_profile=taste_profile,
        llm_post=llm_post,
    )
    enforce_topic_drop = mode != "similar_only" and bool(
        (raw_query or "").strip() or (constraints.get("topic") or "").strip()
    )

    survivors: list[dict[str, Any]] = []
    for idx, item in enumerate(passed_items):
        judgment = judgments.get(idx)
        if (
            enforce_topic_drop
            and judgment
            and judgment.get("topic_match") == "off_topic"
            and float(judgment.get("relevance_score", 0.0)) <= 3.0
        ):
            continue

        fit_score, taste_reasons = score_verified_candidate(
            constraints=constraints,
            raw_query=raw_query,
            snapshot=item["snapshot"],
            assessment=item["assessment"],
            taste_profile=taste_profile,
        )
        if judgment:
            fit_score = round(fit_score + float(judgment["relevance_score"]) * 0.8, 4)

        soft_negative_penalty = compute_gentle_negative_penalty(
            constraints=constraints,
            raw_query=raw_query,
            snapshot=item["snapshot"],
            assessment=item["assessment"],
            taste_profile=taste_profile,
        )
        metrics = compute_channel_engagement_metrics(item["snapshot"])
        item_copy = {
            **item,
            "fit_score": fit_score,
            "taste_reasons": taste_reasons,
            "soft_negative_penalty": soft_negative_penalty,
            "llm_judgment": judgment,
            "followers": metrics.get("followers"),
            "avg_post_views": metrics.get("avg_post_views"),
            "median_post_views": metrics.get("median_post_views"),
            "median_post_likes": metrics.get("median_post_likes"),
            "view_consistency": metrics.get("view_consistency"),
            "like_consistency": metrics.get("like_consistency"),
            "steady_views": metrics.get("steady_views"),
            "steady_likes": metrics.get("steady_likes"),
        }
        survivors.append(item_copy)

    survivors.sort(
        key=lambda x: (
            1 if x["verification"]["verification_status"] == "verified" else 0,
            -len(x["verification"]["unverified_fields"]),
            x["fit_score"],
        ),
        reverse=True,
    )
    return survivors[:limit]


def _build_fit_summary(item: dict[str, Any]) -> str:
    ver = item["verification"]
    assessment = item["assessment"]
    judgment = item.get("llm_judgment") or {}
    bits: list[str] = []
    if judgment.get("vi_reason"):
        bits.append(str(judgment["vi_reason"])[:180])
    if ver.get("verified_notes"):
        bits.extend(ver["verified_notes"][:3])
    reach_parts: list[str] = []
    f_str = _format_compact_count(item.get("followers"))
    v_val = item.get("median_post_views") or item.get("avg_post_views")
    v_str = _format_compact_count(v_val)
    l_str = _format_compact_count(item.get("median_post_likes"))
    if f_str:
        reach_parts.append(f"{f_str} follow")
    if v_str:
        steady_v_tag = " đều" if item.get("steady_views") else ""
        reach_parts.append(f"~{v_str} view/bài{steady_v_tag}")
    if l_str:
        steady_l_tag = " đều" if item.get("steady_likes") else ""
        reach_parts.append(f"~{l_str} like/bài{steady_l_tag}")
    if reach_parts:
        bits.append("Quy mô: " + ", ".join(reach_parts))
    if not judgment.get("vi_reason") and assessment.get("style_summary"):
        bits.append(str(assessment["style_summary"])[:180])
    if item.get("taste_reasons"):
        bits.append("Khớp gu: " + ", ".join(item["taste_reasons"]))
    if ver.get("unverified_fields"):
        labels = [UNVERIFIED_FIELD_VI_LABELS.get(f, f) for f in ver["unverified_fields"]]
        bits.append("Chưa xác minh: " + ", ".join(labels))
    return "; ".join(bits)[:900] or "Phù hợp yêu cầu và hồ sơ sở thích."


def execute_recommendation_request(
    req: dict[str, Any],
    *,
    api_request_fn: Callable[..., Any],
    search_fn: Callable[[str, str, int], list[dict[str, Any]]],
    collect_fn: Callable[[str, str | None, str | None], dict[str, Any]],
    classify_fn: Callable[[dict[str, Any], str], dict[str, Any]],
    sample_send_fn: Callable[..., dict[str, Any]] = send_account_sample_posts,
    llm_post: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    """Execute one claimed recommendation request end-to-end and report results to Worker."""
    request_id = str(req["request_id"])
    claim_token = str(req["claim_token"])
    chat_id = str(req.get("chat_id") or os.environ.get("ADMIN_USER_ID", "")).strip()
    mode = str(req.get("mode") or "query_with_taste")
    raw_query = str(req.get("raw_query") or "")
    constraints = dict(req.get("parsed_constraints") or {})
    selected_platforms = list(req.get("selected_platforms") or [])
    taste_profile = dict(req.get("taste_profile") or {})
    exclusions = ExclusionFilter(req.get("exclusions"))
    raw_max_results = _safe_nonneg_int(req.get("max_results"))
    max_results = (
        max(1, min(20, raw_max_results))
        if raw_max_results is not None and raw_max_results > 0
        else MAX_FINAL_RECOMMENDATIONS
    )
    deep_budget = (
        MAX_DEEP_CANDIDATES
        if max_results <= MAX_FINAL_RECOMMENDATIONS
        else min(24, max_results + 3)
    )

    def _heartbeat() -> None:
        try:
            api_request_fn(
                "POST",
                f"/api/recommendations/{quote(request_id, safe='')}/heartbeat",
                {"claim_token": claim_token, "lease_seconds": DEFAULT_LEASE_SECONDS},
            )
        except Exception as exc:
            LOGGER.warning(
                "Recommendation heartbeat failed for %s (%s)", request_id, type(exc).__name__
            )

    dirs_to_cleanup: list[str] = []
    scanned_count = 0
    excluded_existing = 0
    deep_errors = 0
    failed_hard = 0

    try:
        # 1. Expand native search queries per platform (never mutating constraints).
        queries_by_platform = expand_search_queries(
            raw_query=raw_query,
            constraints=constraints,
            mode=mode,
            selected_platforms=selected_platforms,
            taste_profile=taste_profile,
            llm_post=llm_post,
        )

        # 2. Search platforms & apply Method A exclusion + deduplication.
        deduped_raw: dict[str, dict[str, Any]] = {}
        for platform in selected_platforms:
            plat_queries = (queries_by_platform.get(platform) or [])[:MAX_QUERIES_PER_PLATFORM]
            for keyword in plat_queries:
                try:
                    found = search_fn(platform, keyword, MAX_SEARCH_RESULTS_PER_QUERY) or []
                except Exception as exc:
                    LOGGER.warning(
                        "Recommendation search failed on %s for query %r (%s)",
                        platform,
                        keyword,
                        type(exc).__name__,
                    )
                    continue
                for item in found:
                    if not isinstance(item, dict) or not item.get("profile_url"):
                        continue
                    scanned_count += 1
                    if exclusions.is_excluded(
                        platform=item.get("platform") or platform,
                        profile_url=item.get("profile_url"),
                        account_id=item.get("platform_account_id"),
                        handle=item.get("handle"),
                    ):
                        excluded_existing += 1
                        continue
                    norm_url = normalize_account_url(item["profile_url"])
                    if not norm_url:
                        continue
                    key = f"{platform}:{norm_url}"
                    if key not in deduped_raw:
                        deduped_raw[key] = {**item, "platform": platform}
            _heartbeat()

        # 3. Pre-filter to deep-eval budget (scales with max_results) with LLM batch rerank.
        deep_pool = select_candidates_for_deep_eval(
            list(deduped_raw.values()),
            raw_query=raw_query,
            constraints=constraints,
            taste_profile=taste_profile,
            limit=deep_budget,
            mode=mode,
            llm_post=llm_post,
        )

        # 4. Run Level 2 deep evidence collection (preserving matched_post_id) + verification.
        evaluated: list[dict[str, Any]] = []
        seen_resolved_keys: set[str] = set()
        for cand in deep_pool:
            _heartbeat()
            try:
                snapshot = collect_fn(
                    cand["profile_url"],
                    cand.get("matched_post_id"),
                    cand.get("matched_post_url"),
                )
            except Exception as exc:
                deep_errors += 1
                LOGGER.warning(
                    "Recommendation deep collect failed for %s (%s)",
                    cand.get("profile_url"),
                    type(exc).__name__,
                )
                continue

            if not isinstance(snapshot, dict):
                continue
            if snapshot.get("sample_frame_dir"):
                dirs_to_cleanup.append(str(snapshot["sample_frame_dir"]))
            if snapshot.get("sample_media_dir"):
                dirs_to_cleanup.append(str(snapshot["sample_media_dir"]))

            # Second-pass Method A exclusion after canonical profile_url & account_id resolve.
            if exclusions.is_excluded(
                platform=snapshot.get("platform") or cand["platform"],
                profile_url=snapshot.get("profile_url") or cand["profile_url"],
                account_id=snapshot.get("account_id"),
                handle=snapshot.get("handle") or cand.get("handle"),
            ):
                excluded_existing += 1
                continue

            resolved_id = snapshot.get("account_id") or normalize_account_url(
                snapshot.get("profile_url")
            )
            resolved_key = f"{snapshot.get('platform')}:{resolved_id}"
            if resolved_key in seen_resolved_keys:
                continue
            seen_resolved_keys.add(resolved_key)

            assessment = classify_fn(snapshot, str(uuid.uuid4()))
            verification = verify_candidate_constraints(constraints, snapshot, assessment)
            if not verification["passed"]:
                failed_hard += 1
            evaluated.append(
                {
                    "search_candidate": cand,
                    "snapshot": snapshot,
                    "assessment": assessment,
                    "verification": verification,
                }
            )

        # 5. Rank survivors (verified above partial_unverified, with LLM relevance judge).
        passed_hard_count = sum(1 for e in evaluated if e["verification"].get("passed"))
        winners = rank_verified_candidates(
            evaluated,
            constraints=constraints,
            raw_query=raw_query,
            taste_profile=taste_profile,
            limit=max_results,
            mode=mode,
            llm_post=llm_post,
        )
        failed_topic_relevance = max(0, min(passed_hard_count, max_results) - len(winners))

        # 6. Upload sample posts directly from Runner to Telegram (never through Worker).
        sample_deliveries: list[dict[str, Any]] = []
        finish_candidates: list[dict[str, Any]] = []
        for rank_idx, item in enumerate(winners, start=1):
            snap = item["snapshot"]
            asmt = item["assessment"]
            ver = item["verification"]
            sc = item["search_candidate"]

            if chat_id and snap.get("sample_media_posts"):
                try:
                    delivery = sample_send_fn(
                        snap,
                        asmt,
                        chat_id=chat_id,
                        sample_notes=snap.get("_sample_post_notes"),
                    )
                    sample_deliveries.append(
                        {"profile_url": snap.get("profile_url"), "delivery": delivery}
                    )
                except Exception as exc:
                    LOGGER.warning(
                        "Recommendation sample upload failed for %s (%s)",
                        snap.get("profile_url"),
                        type(exc).__name__,
                    )

            account_key = (
                f"{snap['platform']}:{snap['account_id']}"
                if snap.get("platform") and snap.get("account_id")
                else None
            )
            finish_candidates.append(
                {
                    "candidate_id": str(uuid.uuid4()),
                    "platform": snap.get("platform") or sc["platform"],
                    "profile_url": snap.get("profile_url") or sc["profile_url"],
                    "account_key": account_key,
                    "matched_post_id": sc.get("matched_post_id"),
                    "matched_post_url": sc.get("matched_post_url"),
                    "rank_order": rank_idx,
                    "verification_status": ver["verification_status"],
                    "unverified_fields": ver["unverified_fields"],
                    "fit_summary": _build_fit_summary(item),
                    "display_name": snap.get("display_name") or sc.get("display_name") or "",
                    "handle": snap.get("handle") or sc.get("handle") or "",
                    "evidence": {
                        "fit_score": item["fit_score"],
                        "soft_negative_penalty": item.get("soft_negative_penalty", 0.0),
                        "llm_topic_match": (item.get("llm_judgment") or {}).get("topic_match"),
                        "llm_relevance_score": (item.get("llm_judgment") or {}).get(
                            "relevance_score"
                        ),
                        "followers": item.get("followers"),
                        "avg_post_views": item.get("avg_post_views"),
                        "median_post_views": item.get("median_post_views"),
                        "median_post_likes": item.get("median_post_likes"),
                        "view_consistency": item.get("view_consistency"),
                        "like_consistency": item.get("like_consistency"),
                        "evidence_depth": snap.get("evidence_depth"),
                        "inspected_video_count": snap.get("inspected_video_count"),
                        "observed_spoken_languages": ver["observed_spoken_languages"],
                        "verified_notes": ver["verified_notes"],
                        "taste_reasons": item["taste_reasons"],
                        "topics": asmt.get("topics") or [],
                        "creator_type": asmt.get("creator_type"),
                        "style_summary": str(asmt.get("style_summary") or "")[:240],
                        "assessment_payload": asmt,
                    },
                }
            )

        summary = {
            "scanned_candidates": scanned_count,
            "excluded_existing": excluded_existing,
            "deep_evaluated": len(evaluated),
            "deep_errors": deep_errors,
            "failed_hard_constraints": failed_hard,
            "failed_topic_relevance": failed_topic_relevance,
            "returned_candidates": len(finish_candidates),
            "queries_by_platform": queries_by_platform,
            "sample_deliveries": sample_deliveries,
        }
        finish_payload = {
            "claim_token": claim_token,
            "status": "completed",
            "taste_profile_version": taste_profile.get("built_revision") or None,
            "result_summary": summary,
            "candidates": finish_candidates,
        }
        api_request_fn(
            "POST",
            f"/api/recommendations/{quote(request_id, safe='')}/finish",
            finish_payload,
        )
        return {
            "request_id": request_id,
            "status": "completed",
            "returned_candidates": len(finish_candidates),
        }
    except Exception as exc:
        err_code = type(exc).__name__
        LOGGER.warning("Recommendation request %s failed (%s)", request_id, err_code)
        try:
            api_request_fn(
                "POST",
                f"/api/recommendations/{quote(request_id, safe='')}/finish",
                {
                    "claim_token": claim_token,
                    "status": "failed",
                    "error_code": err_code[:100],
                    "result_summary": {"scanned_candidates": scanned_count},
                    "candidates": [],
                },
            )
        except Exception as finish_exc:
            LOGGER.warning(
                "Recommendation failure finish call failed (%s)", type(finish_exc).__name__
            )
        return {"request_id": request_id, "status": "failed", "error_code": err_code}
    finally:
        for dir_path in dirs_to_cleanup:
            shutil.rmtree(dir_path, ignore_errors=True)


def process_recommendation_requests(
    api_request_fn: Callable[..., Any],
    *,
    max_requests: int = 1,
    include_scheduled: bool = True,
    bounded_fn: Callable[[str, Any], Any] | None = None,
    classify_fn: Callable[[dict[str, Any], str], dict[str, Any]] | None = None,
    sample_send_fn: Callable[..., dict[str, Any]] = send_account_sample_posts,
    llm_post: Callable[..., Any] | None = None,
) -> list[dict[str, Any]]:
    """Claim and process up to max_requests queued recommendation requests."""
    import time
    from contextlib import nullcontext

    from feedcrawler import account_pools
    from feedcrawler.platform_guard import (
        is_platform_in_cooldown,
        request_delay_seconds,
        shared_chrome_session,
    )
    from feedcrawler.urls import classify_social_url

    run_bounded = bounded_fn or account_pools.bounded
    run_classify = classify_fn or account_pools.classify
    use_real_browser = (
        bounded_fn is None or bounded_fn is account_pools._DEFAULT_BOUNDED
    ) and run_bounded is account_pools._DEFAULT_BOUNDED

    processed: list[dict[str, Any]] = []
    for _ in range(max(0, max_requests)):
        claim_payload: dict[str, Any] = {"lease_seconds": DEFAULT_LEASE_SECONDS}
        if not include_scheduled:
            claim_payload["include_scheduled"] = False
        req = api_request_fn(
            "POST",
            "/api/recommendations/claim",
            claim_payload,
        )
        if not isinstance(req, dict) or not req.get("request_id"):
            break

        is_scheduled = str(req.get("request_source") or "manual").strip().lower() != "manual"
        data_dir = account_pools.runner_data_dir()
        browser_ops = 0

        def _pace_browser_op(platform: str) -> None:
            nonlocal browser_ops
            if not use_real_browser or platform not in {"tiktok", "douyin"}:
                return
            if browser_ops > 0:
                delay = request_delay_seconds(platform)
                if delay > 0:
                    time.sleep(delay)
            browser_ops += 1

        def _search(
            platform: str,
            keyword: str,
            limit: int,
            *,
            _scheduled: bool = is_scheduled,
            _data_dir=data_dir,
        ) -> list[dict[str, Any]]:
            if (
                _scheduled
                and platform in {"tiktok", "douyin"}
                and is_platform_in_cooldown(platform, data_dir=_data_dir)
            ):
                raise account_pools.AccessFailure(f"{platform}_in_cooldown")
            _pace_browser_op(platform)
            return run_bounded("search_candidates", [platform, keyword, limit])

        def _collect(
            url: str,
            matched_post_id: str | None,
            matched_post_url: str | None,
            *,
            _scheduled: bool = is_scheduled,
            _data_dir=data_dir,
        ) -> dict[str, Any]:
            plat = classify_social_url(url)
            if (
                _scheduled
                and plat in {"tiktok", "douyin"}
                and is_platform_in_cooldown(plat, data_dir=_data_dir)
            ):
                raise account_pools.AccessFailure(f"{plat}_in_cooldown")
            _pace_browser_op(plat)
            return run_bounded(
                "collect_with_post",
                {
                    "url": url,
                    "matched_post_id": matched_post_id,
                    "matched_post_url": matched_post_url,
                },
            )

        raw_constraints = req.get("constraints")
        constraints_platforms: list[str] = []
        if isinstance(raw_constraints, dict):
            constraints_platforms = [
                str(p).strip().lower() for p in (raw_constraints.get("platforms") or [])
            ]
        browser_platforms = [p for p in constraints_platforms if p in {"tiktok", "douyin"}]
        if not browser_platforms and not constraints_platforms:
            browser_platforms = ["tiktok"]
        active_browser_platforms = [
            p
            for p in browser_platforms
            if not (is_scheduled and is_platform_in_cooldown(p, data_dir=data_dir))
        ]
        chrome_ctx = (
            shared_chrome_session(active_browser_platforms[0])
            if use_real_browser and active_browser_platforms
            else nullcontext()
        )
        with chrome_ctx:
            result = execute_recommendation_request(
                req,
                api_request_fn=api_request_fn,
                search_fn=_search,
                collect_fn=_collect,
                classify_fn=run_classify,
                sample_send_fn=sample_send_fn,
                llm_post=llm_post,
            )
        processed.append(result)
    return processed
