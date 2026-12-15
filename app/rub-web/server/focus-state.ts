import type {
  CognitiveTier,
  LearningMode,
  LearningModeSource,
  RubFeatureFlags,
  VideoArchetype,
} from "../shared/contracts.js";
import { normalizeTimezone } from "./reco-psychology.js";

export type FocusZone = LearningMode; // "chill" | "balanced" | "focus"
export type FocusLanguage = "en" | "zh";
export type DurationSlotRole = "normal" | "relief" | "focus_micro_break";
export type LanguagePolicyMode = "none" | "soft_low" | "soft_high" | "strict";

export const FOCUS_HYSTERESIS = {
  chillToBalanced: 33,
  balancedToChill: 27,
  balancedToFocus: 73,
  focusToBalanced: 67,
} as const;

export const DEFAULT_SOFT_ANCHOR_TTL_SEC = 15 * 60; // 15 minutes
export const FOCUS_DECAY_HALF_LIFE_MS = 45 * 60_000; // 45 minutes toward circadian baseline
export const FOCUS_DELTA_MIN = -12;
export const FOCUS_DELTA_MAX = 10;
export const DEFAULT_EXERCISE_INTENSITY = 0.65;
export const DEFAULT_MID_VIDEO_MUTE_MS = 45 * 60_000;

export const MODE_ANCHOR_SCORES: Record<FocusZone, number> = {
  chill: 15,
  balanced: 50,
  focus: 80,
};

export interface StoredFocusState {
  userId: string;
  confirmedScore: number;
  resolvedZone: FocusZone;
  exerciseIntensity: number;
  focusLanguage: FocusLanguage | null;
  softAnchorScore: number | null;
  softAnchorStartedAt: string | null;
  softAnchorTtlSec: number;
  softAnchorExpiresAt: string | null;
  midVideoMutedUntil: string | null;
  updatedAt: string;
}

export interface EvaluatedFocusState {
  score: number;
  zone: FocusZone;
  confirmedScore: number;
  decayedScore: number;
  baselineScore: number;
  anchorWeight: number;
  softAnchorScore: number | null;
  source: LearningModeSource;
  exerciseIntensity: number;
  focusLanguage: FocusLanguage | null;
  midVideoMuted: boolean;
  midVideoMutedUntil: string | null;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round1(v: number): number {
  return Number(v.toFixed(1));
}

function parseBoolEnv(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined) return defaultValue;
  const norm = raw.trim().toLowerCase();
  if (norm === "0" || norm === "false" || norm === "off" || norm === "no") return false;
  if (norm === "1" || norm === "true" || norm === "on" || norm === "yes") return true;
  return defaultValue;
}

export function resolveFeatureFlags(
  env: Record<string, string | undefined> = process.env,
  overrides?: Partial<RubFeatureFlags>,
): RubFeatureFlags {
  return {
    focusV4Enabled: overrides?.focusV4Enabled ?? parseBoolEnv(env.RUB_FOCUS_V4_ENABLED, true),
    midVideoCheckEnabled:
      overrides?.midVideoCheckEnabled ?? parseBoolEnv(env.RUB_MID_VIDEO_CHECK_ENABLED, true),
    recallPairEnabled:
      overrides?.recallPairEnabled ?? parseBoolEnv(env.RUB_RECALL_PAIR_ENABLED, true),
    deepPracticeEnabled:
      overrides?.deepPracticeEnabled ?? parseBoolEnv(env.RUB_DEEP_PRACTICE_ENABLED, false),
    examBankEnabled:
      overrides?.examBankEnabled ?? parseBoolEnv(env.RUB_EXAM_BANK_ENABLED, false),
  };
}

/**
 * Single authoritative zone resolver with exact ±3 hysteresis around 30 and 70:
 * - Chill -> Balanced at >= 33
 * - Balanced -> Chill at <= 27
 * - Balanced -> Focus at >= 73
 * - Focus -> Balanced at <= 67
 */
export function resolveFocusZone(score: number, prevZone: FocusZone | null): FocusZone {
  const s = clamp(Number.isFinite(score) ? score : 50, 0, 100);
  if (prevZone === null) {
    if (s >= 70) return "focus";
    if (s < 30) return "chill";
    return "balanced";
  }
  if (prevZone === "chill") {
    if (s >= FOCUS_HYSTERESIS.balancedToFocus) return "focus";
    if (s >= FOCUS_HYSTERESIS.chillToBalanced) return "balanced";
    return "chill";
  }
  if (prevZone === "focus") {
    if (s <= FOCUS_HYSTERESIS.balancedToChill) return "chill";
    if (s <= FOCUS_HYSTERESIS.focusToBalanced) return "balanced";
    return "focus";
  }
  // prevZone === "balanced"
  if (s <= FOCUS_HYSTERESIS.balancedToChill) return "chill";
  if (s >= FOCUS_HYSTERESIS.balancedToFocus) return "focus";
  return "balanced";
}

