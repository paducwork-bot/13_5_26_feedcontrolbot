export type RecommendationPlatform = "tiktok" | "youtube" | "douyin" | "bilibili";
export type LocationScope = "creator_location" | "content_location";
export type FormatConstraint = "video" | "image_album" | "any";
export type RecommendationMode = "query_with_taste" | "similar_only";
export type VerificationStatus = "verified" | "partial_unverified";
export type CandidateUserAction = "pending" | "enqueued" | "dismissed";

export type ParsedConstraints = {
  topic: string | null;
  spoken_language: string | null;
  spoken_languages?: string[] | null;
  low_weight_languages?: string[] | null;
  instruction_language: string | null;
  target_language: string | null;
  location: string | null;
  location_scope: LocationScope | null;
  format: FormatConstraint;
  exclude_traits: string[];
  style_notes: string | null;
  knowledge_only?: boolean;
  min_peak_likes?: number | null;
  min_followers?: number | null;
  min_followers_by_platform?: Partial<Record<RecommendationPlatform, number>> | null;
  min_p2_consistency?: number | null;
  unresolved_details?: Record<string, string>;
};

export type ParseRecommendationResult = {
  constraints: ParsedConstraints;
  unresolved_fields: string[];
  selected_platforms: RecommendationPlatform[];
};

export const ALL_PLATFORMS: RecommendationPlatform[] = ["tiktok", "youtube", "douyin", "bilibili"];
export const PLATFORM_LABELS: Record<RecommendationPlatform, string> = {
  tiktok: "TikTok",
  youtube: "YouTube",
  douyin: "Douyin",
  bilibili: "Bilibili",
};
export const PLATFORM_CODES: Record<RecommendationPlatform, string> = {
  tiktok: "tt",
  youtube: "yt",
  douyin: "dy",
  bilibili: "bl",
};
export const CODE_TO_PLATFORM: Record<string, RecommendationPlatform> = {
  tt: "tiktok",
  yt: "youtube",
  dy: "douyin",
  bl: "bilibili",
};

export const LANGUAGE_LABELS: Record<string, string> = {
  vi: "Tiếng Việt (vi)",
  en: "Tiếng Anh (en)",
  de: "Tiếng Đức (de)",
  zh: "Tiếng Trung (zh)",
  ja: "Tiếng Nhật (ja)",
  ko: "Tiếng Hàn (ko)",
  fr: "Tiếng Pháp (fr)",
  es: "Tiếng Tây Ban Nha (es)",
  th: "Tiếng Thái (th)",
  id: "Tiếng Indonesia (id)",
  ru: "Tiếng Nga (ru)",
  it: "Tiếng Ý (it)",
  pt: "Tiếng Bồ Đào Nha (pt)",
  ar: "Tiếng Ả Rập (ar)",
};

export const LANGUAGE_ALIASES: Array<{ code: string; patterns: string[] }> = [
  {
    code: "zh",
    patterns: [
      "tieng trung quoc",
      "tieng trung",
      "tieng hoa",
      "tieng pho thong",
      "hoa ngu",
      "trung ngu",
      "mandarin",
      "chinese",
      "putonghua",
      "中文",
      "汉语",
      "普通话",
      "zh",
    ],
  },
  {
    code: "en",
    patterns: ["tieng anh", "anh van", "anh ngu", "english", "eng", "en"],
  },
  {
    code: "de",
    patterns: ["tieng duc", "duc ngu", "german", "deutsch", "de"],
  },
  {
    code: "vi",
    patterns: ["tieng viet", "viet ngu", "vietnamese", "vi"],
  },
  {
    code: "ja",
    patterns: ["tieng nhat", "nhat ngu", "japanese", "nihongo", "日本語", "ja"],
  },
  {
    code: "ko",
    patterns: ["tieng han quoc", "tieng han", "han ngu", "korean", "한국어", "ko"],
  },
  {
    code: "fr",
    patterns: ["tieng phap", "phap ngu", "french", "francais", "fr"],
  },
  {
    code: "es",
    patterns: ["tieng tay ban nha", "tay ban nha", "spanish", "espanol", "es"],
  },
  {
    code: "th",
    patterns: ["tieng thai", "thai lan", "thai", "th"],
  },
  {
    code: "id",
    patterns: ["tieng indonesia", "tieng indo", "indonesian", "bahasa", "id"],
  },
  {
    code: "ru",
    patterns: ["tieng nga", "russian", "ru"],
  },
  {
    code: "it",
    patterns: ["tieng y", "italian", "it"],
  },
  {
    code: "pt",
    patterns: ["tieng bo dao nha", "portuguese", "pt"],
  },
  {
    code: "ar",
    patterns: ["tieng a rap", "arabic", "ar"],
  },
];

