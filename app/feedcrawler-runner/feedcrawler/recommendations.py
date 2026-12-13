"""Runner-side new-account recommendation pipeline (Method A: new external accounts only)."""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import shutil
import unicodedata
import uuid
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any
from urllib.parse import quote

from feedcrawler.account_sample_sender import send_account_sample_posts
from feedcrawler.discovery_ai import (
    DEFAULT_DISCOVERY_LOW_WEIGHT_LANGUAGES,
    DEFAULT_DISCOVERY_SPOKEN_LANGUAGES,
    MAX_DISCOVERY_QUERIES_PER_PLATFORM,
    allocate_platform_language_slots,
    call_recommendation_llm,
    is_recommendation_llm_available,
    load_recent_discovery_queries,
    plan_ai_discovery_queries,
    plan_wave2_pivot_queries,
    record_discovery_queries,
    resolve_allowed_spoken_languages,
)
from feedcrawler.taste_profile import extract_handle_key, normalize_account_url

LOGGER = logging.getLogger(__name__)

MAX_QUERIES_PER_PLATFORM = 4
MAX_SEARCH_RESULTS_PER_QUERY = 20
MAX_LLM_PRELIM_CANDIDATES = 30
MAX_DEEP_CANDIDATES = 6
MAX_STRICT_DISCOVERY_DEEP_CANDIDATES = 12
MAX_FINAL_RECOMMENDATIONS = 5
DEFAULT_LEASE_SECONDS = 720
MAX_PRELIM_NEGATIVE_PENALTY = 0.6
MAX_SOFT_NEGATIVE_PENALTY = 1.2

DEFAULT_DISCOVERY_MIN_PEAK_LIKES = 100_000
DEFAULT_DISCOVERY_MIN_VIRAL_VIDEOS = 1
DEFAULT_DISCOVERY_MIN_P2_CONSISTENCY = 85.0
DEFAULT_DISCOVERY_MIN_FOLLOWERS_BY_PLATFORM: dict[str, int] = {
    "tiktok": 100_000,
    "douyin": 100_000,
    "youtube": 50_000,
    "bilibili": 50_000,
}

DEFAULT_DISCOVERY_RAW_QUERY = (
    "Chỉ tìm kênh giáo dục & chia sẻ kiến thức chất lượng cao (tri thức tổng hợp, đạo đức, "
    "tâm lý học, phật giáo, tâm linh, thí nghiệm, giải thích cơ chế, địa lý, hóa học, công nghệ) "
    "đa ngôn ngữ (ưu tiên tiếng Trung, Anh, Đức, Hàn, Nhật, Tây Ban Nha; "
    "tiếng Việt tỷ trọng thấp); "
    "hạn chế tối đa giải trí, nhảy, hát; yêu cầu có video trên 100K tim, follower cao "
    "và điểm đồng đều P2 trên 85/100"
)

KNOWLEDGE_TOPIC_PREFIXES: tuple[str, ...] = (
    "science-",
    "knowledge-",
    "technology-",
    "tech-",
    "education-",
    "psychology-",
    "values-",
    "faith-",
    "culture-",
)

KNOWLEDGE_TOPIC_IDS: frozenset[str] = frozenset(
    {
        "growth-personal-development",
        "growth-mindfulness",
        "growth-meditation",
        "growth-spirituality",
        "society-religion",
        "society-spirituality",
        "society-law",
        "society-social-issues",
        "health-medical-education",
        "health-mental-health",
        "health-general",
        "health-nutrition",
        "health-sleep",
        "finance-macro-economy",
        "finance-financial-literacy",
        "finance-investing",
        "finance-personal-finance",
        "finance-accounting",
        "finance-tax",
        "news-economy",
        "news-technology-news",
        "news-international-news",
        "news-politics",
        "business-business-strategy",
        "business-startups",
        "business-leadership",
        "career-communication",
        "career-productivity",
        "career-public-speaking",
        "career-negotiation",
        "industry-healthcare",
        "industry-education",
        "industry-technology",
        "industry-finance",
        "industry-energy",
        "industry-manufacturing",
        "industry-transportation",
        "nature-wildlife",
    }
)

ENTERTAINMENT_BLOCKED_PREFIXES: tuple[str, ...] = (
    "entertainment-",
    "gaming-",
    "personal-",
    "beauty-",
    "fashion-",
    "shopping-",
    "mature-",
    "pets-",
)

ENTERTAINMENT_BLOCKED_IDS: frozenset[str] = frozenset(
    {
        "news-entertainment-news",
        "lifestyle-daily-life",
        "lifestyle-luxury-life",
        "hobby-magic",
        "hobby-toys",
        "hobby-lego",
        "hobby-collectibles",
        "sports-football",
        "sports-basketball",
        "sports-volleyball",
        "sports-tennis",
        "sports-badminton",
        "sports-table-tennis",
        "sports-boxing",
        "sports-martial-arts",
        "sports-swimming",
        "sports-cycling",
        "sports-running",
        "sports-golf",
        "sports-fitness-sports",
        "sports-sports-news",
    }
)

ENTERTAINMENT_NOISE_PATTERN = re.compile(
    r"(?:"
    r"\b(?:dance|dancing|dancer|choreography|dance\s*cover|dance\s*challenge|"
    r"singing|singer|song\s*cover|cover\s*song|vocal\s*cover|karaoke|lip\s*sync|lipsync|"
    r"music\s*video|dj\s*remix|fancam|idol|kpop|cpop|vpop|"
    r"comedy|comedian|skit|skits|prank|pranks|meme|memes|funny\s*clips?|reaction\s*video|"
    r"celebrity\s*gossip|mukbang|asmr\s*eating|"
    r"tanzen|tanz|gesang|lustig|streich|komodie|"
    r"baile|bailando|cantando|comedia|broma|bromas|chiste|chistes|reaccion|"
    r"nhay\s*mua|nhay\s*cover|nhay\s*trend|vu\s*dao|bien\s*hinh|"
    r"ca\s*hat|hat\s*live|hat\s*nhep|cover\s*bai\s*hat|nhac\s*remix|nhac\s*chill|"
    r"tau\s*hai|hai\s*huoc|tieu\s*pham|choi\s*kham|drama\s*showbiz|hong\s*bien|boc\s*phot|"
    r"clip\s*hai|giai\s*tri)\b"
    r"|(?:跳舞|舞蹈|宅舞|街舞|翻跳|变装|唱歌|翻唱|歌单|音乐分享|音乐推荐|对口型|女团|男团|爱豆|"
    r"搞笑|段子|整蛊|沙雕|娱乐八卦|吃播|颜值博主|"
    r"댄스|커버댄스|노래방|먹방|개그|코미디|아이돌|몰래카메라|"
    r"ダンス|踊ってみた|歌ってみた|お笑い|ドッキリ|アイドル|大食い)"
    r")",
    re.IGNORECASE,
)

KNOWLEDGE_POSITIVE_PATTERN = re.compile(
    r"(?:"
    r"\b(?:science|physics|chemistry|biology|geography|geopolitics|psychology|philosophy|"
    r"ethics|buddhism|dharma|mindfulness|spirituality|meditation|experiment|experiments|"
    r"mechanism|how\s+it\s+works|how\s+things\s+work|explainer|explained|documentary|"
    r"engineering|technology|artificial\s+intelligence|history|education|neuroscience|"
    r"wissenschaft|physik|chemie|biologie|psychologie|philosophie|ethik|geographie|geopolitik|"
    r"erdkunde|technik|technologie|informatik|experimente|funktionsweise|erklart|wissen|doku|"
    r"buddhismus|achtsamkeit|weisheit|"
    r"ciencia|fisica|quimica|biologia|psicologia|filosofia|etica|geografia|geopolitica|"
    r"tecnologia|ingenieria|experimento|experimentos|mecanismo|explicado|explicacion|"
    r"conocimiento|historia|budismo|sabiduria|documental|"
    r"kien\s*thuc|khoa\s*hoc|dao\s*duc|tam\s*ly\s*hoc|phat\s*giao|tam\s*linh|thien\s*dinh|"
    r"thi\s*nghiem|giai\s*thich|co\s*che|dia\s*ly|hoa\s*hoc|vat\s*ly|cong\s*nghe|triet\s*hoc|"
    r"lich\s*su|tai\s*sao|nguyen\s*ly)\b"
    r"|(?:科普|涨知识|科学实验|原理|机械原理|化学实验|化学|物理|地理|世界地理|人文地理|"
    r"心理学|认知|哲学|道德|伦理|佛学|佛法|禅修|修行|科技|人工智能|硬核|冷知识|百科|历史|"
    r"과학|물리|화학|생물|심리학|철학|윤리|지리|지정학|기술|인공지능|실험|원리|지식|교양|역사|불교|명상|설명|"
    r"科学|物理|化学|生物|心理学|哲学|倫理|地理|地政学|技術|工学|実験|仕組み|解説|知識|教養|歴史|仏教|雑学)"
    r")",
    re.IGNORECASE,
)