const localHourMinuteFmtCache = new Map<string, Intl.DateTimeFormat>();

export function resolveLocalFractionalHour(nowMs: number, timezone?: string | null): number {
  const tz = normalizeTimezone(timezone);
  try {
    let fmt = localHourMinuteFmtCache.get(tz);
    if (!fmt) {
      fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hour: "numeric",
        minute: "numeric",
        hourCycle: "h23",
      });
      if (localHourMinuteFmtCache.size < 128) {
        localHourMinuteFmtCache.set(tz, fmt);
      }
    }
    const parts = fmt.formatToParts(new Date(nowMs));
    const h = Number(parts.find((p) => p.type === "hour")?.value ?? NaN);
    const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
    if (Number.isFinite(h)) {
      return (((h % 24) + 24) % 24) + clamp(Number.isFinite(m) ? m : 0, 0, 59) / 60;
    }
  } catch {
    // Fallback to UTC+7
  }
  const d = new Date(nowMs + 7 * 3600_000);
  return d.getUTCHours() + d.getUTCMinutes() / 60;
}

const CIRCADIAN_KNOTS: ReadonlyArray<readonly [number, number]> = [
  [0.0, 29],
  [2.0, 26],
  [5.0, 35],
  [9.0, 56],
  [14.0, 50],
  [19.0, 44],
  [22.5, 32],
  [24.0, 29],
];

/**
 * Continuous circadian baseline score (no abrupt jumps across hour boundaries).
 * Stays strictly inside [18, 66] so circadian rhythm alone never forces Focus.
 */
export function computeCircadianBaselineScore(params: {
  nowMs: number;
  timezone?: string | null;
  learnVsFunSlider?: number;
  learningActive?: boolean;
}): number {
  const h = resolveLocalFractionalHour(params.nowMs, params.timezone);
  let base = 46;
  for (let i = 0; i < CIRCADIAN_KNOTS.length - 1; i += 1) {
    const [h0, s0] = CIRCADIAN_KNOTS[i]!;
    const [h1, s1] = CIRCADIAN_KNOTS[i + 1]!;
    if (h >= h0 && h <= h1) {
      const t = h1 > h0 ? (h - h0) / (h1 - h0) : 0;
      base = s0 + (s1 - s0) * t;
      break;
    }
  }
  const sliderDelta = clamp(params.learnVsFunSlider ?? 0, -1, 1) * 10;
  const learningNudge = params.learningActive ? 3 : 0;
  return round1(clamp(base + sliderDelta + learningNudge, 18, 66));
}

/**
 * Pure-read evaluation of effective Focus state at `nowMs`.
 * NEVER mutates storage. Used identically by GET/feed/dashboard reads
 * AND inside write transactions to compute `(preScore, preZone)` before applying delta.
 */
