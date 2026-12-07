import { Hono } from "hono";
import {
  decide,
  enqueue,
  importAssessment,
  inspectIntakeDuplicate,
  sendReview,
  sourceUrl,
} from "./account-pools";

export type RecommendationEnv = {
  DB: D1Database;
  BOT_TOKEN: string;
  ADMIN_USER_ID: string;
  GROUP_CHAT_ID: string;
  GENERAL_THREAD_ID?: string;
  INTERNAL_API_SECRET: string;
  ENABLE_ACCOUNT_DISCOVERY?: string;
};

export type RecommendationPlatform = "tiktok" | "youtube" | "douyin" | "bilibili";
export type LocationScope = "creator_location" | "content_location";
export type FormatConstraint = "video" | "image_album" | "any";
export type RecommendationMode = "query_with_taste" | "similar_only";
export type VerificationStatus = "verified" | "partial_unverified";
export type CandidateUserAction = "pending" | "enqueued" | "dismissed";

export type ParsedConstraints = {
  topic: string | null;
  spoken_language: string | null;
  instruction_language: string | null;
  target_language: string | null;
  location: string | null;
  location_scope: LocationScope | null;
  format: FormatConstraint;
  exclude_traits: string[];
  style_notes: string | null;
  unresolved_details?: Record<string, string>;
};

export type ParseRecommendationResult = {
  constraints: ParsedConstraints;
  unresolved_fields: string[];
  selected_platforms: RecommendationPlatform[];
};

export type RecommendationRequestSource = "manual" | "discovery";

type RecommendationRequestRow = {
  request_id: string;
  user_id: string;
  chat_id: string;
  status: string;
  draft_version: number;
  mode: RecommendationMode;
  raw_query: string;
  parsed_constraints_json: string;
  unresolved_fields_json: string;
  selected_platforms_json: string;
  taste_profile_version: number | null;
  claim_token: string | null;
  lease_until: string | null;
  result_summary_json: string | null;
  error_code: string | null;
  max_results?: number | null;
  request_source?: RecommendationRequestSource | null;
  created_at: string;
  updated_at: string;
};

