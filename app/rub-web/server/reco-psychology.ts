import type {
  CognitiveTier,
  Gender,
  LearningMode,
  ProfileAffinityItem,
  ProfileTastePrefs,
  RecoPhase,
  RecoSlotType,
  TimeBucket,
  VideoArchetype,
} from "../shared/contracts.js";
import type { IndexedVideo } from "./warehouse.js";

export const DEFAULT_TIMEZONE = "Asia/Ho_Chi_Minh";

export type ValenceIntent = "growth" | "relief" | "comfort";

export interface VideoPsychologyProfile {
  cognitiveLoad: number;
  arousal: number;
  cognitiveTier: CognitiveTier;
  valenceIntent: ValenceIntent;
}

export interface TimeBucketMeta {
  bucket: TimeBucket;
  label: string;
  shortLabel: string;
  hoursLabel: string;
  defaultTargetLoad: number;
  defaultTierPriors: Record<CognitiveTier, number>;
}

export const TIME_BUCKET_ORDER: readonly TimeBucket[] = [
  "morning",
  "afternoon",
  "evening",
  "late_night",
] as const;

export const TIME_BUCKET_META: Record<TimeBucket, TimeBucketMeta> = {
  morning: {
    bucket: "morning",
    label: "Buổi sáng · Tỉnh táo",
    shortLabel: "Sáng",
    hoursLabel: "05:00–11:59",
    defaultTargetLoad: 0.66,
    defaultTierPriors: { high: 0.22, medium: 0.08, low: -0.06 },
  },
  afternoon: {
    bucket: "afternoon",
    label: "Buổi chiều · Đổi nhịp",
    shortLabel: "Chiều",
    hoursLabel: "12:00–17:59",
    defaultTargetLoad: 0.5,
    defaultTierPriors: { high: 0.06, medium: 0.14, low: 0.06 },
  },
  evening: {
    bucket: "evening",
    label: "Buổi tối · Cân bằng",
    shortLabel: "Tối",
    hoursLabel: "18:00–21:59",
    defaultTargetLoad: 0.38,
    defaultTierPriors: { high: -0.06, medium: 0.1, low: 0.18 },
  },
  late_night: {
    bucket: "late_night",
    label: "Đêm khuya · Xả não",
    shortLabel: "Khuya",
    hoursLabel: "22:00–04:59",
    defaultTargetLoad: 0.22,
    defaultTierPriors: { high: -0.22, medium: -0.02, low: 0.28 },
  },
};

export const GENDER_LABELS_VI: Record<Gender, string> = {
  male: "Nam",
  female: "Nữ",
  other: "Khác",
  unspecified: "Chưa khai báo",
};

export const COGNITIVE_TIER_LABELS_VI: Record<CognitiveTier, string> = {
  high: "Tải não cao (Học / Chiều sâu)",
  medium: "Cân bằng (Đời sống / Tâm lý)",
  low: "Nhẹ nhàng / Xả não (Giải trí)",
};

export const COGNITIVE_TIER_SHORT_VI: Record<CognitiveTier, string> = {
  high: "Học sâu",
  medium: "Cân bằng",
  low: "Xả não",
};

export const PHASE_LABELS_VI: Record<RecoPhase, string> = {
  cold_start: "Khởi động lạnh · Dò gu",
  balanced: "Nhịp học cân bằng (i+1)",
  relief_needed: "Vi-nghỉ hồi phục tập trung (ART)",
  mood_pivot: "Đổi mood tự động (Lướt nhanh gu cũ)",
  focus_flow: "Đang vào guồng học sâu (Flow)",
  hedonic_drift: "Cân bằng Dopamine · Cầu nối động lực",
  study_aversion: "Giảm tải tức thì · Xả não → Học nhẹ",
  confidence_boost: "Lấy lại đà tự tin (i-0.5..i)",
};

export const PHASE_SCIENCE_NOTES_VI: Record<RecoPhase, string> = {
  cold_start:
    "Kết hợp nhịp sinh học theo khung giờ và hồ sơ trình độ ban đầu; giảm dần ưu tiên tĩnh khi có hành vi thật.",
  balanced:
    "Krashen (i+1) + Sweller CLT: luân phiên video học đúng trình độ và học lồng giải trí để tối ưu dung lượng trí nhớ làm việc.",
  relief_needed:
    "Attention Restoration Theory (Kaplan 1995) & Micro-Breaks (Albulescu et al. 2022): 1–2 clip xả não ngắn giải phóng mỏi chú ý mà không đánh mất trạng thái học.",
  mood_pivot:
    "Tín hiệu lướt nhanh qua gu quen thuộc cho thấy đổi nhu cầu tức thời; AI xoay hướng nhanh thay vì lặp nội dung gây chán.",
  focus_flow:
    "Flow Theory (Csikszentmihalyi 1990) + Krashen (i+1): giữ mạch tập trung không bị ngắt quãng và mở rộng dần sang video dài luyện nghe sâu.",
  hedonic_drift:
    "Hedonic Adaptation + Self-Determination Theory (Deci & Ryan 2000): lướt nhiều clip giải trí làm bão hòa dopamine; chèn 1 clip động lực (tôn trọng tự chủ, nghỉ 8 slide nếu bỏ qua) rồi chuyển qua học lồng giải trí.",
  study_aversion:
    "Cognitive Load Theory (Sweller) + Reward Prediction Error (Schultz 1997): bỏ qua liên tiếp video học báo hiệu quá tải; chèn vi-nghỉ ngắn (m_relief=0) rồi bắc cầu bằng giải trí có phụ đề ngoại ngữ.",
  confidence_boost:
    "Flow Challenge–Skill Balance + Krashen Affective Filter: hạ mục tiêu từ vựng tạm thời (-0.8 bậc, tối đa 5 slide) để tái tạo cảm giác làm chủ (SDT Competence).",
};