export function evaluateEffectiveFocus(
  dbState: StoredFocusState | null,
  params: {
    nowMs: number;
    timezone?: string | null;
    learnVsFunSlider?: number;
    learningActive?: boolean;
    defaultFocusLanguage?: FocusLanguage | null;
  },
): EvaluatedFocusState {
  const baselineScore = computeCircadianBaselineScore({
    nowMs: params.nowMs,
    timezone: params.timezone,
    learnVsFunSlider: params.learnVsFunSlider,
    learningActive: params.learningActive,
  });

  if (!dbState) {
    const zone = resolveFocusZone(baselineScore, null);
    return {
      score: baselineScore,
      zone,
      confirmedScore: baselineScore,
      decayedScore: baselineScore,
      baselineScore,
      anchorWeight: 0,
      softAnchorScore: null,
      source: "auto",
      exerciseIntensity: DEFAULT_EXERCISE_INTENSITY,
      focusLanguage: params.defaultFocusLanguage ?? null,
      midVideoMuted: false,
      midVideoMutedUntil: null,
    };
  }

  const updatedMs = Date.parse(dbState.updatedAt);
  const idleMs = Number.isFinite(updatedMs) ? Math.max(0, params.nowMs - updatedMs) : 0;
  const decayFactor = Math.exp(-Math.LN2 * (idleMs / FOCUS_DECAY_HALF_LIFE_MS));
  const decayedScore = round1(
    clamp(baselineScore + (dbState.confirmedScore - baselineScore) * decayFactor, 0, 100),
  );

  // Linearly decaying soft anchor: w(t) = max(0, 1 - elapsed / ttl)
  let anchorWeight = 0;
  let activeAnchorScore: number | null = null;
  if (dbState.softAnchorScore !== null && dbState.softAnchorExpiresAt) {
    const expiresMs = Date.parse(dbState.softAnchorExpiresAt);
    const ttlMs = Math.max(
      1_000,
      Math.max(60, dbState.softAnchorTtlSec || DEFAULT_SOFT_ANCHOR_TTL_SEC) * 1000,
    );
    const startedMsRaw = dbState.softAnchorStartedAt ? Date.parse(dbState.softAnchorStartedAt) : NaN;
    const startedMs = Number.isFinite(startedMsRaw) ? startedMsRaw : expiresMs - ttlMs;
    if (
      Number.isFinite(expiresMs) &&
      params.nowMs >= startedMs - 60_000 &&
      params.nowMs < expiresMs
    ) {
      const elapsedMs = Math.max(0, params.nowMs - startedMs);
      anchorWeight = Number(clamp(1 - elapsedMs / ttlMs, 0, 1).toFixed(4));
      if (anchorWeight > 0) {
        activeAnchorScore = clamp(dbState.softAnchorScore, 0, 100);
      }
    }
  }

  const blendedScore =
    activeAnchorScore !== null && anchorWeight > 0
      ? decayedScore * (1 - anchorWeight) + activeAnchorScore * anchorWeight
      : decayedScore;
  const score = round1(clamp(blendedScore, 0, 100));
  const zone = resolveFocusZone(score, dbState.resolvedZone);

  const mutedUntilMs = dbState.midVideoMutedUntil ? Date.parse(dbState.midVideoMutedUntil) : NaN;
  const midVideoMuted = Number.isFinite(mutedUntilMs) && params.nowMs < mutedUntilMs;

  return {
    score,
    zone,
    confirmedScore: dbState.confirmedScore,
    decayedScore,
    baselineScore,
    anchorWeight,
    softAnchorScore: activeAnchorScore,
    source: anchorWeight >= 0.15 ? "user_nudge" : "auto",
    exerciseIntensity: Number(clamp(dbState.exerciseIntensity, 0, 1).toFixed(3)),
    focusLanguage: dbState.focusLanguage ?? params.defaultFocusLanguage ?? null,
    midVideoMuted,
    midVideoMutedUntil: midVideoMuted ? dbState.midVideoMutedUntil : null,
  };
}

/**
 * Bounded focus score contribution from a single watch event: strictly in [-12, +10].
 * Skipping a study video causes a gentle step down (-5..-10), never collapsing Focus straight to Chill.
 */
export function computeWatchFocusDelta(params: {
  archetype: Exclude<VideoArchetype, "micro_exercise">;
  cognitiveTier: CognitiveTier;
  durationSec: number | null;
  watchRatio: number;
  dwellSec: number;
  reward: number;
  replays: number;
  isQuickSkip: boolean;
  exitDirection?: string;
  hasStudyMicro: boolean;
  consecutiveStudySkips?: number;
  cognitiveFatigue?: number;
}): number {
  if (params.exitDirection === "prev" && params.dwellSec < 2.2) {
    return 0;
  }

  const dur = params.durationSec ?? 0;
  const isCleanComplete = !params.isQuickSkip && params.watchRatio >= 0.85 && params.replays === 0;
  const isEngaged =
    !params.isQuickSkip && (isCleanComplete || params.reward >= 0.45 || params.hasStudyMicro);
  const isPassiveReliefLoop =
    params.archetype === "pure_relief" && params.replays >= 2 && !params.hasStudyMicro;

  let delta = 0;

  if (params.isQuickSkip) {
    if (params.archetype === "pure_study" || params.cognitiveTier === "high") {
      const streak = Math.max(0, params.consecutiveStudySkips ?? 0);
      delta = streak >= 2 ? -10 : streak >= 1 ? -8 : -5;
    } else if (params.archetype === "pure_relief" || params.cognitiveTier === "low") {
      // Skipping pure entertainment signals desire to focus
      delta = 4;
    } else {
      delta = -3;
    }
  } else if (isEngaged) {
    if (params.archetype === "pure_study" || params.cognitiveTier === "high") {
      const durBonus = dur >= 600 ? 3 : dur >= 300 ? 2 : dur >= 180 ? 1 : 0;
      const microBonus = params.hasStudyMicro ? 2 : 0;
      delta = 5 + durBonus + microBonus;
    } else if (params.archetype === "stealth_learning") {
      const durBonus = dur >= 300 ? 1 : 0;
      delta = 4 + durBonus + (params.hasStudyMicro ? 2 : 0);
    } else if (params.archetype === "motivation_bridge") {
      delta = 3;
    } else if (params.archetype === "pure_relief" || params.cognitiveTier === "low") {
      delta = isPassiveReliefLoop ? -2 : -4;
    }
  } else if (params.watchRatio >= 0.35) {
    if (params.archetype === "pure_study" || params.archetype === "stealth_learning") {
      delta = params.hasStudyMicro ? 3 : 1.5;
    } else if (params.archetype === "pure_relief") {
      delta = -1.5;
    }
  }

  // Mild fatigue dampening when user is already heavily fatigued and skips/disengages
  if ((params.cognitiveFatigue ?? 0) >= 0.72 && delta < 0) {
    delta -= 1.5;
  }

  return round1(clamp(delta, FOCUS_DELTA_MIN, FOCUS_DELTA_MAX));
}