# Multi-pillar multilingual knowledge query bank covering every core discovery theme
# across Chinese, English, German, Korean, Japanese, Spanish, and low-weight Vietnamese.
DISCOVERY_KNOWLEDGE_PILLARS: tuple[dict[str, Any], ...] = (
    {
        "id": "experiments_mechanisms",
        "global": [
            "science experiments how things work explained",
            "engineering mechanism explained",
        ],
        "cn": ["科学实验 原理解析 科普", "机械原理 结构 科普"],
        "by_lang": {
            "en": ["science experiments how things work", "engineering mechanism explained"],
            "de": ["Wissenschaft Experimente einfach erklärt", "Technik Funktionsweise erklärt"],
            "ko": ["과학 실험 원리 설명", "기계 원리 과학 지식"],
            "ja": ["科学実験 仕組み 解説", "機械 仕組み 科学解説"],
            "es": ["experimentos ciencia explicado", "cómo funciona mecanismo ingeniería"],
            "vi": ["thí nghiệm khoa học giải thích cơ chế", "giải thích nguyên lý hoạt động"],
        },
    },
    {
        "id": "psychology",
        "global": [
            "psychology human behavior explained",
            "cognitive bias psychology science",
        ],
        "cn": ["心理学 行为心理 深度解析", "认知心理学 科普 干货"],
        "by_lang": {
            "en": ["psychology human behavior explained", "cognitive bias psychology science"],
            "de": ["Psychologie einfach erklärt", "Verhaltenspsychologie Wissen"],
            "ko": ["심리학 인간 행동 원리", "인지 심리학 교양 지식"],
            "ja": ["心理学 行動心理 解説", "認知心理学 科学 解説"],
            "es": [
                "psicología comportamiento humano explicado",
                "sesgos cognitivos psicología ciencia",
            ],
            "vi": ["tâm lý học hành vi giải thích", "tâm lý học con người kiến thức"],
        },
    },
    {
        "id": "ethics_buddhism_spirituality",
        "global": [
            "buddhism philosophy ethics mindfulness explained",
            "mindfulness moral philosophy explained",
        ],
        "cn": ["佛学 禅修 哲学 人生智慧", "道德 伦理 哲学 深度思考"],
        "by_lang": {
            "en": ["buddhism ethics philosophy wisdom", "mindfulness moral philosophy explained"],
            "de": ["Philosophie Ethik einfach erklärt", "Buddhismus Achtsamkeit Weisheit"],
            "ko": ["철학 윤리 인문학 교양", "불교 명상 철학 지혜 설명"],
            "ja": ["哲学 倫理 わかりやすく解説", "仏教 哲学 教養 解説"],
            "es": ["filosofía ética explicada", "budismo filosofía sabiduría explicado"],
            "vi": ["phật giáo đạo đức triết lý sống", "tâm linh thiền định chánh niệm"],
        },
    },
    {
        "id": "chemistry",
        "global": [
            "chemistry experiments reactions explained",
            "chemistry lab science explained",
        ],
        "cn": ["化学实验 化学反应 科普", "硬核化学 趣味实验 原理"],
        "by_lang": {
            "en": ["chemistry experiments reactions explained", "chemistry lab science explained"],
            "de": ["Chemie Experimente erklärt", "Chemie einfach erklärt"],
            "ko": ["화학 실험 반응 원리", "재미있는 화학 과학 설명"],
            "ja": ["化学実験 反応 解説", "化学 科学 わかりやすく解説"],
            "es": ["experimentos química reacciones explicado", "química ciencia explicación"],
            "vi": ["thí nghiệm hóa học thú vị", "hóa học giải thích hiện tượng"],
        },
    },
    {
        "id": "geography",
        "global": [
            "geography geopolitics world facts explained",
            "world geography earth science facts",
        ],
        "cn": ["世界地理 人文地理 科普", "地理 地缘政治 深度解析"],
        "by_lang": {
            "en": ["geography geopolitics explained", "world geography earth science facts"],
            "de": ["Geographie Geopolitik erklärt", "Erdkunde Wissen einfach erklärt"],
            "ko": ["세계 지리 지정학 지식", "지리 역사 교양 설명"],
            "ja": ["世界地理 地政学 解説", "地理 歴史 雑学 解説"],
            "es": ["geografía geopolítica explicado", "geografía mundial historia documental"],
            "vi": ["địa lý thế giới kiến thức thú vị", "địa chính trị địa lý giải thích"],
        },
    },
    {
        "id": "technology",
        "global": [
            "technology engineering AI how it works",
            "AI computer science explained",
        ],
        "cn": ["硬核科技 人工智能 原理解析", "科技 科普 技术原理 讲解"],
        "by_lang": {
            "en": ["technology engineering explained", "AI computer science explained"],
            "de": ["Technologie KI einfach erklärt", "Informatik Technik Wissen"],
            "ko": ["인공지능 기술 원리 설명", "IT 공학 과학 지식"],
            "ja": ["最新技術 工学 仕組み 解説", "AI コンピュータ 科学 解説"],
            "es": [
                "tecnología ingeniería explicado",
                "inteligencia artificial ciencia explicación",
            ],
            "vi": ["công nghệ AI giải thích dễ hiểu", "cơ chế hoạt động công nghệ"],
        },
    },
    {
        "id": "general_knowledge",
        "global": [
            "science general knowledge explainer documentary",
            "how the world works science explainer",
        ],
        "cn": ["硬核科普 涨知识 万物原理", "百科 科普 冷知识 深度讲解"],
        "by_lang": {
            "en": ["how the world works science explainer", "fascinating science facts explained"],
            "de": ["Wissen einfach erklärt Doku", "Wissenschaft Fakten erklärt"],
            "ko": ["과학 교양 잡학 지식 설명", "세상의 원리 과학 지식"],
            "ja": ["科学 雑学 教養 解説", "世の中の仕組み 科学解説"],
            "es": ["ciencia conocimiento general documental", "curiosidades ciencia explicado"],
            "vi": ["kiến thức thú vị giải thích mọi thứ", "khoa học thường thức giải thích"],
        },
    },
)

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
    "min_peak_likes": "đỉnh tim tối thiểu trên video",
    "min_followers": "ngưỡng follower tối thiểu",
    "min_p2_consistency": "điểm đồng đều tương tác P2",
}


def discovery_min_peak_likes() -> int:
    raw = os.environ.get("DISCOVERY_MIN_PEAK_LIKES", "").strip()
    if raw.isdigit() and int(raw) > 0:
        return int(raw)
    return DEFAULT_DISCOVERY_MIN_PEAK_LIKES


def discovery_min_p2_consistency() -> float:
    raw = os.environ.get("DISCOVERY_MIN_P2_CONSISTENCY", "").strip()
    if raw:
        try:
            val = float(raw)
            if 0.0 < val < 100.0:
                return round(val, 2)
        except ValueError:
            pass
    return DEFAULT_DISCOVERY_MIN_P2_CONSISTENCY


def discovery_min_followers_by_platform() -> dict[str, int]:
    defaults = dict(DEFAULT_DISCOVERY_MIN_FOLLOWERS_BY_PLATFORM)
    for plat in list(defaults.keys()):
        raw = os.environ.get(f"DISCOVERY_MIN_FOLLOWERS_{plat.upper()}", "").strip()
        if raw.isdigit() and int(raw) > 0:
            defaults[plat] = int(raw)
    return defaults


def is_knowledge_topic(topic_id: str | None) -> bool:
    tid = str(topic_id or "").strip().lower()
    if not tid:
        return False
    return tid in KNOWLEDGE_TOPIC_IDS or any(tid.startswith(p) for p in KNOWLEDGE_TOPIC_PREFIXES)


def is_blocked_entertainment_topic(topic_id: str | None) -> bool:
    tid = str(topic_id or "").strip().lower()
    if not tid:
        return False
    return tid in ENTERTAINMENT_BLOCKED_IDS or any(
        tid.startswith(p) for p in ENTERTAINMENT_BLOCKED_PREFIXES
    )


def _is_knowledge_guard_active(constraints: dict[str, Any]) -> bool:
    excludes = set(constraints.get("exclude_traits") or [])
    return bool(constraints.get("knowledge_only")) or "no_entertainment" in excludes


def _required_min_peak_likes(constraints: dict[str, Any]) -> int | None:
    val = _safe_nonneg_int(constraints.get("min_peak_likes"))
    return val if val and val > 0 else None