const MOTIVATION_PRIMARY_TOPICS = new Set([
  "lifestyle-motivation",
  "growth-personal-development",
  "career-time-management",
  "career-career-advice",
  "career-productivity",
  "education-study-methods",
  "psychology-self-understanding",
]);

const PURE_RELIEF_PRIMARY_TOPICS = new Set([
  "entertainment-dance",
  "entertainment-music-performance",
  "entertainment-music",
  "health-sleep",
  "pets-cats",
  "pets-dogs",
]);

const PURE_STUDY_PRIMARY_TOPICS = new Set([
  "knowledge-explainers",
  "knowledge-books",
  "technology-ai-tools",
  "technology-ai-news",
  "technology-ai-tutorials",
  "technology-gadgets",
  "business-business-strategy",
  "culture-history",
  "psychology-general",
  "finance-personal",
]);

const PURE_STUDY_BIG_TOPICS = new Set([
  "education",
  "science",
  "technology",
  "finance",
  "business",
  "career",
  "news",
]);

const TARGET_STUDY_LANGS = new Set(["en", "zh"]);

const TRANSFORMATION_PHRASES = [
  "biến hình",
  "bien hinh",
  "glow up",
  "glow-up",
  "cosplay",
  "transformation",
  "outfit transition",
  "makeup transition",
  "before after",
  "before/after",
  "变装",
  "换装",
  "蜕变",
  "改造",
];

const DANCE_PHRASES = ["nhảy", "nhay", "dance", "choreography", "跳舞", "舞蹈"];

export interface ReliefFlavor {
  isDance: boolean;
  isTransformation: boolean;
  isUniversalBaseline: boolean;
}

export function detectReliefFlavor(entry: IndexedVideo): ReliefFlavor {
  const v = entry.video;
  const primary = (v.primaryTopic ?? "").toLowerCase();
  const big = (v.bigTopic ?? "").toLowerCase();
  const haystack = `${v.title} ${v.summaryVi ?? ""} ${v.labels.join(" ")}`.toLowerCase();

  const isDance =
    primary === "entertainment-dance" ||
    DANCE_PHRASES.some((phrase) => haystack.includes(phrase));

  const isTransformation =
    TRANSFORMATION_PHRASES.some((phrase) => haystack.includes(phrase)) ||
    /\btransition\b/.test(haystack);

  const isUniversalBaseline =
    isDance ||
    isTransformation ||
    primary === "entertainment-comedy" ||
    primary === "entertainment-skits" ||
    primary === "entertainment-music-performance" ||
    primary === "entertainment-music" ||
    primary.startsWith("pets-") ||
    big === "pets";

  return { isDance, isTransformation, isUniversalBaseline };
}

/**
 * 3-Tier Personalized Relaxation Prior:
 * 1) Universal minimal baseline (dance, biến hình / transformation, light comedy, pets, music)
 * 2) Soft gender-calibrated relaxation prior that decays strictly by relief-video exposures
 *    (so heavy study history never erases cold-start relief guidance, while personal relief
 *    behavior quickly takes full ownership).
 */
export function scoreReliefCandidatePrior(params: {
  entry: IndexedVideo;
  psych: VideoPsychologyProfile;
  gender: Gender;
  reliefExposureCount: number;
}): number {
  const { entry, psych, gender, reliefExposureCount } = params;
  if (psych.cognitiveTier === "high") return 0;

  const v = entry.video;
  const primary = (v.primaryTopic ?? "").toLowerCase();
  const big = (v.bigTopic ?? "").toLowerCase();
  const flavor = detectReliefFlavor(entry);
  const priorDecay = Math.exp(-Math.max(0, reliefExposureCount) / 10);

  // Layer 1: Universal minimal common ground (dance & biến hình / transformation stay gentle floor)
  let universal = 0;
  if (flavor.isDance || flavor.isTransformation) {
    universal = 0.13;
  } else if (flavor.isUniversalBaseline) {
    universal = 0.08;
  }
  const universalFactor = 0.3 + 0.7 * priorDecay;

  const isSports = big === "sports" || primary.startsWith("sports-");
  const isAuto = big === "auto" || primary.startsWith("auto-");
  const isGaming = big === "gaming" || primary.startsWith("gaming-");
  const isBeautyOrFashion =
    big === "beauty" || primary.startsWith("beauty-") || primary.startsWith("fashion-");
  const isPets = big === "pets" || primary.startsWith("pets-");
  const isLifestyleOrTravel =
    big === "lifestyle" ||
    big === "travel" ||
    primary.startsWith("lifestyle-") ||
    primary.startsWith("travel-");

  // Layer 2: Soft gender-calibrated relief prior (decays cleanly as personal relief history grows)
  let genderBonus = 0;
  if (gender === "male") {
    if (flavor.isDance || flavor.isTransformation) {
      genderBonus = 0.09;
    } else if (
      isSports ||
      isAuto ||
      isGaming ||
      primary === "entertainment-comedy" ||
      primary === "entertainment-skits"
    ) {
      genderBonus = 0.11;
    } else if (primary === "technology-gadgets" || primary === "food-street-food") {
      genderBonus = 0.05;
    }
  } else if (gender === "female") {
    if (flavor.isDance || flavor.isTransformation || isBeautyOrFashion) {
      genderBonus = 0.11;
    } else if (
      isPets ||
      primary === "food-desserts" ||
      primary === "food-coffee" ||
      primary === "food-street-food" ||
      isLifestyleOrTravel
    ) {
      genderBonus = 0.09;
    } else if (primary === "entertainment-comedy" || primary === "entertainment-music-performance") {
      genderBonus = 0.05;
    }
  } else if (flavor.isUniversalBaseline || big === "food" || primary.startsWith("food-") || isLifestyleOrTravel) {
    genderBonus = 0.06;
  }

  return Number(clamp(universal * universalFactor + genderBonus * priorDecay, 0, 0.24).toFixed(4));
}

/**
 * Contract 5.1: Classify every video into one of the content VideoArchetype roles
 * strictly separated from RecoSlotType.
 */