/**
 * Decoupled exercise impact:
 * - Answering correctly gently builds both focusScore and exerciseIntensity.
 * - Answering wrongly does NOT kick the learner out of Focus (confidence_boost lowers band instead).
 * - Skipping an exercise reduces exerciseIntensity (and triggers surface cooldown), NOT focusScore.
 */
export function computeExerciseImpact(params: {
  surface: "mid_video_check" | "post_video_recall" | "deep_practice";
  skipped: boolean;
  correct: boolean;
}): { focusDelta: number; intensityDelta: number } {
  if (params.skipped) {
    return {
      focusDelta: 0,
      intensityDelta: params.surface === "mid_video_check" ? -0.18 : -0.22,
    };
  }
  if (params.correct) {
    return {
      focusDelta:
        params.surface === "deep_practice" ? 6 : params.surface === "post_video_recall" ? 3.5 : 2,
      intensityDelta: params.surface === "mid_video_check" ? 0.06 : 0.09,
    };
  }
  // Wrong attempt: preserve Focus! Slightly ease intensity; confidence_boost adjusts band.
  return {
    focusDelta: 0,
    intensityDelta: -0.04,
  };
}

const DURATION_CURVE_KNOTS: ReadonlyArray<readonly [number, number]> = [
  [0, 30],
  [15, 38],
  [30, 180],
  [50, 330],
  [60, 450],
  [70, 600],
  [85, 750],
  [100, 840],
];

/**
 * Piecewise log-duration target in seconds for a continuous focusScore in [0, 100]:
 * 15 -> ~38s (short), 30 -> 3m (180s), 50 -> 5.5m (330s), 70 -> 10m (600s), 85 -> 12.5m, 100 -> 14m.
 */
export function resolveTargetDurationSec(focusScore: number): number {
  const s = clamp(focusScore, 0, 100);
  for (let i = 0; i < DURATION_CURVE_KNOTS.length - 1; i += 1) {
    const [s0, d0] = DURATION_CURVE_KNOTS[i]!;
    const [s1, d1] = DURATION_CURVE_KNOTS[i + 1]!;
    if (s >= s0 && s <= s1) {
      const t = s1 > s0 ? (s - s0) / (s1 - s0) : 0;
      const logTarget = Math.log(d0) + (Math.log(d1) - Math.log(d0)) * t;
      return Math.round(Math.exp(logTarget));
    }
  }
  return 600;
}

/**
 * Continuous duration fit score in [-0.45, +0.45].
 * - `focus_micro_break`: strongly favors 20-90s (relaxed up to 150s for ZH when needed).
 * - `relief`: short micro-breaks <= 45s.
 * - `normal`: log-duration curve along focusScore; in Focus (>=70), videos >= target (10-30m+) get zero upper penalty.
 */