def _required_min_followers(constraints: dict[str, Any], platform: str | None) -> int | None:
    explicit = _safe_nonneg_int(constraints.get("min_followers"))
    if explicit and explicit > 0:
        return explicit
    by_plat = constraints.get("min_followers_by_platform")
    if isinstance(by_plat, dict):
        plat = str(platform or "").strip().lower()
        val = _safe_nonneg_int(by_plat.get(plat))
        if val and val > 0:
            return val
    return None


def _required_min_p2_consistency(constraints: dict[str, Any]) -> float | None:
    raw = constraints.get("min_p2_consistency")
    if isinstance(raw, bool) or raw is None:
        return None
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    if math.isfinite(val) and 0.0 < val < 100.0:
        return round(val, 2)
    return None


def _has_entertainment_noise(raw_text: str | None) -> bool:
    raw = str(raw_text or "")
    if not raw.strip():
        return False
    return bool(
        ENTERTAINMENT_NOISE_PATTERN.search(raw)
        or ENTERTAINMENT_NOISE_PATTERN.search(fold_text(raw))
    )


def _has_knowledge_signal(raw_text: str | None) -> bool:
    raw = str(raw_text or "")
    if not raw.strip():
        return False
    return bool(
        KNOWLEDGE_POSITIVE_PATTERN.search(raw) or KNOWLEDGE_POSITIVE_PATTERN.search(fold_text(raw))
    )


def apply_discovery_quality_policy(
    req: dict[str, Any],
) -> tuple[dict[str, Any], str, bool]:
    """Enforce high-quality knowledge-only defaults for scheduled /discovery requests.

    Manual /find_new requests keep user-specified constraints without adding discovery gates.
    Returns ``(effective_constraints, effective_raw_query, strict_quality_metrics)``.
    """
    is_discovery = str(req.get("request_source") or "manual").strip().lower() == "discovery"
    raw_query = str(req.get("raw_query") or "").strip()
    constraints = dict(req.get("parsed_constraints") or {})
    if not is_discovery:
        return constraints, raw_query, False

    excludes = list(dict.fromkeys([*(constraints.get("exclude_traits") or []), "no_entertainment"]))
    constraints["exclude_traits"] = excludes
    constraints["knowledge_only"] = True

    if not resolve_allowed_spoken_languages(constraints):
        constraints["spoken_languages"] = list(DEFAULT_DISCOVERY_SPOKEN_LANGUAGES)
        constraints["low_weight_languages"] = list(DEFAULT_DISCOVERY_LOW_WEIGHT_LANGUAGES)

    if _required_min_peak_likes(constraints) is None:
        constraints["min_peak_likes"] = discovery_min_peak_likes()

    if _safe_nonneg_int(constraints.get("min_followers")) in (None, 0):
        existing_map = constraints.get("min_followers_by_platform")
        merged_map = discovery_min_followers_by_platform()
        if isinstance(existing_map, dict):
            for plat, val in existing_map.items():
                parsed = _safe_nonneg_int(val)
                if parsed and parsed > 0:
                    merged_map[str(plat).strip().lower()] = parsed
        constraints["min_followers_by_platform"] = merged_map

    if _required_min_p2_consistency(constraints) is None:
        constraints["min_p2_consistency"] = discovery_min_p2_consistency()

    if not raw_query:
        raw_query = DEFAULT_DISCOVERY_RAW_QUERY

    return constraints, raw_query, True


def sanitize_taste_profile_for_constraints(
    taste_profile: dict[str, Any],
    constraints: dict[str, Any],
) -> dict[str, Any]:
    """Strip entertainment/non-knowledge signals from taste_profile under knowledge guard."""
    if not _is_knowledge_guard_active(constraints) or not isinstance(taste_profile, dict):
        return taste_profile

    stats = taste_profile.get("deterministic_stats")
    sanitized_stats = dict(stats) if isinstance(stats, dict) else {}
    raw_topics = sanitized_stats.get("topics")
    if isinstance(raw_topics, dict):
        sanitized_stats["topics"] = {
            tid: weight
            for tid, weight in raw_topics.items()
            if not is_blocked_entertainment_topic(tid) and is_knowledge_topic(tid)
        }
    raw_styles = sanitized_stats.get("style_summaries")
    if isinstance(raw_styles, list):
        sanitized_stats["style_summaries"] = [
            s
            for s in raw_styles
            if isinstance(s, str) and (not _has_entertainment_noise(s) or _has_knowledge_signal(s))
        ]

    summary = taste_profile.get("profile_summary")
    sanitized_summary = dict(summary) if isinstance(summary, dict) else {}
    pref_topics = sanitized_summary.get("preferred_topics")
    if isinstance(pref_topics, list):
        sanitized_summary["preferred_topics"] = [
            tid
            for tid in pref_topics
            if not is_blocked_entertainment_topic(tid) and is_knowledge_topic(tid)
        ]

    return {
        **taste_profile,
        "deterministic_stats": sanitized_stats,
        "profile_summary": sanitized_summary,
    }


def _select_discovery_knowledge_queries(
    platform: str,
    spoken: str,
    *,
    constraints: dict[str, Any] | None = None,
    seed_key: str = "",
    max_queries: int = MAX_QUERIES_PER_PLATFORM,
) -> list[str]:
    """Rotate across curated knowledge pillars and target languages (zh/en/de/ko/ja/es + vi)."""
    is_cn_platform = platform in {"douyin", "bilibili"}
    target_count = max(1, int(max_queries))
    day_seed = seed_key or datetime.now(UTC).strftime("%Y-%m-%d")
    digest = hashlib.sha256(f"{day_seed}:{platform}".encode()).digest()
    offset = int.from_bytes(digest[:4], "big") % len(DISCOVERY_KNOWLEDGE_PILLARS)
    ordered = DISCOVERY_KNOWLEDGE_PILLARS[offset:] + DISCOVERY_KNOWLEDGE_PILLARS[:offset]

    eff_constraints = dict(constraints or {})
    if spoken and not resolve_allowed_spoken_languages(eff_constraints):
        eff_constraints["spoken_language"] = spoken
    if "knowledge_only" not in eff_constraints:
        eff_constraints["knowledge_only"] = True
    lang_slots = allocate_platform_language_slots(
        platform,
        eff_constraints,
        num_slots=target_count,
        seed_key=day_seed,
    )

    queries: list[str] = []
    for idx in range(target_count):
        pillar = ordered[idx % len(ordered)]
        slot_lang = lang_slots[idx] if idx < len(lang_slots) else spoken
        if is_cn_platform or slot_lang == "zh":
            choices = pillar["cn"]
        elif slot_lang and slot_lang in pillar.get("by_lang", {}):
            choices = pillar["by_lang"][slot_lang]
        else:
            choices = pillar["global"]
        pick_idx = digest[(4 + idx) % len(digest)] % len(choices)
        queries.append(choices[pick_idx])
    return list(dict.fromkeys(q.strip()[:120] for q in queries if q.strip()))[:target_count]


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
    # Uniquely Vietnamese characters (exclude plain á/é/í/ó/ú/à/è/ì/ò/ù shared with Spanish/French).
    viet_unique = len(
        re.findall(
            r"[ăâêôơưđĂÂÊÔƠƯĐảãạằắẳẵặầấẩẫậẻẽẹềếểễệỉĩịỏõọồốổỗộờớởỡợủũụừứửữựỳỷỹỵ"
            r"ẢÃẠẰẮẲẴẶẦẤẨẪẬẺẼẸỀẾỂỄỆỈĨỊỎÕỌỒỐỔỖỘỜỚỞỠỢỦŨỤỪỨỬỮỰỲỶỸỴ]",
            cleaned,
        )
    )
    if viet_unique >= 2:
        return "vi"

    # Distinctive Latin stopwords / diacritics for short transcripts.
    tokens = re.findall(r"[a-z]+", fold_text(cleaned))
    if len(tokens) >= 3:
        scores: dict[str, int] = {}
        for lang_code, stops in LATIN_STOPWORDS.items():
            scores[lang_code] = sum(1 for tok in tokens if tok in stops)
        if re.search(r"[äöüßÄÖÜ]", cleaned):
            scores["de"] = scores.get("de", 0) + 2
        if re.search(r"[ñÑ¿¡]", cleaned):
            scores["es"] = scores.get("es", 0) + 2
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
    *,
    seed_key: str = "",
    max_queries: int = MAX_QUERIES_PER_PLATFORM,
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
    knowledge_guard = _is_knowledge_guard_active(constraints)
    safe_taste = sanitize_taste_profile_for_constraints(taste_profile, constraints)
    cap = max(1, int(max_queries))

    if knowledge_guard and not topic and not target:
        return _select_discovery_knowledge_queries(
            platform,
            spoken,
            constraints=constraints,
            seed_key=seed_key,
            max_queries=cap,
        )

    if mode == "similar_only":
        stats = safe_taste.get("deterministic_stats") or {}
        top_topics = list((stats.get("topics") or {}).keys())[:3]
        for tid in top_topics:
            human_topic = tid.replace("-", " ")
            queries.append(human_topic)
        if not queries:
            if knowledge_guard:
                return _select_discovery_knowledge_queries(
                    platform,
                    spoken,
                    constraints=constraints,
                    seed_key=seed_key,
                    max_queries=cap,
                )
            queries.append("educational creator" if not is_cn_platform else "知识 干货 分享")
        return list(dict.fromkeys(q.strip()[:120] for q in queries if q.strip()))[:cap]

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