export function classifyVideoArchetype(
  entry: IndexedVideo,
  psych?: VideoPsychologyProfile,
  profiledLanguage?: "en" | "zh" | null,
): Exclude<VideoArchetype, "micro_exercise"> {
  const v = entry.video;
  const primary = (v.primaryTopic ?? "").toLowerCase();
  const big = (v.bigTopic ?? "").toLowerCase();
  const audio = (entry.audioType ?? "").toLowerCase();
  const p = psych ?? profileVideoPsychology(entry);
  const lang = (profiledLanguage ?? v.videoLanguage ?? "").toLowerCase().slice(0, 2);
  const dur = v.durationSec ?? 0;
  const flavor = detectReliefFlavor(entry);

  // 1. Motivation Bridge: concise mindset, growth, discipline, study-methods
  if (MOTIVATION_PRIMARY_TOPICS.has(primary) || big === "growth") {
    return "motivation_bridge";
  }

  // 2. Pure Relief: dance, transformation/biến hình (non-spoken or short visual), pure music, ambient, pets, sleep
  if (
    PURE_RELIEF_PRIMARY_TOPICS.has(primary) ||
    primary.startsWith("pets-") ||
    big === "pets" ||
    audio === "music_only" ||
    audio === "music" ||
    audio === "ambient_only" ||
    audio === "ambient" ||
    audio === "silent" ||
    audio === "no_audio" ||
    (flavor.isTransformation && dur <= 60 && (!TARGET_STUDY_LANGS.has(lang) || !v.hasTranscript))
  ) {
    return "pure_relief";
  }

  // 3. Pure Study: explicit education/explainer/tech/science/finance, high cognitive load,
  //    or long-form (>= 180s) spoken target-language immersion
  if (
    primary.startsWith("education-") ||
    PURE_STUDY_PRIMARY_TOPICS.has(primary) ||
    PURE_STUDY_BIG_TOPICS.has(big) ||
    p.cognitiveTier === "high" ||
    (TARGET_STUDY_LANGS.has(lang) && v.hasTranscript && dur >= 180)
  ) {
    return "pure_study";
  }

  // 4. Stealth Learning: spoken EN/ZH comedy, skits, vlogs, travel, movies, food, lifestyle
  if (TARGET_STUDY_LANGS.has(lang) && v.hasTranscript && (audio === "speech" || audio === "speech_with_music" || !audio)) {
    return "stealth_learning";
  }

  // 5. Low-load non-target entertainment/skits/comedy/beauty/sports -> pure_relief
  if (p.cognitiveTier === "low" || big === "entertainment" || big === "gaming" || big === "beauty") {
    return "pure_relief";
  }

  return "stealth_learning";
}

/**
 * Contract 5.2: Base learning weight lambda(learningMode, phase), modulated slightly by learnVsFun.
 * Driven dynamically by Always-On Auto-Shift across chill | balanced | focus.
 */
export function resolveLambdaModePhase(
  mode: LearningMode,
  phase: RecoPhase,
  learnVsFun = 0,
): number {
  const table: Record<LearningMode, Record<RecoPhase, number>> = {
    chill: {
      cold_start: 0.14,
      balanced: 0.16,
      focus_flow: 0.24,
      confidence_boost: 0.2,
      hedonic_drift: 0.18,
      relief_needed: 0.1,
      study_aversion: 0.1,
      mood_pivot: 0.1,
    },
    balanced: {
      cold_start: 0.36,
      balanced: 0.42,
      focus_flow: 0.54,
      confidence_boost: 0.46,
      hedonic_drift: 0.28,
      relief_needed: 0.22,
      study_aversion: 0.22,
      mood_pivot: 0.2,
    },
    focus: {
      cold_start: 0.52,
      balanced: 0.58,
      focus_flow: 0.68,
      confidence_boost: 0.58,
      hedonic_drift: 0.42,
      relief_needed: 0.34,
      study_aversion: 0.32,
      mood_pivot: 0.3,
    },
  };
  const modeTable = table[mode] ?? table.balanced;
  const base = modeTable[phase] ?? 0.38;
  const sliderDelta = clamp(learnVsFun, -1, 1) * 0.08;
  return Number(clamp(base + sliderDelta, 0.06, 0.76).toFixed(3));
}

/**
 * Contract 5.2: Slot multiplier m_slot.
 * Guarantees m_relief = 0.0 so relief clips are NEVER penalized by langMatch / learningUtility.
 */
export function resolveSlotLearningMultiplier(
  slot: RecoSlotType,
  targetArchetype: VideoArchetype | null,
): number {
  if (slot === "relief" || targetArchetype === "pure_relief") return 0.0;
  if (targetArchetype === "motivation_bridge") return 0.25;
  if (targetArchetype === "stealth_learning") return 0.72;
  if (slot === "explore") return 0.68;
  if (slot === "fresh") return 0.72;
  return 1.0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

const validTimezoneCache = new Map<string, boolean>();
const hourFormatterCache = new Map<string, Intl.DateTimeFormat>();

export function isValidTimezone(tz: string): boolean {
  const trimmed = tz.trim();
  if (!trimmed || trimmed.length > 64) return false;
  const cached = validTimezoneCache.get(trimmed);
  if (cached !== undefined) return cached;
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: trimmed,
      hour: "numeric",
      hourCycle: "h23",
    });
    if (validTimezoneCache.size < 256) {
      validTimezoneCache.set(trimmed, true);
      hourFormatterCache.set(trimmed, fmt);
    }
    return true;
  } catch {
    if (validTimezoneCache.size < 256) {
      validTimezoneCache.set(trimmed, false);
    }
    return false;
  }
}

export function normalizeTimezone(tz: string | null | undefined): string {
  if (typeof tz === "string" && isValidTimezone(tz)) {
    return tz.trim();
  }
  return DEFAULT_TIMEZONE;
}

export interface ParsedBirthDate {
  iso: string;
  year: number;
  month: number;
  day: number;
  age: number;
}