export function scoreDurationCurve(params: {
  durationSec: number | null;
  focusScore: number;
  slotRole: DurationSlotRole;
  language?: FocusLanguage | null;
  fallbackMinDurationSec?: number;
}): number {
  const dur = params.durationSec;
  if (dur === null || !Number.isFinite(dur) || dur <= 0) return 0;

  if (params.slotRole === "focus_micro_break") {
    if (dur >= 15 && dur <= 90) return 0.42;
    if (dur < 15) return 0.14;
    if (dur <= 150) return params.language === "zh" ? 0.24 : 0.04;
    return -0.45;
  }

  if (params.slotRole === "relief") {
    if (dur <= 45) return 0.16;
    if (dur <= 90) return 0.04;
    if (dur >= 180) return -0.32;
    return -0.08;
  }

  const s = clamp(params.focusScore, 0, 100);
  const rawTarget = resolveTargetDurationSec(s);
  const targetSec =
    params.fallbackMinDurationSec && params.fallbackMinDurationSec > 0
      ? Math.min(rawTarget, params.fallbackMinDurationSec)
      : rawTarget;

  // Chill deep zone (<= 22): strongly favor short clips (<60s), avoid long lectures
  if (s <= 22) {
    if (dur <= 60) return 0.34;
    if (dur <= 120) return 0.04;
    if (dur < 180) return -0.16;
    return -0.42;
  }

  const logDiff = Math.log(Math.max(dur, 5)) - Math.log(Math.max(targetSec, 15));

  // Focus (>= 70): never penalize videos longer than target (10m-30m+ stay peak!)
  if (s >= 70) {
    if (logDiff >= 0) {
      return Number(clamp(0.42 - Math.max(0, dur - 2400) / 3600 * 0.12, 0.28, 0.42).toFixed(4));
    }
    const fit = Math.exp(-(logDiff * logDiff) / (2 * 0.72 * 0.72));
    return Number(clamp(fit * 0.82 - 0.4, -0.42, 0.42).toFixed(4));
  }

  // Balanced transition (23..69): smooth log-Gaussian centered on targetSec(s)
  const sigma = logDiff < 0 ? 0.78 : 0.92;
  const fit = Math.exp(-(logDiff * logDiff) / (2 * sigma * sigma));
  return Number(clamp(fit * 0.76 - 0.36, -0.4, 0.4).toFixed(4));
}

export function resolveLanguagePolicy(
  focusZone: FocusZone,
  focusScore: number,
  hasFocusLanguage: boolean,
): LanguagePolicyMode {
  if (!hasFocusLanguage) return "none";
  if (focusZone === "focus") return "strict";
  if (focusZone === "chill") return "none";
  return focusScore >= 50 ? "soft_high" : "soft_low";
}

export function buildFocusModeReasonVi(params: {
  score: number;
  zone: FocusZone;
  source: LearningModeSource;
  focusLanguage: FocusLanguage | null;
}): string {
  const rounded = Math.round(params.score);
  const langLabel =
    params.focusLanguage === "zh"
      ? "Tiếng Trung"
      : params.focusLanguage === "en"
        ? "Tiếng Anh"
        : null;

  if (params.source === "user_nudge") {
    if (params.zone === "focus") {
      return langLabel
        ? `Tập trung (${rounded}/100 · khóa ${langLabel}) — ưu tiên video dài 10p+, bài tập sâu và vi-nghỉ ngắn chuẩn ${langLabel}.`
        : `Tập trung (${rounded}/100) — ưu tiên video dài và mạch học sâu liên tục.`;
    }
    if (params.zone === "chill") {
      return `Thư giãn (${rounded}/100) — ưu tiên clip ngắn nhẹ đầu, đa ngôn ngữ tự do và tạm nghỉ bài tập.`;
    }
    return langLabel
      ? `Hòa hợp (${rounded}/100 · nghiêng ${langLabel}) — chuyển tiếp mượt từ clip 3–5p+ sang mạch học sâu.`
      : `Hòa hợp (${rounded}/100) — đan xen giải trí nhẹ và nội dung học vừa sức.`;
  }

  if (params.zone === "focus") {
    return langLabel
      ? `AI giữ mạch Tập trung (${rounded}/100 · đơn ngữ ${langLabel}) — ưu tiên video dài, câu hỏi theo trình độ và vi-nghỉ chuẩn ${langLabel}.`
      : `AI giữ mạch Tập trung (${rounded}/100) — ưu tiên video dài và học sâu liên tục.`;
  }
  if (params.zone === "chill") {
    return `AI giữ nhịp Thư giãn (${rounded}/100) — ưu tiên video ngắn giải trí hợp gu để hồi phục năng lượng.`;
  }
  return langLabel
    ? `AI đang ở nhịp Hòa hợp (${rounded}/100 · ưu tiên ${langLabel}) — tăng dần thời lượng video 3–5p+ để nâng mượt lên Tập trung.`
    : `AI đang ở nhịp Hòa hợp (${rounded}/100) — cân bằng giải trí nhẹ và nội dung học tập.`;
}