def compute_channel_engagement_metrics(
    snapshot: dict[str, Any],
    *,
    matched_likes: int | None = None,
) -> dict[str, Any]:
    """Compute follower, median/peak view/like, and consistency signals from a Level-2 snapshot."""
    posts = [p for p in (snapshot.get("posts") or []) if isinstance(p, dict)]
    views = sorted(
        v for p in posts if (v := _safe_nonneg_int(p.get("views"))) is not None and v > 0
    )
    likes = sorted(
        lv for p in posts if (lv := _safe_nonneg_int(p.get("likes"))) is not None and lv > 0
    )
    matched_likes_val = _safe_nonneg_int(matched_likes)
    if matched_likes_val is not None and matched_likes_val <= 0:
        matched_likes_val = None

    followers = _safe_nonneg_int(snapshot.get("followers"))
    total_likes = _safe_nonneg_int(snapshot.get("total_likes"))
    avg_views = int(round(sum(views) / len(views))) if views else None
    median_views = int(round(_percentile(views, 0.5))) if views else None
    p25_views = int(round(_percentile(views, 0.25))) if len(views) >= 3 else None
    median_likes = int(round(_percentile(likes, 0.5))) if likes else None
    p25_likes = int(round(_percentile(likes, 0.25))) if len(likes) >= 3 else None
    max_likes = max(likes) if likes else None
    if matched_likes_val is not None and (max_likes is None or matched_likes_val > max_likes):
        max_likes = matched_likes_val
    viral_100k_count = sum(1 for lv in likes if lv >= DEFAULT_DISCOVERY_MIN_PEAK_LIKES)
    if (
        matched_likes_val is not None
        and matched_likes_val >= DEFAULT_DISCOVERY_MIN_PEAK_LIKES
        and viral_100k_count == 0
    ):
        viral_100k_count = 1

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
        "max_post_likes": max_likes,
        "viral_100k_likes_count": viral_100k_count,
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

    viral_100k = int(metrics.get("viral_100k_likes_count") or 0)
    viral_bonus = 0.0
    if viral_100k >= 5:
        viral_bonus = 1.10
    elif viral_100k >= 3:
        viral_bonus = 0.75
    elif viral_100k >= 2:
        viral_bonus = 0.45
    elif viral_100k == 1:
        viral_bonus = 0.15

    max_total = 5.4 if high_reach else 4.6
    return round(max(-0.5, min(max_total, base + steadiness + viral_bonus)), 4)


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
    seed_key: str = "",
    exclusions: dict[str, Any] | None = None,
    recent_queries_by_platform: dict[str, list[str]] | None = None,
    max_queries_per_platform: int | None = None,
) -> dict[str, list[str]]:
    """Generate diverse native platform search queries (plus AI seed channels for discovery)."""
    safe_taste = sanitize_taste_profile_for_constraints(taste_profile, constraints)
    knowledge_guard = _is_knowledge_guard_active(constraints)
    allowed_langs = resolve_allowed_spoken_languages(constraints)
    is_multilingual_discovery = knowledge_guard or len(allowed_langs) > 1
    cap = (
        max(1, int(max_queries_per_platform))
        if max_queries_per_platform is not None
        else (MAX_DISCOVERY_QUERIES_PER_PLATFORM if knowledge_guard else MAX_QUERIES_PER_PLATFORM)
    )
    fallback = {
        plat: _deterministic_queries_for_platform(
            plat,
            raw_query,
            constraints,
            mode,
            safe_taste,
            seed_key=seed_key,
            max_queries=(min(4, cap) if plat in {"douyin", "bilibili"} else cap),
        )
        for plat in selected_platforms
    }

    if not selected_platforms or not is_recommendation_llm_available(llm_post=llm_post):
        return fallback

    if is_multilingual_discovery:
        planned, _meta = plan_ai_discovery_queries(
            raw_query=raw_query,
            constraints=constraints,
            mode=mode,
            selected_platforms=selected_platforms,
            taste_profile=safe_taste,
            fallback_queries=fallback,
            exclusions=exclusions,
            recent_queries_by_platform=recent_queries_by_platform,
            llm_post=llm_post,
            seed_key=seed_key,
            max_queries_per_platform=cap,
        )
        return planned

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
        "short search queries.\n"
    )
    user_payload = json.dumps(
        {
            "mode": mode,
            "raw_query": raw_query,
            "hard_constraints": constraints,
            "knowledge_only": knowledge_guard,
            "selected_platforms": selected_platforms,
            "taste_profile_text": str(safe_taste.get("profile_text") or "")[:1200],
            "taste_topics": list(
                (safe_taste.get("deterministic_stats") or {}).get("topics", {}).keys()
            )[:6],
        },
        ensure_ascii=False,
    )
    parsed = call_recommendation_llm(
        system_prompt=system_prompt,
        user_payload=user_payload,
        temperature=0.2,
        timeout=45.0,
        llm_post=llm_post,
        context_label="Recommendation query expansion",
    )
    if not parsed:
        return fallback
    result: dict[str, list[str]] = {}
    for plat in selected_platforms:
        raw_list = parsed.get(plat)
        cleaned_list = (
            list(
                dict.fromkeys(
                    str(q).strip()[:120] for q in raw_list if isinstance(q, str) and str(q).strip()
                )
            )[:cap]
            if isinstance(raw_list, list)
            else []
        )
        result[plat] = cleaned_list or fallback[plat]
    return result