export function parseValidBirthDate(
  birthDate: string | null | undefined,
  nowMs = Date.now(),
): ParsedBirthDate | null {
  if (!birthDate) return null;
  const trimmed = birthDate.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1920 || month < 1 || month > 12 || day < 1 || day > 31) return null;

  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  const now = new Date(nowMs);
  const nowYear = now.getUTCFullYear();
  const nowMonth = now.getUTCMonth() + 1;
  const nowDay = now.getUTCDate();
  let age = nowYear - year;
  if (nowMonth < month || (nowMonth === month && nowDay < day)) {
    age -= 1;
  }
  if (age < 13 || age > 105) return null;

  return { iso: trimmed, year, month, day, age };
}

export function resolveTimeBucket(nowMs: number, timezone?: string | null): TimeBucket {
  const tz = normalizeTimezone(timezone);
  let hour = 12;
  try {
    let fmt = hourFormatterCache.get(tz);
    if (!fmt) {
      fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hour: "numeric",
        hourCycle: "h23",
      });
      if (hourFormatterCache.size < 256) {
        hourFormatterCache.set(tz, fmt);
      }
    }
    const parts = fmt.formatToParts(new Date(nowMs));
    const hourPart = parts.find((p) => p.type === "hour")?.value;
    const parsed = hourPart ? Number(hourPart) : NaN;
    if (Number.isFinite(parsed)) {
      hour = ((parsed % 24) + 24) % 24;
    }
  } catch {
    // Fallback to UTC+7
    hour = new Date(nowMs + 7 * 3600_000).getUTCHours();
  }

  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 18) return "afternoon";
  if (hour >= 18 && hour < 22) return "evening";
  return "late_night";
}

const BIG_TOPIC_COGNITIVE_BASE: Record<string, number> = {
  education: 0.82,
  science: 0.78,
  technology: 0.76,
  finance: 0.74,
  business: 0.7,
  career: 0.7,
  industry: 0.68,
  news: 0.66,
  growth: 0.56,
  health: 0.5,
  relationships: 0.46,
  family: 0.44,
  auto: 0.44,
  creative: 0.42,
  shopping: 0.4,
  hobbies: 0.38,
  travel: 0.36,
  food: 0.34,
  lifestyle: 0.32,
  personal: 0.32,
  sports: 0.28,
  gaming: 0.26,
  beauty: 0.24,
  entertainment: 0.18,
  pets: 0.14,
};

const PRIMARY_TOPIC_LOAD_OVERRIDES: Record<string, number> = {
  "entertainment-dance": 0.14,
  "entertainment-music-performance": 0.16,
  "entertainment-comedy": 0.18,
  "health-sleep": 0.22,
  "psychology-emotional-wellbeing": 0.34,
  "knowledge-explainers": 0.8,
  "education-english-learning": 0.84,
  "education-chinese-learning": 0.86,
  "education-japanese-learning": 0.86,
  "education-korean-learning": 0.84,
  "education-grammar": 0.86,
  "education-vocabulary": 0.8,
  "education-pronunciation": 0.78,
  "education-study-methods": 0.78,
  "education-exam-preparation": 0.88,
  "education-science-education": 0.82,
};

const BIG_TOPIC_AROUSAL_BASE: Record<string, number> = {
  entertainment: 0.76,
  gaming: 0.8,
  sports: 0.76,
  auto: 0.64,
  news: 0.58,
  technology: 0.5,
  business: 0.52,
  career: 0.5,
  beauty: 0.52,
  shopping: 0.54,
  food: 0.48,
  creative: 0.54,
  travel: 0.46,
  education: 0.44,
  science: 0.46,
  finance: 0.46,
  relationships: 0.42,
  health: 0.44,
  growth: 0.46,
  family: 0.4,
  lifestyle: 0.36,
  personal: 0.36,
  pets: 0.26,
};

const PRIMARY_TOPIC_AROUSAL_OVERRIDES: Record<string, number> = {
  "entertainment-dance": 0.88,
  "entertainment-comedy": 0.82,
  "entertainment-music-performance": 0.72,
  "health-sleep": 0.12,
  "psychology-emotional-wellbeing": 0.26,
  "relationship-love": 0.42,
};

export function profileVideoPsychology(entry: IndexedVideo): VideoPsychologyProfile {
  const v = entry.video;
  const big = (v.bigTopic ?? "").toLowerCase();
  const primary = (v.primaryTopic ?? "").toLowerCase();
  const audio = (entry.audioType ?? "").toLowerCase();

  let load =
    PRIMARY_TOPIC_LOAD_OVERRIDES[primary] ??
    BIG_TOPIC_COGNITIVE_BASE[big] ??
    (primary.startsWith("education-")
      ? 0.82
      : primary.startsWith("entertainment-")
        ? 0.18
        : primary.startsWith("pet") || primary.includes("cat") || primary.includes("dog")
          ? 0.14
          : 0.44);

  let arousal =
    PRIMARY_TOPIC_AROUSAL_OVERRIDES[primary] ??
    BIG_TOPIC_AROUSAL_BASE[big] ??
    (primary.includes("dance") || primary.includes("comedy") || primary.includes("skit")
      ? 0.82
      : primary.includes("cat") || primary.includes("pet") || primary.includes("sleep")
        ? 0.24
        : 0.48);

  // Audio-type cues
  if (audio === "speech") {
    load += 0.1;
  } else if (audio === "speech_with_music") {
    load += 0.03;
    arousal += 0.04;
  } else if (audio === "music_only" || audio === "music") {
    load -= 0.16;
    arousal += 0.08;
  } else if (audio === "ambient" || audio === "no_audio") {
    load -= 0.14;
    arousal -= 0.16;
  }

  // Visual / media format cues
  if (v.mediaKind !== "video") {
    load -= 0.16;
    arousal -= 0.1;
  } else if (v.hasTranscript && (audio === "speech" || audio === "speech_with_music" || !audio)) {
    load += 0.05;
  }

  // Duration cues
  const dur = v.durationSec;
  if (typeof dur === "number" && Number.isFinite(dur) && dur > 0) {
    if (dur < 20) {
      load -= 0.12;
      arousal += 0.1;
    } else if (dur < 40) {
      load -= 0.04;
      arousal += 0.04;
    } else if (dur >= 180) {
      load += 0.14;
      arousal -= 0.1;
    } else if (dur >= 75) {
      load += 0.07;
      arousal -= 0.04;
    }
  }

  const cognitiveLoad = Number(clamp(load, 0.05, 1.0).toFixed(3));
  const clampedArousal = Number(clamp(arousal, 0.05, 1.0).toFixed(3));
  const cognitiveTier: CognitiveTier =
    cognitiveLoad >= 0.62 ? "high" : cognitiveLoad <= 0.35 ? "low" : "medium";

  let valenceIntent: ValenceIntent = "comfort";
  if (cognitiveTier === "high") {
    valenceIntent = "growth";
  } else if (cognitiveTier === "low") {
    valenceIntent = clampedArousal >= 0.55 ? "relief" : "comfort";
  } else if (
    (big === "growth" || big === "health" || big === "creative" || big === "relationships") &&
    cognitiveLoad >= 0.48
  ) {
    valenceIntent = "growth";
  }

  return {
    cognitiveLoad,
    arousal: clampedArousal,
    cognitiveTier,
    valenceIntent,
  };
}