export type DiscoveryScheduleRow = {
  user_id: string;
  chat_id: string;
  enabled: number;
  prompt_text: string;
  parsed_constraints_json: string;
  selected_platforms_json: string;
  daily_limit: number;
  interval_hours: number;
  last_run_at: string | null;
  next_run_at: string | null;
  last_request_id: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

type TasteProfileRow = {
  user_id: string;
  source_revision: number;
  built_revision: number;
  warehouse_fingerprint: string | null;
  source_account_count: number;
  deterministic_stats_json: string | null;
  profile_summary_json: string | null;
  profile_text: string | null;
  updated_at: string;
};

type RecommendationCandidateRow = {
  candidate_id: string;
  request_id: string;
  platform: RecommendationPlatform;
  profile_url: string;
  account_key: string | null;
  matched_post_id: string | null;
  matched_post_url: string | null;
  rank_order: number;
  verification_status: VerificationStatus;
  unverified_fields_json: string;
  fit_summary: string;
  evidence_json: string;
  display_name: string | null;
  handle: string | null;
  user_action: CandidateUserAction;
  action_at: string | null;
  created_at: string;
};

type TelegramInlineButton = {
  text: string;
  callback_data?: string;
  url?: string;
};

type TelegramReplyMarkup = {
  inline_keyboard: TelegramInlineButton[][];
};

const ALL_PLATFORMS: RecommendationPlatform[] = ["tiktok", "youtube", "douyin", "bilibili"];
const PLATFORM_LABELS: Record<RecommendationPlatform, string> = {
  tiktok: "TikTok",
  youtube: "YouTube",
  douyin: "Douyin",
  bilibili: "Bilibili",
};
const PLATFORM_CODES: Record<RecommendationPlatform, string> = {
  tiktok: "tt",
  youtube: "yt",
  douyin: "dy",
  bilibili: "bl",
};
const CODE_TO_PLATFORM: Record<string, RecommendationPlatform> = {
  tt: "tiktok",
  yt: "youtube",
  dy: "douyin",
  bl: "bilibili",
};

const LANGUAGE_LABELS: Record<string, string> = {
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

const LANGUAGE_ALIASES: Array<{ code: string; patterns: string[] }> = [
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

const EXCLUDE_TRAIT_LABELS: Record<string, string> = {
  no_slideshow: "Không ảnh/slideshow",
  no_dubbing: "Không lồng tiếng/giọng AI",
  no_hard_sell: "Không bán hàng/quảng cáo",
  no_reup: "Không reup/tổng hợp faceless",
  no_music_only: "Không chỉ ghép nhạc (phải có lời nói)",
  no_shorts: "Không video ngắn (shorts)",
  no_long_video: "Không video quá dài",
};

const EXCLUDE_TRAIT_RULES: Array<{ trait: string; patterns: RegExp[] }> = [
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
];

const UNRESOLVED_FIELD_LABELS: Record<string, string> = {
  location_scope: "Địa điểm (chưa rõ: creator sống tại đây hay nội dung về nơi này)",
  spoken_language: "Ngôn ngữ nói (chưa nhận diện được mã ngôn ngữ)",
  target_language: "Ngôn ngữ dạy (chưa nhận diện được mã ngôn ngữ)",
  format: "Định dạng (chưa rõ video / ảnh-slide / bất kỳ)",
  exclude_traits: "Điều kiện loại trừ chưa chuẩn hóa được",
};

const uid = () => crypto.randomUUID();

function foldText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .trim();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function constantTimeEqual(left: string, right: string) {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return maxLen > 0 && diff === 0;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sanitizeText(value: unknown, max = 2000): string {
  if (typeof value !== "string") throw new Error("Invalid text field");
  const trimmed = value.trim();
  if (trimmed.length > max) throw new Error("Text field too long");
  return trimmed;
}

function optionalText(value: unknown, max = 2000): string | null {
  if (value === null || value === undefined || value === "") return null;
  return sanitizeText(value, max);
}

function extractLanguageCode(raw: string): string | null {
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

function detectLocationScopeFromText(raw: string): LocationScope | null {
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

function parseFormatValue(raw: string): FormatConstraint | null {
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
        const code = extractLanguageCode(rawVal);
        if (code) {
          constraints.spoken_language = code;
          if (constraints.target_language) constraints.instruction_language = code;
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
          const code = extractLanguageCode(rawVal);
          if (code) {
            constraints.spoken_language = constraints.spoken_language || code;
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
          .split(/[,;/]|\s+va\s+|\s+&\s+/i)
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

  // Parse freeform text for language, exclusions, format, and location clues.
  const freeText = freeLines.join(" ").trim();
  if (freeText) {
    // 1. Extract freeform negations FIRST so they never trigger positive format/language matches.
    const negationRegex = /(?:^|[,.;\s])(?:khong|tranh|no|without|exclude)\s+([^,.;\n]{2,50})/gi;
    const foldedFree = foldText(freeText);
    let cleanedFreeForPositive = foldedFree;
    for (const match of foldedFree.matchAll(negationRegex)) {
      const phrase = match[1].trim();
      const subParts = phrase.split(/[/&]|\s+va\s+|\s+or\s+/i).map((s) => s.trim());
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
    if (!constraints.spoken_language) {
      const reSpokenOnly = new RegExp(
        `(?:^|[^a-z])(?:noi|giang\\s*bang|bang|spoken|in)\\s+(${LANG_TOKEN_PATTERN})(?=$|[^a-z])`,
        "i",
      );
      const ms = cleanedFreeForPositive.match(reSpokenOnly);
      if (ms) {
        constraints.spoken_language = extractLanguageCode(ms[1]);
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

async function telegram(env: RecommendationEnv, method: string, payload: object) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json<any>();
  if (!data.ok) throw new Error(data.description || `telegram_${method}_failed`);
  return data.result;
}

async function sendMessage(
  env: RecommendationEnv,
  chatId: number | string,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
) {
  return telegram(env, "sendMessage", {
    chat_id: chatId,
    text: text.slice(0, 3900),
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

async function editMessage(
  env: RecommendationEnv,
  chatId: number | string,
  messageId: number,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
) {
  return telegram(env, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: text.slice(0, 3900),
    disable_web_page_preview: true,
    reply_markup: replyMarkup ?? { inline_keyboard: [] },
  });
}

async function answerCallback(env: RecommendationEnv, callbackQueryId: string, text?: string) {
  try {
    await telegram(env, "answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text ? { text: text.slice(0, 180) } : {}),
    });
  } catch {
    // Best-effort callback acknowledgement.
  }
}

async function setAdminState(
  env: RecommendationEnv,
  userId: string,
  action: string,
  payload: Record<string, unknown> = {},
) {
  await env.DB.prepare(
    "INSERT INTO Admin_State (user_id, action, payload, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(user_id) DO UPDATE SET action = excluded.action, payload = excluded.payload, updated_at = CURRENT_TIMESTAMP",
  )
    .bind(userId, action, JSON.stringify(payload))
    .run();
}

async function clearAdminState(env: RecommendationEnv, userId: string) {
  await env.DB.prepare("DELETE FROM Admin_State WHERE user_id = ?").bind(userId).run();
}

async function ensureTasteProfileRow(
  env: RecommendationEnv,
  userId = "default",
): Promise<TasteProfileRow> {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO User_Taste_Profiles (user_id, source_revision, built_revision) VALUES (?, 1, 0)",
  )
    .bind(userId)
    .run();
  const row = await env.DB.prepare("SELECT * FROM User_Taste_Profiles WHERE user_id = ?")
    .bind(userId)
    .first<TasteProfileRow>();
  if (!row) throw new Error("taste_profile_unavailable");
  return row;
}

function formatLanguageLabel(code: string | null): string {
  if (!code) return "Không giới hạn";
  return LANGUAGE_LABELS[code] || code;
}

function formatLocationScope(scope: LocationScope | null): string {
  if (scope === "creator_location") return "Creator sống tại đây";
  if (scope === "content_location") return "Nội dung về nơi này";
  return "⚠️ Chưa rõ phạm vi";
}

function formatFormatLabel(fmt: FormatConstraint): string {
  if (fmt === "video") return "Video";
  if (fmt === "image_album") return "Ảnh / Slide";
  return "Bất kỳ";
}

export function renderDraftCard(
  req: RecommendationRequestRow,
  tasteProfile: TasteProfileRow | null,
): { text: string; replyMarkup: TelegramReplyMarkup } {
  const constraints = parseJsonSafe<ParsedConstraints>(req.parsed_constraints_json, {
    topic: null,
    spoken_language: null,
    instruction_language: null,
    target_language: null,
    location: null,
    location_scope: null,
    format: "any",
    exclude_traits: [],
    style_notes: null,
  });
  const unresolved = parseJsonSafe<string[]>(req.unresolved_fields_json, []);
  const selectedPlatforms = parseJsonSafe<RecommendationPlatform[]>(
    req.selected_platforms_json,
    [],
  );

  const modeLabel =
    req.mode === "similar_only"
      ? "Chỉ tìm tài khoản mới tương tự lịch sử"
      : "Tìm theo nhu cầu + Hồ sơ sở thích";

  const lines: string[] = [
    `🎯 Xác nhận tìm tài khoản mới (bản nháp v${req.draft_version})`,
    `Chế độ: ${modeLabel}`,
    "",
    "1️⃣ Ràng buộc cứng đã chốt:",
  ];

  if (req.mode === "similar_only") {
    lines.push("• Không đặt ràng buộc lọc tay — chỉ loại trừ các kênh đã có trong hệ thống.");
  } else {
    lines.push(`• Chủ đề: ${constraints.topic || "Không giới hạn"}`);
    if (constraints.spoken_language || constraints.instruction_language) {
      lines.push(
        `• Ngôn ngữ nói/giảng: ${formatLanguageLabel(constraints.spoken_language || constraints.instruction_language)}`,
      );
    }
    if (constraints.target_language) {
      lines.push(`• Ngôn ngữ dạy: ${formatLanguageLabel(constraints.target_language)}`);
    }
    if (constraints.location) {
      lines.push(
        `• Địa điểm: ${constraints.location} (${formatLocationScope(constraints.location_scope)})`,
      );
    }
    lines.push(`• Định dạng: ${formatFormatLabel(constraints.format)}`);
    if (constraints.exclude_traits.length) {
      const labels = constraints.exclude_traits.map((t) => EXCLUDE_TRAIT_LABELS[t] || t);
      lines.push(`• Loại trừ: ${labels.join(", ")}`);
    }
  }

  if (unresolved.length > 0) {
    lines.push("", "⚠️ Cần làm rõ (đang khóa nút chạy):");
    for (const field of unresolved) {
      const detail = constraints.unresolved_details?.[field];
      const baseLabel = UNRESOLVED_FIELD_LABELS[field] || field;
      lines.push(`• ${baseLabel}${detail ? ` — "${detail}"` : ""}`);
    }
  }

  const tasteStatus = tasteProfile
    ? tasteProfile.built_revision > 0
      ? `v${tasteProfile.built_revision} (${tasteProfile.source_account_count} kênh nguồn${
          tasteProfile.built_revision < tasteProfile.source_revision
            ? ", đang chờ cập nhật mới"
            : ""
        })`
      : "chưa dựng (Runner sẽ tự dựng nền trước khi tìm)"
    : "chưa dựng";

  lines.push(
    "",
    "2️⃣ Câu gốc & Phong cách + Hồ sơ sở thích:",
    `• Câu gốc: ${req.raw_query.slice(0, 300)}`,
  );
  if (constraints.style_notes) {
    lines.push(`• Phong cách: ${constraints.style_notes.slice(0, 200)}`);
  }
  lines.push(
    `• Hồ sơ sở thích: ${tasteStatus}`,
    "  (Luôn trộn để xếp hạng & mở rộng từ khóa mềm; không nới ràng buộc cứng.)",
  );

  const selectedLabels = selectedPlatforms.length
    ? selectedPlatforms.map((p) => PLATFORM_LABELS[p] || p).join(", ")
    : "⚠️ Chưa chọn nền tảng nào";
  lines.push("", "3️⃣ Nền tảng tìm kiếm (bấm để bật/tắt):", `• Đang chọn: ${selectedLabels}`);
  if (
    constraints.format === "image_album" &&
    selectedPlatforms.some((p) => p === "youtube" || p === "bilibili")
  ) {
    lines.push("• Lưu ý: YouTube/Bilibili chỉ trả video, không hỗ trợ bài ảnh-slide.");
  }

  const rows: TelegramInlineButton[][] = [];
  const v = req.draft_version;
  const id = req.request_id;

  // Clarification buttons for each unresolved field
  if (unresolved.includes("location_scope")) {
    rows.push([
      { text: "📍 Creator sống tại đây", callback_data: `rec:c:${id}:${v}:loc_cr` },
      { text: "🗺️ Nội dung về nơi này", callback_data: `rec:c:${id}:${v}:loc_ct` },
    ]);
    rows.push([{ text: "🗑️ Bỏ lọc địa điểm", callback_data: `rec:c:${id}:${v}:loc_rm` }]);
  }
  if (unresolved.includes("format")) {
    rows.push([
      { text: "🎬 Video", callback_data: `rec:c:${id}:${v}:fmt_vid` },
      { text: "🖼️ Ảnh-Slide", callback_data: `rec:c:${id}:${v}:fmt_img` },
      { text: "🔀 Bất kỳ", callback_data: `rec:c:${id}:${v}:fmt_any` },
    ]);
  }
  if (unresolved.includes("exclude_traits")) {
    rows.push([
      { text: "📝 Chuyển sang Phong cách", callback_data: `rec:c:${id}:${v}:ex_style` },
      { text: "🗑️ Bỏ mục loại trừ này", callback_data: `rec:c:${id}:${v}:ex_drop` },
    ]);
  }
  if (unresolved.includes("spoken_language") || unresolved.includes("target_language")) {
    rows.push([{ text: "🗑️ Bỏ ngôn ngữ chưa rõ", callback_data: `rec:c:${id}:${v}:lang_rm` }]);
  }

  // Platform toggle buttons (2x2)
  const platButton = (p: RecommendationPlatform): TelegramInlineButton => ({
    text: `${selectedPlatforms.includes(p) ? "✅" : "⬜"} ${PLATFORM_LABELS[p]}`,
    callback_data: `rec:p:${id}:${v}:${PLATFORM_CODES[p]}`,
  });
  rows.push([platButton("tiktok"), platButton("youtube")]);
  rows.push([platButton("douyin"), platButton("bilibili")]);

  // Action buttons
  const canStart = unresolved.length === 0 && selectedPlatforms.length > 0;
  if (canStart) {
    rows.push([{ text: "🔍 Bắt đầu tìm", callback_data: `rec:go:${id}:${v}` }]);
  }
  rows.push([
    { text: "✏️ Sửa lại", callback_data: `rec:edit:${id}:${v}` },
    { text: "❌ Hủy", callback_data: `rec:x:${id}:${v}` },
  ]);

  return {
    text: lines.join("\n"),
    replyMarkup: { inline_keyboard: rows },
  };
}

export async function promptFindNew(
  env: RecommendationEnv,
  chatId: number | string,
  userId: string,
  editingRequestId?: string,
) {
  await setAdminState(
    env,
    userId,
    "find_new_await_query",
    editingRequestId ? { editing_request_id: editingRequestId } : {},
  );
  const promptText = [
    "🔎 Tìm tài khoản mới theo nhu cầu (luôn trộn Hồ sơ sở thích của bạn)",
    "",
    "Nhập yêu cầu theo mẫu (bỏ qua dòng không cần):",
    "Chủ đề: ...",
    "Ngôn ngữ nói: ...",
    "Ngôn ngữ dạy: ...",
    "Địa điểm: ...",
    "Định dạng: video / ảnh-slide",
    "Loại trừ: ...",
    "Phong cách: ...",
    "",
    'Hoặc mô tả tự do (vd: "Dạy tiếng Anh bằng tiếng Đức, video nói chuyện, không slideshow").',
  ].join("\n");

  return sendMessage(env, chatId, promptText, {
    inline_keyboard: [
      [{ text: "✨ Chỉ tìm tương tự lịch sử", callback_data: "rec:sim" }],
      [{ text: "❌ Hủy", callback_data: "rec:cancel_prompt" }],
    ],
  });
}

export async function createDraftFromQuery(
  env: RecommendationEnv,
  chatId: number | string,
  userId: string,
  rawQuery: string,
  mode: RecommendationMode = "query_with_taste",
  editingRequestId?: string,
) {
  const tasteProfile = await ensureTasteProfileRow(env, "default");
  let constraints: ParsedConstraints;
  let unresolvedFields: string[];
  let selectedPlatforms: RecommendationPlatform[];

  if (mode === "similar_only") {
    constraints = {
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
    unresolvedFields = [];
    selectedPlatforms = recommendPlatformsFromTaste(tasteProfile.deterministic_stats_json);
  } else {
    const parsed = parseRecommendationQuery(rawQuery);
    constraints = parsed.constraints;
    unresolvedFields = parsed.unresolved_fields;
    selectedPlatforms = parsed.selected_platforms;
  }

  if (editingRequestId) {
    await env.DB.prepare(
      "UPDATE Recommendation_Requests SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE request_id = ? AND status = 'draft'",
    )
      .bind(editingRequestId)
      .run();
  }

  const requestId = uid();
  await env.DB.prepare(
    "INSERT INTO Recommendation_Requests (request_id, user_id, chat_id, status, draft_version, mode, raw_query, parsed_constraints_json, unresolved_fields_json, selected_platforms_json) VALUES (?, 'default', ?, 'draft', 1, ?, ?, ?, ?, ?)",
  )
    .bind(
      requestId,
      String(chatId),
      mode,
      rawQuery.slice(0, 1500),
      JSON.stringify(constraints),
      JSON.stringify(unresolvedFields),
      JSON.stringify(selectedPlatforms),
    )
    .run();

  await clearAdminState(env, userId);

  const row = await env.DB.prepare("SELECT * FROM Recommendation_Requests WHERE request_id = ?")
    .bind(requestId)
    .first<RecommendationRequestRow>();
  if (!row) throw new Error("draft_creation_failed");

  const card = renderDraftCard(row, tasteProfile);
  await sendMessage(env, chatId, card.text, card.replyMarkup);
  return row;
}

export async function handleFindNewCommand(
  env: RecommendationEnv,
  message: { chat?: { id?: number | string }; from?: { id?: number | string } },
  args: string,
) {
  const chatId = message.chat?.id;
  if (!chatId) return;
  const userId = String(message.from?.id || env.ADMIN_USER_ID || "");
  if (args.trim()) {
    await createDraftFromQuery(env, chatId, userId, args.trim(), "query_with_taste");
    return;
  }
  await promptFindNew(env, chatId, userId);
}

export async function handleRecommendationStateMessage(
  env: RecommendationEnv,
  message: {
    text?: string;
    caption?: string;
    chat?: { id?: number | string };
    from?: { id?: number | string };
  },
  state: { action: string; payload: Record<string, unknown> },
): Promise<boolean> {
  if (state.action === "discovery_await_limit") {
    const chatId = message.chat?.id;
    if (!chatId) return true;
    const userId = String(message.from?.id || env.ADMIN_USER_ID || "");
    const rawText = (message.text || message.caption || "").trim();
    const match = rawText.match(/\d+/);
    const n = match ? Number(match[0]) : NaN;
    if (!Number.isInteger(n) || n < DISCOVERY_MIN_LIMIT || n > DISCOVERY_MAX_LIMIT) {
      await sendMessage(
        env,
        chatId,
        `Vui lòng nhập số nguyên từ ${DISCOVERY_MIN_LIMIT} đến ${DISCOVERY_MAX_LIMIT} (vd: 7, 12, 15) hoặc bấm Hủy.`,
      );
      return true;
    }
    await ensureDiscoveryScheduleRow(env, "default", String(chatId));
    await env.DB.prepare(
      "UPDATE Discovery_Schedules SET daily_limit = ?, chat_id = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = 'default'",
    )
      .bind(n, String(chatId))
      .run();
    await clearAdminState(env, userId);
    const schedule = await ensureDiscoveryScheduleRow(env, "default", String(chatId));
    const tasteProfile = await ensureTasteProfileRow(env, "default");
    const card = renderDiscoveryCard(schedule, tasteProfile);
    await sendMessage(env, chatId, card.text, card.replyMarkup);
    return true;
  }

  if (state.action === "discovery_await_prompt") {
    const chatId = message.chat?.id;
    if (!chatId) return true;
    const userId = String(message.from?.id || env.ADMIN_USER_ID || "");
    const rawText = (message.text || message.caption || "").trim();
    if (!rawText) {
      await sendMessage(
        env,
        chatId,
        "Vui lòng nhập 1 câu prompt tiêu chí/chủ đề (hoặc gõ 'auto' để dùng gu sẵn có), hoặc bấm Hủy.",
      );
      return true;
    }
    const folded = foldText(rawText);
    const schedule =
      folded === "-" || folded === "auto" || folded === "xoa" || folded === "clear"
        ? await updateDiscoveryPrompt(env, chatId, "")
        : await updateDiscoveryPrompt(env, chatId, rawText);
    await clearAdminState(env, userId);
    const tasteProfile = await ensureTasteProfileRow(env, "default");
    const card = renderDiscoveryCard(schedule, tasteProfile);
    await sendMessage(env, chatId, card.text, card.replyMarkup);
    return true;
  }

  if (state.action !== "find_new_await_query") return false;
  const chatId = message.chat?.id;
  if (!chatId) return true;
  const userId = String(message.from?.id || env.ADMIN_USER_ID || "");
  const queryText = (message.text || message.caption || "").trim();
  if (!queryText) {
    await sendMessage(env, chatId, "Vui lòng nhập nội dung nhu cầu tìm kiếm hoặc bấm Hủy.");
    return true;
  }
  const editingRequestId =
    typeof state.payload.editing_request_id === "string"
      ? state.payload.editing_request_id
      : undefined;
  await createDraftFromQuery(env, chatId, userId, queryText, "query_with_taste", editingRequestId);
  return true;
}

const DISCOVERY_MIN_LIMIT = 3;
const DISCOVERY_MAX_LIMIT = 20;
const DISCOVERY_LIMIT_PRESETS = [3, 5, 10, 20] as const;
const SUMMARY_PAGE_SIZE = 5;
const DISCOVERY_INTERVAL_PRESETS: Array<{ hours: number; label: string }> = [
  { hours: 12, label: "12h" },
  { hours: 24, label: "24h" },
  { hours: 48, label: "2 ngày" },
  { hours: 72, label: "3 ngày" },
  { hours: 168, label: "7 ngày" },
];
const DEFAULT_DISCOVERY_PROMPT_FALLBACK =
  "Tự động tìm tài khoản mới hợp gu, ưu tiên view/like đều đặn và follower cao";

function emptyConstraints(): ParsedConstraints {
  return {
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
}

function detectExplicitPlatformsInPrompt(prompt: string): RecommendationPlatform[] {
  const folded = foldText(prompt);
  const found: RecommendationPlatform[] = [];
  if (/\btiktok\b|\btik\s*tok\b/.test(folded)) found.push("tiktok");
  if (/\byoutube\b|\byt\b/.test(folded)) found.push("youtube");
  if (/\bdouyin\b|抖音/.test(folded)) found.push("douyin");
  if (/\bbilibili\b|\bbili\b|哔哩/.test(folded)) found.push("bilibili");
  return found;
}

function formatDiscoveryIntervalLabel(hours: number): string {
  if (hours === 24) return "24h / lần (hằng ngày)";
  if (hours === 48) return "48h / lần (2 ngày/lần)";
  if (hours === 72) return "72h / lần (3 ngày/lần)";
  if (hours === 168) return "7 ngày / lần (168h)";
  if (hours >= 24 && hours % 24 === 0) return `${hours / 24} ngày / lần (${hours}h)`;
  return `${hours}h / lần`;
}

function formatUtcPlus7Timestamp(iso: string | null | undefined): string {
  if (!iso) return "Chưa có";
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(iso.trim())
    ? `${iso.trim().replace(" ", "T")}Z`
    : iso;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return iso;
  const shifted = new Date(ms + 7 * 3600 * 1000);
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mi = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${dd}/${mm} ${hh}:${mi} (UTC+7)`;
}

function sanitizePlatformsList(raw: unknown): RecommendationPlatform[] {
  if (!Array.isArray(raw)) return [...ALL_PLATFORMS];
  const valid = raw.filter((p): p is RecommendationPlatform =>
    ALL_PLATFORMS.includes(p as RecommendationPlatform),
  );
  return valid.length ? Array.from(new Set(valid)) : [...ALL_PLATFORMS];
}

export async function ensureDiscoveryScheduleRow(
  env: RecommendationEnv,
  userId = "default",
  fallbackChatId = "",
): Promise<DiscoveryScheduleRow> {
  const effectiveChatId = String(fallbackChatId || env.ADMIN_USER_ID || "").trim();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO Discovery_Schedules (
       user_id, chat_id, enabled, prompt_text, parsed_constraints_json,
       selected_platforms_json, daily_limit, interval_hours
     ) VALUES (?, ?, 1, '', '{}', ?, 3, 24)`,
  )
    .bind(userId, effectiveChatId, JSON.stringify(ALL_PLATFORMS))
    .run();

  let row = await env.DB.prepare("SELECT * FROM Discovery_Schedules WHERE user_id = ?")
    .bind(userId)
    .first<DiscoveryScheduleRow>();
  if (!row) throw new Error("discovery_schedule_unavailable");

  if (!row.chat_id && effectiveChatId) {
    await env.DB.prepare(
      "UPDATE Discovery_Schedules SET chat_id = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?",
    )
      .bind(effectiveChatId, userId)
      .run();
    row = { ...row, chat_id: effectiveChatId };
  }
  return row;
}

async function updateDiscoveryPrompt(
  env: RecommendationEnv,
  chatId: number | string,
  promptText: string,
): Promise<DiscoveryScheduleRow> {
  const current = await ensureDiscoveryScheduleRow(env, "default", String(chatId));
  const cleaned = promptText.trim().slice(0, 1000);
  let constraintsJson = "{}";
  let nextPlatforms = sanitizePlatformsList(
    parseJsonSafe<RecommendationPlatform[]>(current.selected_platforms_json, ALL_PLATFORMS),
  );

  if (cleaned) {
    const parsed = parseRecommendationQuery(cleaned);
    constraintsJson = JSON.stringify(parsed.constraints);
    const explicitPlatforms = detectExplicitPlatformsInPrompt(cleaned);
    if (explicitPlatforms.length) {
      nextPlatforms = explicitPlatforms;
    }
  }

  await env.DB.prepare(
    `UPDATE Discovery_Schedules
     SET chat_id = ?, prompt_text = ?, parsed_constraints_json = ?,
         selected_platforms_json = ?, updated_at = CURRENT_TIMESTAMP
     WHERE user_id = 'default'`,
  )
    .bind(String(chatId), cleaned, constraintsJson, JSON.stringify(nextPlatforms))
    .run();

  return ensureDiscoveryScheduleRow(env, "default", String(chatId));
}

export function renderDiscoveryCard(
  schedule: DiscoveryScheduleRow,
  tasteProfile: TasteProfileRow | null,
): { text: string; replyMarkup: TelegramReplyMarkup } {
  const isEnabled = Number(schedule.enabled) === 1;
  const platforms = sanitizePlatformsList(
    parseJsonSafe<RecommendationPlatform[]>(schedule.selected_platforms_json, ALL_PLATFORMS),
  );
  const promptText = String(schedule.prompt_text || "").trim();
  const parsed = parseJsonSafe<ParsedConstraints>(
    schedule.parsed_constraints_json,
    emptyConstraints(),
  );

  const lines: string[] = [
    `🤖 Chế độ Discovery tự động: ${isEnabled ? "🟢 ĐANG BẬT" : "⏸️ ĐANG TẮT"}`,
    `• Số lượng gợi ý/đợt: ${schedule.daily_limit} tài khoản`,
    `• Tần suất chạy: ${formatDiscoveryIntervalLabel(schedule.interval_hours)}`,
  ];

  if (promptText) {
    lines.push(`• Prompt tiêu chí: "${promptText.slice(0, 260)}"`);
    const constraintBits: string[] = [];
    if (parsed.topic) constraintBits.push(`Chủ đề: ${parsed.topic}`);
    if (parsed.spoken_language || parsed.instruction_language) {
      constraintBits.push(
        `Ngôn ngữ: ${formatLanguageLabel(parsed.spoken_language || parsed.instruction_language)}`,
      );
    }
    if (parsed.target_language) {
      constraintBits.push(`Dạy: ${formatLanguageLabel(parsed.target_language)}`);
    }
    if (parsed.location) constraintBits.push(`Khu vực: ${parsed.location}`);
    if (parsed.format && parsed.format !== "any") {
      constraintBits.push(`Định dạng: ${formatFormatLabel(parsed.format)}`);
    }
    if (constraintBits.length) {
      lines.push(`• Hiểu nhanh: ${constraintBits.join(" | ")}`);
    }
  } else {
    const ver = tasteProfile?.built_revision ? ` v${tasteProfile.built_revision}` : "";
    lines.push(`• Prompt tiêu chí: ✨ Tự động theo Hồ sơ sở thích${ver}`);
  }

  lines.push(
    `• Nền tảng: ${platforms.map((p) => PLATFORM_LABELS[p] || p).join(", ")}`,
    "• Ưu tiên chất lượng: View & like đều đặn, follower cao, tự loại kênh đã có & đã bỏ",
    `• Lần chạy gần nhất: ${schedule.last_run_at ? formatUtcPlus7Timestamp(schedule.last_run_at) : "Chưa chạy"}`,
    `• Lần chạy kế tiếp: ${
      !isEnabled
        ? "Đang tạm tắt"
        : schedule.next_run_at
          ? formatUtcPlus7Timestamp(schedule.next_run_at)
          : "Sắp chạy ở đợt poll kế tiếp (~30 giây)"
    }`,
  );
  if (schedule.last_error) {
    lines.push(`• Lỗi gần nhất: ${schedule.last_error}`);
  }
  lines.push(
    "",
    "💡 Gõ nhanh `/discovery <1 câu prompt>` để đổi tiêu chí ngay, hoặc bấm nút bên dưới.",
  );

  const row1: TelegramInlineButton[] = [
    {
      text: isEnabled ? "⏸️ Tắt tự động" : "🟢 Bật tự động",
      callback_data: "disc:toggle",
    },
    { text: "▶️ Chạy ngay", callback_data: "disc:run" },
  ];

  const row2: TelegramInlineButton[] = [
    { text: "✏️ Sửa prompt / tiêu chí", callback_data: "disc:prompt" },
  ];
  if (promptText) {
    row2.push({ text: "✨ Dùng gu sẵn có", callback_data: "disc:clear_prompt" });
  }

  const isPresetLimit = (DISCOVERY_LIMIT_PRESETS as readonly number[]).includes(
    schedule.daily_limit,
  );
  const row3: TelegramInlineButton[] = [
    ...DISCOVERY_LIMIT_PRESETS.map((n) => ({
      text: schedule.daily_limit === n ? `✅ ${n} tk` : `${n} tk`,
      callback_data: `disc:lim:${n}`,
    })),
    {
      text: isPresetLimit ? "✏️ Nhập" : `✅ ${schedule.daily_limit} tk`,
      callback_data: "disc:lim_custom",
    },
  ];

  const row4: TelegramInlineButton[] = DISCOVERY_INTERVAL_PRESETS.map((item) => ({
    text: schedule.interval_hours === item.hours ? `✅ ${item.label}` : item.label,
    callback_data: `disc:int:${item.hours}`,
  }));

  const row5: TelegramInlineButton[] = ALL_PLATFORMS.map((plat) => ({
    text: `${platforms.includes(plat) ? "✅" : "⬜"} ${PLATFORM_LABELS[plat]}`,
    callback_data: `disc:plat:${PLATFORM_CODES[plat]}`,
  }));

  return {
    text: lines.join("\n"),
    replyMarkup: {
      inline_keyboard: [row1, row2, row3, row4, row5],
    },
  };
}

export async function enqueueDiscoveryRequest(
  env: RecommendationEnv,
  schedule: DiscoveryScheduleRow,
  options: { nowMs?: number; force?: boolean } = {},
): Promise<{ enqueued: boolean; requestId?: string; reason?: string }> {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const chatId = String(schedule.chat_id || env.ADMIN_USER_ID || "").trim();
  if (!chatId) {
    return { enqueued: false, reason: "missing_chat_id" };
  }

  const active = await env.DB.prepare(
    `SELECT request_id FROM Recommendation_Requests
     WHERE user_id = ? AND request_source = 'discovery'
       AND (status = 'queued' OR (status = 'running' AND (lease_until IS NULL OR lease_until >= ?)))
     LIMIT 1`,
  )
    .bind(schedule.user_id, nowIso)
    .first<{ request_id: string }>();
  if (active) {
    return { enqueued: false, reason: "already_active", requestId: active.request_id };
  }

  const intervalHours = Math.max(6, Math.min(720, Number(schedule.interval_hours) || 24));
  const nextRunIso = new Date(nowMs + intervalHours * 3600 * 1000).toISOString();
  const requestId = uid();

  const updateRes = options.force
    ? await env.DB.prepare(
        `UPDATE Discovery_Schedules
         SET chat_id = ?, last_run_at = ?, next_run_at = ?, last_request_id = ?,
             last_error = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ?`,
      )
        .bind(chatId, nowIso, nextRunIso, requestId, schedule.user_id)
        .run()
    : await env.DB.prepare(
        `UPDATE Discovery_Schedules
         SET chat_id = ?, last_run_at = ?, next_run_at = ?, last_request_id = ?,
             last_error = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ? AND enabled = 1 AND (next_run_at IS NULL OR next_run_at <= ?)`,
      )
        .bind(chatId, nowIso, nextRunIso, requestId, schedule.user_id, nowIso)
        .run();

  if (!updateRes.meta.changes) {
    return { enqueued: false, reason: "not_due" };
  }

  const promptText = String(schedule.prompt_text || "").trim();
  const mode: RecommendationMode = promptText ? "query_with_taste" : "similar_only";
  const rawQuery = promptText || DEFAULT_DISCOVERY_PROMPT_FALLBACK;
  const constraints = promptText
    ? parseRecommendationQuery(promptText).constraints
    : emptyConstraints();
  const selectedPlatforms = sanitizePlatformsList(
    parseJsonSafe<RecommendationPlatform[]>(schedule.selected_platforms_json, ALL_PLATFORMS),
  );
  const maxResults = Math.max(
    DISCOVERY_MIN_LIMIT,
    Math.min(DISCOVERY_MAX_LIMIT, Number(schedule.daily_limit) || DISCOVERY_MIN_LIMIT),
  );

  await env.DB.prepare(
    `INSERT INTO Recommendation_Requests (
       request_id, user_id, chat_id, status, draft_version, mode, raw_query,
       parsed_constraints_json, unresolved_fields_json, selected_platforms_json,
       max_results, request_source
     ) VALUES (?, ?, ?, 'queued', 1, ?, ?, ?, '[]', ?, ?, 'discovery')`,
  )
    .bind(
      requestId,
      schedule.user_id,
      chatId,
      mode,
      rawQuery.slice(0, 1500),
      JSON.stringify(constraints),
      JSON.stringify(selectedPlatforms),
      maxResults,
    )
    .run();

  return { enqueued: true, requestId };
}

export async function maybeEnqueueDueDiscovery(
  env: RecommendationEnv,
  nowMs = Date.now(),
): Promise<{ enqueued: boolean; requestId?: string; reason?: string }> {
  const schedule = await ensureDiscoveryScheduleRow(env, "default", env.ADMIN_USER_ID || "");
  if (Number(schedule.enabled) !== 1) {
    return { enqueued: false, reason: "disabled" };
  }
  const nowIso = new Date(nowMs).toISOString();
  if (schedule.next_run_at && schedule.next_run_at > nowIso) {
    return { enqueued: false, reason: "not_due" };
  }
  const anyActive = await env.DB.prepare(
    `SELECT request_id FROM Recommendation_Requests
     WHERE status = 'queued'
        OR (status = 'running' AND (lease_until IS NULL OR lease_until >= ?))
     LIMIT 1`,
  )
    .bind(nowIso)
    .first<{ request_id: string }>();
  if (anyActive) {
    return { enqueued: false, reason: "runner_busy", requestId: anyActive.request_id };
  }
  return enqueueDiscoveryRequest(env, schedule, { nowMs, force: false });
}

export async function handleDiscoveryCommand(
  env: RecommendationEnv,
  message: { chat?: { id?: number | string }; from?: { id?: number | string } },
  args: string,
) {
  const chatId = message.chat?.id;
  if (!chatId) return;
  let schedule = await ensureDiscoveryScheduleRow(env, "default", String(chatId));
  const trimmed = args.trim();
  const folded = foldText(trimmed);

  if (trimmed) {
    if (folded === "on" || folded === "bat") {
      await env.DB.prepare(
        "UPDATE Discovery_Schedules SET enabled = 1, chat_id = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = 'default'",
      )
        .bind(String(chatId))
        .run();
      schedule = await ensureDiscoveryScheduleRow(env, "default", String(chatId));
    } else if (folded === "off" || folded === "tat") {
      await env.DB.prepare(
        "UPDATE Discovery_Schedules SET enabled = 0, chat_id = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = 'default'",
      )
        .bind(String(chatId))
        .run();
      schedule = await ensureDiscoveryScheduleRow(env, "default", String(chatId));
    } else if (folded === "run" || folded === "now" || folded === "chay") {
      const res = await enqueueDiscoveryRequest(env, schedule, { force: true });
      if (res.enqueued) {
        await sendMessage(
          env,
          chatId,
          `⏳ Đã xếp hàng chạy Discovery ngay (${schedule.daily_limit} tài khoản).\nRunner sẽ tự động tìm, kiểm chứng Level 2, gửi video mẫu và trả thẻ duyệt tại đây trong ít phút.`,
        );
      } else {
        await sendMessage(
          env,
          chatId,
          "⏳ Hiện đã có một đợt Discovery đang xếp hàng hoặc đang chạy rồi.",
        );
      }
      return;
    } else if (folded === "clear" || folded === "auto" || folded === "reset") {
      schedule = await updateDiscoveryPrompt(env, chatId, "");
    } else {
      const limitMatch = folded.match(/^(?:limit|so|count|max)\s+(\d+)$/);
      const intervalMatch = folded.match(
        /^(?:every|interval|lich|freq)\s+(\d+)\s*(h|gio|d|ngay)?$/,
      );
      if (limitMatch) {
        const nextLimit = Math.max(
          DISCOVERY_MIN_LIMIT,
          Math.min(DISCOVERY_MAX_LIMIT, Number(limitMatch[1])),
        );
        await env.DB.prepare(
          "UPDATE Discovery_Schedules SET daily_limit = ?, chat_id = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = 'default'",
        )
          .bind(nextLimit, String(chatId))
          .run();
        schedule = await ensureDiscoveryScheduleRow(env, "default", String(chatId));
      } else if (intervalMatch) {
        const rawVal = Number(intervalMatch[1]);
        const unit = intervalMatch[2] || "h";
        const hours = Math.max(
          6,
          Math.min(720, unit === "d" || unit === "ngay" ? rawVal * 24 : rawVal),
        );
        const nextRunAt = schedule.last_run_at
          ? new Date(Date.parse(schedule.last_run_at) + hours * 3600 * 1000).toISOString()
          : null;
        await env.DB.prepare(
          "UPDATE Discovery_Schedules SET interval_hours = ?, next_run_at = ?, chat_id = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = 'default'",
        )
          .bind(hours, nextRunAt, String(chatId))
          .run();
        schedule = await ensureDiscoveryScheduleRow(env, "default", String(chatId));
      } else {
        schedule = await updateDiscoveryPrompt(env, chatId, trimmed);
      }
    }
  }

  const tasteProfile = await ensureTasteProfileRow(env, "default");
  const card = renderDiscoveryCard(schedule, tasteProfile);
  await sendMessage(env, chatId, card.text, card.replyMarkup);
}

export async function handleDiscoveryCallback(env: RecommendationEnv, query: any) {
  const chat = query.message?.chat;
  const chatId = chat?.id;
  const messageId = query.message?.message_id;
  const fromId = String(query.from?.id || "");
  const data = String(query.data || "");

  if (
    !chatId ||
    !messageId ||
    chat?.type !== "private" ||
    fromId !== String(env.ADMIN_USER_ID || "")
  ) {
    await answerCallback(env, query.id, "Không có quyền thao tác.");
    return;
  }

  if (data === "disc:cancel_prompt") {
    await clearAdminState(env, fromId);
    await answerCallback(env, query.id, "Đã hủy.");
    await editMessage(env, chatId, messageId, "Đã hủy chỉnh sửa Discovery.");
    return;
  }

  let schedule = await ensureDiscoveryScheduleRow(env, "default", String(chatId));

  if (data === "disc:lim_custom") {
    await setAdminState(env, fromId, "discovery_await_limit", { message_id: messageId });
    await answerCallback(
      env,
      query.id,
      `Nhập số từ ${DISCOVERY_MIN_LIMIT} đến ${DISCOVERY_MAX_LIMIT}.`,
    );
    await sendMessage(
      env,
      chatId,
      [
        `✏️ Nhập số lượng tài khoản gợi ý mỗi đợt (${DISCOVERY_MIN_LIMIT}–${DISCOVERY_MAX_LIMIT}):`,
        `• Hiện tại: ${schedule.daily_limit} tài khoản/đợt`,
        "• Ví dụ: gõ `7`, `12`, hoặc `15`.",
      ].join("\n"),
      {
        inline_keyboard: [[{ text: "❌ Hủy", callback_data: "disc:cancel_prompt" }]],
      },
    );
    return;
  }

  if (data === "disc:prompt") {
    await setAdminState(env, fromId, "discovery_await_prompt", { message_id: messageId });
    await answerCallback(env, query.id, "Nhập 1 câu prompt tiêu chí mới.");
    const currentLine = schedule.prompt_text
      ? `• Prompt hiện tại: "${schedule.prompt_text.slice(0, 220)}"`
      : "• Hiện đang dùng chế độ: Tự động theo Hồ sơ sở thích";
    await sendMessage(
      env,
      chatId,
      [
        "✏️ Nhập 1 câu prompt chủ đề / tiêu chí cho Discovery tự động:",
        currentLine,
        "",
        'Ví dụ: "Kênh khoa học, công nghệ, AI nói tiếng Anh, giải thích dễ hiểu, không slideshow"',
        'Hoặc gõ "auto" để quay lại chế độ tự động theo gu sẵn có.',
      ].join("\n"),
      {
        inline_keyboard: [[{ text: "❌ Hủy", callback_data: "disc:cancel_prompt" }]],
      },
    );
    return;
  }

  if (data === "disc:run") {
    const res = await enqueueDiscoveryRequest(env, schedule, { force: true });
    if (!res.enqueued) {
      await answerCallback(env, query.id, "Đã có đợt Discovery đang xếp hàng hoặc đang chạy.");
      return;
    }
    await answerCallback(env, query.id, "Đã xếp hàng chạy Discovery ngay!");
    schedule = await ensureDiscoveryScheduleRow(env, "default", String(chatId));
    const tasteProfile = await ensureTasteProfileRow(env, "default");
    const card = renderDiscoveryCard(schedule, tasteProfile);
    await editMessage(env, chatId, messageId, card.text, card.replyMarkup);
    await sendMessage(
      env,
      chatId,
      `⏳ Đã xếp hàng chạy Discovery ngay (${schedule.daily_limit} tài khoản).\nRunner sẽ tự động tìm, kiểm chứng sâu Level 2, gửi video mẫu và trả kết quả tại đây.`,
    );
    return;
  }

  let toast = "Đã cập nhật Discovery.";
  if (data === "disc:toggle") {
    const nextEnabled = Number(schedule.enabled) === 1 ? 0 : 1;
    await env.DB.prepare(
      "UPDATE Discovery_Schedules SET enabled = ?, chat_id = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = 'default'",
    )
      .bind(nextEnabled, String(chatId))
      .run();
    toast = nextEnabled ? "Đã bật Discovery tự động!" : "Đã tạm tắt Discovery tự động.";
  } else if (data === "disc:clear_prompt") {
    await updateDiscoveryPrompt(env, chatId, "");
    toast = "Đã chuyển về chế độ theo gu sẵn có.";
  } else if (data.startsWith("disc:lim:")) {
    const n = Number(data.slice("disc:lim:".length));
    if (!Number.isInteger(n) || n < DISCOVERY_MIN_LIMIT || n > DISCOVERY_MAX_LIMIT) {
      await answerCallback(
        env,
        query.id,
        `Số lượng phải từ ${DISCOVERY_MIN_LIMIT} đến ${DISCOVERY_MAX_LIMIT}.`,
      );
      return;
    }
    await env.DB.prepare(
      "UPDATE Discovery_Schedules SET daily_limit = ?, chat_id = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = 'default'",
    )
      .bind(n, String(chatId))
      .run();
    toast = `Đã đặt gợi ý ${n} tài khoản/đợt.`;
  } else if (data.startsWith("disc:int:")) {
    const hours = Number(data.slice("disc:int:".length));
    if (!Number.isInteger(hours) || hours < 6 || hours > 720) {
      await answerCallback(env, query.id, "Tần suất không hợp lệ.");
      return;
    }
    const nextRunAt = schedule.last_run_at
      ? new Date(Date.parse(schedule.last_run_at) + hours * 3600 * 1000).toISOString()
      : null;
    await env.DB.prepare(
      "UPDATE Discovery_Schedules SET interval_hours = ?, next_run_at = ?, chat_id = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = 'default'",
    )
      .bind(hours, nextRunAt, String(chatId))
      .run();
    toast = `Đã đặt chạy ${formatDiscoveryIntervalLabel(hours)}.`;
  } else if (data.startsWith("disc:plat:")) {
    const code = data.slice("disc:plat:".length);
    const plat = CODE_TO_PLATFORM[code];
    if (!plat) {
      await answerCallback(env, query.id, "Nền tảng không hợp lệ.");
      return;
    }
    const currentPlats = sanitizePlatformsList(
      parseJsonSafe<RecommendationPlatform[]>(schedule.selected_platforms_json, ALL_PLATFORMS),
    );
    let nextPlats: RecommendationPlatform[];
    if (currentPlats.includes(plat)) {
      if (currentPlats.length <= 1) {
        await answerCallback(env, query.id, "Cần chọn ít nhất 1 nền tảng.");
        return;
      }
      nextPlats = currentPlats.filter((p) => p !== plat);
      toast = `Đã tắt ${PLATFORM_LABELS[plat]}.`;
    } else {
      nextPlats = ALL_PLATFORMS.filter((p) => p === plat || currentPlats.includes(p));
      toast = `Đã bật ${PLATFORM_LABELS[plat]}.`;
    }
    await env.DB.prepare(
      "UPDATE Discovery_Schedules SET selected_platforms_json = ?, chat_id = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = 'default'",
    )
      .bind(JSON.stringify(nextPlats), String(chatId))
      .run();
  } else {
    await answerCallback(env, query.id, "Thao tác không hợp lệ.");
    return;
  }

  schedule = await ensureDiscoveryScheduleRow(env, "default", String(chatId));
  const tasteProfile = await ensureTasteProfileRow(env, "default");
  const card = renderDiscoveryCard(schedule, tasteProfile);
  await answerCallback(env, query.id, toast);
  await editMessage(env, chatId, messageId, card.text, card.replyMarkup);
}

type TasteProfileStats = {
  source_account_count?: number;
  warehouse_video_count?: number;
  topics?: Record<string, number>;
  spoken_languages?: Record<string, number>;
  instruction_languages?: Record<string, number>;
  target_languages?: Record<string, number>;
  content_formats?: Record<string, number>;
  audio_types?: Record<string, number>;
  duration_buckets?: Record<string, number>;
  quality_grades?: Record<string, number>;
  platforms?: Record<string, number>;
  creator_types?: Record<string, number>;
  style_summaries?: string[];
  negative_signals?: {
    dismissed_account_count?: number;
    topics?: Record<string, number>;
    creator_types?: Record<string, number>;
    style_summaries?: string[];
  };
};

type TasteProfileSummary = {
  method?: string;
  preferred_topics?: string[];
  preferred_spoken_languages?: string[];
  preferred_target_languages?: string[];
  preferred_formats?: string[];
  preferred_platforms?: string[];
  preferred_creator_types?: string[];
  style_highlights?: string[];
  style_keywords?: string[];
  soft_avoid_topics?: string[];
  soft_avoid_creator_types?: string[];
  soft_avoid_keywords?: string[];
  summary_text?: string;
};

type TasteProfileSourcePreview = {
  profile_url: string;
  source_type: string;
  platform: string | null;
  handle: string | null;
  display_name: string | null;
  topic_ids: string[];
};

export type TasteProfileView = "overview" | "details" | "sources";

export type TasteProfileSnapshot = {
  profile: TasteProfileRow;
  liveSourceCount: number;
  approvedSourceCount: number;
  manualSourceCount: number;
  livePlatformCounts: Record<string, number>;
  liveDismissedCount: number;
  recentSources: TasteProfileSourcePreview[];
};

const AUDIO_TYPE_LABELS: Record<string, string> = {
  speech: "Giọng nói",
  voiceover: "Thuyết minh",
  mixed: "Giọng nói + nhạc",
  music_only: "Chỉ nhạc",
  silent: "Không tiếng",
};

const CREATOR_TYPE_LABELS: Record<string, string> = {
  individual: "Cá nhân",
  brand: "Thương hiệu",
  organization: "Tổ chức",
  media: "Truyền thông",
  aggregator: "Tổng hợp",
};

function inferPlatformFromUrl(rawUrl: string): string | null {
  const lower = rawUrl.toLowerCase();
  if (lower.includes("tiktok.com")) return "tiktok";
  if (lower.includes("youtube.com") || lower.includes("youtu.be")) return "youtube";
  if (lower.includes("douyin.com") || lower.includes("iesdouyin.com")) return "douyin";
  if (lower.includes("bilibili.com") || lower.includes("b23.tv")) return "bilibili";
  return null;
}

function formatPlatformDisplay(platform: string): string {
  return PLATFORM_LABELS[platform as RecommendationPlatform] || platform;
}

function formatWeightedEntries(
  weights: Record<string, number> | undefined,
  options: {
    limit?: number;
    labelFn?: (key: string) => string;
    mode?: "percent" | "percent_weight" | "count";
  } = {},
): string[] {
  if (!weights || typeof weights !== "object") return [];
  const entries = Object.entries(weights)
    .filter(([, val]) => typeof val === "number" && Number.isFinite(val) && val > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (!entries.length) return [];
  const total = entries.reduce((acc, [, val]) => acc + val, 0);
  const limit = options.limit ?? 6;
  const labelFn = options.labelFn ?? ((k: string) => k);
  const mode = options.mode ?? "percent";
  return entries.slice(0, limit).map(([key, val]) => {
    const label = labelFn(key);
    if (mode === "count") {
      return `${label} (${Math.round(val)})`;
    }
    const pct = total > 0 ? Math.round((val / total) * 100) : 0;
    if (mode === "percent_weight") {
      return `${label}: ${pct}% (${val.toFixed(1)})`;
    }
    return `${label} (${pct}%)`;
  });
}

async function safeEditMessage(
  env: RecommendationEnv,
  chatId: number | string,
  messageId: number,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
) {
  try {
    await editMessage(env, chatId, messageId, text, replyMarkup);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!msg.toLowerCase().includes("message is not modified")) {
      throw error;
    }
  }
}

async function loadTasteProfileSnapshot(
  env: RecommendationEnv,
  userId = "default",
  includeSources = false,
): Promise<TasteProfileSnapshot> {
  const profile = await ensureTasteProfileRow(env, userId);

  const countRow = await env.DB.prepare(
    `SELECT
       COUNT(*) AS total,
       COALESCE(SUM(CASE WHEN source_type = 'approved' THEN 1 ELSE 0 END), 0) AS approved_cnt,
       COALESCE(SUM(CASE WHEN source_type = 'manual_link' THEN 1 ELSE 0 END), 0) AS manual_cnt
     FROM User_Taste_Sources
     WHERE user_id = ?`,
  )
    .bind(userId)
    .first<{ total: number; approved_cnt: number; manual_cnt: number }>();

  const dismissedRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt
     FROM Recommendation_Candidates c
     JOIN Recommendation_Requests r ON r.request_id = c.request_id
     WHERE r.user_id = ? AND c.user_action = 'dismissed'`,
  )
    .bind(userId)
    .first<{ cnt: number }>();

  const livePlatformCounts: Record<string, number> = {};
  const recentSources: TasteProfileSourcePreview[] = [];

  if (includeSources) {
    const platformRows = await env.DB.prepare(
      `SELECT
         COALESCE(a.platform, '') AS platform,
         s.profile_url
       FROM User_Taste_Sources s
       LEFT JOIN Accounts a
         ON (s.account_key IS NOT NULL AND a.account_key = s.account_key)
         OR (s.account_key IS NULL AND a.profile_url = s.profile_url)
       WHERE s.user_id = ?`,
    )
      .bind(userId)
      .all<{ platform: string; profile_url: string }>();

    for (const row of platformRows.results) {
      const plat =
        (row.platform || "").trim().toLowerCase() ||
        inferPlatformFromUrl(row.profile_url) ||
        "other";
      livePlatformCounts[plat] = (livePlatformCounts[plat] || 0) + 1;
    }

    const previewRows = await env.DB.prepare(
      `SELECT
         s.profile_url,
         s.source_type,
         a.platform,
         a.handle,
         a.display_name,
         aa.topic_ids
       FROM User_Taste_Sources s
       LEFT JOIN Accounts a
         ON (s.account_key IS NOT NULL AND a.account_key = s.account_key)
         OR (s.account_key IS NULL AND a.profile_url = s.profile_url)
       LEFT JOIN Account_Assessments aa
         ON aa.account_key = COALESCE(s.account_key, a.account_key)
         AND aa.version = (
           SELECT MAX(aa2.version)
           FROM Account_Assessments aa2
           WHERE aa2.account_key = COALESCE(s.account_key, a.account_key)
         )
       WHERE s.user_id = ?
       ORDER BY s.saved_at DESC, s.profile_url ASC
       LIMIT 15`,
    )
      .bind(userId)
      .all<any>();

    for (const row of previewRows.results) {
      recentSources.push({
        profile_url: String(row.profile_url || ""),
        source_type: String(row.source_type || "manual_link"),
        platform: row.platform
          ? String(row.platform).toLowerCase()
          : inferPlatformFromUrl(String(row.profile_url || "")),
        handle: row.handle ? String(row.handle) : null,
        display_name: row.display_name ? String(row.display_name) : null,
        topic_ids: parseJsonSafe<string[]>(row.topic_ids, []),
      });
    }
  }

  return {
    profile,
    liveSourceCount: Number(countRow?.total ?? 0),
    approvedSourceCount: Number(countRow?.approved_cnt ?? 0),
    manualSourceCount: Number(countRow?.manual_cnt ?? 0),
    livePlatformCounts,
    liveDismissedCount: Number(dismissedRow?.cnt ?? 0),
    recentSources,
  };
}

function buildTasteProfileKeyboard(view: TasteProfileView): TelegramReplyMarkup {
  const navRow: TelegramInlineButton[] = [];
  if (view !== "overview") {
    navRow.push({ text: "⬅️ Tổng quan", callback_data: "prof:overview" });
  }
  if (view !== "details") {
    navRow.push({ text: "📊 Chi tiết video", callback_data: "prof:details" });
  }
  if (view !== "sources") {
    navRow.push({ text: "📋 Kênh nguồn", callback_data: "prof:sources" });
  }
  const actionRow: TelegramInlineButton[] = [
    { text: "🔄 Cập nhật từ kho video", callback_data: "prof:rebuild" },
    { text: "🔃 Tải lại", callback_data: `prof:refresh:${view}` },
  ];
  return { inline_keyboard: [navRow, actionRow] };
}

export function renderTasteProfileCard(
  snapshot: TasteProfileSnapshot,
  view: TasteProfileView = "overview",
): { text: string; replyMarkup: TelegramReplyMarkup } {
  const { profile } = snapshot;
  const stats = parseJsonSafe<TasteProfileStats>(profile.deterministic_stats_json, {});
  const summary = parseJsonSafe<TasteProfileSummary>(profile.profile_summary_json, {});
  const isBuilt = profile.built_revision > 0;
  const isPendingUpdate = profile.built_revision < profile.source_revision;
  const builtAccountCount =
    typeof stats.source_account_count === "number"
      ? stats.source_account_count
      : profile.source_account_count;
  const warehouseVideoCount =
    typeof stats.warehouse_video_count === "number" ? stats.warehouse_video_count : 0;
  const dismissedCount =
    typeof stats.negative_signals?.dismissed_account_count === "number"
      ? stats.negative_signals.dismissed_account_count
      : snapshot.liveDismissedCount;

  const statusLine = !isBuilt
    ? "⏳ Chưa dựng (Runner sẽ tự dựng từ kho video ở chu kỳ kế tiếp ~30 giây)"
    : isPendingUpdate
      ? `⏳ Đang chờ cập nhật mới (đã dựng v${profile.built_revision} / nguồn v${profile.source_revision})`
      : `✅ Đã đồng bộ (v${profile.built_revision})`;

  if (view === "sources") {
    const lines: string[] = [
      `📋 Kênh nguồn đang xây hồ sơ (${snapshot.liveSourceCount} kênh)`,
      `• Trạng thái hồ sơ: ${statusLine}`,
      `• Phân loại nguồn: ${snapshot.approvedSourceCount} đã duyệt | ${snapshot.manualSourceCount} link đã lưu`,
    ];
    const platSummary = formatWeightedEntries(snapshot.livePlatformCounts, {
      limit: 6,
      labelFn: formatPlatformDisplay,
      mode: "count",
    });
    if (platSummary.length) {
      lines.push(`• Theo nền tảng: ${platSummary.join(", ")}`);
    }
    if (snapshot.liveDismissedCount > 0) {
      lines.push(`• Kênh đã bấm 👎 Bỏ (tín hiệu giảm ưu tiên nhẹ): ${snapshot.liveDismissedCount}`);
    }
    lines.push("");
    if (!snapshot.recentSources.length) {
      lines.push("Chưa có kênh nguồn nào trong hệ thống. Hãy lưu link hoặc duyệt kênh mới.");
    } else {
      lines.push(`Kênh gần nhất (${snapshot.recentSources.length}/${snapshot.liveSourceCount}):`);
      for (const src of snapshot.recentSources) {
        const platTag = src.platform ? formatPlatformDisplay(src.platform) : "Social";
        const namePart = src.handle
          ? `@${src.handle.replace(/^@/, "")}`
          : src.display_name || src.profile_url;
        const topicPart = src.topic_ids.length ? ` — ${src.topic_ids.slice(0, 2).join(", ")}` : "";
        const typeTag = src.source_type === "approved" ? "duyệt" : "lưu";
        lines.push(`• [${platTag}] ${namePart} (${typeTag})${topicPart}`);
      }
      if (snapshot.liveSourceCount > snapshot.recentSources.length) {
        lines.push(
          `... và còn ${snapshot.liveSourceCount - snapshot.recentSources.length} kênh khác.`,
        );
      }
    }
    return { text: lines.join("\n"), replyMarkup: buildTasteProfileKeyboard("sources") };
  }

  if (view === "details") {
    const versionTag = isBuilt ? `v${profile.built_revision}` : "chưa dựng";
    const lines: string[] = [
      `📊 Chi tiết thống kê từ kho video (${versionTag})`,
      `• Trạng thái: ${statusLine}`,
      `• Dữ liệu: ${builtAccountCount} kênh nguồn | ${warehouseVideoCount} video đã phân tích`,
    ];
    if (profile.warehouse_fingerprint) {
      lines.push(`• Mã kho video: ${profile.warehouse_fingerprint.slice(0, 12)}`);
    }
    if (isBuilt) {
      lines.push(`• Cập nhật gần nhất: ${formatUtcPlus7Timestamp(profile.updated_at)}`);
    }

    if (!isBuilt) {
      lines.push(
        "",
        "Chưa có số liệu video warehouse được đồng bộ. Bấm «🔄 Cập nhật từ kho video» hoặc chờ Runner chạy chu kỳ kế tiếp (~30 giây), rồi bấm «🔃 Tải lại».",
      );
      return { text: lines.join("\n"), replyMarkup: buildTasteProfileKeyboard("details") };
    }

    const topicLines = formatWeightedEntries(stats.topics, {
      limit: 10,
      mode: "percent_weight",
    });
    if (topicLines.length) {
      lines.push("", "📌 Chủ đề (cân bằng theo từng kênh):");
      for (const item of topicLines) lines.push(`• ${item}`);
    }

    const gradeItems = formatWeightedEntries(stats.quality_grades, { limit: 6 });
    const durationItems = formatWeightedEntries(stats.duration_buckets, { limit: 5 });
    const audioItems = formatWeightedEntries(stats.audio_types, {
      limit: 5,
      labelFn: (k) => AUDIO_TYPE_LABELS[k] || k,
    });
    const formatItems = formatWeightedEntries(stats.content_formats, { limit: 6 });
    const detailBits: string[] = [];
    if (gradeItems.length) detailBits.push(`• Điểm chất lượng video: ${gradeItems.join(", ")}`);
    if (durationItems.length) detailBits.push(`• Thời lượng video: ${durationItems.join(", ")}`);
    if (audioItems.length) detailBits.push(`• Kiểu âm thanh: ${audioItems.join(", ")}`);
    if (formatItems.length) detailBits.push(`• Định dạng video: ${formatItems.join(", ")}`);
    if (detailBits.length) {
      lines.push("", "🎬 Đặc trưng video đã lưu:", ...detailBits);
    }

    const highlights = (stats.style_summaries || summary.style_highlights || []).slice(0, 4);
    if (highlights.length) {
      lines.push("", "🎨 Phong cách quan sát từ các kênh:");
      for (const h of highlights) {
        lines.push(`• ${String(h).slice(0, 160)}`);
      }
    }

    const negTopics = formatWeightedEntries(stats.negative_signals?.topics, { limit: 5 });
    const negCreators = formatWeightedEntries(stats.negative_signals?.creator_types, {
      limit: 4,
      labelFn: (k) => CREATOR_TYPE_LABELS[k] || k,
    });
    if (dismissedCount > 0 || negTopics.length || negCreators.length) {
      lines.push("", `🔇 Tín hiệu từ kênh đã bỏ (${dismissedCount} kênh):`);
      if (negTopics.length) lines.push(`• Chủ đề ít ưu tiên: ${negTopics.join(", ")}`);
      if (negCreators.length) lines.push(`• Kiểu creator ít ưu tiên: ${negCreators.join(", ")}`);
    }

    return { text: lines.join("\n"), replyMarkup: buildTasteProfileKeyboard("details") };
  }

  // Overview view
  const versionTag = isBuilt ? `v${profile.built_revision}` : "chưa dựng";
  const lines: string[] = [
    `🧠 Hồ sơ sở thích của bạn (${versionTag})`,
    `• Trạng thái: ${statusLine}`,
  ];

  if (!isBuilt) {
    lines.push(
      `• Nguồn hiện có: ${snapshot.liveSourceCount} kênh đã lưu/duyệt${
        snapshot.liveDismissedCount > 0 ? ` | ${snapshot.liveDismissedCount} kênh đã bỏ` : ""
      }`,
      "",
      "Hồ sơ sở thích được Runner tự động xây dựng từ các video đã tải về kho local (`warehouse.sqlite3`) và danh sách kênh bạn đang theo dõi.",
      "💡 Bấm «🔄 Cập nhật từ kho video» hoặc chờ ~30 giây rồi bấm «🔃 Tải lại» để xem hồ sơ mới nhất.",
    );
    return { text: lines.join("\n"), replyMarkup: buildTasteProfileKeyboard("overview") };
  }

  const liveDeltaNote =
    snapshot.liveSourceCount !== builtAccountCount
      ? ` (hiện có ${snapshot.liveSourceCount} kênh)`
      : "";
  const methodLabel =
    summary.method === "llm_summary"
      ? "AI tóm tắt + thống kê kho video"
      : "Thống kê tự động từ kho video";

  lines.push(
    `• Nguồn dữ liệu: ${builtAccountCount} kênh nguồn${liveDeltaNote} | ${warehouseVideoCount} video đã lưu & phân tích`,
    `• Phương pháp: ${methodLabel}`,
    `• Cập nhật gần nhất: ${formatUtcPlus7Timestamp(profile.updated_at)}`,
  );

  const profileText = (profile.profile_text || summary.summary_text || "").trim();
  if (profileText) {
    lines.push("", "📝 Tóm tắt hồ sơ (AI rút ra từ video đã lưu):", profileText.slice(0, 900));
  }

  const topTopics = formatWeightedEntries(stats.topics, { limit: 6 });
  const topicText = topTopics.length
    ? topTopics.join(", ")
    : (summary.preferred_topics || []).slice(0, 6).join(", ");
  if (topicText) {
    lines.push("", `📌 Chủ đề nổi bật: ${topicText}`);
  }

  const spokenLangs = formatWeightedEntries(stats.spoken_languages, {
    limit: 4,
    labelFn: (c) => LANGUAGE_LABELS[c] || c,
  });
  const targetLangs = formatWeightedEntries(stats.target_languages, {
    limit: 4,
    labelFn: (c) => LANGUAGE_LABELS[c] || c,
  });
  const instrLangs = formatWeightedEntries(stats.instruction_languages, {
    limit: 4,
    labelFn: (c) => LANGUAGE_LABELS[c] || c,
  });
  if (spokenLangs.length) {
    lines.push(`🗣️ Ngôn ngữ nói: ${spokenLangs.join(", ")}`);
  } else if (summary.preferred_spoken_languages?.length) {
    lines.push(
      `🗣️ Ngôn ngữ nói: ${summary.preferred_spoken_languages
        .slice(0, 4)
        .map((c) => LANGUAGE_LABELS[c] || c)
        .join(", ")}`,
    );
  }
  if (targetLangs.length) {
    lines.push(`🎯 Ngôn ngữ mục tiêu (học/dạy): ${targetLangs.join(", ")}`);
  }
  if (instrLangs.length) {
    lines.push(`📖 Ngôn ngữ giảng giải: ${instrLangs.join(", ")}`);
  }

  const formats = formatWeightedEntries(stats.content_formats, { limit: 3 });
  const durations = formatWeightedEntries(stats.duration_buckets, { limit: 3 });
  const audioTypes = formatWeightedEntries(stats.audio_types, {
    limit: 3,
    labelFn: (k) => AUDIO_TYPE_LABELS[k] || k,
  });
  const videoParts: string[] = [];
  if (formats.length) videoParts.push(`Định dạng: ${formats.join(", ")}`);
  if (durations.length) videoParts.push(`Thời lượng: ${durations.join(", ")}`);
  if (audioTypes.length) videoParts.push(`Âm thanh: ${audioTypes.join(", ")}`);
  if (videoParts.length) {
    lines.push(`🎬 Gu video: ${videoParts.join(" | ")}`);
  }

  const platforms = formatWeightedEntries(stats.platforms, {
    limit: 4,
    labelFn: formatPlatformDisplay,
    mode: "count",
  });
  const creators = formatWeightedEntries(stats.creator_types, {
    limit: 3,
    labelFn: (k) => CREATOR_TYPE_LABELS[k] || k,
  });
  if (platforms.length) {
    lines.push(`📱 Nền tảng: ${platforms.join(", ")}`);
  }
  if (creators.length) {
    lines.push(`👤 Kiểu creator: ${creators.join(", ")}`);
  }

  const styleKeywords = (summary.style_keywords || []).filter(Boolean).slice(0, 8);
  if (styleKeywords.length) {
    lines.push(`✨ Từ khóa phong cách: ${styleKeywords.join(", ")}`);
  }

  const softAvoidBits = [
    ...(summary.soft_avoid_topics || []).slice(0, 4),
    ...(summary.soft_avoid_creator_types || []).slice(0, 2).map((k) => CREATOR_TYPE_LABELS[k] || k),
    ...(summary.soft_avoid_keywords || []).slice(0, 4),
  ];
  if (softAvoidBits.length || dismissedCount > 0) {
    const avoidDetail = softAvoidBits.length
      ? softAvoidBits.join(", ")
      : "chưa có mẫu nổi bật (chỉ giảm ưu tiên nhẹ)";
    lines.push(`🔇 Ít ưu tiên (${dismissedCount} kênh đã bỏ): ${avoidDetail}`);
  }

  return { text: lines.join("\n"), replyMarkup: buildTasteProfileKeyboard("overview") };
}

export async function handleProfileCommand(
  env: RecommendationEnv,
  message: { chat?: { id?: number | string }; from?: { id?: number | string } },
) {
  const chatId = message.chat?.id;
  if (!chatId) return;
  const snapshot = await loadTasteProfileSnapshot(env, "default", false);
  const card = renderTasteProfileCard(snapshot, "overview");
  await sendMessage(env, chatId, card.text, card.replyMarkup);
}

export async function handleProfileCallback(env: RecommendationEnv, query: any) {
  const chat = query.message?.chat;
  const chatId = chat?.id;
  const messageId = query.message?.message_id;
  const fromId = String(query.from?.id || "");
  const data = String(query.data || "");

  if (
    !chatId ||
    !messageId ||
    chat?.type !== "private" ||
    fromId !== String(env.ADMIN_USER_ID || "")
  ) {
    await answerCallback(env, query.id, "Không có quyền thao tác.");
    return;
  }

  let view: TasteProfileView = "overview";
  let toast = "";

  if (data === "prof:overview") {
    view = "overview";
  } else if (data === "prof:details") {
    view = "details";
  } else if (data === "prof:sources") {
    view = "sources";
  } else if (data.startsWith("prof:refresh:")) {
    const target = data.slice("prof:refresh:".length);
    view = target === "details" || target === "sources" ? target : "overview";
    toast = "Đã tải dữ liệu hồ sơ mới nhất.";
  } else if (data === "prof:rebuild") {
    const profile = await ensureTasteProfileRow(env, "default");
    if (profile.built_revision < profile.source_revision) {
      toast = "Đã có lịch chờ Runner cập nhật — bấm Tải lại sau ~30 giây nhé.";
    } else {
      await env.DB.prepare(
        "UPDATE User_Taste_Profiles SET source_revision = source_revision + 1, updated_at = CURRENT_TIMESTAMP WHERE user_id = 'default'",
      ).run();
      toast = "Đã yêu cầu Runner dựng lại hồ sơ từ kho video (~30 giây).";
    }
    view = "overview";
  } else {
    await answerCallback(env, query.id, "Thao tác không hợp lệ.");
    return;
  }

  const snapshot = await loadTasteProfileSnapshot(env, "default", view === "sources");
  const card = renderTasteProfileCard(snapshot, view);
  await answerCallback(env, query.id, toast || undefined);
  await safeEditMessage(env, chatId, messageId, card.text, card.replyMarkup);
}

export async function handleRecommendationCallback(env: RecommendationEnv, query: any) {
  const chat = query.message?.chat;
  const chatId = chat?.id;
  const messageId = query.message?.message_id;
  const fromId = String(query.from?.id || "");
  const data = String(query.data || "");

  // Enforce private chat from ADMIN_USER_ID only for rec: callbacks.
  if (
    !chatId ||
    !messageId ||
    chat?.type !== "private" ||
    fromId !== String(env.ADMIN_USER_ID || "")
  ) {
    await answerCallback(env, query.id, "Không có quyền thao tác.");
    return;
  }

  if (data === "rec:cancel_prompt") {
    await clearAdminState(env, fromId);
    await answerCallback(env, query.id, "Đã hủy.");
    await editMessage(env, chatId, messageId, "Đã hủy tìm tài khoản mới.");
    return;
  }

  if (data === "rec:sim") {
    await answerCallback(env, query.id, "Đang tạo bản nháp...");
    const stateRow = await env.DB.prepare("SELECT payload FROM Admin_State WHERE user_id = ?")
      .bind(fromId)
      .first<{ payload: string }>();
    const payload = parseJsonSafe<Record<string, unknown>>(stateRow?.payload, {});
    const editingId =
      typeof payload.editing_request_id === "string" ? payload.editing_request_id : undefined;
    await editMessage(env, chatId, messageId, "✨ Đã chọn chế độ: Chỉ tìm tương tự lịch sử.");
    await createDraftFromQuery(
      env,
      chatId,
      fromId,
      "Tìm tài khoản mới tương tự hồ sơ sở thích lịch sử",
      "similar_only",
      editingId,
    );
    return;
  }

  // Candidate -> dismiss / hide unwanted recommendation and record gentle negative taste signal
  if (data.startsWith("rec:rm:")) {
    const candidateId = data.slice("rec:rm:".length).trim();
    const candidate = await env.DB.prepare(
      "SELECT * FROM Recommendation_Candidates WHERE candidate_id = ?",
    )
      .bind(candidateId)
      .first<RecommendationCandidateRow>();
    if (!candidate) {
      await answerCallback(env, query.id, "Không tìm thấy ứng viên này.");
      return;
    }
    if (candidate.user_action === "dismissed") {
      await answerCallback(env, query.id, "Đã bỏ qua kênh này rồi.");
      return;
    }
    if (candidate.user_action === "enqueued") {
      await answerCallback(env, query.id, "Kênh này đã được đưa vào hàng duyệt.");
      return;
    }
    const res = await env.DB.prepare(
      "UPDATE Recommendation_Candidates SET user_action = 'dismissed', action_at = CURRENT_TIMESTAMP WHERE candidate_id = ? AND user_action = 'pending'",
    )
      .bind(candidateId)
      .run();
    if (!res.meta.changes) {
      await answerCallback(env, query.id, "Trạng thái ứng viên đã thay đổi.");
      return;
    }
    await answerCallback(env, query.id, "Đã bỏ qua (sẽ không gợi ý lại).");
    const updatedMsg = await loadAndRenderRequestSummary(
      env,
      candidate.request_id,
      candidate.rank_order,
    );
    if (updatedMsg) {
      try {
        await editMessage(env, chatId, messageId, updatedMsg.text, updatedMsg.replyMarkup);
      } catch (err) {
        console.error("recommendation_dismiss_edit_failed", err);
      }
    }
    return;
  }

  // Candidate -> direct auto-approve (instant from saved Level 2 assessment, or silent backend fill-in)
  if (data.startsWith("rec:in:")) {
    const candidateId = data.slice("rec:in:".length).trim();
    const candidate = await env.DB.prepare(
      "SELECT * FROM Recommendation_Candidates WHERE candidate_id = ?",
    )
      .bind(candidateId)
      .first<RecommendationCandidateRow>();
    if (!candidate) {
      await answerCallback(env, query.id, "Không tìm thấy ứng viên này.");
      return;
    }
    if (candidate.user_action === "dismissed") {
      await answerCallback(env, query.id, "Kênh này đã bị bỏ qua trước đó.");
      return;
    }
    if (candidate.user_action === "enqueued") {
      await answerCallback(env, query.id, "Kênh này đã được duyệt rồi.");
      return;
    }

    const markApprovedAndRefresh = async () => {
      await env.DB.prepare(
        "UPDATE Recommendation_Candidates SET user_action = 'enqueued', action_at = CURRENT_TIMESTAMP WHERE candidate_id = ? AND user_action = 'pending'",
      )
        .bind(candidateId)
        .run();
      const updatedMsg = await loadAndRenderRequestSummary(
        env,
        candidate.request_id,
        candidate.rank_order,
      );
      if (updatedMsg) {
        try {
          await editMessage(env, chatId, messageId, updatedMsg.text, updatedMsg.replyMarkup);
        } catch {
          // Best-effort UI refresh.
        }
      }
    };

    let parsedIntake = sourceUrl(candidate.profile_url);
    if (candidate.matched_post_url) {
      try {
        parsedIntake = sourceUrl(candidate.matched_post_url);
      } catch {
        parsedIntake = sourceUrl(candidate.profile_url);
      }
    }

    const dup = await inspectIntakeDuplicate(env, parsedIntake);
    if (dup?.status === "already_monitored") {
      await markApprovedAndRefresh();
      await answerCallback(env, query.id, "Kênh đã được theo dõi trước đó.");
      await sendMessage(
        env,
        chatId,
        `ℹ️ Kênh ${candidate.profile_url} đã nằm trong danh sách theo dõi rồi.`,
      );
      return;
    }
    if (dup?.status === "pending_review" && dup.review_id) {
      try {
        const finalStatus = await decide(env, dup.review_id, "approved", fromId);
        await markApprovedAndRefresh();
        await answerCallback(env, query.id, "Đã duyệt & thêm vào theo dõi!");
        await sendMessage(
          env,
          chatId,
          `✅ Đã duyệt (${finalStatus}) và thêm ${candidate.display_name || candidate.profile_url} vào danh sách theo dõi!\n• Kênh: ${candidate.profile_url}`,
        );
        return;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        await markApprovedAndRefresh();
        await answerCallback(env, query.id, "Cần kiểm tra nhãn/pool trước khi duyệt.");
        await sendMessage(
          env,
          chatId,
          `⚠️ Kênh ${candidate.profile_url} đang chờ duyệt nhưng chưa thể tự approve (${reason}).`,
        );
        await sendReview(env, dup.review_id, chatId).catch(() => undefined);
        return;
      }
    }
    if (dup && ["already_queued", "already_running", "queued", "running"].includes(dup.status)) {
      await markApprovedAndRefresh();
      await answerCallback(env, query.id, "Backend đang xử lý kênh này.");
      await sendMessage(
        env,
        chatId,
        `ℹ️ Kênh ${candidate.profile_url} hiện đang được backend xử lý (${dup.status}).`,
      );
      return;
    }

    // Fast path: reuse Level 2 assessment already collected during /find_new -> instant approve!
    const evidence = parseJsonSafe<Record<string, any>>(candidate.evidence_json, {});
    const savedAssessment =
      evidence?.assessment_payload && typeof evidence.assessment_payload === "object"
        ? evidence.assessment_payload
        : null;
    if (savedAssessment) {
      let reviewId: string | null = null;
      try {
        reviewId = await importAssessment(env, savedAssessment);
      } catch (err) {
        console.error("recommendation_direct_import_fallback", err);
      }
      if (reviewId) {
        await markApprovedAndRefresh();
        try {
          const finalStatus = await decide(env, reviewId, "approved", fromId);
          const langs = Array.isArray(savedAssessment.language)
            ? savedAssessment.language.join(", ")
            : "";
          const topicIds = Array.isArray(savedAssessment.topics)
            ? savedAssessment.topics.join(", ")
            : "";
          const labelName = candidate.display_name || candidate.profile_url;
          await answerCallback(env, query.id, "Đã duyệt & thêm vào theo dõi!");
          await sendMessage(
            env,
            chatId,
            [
              `✅ Đã duyệt (${finalStatus}) & thêm ${labelName} vào danh sách theo dõi!`,
              `• Kênh: ${candidate.profile_url}`,
              ...(topicIds ? [`• Chủ đề: ${topicIds}`] : []),
              ...(langs ? [`• Ngôn ngữ: ${langs}`] : []),
            ].join("\n"),
          );
          return;
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          await answerCallback(env, query.id, "Đã lưu hồ sơ, cần xử lý nhãn/pool.");
          await sendMessage(
            env,
            chatId,
            `⚠️ Đã lưu hồ sơ ${candidate.profile_url} nhưng chưa thể tự approve (${reason}). Dùng thẻ bên dưới để gắn nhãn/duyệt nhanh nhé.`,
          );
          await sendReview(env, reviewId, chatId).catch(() => undefined);
          return;
        }
      }
    }

    // Fallback path (older recommendation cards without saved assessment_payload):
    // enqueue silent backend fill-in job that auto-approves without resending sample posts.
    const job = await enqueue(env, parsedIntake.url, "shared", "rec_auto_approve");
    await markApprovedAndRefresh();
    await answerCallback(env, query.id, "Đã duyệt — backend đang tự hoàn thiện hồ sơ.");
    await sendMessage(
      env,
      chatId,
      `✅ Đã xác nhận duyệt ${candidate.display_name || candidate.profile_url}.\nBackend sẽ tự hoàn thiện thông tin và tự động approve vào danh sách theo dõi (không gửi lại video mẫu, job ${job?.job_id || "queued"}).`,
    );
    return;
  }

  // Version-locked draft callbacks: rec:<action>:<request_id>:<draft_version>[:<arg>]
  const parts = data.split(":");
  const action = parts[1];
  const requestId = parts[2];
  const version = Number(parts[3]);
  const arg = parts[4] || "";

  if (!requestId || !Number.isInteger(version) || version < 1) {
    await answerCallback(env, query.id, "Nút không hợp lệ.");
    return;
  }

  const row = await env.DB.prepare("SELECT * FROM Recommendation_Requests WHERE request_id = ?")
    .bind(requestId)
    .first<RecommendationRequestRow>();
  if (!row || row.status !== "draft" || row.draft_version !== version) {
    await answerCallback(
      env,
      query.id,
      "Bản nháp này đã cũ hoặc đã được xác nhận/hủy. Vui lòng thao tác trên bản mới nhất.",
    );
    return;
  }

  if (action === "x") {
    const res = await env.DB.prepare(
      "UPDATE Recommendation_Requests SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE request_id = ? AND status = 'draft' AND draft_version = ?",
    )
      .bind(requestId, version)
      .run();
    if (!res.meta.changes) {
      await answerCallback(env, query.id, "Bản nháp đã thay đổi.");
      return;
    }
    await answerCallback(env, query.id, "Đã hủy.");
    await editMessage(env, chatId, messageId, "❌ Đã hủy yêu cầu tìm tài khoản mới.");
    return;
  }

  if (action === "edit") {
    await answerCallback(env, query.id, "Nhập lại nhu cầu mới...");
    await editMessage(
      env,
      chatId,
      messageId,
      `✏️ Đang sửa bản nháp v${version}. Hãy gửi yêu cầu mới bên dưới.`,
    );
    await promptFindNew(env, chatId, fromId, requestId);
    return;
  }

  if (action === "p") {
    const platform = CODE_TO_PLATFORM[arg];
    if (!platform) {
      await answerCallback(env, query.id, "Nền tảng không hợp lệ.");
      return;
    }
    const current = parseJsonSafe<RecommendationPlatform[]>(row.selected_platforms_json, []);
    const next = current.includes(platform)
      ? current.filter((p) => p !== platform)
      : [...current, platform];
    const ordered = ALL_PLATFORMS.filter((p) => next.includes(p));
    const res = await env.DB.prepare(
      "UPDATE Recommendation_Requests SET selected_platforms_json = ?, draft_version = draft_version + 1, updated_at = CURRENT_TIMESTAMP WHERE request_id = ? AND status = 'draft' AND draft_version = ?",
    )
      .bind(JSON.stringify(ordered), requestId, version)
      .run();
    if (!res.meta.changes) {
      await answerCallback(env, query.id, "Bản nháp đã thay đổi, thử lại.");
      return;
    }
    const updated = await env.DB.prepare(
      "SELECT * FROM Recommendation_Requests WHERE request_id = ?",
    )
      .bind(requestId)
      .first<RecommendationRequestRow>();
    const tasteProfile = await ensureTasteProfileRow(env, row.user_id);
    if (updated) {
      const card = renderDraftCard(updated, tasteProfile);
      await answerCallback(env, query.id, `${PLATFORM_LABELS[platform]} cập nhật.`);
      await editMessage(env, chatId, messageId, card.text, card.replyMarkup);
    }
    return;
  }

  if (action === "c") {
    const constraints = parseJsonSafe<ParsedConstraints>(row.parsed_constraints_json, {
      topic: null,
      spoken_language: null,
      instruction_language: null,
      target_language: null,
      location: null,
      location_scope: null,
      format: "any",
      exclude_traits: [],
      style_notes: null,
    });
    const unresolved = new Set(parseJsonSafe<string[]>(row.unresolved_fields_json, []));
    const details = { ...(constraints.unresolved_details || {}) };
    let platforms = parseJsonSafe<RecommendationPlatform[]>(row.selected_platforms_json, []);

    if (arg === "loc_cr") {
      constraints.location_scope = "creator_location";
      unresolved.delete("location_scope");
      delete details.location_scope;
    } else if (arg === "loc_ct") {
      constraints.location_scope = "content_location";
      unresolved.delete("location_scope");
      delete details.location_scope;
    } else if (arg === "loc_rm") {
      constraints.location = null;
      constraints.location_scope = null;
      unresolved.delete("location_scope");
      delete details.location_scope;
    } else if (arg === "fmt_vid") {
      constraints.format = "video";
      unresolved.delete("format");
      delete details.format;
      platforms = recommendPlatforms(constraints);
    } else if (arg === "fmt_img") {
      constraints.format = "image_album";
      unresolved.delete("format");
      delete details.format;
      platforms = recommendPlatforms(constraints);
    } else if (arg === "fmt_any") {
      constraints.format = "any";
      unresolved.delete("format");
      delete details.format;
      platforms = recommendPlatforms(constraints);
    } else if (arg === "ex_style") {
      const rawEx = details.exclude_traits;
      if (rawEx) {
        constraints.style_notes = constraints.style_notes
          ? `${constraints.style_notes}; tránh: ${rawEx}`
          : `tránh: ${rawEx}`;
      }
      unresolved.delete("exclude_traits");
      delete details.exclude_traits;
    } else if (arg === "ex_drop") {
      unresolved.delete("exclude_traits");
      delete details.exclude_traits;
    } else if (arg === "lang_rm") {
      unresolved.delete("spoken_language");
      unresolved.delete("target_language");
      delete details.spoken_language;
      delete details.target_language;
    } else {
      await answerCallback(env, query.id, "Tùy chọn làm rõ không hợp lệ.");
      return;
    }

    if (Object.keys(details).length > 0) {
      constraints.unresolved_details = details;
    } else {
      delete constraints.unresolved_details;
    }

    const res = await env.DB.prepare(
      "UPDATE Recommendation_Requests SET parsed_constraints_json = ?, unresolved_fields_json = ?, selected_platforms_json = ?, draft_version = draft_version + 1, updated_at = CURRENT_TIMESTAMP WHERE request_id = ? AND status = 'draft' AND draft_version = ?",
    )
      .bind(
        JSON.stringify(constraints),
        JSON.stringify(Array.from(unresolved)),
        JSON.stringify(platforms),
        requestId,
        version,
      )
      .run();
    if (!res.meta.changes) {
      await answerCallback(env, query.id, "Bản nháp đã thay đổi.");
      return;
    }
    const updated = await env.DB.prepare(
      "SELECT * FROM Recommendation_Requests WHERE request_id = ?",
    )
      .bind(requestId)
      .first<RecommendationRequestRow>();
    const tasteProfile = await ensureTasteProfileRow(env, row.user_id);
    if (updated) {
      const card = renderDraftCard(updated, tasteProfile);
      await answerCallback(env, query.id, "Đã làm rõ điều kiện.");
      await editMessage(env, chatId, messageId, card.text, card.replyMarkup);
    }
    return;
  }

  if (action === "go") {
    const unresolved = parseJsonSafe<string[]>(row.unresolved_fields_json, []);
    const selectedPlatforms = parseJsonSafe<RecommendationPlatform[]>(
      row.selected_platforms_json,
      [],
    );
    if (unresolved.length > 0) {
      await answerCallback(env, query.id, "Còn điều kiện cần làm rõ trước khi tìm.");
      return;
    }
    if (!selectedPlatforms.length) {
      await answerCallback(env, query.id, "Vui lòng chọn ít nhất 1 nền tảng.");
      return;
    }
    // Atomic single-transition guard against double-clicks and stale versions.
    const res = await env.DB.prepare(
      "UPDATE Recommendation_Requests SET status = 'queued', updated_at = CURRENT_TIMESTAMP WHERE request_id = ? AND status = 'draft' AND draft_version = ? AND unresolved_fields_json = '[]' AND selected_platforms_json != '[]'",
    )
      .bind(requestId, version)
      .run();
    if (!res.meta.changes) {
      await answerCallback(env, query.id, "Yêu cầu này đã được xếp hàng hoặc đã cũ.");
      return;
    }
    await clearAdminState(env, fromId);
    await answerCallback(env, query.id, "Đã xếp hàng tìm kiếm!");
    const platText = selectedPlatforms.map((p) => PLATFORM_LABELS[p] || p).join(", ");
    await editMessage(
      env,
      chatId,
      messageId,
      `⏳ Đã chốt bản nháp v${version} và xếp hàng tìm tài khoản mới.\n• Nền tảng: ${platText}\n• Mã yêu cầu: ${requestId}\nRunner sẽ tự động tìm, kiểm chứng sâu Level 2, gửi video mẫu và trả bảng kết quả tại đây.`,
    );
    return;
  }

  await answerCallback(env, query.id, "Thao tác không hợp lệ.");
}

type SummaryCandidateItem = {
  candidate_id: string;
  platform: RecommendationPlatform;
  profile_url: string;
  matched_post_url: string | null;
  rank_order: number;
  verification_status: VerificationStatus;
  unverified_fields: string[];
  fit_summary: string;
  display_name?: string | null;
  handle?: string | null;
  user_action?: CandidateUserAction;
};

function buildResultSummaryMessage(
  req: RecommendationRequestRow,
  candidates: SummaryCandidateItem[],
  status: "completed" | "failed",
  resultSummary: Record<string, unknown>,
  errorCode: string | null,
  pageInfo?: { pageIndex: number; totalPages: number; totalCandidates: number },
): { text: string; replyMarkup?: TelegramReplyMarkup } {
  const isDiscovery = req.request_source === "discovery";
  const prefix = isDiscovery ? "🤖 [Discovery tự động] " : "";
  const pageTag =
    pageInfo && pageInfo.totalPages > 1
      ? ` [Trang ${pageInfo.pageIndex + 1}/${pageInfo.totalPages}]`
      : "";

  if (status === "failed") {
    return {
      text: `❌ ${isDiscovery ? "[Discovery tự động] " : ""}Tìm tài khoản mới thất bại (${errorCode || "unknown_error"}).\n• Yêu cầu: ${req.raw_query.slice(0, 200)}\n• Mã: ${req.request_id}${isDiscovery ? "\n• Cài đặt lịch: /discovery" : ""}`,
    };
  }

  if (!candidates.length) {
    const scanned = Number(resultSummary.scanned_candidates || 0);
    const excludedExisting = Number(resultSummary.excluded_existing || 0);
    const failedHard = Number(resultSummary.failed_hard_constraints || 0);
    return {
      text: [
        `${prefix || "🔍 "}Không tìm thấy tài khoản mới nào đạt đủ ràng buộc cứng.`,
        `• Yêu cầu: ${req.raw_query.slice(0, 200)}`,
        `• Thống kê: quét ${scanned} ứng viên | loại ${excludedExisting} kênh đã có | loại ${failedHard} kênh không đạt ràng buộc.`,
        isDiscovery
          ? "• Gợi ý: Chạy /discovery để điều chỉnh prompt hoặc bật thêm nền tảng."
          : "• Gợi ý: Chạy /find_new để nới nhẹ tiêu chí hoặc bật thêm nền tảng.",
      ].join("\n"),
    };
  }

  const visibleCandidates = candidates.filter((c) => (c.user_action || "pending") !== "dismissed");
  const dismissedCount = candidates.length - visibleCandidates.length;

  if (!visibleCandidates.length) {
    return {
      text: [
        `🗑️ ${isDiscovery ? "[Discovery tự động] " : ""}Đã bỏ qua toàn bộ ${dismissedCount} gợi ý${pageTag ? ` ở${pageTag}` : " trong đợt tìm này"}.`,
        `• Yêu cầu: ${req.raw_query.slice(0, 180)}`,
        "• Các kênh đã bỏ qua sẽ không gợi ý lại và chỉ giảm nhẹ điểm kênh tương tự.",
        isDiscovery
          ? "• Gợi ý: Chạy /discovery để chỉnh tiêu chí hoặc lịch chạy."
          : "• Gợi ý: Chạy /find_new để tìm đợt mới.",
      ].join("\n"),
      replyMarkup: { inline_keyboard: [] },
    };
  }

  const totalCount = pageInfo ? pageInfo.totalCandidates : candidates.length;
  const headerLine =
    dismissedCount > 0
      ? `${prefix || "✅ "}Gợi ý tài khoản mới phù hợp${pageTag} (còn ${visibleCandidates.length}/${candidates.length})`
      : `${prefix || "✅ "}Gợi ý ${totalCount} tài khoản mới phù hợp${pageTag}`;
  const lines: string[] = [headerLine, `• Yêu cầu: ${req.raw_query.slice(0, 180)}`];
  if (req.taste_profile_version) {
    lines.push(`• Hồ sơ sở thích áp dụng: v${req.taste_profile_version}`);
  }
  lines.push("");

  const buttons: TelegramInlineButton[][] = [];
  for (const c of visibleCandidates) {
    const action: CandidateUserAction = c.user_action || "pending";
    const labelName = c.display_name || (c.handle ? `@${c.handle}` : c.profile_url);
    const badge =
      c.verification_status === "verified"
        ? "✅ Đã xác minh ràng buộc"
        : `⚠️ Chưa xác minh: ${c.unverified_fields.join(", ") || "thiếu bằng chứng"}`;
    lines.push(
      `#${c.rank_order} [${PLATFORM_LABELS[c.platform] || c.platform}] ${labelName}`,
      `• Kênh: ${c.profile_url}`,
      `• Trạng thái: ${badge}`,
      `• Lý do khớp: ${c.fit_summary.slice(0, 280)}`,
    );
    if (c.matched_post_url) {
      lines.push(`• Bài khớp truy vấn: ${c.matched_post_url}`);
    }
    if (action === "enqueued") {
      lines.push("• Trạng thái duyệt: ✅ Đã duyệt & thêm vào danh sách theo dõi");
    } else {
      buttons.push([
        {
          text: `➕ Duyệt #${c.rank_order}`,
          callback_data: `rec:in:${c.candidate_id}`,
        },
        {
          text: `👎 Bỏ #${c.rank_order}`,
          callback_data: `rec:rm:${c.candidate_id}`,
        },
      ]);
    }
    lines.push("");
  }

  if (dismissedCount > 0) {
    lines.push(`🗑️ Đã bỏ qua ${dismissedCount} kênh (chặn gợi ý lại & giảm nhẹ kênh tương tự).`);
  }
  if (isDiscovery) {
    lines.push("⚙️ Chỉnh số lượng / prompt / lịch chạy: /discovery");
  }

  return {
    text: lines.join("\n").trim(),
    replyMarkup: { inline_keyboard: buttons },
  };
}

function buildResultSummaryPages(
  req: RecommendationRequestRow,
  candidates: SummaryCandidateItem[],
  status: "completed" | "failed",
  resultSummary: Record<string, unknown>,
  errorCode: string | null,
): Array<{ text: string; replyMarkup?: TelegramReplyMarkup }> {
  if (status === "failed" || candidates.length <= SUMMARY_PAGE_SIZE) {
    return [buildResultSummaryMessage(req, candidates, status, resultSummary, errorCode)];
  }
  const totalPages = Math.ceil(candidates.length / SUMMARY_PAGE_SIZE);
  const pages: Array<{ text: string; replyMarkup?: TelegramReplyMarkup }> = [];
  for (let pageIndex = 0; pageIndex < totalPages; pageIndex++) {
    const slice = candidates.slice(
      pageIndex * SUMMARY_PAGE_SIZE,
      (pageIndex + 1) * SUMMARY_PAGE_SIZE,
    );
    pages.push(
      buildResultSummaryMessage(req, slice, status, resultSummary, errorCode, {
        pageIndex,
        totalPages,
        totalCandidates: candidates.length,
      }),
    );
  }
  return pages;
}

async function loadAndRenderRequestSummary(
  env: RecommendationEnv,
  requestId: string,
  focusRankOrder?: number,
): Promise<{ text: string; replyMarkup?: TelegramReplyMarkup } | null> {
  const req = await env.DB.prepare("SELECT * FROM Recommendation_Requests WHERE request_id = ?")
    .bind(requestId)
    .first<RecommendationRequestRow>();
  if (!req) return null;
  const rows = await env.DB.prepare(
    "SELECT * FROM Recommendation_Candidates WHERE request_id = ? ORDER BY rank_order ASC",
  )
    .bind(requestId)
    .all<RecommendationCandidateRow>();
  const status: "completed" | "failed" = req.status === "failed" ? "failed" : "completed";
  const resultSummary = parseJsonSafe<Record<string, unknown>>(req.result_summary_json, {});
  const mapped: SummaryCandidateItem[] = rows.results.map((row) => ({
    candidate_id: row.candidate_id,
    platform: row.platform,
    profile_url: row.profile_url,
    matched_post_url: row.matched_post_url,
    rank_order: row.rank_order,
    verification_status: row.verification_status,
    unverified_fields: parseJsonSafe<string[]>(row.unverified_fields_json, []),
    fit_summary: row.fit_summary,
    display_name: row.display_name,
    handle: row.handle,
    user_action: row.user_action || "pending",
  }));
  if (
    mapped.length > SUMMARY_PAGE_SIZE &&
    typeof focusRankOrder === "number" &&
    focusRankOrder > 0
  ) {
    const totalPages = Math.ceil(mapped.length / SUMMARY_PAGE_SIZE);
    const pageIndex = Math.min(
      totalPages - 1,
      Math.floor((focusRankOrder - 1) / SUMMARY_PAGE_SIZE),
    );
    const slice = mapped.slice(pageIndex * SUMMARY_PAGE_SIZE, (pageIndex + 1) * SUMMARY_PAGE_SIZE);
    return buildResultSummaryMessage(req, slice, status, resultSummary, req.error_code, {
      pageIndex,
      totalPages,
      totalCandidates: mapped.length,
    });
  }
  return buildResultSummaryMessage(req, mapped, status, resultSummary, req.error_code);
}

export const recommendationApi = new Hono<{ Bindings: RecommendationEnv }>();

recommendationApi.use("*", async (c, next) => {
  const expected = c.env.INTERNAL_API_SECRET || "";
  const supplied =
    c.req.header("x-api-secret") || c.req.header("authorization")?.replace(/^Bearer /i, "") || "";
  if (!expected || !constantTimeEqual(supplied, expected)) {
    return c.json({ error: "unauthorized" }, 401);
  }
  await next();
});

recommendationApi.onError((err, c) =>
  c.json(
    { error: err.message.startsWith("D1_") ? "recommendation_database_error" : err.message },
    400,
  ),
);

recommendationApi.get("/taste-profile/status", async (c) => {
  const userId = (c.req.query("user_id") || "default").trim() || "default";
  const profile = await ensureTasteProfileRow(c.env, userId);

  const sourcesResult = await c.env.DB.prepare(
    `SELECT
      s.profile_url,
      s.account_key,
      s.source_type,
      s.saved_at,
      a.platform,
      a.handle,
      a.display_name,
      aa.language_codes,
      aa.topic_ids,
      aa.primary_big_topic,
      aa.creator_type,
      aa.style_summary,
      aa.audience_summary
    FROM User_Taste_Sources s
    LEFT JOIN Accounts a
      ON (s.account_key IS NOT NULL AND a.account_key = s.account_key)
      OR (s.account_key IS NULL AND a.profile_url = s.profile_url)
    LEFT JOIN Account_Assessments aa
      ON aa.account_key = COALESCE(s.account_key, a.account_key)
      AND aa.version = (
        SELECT MAX(aa2.version)
        FROM Account_Assessments aa2
        WHERE aa2.account_key = COALESCE(s.account_key, a.account_key)
      )
    WHERE s.user_id = ?
    ORDER BY s.saved_at DESC, s.profile_url ASC`,
  )
    .bind(userId)
    .all<any>();

  const sources = sourcesResult.results.map((row: any) => ({
    profile_url: row.profile_url,
    account_key: row.account_key || null,
    source_type: row.source_type,
    saved_at: row.saved_at,
    platform: row.platform || null,
    handle: row.handle || null,
    display_name: row.display_name || null,
    latest_assessment: row.topic_ids
      ? {
          language_codes: parseJsonSafe<string[]>(row.language_codes, []),
          topic_ids: parseJsonSafe<string[]>(row.topic_ids, []),
          primary_big_topic: row.primary_big_topic || null,
          creator_type: row.creator_type || null,
          style_summary: row.style_summary || null,
          audience_summary: row.audience_summary || null,
        }
      : null,
  }));

  const dismissedResult = await c.env.DB.prepare(
    `SELECT
      c.candidate_id,
      c.platform,
      c.profile_url,
      c.account_key,
      c.handle,
      c.display_name,
      c.evidence_json,
      c.fit_summary,
      c.action_at
    FROM Recommendation_Candidates c
    JOIN Recommendation_Requests r ON r.request_id = c.request_id
    WHERE r.user_id = ? AND c.user_action = 'dismissed'
    ORDER BY COALESCE(c.action_at, c.created_at) DESC
    LIMIT 50`,
  )
    .bind(userId)
    .all<any>();

  const dismissed_candidates = dismissedResult.results.map((row: any) => {
    const ev = parseJsonSafe<Record<string, any>>(row.evidence_json, {});
    return {
      candidate_id: row.candidate_id,
      platform: row.platform || null,
      profile_url: row.profile_url,
      account_key: row.account_key || null,
      handle: row.handle || null,
      display_name: row.display_name || null,
      action_at: row.action_at || null,
      topics: Array.isArray(ev.topics)
        ? ev.topics.filter((x: unknown) => typeof x === "string")
        : [],
      creator_type: typeof ev.creator_type === "string" ? ev.creator_type : null,
      observed_spoken_languages: Array.isArray(ev.observed_spoken_languages)
        ? ev.observed_spoken_languages.filter((x: unknown) => typeof x === "string")
        : [],
      style_summary:
        typeof ev.style_summary === "string" && ev.style_summary.trim()
          ? ev.style_summary.trim().slice(0, 240)
          : null,
    };
  });

  return c.json({
    user_id: profile.user_id,
    source_revision: profile.source_revision,
    built_revision: profile.built_revision,
    warehouse_fingerprint: profile.warehouse_fingerprint,
    source_account_count: profile.source_account_count,
    updated_at: profile.updated_at,
    sources,
    dismissed_candidates,
  });
});

recommendationApi.post("/taste-profile/commit", async (c) => {
  const body = await c.req.json<any>();
  const userId = optionalText(body?.user_id, 64) || "default";
  const capturedSourceRevision = Number(body?.captured_source_revision);
  if (!Number.isInteger(capturedSourceRevision) || capturedSourceRevision < 0) {
    throw new Error("captured_source_revision must be a non-negative integer");
  }
  const warehouseFingerprint = sanitizeText(body?.warehouse_fingerprint, 128);
  const sourceAccountCount = Number(body?.source_account_count ?? 0);
  if (!Number.isInteger(sourceAccountCount) || sourceAccountCount < 0) {
    throw new Error("source_account_count must be a non-negative integer");
  }
  const deterministicStatsJson =
    typeof body?.deterministic_stats_json === "string"
      ? body.deterministic_stats_json
      : JSON.stringify(body?.deterministic_stats_json ?? {});
  const profileSummaryJson =
    typeof body?.profile_summary_json === "string"
      ? body.profile_summary_json
      : JSON.stringify(body?.profile_summary_json ?? {});
  const profileText = sanitizeText(body?.profile_text ?? "", 4000);

  await ensureTasteProfileRow(c.env, userId);

  // Conditional revision commit: only advance built_revision if source_revision matches captured value.
  await c.env.DB.prepare(
    `UPDATE User_Taste_Profiles
     SET
       built_revision = CASE WHEN source_revision = ? THEN ? ELSE built_revision END,
       warehouse_fingerprint = CASE WHEN source_revision = ? THEN ? ELSE warehouse_fingerprint END,
       source_account_count = ?,
       deterministic_stats_json = ?,
       profile_summary_json = ?,
       profile_text = ?,
       updated_at = CURRENT_TIMESTAMP
     WHERE user_id = ?`,
  )
    .bind(
      capturedSourceRevision,
      capturedSourceRevision,
      capturedSourceRevision,
      warehouseFingerprint,
      sourceAccountCount,
      deterministicStatsJson,
      profileSummaryJson,
      profileText,
      userId,
    )
    .run();

  const updated = await c.env.DB.prepare(
    "SELECT user_id, source_revision, built_revision, warehouse_fingerprint, source_account_count, updated_at FROM User_Taste_Profiles WHERE user_id = ?",
  )
    .bind(userId)
    .first<TasteProfileRow>();

  return c.json({
    ok: true,
    user_id: userId,
    source_revision: updated?.source_revision ?? capturedSourceRevision,
    built_revision: updated?.built_revision ?? 0,
    synced: updated ? updated.built_revision === updated.source_revision : false,
  });
});

recommendationApi.post("/claim", async (c) => {
  const body = await c.req.json<any>().catch(() => ({}));
  const includeScheduled = body?.include_scheduled !== false;
  const rawLease = Number(body?.lease_seconds ?? 300);
  const leaseSeconds = Number.isFinite(rawLease)
    ? Math.max(60, Math.min(900, Math.round(rawLease)))
    : 300;
  const nowIso = new Date().toISOString();
  const leaseUntil = new Date(Date.now() + leaseSeconds * 1000).toISOString();
  const sourceClause = includeScheduled ? "" : "AND COALESCE(request_source, 'manual') = 'manual'";

  const selectNextPending = () =>
    c.env.DB.prepare(
      `SELECT * FROM Recommendation_Requests
       WHERE (status = 'queued'
          OR (status = 'running' AND lease_until IS NOT NULL AND lease_until < ?))
         ${sourceClause}
       ORDER BY CASE WHEN COALESCE(request_source, 'manual') = 'manual' THEN 0 ELSE 1 END ASC, created_at ASC
       LIMIT 1`,
    )
      .bind(nowIso)
      .first<RecommendationRequestRow>();

  let candidate = await selectNextPending();

  if (!candidate && includeScheduled) {
    const due = await maybeEnqueueDueDiscovery(c.env);
    if (due.enqueued) {
      candidate = await selectNextPending();
    }
  }

  if (!candidate) {
    return c.json(null);
  }

  const claimToken = uid();
  const claimed = await c.env.DB.prepare(
    `UPDATE Recommendation_Requests
     SET status = 'running', claim_token = ?, lease_until = ?, updated_at = CURRENT_TIMESTAMP
     WHERE request_id = ?
       AND (status = 'queued' OR (status = 'running' AND lease_until IS NOT NULL AND lease_until < ?))`,
  )
    .bind(claimToken, leaseUntil, candidate.request_id, nowIso)
    .run();

  if (!claimed.meta.changes) {
    return c.json(null);
  }

  const tasteProfile = await ensureTasteProfileRow(c.env, candidate.user_id);

  // Method A exclusions: exclude every account in Accounts, Links, or previously dismissed recommendations.
  const [accountRows, linkRows, dismissedRows] = await Promise.all([
    c.env.DB.prepare("SELECT account_key, platform, handle, profile_url FROM Accounts").all<{
      account_key: string;
      platform: string;
      handle: string | null;
      profile_url: string;
    }>(),
    c.env.DB.prepare("SELECT profile_url FROM Links").all<{ profile_url: string }>(),
    c.env.DB.prepare(
      `SELECT c.platform, c.profile_url, c.account_key, c.handle
       FROM Recommendation_Candidates c
       JOIN Recommendation_Requests r ON r.request_id = c.request_id
       WHERE r.user_id = ? AND c.user_action = 'dismissed'`,
    )
      .bind(candidate.user_id)
      .all<{
        platform: string;
        profile_url: string;
        account_key: string | null;
        handle: string | null;
      }>(),
  ]);

  const excludedProfileUrls = Array.from(
    new Set([
      ...accountRows.results.map((r) => r.profile_url),
      ...linkRows.results.map((r) => r.profile_url),
      ...dismissedRows.results.map((r) => r.profile_url),
    ]),
  );
  const excludedAccountKeys = Array.from(
    new Set([
      ...accountRows.results.map((r) => r.account_key),
      ...dismissedRows.results
        .map((r) => r.account_key)
        .filter((k): k is string => Boolean(k && k.trim())),
    ]),
  );
  const handleMap = new Map<string, { platform: string; handle: string }>();
  for (const r of [...accountRows.results, ...dismissedRows.results]) {
    if (r.handle && r.handle.trim()) {
      const normalizedHandle = String(r.handle).trim().replace(/^@/, "").toLowerCase();
      if (normalizedHandle) {
        const key = `${r.platform}:${normalizedHandle}`;
        handleMap.set(key, { platform: r.platform, handle: normalizedHandle });
      }
    }
  }
  const excludedHandles = Array.from(handleMap.values());

  return c.json({
    request_id: candidate.request_id,
    user_id: candidate.user_id,
    chat_id: candidate.chat_id,
    mode: candidate.mode,
    request_source: candidate.request_source || "manual",
    max_results: Math.max(1, Math.min(DISCOVERY_MAX_LIMIT, Number(candidate.max_results) || 5)),
    raw_query: candidate.raw_query,
    parsed_constraints: parseJsonSafe<ParsedConstraints>(candidate.parsed_constraints_json, {
      topic: null,
      spoken_language: null,
      instruction_language: null,
      target_language: null,
      location: null,
      location_scope: null,
      format: "any",
      exclude_traits: [],
      style_notes: null,
    }),
    unresolved_fields: parseJsonSafe<string[]>(candidate.unresolved_fields_json, []),
    selected_platforms: parseJsonSafe<RecommendationPlatform[]>(
      candidate.selected_platforms_json,
      [],
    ),
    claim_token: claimToken,
    lease_until: leaseUntil,
    taste_profile: {
      user_id: tasteProfile.user_id,
      source_revision: tasteProfile.source_revision,
      built_revision: tasteProfile.built_revision,
      source_account_count: tasteProfile.source_account_count,
      deterministic_stats: parseJsonSafe<Record<string, unknown>>(
        tasteProfile.deterministic_stats_json,
        {},
      ),
      profile_summary: parseJsonSafe<Record<string, unknown>>(
        tasteProfile.profile_summary_json,
        {},
      ),
      profile_text: tasteProfile.profile_text || "",
    },
    exclusions: {
      profile_urls: excludedProfileUrls,
      account_keys: excludedAccountKeys,
      handles: excludedHandles,
    },
  });
});

recommendationApi.post("/:id/heartbeat", async (c) => {
  const requestId = c.req.param("id");
  const body = await c.req.json<any>();
  const claimToken = sanitizeText(body?.claim_token, 100);
  const rawLease = Number(body?.lease_seconds ?? 300);
  const leaseSeconds = Number.isFinite(rawLease)
    ? Math.max(60, Math.min(900, Math.round(rawLease)))
    : 300;
  const leaseUntil = new Date(Date.now() + leaseSeconds * 1000).toISOString();

  const res = await c.env.DB.prepare(
    "UPDATE Recommendation_Requests SET lease_until = ?, updated_at = CURRENT_TIMESTAMP WHERE request_id = ? AND status = 'running' AND claim_token = ?",
  )
    .bind(leaseUntil, requestId, claimToken)
    .run();

  if (!res.meta.changes) {
    return c.json({ ok: false, error: "lease_lost" }, 409);
  }
  return c.json({ ok: true, lease_until: leaseUntil });
});

recommendationApi.post("/:id/finish", async (c) => {
  const requestId = c.req.param("id");
  const body = await c.req.json<any>();
  const claimToken = sanitizeText(body?.claim_token, 100);
  const status =
    body?.status === "completed" ? "completed" : body?.status === "failed" ? "failed" : "";
  if (!status) throw new Error("status must be 'completed' or 'failed'");

  const existing = await c.env.DB.prepare(
    "SELECT * FROM Recommendation_Requests WHERE request_id = ? AND status = 'running' AND claim_token = ?",
  )
    .bind(requestId, claimToken)
    .first<RecommendationRequestRow>();

  if (!existing) {
    return c.json({ ok: false, error: "lease_lost" }, 409);
  }

  const tasteProfileVersion =
    typeof body?.taste_profile_version === "number" && Number.isInteger(body.taste_profile_version)
      ? body.taste_profile_version
      : null;
  const errorCode = optionalText(body?.error_code, 120);
  const resultSummary =
    body?.result_summary && typeof body.result_summary === "object" ? body.result_summary : {};
  const rawCandidates: any[] = Array.isArray(body?.candidates)
    ? body.candidates.slice(0, DISCOVERY_MAX_LIMIT)
    : [];

  const normalizedCandidates: Array<{
    candidate_id: string;
    platform: RecommendationPlatform;
    profile_url: string;
    account_key: string | null;
    matched_post_id: string | null;
    matched_post_url: string | null;
    rank_order: number;
    verification_status: VerificationStatus;
    unverified_fields: string[];
    fit_summary: string;
    evidence_json: string;
    display_name?: string;
    handle?: string;
  }> = [];

  for (let i = 0; i < rawCandidates.length; i++) {
    const item = rawCandidates[i];
    if (!item || typeof item !== "object") continue;
    const platform = item.platform as RecommendationPlatform;
    if (!ALL_PLATFORMS.includes(platform)) throw new Error("Invalid candidate platform");
    const profileUrl = sanitizeText(item.profile_url, 1000);
    const verificationStatus: VerificationStatus =
      item.verification_status === "verified" ? "verified" : "partial_unverified";
    const unverifiedFields = Array.isArray(item.unverified_fields)
      ? item.unverified_fields
          .filter((x: unknown): x is string => typeof x === "string")
          .slice(0, 20)
      : [];
    const candidateId = optionalText(item.candidate_id, 64) || uid();
    const fitSummary = sanitizeText(item.fit_summary || "Phù hợp yêu cầu tìm kiếm.", 1000);
    const evidenceObj = item.evidence && typeof item.evidence === "object" ? item.evidence : {};
    normalizedCandidates.push({
      candidate_id: candidateId,
      platform,
      profile_url: profileUrl,
      account_key: optionalText(item.account_key, 120),
      matched_post_id: optionalText(item.matched_post_id, 120),
      matched_post_url: optionalText(item.matched_post_url, 1000),
      rank_order:
        typeof item.rank_order === "number" &&
        Number.isInteger(item.rank_order) &&
        item.rank_order > 0
          ? item.rank_order
          : i + 1,
      verification_status: verificationStatus,
      unverified_fields: unverifiedFields,
      fit_summary: fitSummary,
      evidence_json: JSON.stringify(evidenceObj),
      display_name: typeof item.display_name === "string" ? item.display_name : undefined,
      handle: typeof item.handle === "string" ? item.handle : undefined,
    });
  }

  const statements: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `DELETE FROM Recommendation_Candidates
       WHERE request_id = ?
         AND EXISTS (
           SELECT 1 FROM Recommendation_Requests
           WHERE request_id = ? AND status = 'running' AND claim_token = ?
         )`,
    ).bind(requestId, requestId, claimToken),
    ...normalizedCandidates.map((cand) =>
      c.env.DB.prepare(
        `INSERT INTO Recommendation_Candidates (
          candidate_id, request_id, platform, profile_url, account_key,
          matched_post_id, matched_post_url, rank_order, verification_status,
          unverified_fields_json, fit_summary, evidence_json, display_name, handle
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM Recommendation_Requests
          WHERE request_id = ? AND status = 'running' AND claim_token = ?
        )`,
      ).bind(
        cand.candidate_id,
        requestId,
        cand.platform,
        cand.profile_url,
        cand.account_key,
        cand.matched_post_id,
        cand.matched_post_url,
        cand.rank_order,
        cand.verification_status,
        JSON.stringify(cand.unverified_fields),
        cand.fit_summary,
        cand.evidence_json,
        optionalText(cand.display_name, 200),
        optionalText(cand.handle, 120),
        requestId,
        claimToken,
      ),
    ),
    c.env.DB.prepare(
      `UPDATE Recommendation_Requests
       SET status = ?, taste_profile_version = ?, result_summary_json = ?, error_code = ?,
           claim_token = NULL, lease_until = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE request_id = ? AND status = 'running' AND claim_token = ?`,
    ).bind(
      status,
      tasteProfileVersion,
      JSON.stringify(resultSummary),
      errorCode,
      requestId,
      claimToken,
    ),
  ];

  const batchResults = await c.env.DB.batch(statements);
  const updateResult = batchResults[batchResults.length - 1];
  if (!updateResult?.meta?.changes) {
    return c.json({ ok: false, error: "lease_lost" }, 409);
  }

  if (existing.request_source === "discovery") {
    await c.env.DB.prepare(
      "UPDATE Discovery_Schedules SET last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?",
    )
      .bind(status === "failed" ? errorCode : null, existing.user_id)
      .run();
  }

  let telegramNotified = false;
  const summaryReq: RecommendationRequestRow = {
    ...existing,
    status,
    taste_profile_version: tasteProfileVersion,
  };
  const pages = buildResultSummaryPages(
    summaryReq,
    normalizedCandidates,
    status,
    resultSummary,
    errorCode,
  );
  try {
    for (const msg of pages) {
      await sendMessage(c.env, existing.chat_id, msg.text, msg.replyMarkup);
    }
    telegramNotified = true;
  } catch (err) {
    console.error("recommendation_notify_failed", err);
  }

  return c.json({
    ok: true,
    request_id: requestId,
    status,
    saved_candidates: normalizedCandidates.length,
    telegram_notified: telegramNotified,
  });
});