def score_preliminary_candidate(
    candidate: dict[str, Any],
    *,
    raw_query: str,
    constraints: dict[str, Any],
    taste_profile: dict[str, Any],
) -> float:
    """Cheap pre-filter score before spending Level 2 deep inspection budget."""
    score = 0.0
    raw_text = " ".join(
        str(candidate.get(k) or "") for k in ("matched_caption", "display_name", "handle")
    )
    text_blob = fold_text(raw_text)
    matched_kind = str(candidate.get("matched_kind") or "unknown")
    fmt = str(constraints.get("format") or "any")
    excludes = set(constraints.get("exclude_traits") or [])
    knowledge_guard = _is_knowledge_guard_active(constraints)
    safe_taste = sanitize_taste_profile_for_constraints(taste_profile, constraints)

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

    if knowledge_guard:
        has_noise = _has_entertainment_noise(raw_text)
        has_know = _has_knowledge_signal(raw_text)
        if has_noise and not has_know:
            score -= 10.0
        elif has_know:
            score += 2.2

    # Overlap with query tokens (Latin + CJK/Hangul/Kana)
    query_terms = [
        tok
        for tok in re.findall(
            r"[a-z0-9]{3,}|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]{2,}",
            fold_text(f"{constraints.get('topic') or ''} {raw_query}"),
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

    # Soft boost from sanitized taste profile topics (never overrides format/exclude penalties)
    stats = safe_taste.get("deterministic_stats") or {}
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
    high_reach = wants_high_reach(raw_query, constraints) or bool(
        _required_min_peak_likes(constraints)
        or _required_min_followers(constraints, candidate.get("platform"))
    )
    author_followers = _safe_nonneg_int(candidate.get("author_followers"))
    matched_likes = _safe_nonneg_int(candidate.get("matched_likes"))
    matched_views = _safe_nonneg_int(candidate.get("matched_views"))

    score += _compute_reach_bonus(
        author_followers,
        matched_views,
        likes=matched_likes,
        high_reach=high_reach,
        max_bonus=3.4 if high_reach else 2.2,
    )

    min_peak_likes = _required_min_peak_likes(constraints)
    if min_peak_likes:
        if matched_likes is not None and matched_likes >= min_peak_likes:
            score += 3.5
        elif (
            matched_likes is not None and matched_likes > 0 and matched_likes < min_peak_likes * 0.1
        ):
            score -= 1.5
        elif (
            matched_likes is None
            and matched_views is not None
            and matched_views >= min_peak_likes * 10
        ):
            # Flat YouTube search omits likes; >=1M views strongly correlate with >=100K likes.
            score += 2.0

    req_followers = _required_min_followers(constraints, candidate.get("platform"))
    if req_followers and author_followers is not None and author_followers > 0:
        if author_followers >= req_followers:
            score += 1.5
        else:
            score -= 12.0

    if candidate.get("_search_strategy") in {"seed_channel", "flagship_seed_channel"}:
        score += 1.2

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
    if not candidates or not is_recommendation_llm_available(llm_post=llm_post):
        return {}
    knowledge_guard = _is_knowledge_guard_active(constraints)
    safe_taste = sanitize_taste_profile_for_constraints(taste_profile, constraints)
    high_reach = wants_high_reach(raw_query, constraints) or bool(
        _required_min_peak_likes(constraints)
        or constraints.get("min_followers")
        or constraints.get("min_followers_by_platform")
    )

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

    knowledge_rule = (
        "5. STRICT KNOWLEDGE-ONLY FILTER: Give score 0..1 to ANY entertainment, dancing, "
        "singing, music cover, lip-sync, comedy skit, prank, reaction, celebrity gossip, "
        "gaming, or casual lifestyle vlog channel. Give 8..10 to authentic high-depth "
        "knowledge-sharing channels (general knowledge, ethics, psychology, Buddhism/"
        "spirituality, science experiments, mechanism explainers, geography, chemistry, "
        "technology) with strong likes/followers.\n"
        if knowledge_guard
        else ""
    )

    system_prompt = (
        "You rerank raw social-media search candidates before deeper inspection.\n"
        "Score each candidate from 0 to 10 based on:\n"
        "1. Cross-lingual semantic fit to the user's request & hard_constraints (e.g. Vietnamese "
        "'triet hoc'/'khoa hoc' matches German 'Philosophie'/'Wissenschaft', Korean '철학'/'과학', "
        "Japanese '哲学'/'科学', Spanish 'filosofía'/'ciencia', Chinese '哲学'/'科普', English "
        "'philosophy'/'science'). Treat all allowed spoken languages (zh, en, de, ko, ja, es, vi) "
        "equally without bias toward Vietnamese.\n"
        "2. Respect hard_constraints strictly (language, format, exclusions, min_peak_likes, "
        "min_followers).\n"
        "3. Always favor established high-quality channels with higher followers, views, and "
        "likes when metrics are available (even more strongly when prefer_high_reach is true).\n"
        "4. Use taste_profile_text only as a gentle secondary preference.\n"
        + knowledge_rule
        + 'Return valid JSON ONLY: {"rankings": [{"idx": 0, "score": 8.5}, ...]}.'
    )
    user_payload = json.dumps(
        {
            "mode": mode,
            "raw_query": raw_query[:600],
            "hard_constraints": constraints,
            "knowledge_only": knowledge_guard,
            "prefer_high_reach": high_reach,
            "taste_profile_text": str(safe_taste.get("profile_text") or "")[:800],
            "candidates": compact_items,
        },
        ensure_ascii=False,
    )
    parsed = call_recommendation_llm(
        system_prompt=system_prompt,
        user_payload=user_payload,
        temperature=0,
        timeout=45.0,
        llm_post=llm_post,
        context_label="Preliminary LLM rerank",
    )
    if not parsed:
        return {}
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
    # Pre-skip search candidates whose search-reported follower count is confirmed far below floor
    # (keep unknown/0 follower counts so platforms omitting search followers still get checked).
    filtered_candidates: list[dict[str, Any]] = []
    for cand in raw_candidates:
        req_followers = _required_min_followers(constraints, cand.get("platform"))
        cand_fol = _safe_nonneg_int(cand.get("author_followers"))
        if (
            req_followers
            and cand_fol is not None
            and cand_fol > 0
            and cand_fol < int(req_followers * 0.85)
        ):
            continue
        filtered_candidates.append(cand)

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
        for idx, c in enumerate(filtered_candidates)
    ]
    det_scored.sort(key=lambda item: (-item[0], item[1]))

    # Build a platform- and language-balanced shortlist for 1 LLM batch call.
    shortlist_cap = max(MAX_LLM_PRELIM_CANDIDATES, limit + 16)
    shortlist_entries: list[tuple[float, int, dict[str, Any]]] = []
    seen_shortlist: set[str] = set()
    by_plat_lang_det: dict[tuple[str, str], list[tuple[float, int, dict[str, Any]]]] = {}
    by_plat_det: dict[str, list[tuple[float, int, dict[str, Any]]]] = {}
    for entry in det_scored:
        plat_k = str(entry[2].get("platform") or "")
        lang_k = str(entry[2].get("_search_lang") or "")
        by_plat_det.setdefault(plat_k, []).append(entry)
        if lang_k:
            by_plat_lang_det.setdefault((plat_k, lang_k), []).append(entry)

    # First guarantee top-2 per (platform, search_lang) so EN doesn't crowd out DE/KO/JA/ES.
    for bucket_entries in by_plat_lang_det.values():
        for entry in bucket_entries[:2]:
            if len(shortlist_entries) >= shortlist_cap:
                break
            key = normalize_account_url(entry[2].get("profile_url"))
            if key not in seen_shortlist:
                seen_shortlist.add(key)
                shortlist_entries.append(entry)

    per_plat_quota = max(1, shortlist_cap // max(1, len(by_plat_det)))
    for plat_entries in by_plat_det.values():
        for entry in plat_entries[:per_plat_quota]:
            if len(shortlist_entries) >= shortlist_cap:
                break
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

    # Preserve both platform and language diversity before filling remaining deep-eval slots.
    selected: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    by_platform: dict[str, list[tuple[float, float | None, int, dict[str, Any]]]] = {}
    by_plat_lang: dict[tuple[str, str], list[tuple[float, float | None, int, dict[str, Any]]]] = {}
    for entry in scored:
        plat_k = str(entry[3].get("platform") or "")
        lang_k = str(entry[3].get("_search_lang") or "")
        by_platform.setdefault(plat_k, []).append(entry)
        if lang_k:
            by_plat_lang.setdefault((plat_k, lang_k), []).append(entry)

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

    for bucket_items in by_plat_lang.values():
        if len(selected) >= limit:
            break
        _, first_llm, _, first = bucket_items[0]
        if first_llm is not None and first_llm < 4.0:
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
    *,
    matched_likes: int | None = None,
    require_verified_quality_metrics: bool = False,
) -> dict[str, Any]:
    """Verify hard constraints transparently using Level 2 evidence.

    Rules:
    - Direct contradiction with observed evidence -> passed=False (hard fail).
    - Missing evidence (e.g., empty region on YouTube/Bilibili, missing transcripts) ->
      NEVER marked verified; field added to unverified_fields and status='partial_unverified'.
    - When require_verified_quality_metrics=True (scheduled Discovery), missing likes/followers
      evidence fails hard instead of passing as partial_unverified.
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

    # 1. Spoken language & instruction language (single or multi-language allowlist)
    req_spoken = constraints.get("spoken_language")
    req_instr = constraints.get("instruction_language")
    raw_spoken_list = constraints.get("spoken_languages")
    allowed_spoken_list = [
        str(c).strip().lower()
        for c in (raw_spoken_list if isinstance(raw_spoken_list, (list, tuple)) else [])
        if str(c).strip()
    ]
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
    elif allowed_spoken_list:
        allowed_set = set(allowed_spoken_list)
        if detected_spoken_langs:
            matched_langs = sorted(set(detected_spoken_langs) & allowed_set)
            if matched_langs:
                verified_notes.append(
                    f"Ngôn ngữ nói khớp {','.join(matched_langs)} (qua transcript/ASR)"
                )
            else:
                fail_reasons.append(
                    f"spoken_language_mismatch:expected={'|'.join(allowed_spoken_list)},"
                    f"observed={','.join(sorted(set(detected_spoken_langs)))}"
                )
        else:
            asmt_langs = [
                str(c).strip().lower()
                for c in (assessment.get("language") or [])
                if str(c).strip() and str(c).strip().lower() != "unknown"
            ]
            fallback_lang = detect_text_language(combined_text_raw)
            observed_text_langs = list(
                dict.fromkeys([*asmt_langs, *([fallback_lang] if fallback_lang else [])])
            )
            matched_text = [lang for lang in observed_text_langs if lang in allowed_set]
            if matched_text:
                verified_notes.append(f"Ngôn ngữ nội dung khớp {','.join(matched_text)}")
            elif observed_text_langs:
                fail_reasons.append(
                    f"spoken_language_mismatch:expected={'|'.join(allowed_spoken_list)},"
                    f"observed={','.join(observed_text_langs)}"
                )
            elif not (
                bool(constraints.get("knowledge_only"))
                and set(DEFAULT_DISCOVERY_SPOKEN_LANGUAGES).issubset(allowed_set)
            ):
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

    # 6. Knowledge-only & anti-entertainment gate (blocks dance, singing, comedy, gaming, vlogs)
    if _is_knowledge_guard_active(constraints):
        topics = [
            str(t).strip().lower() for t in (assessment.get("topics") or []) if str(t).strip()
        ]
        blocked_topics = [t for t in topics if is_blocked_entertainment_topic(t)]
        knowledge_topics = [t for t in topics if is_knowledge_topic(t)]
        primary_topic = topics[0] if topics else ""
        ent_failed = False

        if primary_topic and is_blocked_entertainment_topic(primary_topic):
            fail_reasons.append(f"excluded_entertainment_topic:{primary_topic}")
            ent_failed = True
        elif topics and len(blocked_topics) / len(topics) >= 0.5:
            fail_reasons.append(f"excluded_entertainment_topic:{','.join(blocked_topics[:2])}")
            ent_failed = True

        identity_text = "\n".join(
            part
            for part in (
                str(snapshot.get("display_name") or ""),
                str(snapshot.get("handle") or ""),
                str(snapshot.get("bio") or ""),
                str(assessment.get("style_summary") or ""),
            )
            if part.strip()
        )
        if not ent_failed and _has_entertainment_noise(identity_text):
            if not knowledge_topics or not _has_knowledge_signal(identity_text):
                fail_reasons.append("excluded_entertainment_content:profile")
                ent_failed = True

        if not ent_failed:
            captioned_posts = [
                str(p.get("caption") or "").strip()
                for p in posts
                if str(p.get("caption") or "").strip()
            ]
            if captioned_posts:
                noisy_posts = sum(
                    1
                    for cap in captioned_posts
                    if _has_entertainment_noise(cap) and not _has_knowledge_signal(cap)
                )
                noisy_ratio = noisy_posts / len(captioned_posts)
                strong_primary_knowledge = bool(primary_topic and is_knowledge_topic(primary_topic))
                if noisy_posts >= 2 and (
                    noisy_ratio >= 0.65 or (noisy_ratio >= 0.40 and not strong_primary_knowledge)
                ):
                    fail_reasons.append("excluded_entertainment_content:posts")
                    ent_failed = True

        if not ent_failed and bool(constraints.get("knowledge_only")):
            has_knowledge_evidence = bool(knowledge_topics) or (
                not topics and _has_knowledge_signal(combined_text_raw)
            )
            if not has_knowledge_evidence:
                fail_reasons.append("not_knowledge_channel")
                ent_failed = True

        if not ent_failed:
            verified_notes.append("Kênh chia sẻ kiến thức (đã chặn giải trí/nhảy/hát)")

    # 7. Minimum peak video likes threshold (e.g. >= 100K likes on at least 1 video)
    min_peak_likes = _required_min_peak_likes(constraints)
    if min_peak_likes:
        metrics = compute_channel_engagement_metrics(snapshot, matched_likes=matched_likes)
        max_likes = metrics.get("max_post_likes")
        viral_count = sum(
            1
            for p in posts
            if (lv := _safe_nonneg_int(p.get("likes"))) is not None and lv >= min_peak_likes
        )
        matched_likes_val = _safe_nonneg_int(matched_likes)
        if (
            matched_likes_val is not None
            and matched_likes_val >= min_peak_likes
            and viral_count == 0
        ):
            viral_count = 1
        min_viral = max(
            1,
            _safe_nonneg_int(constraints.get("min_viral_videos"))
            or DEFAULT_DISCOVERY_MIN_VIRAL_VIDEOS,
        )
        if max_likes is not None:
            if max_likes >= min_peak_likes and viral_count >= min_viral:
                peak_str = _format_compact_count(max_likes) or str(max_likes)
                req_str = _format_compact_count(min_peak_likes) or str(min_peak_likes)
                verified_notes.append(
                    f"Có {viral_count} video ≥{req_str} tim (đỉnh {peak_str} tim)"
                )
            else:
                fail_reasons.append(
                    f"peak_likes_below_threshold:max={max_likes},required={min_peak_likes}"
                )
        elif require_verified_quality_metrics:
            fail_reasons.append(f"peak_likes_unverified:required={min_peak_likes}")
        else:
            unverified_fields.append("min_peak_likes")

    # 8. Minimum follower threshold (explicit or platform-adaptive)
    req_followers = _required_min_followers(constraints, snapshot.get("platform"))
    if req_followers:
        followers_val = _safe_nonneg_int(snapshot.get("followers"))
        if followers_val is not None and followers_val > 0:
            if followers_val >= req_followers:
                f_str = _format_compact_count(followers_val) or str(followers_val)
                req_f_str = _format_compact_count(req_followers) or str(req_followers)
                verified_notes.append(f"Follower đạt ngưỡng ({f_str} ≥ {req_f_str})")
            else:
                fail_reasons.append(
                    f"followers_below_threshold:observed={followers_val},required={req_followers}"
                )
        elif require_verified_quality_metrics:
            fail_reasons.append(f"followers_unverified:required={req_followers}")
        else:
            unverified_fields.append("min_followers")

    # 9. Minimum P2 engagement consistency & organic floor (consistency_stability > threshold / 100)
    req_p2 = _required_min_p2_consistency(constraints)
    observed_p2: float | None = None
    if req_p2 is not None:
        from feedcrawler.intelligence.account_scoring import score_account_snapshot

        aqs_eval = score_account_snapshot(snapshot, assessment)
        aqs_metrics = aqs_eval.get("metrics") or {}
        aqs_pillars = aqs_eval.get("pillars") or {}
        organic_cnt = int(aqs_metrics.get("organic_posts_count") or 0)
        has_p2_evidence = aqs_metrics.get("like_p25_p50") is not None
        if has_p2_evidence:
            observed_p2 = float(aqs_pillars.get("consistency_stability") or 0.0)
            if observed_p2 > req_p2:
                verified_notes.append(
                    f"Đồng đều tương tác P2 đạt {observed_p2:.0f}/100 (>{req_p2:g})"
                )
            else:
                fail_reasons.append(
                    f"p2_consistency_below_threshold:observed={observed_p2:.1f},required_gt={req_p2:g}"
                )
        elif require_verified_quality_metrics:
            fail_reasons.append(
                f"p2_consistency_unverified:organic_posts={organic_cnt},required_gt={req_p2:g}"
            )
        else:
            unverified_fields.append("min_p2_consistency")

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
        "p2_consistency_stability": observed_p2,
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
    matched_likes: int | None = None,
) -> tuple[float, list[str]]:
    """Score a candidate that ALREADY passed hard constraints using query fit + taste profile."""
    score = 0.0
    reasons: list[str] = []
    safe_taste = sanitize_taste_profile_for_constraints(taste_profile, constraints)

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
    stats = safe_taste.get("deterministic_stats") or {}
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

    # 4. Channel quality signal: followers + steady views/likes + peak viral likes + 5-pillar AQS
    high_reach = wants_high_reach(raw_query, constraints) or bool(
        _required_min_peak_likes(constraints)
        or _required_min_followers(constraints, snapshot.get("platform"))
    )
    metrics = compute_channel_engagement_metrics(snapshot, matched_likes=matched_likes)
    score += _compute_channel_quality_bonus(metrics, high_reach=high_reach)

    from feedcrawler.intelligence.account_scoring import score_account_snapshot

    aqs_eval = score_account_snapshot(snapshot, assessment)
    aqs_val = float(aqs_eval.get("account_quality_score") or 60.0)
    aqs_flags = list(aqs_eval.get("flags") or [])
    aqs_tier = str(aqs_eval.get("tier") or "P")
    # Bounded 5-pillar adjustment: rewards consistent, correlated, value-rich channels
    # and penalizes zombie followers, dead comments, or suspected paid boosts.
    aqs_bonus = max(-1.5, min(1.5, (aqs_val - 55.0) / 25.0))
    severe_penalty = sum(
        0.55
        for fl in aqs_flags
        if fl in {"zombie_follower", "dead_comments", "suspected_paid_boost"}
    )
    score += round(aqs_bonus - min(1.5, severe_penalty), 4)
    if aqs_tier in {"S", "A"} and not severe_penalty:
        reasons.append(f"tương tác đồng đều & sâu (Tier {aqs_tier} · {aqs_val:.0f}/100)")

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
    if not survivors or not is_recommendation_llm_available(llm_post=llm_post):
        return {}
    knowledge_guard = _is_knowledge_guard_active(constraints)
    safe_taste = sanitize_taste_profile_for_constraints(taste_profile, constraints)
    high_reach = wants_high_reach(raw_query, constraints) or bool(
        _required_min_peak_likes(constraints)
        or constraints.get("min_followers")
        or constraints.get("min_followers_by_platform")
    )

    compact_survivors: list[dict[str, Any]] = []
    for idx, item in enumerate(survivors):
        snap = item["snapshot"]
        asmt = item["assessment"]
        sc = item.get("search_candidate") or {}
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
        metrics = compute_channel_engagement_metrics(
            snap, matched_likes=_safe_nonneg_int(sc.get("matched_likes"))
        )
        from feedcrawler.intelligence.account_scoring import score_account_snapshot

        aqs_eval = score_account_snapshot(snap, asmt)
        aqs_m = aqs_eval.get("metrics") or {}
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
                "max_post_likes": metrics.get("max_post_likes"),
                "viral_100k_likes_count": metrics.get("viral_100k_likes_count"),
                "view_consistency": metrics.get("view_consistency"),
                "like_consistency": metrics.get("like_consistency"),
                "account_quality_score": aqs_eval.get("account_quality_score"),
                "account_tier": aqs_eval.get("tier"),
                "p2_consistency_stability": (aqs_eval.get("pillars") or {}).get(
                    "consistency_stability"
                ),
                "med_comment_to_like": aqs_m.get("med_comment_to_like"),
                "med_save_to_like": aqs_m.get("med_save_to_like"),
                "spearman_like_comment": aqs_m.get("spearman_like_comment"),
                "account_flags": aqs_eval.get("flags") or [],
                "topics": list(asmt.get("topics") or [])[:6],
                "creator_type": asmt.get("creator_type"),
                "style_summary": str(asmt.get("style_summary") or "")[:240],
                "sample_captions": sample_captions,
                "sample_transcripts": sample_transcripts,
            }
        )

    knowledge_judge_instructions = (
        "- is_knowledge_channel: boolean — true ONLY if this channel genuinely teaches, "
        "explains, analyzes, or shares meaningful knowledge/wisdom (e.g., general knowledge, "
        "ethics, psychology, Buddhism/spirituality, science experiments, mechanism explainers, "
        "geography, chemistry, technology, history, philosophy, health/science education).\n"
        "- is_entertainment_or_performance: boolean — true if this channel is primarily "
        "entertainment, dancing, singing, song covers, karaoke, lip-sync, music-only clips, "
        "comedy skits, pranks, reactions, celebrity drama, gaming, or casual lifestyle/flex "
        "vlogs.\n"
        "STRICT KNOWLEDGE-ONLY MODE: Whenever is_entertainment_or_performance is true OR "
        "is_knowledge_channel is false, you MUST set topic_match='off_topic' and "
        "relevance_score <= 2.0 (even in similar_only mode).\n"
        if knowledge_guard
        else (
            "In mode='similar_only', score alignment with taste_profile_text and never mark "
            "'off_topic'.\n"
        )
    )

    system_prompt = (
        "You evaluate deeply-inspected social media channels against a user's search request.\n"
        "For each channel, judge:\n"
        "- topic_match: 'strong' (clearly about one of the requested topics/needs), 'partial' "
        "(somewhat related or occasional overlap), or 'off_topic' (unrelated content such as "
        "personal diary/pets/dance/singing when user asked for knowledge/science/philosophy/AI).\n"
        "- relevance_score: number from 0 to 10 reflecting overall topic fit + content quality, "
        "always favoring established channels with higher followers, multiple >=100K-like videos "
        "(viral_100k_likes_count / max_post_likes), and steady/consistent median_post_views and "
        "median_post_likes (higher view_consistency/like_consistency) over tiny or one-hit-wonder "
        "accounts (even more strongly when prefer_high_reach is true).\n"
        "- vi_reason: 1 concise Vietnamese sentence (max 150 chars) explaining why this channel "
        "fits or misses the user's request.\n"
        + knowledge_judge_instructions
        + 'Return valid JSON ONLY: {"judgments": [{"idx": 0, "topic_match": "strong", '
        '"is_knowledge_channel": true, "is_entertainment_or_performance": false, '
        '"relevance_score": 8.5, "vi_reason": "..."}]}.'
    )
    user_payload = json.dumps(
        {
            "mode": mode,
            "raw_query": raw_query[:600],
            "hard_constraints": constraints,
            "knowledge_only": knowledge_guard,
            "prefer_high_reach": high_reach,
            "taste_profile_text": str(safe_taste.get("profile_text") or "")[:800],
            "candidates": compact_survivors,
        },
        ensure_ascii=False,
    )
    parsed = call_recommendation_llm(
        system_prompt=system_prompt,
        user_payload=user_payload,
        temperature=0,
        timeout=45.0,
        llm_post=llm_post,
        context_label="Verified candidate LLM judge",
    )
    if not parsed:
        return {}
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
            raw_is_know = row.get("is_knowledge_channel")
            raw_is_ent = row.get("is_entertainment_or_performance")
            judgments[idx] = {
                "topic_match": tmatch,
                "relevance_score": round(max(0.0, min(10.0, float(rel))), 3),
                "is_knowledge_channel": raw_is_know if isinstance(raw_is_know, bool) else None,
                "is_entertainment_or_performance": (
                    raw_is_ent if isinstance(raw_is_ent, bool) else None
                ),
                "vi_reason": re.sub(r"\s+", " ", str(row.get("vi_reason") or "")).strip()[:180],
            }
    return judgments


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
    knowledge_guard = _is_knowledge_guard_active(constraints)
    enforce_topic_drop = knowledge_guard or (
        mode != "similar_only"
        and bool((raw_query or "").strip() or (constraints.get("topic") or "").strip())
    )

    survivors: list[dict[str, Any]] = []
    for idx, item in enumerate(passed_items):
        judgment = judgments.get(idx)
        if judgment:
            if knowledge_guard and (
                judgment.get("is_entertainment_or_performance") is True
                or judgment.get("is_knowledge_channel") is False
            ):
                continue
            if (
                enforce_topic_drop
                and judgment.get("topic_match") == "off_topic"
                and float(judgment.get("relevance_score", 0.0)) <= (4.0 if knowledge_guard else 3.0)
            ):
                continue

        matched_likes = _safe_nonneg_int((item.get("search_candidate") or {}).get("matched_likes"))
        fit_score, taste_reasons = score_verified_candidate(
            constraints=constraints,
            raw_query=raw_query,
            snapshot=item["snapshot"],
            assessment=item["assessment"],
            taste_profile=taste_profile,
            matched_likes=matched_likes,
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
        metrics = compute_channel_engagement_metrics(item["snapshot"], matched_likes=matched_likes)
        from feedcrawler.intelligence.account_scoring import score_account_snapshot

        aqs_eval = score_account_snapshot(item["snapshot"], item["assessment"])
        aqs_pillars = aqs_eval.get("pillars") or {}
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
            "max_post_likes": metrics.get("max_post_likes"),
            "viral_100k_likes_count": metrics.get("viral_100k_likes_count"),
            "view_consistency": metrics.get("view_consistency"),
            "like_consistency": metrics.get("like_consistency"),
            "steady_views": metrics.get("steady_views"),
            "steady_likes": metrics.get("steady_likes"),
            "p2_consistency_stability": aqs_pillars.get("consistency_stability"),
            "account_quality_score": aqs_eval.get("account_quality_score"),
            "account_tier": aqs_eval.get("tier"),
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
    peak_likes = item.get("max_post_likes")
    peak_str = _format_compact_count(peak_likes)
    viral_100k = int(item.get("viral_100k_likes_count") or 0)
    if f_str:
        reach_parts.append(f"{f_str} follow")
    if peak_str and peak_likes and peak_likes >= DEFAULT_DISCOVERY_MIN_PEAK_LIKES:
        viral_tag = f" ({viral_100k} bài ≥100K)" if viral_100k >= 2 else " (≥100K)"
        reach_parts.append(f"đỉnh {peak_str} tim{viral_tag}")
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
    constraints, raw_query, strict_quality_metrics = apply_discovery_quality_policy(req)
    selected_platforms = list(req.get("selected_platforms") or [])
    taste_profile = sanitize_taste_profile_for_constraints(
        dict(req.get("taste_profile") or {}), constraints
    )
    exclusions = ExclusionFilter(req.get("exclusions"))
    raw_max_results = _safe_nonneg_int(req.get("max_results"))
    max_results = (
        max(1, min(20, raw_max_results))
        if raw_max_results is not None and raw_max_results > 0
        else MAX_FINAL_RECOMMENDATIONS
    )
    has_strict_quality_gates = bool(
        strict_quality_metrics
        or _required_min_peak_likes(constraints)
        or constraints.get("min_followers")
        or constraints.get("min_followers_by_platform")
        or _required_min_p2_consistency(constraints)
        or _is_knowledge_guard_active(constraints)
    )
    if has_strict_quality_gates:
        deep_budget = min(24, max(MAX_STRICT_DISCOVERY_DEEP_CANDIDATES, max_results * 3))
    else:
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
    failed_entertainment_or_topic = 0
    failed_peak_likes = 0
    failed_followers = 0
    failed_p2_consistency = 0

    try:
        # 1. Expand diverse native search queries + AI seed channels per platform.
        queries_per_platform = (
            MAX_DISCOVERY_QUERIES_PER_PLATFORM
            if strict_quality_metrics
            else MAX_QUERIES_PER_PLATFORM
        )
        recent_queries = (
            load_recent_discovery_queries(platforms=selected_platforms)
            if strict_quality_metrics and llm_post is None
            else {}
        )
        query_meta_by_platform: dict[str, list[dict[str, str]]] = {}
        if strict_quality_metrics and is_recommendation_llm_available(llm_post=llm_post):
            fallback_map = {
                plat: _deterministic_queries_for_platform(
                    plat,
                    raw_query,
                    constraints,
                    mode,
                    taste_profile,
                    seed_key=request_id,
                    max_queries=(
                        min(4, queries_per_platform)
                        if plat in {"douyin", "bilibili"}
                        else queries_per_platform
                    ),
                )
                for plat in selected_platforms
            }
            queries_by_platform, query_meta_by_platform = plan_ai_discovery_queries(
                raw_query=raw_query,
                constraints=constraints,
                mode=mode,
                selected_platforms=selected_platforms,
                taste_profile=taste_profile,
                fallback_queries=fallback_map,
                exclusions=req.get("exclusions"),
                recent_queries_by_platform=recent_queries,
                llm_post=llm_post,
                seed_key=request_id,
                max_queries_per_platform=queries_per_platform,
            )
        else:
            queries_by_platform = expand_search_queries(
                raw_query=raw_query,
                constraints=constraints,
                mode=mode,
                selected_platforms=selected_platforms,
                taste_profile=taste_profile,
                llm_post=llm_post,
                seed_key=request_id,
                exclusions=req.get("exclusions"),
                recent_queries_by_platform=recent_queries,
                max_queries_per_platform=queries_per_platform,
            )
        if strict_quality_metrics and llm_post is None:
            record_discovery_queries(
                queries_by_platform,
                query_meta_by_platform=query_meta_by_platform,
            )

        # 2. Search platforms & apply Method A exclusion + deduplication.
        deduped_raw: dict[str, dict[str, Any]] = {}

        def _run_search_wave(
            wave_queries: dict[str, list[str]],
            *,
            per_plat_cap: int,
            wave_meta: dict[str, list[dict[str, str]]] | None = None,
        ) -> list[dict[str, Any]]:
            nonlocal scanned_count, excluded_existing
            wave_new: list[dict[str, Any]] = []
            meta_lookup = wave_meta or {}
            for platform in selected_platforms:
                plat_queries = (wave_queries.get(platform) or [])[:per_plat_cap]
                plat_meta = meta_lookup.get(platform) or []
                for q_idx, keyword in enumerate(plat_queries):
                    q_meta = (
                        plat_meta[q_idx]
                        if q_idx < len(plat_meta) and isinstance(plat_meta[q_idx], dict)
                        else {}
                    )
                    search_lang = (
                        str(q_meta.get("lang") or "").strip().lower()
                        or detect_text_language(keyword)
                        or ("zh" if platform in {"douyin", "bilibili"} else "")
                    )
                    search_strategy = str(q_meta.get("strategy") or "").strip().lower()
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
                            entry = {
                                **item,
                                "platform": platform,
                                "_search_lang": search_lang,
                                "_search_strategy": search_strategy,
                            }
                            deduped_raw[key] = entry
                            wave_new.append(entry)
                _heartbeat()
            return wave_new

        _run_search_wave(
            queries_by_platform,
            per_plat_cap=queries_per_platform,
            wave_meta=query_meta_by_platform,
        )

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

        def _deep_eval_pool(pool: list[dict[str, Any]]) -> None:
            nonlocal excluded_existing, deep_errors, failed_hard, failed_entertainment_or_topic
            nonlocal failed_peak_likes, failed_followers, failed_p2_consistency
            for cand in pool:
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
                verification = verify_candidate_constraints(
                    constraints,
                    snapshot,
                    assessment,
                    matched_likes=_safe_nonneg_int(cand.get("matched_likes")),
                    require_verified_quality_metrics=strict_quality_metrics,
                )
                if not verification["passed"]:
                    failed_hard += 1
                    reasons_list = list(verification.get("fail_reasons") or [])
                    if any(
                        r.startswith(("excluded_entertainment", "not_knowledge_channel"))
                        for r in reasons_list
                    ):
                        failed_entertainment_or_topic += 1
                    if any(r.startswith("peak_likes_") for r in reasons_list):
                        failed_peak_likes += 1
                    if any(r.startswith("followers_") for r in reasons_list):
                        failed_followers += 1
                    if any(r.startswith("p2_consistency_") for r in reasons_list):
                        failed_p2_consistency += 1
                evaluated.append(
                    {
                        "search_candidate": cand,
                        "snapshot": snapshot,
                        "assessment": assessment,
                        "verification": verification,
                    }
                )

        _deep_eval_pool(deep_pool)

        # 4b. Adaptive Wave-2 AI Pivot when strict discovery yields too few passing channels.
        wave2_triggered = False
        wave2_queries_by_platform: dict[str, list[str]] = {}
        wave1_passed = sum(1 for e in evaluated if e["verification"].get("passed"))
        if (
            strict_quality_metrics
            and wave1_passed < min(3, max_results)
            and is_recommendation_llm_available(llm_post=llm_post)
        ):
            evaluated_handles = [
                str(e["snapshot"].get("handle") or e["snapshot"].get("display_name") or "").strip()
                for e in evaluated
                if str(
                    e["snapshot"].get("handle") or e["snapshot"].get("display_name") or ""
                ).strip()
            ]
            wave2_queries_by_platform, wave2_meta = plan_wave2_pivot_queries(
                raw_query=raw_query,
                constraints=constraints,
                selected_platforms=selected_platforms,
                tried_queries_by_platform=queries_by_platform,
                evaluated_handles=evaluated_handles,
                failure_stats={
                    "deep_evaluated": len(evaluated),
                    "passed": wave1_passed,
                    "failed_peak_likes": failed_peak_likes,
                    "failed_followers": failed_followers,
                    "failed_p2_consistency": failed_p2_consistency,
                    "failed_entertainment_or_topic": failed_entertainment_or_topic,
                },
                exclusions=req.get("exclusions"),
                llm_post=llm_post,
                seed_key=request_id,
            )
            if wave2_queries_by_platform:
                wave2_triggered = True
                if llm_post is None:
                    record_discovery_queries(
                        wave2_queries_by_platform,
                        query_meta_by_platform=wave2_meta,
                    )
                wave2_new = _run_search_wave(
                    wave2_queries_by_platform,
                    per_plat_cap=3,
                    wave_meta=wave2_meta,
                )
                if wave2_new:
                    wave2_budget = min(12, max(6, max_results))
                    wave2_pool = select_candidates_for_deep_eval(
                        wave2_new,
                        raw_query=raw_query,
                        constraints=constraints,
                        taste_profile=taste_profile,
                        limit=wave2_budget,
                        mode=mode,
                        llm_post=llm_post,
                    )
                    _deep_eval_pool(wave2_pool)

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
                        "max_post_likes": item.get("max_post_likes"),
                        "viral_100k_likes_count": item.get("viral_100k_likes_count"),
                        "view_consistency": item.get("view_consistency"),
                        "like_consistency": item.get("like_consistency"),
                        "p2_consistency_stability": item.get("p2_consistency_stability"),
                        "account_quality_score": item.get("account_quality_score"),
                        "account_tier": item.get("account_tier"),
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
            "failed_entertainment_or_topic": failed_entertainment_or_topic,
            "failed_peak_likes": failed_peak_likes,
            "failed_followers": failed_followers,
            "failed_p2_consistency": failed_p2_consistency,
            "failed_topic_relevance": failed_topic_relevance,
            "returned_candidates": len(finish_candidates),
            "queries_by_platform": queries_by_platform,
            "wave2_triggered": wave2_triggered,
            "wave2_queries_by_platform": wave2_queries_by_platform,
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

        raw_selected_platforms = req.get("selected_platforms")
        constraints_platforms: list[str] = []
        if isinstance(raw_selected_platforms, list):
            constraints_platforms = [
                str(p).strip().lower() for p in raw_selected_platforms if str(p).strip()
            ]
        elif isinstance(req.get("constraints"), dict):
            constraints_platforms = [
                str(p).strip().lower() for p in (req["constraints"].get("platforms") or [])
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