export function computeDemographicPriorWeight(eventCount: number): number {
  const n = Math.max(0, eventCount);
  const raw = 0.22 * Math.exp(-n / 15);
  return raw < 0.004 ? 0 : Number(raw.toFixed(4));
}

export interface DemographicContext {
  age: number | null;
  generation: string | null;
  lifeStageLabel: string | null;
  genderLabel: string;
  priorWeight: number;
  priorWeightPct: number;
  priorStatusVi: string;
  hasExplicitDemographics: boolean;
  scoreCandidate: (entry: IndexedVideo, psych: VideoPsychologyProfile) => number;
}

export function buildDemographicContext(params: {
  birthDate: string | null;
  gender: Gender;
  tastePrefs: Pick<ProfileTastePrefs, "learnVsFun" | "energyLevel">;
  eventCount: number;
  nowMs?: number;
}): DemographicContext {
  const parsed = parseValidBirthDate(params.birthDate, params.nowMs);
  const age = parsed?.age ?? null;

  let generation: string | null = null;
  let lifeStageLabel: string | null = null;
  const bigTopicBoosts = new Map<string, number>();
  const durationBoosts = new Map<string, number>();

  if (parsed) {
    if (parsed.year >= 2010) generation = "Gen Alpha";
    else if (parsed.year >= 1997) generation = "Gen Z";
    else if (parsed.year >= 1981) generation = "Millennial";
    else if (parsed.year >= 1965) generation = "Gen X";
    else generation = "Boomer+";

    if (parsed.age <= 24) {
      lifeStageLabel = "Học tập & Khám phá trẻ (13–24)";
      for (const t of ["education", "entertainment", "relationships", "beauty", "gaming", "pets"]) {
        bigTopicBoosts.set(t, 0.24);
      }
      durationBoosts.set("<20s", 0.18);
      durationBoosts.set("20-60s", 0.14);
    } else if (parsed.age <= 34) {
      lifeStageLabel = "Xây sự nghiệp & Cân bằng (25–34)";
      for (const t of [
        "technology",
        "career",
        "finance",
        "business",
        "education",
        "relationships",
        "health",
        "entertainment",
        "pets",
      ]) {
        bigTopicBoosts.set(t, 0.22);
      }
      durationBoosts.set("20-60s", 0.14);
      durationBoosts.set("60-180s", 0.14);
    } else if (parsed.age <= 49) {
      lifeStageLabel = "Chiều sâu & Sức khỏe (35–49)";
      for (const t of [
        "finance",
        "business",
        "health",
        "family",
        "science",
        "travel",
        "food",
        "news",
      ]) {
        bigTopicBoosts.set(t, 0.22);
      }
      durationBoosts.set("60-180s", 0.18);
      durationBoosts.set(">180s", 0.12);
    } else {
      lifeStageLabel = "Sức khỏe & Thư thái (50+)";
      for (const t of ["health", "science", "travel", "food", "pets", "news", "lifestyle"]) {
        bigTopicBoosts.set(t, 0.24);
      }
      durationBoosts.set("60-180s", 0.16);
      durationBoosts.set(">180s", 0.16);
    }
  }

  // Subtle gender cold-start prior (soft <= 0.12, never excludes any topic)
  if (params.gender === "male") {
    for (const t of ["technology", "sports", "auto", "gaming", "finance"]) {
      bigTopicBoosts.set(t, (bigTopicBoosts.get(t) ?? 0) + 0.1);
    }
  } else if (params.gender === "female") {
    for (const t of ["beauty", "food", "relationships", "lifestyle", "pets"]) {
      bigTopicBoosts.set(t, (bigTopicBoosts.get(t) ?? 0) + 0.1);
    }
  }

  const hasSliders =
    Math.abs(params.tastePrefs.learnVsFun) >= 0.05 ||
    Math.abs(params.tastePrefs.energyLevel) >= 0.05;
  const hasExplicitDemographics = Boolean(parsed || params.gender !== "unspecified");
  const decayedWeight = hasExplicitDemographics
    ? computeDemographicPriorWeight(params.eventCount)
    : 0;
  // Optional user-configured taste sliders retain a small gentle floor (0.06) if set
  const effectiveWeight = hasSliders ? Math.max(decayedWeight, 0.06) : decayedWeight;
  const priorWeightPct = Number((decayedWeight * 100).toFixed(1));

  let priorStatusVi = "Chưa nhập nhân khẩu học — AI dựa hoàn toàn vào hành vi xem.";
  if (hasExplicitDemographics) {
    if (decayedWeight <= 0) {
      priorStatusVi = `Đã có ${params.eventCount} tín hiệu thật — ưu tiên nhân khẩu học đã tự giảm về 0%, hành vi thật làm chủ 100%.`;
    } else {
      priorStatusVi = `Đang hỗ trợ khởi động lạnh ở mức ${priorWeightPct}% (tự giảm về 0% sau ~45 lượt xem để tránh đóng khung).`;
    }
  }

  const scoreCandidate = (entry: IndexedVideo, psych: VideoPsychologyProfile): number => {
    if (effectiveWeight <= 0) return 0;
    let sum = 0;

    // 1. Scientific demographic cohort + light gender nudge (decays to 0)
    if (decayedWeight > 0) {
      const demoRatio = decayedWeight / effectiveWeight;
      const big = (entry.video.bigTopic ?? "").toLowerCase();
      if (big && bigTopicBoosts.has(big)) {
        sum += (bigTopicBoosts.get(big) ?? 0) * demoRatio;
      }
      const dur = entry.video.durationSec;
      const durBucket =
        dur === null || !Number.isFinite(dur) || dur <= 0
          ? null
          : dur < 20
            ? "<20s"
            : dur < 60
              ? "20-60s"
              : dur < 180
                ? "60-180s"
                : ">180s";
      if (durBucket && durationBoosts.has(durBucket)) {
        sum += (durationBoosts.get(durBucket) ?? 0) * demoRatio;
      }
    }

    // 2. Explicit user taste sliders (optional)
    if (Math.abs(params.tastePrefs.learnVsFun) >= 0.05) {
      // +1 favors high cognitive load, -1 favors low cognitive load
      const loadCentered = (psych.cognitiveLoad - 0.5) * 2; // [-0.9, +1]
      sum += params.tastePrefs.learnVsFun * loadCentered * 0.45;
    }
    if (Math.abs(params.tastePrefs.energyLevel) >= 0.05) {
      const arousalCentered = (psych.arousal - 0.5) * 2;
      sum += params.tastePrefs.energyLevel * arousalCentered * 0.35;
    }

    return clamp(sum, -1, 1);
  };

  return {
    age,
    generation,
    lifeStageLabel,
    genderLabel: GENDER_LABELS_VI[params.gender],
    priorWeight: effectiveWeight,
    priorWeightPct,
    priorStatusVi,
    hasExplicitDemographics,
    scoreCandidate,
  };
}