export const EXCLUDE_TRAIT_LABELS: Record<string, string> = {
  no_slideshow: "Không ảnh/slideshow",
  no_dubbing: "Không lồng tiếng/giọng AI",
  no_hard_sell: "Không bán hàng/quảng cáo",
  no_reup: "Không reup/tổng hợp faceless",
  no_music_only: "Không chỉ ghép nhạc (phải có lời nói)",
  no_shorts: "Không video ngắn (shorts)",
  no_long_video: "Không video quá dài",
  no_entertainment: "Không giải trí / nhảy / hát / hài nhảm",
};

export const EXCLUDE_TRAIT_RULES: Array<{ trait: string; patterns: RegExp[] }> = [
  {
    trait: "no_slideshow",
    patterns: [
      /\b(slideshow|slide\s*show|slide|anh|hinh\s*anh|photo|photos|album|carousel|image|images|dang\s*anh|trinh\s*chieu)\b/i,
    ],
  },
  {
    trait: "no_dubbing",
    patterns: [
      /\b(long\s*tieng|thuyet\s*minh|giong\s*ai|ai\s*voice|voiceover|voice\s*over|tts|dubbing|dub|doc\s*giong\s*may)\b/i,
    ],
  },
  {
    trait: "no_hard_sell",
    patterns: [
      /\b(ban\s*hang|quang\s*cao|seeding|hard\s*sell|ads|advertising|selling|affiliate|livestream\s*ban)\b/i,
    ],
  },
  {
    trait: "no_reup",
    patterns: [/\b(reup|re-up|tong\s*hop|aggregator|faceless|cat\s*ghep|crawl)\b/i],
  },
  {
    trait: "no_music_only",
    patterns: [/\b(chi\s*nhac|ghep\s*nhac|nhac\s*khong\s*loi|music\s*only|khong\s*loi\s*noi)\b/i],
  },
  {
    trait: "no_shorts",
    patterns: [/\b(shorts?|video\s*ngan)\b/i],
  },
  {
    trait: "no_long_video",
    patterns: [/\b(video\s*dai|long\s*video)\b/i],
  },
  {
    trait: "no_entertainment",
    patterns: [
      /\b(giai\s*tri|nhay|nhay\s*mua|vu\s*dao|dance|dancing|hat|ca\s*hat|ca\s*nhac|cover\s*nhac|singing|karaoke|lip\s*sync|hai\s*nham|tau\s*hai|comedy|skits?|pranks?|drama|reaction|fancam|idol|entertainment|gaming|choi\s*game)\b/i,
    ],
  },
];

export const UNRESOLVED_FIELD_LABELS: Record<string, string> = {
  location_scope: "Địa điểm (chưa rõ: creator sống tại đây hay nội dung về nơi này)",
  spoken_language: "Ngôn ngữ nói (chưa nhận diện được mã ngôn ngữ)",
  target_language: "Ngôn ngữ dạy (chưa nhận diện được mã ngôn ngữ)",
  format: "Định dạng (chưa rõ video / ảnh-slide / bất kỳ)",
  exclude_traits: "Điều kiện loại trừ chưa chuẩn hóa được",
};

export function foldText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .trim();
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function extractAllLanguageCodes(raw: string): string[] {
  const folded = foldText(raw);
  if (!folded) return [];
  const matches: Array<{ pos: number; len: number; code: string }> = [];
  for (const entry of LANGUAGE_ALIASES) {
    for (const pat of entry.patterns) {
      const foldedPat = foldText(pat);
      if (!foldedPat) continue;
      if (/^[a-z0-9 ]+$/.test(foldedPat)) {
        const re = new RegExp(`(?:^|[^a-z0-9])(${escapeRegex(foldedPat)})(?=$|[^a-z0-9])`, "gi");
        for (const m of folded.matchAll(re)) {
          const fullIdx = m.index ?? 0;
          const groupOffset = m[0].toLowerCase().indexOf(m[1].toLowerCase());
          matches.push({
            pos: fullIdx + Math.max(0, groupOffset),
            len: m[1].length,
            code: entry.code,
          });
        }
      } else {
        let searchFrom = 0;
        while (searchFrom < raw.length) {
          const idx = raw.indexOf(pat, searchFrom);
          if (idx === -1) break;
          matches.push({ pos: idx, len: pat.length, code: entry.code });
          searchFrom = idx + pat.length;
        }
      }
    }
  }
  matches.sort((a, b) => a.pos - b.pos || b.len - a.len);
  const ordered: string[] = [];
  let cursor = -1;
  for (const m of matches) {
    if (m.pos < cursor) continue;
    cursor = m.pos + m.len;
    if (!ordered.includes(m.code)) {
      ordered.push(m.code);
    }
  }
  return ordered;
}