interface ZodiacInfo {
  name: string;
  symbol: string;
  element: string;
  stereotypeVi: string;
}

function resolveZodiac(month: number, day: number): ZodiacInfo {
  if ((month === 3 && day >= 21) || (month === 4 && day <= 19)) {
    return {
      name: "Bạch Dương",
      symbol: "♈",
      element: "Lửa",
      stereotypeVi: "thích nhịp nhanh, thể thao, thử thách và năng lượng bùng nổ",
    };
  }
  if ((month === 4 && day >= 20) || (month === 5 && day <= 20)) {
    return {
      name: "Kim Ngưu",
      symbol: "♉",
      element: "Đất",
      stereotypeVi: "chuộng ẩm thực, thẩm mỹ tinh tế, nhạc êm và nội dung thư giãn",
    };
  }
  if ((month === 5 && day >= 21) || (month === 6 && day <= 20)) {
    return {
      name: "Song Tử",
      symbol: "♊",
      element: "Khí",
      stereotypeVi: "tò mò đa chủ đề, thích ngoại ngữ, công nghệ, hài hước và bắt trend nhanh",
    };
  }
  if ((month === 6 && day >= 21) || (month === 7 && day <= 22)) {
    return {
      name: "Cự Giải",
      symbol: "♋",
      element: "Nước",
      stereotypeVi: "thiên về tình cảm, đời sống ấm áp, thú cưng và nội dung chữa lành",
    };
  }
  if ((month === 7 && day >= 23) || (month === 8 && day <= 22)) {
    return {
      name: "Sư Tử",
      symbol: "♌",
      element: "Lửa",
      stereotypeVi: "cuốn hút bởi sân khấu, nhảy múa, sáng tạo nổi bật và phong cách cá nhân",
    };
  }
  if ((month === 8 && day >= 23) || (month === 9 && day <= 22)) {
    return {
      name: "Xử Nữ",
      symbol: "♍",
      element: "Đất",
      stereotypeVi: "ưa trật tự, kiến thức thực dụng, năng suất cá nhân và phân tích tỉ mỉ",
    };
  }
  if ((month === 9 && day >= 23) || (month === 10 && day <= 22)) {
    return {
      name: "Thiên Bình",
      symbol: "♎",
      element: "Khí",
      stereotypeVi: "yêu cái đẹp, thời trang, âm nhạc hài hòa và chuyện tình cảm tinh tế",
    };
  }
  if ((month === 10 && day >= 23) || (month === 11 && day <= 21)) {
    return {
      name: "Bọ Cạp",
      symbol: "♏",
      element: "Nước",
      stereotypeVi: "thích chiều sâu tâm lý, bí ẩn, khoa học và góc nhìn sắc bén",
    };
  }
  if ((month === 11 && day >= 22) || (month === 12 && day <= 21)) {
    return {
      name: "Nhân Mã",
      symbol: "♐",
      element: "Lửa",
      stereotypeVi: "mê du lịch, văn hóa mới, ngoại ngữ và giải trí phóng khoáng",
    };
  }
  if ((month === 12 && day >= 22) || (month === 1 && day <= 19)) {
    return {
      name: "Ma Kết",
      symbol: "♑",
      element: "Đất",
      stereotypeVi: "tập trung sự nghiệp, tài chính, kinh doanh và kỹ năng nâng cấp bản thân",
    };
  }
  if ((month === 1 && day >= 20) || (month === 2 && day <= 18)) {
    return {
      name: "Bảo Bình",
      symbol: "♒",
      element: "Khí",
      stereotypeVi: "say mê công nghệ/AI, ý tưởng độc lạ, khoa học và tư duy khác biệt",
    };
  }
  return {
    name: "Song Ngư",
    symbol: "♓",
    element: "Nước",
    stereotypeVi: "nhạy cảm với âm nhạc, nghệ thuật, tình yêu và khoảnh khắc dễ chịu",
  };
}

const LIFE_PATH_TITLES_VI: Record<number, string> = {
  1: "Người tiên phong",
  2: "Người kết nối tinh tế",
  3: "Người sáng tạo & biểu đạt",
  4: "Người xây nền tảng",
  5: "Người thích dịch chuyển & trải nghiệm",
  6: "Người chăm sóc & thẩm mỹ",
  7: "Người chiêm nghiệm & phân tích",
  8: "Người thực chiến & mục tiêu",
  9: "Người vị tha & rộng mở",
  11: "Trực giác nhạy bén (Master 11)",
  22: "Kiến trúc sư tầm nhìn (Master 22)",
};

function computeLifePathNumber(year: number, month: number, day: number): number {
  const sumDigits = (n: number): number =>
    String(Math.abs(n))
      .split("")
      .reduce((acc, ch) => acc + Number(ch), 0);

  let total = sumDigits(year) + sumDigits(month) + sumDigits(day);
  while (total > 9 && total !== 11 && total !== 22) {
    total = sumDigits(total);
  }
  return total;
}

export interface BirthFunCard {
  zodiacName: string;
  zodiacSymbol: string;
  zodiacElement: string;
  lifePathNumber: number;
  lifePathTitle: string;
  stereotypeVi: string;
  realityComparisonVi: string;
  rankingImpactNote: string;
}

/**
 * Pure UX storytelling card (Method A): strictly 0% impact on ranking score.
 * Contrasts playful birth-date stereotypes against real observed watching behavior.
 */
export function computeBirthFunCard(params: {
  birthDate: string | null;
  showBirthFunCard: boolean;
  topTopics: readonly ProfileAffinityItem[];
  watchedVideos: number;
  nowMs?: number;
}): BirthFunCard | null {
  if (!params.showBirthFunCard) return null;
  const parsed = parseValidBirthDate(params.birthDate, params.nowMs);
  if (!parsed) return null;

  const zodiac = resolveZodiac(parsed.month, parsed.day);
  const lifePathNumber = computeLifePathNumber(parsed.year, parsed.month, parsed.day);
  const lifePathTitle = LIFE_PATH_TITLES_VI[lifePathNumber] ?? `Số chủ đạo ${lifePathNumber}`;
  const posTopics = params.topTopics.filter((t) => t.score > 0.08).slice(0, 3);

  let realityComparisonVi: string;
  if (params.watchedVideos < 5 || posTopics.length === 0) {
    realityComparisonVi = `Hãy lướt thêm vài video — AI sẽ đối chiếu xem gu thật của bạn có khớp với lời đồn về ${zodiac.name} hay hoàn toàn bất ngờ!`;
  } else {
    const topicNames = posTopics.map((t) => t.label).join(", ");
    realityComparisonVi = `Lời đồn nói ${zodiac.name} (số ${lifePathNumber}) thường ${zodiac.stereotypeVi} — còn qua ${params.watchedVideos} video thật, AI quan sát thấy bạn đang cuốn mạnh nhất với: ${topicNames}.`;
  }

  return {
    zodiacName: zodiac.name,
    zodiacSymbol: zodiac.symbol,
    zodiacElement: zodiac.element,
    lifePathNumber,
    lifePathTitle,
    stereotypeVi: `${zodiac.name} (${zodiac.element}) · Số chủ đạo ${lifePathNumber} — ${lifePathTitle}: thường được đồn ${zodiac.stereotypeVi}.`,
    realityComparisonVi,
    rankingImpactNote:
      "Phương án A: Chỉ để giải trí & so sánh vui — 0% tác động vào công thức xếp hạng AI.",
  };
}

export interface BehavioralTraitItem {
  key: string;
  label: string;
  score: number;
  summaryVi: string;
  confidence: "low" | "medium" | "high";
}