export function extractLanguageCode(raw: string): string | null {
  const folded = foldText(raw);
  if (!folded) return null;
  // Exact 2-letter code or phrase match, prioritizing longer phrases first.
  for (const entry of LANGUAGE_ALIASES) {
    for (const pat of entry.patterns) {
      const foldedPat = foldText(pat);
      if (folded === foldedPat) return entry.code;
      if (/^[a-z0-9 ]+$/.test(foldedPat)) {
        const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(foldedPat)}(?:$|[^a-z0-9])`, "i");
        if (re.test(folded)) return entry.code;
      } else if (raw.includes(pat)) {
        return entry.code;
      }
    }
  }
  return null;
}

function buildLanguageTokenRegex(): string {
  const tokens: string[] = [];
  for (const entry of LANGUAGE_ALIASES) {
    for (const pat of entry.patterns) {
      const foldedPat = foldText(pat);
      if (foldedPat.length >= 2 && /^[a-z ]+$/.test(foldedPat)) {
        tokens.push(escapeRegex(foldedPat));
      }
    }
  }
  tokens.sort((a, b) => b.length - a.length);
  return tokens.join("|");
}

const LANG_TOKEN_PATTERN = buildLanguageTokenRegex();

function stripEnglishAnhNoise(folded: string): string {
  return folded.replace(/\b(?:tieng\s+anh|nguoi\s+anh|anh\s+van|anh\s+ngu|nuoc\s+anh)\b/g, " ");
}

function matchExcludeTrait(segment: string): string[] {
  const folded = stripEnglishAnhNoise(foldText(segment));
  if (!folded) return [];
  const matched: string[] = [];
  for (const rule of EXCLUDE_TRAIT_RULES) {
    if (rule.patterns.some((re) => re.test(folded))) {
      matched.push(rule.trait);
    }
  }
  return matched;
}

export function parseCompactThreshold(numRaw: string, unitRaw?: string): number | null {
  const unit = foldText(unitRaw || "");
  let cleaned = numRaw.trim();
  if (!cleaned) return null;
  if (!unit && /^\d{1,3}(?:[.,]\d{3})+$/.test(cleaned)) {
    cleaned = cleaned.replace(/[.,]/g, "");
  } else {
    cleaned = cleaned.replace(",", ".");
  }
  const base = Number(cleaned);
  if (!Number.isFinite(base) || base <= 0) return null;
  let multiplier = 1;
  if (unit === "k" || unit === "nghin" || unit === "ngan") {
    multiplier = 1_000;
  } else if (unit === "van" || unit === "万") {
    multiplier = 10_000;
  } else if (unit === "m" || unit === "trieu" || unit === "tr") {
    multiplier = 1_000_000;
  }
  const val = Math.round(base * multiplier);
  return Number.isFinite(val) && val > 0 ? val : null;
}

function extractQualityThresholds(folded: string): {
  min_peak_likes: number | null;
  min_followers: number | null;
  min_p2_consistency: number | null;
  knowledge_only: boolean;
} {
  let minPeakLikes: number | null = null;
  const likesPatterns = [
    /(?:video\s+)?(?:tren|tu|>=?|it\s*nhat|toi\s*thieu|vuot|over|above|min(?:imum)?)\s*(\d+(?:[.,]\d+)*)\s*(k|m|trieu|tr|nghin|ngan|van|万)?\+?\s*(?:tim|like|likes|luot\s*thich|tha\s*tim)\b/i,
    /\b(\d+(?:[.,]\d+)*)\s*(k|m|trieu|tr|nghin|ngan|van|万)\+?\s*(?:tim|like|likes|luot\s*thich|tha\s*tim)\b/i,
  ];
  for (const re of likesPatterns) {
    const m = folded.match(re);
    if (m) {
      const parsed = parseCompactThreshold(m[1], m[2]);
      if (parsed && parsed >= 1_000) {
        minPeakLikes = parsed;
        break;
      }
    }
  }

  let minFollowers: number | null = null;
  const followersPatterns = [
    /(?:follower|followers|follow|sub|subs|subscriber|subscribers|nguoi\s*theo\s*doi|luot\s*theo\s*doi)\s*(?:tren|tu|>=?|it\s*nhat|toi\s*thieu|cao\s*hon|over|above)?\s*(\d+(?:[.,]\d+)*)\s*(k|m|trieu|tr|nghin|ngan|van|万)?\+?/i,
    /(?:tren|tu|>=?|it\s*nhat|toi\s*thieu|vuot|over|above|min(?:imum)?)\s*(\d+(?:[.,]\d+)*)\s*(k|m|trieu|tr|nghin|ngan|van|万)?\+?\s*(?:follower|followers|follow|sub|subs|subscriber|subscribers|nguoi\s*theo\s*doi)\b/i,
  ];
  for (const re of followersPatterns) {
    const m = folded.match(re);
    if (m) {
      const parsed = parseCompactThreshold(m[1], m[2]);
      if (parsed && parsed >= 1_000) {
        minFollowers = parsed;
        break;
      }
    }
  }

  let minP2Consistency: number | null = null;
  const p2Patterns = [
    /(?:dong\s*deu|p2(?:\s*dong\s*deu)?|consistency)\s*(?:tren|tu|>=?|it\s*nhat|toi\s*thieu|cao\s*hon|vuot|over|above|min(?:imum)?)?\s*(\d{2})(?:\s*\/\s*100)?\b/i,
    /(?:tren|tu|>=?|vuot|over|above)\s*(\d{2})(?:\s*\/\s*100)?\s*(?:diem\s*)?(?:dong\s*deu|p2)\b/i,
  ];
  for (const re of p2Patterns) {
    const m = folded.match(re);
    if (m) {
      const parsed = Number(m[1]);
      if (Number.isFinite(parsed) && parsed >= 1 && parsed < 100) {
        minP2Consistency = parsed;
        break;
      }
    }
  }

  const knowledgeOnly =
    /\b(chi\s+(?:tim\s+)?(?:nhung\s+)?kenh\s+(?:chia\s*se\s+)?kien\s*thuc|chi\s+kien\s*thuc|thuan\s*kien\s*thuc|knowledge\s*only|educational\s*only)\b/i.test(
      folded,
    );

  return {
    min_peak_likes: minPeakLikes,
    min_followers: minFollowers,
    min_p2_consistency: minP2Consistency,
    knowledge_only: knowledgeOnly,
  };
}

export function detectLocationScopeFromText(raw: string): LocationScope | null {
  const folded = foldText(raw);
  if (
    /\b(creator\s*(?:song|o|tai)|chu\s*kenh\s*(?:o|tai)|song\s*(?:o|tai)|dang\s*(?:o|tai)|nguoi\s+[a-z]+\s+(?:o|tai)|nguoi\s+song|living\s+in|based\s+in|creator_location)\b/.test(
      folded,
    )
  ) {
    return "creator_location";
  }
  if (
    /\b(noi\s*dung\s*ve|quay\s*ve|du\s*lich|review\s*(?:o|tai|ve)|gioi\s*thieu\s*ve|cuoc\s*song\s*(?:o|tai)|ve\s+nuoc|content\s+about|about\s+|travel\s+(?:to|in)|content_location)\b/.test(
      folded,
    )
  ) {
    return "content_location";
  }
  return null;
}

function cleanLocationValue(raw: string): string {
  return raw
    .replace(
      /^(?:creator\s*(?:sống\s*)?(?:ở|tại)|chủ\s*kênh\s*(?:ở|tại)|nội\s*dung\s*về|sống\s*(?:ở|tại)|living\s+in|based\s+in|content\s+about|ở|tại|về)\s+/i,
      "",
    )
    .replace(/\s*\((?:creator|nội dung|creator_location|content_location)[^)]*\)\s*/gi, "")
    .trim();
}

export function parseFormatValue(raw: string): FormatConstraint | null {
  const folded = stripEnglishAnhNoise(foldText(raw));
  if (!folded) return null;
  if (/\b(ca\s*hai|tat\s*ca|bat\s*ky|any|all|both)\b/.test(folded)) return "any";
  const hasImage = /\b(anh|hinh\s*anh|slide|slideshow|photo|album|carousel|image)\b/.test(folded);
  const hasVideo = /\b(video|clip|short|shorts|reels|vlog|talking\s*head|noi\s*chuyen)\b/.test(
    folded,
  );
  if (hasImage && hasVideo) return "any";
  if (hasImage) return "image_album";
  if (hasVideo) return "video";
  return null;
}

export function recommendPlatforms(constraints: ParsedConstraints): RecommendationPlatform[] {
  if (constraints.format === "image_album") {
    return ["tiktok", "douyin"];
  }
  const multiLangs = Array.isArray(constraints.spoken_languages)
    ? constraints.spoken_languages.filter((c) => typeof c === "string" && c.trim().length > 0)
    : [];
  if (multiLangs.length > 0) {
    const hasZh = multiLangs.includes("zh");
    const hasNonZh = multiLangs.some((code) => code !== "zh");
    if (hasZh && hasNonZh) {
      return ["tiktok", "youtube", "douyin", "bilibili"];
    }
    if (hasZh) {
      return ["douyin", "bilibili"];
    }
    return ["tiktok", "youtube"];
  }
  const primaryLang =
    constraints.spoken_language ||
    constraints.instruction_language ||
    constraints.target_language ||
    "";
  if (primaryLang === "zh") {
    return ["douyin", "bilibili"];
  }
  return ["tiktok", "youtube"];
}

export function recommendPlatformsFromTaste(
  tasteStatsJson: string | null | undefined,
): RecommendationPlatform[] {
  const stats = parseJsonSafe<Record<string, any>>(tasteStatsJson, {});
  const platformDist = stats?.platforms;
  if (platformDist && typeof platformDist === "object") {
    const ranked = Object.entries(platformDist)
      .filter(
        ([k, v]) =>
          ALL_PLATFORMS.includes(k as RecommendationPlatform) && typeof v === "number" && v > 0,
      )
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .map(([k]) => k as RecommendationPlatform);
    if (ranked.length >= 2) return ranked.slice(0, 2);
    if (ranked.length === 1) {
      const p = ranked[0];
      if (p === "douyin" || p === "bilibili") return ["douyin", "bilibili"];
      return ["tiktok", "youtube"];
    }
  }
  const spokenDist = stats?.spoken_languages;
  if (spokenDist && typeof spokenDist === "object") {
    const topLang = Object.entries(spokenDist).sort((a, b) => Number(b[1]) - Number(a[1]))[0]?.[0];
    if (topLang === "zh") return ["douyin", "bilibili"];
  }
  return ["tiktok", "youtube"];
}

export function parseRecommendationQuery(rawQuery: string): ParseRecommendationResult {
  const trimmed = rawQuery.trim();
  const constraints: ParsedConstraints = {
    topic: null,
    spoken_language: null,
    instruction_language: null,
    target_language: null,
    location: null,
    location_scope: null,
    format: "any",
    exclude_traits: [],
    style_notes: null,
  };
  const unresolvedSet = new Set<string>();
  const unresolvedDetails: Record<string, string> = {};
  const excludeSet = new Set<string>();
  const freeLines: string[] = [];

  const labelMap: Array<{ key: string; re: RegExp }> = [
    { key: "topic", re: /^(?:chu\s*de|topic|topics)\s*[:\-]\s*(.*)$/i },
    {
      key: "spoken_language",
      re: /^(?:ngon\s*ngu\s*(?:noi|giang|giang\s*day)|spoken\s*language|instruction\s*language)\s*[:\-]\s*(.*)$/i,
    },
    {
      key: "target_language",
      re: /^(?:ngon\s*ngu\s*(?:day|hoc|muc\s*tieu)|target\s*language|teaching\s*language)\s*[:\-]\s*(.*)$/i,
    },
    { key: "generic_language", re: /^(?:ngon\s*ngu|language)\s*[:\-]\s*(.*)$/i },
    {
      key: "creator_location",
      re: /^(?:noi\s*song|dia\s*diem\s*creator|creator\s*location)\s*[:\-]\s*(.*)$/i,
    },
    {
      key: "content_location",
      re: /^(?:dia\s*diem\s*noi\s*dung|content\s*location)\s*[:\-]\s*(.*)$/i,
    },
    {
      key: "location",
      re: /^(?:dia\s*diem|khu\s*vuc|quoc\s*gia|location|region)\s*[:\-]\s*(.*)$/i,
    },
    { key: "format", re: /^(?:dinh\s*dang|format)\s*[:\-]\s*(.*)$/i },
    {
      key: "exclude",
      re: /^(?:loai\s*tru|tranh|khong\s*muon|exclude|avoid)\s*[:\-]\s*(.*)$/i,
    },
    { key: "style", re: /^(?:phong\s*cach|ghi\s*chu|style|notes?)\s*[:\-]\s*(.*)$/i },
  ];

  const extractTeachByPattern = (segment: string) => {
    const folded = foldText(segment);
    // Pattern 1: "day/giang/huong dan <target> bang <spoken>" or "teach <target> in <spoken>"
    const reTeachBy = new RegExp(
      `(?:^|[^a-z])(?:day|giang|huong\\s*dan|hoc|teach(?:ing)?|explain(?:ing)?)\\s+(${LANG_TOKEN_PATTERN})\\s+(?:bang|qua|in|using|with)\\s+(${LANG_TOKEN_PATTERN})(?=$|[^a-z])`,
      "i",
    );
    const m1 = folded.match(reTeachBy);
    if (m1) {
      const target = extractLanguageCode(m1[1]);
      const spoken = extractLanguageCode(m1[2]);
      if (target) constraints.target_language = constraints.target_language || target;
      if (spoken) {
        constraints.spoken_language = constraints.spoken_language || spoken;
        constraints.instruction_language = constraints.instruction_language || spoken;
      }
      return true;
    }
    // Pattern 2: "bang/noi <spoken> day <target>"
    const reByTeach = new RegExp(
      `(?:^|[^a-z])(?:bang|noi|in)\\s+(${LANG_TOKEN_PATTERN})\\s+(?:de\\s+)?(?:day|giang|huong\\s*dan|teach(?:ing)?)\\s+(${LANG_TOKEN_PATTERN})(?=$|[^a-z])`,
      "i",
    );
    const m2 = folded.match(reByTeach);
    if (m2) {
      const spoken = extractLanguageCode(m2[1]);
      const target = extractLanguageCode(m2[2]);
      if (spoken) {
        constraints.spoken_language = constraints.spoken_language || spoken;
        constraints.instruction_language = constraints.instruction_language || spoken;
      }
      if (target) constraints.target_language = constraints.target_language || target;
      return true;
    }
    return false;
  };

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    const cleanLine = line.replace(/^[-•*]\s*/, "").trim();
    const foldedLine = foldText(cleanLine);
    let matchedLabel = false;
    for (const entry of labelMap) {
      const m = foldedLine.match(entry.re);
      if (!m) continue;
      matchedLabel = true;
      const sepIndex = cleanLine.search(/[:\-]/);
      const rawVal = sepIndex >= 0 ? cleanLine.slice(sepIndex + 1).trim() : "";
      if (!rawVal || /^(\.\.\.|khong\s*co|none|n\/a|-)$/i.test(foldText(rawVal))) {
        break;
      }

      if (entry.key === "topic") {
        constraints.topic = rawVal;
        extractTeachByPattern(rawVal);
      } else if (entry.key === "spoken_language") {
        const codes = extractAllLanguageCodes(rawVal);
        if (codes.length > 1) {
          constraints.spoken_languages = codes;
          constraints.spoken_language = null;
        } else if (codes.length === 1) {
          constraints.spoken_language = codes[0];
          if (constraints.target_language) constraints.instruction_language = codes[0];
        } else {
          unresolvedSet.add("spoken_language");
          unresolvedDetails.spoken_language = rawVal;
        }
      } else if (entry.key === "target_language") {
        if (!extractTeachByPattern(rawVal)) {
          const code = extractLanguageCode(rawVal);
          if (code) {
            constraints.target_language = code;
          } else {
            unresolvedSet.add("target_language");
            unresolvedDetails.target_language = rawVal;
          }
        }
      } else if (entry.key === "generic_language") {
        if (!extractTeachByPattern(rawVal)) {
          const codes = extractAllLanguageCodes(rawVal);
          if (codes.length > 1) {
            constraints.spoken_languages = codes;
          } else if (codes.length === 1) {
            constraints.spoken_language = constraints.spoken_language || codes[0];
          } else {
            unresolvedSet.add("spoken_language");
            unresolvedDetails.spoken_language = rawVal;
          }
        }
      } else if (entry.key === "creator_location") {
        constraints.location = cleanLocationValue(rawVal) || rawVal;
        constraints.location_scope = "creator_location";
      } else if (entry.key === "content_location") {
        constraints.location = cleanLocationValue(rawVal) || rawVal;
        constraints.location_scope = "content_location";
      } else if (entry.key === "location") {
        const detectedScope = detectLocationScopeFromText(rawVal);
        constraints.location = cleanLocationValue(rawVal) || rawVal;
        constraints.location_scope = detectedScope;
      } else if (entry.key === "format") {
        const parsedFmt = parseFormatValue(rawVal);
        if (parsedFmt) {
          constraints.format = parsedFmt;
        } else {
          unresolvedSet.add("format");
          unresolvedDetails.format = rawVal;
        }
      } else if (entry.key === "exclude") {
        const parts = rawVal
          .split(/[,;/]|\s+v[aà]\s+|\s+hay\s+|\s+ho[aặ]c\s+|\s+&\s+/i)
          .map((s) => s.trim())
          .filter(Boolean);
        const unrecognized: string[] = [];
        for (const part of parts) {
          const traits = matchExcludeTrait(part);
          if (traits.length) {
            for (const trait of traits) excludeSet.add(trait);
          } else {
            unrecognized.push(part);
          }
        }
        if (unrecognized.length) {
          unresolvedSet.add("exclude_traits");
          unresolvedDetails.exclude_traits = unrecognized.join(", ");
        }
      } else if (entry.key === "style") {
        constraints.style_notes = constraints.style_notes
          ? `${constraints.style_notes}; ${rawVal}`
          : rawVal;
      }
      break;
    }
    if (!matchedLabel) {
      freeLines.push(cleanLine);
    }
  }

  // Parse freeform text for language, exclusions, format, quality thresholds, and location clues.
  const freeText = freeLines.join(" ").trim();
  if (freeText) {
    // 1. Extract freeform negations FIRST so they never trigger positive format/language matches.
    const negationRegex =
      /(?:^|[,.;\s])(?:khong|tranh|han\s*che(?:\s*toi\s*da)?|no|without|exclude)\s+([^,.;\n]{2,80})/gi;
    const foldedFree = foldText(freeText);
    let cleanedFreeForPositive = foldedFree;
    for (const match of foldedFree.matchAll(negationRegex)) {
      const phrase = match[1].trim();
      const subParts = phrase
        .split(/[/&]|\s+va\s+|\s+hay\s+|\s+hoac\s+|\s+or\s+/i)
        .map((s) => s.trim());
      let matchedAny = false;
      for (const sub of subParts) {
        const traits = matchExcludeTrait(sub);
        if (traits.length) {
          matchedAny = true;
          for (const trait of traits) excludeSet.add(trait);
        }
      }
      if (matchedAny) {
        cleanedFreeForPositive = cleanedFreeForPositive.replace(match[0], " ");
      }
    }

    // 1b. Extract explicit peak-likes, follower thresholds, and knowledge-only hints.
    const qualitySignals = extractQualityThresholds(foldedFree);
    if (qualitySignals.min_peak_likes !== null) {
      constraints.min_peak_likes = qualitySignals.min_peak_likes;
    }
    if (qualitySignals.min_followers !== null) {
      constraints.min_followers = qualitySignals.min_followers;
    }
    if (qualitySignals.min_p2_consistency !== null) {
      constraints.min_p2_consistency = qualitySignals.min_p2_consistency;
    }
    if (qualitySignals.knowledge_only) {
      constraints.knowledge_only = true;
    }

    // 2. Language teaching / spoken patterns.
    extractTeachByPattern(freeText);
    if (!constraints.target_language) {
      const reTeachOnly = new RegExp(
        `(?:^|[^a-z])(?:day|giang|hoc|teach(?:ing)?|learn(?:ing)?)\\s+(${LANG_TOKEN_PATTERN})(?=$|[^a-z])`,
        "i",
      );
      const mt = cleanedFreeForPositive.match(reTeachOnly);
      if (mt) {
        constraints.target_language = extractLanguageCode(mt[1]);
      }
    }
    if (!constraints.spoken_language && !constraints.spoken_languages?.length) {
      const reSpokenList = new RegExp(
        `(?:^|[^a-z])(?:noi(?:\\s+bang)?|giang\\s*bang|bang|ngon\\s*ngu(?:\\s*noi)?|spoken|in)\\s+((?:${LANG_TOKEN_PATTERN})(?:\\s*(?:,|\\/|&|\\bva\\b|\\bhoac\\b|\\bhay\\b|\\bor\\b|\\band\\b)\\s*(?:${LANG_TOKEN_PATTERN}))*)(?=$|[^a-z])`,
        "i",
      );
      const ms = cleanedFreeForPositive.match(reSpokenList);
      if (ms) {
        const codes = extractAllLanguageCodes(ms[1]);
        if (codes.length > 1) {
          constraints.spoken_languages = codes;
        } else if (codes.length === 1) {
          constraints.spoken_language = codes[0];
        }
      }
    }

    // 3. Format detection from positive (non-negated) text.
    if (constraints.format === "any" && !unresolvedSet.has("format")) {
      const fmt = parseFormatValue(cleanedFreeForPositive);
      if (fmt && fmt !== "any") {
        constraints.format = fmt;
      }
    }

    // 4. Location detection from freeform text when not already specified via label.
    if (!constraints.location) {
      const locMatch = freeText.match(
        /(?:^|[\s,.;(])((?:creator\s+(?:sống\s+)?(?:ở|tại)|chủ\s+kênh\s+(?:ở|tại)|người\s+[^\s,.;]+\s+(?:ở|tại)|sống\s+(?:ở|tại)|nội\s+dung\s+về|du\s+lịch\s+(?:ở|tại)?|living\s+in|based\s+in|ở|tại)\s+([^\n,.;!?]{2,40}))/i,
      );
      if (locMatch) {
        const fullPhrase = locMatch[1].trim();
        const candidateLoc = locMatch[2]
          .replace(/\b(?:nhưng|và|không|tránh|video|ảnh|slideshow|phong cách)\b.*$/i, "")
          .trim();
        if (candidateLoc.length >= 2) {
          constraints.location = candidateLoc;
          constraints.location_scope = detectLocationScopeFromText(fullPhrase);
        }
      }
    }

    if (!constraints.topic) {
      constraints.topic = freeText.slice(0, 200);
    }
  }

  // Also pick up explicit quality thresholds from labeled lines (e.g. Chủ đề / Phong cách).
  const fullQualitySignals = extractQualityThresholds(foldText(trimmed));
  if (constraints.min_peak_likes == null && fullQualitySignals.min_peak_likes !== null) {
    constraints.min_peak_likes = fullQualitySignals.min_peak_likes;
  }
  if (constraints.min_followers == null && fullQualitySignals.min_followers !== null) {
    constraints.min_followers = fullQualitySignals.min_followers;
  }
  if (constraints.min_p2_consistency == null && fullQualitySignals.min_p2_consistency !== null) {
    constraints.min_p2_consistency = fullQualitySignals.min_p2_consistency;
  }
  if (!constraints.knowledge_only && fullQualitySignals.knowledge_only) {
    constraints.knowledge_only = true;
  }

  // Keep instruction_language synchronized when both spoken_language and target_language exist.
  if (
    constraints.spoken_language &&
    constraints.target_language &&
    !constraints.instruction_language
  ) {
    constraints.instruction_language = constraints.spoken_language;
  }
  if (constraints.instruction_language && !constraints.spoken_language) {
    constraints.spoken_language = constraints.instruction_language;
  }

  // Critic gate: location without explicit scope MUST require clarification before running.
  if (constraints.location && !constraints.location_scope) {
    unresolvedSet.add("location_scope");
    unresolvedDetails.location_scope = constraints.location;
  }

  constraints.exclude_traits = Array.from(excludeSet);
  if (Object.keys(unresolvedDetails).length > 0) {
    constraints.unresolved_details = unresolvedDetails;
  }

  const unresolved_fields = Array.from(unresolvedSet);
  const selected_platforms = recommendPlatforms(constraints);

  return {
    constraints,
    unresolved_fields,
    selected_platforms,
  };
}