export function inferBehavioralTraits(params: {
  watchedVideos: number;
  positiveTopicCount: number;
  totalTopicsExposed: number;
  highLoadCompletionRate: number | null;
  highLoadCount: number;
  avgPreferredArousal: number | null;
  bucketExposures: Record<TimeBucket, number>;
}): BehavioralTraitItem[] {
  const confidence: "low" | "medium" | "high" =
    params.watchedVideos >= 35 ? "high" : params.watchedVideos >= 12 ? "medium" : "low";

  const traits: BehavioralTraitItem[] = [];

  // 1. Openness (Cởi mở khám phá)
  const diversityScore =
    params.totalTopicsExposed <= 0
      ? 50
      : Math.round(
          clamp(
            (Math.min(params.totalTopicsExposed, 16) / 16) * 65 +
              (Math.min(params.positiveTopicCount, 10) / 10) * 35,
            12,
            98,
          ),
        );
  traits.push({
    key: "openness",
    label: "Độ cởi mở khám phá (Openness)",
    score: diversityScore,
    summaryVi:
      diversityScore >= 68
        ? "Bạn thích đa dạng chủ đề và dễ đón nhận nội dung mới từ luồng Khám phá."
        : diversityScore >= 42
          ? "Bạn cân bằng giữa các chủ đề quen thuộc và đổi gió vừa phải."
          : "Bạn có gu tập trung cao, thích bám sâu vào một số chủ đề tủ.",
    confidence,
  });

  // 2. Cognitive Endurance (Sức bền nội dung học sâu)
  const enduranceScore =
    params.highLoadCompletionRate !== null && params.highLoadCount >= 2
      ? Math.round(clamp(params.highLoadCompletionRate * 85 + Math.min(params.highLoadCount, 15), 10, 98))
      : 50;
  traits.push({
    key: "endurance",
    label: "Sức bền học sâu (Cognitive Endurance)",
    score: enduranceScore,
    summaryVi:
      params.highLoadCount < 2
        ? "Chưa đủ mẫu video kiến thức/giáo dục — AI sẽ tiếp tục đo sức bền nhận thức của bạn."
        : enduranceScore >= 68
          ? "Bạn xem trọn tốt các video kiến thức/ngoại ngữ dài, chịu tải nhận thức cao."
          : enduranceScore >= 42
            ? "Bạn học hiệu quả theo từng chặng ngắn rồi thích xen kẽ giải trí nhẹ."
            : "Bạn ưu tiên video ngắn gọn, nhẹ đầu; AI sẽ chèn video xả não sớm hơn.",
    confidence: params.highLoadCount >= 8 ? confidence : "low",
  });

  // 3. Energy / Arousal Preference
  const energyScore =
    params.avgPreferredArousal !== null
      ? Math.round(clamp(params.avgPreferredArousal * 100, 10, 96))
      : 50;
  traits.push({
    key: "energy",
    label: "Gu năng lượng (Dịu nhẹ ↔ Sôi động)",
    score: energyScore,
    summaryVi:
      params.avgPreferredArousal === null
        ? "Đang đo mức năng lượng video bạn hay dừng lại xem."
        : energyScore >= 62
          ? "Nghiêng về nhịp sôi động (nhảy, nhạc cuốn, hài, thể thao)."
          : energyScore >= 42
            ? "Linh hoạt giữa nội dung nhịp vừa và giải trí sôi động."
            : "Nghiêng về nhịp êm dịu, thư giãn (thú cưng, đời sống, cảm xúc nhẹ).",
    confidence,
  });

  // 4. Circadian Peak (Nhịp giờ vàng)
  const totalBucket = TIME_BUCKET_ORDER.reduce((sum, b) => sum + (params.bucketExposures[b] ?? 0), 0);
  if (totalBucket >= 3) {
    let peakBucket: TimeBucket = "evening";
    let peakVal = -1;
    for (const b of TIME_BUCKET_ORDER) {
      const val = params.bucketExposures[b] ?? 0;
      if (val > peakVal) {
        peakVal = val;
        peakBucket = b;
      }
    }
    const sharePct = Math.round((peakVal / totalBucket) * 100);
    traits.push({
      key: "chronotype",
      label: "Nhịp giờ vàng (Chronotype)",
      score: clamp(sharePct, 25, 100),
      summaryVi: `Hoạt động nhiều nhất vào ${TIME_BUCKET_META[peakBucket].shortLabel.toLowerCase()} (${TIME_BUCKET_META[peakBucket].hoursLabel}, chiếm ${sharePct}% phiên xem).`,
      confidence: totalBucket >= 20 ? "high" : totalBucket >= 8 ? "medium" : "low",
    });
  }

  return traits;
}

export interface TimeBucketAffinitySample {
  axis: "big_topic" | "cognitive_tier" | "duration_bucket" | "primary_topic";
  value: string;
  score: number;
  exposureCount: number;
}

export function resolveCircadianTargetLoad(
  bucket: TimeBucket,
  bucketAffinities: readonly TimeBucketAffinitySample[],
): number {
  const meta = TIME_BUCKET_META[bucket];
  const tierScores: Record<CognitiveTier, number> = { high: 0, medium: 0, low: 0 };
  let tierExposures = 0;

  for (const item of bucketAffinities) {
    if (item.axis !== "cognitive_tier") continue;
    if (item.value === "high" || item.value === "medium" || item.value === "low") {
      tierScores[item.value] = Math.tanh(item.score);
      tierExposures += item.exposureCount;
    }
  }

  if (tierExposures <= 0) {
    return meta.defaultTargetLoad;
  }

  const learnedTarget = clamp(0.5 + (tierScores.high - tierScores.low) * 0.34, 0.16, 0.86);
  const personalBlend = Math.min(1, tierExposures / 12);
  return Number(
    (meta.defaultTargetLoad * (1 - personalBlend) + learnedTarget * personalBlend).toFixed(3),
  );
}

export function scoreCircadianFit(params: {
  entry: IndexedVideo;
  psych: VideoPsychologyProfile;
  durationBucket: string | null;
  bucket: TimeBucket;
  bucketLookup: Map<string, TimeBucketAffinitySample>;
  bucketTotalExposures: number;
}): number {
  const meta = TIME_BUCKET_META[params.bucket];
  const defaultPrior = meta.defaultTierPriors[params.psych.cognitiveTier] ?? 0;

  let learnedSum = 0;
  let learnedWeight = 0;

  const tierSample = params.bucketLookup.get(`cognitive_tier\0${params.psych.cognitiveTier}`);
  if (tierSample) {
    learnedSum += Math.tanh(tierSample.score) * 0.45;
    learnedWeight += 0.45;
  }
  if (params.entry.video.bigTopic) {
    const bigSample = params.bucketLookup.get(`big_topic\0${params.entry.video.bigTopic}`);
    if (bigSample) {
      learnedSum += Math.tanh(bigSample.score) * 0.35;
      learnedWeight += 0.35;
    }
  }
  if (params.entry.video.primaryTopic) {
    const topicSample = params.bucketLookup.get(
      `primary_topic\0${params.entry.video.primaryTopic}`,
    );
    if (topicSample) {
      learnedSum += Math.tanh(topicSample.score) * 0.25;
      learnedWeight += 0.25;
    }
  }
  if (params.durationBucket) {
    const durSample = params.bucketLookup.get(`duration_bucket\0${params.durationBucket}`);
    if (durSample) {
      learnedSum += Math.tanh(durSample.score) * 0.15;
      learnedWeight += 0.15;
    }
  }

  const learnedScore = learnedWeight > 0 ? learnedSum / learnedWeight : 0;
  const personalBlend =
    learnedWeight > 0 ? Math.min(1, params.bucketTotalExposures / 12) : 0;

  return clamp(defaultPrior * (1 - personalBlend) + learnedScore * personalBlend, -1, 1);
}
