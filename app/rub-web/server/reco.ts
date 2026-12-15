import {
  type CognitiveTier,
  DEFAULT_PROFILE_TASTE_PREFS,
  type FeedDurationTier,
  type FocusLanguage,
  type LearningBadge,
  type LearningMode,
  type LearningModeSource,
  type PersonalProfileResponse,
  PLATFORM_LABELS,
  type Platform,
  type ProfileAffinityItem,
  type RecoPhase,
  type RecoSlotType,
  type RubFeatureFlags,
  type TimeBucket,
  type VideoArchetype,
  type WarehouseVideo,
  type WatchMicroSignals,
} from "../shared/contracts.js";
import {
  buildFocusModeReasonVi,
  evaluateEffectiveFocus,
  type EvaluatedFocusState,
  type LanguagePolicyMode,
  MODE_ANCHOR_SCORES,
  resolveFeatureFlags,
  resolveLanguagePolicy,
  scoreDurationCurve,
} from "./focus-state.js";
import { extractReviewTermsFromLearnerCache } from "./onlydict-bridge.js";
import {
  type LearningShadowStore,
  type LiveLearningCandidateScore,
  type LiveLearningContext,
} from "./reco-learning.js";
import {
  buildDemographicContext,
  classifyVideoArchetype,
  COGNITIVE_TIER_LABELS_VI,
  COGNITIVE_TIER_SHORT_VI,
  computeBirthFunCard,
  DEFAULT_TIMEZONE,
  inferBehavioralTraits,
  PHASE_LABELS_VI,
  PHASE_SCIENCE_NOTES_VI,
  profileVideoPsychology,
  resolveCircadianTargetLoad,
  resolveLambdaModePhase,
  resolveSlotLearningMultiplier,
  resolveTimeBucket,
  scoreCircadianFit,
  scoreReliefCandidatePrior,
  TIME_BUCKET_META,
  TIME_BUCKET_ORDER,
  type TimeBucketAffinitySample,
  type VideoPsychologyProfile,
} from "./reco-psychology.js";
import {
  affinityKey,
  decayScore,
  type FeatureAxis,
  type RecoStore,
  type StoredAffinity,
  type StoredEvent,
  type StoredExerciseSubmissionSummary,
  type StoredInteraction,
  type StoredTimeAffinity,
  type VideoFeatureItem,
  type ViewerProfileSummary,
} from "./reco-store.js";
import type { IndexedCreator, IndexedVideo, WarehouseStore } from "./warehouse.js";

export type { RecoSlotType };

export interface ScoreBreakdown {
  total: number;
  session: number;
  longTerm: number;
  circadian: number;
  pacing: number;
  demoPrior: number;
  prior: number;
  freshness: number;
  explore: number;
  seenPenalty: number;
  satiationPenalty: number;
  jitter: number;
  cognitiveLoad: number;
  cognitiveTier: CognitiveTier;
  slot: RecoSlotType;
  reason: string;
  learningScore?: number;
  lambdaEff?: number;
  archetype?: VideoArchetype;
}

export interface RankedVideoResult {
  entry: IndexedVideo;
  planIndex: number;
  breakdown: ScoreBreakdown;
  learningBadge?: LearningBadge | null;
}

export interface EffectiveFormulaWeights {
  session: number;
  longTerm: number;
  circadian: number;
  pacing: number;
  demoPrior: number;
  prior: number;
  freshness: number;
  explore: number;
}

export interface SlotMixSummary {
  exploit: number;
  relief: number;
  explore: number;
  fresh: number;
}

export interface SessionPsychologySnapshot {
  phase: RecoPhase;
  phaseLabel: string;
  phaseReasonVi: string;
  scienceNoteVi?: string;
  learningMode?: LearningMode;
  learningModeSource?: LearningModeSource;
  focusMomentum?: number;
  focusScore?: number;
  focusZone?: LearningMode;
  focusLanguage?: FocusLanguage | null;
  exerciseIntensity?: number;
  softAnchorScore?: number | null;
  softAnchorWeight?: number;
  modeReasonVi?: string;
  cognitiveFatigue: number;
  targetCognitiveLoad: number;
  inTasteSkipCount: number;
  recentSkipCount: number;
  flowLock: boolean;
  hedonicStreak?: number;
  studyAversionSkips?: number;
  deepLearningStreak?: number;
  motivationBridgeCooldown?: number;
  confidenceBoostRemaining?: number;
  effectiveBandShift?: number;
  currentTimeBucket: TimeBucket;
  currentTimeBucketLabel: string;
  satiatedTopics: string[];
  cooledCognitiveTiers: CognitiveTier[];
}

export interface SessionMoodSummary {
  eventCount: number;
  topCreators: Array<{ value: string; score: number }>;
  topTopics: Array<{ value: string; score: number }>;
  topKeywords: Array<{ value: string; score: number }>;
  cooledCreators: string[];
  cooledTopics: string[];
}

export interface InspectProfileSnapshot {
  formulaVersion: string;
  weights: EffectiveFormulaWeights;
  slotMix: SlotMixSummary;
  psychology: SessionPsychologySnapshot;
  userId: string;
  sessionMood: SessionMoodSummary;
  longTermAffinities: Record<
    FeatureAxis,
    Array<{ value: string; score: number; exposures: number; positives: number; negatives: number }>
  >;
  topNext: Array<{
    rank: number;
    videoKey: string;
    title: string;
    creator: string;
    platform: Platform;
    primaryTopic: string | null;
    primaryTopicLabel: string | null;
    bigTopicLabel: string | null;
    durationSec: number | null;
    qualityGrade: string | null;
    selectionScore: number | null;
    breakdown: ScoreBreakdown;
  }>;
  recentEvents: Array<
    StoredEvent & {
      title: string | null;
      creator: string | null;
      primaryTopicLabel: string | null;
    }
  >;
}

export const FORMULA_VERSION = "rub-reco-v4.0";
export const LEGACY_FORMULA_VERSION = "rub-reco-v3.2";

export const FORMULA_WEIGHTS = {
  session: 0.36,
  longTerm: 0.28,
  circadian: 0.08,
  pacing: 0.09,
  demoPrior: 0,
  prior: 0.09,
  freshness: 0.05,
  explore: 0.05,
} as const;

/**
 * Content / identity axes (sum = 1.00) normalized via Bayesian shrinkage so strong
 * topic/creator matches generalize immediately without tiny-weight division noise.
 */
const CONTENT_AXIS_WEIGHTS: Partial<Record<FeatureAxis, number>> = {
  creator: 0.28,
  primary_topic: 0.3,
  big_topic: 0.12,
  label: 0.12,
  keyword: 0.18,
};

/**
 * Context / format axes (sum = 0.15) summed directly without dividing by small
 * presentWeight, preventing same-platform / same-language bleed into unrelated topics.
 */
const CONTEXT_AXIS_WEIGHTS: Partial<Record<FeatureAxis, number>> = {
  language: 0.05,
  audio_type: 0.05,
  duration_bucket: 0.03,
  platform: 0.02,
};

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "your",
  "you",
  "are",
  "was",
  "were",
  "have",
  "has",
  "had",
  "not",
  "but",
  "what",
  "when",
  "how",
  "why",
  "who",
  "all",
  "can",
  "just",
  "like",
  "more",
  "about",
  "into",
  "out",
  "over",
  "only",
  "very",
  "also",
  "video",
  "tiktok",
  "douyin",
  "youtube",
  "shorts",
  "fyp",
  "foryou",
  "viral",
  "trending",
  "xuhuong",
  "warehouse",
  "của",
  "cua",
  "cho",
  "với",
  "voi",
  "này",
  "nay",
  "các",
  "cac",
  "một",
  "mot",
  "những",
  "nhung",
  "được",
  "duoc",
  "trong",
  "không",
  "khong",
  "khi",
  "như",
  "nhu",
  "cách",
  "cach",
  "bạn",
  "ban",
  "người",
  "nguoi",
  "trên",
  "tren",
  "để",
  "de",
  "là",
  "la",
  "và",
  "va",
  "có",
  "co",
  "từ",
  "tu",
  "thì",
  "thi",
  "mà",
  "ma",
  "về",
  "ve",
  "đã",
  "da",
  "hay",
  "rất",
  "rat",
  "nhiều",
  "nhieu",
]);

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function resolveDurationBucket(durationSec: number | null): string | null {
  if (durationSec === null || !Number.isFinite(durationSec) || durationSec <= 0) return null;
  if (durationSec < 20) return "<20s";
  if (durationSec < 60) return "20-60s";
  if (durationSec < 180) return "60-180s";
  return ">180s";
}

export function extractKeywords(title: string, summaryVi: string | null): string[] {
  const combined = `${title} ${summaryVi ?? ""}`.toLowerCase();
  const tokens: string[] = [];
  const seen = new Set<string>();

  for (const match of combined.matchAll(/#([\p{L}\p{N}_-]{2,28})/gu)) {
    const tag = match[1]?.trim();
    if (!tag || STOPWORDS.has(tag) || /^\d+$/.test(tag) || seen.has(tag)) continue;
    seen.add(tag);
    tokens.push(tag);
    if (tokens.length >= 4) break;
  }

  for (const match of combined.matchAll(/[\p{Script=Han}]{2,6}|[\p{L}\p{N}]{3,24}/gu)) {
    const tok = match[0].trim();
    if (!tok || STOPWORDS.has(tok) || /^\d+$/.test(tok) || seen.has(tok)) continue;
    seen.add(tok);
    tokens.push(tok);
    if (tokens.length >= 8) break;
  }

  return tokens;
}

export function extractVideoFeatures(entry: IndexedVideo): VideoFeatureItem[] {
  const v = entry.video;
  const items: VideoFeatureItem[] = [];

  const creatorSlug = (v.accountHandle || v.creator || "unknown")
    .trim()
    .replace(/^@+/, "")
    .toLowerCase();
  if (creatorSlug) {
    items.push({ axis: "creator", value: `${v.platform}:${creatorSlug}` });
  }
  if (v.primaryTopic) {
    items.push({ axis: "primary_topic", value: v.primaryTopic });
  }
  if (v.bigTopic) {
    items.push({ axis: "big_topic", value: v.bigTopic });
  }
  for (const label of v.labels.slice(0, 4)) {
    if (label && label !== v.primaryTopic) {
      items.push({ axis: "label", value: label });
    }
  }
  for (const kw of extractKeywords(v.title, v.summaryVi)) {
    items.push({ axis: "keyword", value: kw });
  }
  if (v.videoLanguage) {
    items.push({ axis: "language", value: v.videoLanguage.toLowerCase() });
  }
  if (entry.audioType && entry.audioType !== "unknown") {
    items.push({ axis: "audio_type", value: entry.audioType.toLowerCase() });
  }
  const bucket = resolveDurationBucket(v.durationSec);
  if (bucket) {
    items.push({ axis: "duration_bucket", value: bucket });
  }
  items.push({ axis: "platform", value: v.platform });

  return items;
}

export type WatchSignalKind =
  | "overshoot"
  | "instant_skip"
  | "early_skip"
  | "mid_drop"
  | "clean_complete"
  | "active_rewatch"
  | "passive_loop";

export interface WatchRewardVideoContext {
  primaryTopic?: string | null;
  bigTopic?: string | null;
  audioType?: string | null;
  archetype?: Exclude<VideoArchetype, "micro_exercise"> | null;
  hasTranscript?: boolean;
}

/**
 * Compute bounded behavioral reward R in [-1.0, +2.0] from a watch session.
 * Incorporates TikTok/Douyin-style implicit micro-signals:
 * - Clean 1x completion to final seconds (strongest clean content quality signal)
 * - Context-aware replay: distinguishes active study rewatch from passive 2x-3x music/dance looping
 * - Two-speed quick-skip attenuation (`isQuickSkip` + `longTermScale`) so timing/mood mismatch
 *   pivots the session immediately without destroying established long-term taste.
 */
export function computeWatchReward(params: {
  watchSec: number;
  durationSec: number | null;
  maxProgress?: number;
  coveredSec?: number;
  replays?: number;
  liked?: boolean;
  saved?: boolean;
  detailsOpened?: boolean;
  signals?: WatchMicroSignals;
  videoContext?: WatchRewardVideoContext;
}): {
  watchRatio: number;
  attentionScore: number;
  learningIntent: boolean;
  reward: number;
  signalKind: WatchSignalKind;
  isQuickSkip: boolean;
  longTermScale: number;
  axisMultipliers?: Partial<Record<FeatureAxis, number>>;
} {
  const signals = params.signals;
  const knownDuration = typeof params.durationSec === "number" &&
    Number.isFinite(params.durationSec) && params.durationSec > 0 ? params.durationSec : null;
  const effDur = knownDuration ?? 15;
  const rawRatio = Math.max(params.watchSec, 0) / effDur;
  const pauseCount = Math.max(0, Math.floor(signals?.pauseCount ?? 0));
  const pauseSec = Math.max(0, signals?.pauseSec ?? 0);
  const seekBackCount = Math.max(0, Math.floor(signals?.seekBackCount ?? 0));
  const seekForwardCount = Math.max(0, Math.floor(signals?.seekForwardCount ?? 0));
  const unmuteCount = Math.max(0, Math.floor(signals?.unmuteCount ?? 0));
  const muteCount = Math.max(0, Math.floor(signals?.muteCount ?? 0));
  const volumeUpCount = Math.max(0, Math.floor(signals?.volumeUpCount ?? 0));
  const volumeDownCount = Math.max(0, Math.floor(signals?.volumeDownCount ?? 0));
  const volumeDelta = clamp(signals?.volumeDelta ?? 0, -1, 1);
  const returnedFromNext = Boolean(signals?.returnedFromNext);
  const exitDirection = signals?.exitDirection;
  const fullscreenEntered = Boolean(signals?.fullscreenEntered);
  const slowdownUsed = Boolean(signals?.slowdownUsed);
  const subtitleInteractions = Math.max(0, Math.floor(signals?.subtitleInteractions ?? 0));
  const creatorOpened = Boolean(signals?.creatorOpened);
  const carouselSwipes = Math.max(0, Math.floor(signals?.carouselSwipes ?? 0));
  const livePhotoHolds = Math.max(0, Math.floor(signals?.livePhotoHolds ?? 0));

  // Media time and furthest position each bound coverage. Neither a seek to the
  // end nor repeated playback of one section constitutes a complete viewing.
  const progress = typeof params.maxProgress === "number" && Number.isFinite(params.maxProgress)
    ? clamp(params.maxProgress, 0, 1) : 1;
  const coverage = params.coveredSec === undefined ? rawRatio : Math.max(0, params.coveredSec) / effDur;
  const completionRatio = knownDuration ? Math.min(rawRatio, coverage, progress) : 0;
  const pauseAttention = pauseCount > 0 && pauseSec >= 1
    ? Math.min(pauseSec, 20) * 0.45 / Math.max(5, effDur) : 0;
  const sustainedAttention = effDur > 30 && params.watchSec >= 12 ? params.watchSec / 45 : 0;
  const attentionScore = clamp(Math.max(rawRatio + pauseAttention, sustainedAttention), 0, 1);
  // Bound partial credit below the completion branch, even after a long pause.
  const engagement = Math.max(completionRatio, Math.min(0.849, attentionScore));
  const learningIntent = seekBackCount > 0 || subtitleInteractions > 0 || slowdownUsed;
  const replays = Math.max(0, Math.floor(params.replays ?? 0));
  const dwellSec =
    typeof signals?.dwellSec === "number" && Number.isFinite(signals.dwellSec)
      ? Math.max(0, signals.dwellSec)
      : Math.max(0, params.watchSec);

  const hasIntentionalPause = pauseCount > 0 && pauseSec >= 1.2;
  const hasAudioInterest = unmuteCount > 0 || volumeUpCount > 0 || volumeDelta >= 0.08;
  const hasPositiveAction = Boolean(
    params.liked ||
      params.saved ||
      params.detailsOpened ||
      returnedFromNext ||
      fullscreenEntered ||
      slowdownUsed ||
      creatorOpened ||
      hasIntentionalPause ||
      hasAudioInterest ||
      seekBackCount > 0 ||
      subtitleInteractions > 0 ||
      carouselSwipes >= 2 ||
      livePhotoHolds > 0,
  );

  // Scrolling immediately UP back to the previous video is an accidental overshoot, not hate for this clip
  const isAccidentalOvershoot =
    exitDirection === "prev" && dwellSec < 2.2 && !hasPositiveAction && engagement < 0.2;

  // Duration maturity multiplier for full completion: finishing a 45s+ video signals stronger intent than passively finishing a 6s clip
  const completionDurScale =
    effDur < 10 ? 0.88 : effDur < 20 ? 0.96 : effDur >= 45 ? 1.09 : 1.0;

  let reward = 0;
  let signalKind: WatchSignalKind = "mid_drop";
  let isQuickSkip = false;
  let longTermScale = 1.0;

  if (isAccidentalOvershoot) {
    reward = -0.04;
    signalKind = "overshoot";
    longTermScale = 0.05;
  } else if (dwellSec < 2.0 && params.watchSec < 2.0 && engagement < 0.15 && !hasPositiveAction) {
    reward = dwellSec < 1.0 ? -0.72 : -0.58;
    signalKind = "instant_skip";
    isQuickSkip = true;
    longTermScale = 0.28;
  } else if (engagement < 0.45) {
    const t = clamp((engagement - 0.15) / 0.3, 0, 1);
    reward = -0.14 + t * 0.26;
    if (exitDirection === "next" && dwellSec < 3.5 && engagement < 0.22 && !hasPositiveAction) {
      reward = Math.min(reward, -0.32);
      signalKind = "early_skip";
      isQuickSkip = true;
      longTermScale = 0.28;
    } else if (engagement >= 0.25 && !hasPositiveAction) {
      // Calm mid-drop: hook caught attention, just did not hold to the end — avoid punishing long-term taste
      reward = Math.max(0.02, reward);
      signalKind = "mid_drop";
      longTermScale = 0.45;
    } else {
      signalKind = reward < 0 ? "early_skip" : "mid_drop";
      isQuickSkip = reward <= -0.25;
      longTermScale = reward < 0 ? 0.32 : 0.6;
    }
  } else if (completionRatio < 0.92) {
    const t = clamp((engagement - 0.45) / 0.4, 0, 1);
    reward = 0.22 + t * 0.36;
    signalKind = "mid_drop";
    longTermScale = 0.85;
  } else {
    // Clean 1x completion: watching all the way to the final seconds and swiping on is our cleanest quality signal
    reward = 0.84 * completionDurScale;
    signalKind = "clean_complete";
    longTermScale = 1.0;
  }

  // 1. Context-aware rewatch / loop replay signal
  // Watching 1x to the end -> strong quality signal; watching 2x-3x on music/dance/relief may simply be
  // enjoying the background beat or practicing choreography, so cap passive loop inflation cleanly!
  const effectiveReplays = Math.max(replays, knownDuration && rawRatio > 1.15 ? rawRatio - 1.0 : 0);
  const vcPrimary = (params.videoContext?.primaryTopic ?? "").toLowerCase();
  const vcAudio = (params.videoContext?.audioType ?? "").toLowerCase();
  const vcArch = params.videoContext?.archetype ?? null;
  const isMusicOrDanceContext =
    vcAudio === "music_only" ||
    vcAudio === "music" ||
    vcAudio === "ambient" ||
    vcAudio === "ambient_only" ||
    vcPrimary === "entertainment-dance" ||
    vcPrimary === "entertainment-music" ||
    vcPrimary === "entertainment-music-performance" ||
    vcArch === "pure_relief";
  const hasActiveRewatchIntent = Boolean(
    seekBackCount > 0 ||
      subtitleInteractions > 0 ||
      slowdownUsed ||
      hasIntentionalPause ||
      params.liked ||
      params.saved ||
      params.detailsOpened ||
      returnedFromNext,
  );
  let passiveMultiLoop = false;
  if (effectiveReplays > 0) {
    if (isMusicOrDanceContext && !hasActiveRewatchIntent) {
      // Passive music/dance/relief loop: cap strictly so 2x-3x background loops don't overpower 1x completions
      reward += Math.min(0.08 * Math.log1p(effectiveReplays), 0.12);
      signalKind = "passive_loop";
      if (effectiveReplays >= 1.5) {
        passiveMultiLoop = true;
        longTermScale = Math.min(longTermScale, 0.78);
      }
    } else if (hasActiveRewatchIntent) {
      // Active study rewatch (rewind, subtitle lookup, pause, slowdown, like/save)
      reward += Math.min(0.32 * Math.log1p(effectiveReplays * 1.4), 0.52);
      signalKind = "active_rewatch";
    } else {
      // Unengaged generic/spoken replay: diminishing returns beyond 1st replay
      reward += Math.min(0.18 * Math.log1p(effectiveReplays), 0.24);
      signalKind = effectiveReplays >= 2 ? "passive_loop" : "active_rewatch";
      if (effectiveReplays >= 2) {
        longTermScale = Math.min(longTermScale, 0.85);
      }
    }
  }

  // 2. Scrolled back UP to revisit this previous video and actually engaged
  if (returnedFromNext && (dwellSec >= 1.0 || engagement >= 0.15 || hasPositiveAction)) {
    reward += 0.42;
  }

  // 3. Rewinding to re-watch / re-listen to a segment
  if (seekBackCount > 0) {
    reward += Math.min(seekBackCount * 0.14, 0.32);
  }

  // 4. Intentional pause (reading captions/slides, studying frames)
  if (pauseCount > 0 && pauseSec >= 0.8) {
    reward += Math.min(
      0.1 + Math.min(pauseSec, 15) * 0.009 + Math.max(0, pauseCount - 1) * 0.045,
      0.24,
    );
  }

  // 5. Volume up / unmute = strong audio engagement signal
  let audioBoost = 0;
  if (unmuteCount > 0) audioBoost += 0.18;
  if (volumeUpCount > 0 || volumeDelta >= 0.08) {
    audioBoost += Math.min(0.12 + Math.max(0, volumeDelta) * 0.2, 0.22);
  }
  if (audioBoost > 0) {
    reward += Math.min(audioBoost, 0.3);
  }

  // 6. Volume down / mute = mild discomfort ONLY when viewer also leaves early without engaging
  const reducedAudio = muteCount > 0 || volumeDownCount > 0 || volumeDelta <= -0.12;
  if (
    reducedAudio &&
    !hasAudioInterest &&
    engagement < 0.55 &&
    !params.liked &&
    !params.saved &&
    replays === 0
  ) {
    const audioPenalty =
      muteCount > 0 ? 0.16 : Math.min(0.1 + Math.abs(Math.min(0, volumeDelta)) * 0.14, 0.18);
    reward -= audioPenalty;
  }

  // 7. Repeated forward skipping without finishing suggests impatience
  if (seekForwardCount >= 2 && engagement < 0.5 && !hasPositiveAction) {
    reward -= 0.12;
  }

  // 8. Immersion & study micro-signals
  if (fullscreenEntered) reward += 0.2;
  if (slowdownUsed) reward += 0.16;
  if (subtitleInteractions > 0) {
    reward += Math.min(subtitleInteractions * 0.09, 0.28);
  }
  if (carouselSwipes > 0 || livePhotoHolds > 0) {
    reward += Math.min(carouselSwipes * 0.06 + livePhotoHolds * 0.09, 0.25);
  }

  const axisMultipliers: Partial<Record<FeatureAxis, number>> = {};
  if (hasAudioInterest) {
    axisMultipliers.audio_type = 1.65;
  }
  if (passiveMultiLoop) {
    axisMultipliers.audio_type = Math.max(axisMultipliers.audio_type ?? 1, 1.25);
    axisMultipliers.creator = 0.72;
    axisMultipliers.primary_topic = 0.75;
  }
  if (returnedFromNext) {
    axisMultipliers.creator = 1.4;
    axisMultipliers.primary_topic = 1.35;
  }

  return {
    watchRatio: Math.floor(completionRatio * 10000) / 10000,
    attentionScore: Number(attentionScore.toFixed(4)),
    learningIntent,
    reward: Number(clamp(reward, -1.0, 2.0).toFixed(4)),
    signalKind,
    isQuickSkip,
    longTermScale: Number(clamp(longTermScale, 0, 1.2).toFixed(3)),
    axisMultipliers: Object.keys(axisMultipliers).length > 0 ? axisMultipliers : undefined,
  };
}

function rawEngagementSignal(video: WarehouseVideo): number | null {
  const hasAny =
    video.likes !== null ||
    video.saves !== null ||
    video.comments !== null ||
    video.views !== null;
  if (!hasAny) return null;
  return (
    Math.log1p(video.likes ?? 0) +
    1.35 * Math.log1p(video.saves ?? 0) +
    0.75 * Math.log1p(video.comments ?? 0) +
    0.35 * Math.log1p(video.views ?? 0)
  );
}

interface PlatformStats {
  median: number;
  scale: number;
}

function computePlatformStats(catalog: readonly IndexedVideo[]): Map<Platform, PlatformStats> {
  const valuesByPlatform = new Map<Platform, number[]>();
  for (const item of catalog) {
    const raw = rawEngagementSignal(item.video);
    if (raw === null) continue;
    const list = valuesByPlatform.get(item.video.platform);
    if (list) list.push(raw);
    else valuesByPlatform.set(item.video.platform, [raw]);
  }

  const stats = new Map<Platform, PlatformStats>();
  for (const [platform, values] of valuesByPlatform.entries()) {
    values.sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    const median =
      values.length % 2 === 1 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
    const q1 = values[Math.floor(values.length * 0.25)] ?? median;
    const q3 = values[Math.floor(values.length * 0.75)] ?? median;
    const iqr = Math.max(q3 - q1, 1.5);
    stats.set(platform, { median, scale: iqr });
  }
  return stats;
}

function computePriorQuality(
  video: WarehouseVideo,
  platformStats: Map<Platform, PlatformStats>,
): number {
  const rawEng = rawEngagementSignal(video);
  let engNorm = 0.5;
  if (rawEng !== null) {
    const st = platformStats.get(video.platform);
    const z = st ? (rawEng - st.median) / st.scale : 0;
    engNorm = 1 / (1 + Math.exp(-1.1 * z));
  }

  const aiScore = video.selectionScore ?? video.qualityScore;
  if (aiScore !== null && Number.isFinite(aiScore)) {
    const normalizedAi = clamp(aiScore / 100, 0, 1);
    return 0.78 * normalizedAi + 0.22 * engNorm;
  }

  return 0.65 * engNorm + 0.35 * 0.5;
}

function computeFreshness(ts: number, nowMs: number): number {
  if (!Number.isFinite(ts)) return 0.35;
  const ageDays = Math.max(0, (nowMs - ts) / 86_400_000);
  return Math.pow(0.5, ageDays / 10);
}

function computeSeenPenalty(
  interaction: StoredInteraction | undefined,
  nowMs: number,
): number {
  if (!interaction || interaction.watchCount <= 0 || !interaction.lastWatchedAt) {
    return 0;
  }
  const watchedMs = Date.parse(interaction.lastWatchedAt);
  const daysSince = Number.isFinite(watchedMs)
    ? Math.max(0, (nowMs - watchedMs) / 86_400_000)
    : 0;

  if (interaction.lastReward <= -0.25) {
    return 1.35 * Math.pow(0.5, daysSince / 14);
  }
  if (interaction.saved || interaction.maxWatchRatio >= 0.85) {
    return 0.95 * Math.pow(0.5, daysSince / 7);
  }
  return 1.1 * Math.pow(0.5, daysSince / 10);
}

const FEATURE_AXIS_INDEX: Record<FeatureAxis, number> = {
  creator: 0,
  primary_topic: 1,
  big_topic: 2,
  label: 3,
  keyword: 4,
  language: 5,
  audio_type: 6,
  duration_bucket: 7,
  platform: 8,
};
const ALL_FEATURE_AXES_ORDERED: readonly FeatureAxis[] = [
  "creator",
  "primary_topic",
  "big_topic",
  "label",
  "keyword",
  "language",
  "audio_type",
  "duration_bucket",
  "platform",
];
const CONTENT_AXIS_WEIGHTS_BY_IDX = new Float64Array(
  ALL_FEATURE_AXES_ORDERED.map((axis) => CONTENT_AXIS_WEIGHTS[axis] ?? 0),
);
const CONTEXT_AXIS_WEIGHTS_BY_IDX = new Float64Array(
  ALL_FEATURE_AXES_ORDERED.map((axis) => CONTEXT_AXIS_WEIGHTS[axis] ?? 0),
);
const SCORE_SCRATCH_SUMS = new Float64Array(9);
const SCORE_SCRATCH_COUNTS = new Int32Array(9);

interface CompiledFeatureItem {
  axisIdx: number;
  key: string;
}

interface CompiledVideoReco {
  referenceMs: number;
  defaultArchetype: Exclude<VideoArchetype, "micro_exercise">;
  features: readonly VideoFeatureItem[];
  compiledFeatures: readonly CompiledFeatureItem[];
  psych: VideoPsychologyProfile;
  creatorKey: string;
  creatorAffinityKey: string;
  topicAffinityKey: string | null;
  durationBucket: string | null;
  priorQuality: number;
}

interface CatalogRecoIndex {
  featuresByKey: Map<string, VideoFeatureItem[]>;
  psychByKey: Map<string, VideoPsychologyProfile>;
  catalogByKey: Map<string, IndexedVideo>;
  compiledByKey: Map<string, CompiledVideoReco>;
  platformStats: Map<Platform, PlatformStats>;
}

function scoreFeatureVector(
  features: readonly VideoFeatureItem[],
  lookupScore: (axis: FeatureAxis, value: string) => number | null,
  shrinkage = 0.18,
): number {
  SCORE_SCRATCH_SUMS.fill(0);
  SCORE_SCRATCH_COUNTS.fill(0);
  for (let i = 0; i < features.length; i += 1) {
    const feat = features[i]!;
    const s = lookupScore(feat.axis, feat.value);
    if (s === null) continue;
    const idx = FEATURE_AXIS_INDEX[feat.axis];
    SCORE_SCRATCH_SUMS[idx]! += s;
    SCORE_SCRATCH_COUNTS[idx]! += 1;
  }

  let contentWeightedSum = 0;
  let contentPresentWeight = 0;
  let contextWeightedSum = 0;

  for (let idx = 0; idx < 9; idx += 1) {
    const count = SCORE_SCRATCH_COUNTS[idx]!;
    if (count === 0) continue;
    const squashed = Math.tanh(SCORE_SCRATCH_SUMS[idx]! / count);
    const contentW = CONTENT_AXIS_WEIGHTS_BY_IDX[idx]!;
    if (contentW > 0) {
      contentWeightedSum += contentW * squashed;
      contentPresentWeight += contentW;
      continue;
    }
    const contextW = CONTEXT_AXIS_WEIGHTS_BY_IDX[idx]!;
    if (contextW > 0) {
      contextWeightedSum += contextW * squashed;
    }
  }

  const contentScore =
    contentPresentWeight > 0 ? contentWeightedSum / (contentPresentWeight + shrinkage) : 0;
  // Context axes (platform/language/audio/duration) act as subtle refinement (<= ±0.15) and never overpower content match
  return clamp(contentScore * 0.9 + contextWeightedSum, -1, 1);
}

function scoreCompiledFeatureMap(
  compiledFeatures: readonly CompiledFeatureItem[],
  weightMap: ReadonlyMap<string, number>,
  shrinkage = 0.18,
): number {
  SCORE_SCRATCH_SUMS.fill(0);
  SCORE_SCRATCH_COUNTS.fill(0);
  for (let i = 0; i < compiledFeatures.length; i += 1) {
    const feat = compiledFeatures[i]!;
    const s = weightMap.get(feat.key);
    if (s === undefined) continue;
    SCORE_SCRATCH_SUMS[feat.axisIdx]! += s;
    SCORE_SCRATCH_COUNTS[feat.axisIdx]! += 1;
  }

  let contentWeightedSum = 0;
  let contentPresentWeight = 0;
  let contextWeightedSum = 0;

  for (let idx = 0; idx < 9; idx += 1) {
    const count = SCORE_SCRATCH_COUNTS[idx]!;
    if (count === 0) continue;
    const squashed = Math.tanh(SCORE_SCRATCH_SUMS[idx]! / count);
    const contentW = CONTENT_AXIS_WEIGHTS_BY_IDX[idx]!;
    if (contentW > 0) {
      contentWeightedSum += contentW * squashed;
      contentPresentWeight += contentW;
      continue;
    }
    const contextW = CONTEXT_AXIS_WEIGHTS_BY_IDX[idx]!;
    if (contextW > 0) {
      contextWeightedSum += contextW * squashed;
    }
  }

  const contentScore =
    contentPresentWeight > 0 ? contentWeightedSum / (contentPresentWeight + shrinkage) : 0;
  return clamp(contentScore * 0.9 + contextWeightedSum, -1, 1);
}

interface SessionState {
  weights: Map<string, number>;
  cooledCreators: Set<string>;
  cooledTopics: Set<string>;
  topicSkipCounts: Map<string, number>;
  cooledBigTopics: Set<string>;
  cooledCognitiveTiers: Set<CognitiveTier>;
  satiatedPrimaryCounts: Map<string, number>;
  satiatedBigCounts: Map<string, number>;
  satiatedTopics: string[];
  recentEventCount: number;
  cognitiveFatigue: number;
  targetCognitiveLoad: number;
  inTasteSkipCount: number;
  recentSkipCount: number;
  flowLock: boolean;
  pivotTargetTier: CognitiveTier | null;
  phase: RecoPhase;
  phaseReasonVi: string;
  scienceNoteVi: string;
  learningMode: LearningMode;
  learningModeSource: LearningModeSource;
  focusMomentum: number;
  focusScore: number;
  focusZone: LearningMode;
  focusLanguage: FocusLanguage | null;
  exerciseIntensity: number;
  softAnchorScore: number | null;
  softAnchorWeight: number;
  midVideoMuted: boolean;
  modeReasonVi: string;
  hedonicStreak: number;
  studyAversionSkips: number;
  deepLearningStreak: number;
  motivationBridgeCooldown: number;
  confidenceBoostRemaining: number;
  effectiveBandShift: number;
}

// Older rows only have reward, dwell and ratio. New rows carry the exact
// classification from computeWatchReward, including intentional interactions.
function skippedInSession(ev: StoredEvent, maxDwell = 6, ratio = 0.25): boolean {
  if (ev.outcome) return ev.outcome.isQuickSkip;
  const dwell = ev.signals?.dwellSec ?? ev.watchSec;
  return ev.reward <= -0.35 || (ev.watchRatio < ratio && dwell < maxDwell && ev.reward < 0);
}

function buildSessionState(params: {
  recentEvents: readonly StoredEvent[];
  recentShownEntries?: readonly IndexedVideo[];
  recentExerciseSubmissions?: readonly StoredExerciseSubmissionSummary[];
  featuresByKey: Map<string, VideoFeatureItem[]>;
  psychByKey: Map<string, VideoPsychologyProfile>;
  catalogByKey: Map<string, IndexedVideo>;
  affinities: Map<string, StoredAffinity>;
  currentTimeBucket: TimeBucket;
  circadianTargetLoad: number;
  learnVsFunSlider: number;
  nudgedMode: LearningMode | null;
  nudgedAtIso: string | null;
  explicitModeOverride?: LearningMode;
  liveLearningCtx: LiveLearningContext | null;
  easyCandidateCount: number;
  isColdStart: boolean;
  nowMs: number;
  focusV4Enabled?: boolean;
  evaluatedFocus?: EvaluatedFocusState | null;
}): SessionState {
  const weights = new Map<string, number>();
  const cooledCreators = new Set<string>();
  const cooledTopics = new Set<string>();
  const topicSkipCounts = new Map<string, number>();
  const cooledBigTopics = new Set<string>();
  const cooledCognitiveTiers = new Set<CognitiveTier>();

  const sessionEvents = params.recentEvents
    .filter((ev) => {
      const ts = Date.parse(ev.createdAt);
      if (!Number.isFinite(ts)) return false;
      return params.nowMs - ts <= 2 * 60 * 60 * 1000;
    })
    .slice(0, 45);

  // 1. Group session events by distinct videoKey (last 14 videos) so multi-action engagement
  //    (watch + like + save + details) on 1 video never crowds out or decays earlier videos!
  interface SessionVideoTurn {
    videoKey: string;
    latestTs: number;
    netReward: number;
    hasQuickSkip: boolean;
  }
  const turnsByKey = new Map<string, SessionVideoTurn>();
  const orderedTurns: SessionVideoTurn[] = [];

  for (const ev of sessionEvents) {
    const ts = Date.parse(ev.createdAt);
    const safeTs = Number.isFinite(ts) ? ts : params.nowMs;
    const isGenuineQuickSkip =
      ev.eventType === "watch" &&
      (ev.outcome?.isQuickSkip ?? ev.reward <= -0.45) &&
      ev.signals?.exitDirection !== "prev";
    const existing = turnsByKey.get(ev.videoKey);
    if (existing) {
      existing.netReward = clamp(existing.netReward + ev.reward, -1.25, 2.2);
      if (isGenuineQuickSkip) existing.hasQuickSkip = true;
      continue;
    }
    if (orderedTurns.length >= 14) continue;
    const turn: SessionVideoTurn = {
      videoKey: ev.videoKey,
      latestTs: safeTs,
      netReward: clamp(ev.reward, -1.25, 2.2),
      hasQuickSkip: isGenuineQuickSkip,
    };
    turnsByKey.set(ev.videoKey, turn);
    orderedTurns.push(turn);
  }

  // Short-term feature weights (12-min half-life, 0.82^videoRank) + immediate quick-skip cooling
  for (let i = 0; i < orderedTurns.length; i += 1) {
    const turn = orderedTurns[i]!;
    const feats = params.featuresByKey.get(turn.videoKey);
    if (!feats) continue;

    const ageMin = Math.max(0, (params.nowMs - turn.latestTs) / 60_000);
    const recencyWeight = Math.pow(0.82, i) * Math.pow(0.5, ageMin / 12);

    for (const feat of feats) {
      const k = affinityKey(feat.axis, feat.value);
      weights.set(k, (weights.get(k) ?? 0) + turn.netReward * recencyWeight);

      // Cool creator & primary topic only when the net turn on that video stayed negative
      if (i < 6 && turn.hasQuickSkip && turn.netReward < -0.1) {
        if (feat.axis === "creator") cooledCreators.add(feat.value);
        if (feat.axis === "primary_topic") {
          cooledTopics.add(feat.value);
          topicSkipCounts.set(feat.value, (topicSkipCounts.get(feat.value) ?? 0) + 1);
        }
      }
    }
  }

  // 2. Chronological cognitive fatigue accumulation & natural break recovery
  const watchEventsDesc = sessionEvents.filter((ev) => ev.eventType === "watch");
  const watchEventsAsc = [...watchEventsDesc].reverse();

  let cognitiveFatigue = 0;
  let prevTs: number | null = null;
  for (const ev of watchEventsAsc) {
    const ts = Date.parse(ev.createdAt);
    if (prevTs !== null && Number.isFinite(ts) && ts > prevTs) {
      const gapMin = (ts - prevTs) / 60_000;
      cognitiveFatigue *= Math.pow(0.5, gapMin / 12);
    }
    if (Number.isFinite(ts)) prevTs = ts;

    const psych = params.psychByKey.get(ev.videoKey);
    if (!psych) continue;

    if (psych.cognitiveLoad >= 0.62 && (ev.watchSec >= 10 || ev.watchRatio >= 0.35)) {
      const dose = clamp((Math.max(ev.watchSec, 15) / 45) * psych.cognitiveLoad, 0.16, 0.42);
      cognitiveFatigue = clamp(cognitiveFatigue + dose, 0, 1);
    } else if (psych.cognitiveLoad <= 0.35 && (ev.reward >= 0.15 || ev.watchRatio >= 0.45)) {
      const recovery = 0.3 + 0.15 * (1 - psych.cognitiveLoad);
      cognitiveFatigue = clamp(cognitiveFatigue - recovery, 0, 1);
    } else if (ev.reward >= 0.15) {
      cognitiveFatigue *= 0.9;
    }
  }
  if (prevTs !== null && params.nowMs > prevTs) {
    const tailGapMin = (params.nowMs - prevTs) / 60_000;
    cognitiveFatigue *= Math.pow(0.5, tailGapMin / 12);
  }
  cognitiveFatigue = Number(clamp(cognitiveFatigue, 0, 1).toFixed(3));

  // 3. Implicit Mood Shift, Study Aversion, Hedonic Drift, Deep Learning & Confidence Boost Signals
  const learningActive = params.liveLearningCtx !== null;
  const resolveEventArchetype = (
    videoKey: string,
  ): Exclude<VideoArchetype, "micro_exercise"> | null => {
    const entry = params.catalogByKey.get(videoKey);
    if (!entry) return null;
    const psych = params.psychByKey.get(videoKey);
    const lingLang = params.liveLearningCtx?.getVideoBandIndex(videoKey)?.language ?? null;
    return classifyVideoArchetype(entry, psych, lingLang);
  };

  let recentSkipCount = 0;
  let inTasteSkipCount = 0;
  let studyAversionSkips = 0;
  let hardStudySkips = 0;
  let latestHardSkipTs = 0;
  const skippedTierCounts: Record<CognitiveTier, number> = { high: 0, medium: 0, low: 0 };
  const moodPivotBigTopics = new Set<string>();

  for (const ev of watchEventsDesc.slice(0, 8)) {
    const ts = Date.parse(ev.createdAt);
    if (Number.isFinite(ts) && params.nowMs - ts > 30 * 60_000) break;

    // A strong positive watch (or returning back to a previous video) latches mood and resets skip streak
    if (ev.reward >= 0.45 || ev.watchRatio >= 0.65 || ev.signals?.returnedFromNext) {
      break;
    }

    // Ignore brief accidental overshoot when user immediately scrolled UP back to previous video
    const evDwell = ev.signals?.dwellSec ?? ev.watchSec;
    if (ev.signals?.exitDirection === "prev" && evDwell < 2.2) {
      continue;
    }

    if (!skippedInSession(ev, 8, 0.28)) continue;

    recentSkipCount += 1;
    const feats = params.featuresByKey.get(ev.videoKey) ?? [];
    const psych = params.psychByKey.get(ev.videoKey);
    const entry = params.catalogByKey.get(ev.videoKey);
    const arch = resolveEventArchetype(ev.videoKey);

    if (arch === "pure_study") {
      studyAversionSkips += 1;
    }
    if (params.liveLearningCtx && (arch === "pure_study" || arch === "stealth_learning")) {
      const bandInfo = params.liveLearningCtx.getVideoBandIndex(ev.videoKey);
      if (bandInfo) {
        const target = params.liveLearningCtx.baseTargetBandByLang[bandInfo.language] ?? 3.0;
        if (bandInfo.bandIndex > target + 0.55) {
          hardStudySkips += 1;
          if (Number.isFinite(ts) && ts > latestHardSkipTs) latestHardSkipTs = ts;
        }
      }
    }

    const longTermMatch =
      params.affinities.size > 0
        ? scoreFeatureVector(feats, (axis, value) => {
            const aff = params.affinities.get(affinityKey(axis, value));
            if (!aff) return null;
            return decayScore(aff.score, aff.updatedAt, params.nowMs);
          })
        : 0;
    const hasHistoricalAffinity = (aff: StoredAffinity | undefined): boolean => {
      if (!aff) return false;
      const decayed = decayScore(aff.score, aff.updatedAt, params.nowMs);
      if (decayed >= 0.12) return true;
      // Account for the fact that the quick skips we are inspecting right now
      // already pulled the EMA score down slightly in viewer_feature_affinities.
      return aff.positiveCount >= 2 && aff.positiveCount >= aff.negativeCount && decayed > -0.15;
    };

    const primaryAff = entry?.video.primaryTopic
      ? params.affinities.get(affinityKey("primary_topic", entry.video.primaryTopic))
      : undefined;
    const bigAff = entry?.video.bigTopic
      ? params.affinities.get(affinityKey("big_topic", entry.video.bigTopic))
      : undefined;
    const creatorFeat = feats.find((f) => f.axis === "creator");
    const creatorAff = creatorFeat
      ? params.affinities.get(affinityKey("creator", creatorFeat.value))
      : undefined;

    const matchedEstablishedTaste =
      longTermMatch >= 0.1 ||
      hasHistoricalAffinity(primaryAff) ||
      hasHistoricalAffinity(bigAff) ||
      hasHistoricalAffinity(creatorAff);
    if (matchedEstablishedTaste) {
      inTasteSkipCount += 1;
    }
    if (psych) {
      skippedTierCounts[psych.cognitiveTier] += 1;
    }
    if (entry?.video.bigTopic) {
      moodPivotBigTopics.add(entry.video.bigTopic);
    }
  }

  // 4. FlowLock detection: engaged in >= 2 high-load videos recently, and fast-skipped a low-load relief clip
  let highLoadEngagedCount = 0;
  let skippedLowRecently = false;
  let likedLowAfterSkip = false;
  for (let i = 0; i < watchEventsDesc.length; i += 1) {
    const ev = watchEventsDesc[i]!;
    const ts = Date.parse(ev.createdAt);
    if (Number.isFinite(ts) && params.nowMs - ts > 45 * 60_000) break;
    const psych = params.psychByKey.get(ev.videoKey);
    if (!psych) continue;

    if (
      psych.cognitiveTier === "high" &&
      (ev.reward >= 0.35 ||
        (ev.signals?.subtitleInteractions ?? 0) > 0 ||
        ((ev.signals?.pauseCount ?? 0) >= 2 && ev.reward > 0))
    ) {
      highLoadEngagedCount += 1;
    }
    if (i < 4 && psych.cognitiveTier === "low") {
      if (!skippedLowRecently && ev.reward >= 0.25) {
        likedLowAfterSkip = true;
      } else if (!likedLowAfterSkip && skippedInSession(ev)) {
        skippedLowRecently = true;
      }
    }
  }
  const flowLock =
    highLoadEngagedCount >= 2 &&
    skippedLowRecently &&
    !likedLowAfterSkip &&
    skippedTierCounts.high === 0;

  // 4b. Two-Way S4 Psychology Trackers: Hedonic Drift, Motivation Cooldown, Deep Learning Flow, Confidence Boost
  let hedonicStreak = 0;
  let hedonicStreakOpen = true;
  let recentReliefIn5 = 0;
  let nonSkippedIn5 = 0;
  let deepLearningStreak = 0;
  let deepStreakOpen = true;
  let motivationBridgeCooldown = 0;

  // Motivation bridge 8-slide cooldown check when user quick-skipped a motivation clip (Contract 5.3 — SDT Autonomy)
  for (let i = 0; i < Math.min(watchEventsDesc.length, 15); i += 1) {
    const ev = watchEventsDesc[i]!;
    const ts = Date.parse(ev.createdAt);
    if (Number.isFinite(ts) && params.nowMs - ts > 60 * 60_000) break;
    const arch = resolveEventArchetype(ev.videoKey);
    const isSkip = ev.signals?.exitDirection !== "prev" && skippedInSession(ev);
    if (arch === "motivation_bridge" && isSkip) {
      const slidesAfterSkip = i;
      if (slidesAfterSkip < 8) {
        motivationBridgeCooldown = 8 - slidesAfterSkip;
      }
      break;
    }
  }

  for (let i = 0; i < Math.min(watchEventsDesc.length, 12); i += 1) {
    const ev = watchEventsDesc[i]!;
    const ts = Date.parse(ev.createdAt);
    if (Number.isFinite(ts) && params.nowMs - ts > 35 * 60_000) break;
    const arch = resolveEventArchetype(ev.videoKey);
    const isSkip = ev.signals?.exitDirection !== "prev" && skippedInSession(ev);

    // Hedonic streak: consecutive engaged pure_relief watches; cleared immediately if motivation_bridge just played
    if (hedonicStreakOpen) {
      if (arch === "pure_relief" && !isSkip && ev.reward > -0.25) {
        hedonicStreak += 1;
      } else {
        hedonicStreakOpen = false;
      }
    }
    if (!isSkip && nonSkippedIn5 < 5) {
      nonSkippedIn5 += 1;
      if (arch === "pure_relief") {
        recentReliefIn5 += 1;
      }
    }

    // Deep-learning flow streak: consecutive engaged study/stealth videos in target language
    if (deepStreakOpen && learningActive) {
      const inTargetLang = params.liveLearningCtx?.getVideoBandIndex(ev.videoKey) !== null;
      const engagedStudy =
        !isSkip &&
        (ev.reward >= 0.3 ||
          ev.watchSec >= 20 ||
          ev.watchRatio >= 0.55 ||
          (ev.signals?.subtitleInteractions ?? 0) > 0);
      if (inTargetLang && engagedStudy && (arch === "pure_study" || arch === "stealth_learning")) {
        deepLearningStreak += 1;
      } else {
        deepStreakOpen = false;
      }
    }
  }

  // If the very last watch was already a watched motivation_bridge, do NOT loop back into hedonic_drift
  const lastWatchArch = watchEventsDesc[0] ? resolveEventArchetype(watchEventsDesc[0].videoKey) : null;
  const justWatchedMotivation =
    lastWatchArch === "motivation_bridge" && (watchEventsDesc[0]?.reward ?? -1) > -0.25;
  if (justWatchedMotivation) {
    hedonicStreak = 0;
    recentReliefIn5 = 0;
  }

  // Confidence Boost trigger + ALL 3 Contract 5.3 Hard Exits:
  // (1) <= 5 slides since trigger, (2) immediate exit on skip after trigger, (3) >= 2 easy candidates
  let confidenceTriggerTs = 0;
  const recentAnsweredCloze = (params.recentExerciseSubmissions ?? [])
    .filter((sub) => {
      if (sub.skipped) return false;
      const ts = Date.parse(sub.createdAt);
      return Number.isFinite(ts) && params.nowMs - ts <= 45 * 60_000;
    })
    .slice(0, 3);
  const recentWrongCloze = recentAnsweredCloze.filter((sub) => !sub.correct);
  if (recentWrongCloze.length >= 2) {
    confidenceTriggerTs = Math.max(
      confidenceTriggerTs,
      Date.parse(recentWrongCloze[0]!.createdAt) || 0,
    );
  }
  if (hardStudySkips >= 2 && latestHardSkipTs > 0) {
    confidenceTriggerTs = Math.max(confidenceTriggerTs, latestHardSkipTs);
  }

  let confidenceBoostRemaining = 0;
  if (learningActive && confidenceTriggerTs > 0 && params.easyCandidateCount >= 2) {
    let watchedAfterTrigger = 0;
    let skippedAfterTrigger = false;
    for (const ev of watchEventsDesc) {
      const ts = Date.parse(ev.createdAt);
      if (!Number.isFinite(ts) || ts <= confidenceTriggerTs) break;
      watchedAfterTrigger += 1;
      const isSkip = ev.signals?.exitDirection !== "prev" && skippedInSession(ev);
      if (isSkip) {
        skippedAfterTrigger = true;
        break;
      }
    }
    if (!skippedAfterTrigger && watchedAfterTrigger < 5) {
      confidenceBoostRemaining = 5 - watchedAfterTrigger;
    }
  }

  // 5. Satiation window across recent watched/shown videos (even positive watches build satiation!)
  const satiatedPrimaryCounts = new Map<string, number>();
  const satiatedBigCounts = new Map<string, number>();
  const satiationKeys = new Set<string>();
  const satiationEntries: IndexedVideo[] = [];

  for (const prev of [...(params.recentShownEntries ?? [])].reverse()) {
    if (satiationEntries.length >= 8) break;
    if (satiationKeys.has(prev.video.key)) continue;
    satiationKeys.add(prev.video.key);
    satiationEntries.push(prev);
  }
  for (const ev of watchEventsDesc) {
    if (satiationEntries.length >= 8) break;
    const ts = Date.parse(ev.createdAt);
    if (Number.isFinite(ts) && params.nowMs - ts > 35 * 60_000) break;
    if (satiationKeys.has(ev.videoKey)) continue;
    const entry = params.catalogByKey.get(ev.videoKey);
    if (!entry) continue;
    satiationKeys.add(ev.videoKey);
    satiationEntries.push(entry);
  }

  for (const entry of satiationEntries.slice(0, 6)) {
    if (entry.video.primaryTopic) {
      satiatedPrimaryCounts.set(
        entry.video.primaryTopic,
        (satiatedPrimaryCounts.get(entry.video.primaryTopic) ?? 0) + 1,
      );
    }
    if (entry.video.bigTopic) {
      satiatedBigCounts.set(
        entry.video.bigTopic,
        (satiatedBigCounts.get(entry.video.bigTopic) ?? 0) + 1,
      );
    }
  }
  const satiatedTopics = [...satiatedPrimaryCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([topic]) => topic);

  // 6. Always-On Auto-Shift State Machine (rub-reco-v3.2):
  // Goal #1: Smoothly shift between chill <-> balanced <-> focus automatically without manual clicks.
  // Goal #2: Maximize sustainable Focus time via tactical micro-breaks & smooth bridges back up.
  const nudgeMs = params.nudgedAtIso ? Date.parse(params.nudgedAtIso) : NaN;
  const nudgeAgeMin = Number.isFinite(nudgeMs) ? (params.nowMs - nudgeMs) / 60_000 : Infinity;
  let watchesAfterNudge = 0;
  if (Number.isFinite(nudgeMs) && nudgeAgeMin >= -1 && nudgeAgeMin <= 15) {
    for (const ev of watchEventsDesc) {
      const ts = Date.parse(ev.createdAt);
      if (Number.isFinite(ts) && ts > nudgeMs) {
        watchesAfterNudge += 1;
      }
    }
  }
  const hasExplicitOverride = params.explicitModeOverride !== undefined;
  const softNudgeMode: LearningMode | null = hasExplicitOverride
    ? params.explicitModeOverride!
    : params.nudgedMode && nudgeAgeMin >= -1 && nudgeAgeMin <= 15 && watchesAfterNudge < 4
      ? params.nudgedMode
      : null;

  // Compute continuous Focus Momentum in [0.05, 0.98] from circadian base + recent session behavior
  const circadianBaseMomentum: Record<TimeBucket, number> = {
    morning: 0.56,
    afternoon: 0.5,
    evening: 0.44,
    late_night: 0.3,
  };
  let focusMomentum =
    circadianBaseMomentum[params.currentTimeBucket] +
    params.learnVsFunSlider * 0.14 +
    (learningActive ? 0.05 : 0);

  for (let i = 0; i < Math.min(watchEventsDesc.length, 10); i += 1) {
    const ev = watchEventsDesc[i]!;
    const ts = Date.parse(ev.createdAt);
    if (Number.isFinite(ts) && params.nowMs - ts > 35 * 60_000) break;
    const evDwell = ev.signals?.dwellSec ?? ev.watchSec;
    if (ev.signals?.exitDirection === "prev" && evDwell < 2.2) continue;

    const decay = Math.pow(0.8, i);
    const arch = resolveEventArchetype(ev.videoKey);
    const psych = params.psychByKey.get(ev.videoKey);
    const isSkip = skippedInSession(ev);
    const hasStudyMicro = ev.outcome?.learningIntent ?? (
      (ev.signals?.subtitleInteractions ?? 0) > 0 ||
      (ev.signals?.seekBackCount ?? 0) > 0 ||
      Boolean(ev.signals?.slowdownUsed)
    );
    const isCleanComplete = ev.outcome
      ? ev.outcome.signalKind === "clean_complete"
      : !isSkip && ev.watchRatio >= 0.92 && ev.replays === 0;
    const isEngaged = !isSkip &&
      (isCleanComplete || (ev.reward >= 0.45 && ev.watchRatio >= 0.45) || hasStudyMicro);
    const isPassiveReliefLoop =
      arch === "pure_relief" && ev.replays >= 2 && !hasStudyMicro;

    if (isSkip) {
      if (arch === "pure_study" || psych?.cognitiveTier === "high") {
        focusMomentum -= 0.24 * decay;
      } else if (arch === "pure_relief" || psych?.cognitiveTier === "low") {
        focusMomentum += 0.18 * decay;
      } else {
        focusMomentum -= 0.06 * decay;
      }
    } else if (isEngaged) {
      if (arch === "pure_study" || psych?.cognitiveTier === "high") {
        focusMomentum += (hasStudyMicro ? 0.24 : 0.2) * decay;
      } else if (arch === "stealth_learning") {
        focusMomentum += (hasStudyMicro ? 0.18 : 0.14) * decay;
      } else if (arch === "motivation_bridge") {
        focusMomentum += 0.12 * decay;
      } else if (arch === "pure_relief" || psych?.cognitiveTier === "low") {
        // Passive 2x-3x music/dance loop pulls down less strongly than deliberate chill binge
        focusMomentum -= (isPassiveReliefLoop ? 0.05 : 0.1) * decay;
      }
    }
  }

  if (cognitiveFatigue >= 0.55) {
    focusMomentum -= (cognitiveFatigue - 0.52) * 0.48;
  }

  const baseReliefThreshold = clamp(0.62 + params.learnVsFunSlider * 0.12, 0.48, 0.8);
  const preliminaryModeBias =
    softNudgeMode === "focus" ? 0.08 : softNudgeMode === "chill" ? -0.06 : 0;
  const reliefThreshold = clamp(baseReliefThreshold + preliminaryModeBias, 0.46, 0.84);

  const moodPivotTriggered = inTasteSkipCount >= 2 || recentSkipCount >= 3;
  const studyAversionTriggered = learningActive && studyAversionSkips >= 2;
  const isFreshChillNudge = softNudgeMode === "chill";
  const hedonicDriftTriggered =
    learningActive &&
    motivationBridgeCooldown === 0 &&
    (isFreshChillNudge
      ? hedonicStreak >= 4
      : hedonicStreak >= 3 || recentReliefIn5 >= 4);
  const confidenceBoostActive =
    learningActive && confidenceBoostRemaining > 0 && params.easyCandidateCount >= 2;
  const implicitDeepFlow =
    learningActive &&
    deepLearningStreak >= 2 &&
    skippedTierCounts.high === 0 &&
    cognitiveFatigue < reliefThreshold;

  const useV4 = Boolean(params.focusV4Enabled && params.evaluatedFocus);

  if (!useV4) {
    if (flowLock || implicitDeepFlow) {
      focusMomentum = Math.max(focusMomentum, 0.78);
    } else if (hedonicDriftTriggered) {
      focusMomentum = Math.max(focusMomentum, 0.46);
    }
  }
  focusMomentum = Number(clamp(focusMomentum, 0.05, 0.98).toFixed(3));

  let phase: RecoPhase = params.isColdStart ? "cold_start" : "balanced";
  let targetCognitiveLoad = params.circadianTargetLoad;
  let pivotTargetTier: CognitiveTier | null = null;
  let effectiveBandShift = 0;
  let phaseReasonVi = learningActive
    ? "Nhịp xem đang cân bằng — AI tự luân chuyển mượt giữa thư giãn, học lồng giải trí và tập trung để tối đa thời gian học sâu."
    : "Nhịp xem đang ổn định — giữ gu dài hạn và xoay vòng mượt các chủ đề bạn thích.";

  if (studyAversionTriggered) {
    phase = "study_aversion";
    cooledCognitiveTiers.add("high");
    targetCognitiveLoad = 0.22;
    pivotTargetTier = "low";
    phaseReasonVi = `Bạn vừa lướt nhanh qua ${studyAversionSkips} video học liên tiếp — AI hiểu lúc này chưa hợp tải nặng nên chuyển mượt sang 1–2 clip giải trí xả não ngắn (m_relief=0) rồi bắc cầu trở lại.`;
  } else if (moodPivotTriggered) {
    phase = "mood_pivot";
    for (const bt of moodPivotBigTopics) cooledBigTopics.add(bt);

    if (skippedTierCounts.high >= skippedTierCounts.low && skippedTierCounts.high > 0) {
      cooledCognitiveTiers.add("high");
      targetCognitiveLoad = 0.18;
      pivotTargetTier = "low";
      phaseReasonVi =
        inTasteSkipCount >= 2
          ? `Bạn vừa lướt nhanh qua ${inTasteSkipCount} video nặng não vốn đúng gu dài hạn — AI giữ nguyên gu dài hạn và tự chuyển mượt sang Thư giãn (nhảy, biến hình, giải trí nhẹ).`
          : `Bạn vừa lướt nhanh ${recentSkipCount} video liên tiếp — AI tạm hạ nhịp sang nội dung nhẹ đầu và mở rộng khám phá để bắt lại mạch.`;
    } else if (skippedTierCounts.low > skippedTierCounts.high && skippedTierCounts.low > 0) {
      cooledCognitiveTiers.add("low");
      targetCognitiveLoad = 0.68;
      pivotTargetTier = "high";
      phaseReasonVi =
        inTasteSkipCount >= 2
          ? `Bạn vừa lướt nhanh qua ${inTasteSkipCount} clip giải trí nhẹ — AI tự nâng mượt sang chế độ Tập trung với nội dung có chiều sâu hơn.`
          : `Bạn vừa lướt nhanh ${recentSkipCount} clip nhẹ liên tiếp — AI tự nâng nhịp sang nội dung chiều sâu và chủ đề mới.`;
    } else {
      cooledCognitiveTiers.add("medium");
      targetCognitiveLoad = cognitiveFatigue >= 0.45 ? 0.2 : 0.52;
      pivotTargetTier = cognitiveFatigue >= 0.45 ? "low" : null;
      phaseReasonVi = `AI phát hiện bạn đang lướt nhanh tìm cảm giác mới (${recentSkipCount} lượt) — tự động xoay tông nội dung mà không làm lệch gu dài hạn.`;
    }
  } else if (flowLock) {
    phase = "focus_flow";
    targetCognitiveLoad = 0.78;
    phaseReasonVi =
      "Bạn đang tập trung xem chuỗi nội dung chiều sâu và bỏ qua clip giải trí — AI bật FlowLock, giữ trọn mạch Tập trung không cắt quãng.";
  } else if (cognitiveFatigue >= reliefThreshold) {
    phase = "relief_needed";
    targetCognitiveLoad = 0.18;
    pivotTargetTier = "low";
    phaseReasonVi = `Tải nhận thức phiên đạt ${Math.round(cognitiveFatigue * 100)}% sau chuỗi video học sâu — AI chèn 1–2 clip vi-nghỉ xả não ngắn để hồi sức rồi kéo mượt quay lại Tập trung.`;
  } else if (hedonicDriftTriggered) {
    phase = "hedonic_drift";
    targetCognitiveLoad = 0.52;
    phaseReasonVi = `Bạn đã xem liền ${Math.max(hedonicStreak, recentReliefIn5)} clip xả não/giải trí — AI chuyển mượt qua cầu nối động lực & học lồng giải trí để đưa bạn về nhịp Cân bằng → Tập trung.`;
  } else if (confidenceBoostActive) {
    phase = "confidence_boost";
    effectiveBandShift = -0.8;
    targetCognitiveLoad = 0.56;
    phaseReasonVi = `Phát hiện độ khó gần đây hơi quá sức — AI tạm hạ bậc từ vựng mục tiêu xuống i-0.5..i trong tối đa ${confidenceBoostRemaining} video để lấy lại cảm giác làm chủ (tự thoát ngay nếu bạn lướt qua).`;
  } else if (implicitDeepFlow) {
    phase = "focus_flow";
    targetCognitiveLoad = 0.76;
    phaseReasonVi = `Bạn đã cuốn vào chuỗi ${deepLearningStreak} video ngoại ngữ liên tiếp — AI tự nâng lên Tập trung (Flow) và ưu tiên video dài luyện nghe đúng bậc i+1.`;
  } else if (params.isColdStart) {
    phase = "cold_start";
    phaseReasonVi = learningActive
      ? "Khởi động phiên mới — AI kết hợp trình độ ngoại ngữ, khung giờ và gu thư giãn nền để tự điều chỉnh nhịp mượt ngay từ vài cú lướt đầu."
      : "Khởi động phiên mới — AI kết hợp nhịp sinh học theo khung giờ và video chất lượng cao để bắt nhịp mượt cho bạn.";
  }

  // Resolve Always-On Auto mode (chill | balanced | focus)
  let autoMode: LearningMode = "balanced";
  if (
    phase === "study_aversion" ||
    (phase === "mood_pivot" && pivotTargetTier === "low") ||
    (phase === "relief_needed" && cognitiveFatigue >= reliefThreshold + 0.08)
  ) {
    autoMode = "chill";
  } else if (
    phase === "focus_flow" ||
    (phase === "mood_pivot" && pivotTargetTier === "high") ||
    focusMomentum >= 0.62
  ) {
    autoMode = "focus";
  } else if (phase === "hedonic_drift" || phase === "confidence_boost" || phase === "relief_needed") {
    autoMode = "balanced";
  } else if (focusMomentum <= 0.34) {
    autoMode = "chill";
  }

  // Check whether user's recent soft click-nudge should apply or yield smoothly to real-time behavior
  let effectiveLearningMode: LearningMode = autoMode;
  let learningModeSource: LearningModeSource = "auto";
  if (softNudgeMode) {
    const contradictedFocus =
      softNudgeMode === "focus" &&
      (studyAversionTriggered ||
        (moodPivotTriggered && pivotTargetTier === "low") ||
        (cognitiveFatigue >= reliefThreshold + 0.1 && !flowLock));
    const contradictedChill =
      softNudgeMode === "chill" &&
      (flowLock ||
        implicitDeepFlow ||
        hedonicDriftTriggered ||
        (moodPivotTriggered && pivotTargetTier === "high"));
    if (!contradictedFocus && !contradictedChill) {
      effectiveLearningMode = softNudgeMode;
      learningModeSource = "user_nudge";
    }
  }

  // ADR-0014 (rub-reco-v4.0): Single zone authority!
  // Only resolveFocusZone() determines focusZone/effectiveLearningMode; phases adjust content, difficulty, and micro-breaks.
  let focusScore = Number((focusMomentum * 100).toFixed(1));
  let focusLanguage: FocusLanguage | null = null;
  let exerciseIntensity = 0.65;
  let softAnchorScore: number | null = null;
  let softAnchorWeight = 0;
  let midVideoMuted = false;

  if (useV4 && params.evaluatedFocus) {
    const evFocus = params.evaluatedFocus;
    focusScore = evFocus.score;
    effectiveLearningMode = evFocus.zone;
    learningModeSource = evFocus.source;
    focusMomentum = Number(clamp(evFocus.score / 100, 0.01, 0.99).toFixed(3));
    focusLanguage = evFocus.focusLanguage;
    exerciseIntensity = evFocus.exerciseIntensity;
    softAnchorScore = evFocus.softAnchorScore;
    softAnchorWeight = evFocus.anchorWeight;
    midVideoMuted = evFocus.midVideoMuted;

    // Explicit request-level mode override (ephemeral, read-only)
    if (params.explicitModeOverride !== undefined) {
      focusScore = MODE_ANCHOR_SCORES[params.explicitModeOverride];
      effectiveLearningMode = params.explicitModeOverride;
      learningModeSource = "user_nudge";
      focusMomentum = Number(clamp(focusScore / 100, 0.01, 0.99).toFixed(3));
    }

    // Align targetCognitiveLoad smoothly along the 0-100 Focus Scale
    if (phase === "balanced" || phase === "cold_start" || phase === "focus_flow") {
      targetCognitiveLoad = clamp(0.18 + (focusScore / 100) * 0.68, 0.16, 0.88);
    }
  } else if (phase === "balanced" || phase === "cold_start") {
    if (effectiveLearningMode === "focus") {
      targetCognitiveLoad = clamp(Math.max(targetCognitiveLoad, 0.66), 0.34, 0.88);
    } else if (effectiveLearningMode === "balanced") {
      targetCognitiveLoad = clamp(targetCognitiveLoad + (learningActive ? 0.06 : 0), 0.24, 0.8);
    } else {
      targetCognitiveLoad = clamp(targetCognitiveLoad - 0.14, 0.16, 0.56);
    }
  }

  const modeReasonVi = useV4
    ? buildFocusModeReasonVi({
        score: focusScore,
        zone: effectiveLearningMode,
        source: learningModeSource,
        focusLanguage,
      })
    : learningModeSource === "user_nudge"
      ? effectiveLearningMode === "focus"
        ? "Bạn vừa chọn Tập trung — AI ưu tiên học sâu ngay và vẫn tự vi-nghỉ nếu thấy bạn chớm mỏi."
        : effectiveLearningMode === "chill"
          ? "Bạn vừa chọn Thư giãn — AI ưu tiên giải trí hợp gu trước, rồi sẽ tự bắc cầu mượt về Hòa hợp → Tập trung."
          : "Bạn vừa chọn Hòa hợp — AI đan xen giải trí & học ngoại ngữ và tự nâng lên Tập trung khi bạn vào guồng."
      : effectiveLearningMode === "focus"
        ? "AI tự chuyển sang Tập trung — bạn đang vào guồng tốt, ưu tiên giữ mạch học sâu lâu nhất."
        : effectiveLearningMode === "chill"
          ? "AI tự hạ nhịp sang Thư giãn — xả não ngắn bằng nội dung nhẹ hợp gu để nạp lại năng lượng trước khi quay về Tập trung."
          : "AI đang giữ nhịp Hòa hợp — đan xen giải trí & học lồng nhẹ để nâng mượt lên Tập trung đúng lúc.";

  return {
    weights,
    cooledCreators,
    cooledTopics,
    topicSkipCounts,
    cooledBigTopics,
    cooledCognitiveTiers,
    satiatedPrimaryCounts,
    satiatedBigCounts,
    satiatedTopics,
    recentEventCount: sessionEvents.length,
    cognitiveFatigue,
    targetCognitiveLoad: Number(clamp(targetCognitiveLoad, 0.1, 0.9).toFixed(3)),
    inTasteSkipCount,
    recentSkipCount,
    flowLock,
    pivotTargetTier,
    phase,
    phaseReasonVi,
    scienceNoteVi: PHASE_SCIENCE_NOTES_VI[phase],
    learningMode: effectiveLearningMode,
    learningModeSource,
    focusMomentum,
    focusScore,
    focusZone: effectiveLearningMode,
    focusLanguage,
    exerciseIntensity,
    softAnchorScore,
    softAnchorWeight,
    midVideoMuted,
    modeReasonVi,
    hedonicStreak,
    studyAversionSkips,
    deepLearningStreak,
    motivationBridgeCooldown,
    confidenceBoostRemaining,
    effectiveBandShift,
  };
}

function resolveEffectiveWeights(
  demoPriorWeight: number,
  phase: RecoPhase,
): EffectiveFormulaWeights {
  let session: number = FORMULA_WEIGHTS.session;
  let longTerm: number = FORMULA_WEIGHTS.longTerm;
  let circadian: number = FORMULA_WEIGHTS.circadian;
  let pacing: number = FORMULA_WEIGHTS.pacing;
  let prior: number = FORMULA_WEIGHTS.prior;
  let freshness: number = FORMULA_WEIGHTS.freshness;
  let explore: number = FORMULA_WEIGHTS.explore;

  if (phase === "cold_start") {
    // Still sensitive to the very first 1-2 swipes while leaning on quality, circadian & exploration
    session = 0.2;
    longTerm = 0.12;
    circadian = 0.13;
    pacing = 0.11;
    prior = 0.22;
    freshness = 0.1;
    explore = 0.12;
  } else if (phase === "relief_needed" || phase === "study_aversion") {
    session = 0.22;
    longTerm = 0.22;
    circadian = 0.07;
    pacing = 0.27;
    prior = 0.1;
    freshness = 0.05;
    explore = 0.07;
  } else if (phase === "mood_pivot") {
    session = 0.22;
    longTerm = 0.14;
    circadian = 0.06;
    pacing = 0.26;
    prior = 0.09;
    freshness = 0.06;
    explore = 0.17;
  } else if (phase === "focus_flow") {
    session = 0.39;
    longTerm = 0.29;
    circadian = 0.06;
    pacing = 0.11;
    prior = 0.07;
    freshness = 0.04;
    explore = 0.04;
  } else if (phase === "hedonic_drift") {
    session = 0.24;
    longTerm = 0.24;
    circadian = 0.07;
    pacing = 0.2;
    prior = 0.12;
    freshness = 0.05;
    explore = 0.08;
  } else if (phase === "confidence_boost") {
    session = 0.3;
    longTerm = 0.26;
    circadian = 0.07;
    pacing = 0.16;
    prior = 0.1;
    freshness = 0.05;
    explore = 0.06;
  }

  const demo = clamp(demoPriorWeight, 0, 0.25);
  const restSum = session + longTerm + circadian + pacing + prior + freshness + explore;
  const scale = (1 - demo) / restSum;

  return {
    session: Number((session * scale).toFixed(3)),
    longTerm: Number((longTerm * scale).toFixed(3)),
    circadian: Number((circadian * scale).toFixed(3)),
    pacing: Number((pacing * scale).toFixed(3)),
    demoPrior: Number(demo.toFixed(3)),
    prior: Number((prior * scale).toFixed(3)),
    freshness: Number((freshness * scale).toFixed(3)),
    explore: Number((explore * scale).toFixed(3)),
  };
}

interface SlotPlanItem {
  slot: RecoSlotType;
  targetArchetype: Exclude<VideoArchetype, "micro_exercise"> | null;
  isFocusMicroBreak?: boolean;
}

function resolveSlotPlan(params: {
  phase: RecoPhase;
  pivotTargetTier: CognitiveTier | null;
  exploreAppetite: number;
  learningMode: LearningMode;
  learningActive: boolean;
  durationTier?: FeedDurationTier;
  focusV4Enabled?: boolean;
  focusScore?: number;
  cognitiveFatigue?: number;
}): { plan: SlotPlanItem[]; slotMix: SlotMixSummary } {
  const { phase, pivotTargetTier, exploreAppetite, learningMode, learningActive, durationTier } =
    params;
  const focusV4Strict = Boolean(params.focusV4Enabled && learningMode === "focus" && learningActive);

  // Dedicated Long-Form Listening tab: every slot focuses on deep comprehensible immersion
  if (durationTier === "long") {
    const plan: SlotPlanItem[] = [
      { slot: "exploit", targetArchetype: learningActive ? "pure_study" : null },
      { slot: "exploit", targetArchetype: learningActive ? "pure_study" : null },
      { slot: "exploit", targetArchetype: learningActive ? "stealth_learning" : null },
      { slot: "explore", targetArchetype: learningActive ? "pure_study" : null },
      { slot: "exploit", targetArchetype: learningActive ? "pure_study" : null },
      { slot: "exploit", targetArchetype: learningActive ? "pure_study" : null },
      { slot: "explore", targetArchetype: learningActive ? "stealth_learning" : null },
      { slot: "exploit", targetArchetype: learningActive ? "pure_study" : null },
      { slot: "exploit", targetArchetype: learningActive ? "pure_study" : null },
      { slot: "fresh", targetArchetype: learningActive ? "pure_study" : null },
    ];
    return { plan, slotMix: { exploit: 70, relief: 0, explore: 20, fresh: 10 } };
  }

  let plan: SlotPlanItem[];

  if (focusV4Strict && phase !== "hedonic_drift") {
    // ADR-0014 Focus Immersion Plan: sustained single-language deep learning + tactical target-language micro-breaks
    const isConfidence = phase === "confidence_boost";
    const needEarlyBreak =
      (params.cognitiveFatigue ?? 0) >= 0.5 ||
      phase === "relief_needed" ||
      phase === "study_aversion";
    const skipMidBreak = (params.focusScore ?? 75) >= 88 && (params.cognitiveFatigue ?? 0) < 0.35;
    plan = [
      { slot: "exploit", targetArchetype: isConfidence ? "stealth_learning" : "pure_study" },
      { slot: "exploit", targetArchetype: "pure_study" },
      { slot: "exploit", targetArchetype: isConfidence ? "stealth_learning" : "pure_study" },
      needEarlyBreak
        ? { slot: "relief", targetArchetype: "motivation_bridge", isFocusMicroBreak: true }
        : { slot: "explore", targetArchetype: "pure_study" },
      { slot: "exploit", targetArchetype: "pure_study" },
      { slot: "exploit", targetArchetype: "pure_study" },
      { slot: "exploit", targetArchetype: "stealth_learning" },
      skipMidBreak
        ? { slot: "exploit", targetArchetype: "pure_study" }
        : { slot: "relief", targetArchetype: "motivation_bridge", isFocusMicroBreak: true },
      { slot: "explore", targetArchetype: "pure_study" },
      { slot: "fresh", targetArchetype: "pure_study" },
    ];
    const counts = { exploit: 0, relief: 0, explore: 0, fresh: 0 };
    for (const item of plan) counts[item.slot] += 10;
    return { plan, slotMix: counts };
  }

  if (phase === "study_aversion") {
    // Sweller CLT + Kaplan ART + Schultz RPE: 1-2 short dopamine micro-breaks (m_relief=0) -> stealth_learning -> study
    plan = [
      { slot: "relief", targetArchetype: "pure_relief" },
      { slot: "exploit", targetArchetype: "stealth_learning" },
      { slot: "relief", targetArchetype: "pure_relief" },
      { slot: "explore", targetArchetype: "stealth_learning" },
      { slot: "exploit", targetArchetype: "stealth_learning" },
      { slot: "exploit", targetArchetype: "pure_study" },
      { slot: "explore", targetArchetype: "stealth_learning" },
      { slot: "exploit", targetArchetype: "pure_study" },
      { slot: "relief", targetArchetype: "pure_relief" },
      { slot: "fresh", targetArchetype: "stealth_learning" },
    ];
  } else if (phase === "hedonic_drift") {
    // Hedonic Adaptation + Deci & Ryan SDT: 1 Motivation Bridge -> Stealth Learning -> Deep Learning
    plan = [
      { slot: "exploit", targetArchetype: "motivation_bridge" },
      { slot: "exploit", targetArchetype: "stealth_learning" },
      { slot: "exploit", targetArchetype: "pure_study" },
      { slot: "explore", targetArchetype: "stealth_learning" },
      { slot: "exploit", targetArchetype: "pure_study" },
      { slot: "exploit", targetArchetype: "stealth_learning" },
      { slot: "relief", targetArchetype: "pure_relief" },
      { slot: "exploit", targetArchetype: "pure_study" },
      { slot: "explore", targetArchetype: "pure_study" },
      { slot: "fresh", targetArchetype: "pure_study" },
    ];
  } else if (phase === "confidence_boost") {
    // Csikszentmihalyi Flow + Krashen Affective Filter: i-0.5..i wins via stealth + accessible pure_study
    plan = [
      { slot: "exploit", targetArchetype: "stealth_learning" },
      { slot: "exploit", targetArchetype: "pure_study" },
      { slot: "exploit", targetArchetype: "stealth_learning" },
      { slot: "exploit", targetArchetype: "pure_study" },
      { slot: "explore", targetArchetype: "stealth_learning" },
      { slot: "exploit", targetArchetype: "pure_study" },
      { slot: "relief", targetArchetype: "pure_relief" },
      { slot: "exploit", targetArchetype: "pure_study" },
      { slot: "explore", targetArchetype: "pure_study" },
      { slot: "fresh", targetArchetype: "pure_study" },
    ];
  } else if (phase === "relief_needed") {
    // ART Micro-Break: slot 0 is pure_relief, then bridge smoothly back into stealth -> study
    plan = learningActive
      ? [
          { slot: "relief", targetArchetype: "pure_relief" },
          { slot: "exploit", targetArchetype: "stealth_learning" },
          { slot: "relief", targetArchetype: "pure_relief" },
          { slot: "explore", targetArchetype: "stealth_learning" },
          { slot: "exploit", targetArchetype: "pure_study" },
          { slot: "exploit", targetArchetype: "stealth_learning" },
          { slot: "explore", targetArchetype: "pure_study" },
          { slot: "exploit", targetArchetype: "pure_study" },
          { slot: "relief", targetArchetype: "pure_relief" },
          { slot: "fresh", targetArchetype: "stealth_learning" },
        ]
      : (
          [
            "relief",
            "exploit",
            "relief",
            "explore",
            "exploit",
            "relief",
            "exploit",
            "explore",
            "relief",
            "fresh",
          ] as RecoSlotType[]
        ).map((slot) => ({ slot, targetArchetype: null }));
  } else if (phase === "mood_pivot") {
    const slots: RecoSlotType[] =
      pivotTargetTier === "high"
        ? [
            "explore",
            "exploit",
            "explore",
            "fresh",
            "exploit",
            "explore",
            "exploit",
            "relief",
            "explore",
            "exploit",
          ]
        : [
            "relief",
            "explore",
            "relief",
            "explore",
            "exploit",
            "relief",
            "explore",
            "exploit",
            "fresh",
            "relief",
          ];
    plan = slots.map((slot) => ({
      slot,
      targetArchetype: learningActive
        ? slot === "relief"
          ? "pure_relief"
          : pivotTargetTier === "high"
            ? "pure_study"
            : "stealth_learning"
        : null,
    }));
  } else if (phase === "focus_flow") {
    plan = [
      { slot: "exploit", targetArchetype: learningActive ? "pure_study" : null },
      { slot: "exploit", targetArchetype: learningActive ? "pure_study" : null },
      { slot: "exploit", targetArchetype: learningActive ? "pure_study" : null },
      { slot: "exploit", targetArchetype: learningActive ? "stealth_learning" : null },
      { slot: "explore", targetArchetype: learningActive ? "pure_study" : null },
      { slot: "exploit", targetArchetype: learningActive ? "pure_study" : null },
      { slot: "exploit", targetArchetype: learningActive ? "pure_study" : null },
      { slot: "exploit", targetArchetype: learningActive ? "pure_study" : null },
      { slot: "explore", targetArchetype: learningActive ? "stealth_learning" : null },
      { slot: "fresh", targetArchetype: learningActive ? "pure_study" : null },
    ];
  } else if (phase === "cold_start") {
    plan = learningActive
      ? [
          { slot: "exploit", targetArchetype: learningMode === "chill" ? "stealth_learning" : "pure_study" },
          { slot: "exploit", targetArchetype: "stealth_learning" },
          { slot: "explore", targetArchetype: "pure_study" },
          { slot: "relief", targetArchetype: "pure_relief" },
          { slot: "exploit", targetArchetype: "pure_study" },
          { slot: "explore", targetArchetype: "stealth_learning" },
          { slot: "exploit", targetArchetype: "pure_study" },
          { slot: "explore", targetArchetype: "pure_study" },
          { slot: "exploit", targetArchetype: "stealth_learning" },
          { slot: "fresh", targetArchetype: "pure_study" },
        ]
      : (
          [
            "exploit",
            "explore",
            "exploit",
            "relief",
            "exploit",
            "explore",
            "exploit",
            "explore",
            "exploit",
            "fresh",
          ] as RecoSlotType[]
        ).map((slot) => ({ slot, targetArchetype: null }));
  } else if (learningActive) {
    if (learningMode === "focus") {
      plan = [
        { slot: "exploit", targetArchetype: "pure_study" },
        { slot: "exploit", targetArchetype: "pure_study" },
        { slot: "exploit", targetArchetype: "stealth_learning" },
        { slot: "exploit", targetArchetype: "pure_study" },
        { slot: "explore", targetArchetype: "pure_study" },
        { slot: "exploit", targetArchetype: "pure_study" },
        { slot: "exploit", targetArchetype: "stealth_learning" },
        { slot: "relief", targetArchetype: "pure_relief" },
        { slot: "exploit", targetArchetype: "pure_study" },
        { slot: "fresh", targetArchetype: "pure_study" },
      ];
    } else if (learningMode === "chill") {
      plan = [
        { slot: "exploit", targetArchetype: "stealth_learning" },
        { slot: "exploit", targetArchetype: null },
        { slot: "relief", targetArchetype: "pure_relief" },
        { slot: "explore", targetArchetype: "stealth_learning" },
        { slot: "exploit", targetArchetype: "pure_study" },
        { slot: "relief", targetArchetype: "pure_relief" },
        { slot: "exploit", targetArchetype: "stealth_learning" },
        { slot: "explore", targetArchetype: null },
        { slot: "exploit", targetArchetype: null },
        { slot: "fresh", targetArchetype: "stealth_learning" },
      ];
    } else {
      // Balanced mode: smooth neutral bridge (60% study/stealth exploit, 20% explore, 10% relief, 10% fresh)
      plan = [
        { slot: "exploit", targetArchetype: "pure_study" },
        { slot: "exploit", targetArchetype: "stealth_learning" },
        { slot: "exploit", targetArchetype: "pure_study" },
        { slot: "explore", targetArchetype: "pure_study" },
        { slot: "exploit", targetArchetype: "pure_study" },
        { slot: "relief", targetArchetype: "pure_relief" },
        { slot: "exploit", targetArchetype: "stealth_learning" },
        { slot: "exploit", targetArchetype: "pure_study" },
        { slot: "explore", targetArchetype: "stealth_learning" },
        { slot: "fresh", targetArchetype: "pure_study" },
      ];
    }
    if (exploreAppetite >= 0.4) {
      plan[6] = { slot: "explore", targetArchetype: plan[6]?.targetArchetype ?? null };
    } else if (exploreAppetite <= -0.4) {
      plan[8] = { slot: "exploit", targetArchetype: plan[8]?.targetArchetype ?? null };
    }
  } else {
    const slots: RecoSlotType[] = [
      "exploit",
      "exploit",
      "exploit",
      "explore",
      "exploit",
      "relief",
      "exploit",
      "explore",
      "exploit",
      "fresh",
    ];
    if (exploreAppetite >= 0.4) {
      slots[6] = "explore";
    } else if (exploreAppetite <= -0.4) {
      slots[7] = "exploit";
    }
    plan = slots.map((slot) => ({ slot, targetArchetype: null }));
  }

  const counts = { exploit: 0, relief: 0, explore: 0, fresh: 0 };
  for (const item of plan) counts[item.slot] += 10;
  return { plan, slotMix: counts };
}

function extendHash(input: string, h = 2166136261): number {
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function buildReasonLabel(params: {
  slot: RecoSlotType;
  phase: RecoPhase;
  targetArchetype: Exclude<VideoArchetype, "micro_exercise"> | null;
  archetype: Exclude<VideoArchetype, "micro_exercise">;
  learningUtility: number | null;
  matchedReviewCount: number;
  durationSec: number | null;
  session: number;
  longTerm: number;
  circadian: number;
  pacing: number;
  demoPrior: number;
  prior: number;
  seenPenalty: number;
  isColdStart: boolean;
}): string {
  if (params.seenPenalty > 0.25) return "Quay vòng video cũ";
  if (params.slot === "relief") {
    if (params.phase === "study_aversion") return "Vi-nghỉ nạp dopamine (m_relief=0)";
    if (params.phase === "mood_pivot") return "Đổi mood sang giải trí nhẹ";
    if (params.phase === "relief_needed") return "Vi-nghỉ xả não hồi phục (ART)";
    return "Đổi vị nhẹ nhàng";
  }
  if (params.targetArchetype === "motivation_bridge" && params.archetype === "motivation_bridge") {
    return "Cầu nối động lực quay lại học";
  }
  if (params.phase === "confidence_boost" && params.learningUtility !== null && params.learningUtility >= 0.55) {
    return "Video vừa sức (i-0.5..i) lấy lại đà";
  }
  if (params.matchedReviewCount > 0) {
    return `Ôn ${params.matchedReviewCount} từ vựng OnlyDict trong ngữ cảnh`;
  }
  if (params.durationSec !== null && params.durationSec >= 180 && params.learningUtility !== null && params.learningUtility >= 0.55) {
    return "Video dài luyện nghe sâu đúng trình độ";
  }
  if (params.targetArchetype === "stealth_learning" && params.archetype === "stealth_learning" && params.learningUtility !== null) {
    return "Học ngoại ngữ lồng giải trí nhẹ";
  }
  if (params.slot === "explore") {
    return params.phase === "mood_pivot" ? "Thăm dò mood mới" : "Khám phá chủ đề/kênh mới";
  }
  if (params.slot === "fresh") return "Video mới vào kho";
  if (params.learningUtility !== null && params.learningUtility >= 0.62) {
    return params.phase === "focus_flow" ? "Học sâu đúng bậc i+1 (Flow)" : "Khớp trình độ ngoại ngữ (i+1)";
  }
  if (params.isColdStart) {
    return params.demoPrior >= 0.1 ? "Gợi ý khởi đầu theo hồ sơ" : "Top chất lượng khởi đầu";
  }
  if (params.phase === "focus_flow" && params.pacing >= 0.25) return "Giữ mạch tập trung (Flow)";
  if (params.session >= 0.22 && params.session >= params.longTerm) return "Khớp mood đang lướt";
  if (params.circadian >= 0.25 && params.circadian > params.longTerm) return "Hợp nhịp khung giờ này";
  if (params.longTerm >= 0.18) return "Hợp gu dài hạn";
  if (params.prior >= 0.72) return "Điểm chất lượng cao";
  return "Đề xuất cân bằng";
}

const LANGUAGE_LABELS_VI: Record<string, string> = {
  vi: "Tiếng Việt",
  en: "Tiếng Anh",
  zh: "Tiếng Trung",
  ja: "Tiếng Nhật",
  ko: "Tiếng Hàn",
  fr: "Tiếng Pháp",
  es: "Tiếng Tây Ban Nha",
  de: "Tiếng Đức",
  th: "Tiếng Thái",
};

const AUDIO_TYPE_LABELS_VI: Record<string, string> = {
  speech: "Giọng nói / chia sẻ",
  speech_with_music: "Giọng nói + nhạc nền",
  music_only: "Thuần âm nhạc",
  music: "Âm nhạc",
  no_audio: "Không âm thanh",
  ambient: "Âm thanh tự nhiên",
};

const DURATION_BUCKET_LABELS_VI: Record<string, string> = {
  "<20s": "Siêu ngắn (<20s)",
  "20-60s": "Ngắn (20–60s)",
  "60-180s": "Vừa (1–3 phút)",
  ">180s": "Dài (>3 phút)",
};

function formatHumanAxisValue(
  axis: FeatureAxis,
  value: string,
  warehouseStore: WarehouseStore,
): { label: string; creatorId?: string | null; platform?: Platform | null } {
  if (axis === "primary_topic" || axis === "label") {
    return { label: warehouseStore.describeTopicLabel(value) };
  }
  if (axis === "big_topic") {
    return { label: warehouseStore.describeBigTopicLabel(value) };
  }
  if (axis === "creator") {
    const matched = warehouseStore.getCreator(value);
    if (matched) {
      return {
        label: matched.displayName,
        creatorId: matched.id,
        platform: matched.platform,
      };
    }
    const colon = value.indexOf(":");
    if (colon > 0) {
      const plat = value.slice(0, colon) as Platform;
      const slug = value.slice(colon + 1);
      return {
        label: slug,
        creatorId: null,
        platform: plat in PLATFORM_LABELS ? plat : null,
      };
    }
    return { label: value, creatorId: null, platform: null };
  }
  if (axis === "platform") {
    const plat = value as Platform;
    return {
      label: PLATFORM_LABELS[plat] ?? value,
      platform: plat in PLATFORM_LABELS ? plat : null,
    };
  }
  if (axis === "language") {
    return { label: LANGUAGE_LABELS_VI[value.toLowerCase()] ?? value.toUpperCase() };
  }
  if (axis === "audio_type") {
    return { label: AUDIO_TYPE_LABELS_VI[value.toLowerCase()] ?? value };
  }
  if (axis === "duration_bucket") {
    return { label: DURATION_BUCKET_LABELS_VI[value] ?? value };
  }
  return { label: value };
}

function buildAiSummaryVi(params: {
  stage: "cold_start" | "warming" | "personalized";
  phase: RecoPhase;
  phaseReasonVi: string;
  currentTimeBucket: TimeBucket;
  topTopics: readonly ProfileAffinityItem[];
  topCreators: readonly ProfileAffinityItem[];
  sessionTopics: readonly ProfileAffinityItem[];
  cooledTopics: readonly { label: string }[];
  cooledCreators: readonly { label: string }[];
  watchedVideos: number;
  slotMix: SlotMixSummary;
}): string {
  const bucketLabel = TIME_BUCKET_META[params.currentTimeBucket].shortLabel.toLowerCase();
  if (params.stage === "cold_start") {
    return `Tài khoản mới khởi động (${bucketLabel}) — AI ưu tiên video điểm chất lượng cao, nhịp khung giờ và thông tin hồ sơ (nếu có) để dò gu nhanh cho bạn.`;
  }

  const posTopics = params.topTopics.filter((item) => item.score > 0.08).slice(0, 3);
  const posCreators = params.topCreators.filter((item) => item.score > 0.08).slice(0, 2);
  const posSessionTopics = params.sessionTopics.filter((item) => item.score > 0.08).slice(0, 2);

  const parts: string[] = [];
  if (params.stage === "warming") {
    parts.push(`AI đang học gu nhanh từ ${params.watchedVideos} video bạn vừa xem.`);
  } else {
    parts.push(`AI đã định hình gu cá nhân từ ${params.watchedVideos} video đã xem.`);
  }

  if (posTopics.length > 0) {
    parts.push(`Trụ cột gu dài hạn: ${posTopics.map((t) => t.label).join(", ")}.`);
  }
  if (posCreators.length > 0) {
    parts.push(`Kênh hợp gu: ${posCreators.map((c) => `@${c.label}`).join(", ")}.`);
  }
  if (
    params.phase === "mood_pivot" ||
    params.phase === "relief_needed" ||
    params.phase === "focus_flow" ||
    params.phase === "hedonic_drift" ||
    params.phase === "study_aversion" ||
    params.phase === "confidence_boost"
  ) {
    parts.push(params.phaseReasonVi);
  } else if (posSessionTopics.length > 0) {
    parts.push(
      `Mood phiên gần nhất đang nghiêng về ${posSessionTopics.map((t) => t.label).join(", ")}.`,
    );
  }

  const cooledNames = [
    ...params.cooledTopics.slice(0, 2).map((t) => t.label),
    ...params.cooledCreators.slice(0, 1).map((c) => `@${c.label}`),
  ];
  if (cooledNames.length > 0 && params.phase === "balanced") {
    parts.push(`Đang tạm hạ nhiệt ${cooledNames.join(", ")} do bạn lướt qua nhanh.`);
  } else if (params.phase === "balanced") {
    parts.push(
      `Đang giữ nhịp ${bucketLabel}: ${params.slotMix.exploit}% bám gu · ${params.slotMix.relief}% đổi vị xả não · ${params.slotMix.explore}% khám phá.`,
    );
  }

  return parts.join(" ");
}

const cachedFeaturesByEntry = new WeakMap<IndexedVideo, VideoFeatureItem[]>();
const cachedPsychByEntry = new WeakMap<IndexedVideo, VideoPsychologyProfile>();
const cachedCatalogIndex = new WeakMap<readonly IndexedVideo[], CatalogRecoIndex>();

function compileEntryReco(
  entry: IndexedVideo,
  platformStats: Map<Platform, PlatformStats>,
): CompiledVideoReco {
  let features = cachedFeaturesByEntry.get(entry);
  if (!features) {
    features = extractVideoFeatures(entry);
    cachedFeaturesByEntry.set(entry, features);
  }
  let psych = cachedPsychByEntry.get(entry);
  if (!psych) {
    psych = profileVideoPsychology(entry);
    cachedPsychByEntry.set(entry, psych);
  }
  let creatorKey = `${entry.video.platform}:unknown`;
  const compiledFeatures: CompiledFeatureItem[] = new Array(features.length);
  for (let i = 0; i < features.length; i += 1) {
    const feat = features[i]!;
    if (feat.axis === "creator") creatorKey = feat.value;
    compiledFeatures[i] = {
      axisIdx: FEATURE_AXIS_INDEX[feat.axis],
      key: affinityKey(feat.axis, feat.value),
    };
  }
  const topicKey = entry.video.primaryTopic;
  const reference = entry.video.ingestedAt || entry.video.publishedAt;
  return {
    referenceMs: reference ? Date.parse(reference) : NaN,
    defaultArchetype: classifyVideoArchetype(entry, psych, null),
    features,
    compiledFeatures,
    psych,
    creatorKey,
    creatorAffinityKey: affinityKey("creator", creatorKey),
    topicAffinityKey: topicKey ? affinityKey("primary_topic", topicKey) : null,
    durationBucket: resolveDurationBucket(entry.video.durationSec),
    priorQuality: computePriorQuality(entry.video, platformStats),
  };
}

function getOrBuildCatalogIndex(allCatalog: readonly IndexedVideo[]): CatalogRecoIndex {
  const existing = cachedCatalogIndex.get(allCatalog);
  if (existing) return existing;

  const platformStats = computePlatformStats(allCatalog);
  const featuresByKey = new Map<string, VideoFeatureItem[]>();
  const psychByKey = new Map<string, VideoPsychologyProfile>();
  const catalogByKey = new Map<string, IndexedVideo>();
  const compiledByKey = new Map<string, CompiledVideoReco>();

  for (let i = 0; i < allCatalog.length; i += 1) {
    const entry = allCatalog[i]!;
    const compiled = compileEntryReco(entry, platformStats);
    const key = entry.video.key;
    catalogByKey.set(key, entry);
    featuresByKey.set(key, compiled.features as VideoFeatureItem[]);
    psychByKey.set(key, compiled.psych);
    compiledByKey.set(key, compiled);
  }

  const index: CatalogRecoIndex = {
    featuresByKey,
    psychByKey,
    catalogByKey,
    compiledByKey,
    platformStats,
  };
  cachedCatalogIndex.set(allCatalog, index);
  return index;
}

// Warm only catalog-derived values. All viewer signals are still read per request.
export function prepareRecommendationIndex(catalog: readonly IndexedVideo[]): void {
  getOrBuildCatalogIndex(catalog);
}

function resolveCandidateLangInfo(
  entry: IndexedVideo,
  learning: LiveLearningCandidateScore | null,
  learningStore: LearningShadowStore | null,
): { lang: string | null; isBilingualMixed: boolean } {
  if (learning) {
    return { lang: learning.language, isBilingualMixed: learning.isBilingualMixed };
  }
  const ling = learningStore?.getVideoLinguistics(entry.video.key);
  if (ling) {
    return { lang: ling.language, isBilingualMixed: ling.isBilingualMixed };
  }
  const raw = (entry.video.videoLanguage ?? "").trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return { lang: raw.length >= 2 ? raw : null, isBilingualMixed: false };
}

export class RecommendationEngine {
  private readonly store: RecoStore;
  private readonly learningStore: LearningShadowStore | null;
  private readonly featureFlags: RubFeatureFlags;

  constructor(
    store: RecoStore,
    learningStore?: LearningShadowStore | null,
    featureFlags?: Partial<RubFeatureFlags>,
  ) {
    this.store = store;
    this.learningStore = learningStore ?? null;
    this.featureFlags = resolveFeatureFlags(process.env, featureFlags);
  }

  getFeatureFlags(): RubFeatureFlags {
    return { ...this.featureFlags };
  }

  getFormulaVersion(): string {
    return this.featureFlags.focusV4Enabled ? FORMULA_VERSION : LEGACY_FORMULA_VERSION;
  }

  private buildRuntimeContext(params: {
    userId: string;
    allCatalog: readonly IndexedVideo[];
    candidates?: readonly IndexedVideo[];
    excludeKeys?: ReadonlySet<string>;
    recentShownEntries?: readonly IndexedVideo[];
    durationTier?: FeedDurationTier;
    learningModeOverride?: LearningMode;
    focusLanguageOverride?: FocusLanguage;
    eventLimit?: number;
    nowMs: number;
  }) {
    const profile = this.store.ensureProfile(params.userId);
    const interactions = this.store.getAllInteractionsMap(params.userId);
    const affinities = this.store.getAffinityMap(params.userId);
    const recentEvents = this.store.getRecentEvents(params.userId, params.eventLimit ?? 30);
    const currentTimeBucket = resolveTimeBucket(params.nowMs, profile.timezone);
    const rawBucketMap = this.store.getTimeAffinityMap(params.userId, currentTimeBucket);

    const bucketLookup = new Map<string, TimeBucketAffinitySample>();
    const bucketSamples: TimeBucketAffinitySample[] = [];
    let bucketTotalExposures = 0;

    for (const [k, row] of rawBucketMap.entries()) {
      const sample: TimeBucketAffinitySample = {
        axis: row.axis,
        value: row.value,
        score: decayScore(row.score, row.updatedAt, params.nowMs),
        exposureCount: row.exposureCount,
      };
      bucketLookup.set(k, sample);
      bucketSamples.push(sample);
      if (row.axis === "cognitive_tier") {
        bucketTotalExposures += row.exposureCount;
      }
    }

    const catalogIndex = getOrBuildCatalogIndex(params.allCatalog);
    const { featuresByKey, psychByKey, catalogByKey, compiledByKey, platformStats } = catalogIndex;

    const circadianTargetLoad = resolveCircadianTargetLoad(currentTimeBucket, bucketSamples);
    const isColdStart = profile.eventCount < 3;
    const tastePrefs = profile.tastePrefs ?? DEFAULT_PROFILE_TASTE_PREFS;
    const availableFocusLanguages: FocusLanguage[] = profile.learningProfiles
      .filter((lp): lp is typeof lp & { code: FocusLanguage } => lp.code === "en" || lp.code === "zh")
      .map((lp) => lp.code);
    const defaultFocusLanguage = this.store.resolveDefaultFocusLanguage(profile);

    // Pure-read evaluation of persistent viewer_focus_state (NEVER mutates storage on GET!)
    const focusV4Enabled = this.featureFlags.focusV4Enabled;
    const dbFocusState = focusV4Enabled ? this.store.getFocusState(params.userId) : null;
    const rawEvaluatedFocus = focusV4Enabled
      ? evaluateEffectiveFocus(dbFocusState, {
          nowMs: params.nowMs,
          timezone: profile.timezone,
          learnVsFunSlider: tastePrefs.learnVsFun,
          learningActive: availableFocusLanguages.length > 0,
          defaultFocusLanguage,
        })
      : null;
    const effectiveFocusLanguage: FocusLanguage | null =
      params.focusLanguageOverride ??
      rawEvaluatedFocus?.focusLanguage ??
      defaultFocusLanguage;
    const evaluatedFocus: EvaluatedFocusState | null = rawEvaluatedFocus
      ? { ...rawEvaluatedFocus, focusLanguage: effectiveFocusLanguage }
      : null;

    // Language-scoped exercise history so mistakes in one language don't skew another
    const recentExerciseSubmissions = this.store.getRecentExerciseSubmissions(
      params.userId,
      8,
      focusV4Enabled && effectiveFocusLanguage ? { language: effectiveFocusLanguage } : undefined,
    );

    // Build live learning context from Stage 7 warehouse_linguistics.sqlite3 + synced OnlyDict review cache
    let liveLearningCtx: LiveLearningContext | null = null;
    if (this.learningStore && profile.learningProfiles.length > 0) {
      const learnerCache = this.store.getLearnerSyncCache(params.userId);
      const cachedTerms = learnerCache
        ? extractReviewTermsFromLearnerCache(learnerCache, undefined, 60).map((term) => ({
            term,
            urgency: 0.9,
          }))
        : [];
      liveLearningCtx = this.learningStore.buildLiveLearningContext({
        learningProfiles: profile.learningProfiles,
        reviewTerms: cachedTerms,
        bandShift: 0,
        focusLanguageOverride: effectiveFocusLanguage,
      });
    }

    const watchedKeys = new Set<string>();
    let reliefExposureCount = 0;
    for (const [vk, inter] of interactions.entries()) {
      if (inter.watchCount > 0) {
        watchedKeys.add(vk);
        const compiledWatched = compiledByKey.get(vk);
        if (
          compiledWatched &&
          (compiledWatched.psych.cognitiveTier === "low" ||
            compiledWatched.defaultArchetype === "pure_relief")
        ) {
          reliefExposureCount += inter.watchCount;
        }
      }
    }
    const activeCandidates = params.candidates ?? params.allCatalog;
    const preliminaryZone = params.learningModeOverride ?? evaluatedFocus?.zone ?? "balanced";
    const easyCandidateCount = liveLearningCtx
      ? liveLearningCtx.countEasyCandidates(
          activeCandidates,
          params.excludeKeys,
          watchedKeys,
          focusV4Enabled && preliminaryZone === "focus" ? effectiveFocusLanguage : null,
        )
      : 0;

    const sessionState = buildSessionState({
      recentEvents,
      recentShownEntries: params.recentShownEntries,
      recentExerciseSubmissions,
      featuresByKey,
      psychByKey,
      catalogByKey,
      affinities,
      currentTimeBucket,
      circadianTargetLoad,
      learnVsFunSlider: tastePrefs.learnVsFun,
      nudgedMode: tastePrefs.learningMode ?? null,
      nudgedAtIso: tastePrefs.learningModeNudgedAt ?? null,
      explicitModeOverride: params.learningModeOverride,
      liveLearningCtx,
      easyCandidateCount,
      isColdStart,
      nowMs: params.nowMs,
      focusV4Enabled,
      evaluatedFocus,
    });
    const learningMode = sessionState.learningMode;
    const focusScore = sessionState.focusScore;
    const languagePolicy: LanguagePolicyMode = focusV4Enabled
      ? resolveLanguagePolicy(learningMode, focusScore, effectiveFocusLanguage !== null)
      : "none";

    const demoCtx = buildDemographicContext({
      birthDate: profile.birthDate,
      gender: profile.gender,
      tastePrefs,
      eventCount: profile.eventCount,
      nowMs: params.nowMs,
    });

    const weights = resolveEffectiveWeights(demoCtx.priorWeight, sessionState.phase);
    const { plan: slotPlan, slotMix } = resolveSlotPlan({
      phase: sessionState.phase,
      pivotTargetTier: sessionState.pivotTargetTier,
      exploreAppetite: tastePrefs.exploreAppetite,
      learningMode,
      learningActive: liveLearningCtx !== null,
      durationTier: params.durationTier,
      focusV4Enabled,
      focusScore,
      cognitiveFatigue: sessionState.cognitiveFatigue,
    });

    const lambdaModePhase =
      liveLearningCtx !== null
        ? resolveLambdaModePhase(learningMode, sessionState.phase, tastePrefs.learnVsFun)
        : 0;

    return {
      profile,
      interactions,
      affinities,
      recentEvents,
      currentTimeBucket,
      bucketLookup,
      bucketTotalExposures,
      featuresByKey,
      psychByKey,
      catalogByKey,
      compiledByKey,
      platformStats,
      isColdStart,
      focusV4Enabled,
      learningMode,
      focusScore,
      focusLanguage: effectiveFocusLanguage,
      availableFocusLanguages,
      languagePolicy,
      reliefExposureCount,
      liveLearningCtx,
      lambdaModePhase,
      durationTier: params.durationTier,
      sessionState,
      demoCtx,
      weights,
      slotPlan,
      slotMix,
    };
  }

  rankCandidates(params: {
    userId: string;
    candidates: readonly IndexedVideo[];
    allCatalog?: readonly IndexedVideo[];
    limit: number;
    excludeKeys?: ReadonlySet<string>;
    recentShownEntries?: readonly IndexedVideo[];
    durationTier?: FeedDurationTier;
    learningModeOverride?: LearningMode;
    focusLanguageOverride?: FocusLanguage;
    planOffset?: number;
    previousPlan?: { phase: RecoPhase; activeMode: LearningMode; planIndex: number };
    sessionSalt?: string;
    nowMs?: number;
    deterministic?: boolean;
    precomputedCtx?: ReturnType<RecommendationEngine["buildRuntimeContext"]>;
  }): RankedVideoResult[] {
    const nowMs = params.nowMs ?? Date.now();
    const allCatalog = params.allCatalog ?? params.candidates;
    const excludeKeys = params.excludeKeys ?? new Set<string>();
    const ctx =
      params.precomputedCtx ??
      this.buildRuntimeContext({
        userId: params.userId,
        allCatalog,
        candidates: params.candidates,
        excludeKeys,
        recentShownEntries: params.recentShownEntries,
        durationTier: params.durationTier,
        learningModeOverride: params.learningModeOverride,
        focusLanguageOverride: params.focusLanguageOverride,
        eventLimit: 45,
        nowMs,
      });

    const platformStats = ctx.platformStats;
    const decayedAffinities = new Map<string, number>();
    for (const [k, aff] of ctx.affinities.entries()) {
      decayedAffinities.set(k, decayScore(aff.score, aff.updatedAt, nowMs));
    }
    const windowBucket = Math.floor(nowMs / (15 * 60 * 1000));
    const saltBase = params.sessionSalt || `${params.userId}:${windowBucket}`;
    // FNV-1a is incremental. Hash the common prefix once without changing tie breaks.
    const saltHash = extendHash(`${saltBase}:`);

    interface ScoredCandidate {
      entry: IndexedVideo;
      creatorKey: string;
      topicKey: string | null;
      bigTopicKey: string | null;
      psych: VideoPsychologyProfile;
      archetype: Exclude<VideoArchetype, "micro_exercise">;
      learning: LiveLearningCandidateScore | null;
      lang: string | null;
      isBilingualMixed: boolean;
      learningSignal: number;
      session: number;
      longTerm: number;
      circadian: number;
      pacing: number;
      demoPrior: number;
      prior: number;
      freshness: number;
      explore: number;
      seenPenalty: number;
      satiationPenalty: number;
      directCoolingPenalty: number;
      slotCoolingPenalty: number;
      jitter: number;
      exploitScore: number;
      reliefRankScore: number;
      exploreRankScore: number;
      freshRankScore: number;
      unwatched: boolean;
    }

    const pool: ScoredCandidate[] = [];
    const hasSessionEvents = ctx.sessionState.recentEventCount > 0;
    const hasDecayedAffinities = decayedAffinities.size > 0;
    const learningActive = ctx.liveLearningCtx !== null;
    const effectiveBandShift = ctx.sessionState.effectiveBandShift;

    for (const entry of params.candidates) {
      if (excludeKeys.has(entry.video.key)) continue;

      const compiled =
        ctx.compiledByKey.get(entry.video.key) ?? compileEntryReco(entry, platformStats);
      const psych = compiled.psych;
      const creatorKey = compiled.creatorKey;
      const topicKey = entry.video.primaryTopic;
      const bigTopicKey = entry.video.bigTopic;
      const learning = ctx.liveLearningCtx
        ? ctx.liveLearningCtx.scoreCandidate(entry, psych, effectiveBandShift)
        : null;
      const langInfo = resolveCandidateLangInfo(entry, learning, this.learningStore);
      // ADR-0014 Strict Single-Language Immersion: in Focus, exclude null and non-target languages across ALL slots & fallbacks!
      if (ctx.languagePolicy === "strict" && ctx.focusLanguage && langInfo.lang !== ctx.focusLanguage) {
        continue;
      }
      const archetype = learning?.archetype ?? compiled.defaultArchetype;
      // Center learning signal in [-0.24, +1.0] ONLY applied on slots with m_slot > 0 (never on relief!)
      const learningSignal = learning
        ? clamp((learning.learningUtility - 0.3) * 1.4, -0.32, 1.0)
        : -0.24;

      // 1. Short-term session score + immediate quick-skip cooling
      const isCreatorCooled = ctx.sessionState.cooledCreators.has(creatorKey);
      const isTopicCooled = Boolean(topicKey && ctx.sessionState.cooledTopics.has(topicKey));
      const topicSkipStreak = topicKey ? (ctx.sessionState.topicSkipCounts.get(topicKey) ?? 0) : 0;
      const isBigTopicCooled = Boolean(
        bigTopicKey && ctx.sessionState.cooledBigTopics.has(bigTopicKey),
      );
      const isTierCooled = ctx.sessionState.cooledCognitiveTiers.has(psych.cognitiveTier);

      let sessionScore = 0;
      if (hasSessionEvents) {
        sessionScore = scoreCompiledFeatureMap(
          compiled.compiledFeatures,
          ctx.sessionState.weights,
          0.16,
        );
        if (isCreatorCooled) sessionScore -= 0.48;
        if (isTopicCooled) sessionScore -= topicSkipStreak >= 2 ? 0.46 : 0.32;
        if (isBigTopicCooled) sessionScore -= 0.32;
        if (isTierCooled) sessionScore -= 0.44;
        sessionScore = clamp(sessionScore, -1, 1);
      }

      // 2. Long-term decayed affinity score (baseline taste stays stable!)
      const longTermScore = hasDecayedAffinities
        ? clamp(
            scoreCompiledFeatureMap(compiled.compiledFeatures, decayedAffinities, 0.2),
            -1,
            1,
          )
        : 0;

      // 3. Circadian / Time-of-day fit
      const circadianScore = scoreCircadianFit({
        entry,
        psych,
        durationBucket: compiled.durationBucket,
        bucket: ctx.currentTimeBucket,
        bucketLookup: ctx.bucketLookup,
        bucketTotalExposures: ctx.bucketTotalExposures,
      });

      // 4. Cognitive Load & Mood Pacing fit
      const loadDiff = Math.abs(psych.cognitiveLoad - ctx.sessionState.targetCognitiveLoad);
      let pacingScore = clamp(1 - 2.1 * loadDiff, -1, 1);
      if (
        ctx.sessionState.phase === "relief_needed" ||
        ctx.sessionState.phase === "mood_pivot" ||
        ctx.sessionState.phase === "study_aversion"
      ) {
        if (ctx.sessionState.cooledCognitiveTiers.has(psych.cognitiveTier)) {
          pacingScore = clamp(pacingScore - 0.35, -1, 1);
        }
        if (
          ctx.sessionState.pivotTargetTier &&
          psych.cognitiveTier === ctx.sessionState.pivotTargetTier
        ) {
          pacingScore = clamp(pacingScore + 0.25, -1, 1);
        }
      }

      // 5. Decaying Scientific Demographic Cold-Start Prior (Method A: 0% astrology)
      const demoPriorScore = ctx.demoCtx.scoreCandidate(entry, psych);

      // 6. Prior quality & platform-normalized engagement
      const prior = compiled.priorQuality;

      // 7. Freshness
      const freshness = computeFreshness(compiled.referenceMs, nowMs);

      // 8. UCB-inspired exploration bonus
      const creatorExp = ctx.affinities.get(compiled.creatorAffinityKey)?.exposureCount ?? 0;
      const topicExp = compiled.topicAffinityKey
        ? ctx.affinities.get(compiled.topicAffinityKey)?.exposureCount ?? 0
        : 0;
      const explore = 1 / Math.sqrt(1 + creatorExp + 0.5 * topicExp);

      // 9. Seen cooldown penalty
      const interaction = ctx.interactions.get(entry.video.key);
      const seenPenalty = computeSeenPenalty(interaction, nowMs);
      const unwatched = !interaction || interaction.watchCount === 0;

      // 10. Psychological satiation penalty (even positive consecutive watches build diminishing return)
      let satiationPenalty = 0;
      const primaryCount = topicKey ? ctx.sessionState.satiatedPrimaryCounts.get(topicKey) ?? 0 : 0;
      const bigCount = bigTopicKey ? ctx.sessionState.satiatedBigCounts.get(bigTopicKey) ?? 0 : 0;
      if (primaryCount >= 2) {
        const rawPrimarySat = Math.min(0.32, (primaryCount - 1) * 0.12);
        satiationPenalty += ctx.sessionState.flowLock ? rawPrimarySat * 0.5 : rawPrimarySat;
      }
      if (bigCount >= 2 && !ctx.sessionState.flowLock) {
        satiationPenalty += Math.min(0.28, (bigCount - 1) * 0.09);
      }
      if (
        (ctx.sessionState.phase === "relief_needed" ||
          ctx.sessionState.phase === "study_aversion") &&
        !ctx.sessionState.flowLock &&
        psych.cognitiveTier === "high"
      ) {
        satiationPenalty += 0.24 * Math.max(0.5, ctx.sessionState.cognitiveFatigue);
      }
      satiationPenalty = clamp(satiationPenalty, 0, 0.72);

      // Direct immediate cooling guard so a freshly quick-skipped creator/topic cannot sneak back in any slot
      const directCoolingPenalty =
        (isCreatorCooled ? 0.18 : 0) +
        (isTopicCooled ? (topicSkipStreak >= 2 ? 0.24 : 0.12) : 0) +
        (isBigTopicCooled ? 0.1 : 0);

      // 11. Gentle tie-breaking jitter (kept small so behavioral deltas always dominate)
      const jitter = params.deterministic
        ? 0
        : ((extendHash(entry.video.key, saltHash) % 10000) / 10000 - 0.5) * 0.038;

      const exploitScore =
        ctx.weights.session * sessionScore +
        ctx.weights.longTerm * longTermScore +
        ctx.weights.circadian * circadianScore +
        ctx.weights.pacing * pacingScore +
        ctx.weights.demoPrior * demoPriorScore +
        ctx.weights.prior * prior +
        ctx.weights.freshness * freshness +
        ctx.weights.explore * explore +
        jitter -
        seenPenalty -
        satiationPenalty -
        directCoolingPenalty;

      // Relief / Palate-Cleanser ranking (Contract 5.2: m_relief = 0.0 -> ZERO learning penalty!)
      // 3-tier personalized relaxation: personal relief taste (long-term + session) + universal baseline
      // (dance / biến hình / comedy / pets) + soft gender-calibrated prior decaying by reliefExposureCount.
      const reliefBase = 1 - psych.cognitiveLoad;
      const reliefTierBonus =
        psych.cognitiveTier === "low" ? 0.28 : psych.cognitiveTier === "medium" ? -0.02 : -0.45;
      const reliefArchetypeBonus =
        archetype === "pure_relief" ? 0.22 : archetype === "pure_study" ? -0.26 : 0;
      const durSec = entry.video.durationSec ?? 0;
      const reliefShortMicroBreakBonus =
        durSec > 0 && durSec <= 45 ? 0.1 : durSec >= 180 ? -0.25 : 0;
      const reliefPrior = scoreReliefCandidatePrior({
        entry,
        psych,
        gender: ctx.profile.gender,
        reliefExposureCount: ctx.reliefExposureCount,
      });
      const personalReliefTaste =
        0.28 * longTermScore + (hasSessionEvents ? 0.16 * sessionScore : 0);
      const slotCoolingPenalty =
        (isCreatorCooled ? 0.42 : 0) +
        (isTopicCooled ? (topicSkipStreak >= 2 ? 0.4 : 0.28) : 0) +
        (isBigTopicCooled ? 0.28 : 0) +
        (isTierCooled ? 0.28 : 0);
      const reliefRankScore =
        0.4 * reliefBase +
        reliefTierBonus +
        reliefArchetypeBonus +
        reliefShortMicroBreakBonus +
        reliefPrior +
        personalReliefTaste +
        0.2 * prior +
        0.1 * explore +
        (unwatched ? 0.18 : -0.5) +
        jitter -
        seenPenalty * 0.85 -
        satiationPenalty * 0.8 -
        slotCoolingPenalty;

      const exploreRankScore =
        0.4 * explore +
        0.26 * prior +
        0.16 * pacingScore +
        0.18 * clamp(exploitScore, -1, 1) +
        (unwatched ? 0.18 : -0.45) +
        jitter -
        seenPenalty * 0.85 -
        slotCoolingPenalty;

      const freshRankScore =
        0.48 * freshness +
        0.26 * prior +
        0.12 * pacingScore +
        0.14 * clamp(exploitScore, -1, 1) +
        (unwatched ? 0.16 : -0.45) +
        jitter -
        seenPenalty * 0.85 -
        slotCoolingPenalty;

      pool.push({
        entry,
        creatorKey,
        topicKey,
        bigTopicKey,
        psych,
        archetype,
        learning,
        lang: langInfo.lang,
        isBilingualMixed: langInfo.isBilingualMixed,
        learningSignal,
        session: sessionScore,
        longTerm: longTermScore,
        circadian: circadianScore,
        pacing: pacingScore,
        demoPrior: demoPriorScore,
        prior,
        freshness,
        explore,
        seenPenalty,
        satiationPenalty,
        directCoolingPenalty,
        slotCoolingPenalty,
        jitter,
        exploitScore,
        reliefRankScore,
        exploreRankScore,
        freshRankScore,
        unwatched,
      });
    }

    // Stage 4: Dynamic Waveform Slot-Mixed Diversity & Learning-Modulated Re-Ranking (rub-reco-v3.0)
    const selected: RankedVideoResult[] = [];
    const usedKeys = new Set<string>();

    const recentCreators: string[] = [];
    const recentTopics: Array<string | null> = [];
    const recentBigTopics: Array<string | null> = [];
    const recentTiers: CognitiveTier[] = [];
    const recentPlatforms: Platform[] = [];
    const recentWasLong: boolean[] = [];
    for (const prev of params.recentShownEntries ?? []) {
      const slug = (prev.video.accountHandle || prev.video.creator || "unknown")
        .trim()
        .replace(/^@+/, "")
        .toLowerCase();
      recentCreators.push(`${prev.video.platform}:${slug}`);
      recentTopics.push(prev.video.primaryTopic);
      recentBigTopics.push(prev.video.bigTopic);
      recentTiers.push(
        (ctx.psychByKey.get(prev.video.key) ?? profileVideoPsychology(prev)).cognitiveTier,
      );
      recentPlatforms.push(prev.video.platform);
      recentWasLong.push((prev.video.durationSec ?? 0) >= 180);
    }

    const targetCount = Math.min(params.limit, pool.length);
    const isLongFeedMode = ctx.durationTier === "long";

    // ADR-0014 Focus Duration Fallback Ladder (>=600s -> >=300s -> >=180s) + Micro-Break supply check
    let focusFallbackMinDurationSec = 600;
    let hasShortMicroBreak = false;
    let hasRelaxedMicroBreak = false;
    if (ctx.focusV4Enabled && ctx.learningMode === "focus") {
      let unwatched600 = 0;
      let unwatched300 = 0;
      let unwatched180 = 0;
      let shortMb = 0;
      let relaxedMb = 0;
      for (const c of pool) {
        const d = c.entry.video.durationSec ?? 0;
        if (c.unwatched) {
          if (d >= 600) unwatched600 += 1;
          if (d >= 300) unwatched300 += 1;
          if (d >= 180) unwatched180 += 1;
        }
        const isMbKind =
          c.archetype === "motivation_bridge" || c.archetype === "stealth_learning";
        if (isMbKind && c.entry.video.hasTranscript && d > 0) {
          if (d <= 90) shortMb += 1;
          if (d <= 150) relaxedMb += 1;
        }
      }
      focusFallbackMinDurationSec =
        unwatched600 >= 3 ? 600 : unwatched300 >= 3 ? 300 : unwatched180 >= 3 ? 180 : 0;
      hasShortMicroBreak = shortMb >= 1;
      hasRelaxedMicroBreak = relaxedMb >= 1;
    }

    // Continue after the pinned video prefix. Exercises and discarded prefetch
    // consume no positions. Enter a new phase at its first intervention.
    const prev = params.previousPlan;
    const offset = prev
      ? prev.phase === ctx.sessionState.phase && prev.activeMode === ctx.learningMode
        ? prev.planIndex + 1 : 0
      : params.planOffset ?? 0;
    for (let pos = 0; pos < targetCount; pos += 1) {
      const planIndex = (offset + pos) % ctx.slotPlan.length;
      const planItem = ctx.slotPlan[planIndex] ?? {
        slot: "exploit" as RecoSlotType,
        targetArchetype: null,
      };
      const isFocusMicroBreak = Boolean(
        planItem.isFocusMicroBreak &&
          ctx.focusV4Enabled &&
          ctx.learningMode === "focus" &&
          (hasShortMicroBreak || (ctx.focusLanguage === "zh" && hasRelaxedMicroBreak)),
      );
      const slot: RecoSlotType =
        planItem.isFocusMicroBreak && !isFocusMicroBreak ? "exploit" : planItem.slot;
      const targetArchetype =
        planItem.isFocusMicroBreak && !isFocusMicroBreak
          ? "stealth_learning"
          : planItem.targetArchetype;
      const mSlot = isFocusMicroBreak
        ? 0.25
        : resolveSlotLearningMultiplier(slot, targetArchetype);
      const lambdaEff = learningActive
        ? Number(
            (
              (isLongFeedMode ? Math.max(ctx.lambdaModePhase, 0.56) : ctx.lambdaModePhase) *
              mSlot
            ).toFixed(3),
          )
        : 0;

      const last4Creators = new Set(recentCreators.slice(-4));
      const last2Topics = recentTopics.slice(-2);
      const topicBlocked =
        last2Topics.length === 2 &&
        last2Topics[0] !== null &&
        last2Topics[0] === last2Topics[1]
          ? last2Topics[0]
          : null;
      const lastTopic = recentTopics.length > 0 ? recentTopics[recentTopics.length - 1] : null;
      const last2BigTopics = recentBigTopics.slice(-2);
      const bigTopicRepeated =
        last2BigTopics.length === 2 &&
        last2BigTopics[0] !== null &&
        last2BigTopics[0] === last2BigTopics[1]
          ? last2BigTopics[0]
          : null;
      const last3Tiers = recentTiers.slice(-3);
      // ADR-0014: Lift consecutiveHighLoad penalty in Focus (fatigue drives micro-breaks cleanly instead)
      const consecutiveHighLoad =
        !(ctx.focusV4Enabled && ctx.learningMode === "focus") &&
        !ctx.sessionState.flowLock &&
        ctx.sessionState.phase !== "focus_flow" &&
        !isLongFeedMode &&
        last3Tiers.length === 3 &&
        last3Tiers.every((t) => t === "high");
      const last4Platforms = recentPlatforms.slice(-4);
      const platformFatigued =
        last4Platforms.length === 4 && last4Platforms.every((p) => p === last4Platforms[0])
          ? last4Platforms[0]
          : null;

      // Selective inline long-form spacing (lifted in v4 Focus & upper Balanced >= 50 so long streaks flow naturally)
      const liftLongSpacingPenalty =
        ctx.focusV4Enabled && (ctx.learningMode === "focus" || ctx.focusScore >= 50);
      const longSpacingWindow =
        ctx.sessionState.phase === "focus_flow" || ctx.learningMode === "focus" ? 2 : 4;
      const recentlyShowedLong =
        !liftLongSpacingPenalty && recentWasLong.slice(-longSpacingWindow).some(Boolean);
      const wantSelectiveLongHere =
        !isLongFeedMode &&
        learningActive &&
        !recentlyShowedLong &&
        targetArchetype === "pure_study" &&
        (ctx.sessionState.phase === "focus_flow" ||
          ctx.learningMode === "focus" ||
          (ctx.learningMode === "balanced" && planIndex >= 2));

      let best: ScoredCandidate | null = null;
      let bestAdjusted = -Infinity;

      const pickFrom = (enforceHardDiversity: boolean) => {
        for (const cand of pool) {
          if (usedKeys.has(cand.entry.video.key)) continue;

          if (enforceHardDiversity) {
            if (last4Creators.has(cand.creatorKey)) continue;
            if (topicBlocked && cand.topicKey === topicBlocked) continue;
          }

          const rawSlotScore =
            isFocusMicroBreak
              ? cand.exploitScore
              : slot === "relief"
                ? cand.reliefRankScore
                : slot === "explore"
                  ? cand.exploreRankScore
                  : slot === "fresh"
                    ? cand.freshRankScore
                    : cand.exploitScore;

          // Contract 5.2: Blend taste & learning utility via slot-modulated lambda_eff (m_relief = 0.0!)
          let base =
            lambdaEff > 0
              ? (1 - lambdaEff) * rawSlotScore +
                lambdaEff * (cand.learningSignal - cand.seenPenalty - cand.directCoolingPenalty)
              : rawSlotScore;

          // ADR-0014: Language alignment for Balanced (soft_low 30-49, soft_high 50-69) & bilingual-mixed guard in Focus
          if (ctx.focusV4Enabled && ctx.focusLanguage) {
            if (ctx.languagePolicy === "strict") {
              if (cand.isBilingualMixed && targetArchetype === "pure_study") {
                base -= 0.28;
              }
            } else if (ctx.languagePolicy === "soft_high") {
              if (slot !== "relief") {
                if (cand.lang === ctx.focusLanguage) {
                  base += 0.38;
                  if (cand.isBilingualMixed) base -= 0.1;
                } else {
                  base -= 0.34;
                }
              } else if (cand.lang === ctx.focusLanguage) {
                base += 0.08;
              }
            } else if (ctx.languagePolicy === "soft_low" && slot !== "relief") {
              if (cand.lang === ctx.focusLanguage) {
                base += 0.16;
              } else if (cand.lang && cand.lang !== ctx.focusLanguage) {
                base -= 0.08;
              }
            }
          }

          // Role alignment bonus for VideoArchetype targets (Contract 5.1) + Focus Micro-Break
          if (isFocusMicroBreak) {
            const dur = cand.entry.video.durationSec ?? 0;
            const maxBreakSec =
              !hasShortMicroBreak && ctx.focusLanguage === "zh" ? 150 : 90;
            if (
              (cand.archetype === "motivation_bridge" || cand.archetype === "stealth_learning") &&
              cand.entry.video.hasTranscript &&
              dur > 0 &&
              dur <= maxBreakSec
            ) {
              base += cand.archetype === "motivation_bridge" ? 0.62 : 0.48;
            } else if (dur >= 180) {
              base -= 0.55;
            }
          } else if (targetArchetype === "motivation_bridge") {
            if (cand.archetype === "motivation_bridge") {
              const dur = cand.entry.video.durationSec ?? 0;
              base += 0.68 + (dur > 0 && dur <= 120 ? 0.1 : 0);
            } else if (cand.archetype === "pure_relief") {
              base -= 0.25;
            }
          } else if (targetArchetype === "stealth_learning") {
            if (cand.archetype === "stealth_learning") {
              base += 0.36;
            } else if (cand.archetype === "pure_relief") {
              base -= 0.28;
            } else if (
              cand.archetype === "pure_study" &&
              (ctx.sessionState.phase === "study_aversion" ||
                ctx.sessionState.phase === "hedonic_drift")
            ) {
              base -= 0.22;
            }
          } else if (targetArchetype === "pure_study") {
            if (cand.archetype === "pure_study") {
              base += 0.22;
            } else if (cand.archetype === "stealth_learning") {
              base += 0.08;
            } else if (cand.archetype === "pure_relief") {
              base -= 0.34;
            }
          }

          // Confidence boost extra boost for verified easy target-band wins
          if (ctx.sessionState.phase === "confidence_boost" && slot !== "relief") {
            if (cand.learning?.isEasyConfidenceCandidate) {
              base += 0.26;
            }
          }

          // Duration progression: v4 continuous log-duration curve vs legacy binary >=180s
          const candDur = cand.entry.video.durationSec ?? 0;
          const candIsLong = candDur >= 180;
          if (ctx.focusV4Enabled) {
            if (isLongFeedMode) {
              if (candIsLong) base += 0.35;
            } else {
              const slotRole = isFocusMicroBreak
                ? "focus_micro_break"
                : slot === "relief"
                  ? "relief"
                  : "normal";
              const durFit = scoreDurationCurve({
                durationSec: cand.entry.video.durationSec,
                focusScore: ctx.focusScore,
                slotRole,
                language: ctx.focusLanguage,
                fallbackMinDurationSec:
                  ctx.learningMode === "focus" && !isFocusMicroBreak
                    ? focusFallbackMinDurationSec
                    : undefined,
              });
              const isTransitionPhase =
                ctx.sessionState.phase === "hedonic_drift" ||
                ctx.sessionState.phase === "study_aversion" ||
                ctx.sessionState.phase === "relief_needed";
              base += durFit * (isTransitionPhase ? 0.5 : 0.9);
              if (
                ctx.learningMode === "focus" &&
                !isFocusMicroBreak &&
                focusFallbackMinDurationSec > 0 &&
                candDur >= focusFallbackMinDurationSec
              ) {
                base += 0.22;
              }
            }
          } else if (isLongFeedMode) {
            if (candIsLong) base += 0.35;
          } else if (slot !== "relief") {
            if (wantSelectiveLongHere && candIsLong && cand.learning) {
              base += 0.16;
            } else if (recentlyShowedLong && candIsLong) {
              base -= 0.22;
            } else if (
              ctx.learningMode === "chill" &&
              candIsLong &&
              ctx.sessionState.phase !== "focus_flow"
            ) {
              base -= 0.18;
            }
          }

          if (!enforceHardDiversity && last4Creators.has(cand.creatorKey)) base -= 0.4;
          if (lastTopic && cand.topicKey === lastTopic) base -= 0.12;
          if (bigTopicRepeated && cand.bigTopicKey === bigTopicRepeated) base -= 0.14;
          if (consecutiveHighLoad) {
            if (cand.psych.cognitiveTier === "high") base -= 0.24;
            else if (cand.psych.cognitiveTier === "low") base += 0.16;
          }
          if (platformFatigued && cand.entry.video.platform === platformFatigued) base -= 0.08;

          if (base > bestAdjusted) {
            bestAdjusted = base;
            best = cand;
          }
        }
      };

      pickFrom(true);
      if (!best) {
        bestAdjusted = -Infinity;
        pickFrom(false);
      }
      if (!best) break;

      const chosen: ScoredCandidate = best;
      usedKeys.add(chosen.entry.video.key);
      recentCreators.push(chosen.creatorKey);
      recentTopics.push(chosen.topicKey);
      recentBigTopics.push(chosen.bigTopicKey);
      recentTiers.push(chosen.psych.cognitiveTier);
      recentPlatforms.push(chosen.entry.video.platform);
      recentWasLong.push((chosen.entry.video.durationSec ?? 0) >= 180);

      selected.push({
        planIndex,
        entry: chosen.entry,
        learningBadge: chosen.learning?.badge ?? null,
        breakdown: {
          total: Number(bestAdjusted.toFixed(4)),
          session: Number(chosen.session.toFixed(4)),
          longTerm: Number(chosen.longTerm.toFixed(4)),
          circadian: Number(chosen.circadian.toFixed(4)),
          pacing: Number(chosen.pacing.toFixed(4)),
          demoPrior: Number(chosen.demoPrior.toFixed(4)),
          prior: Number(chosen.prior.toFixed(4)),
          freshness: Number(chosen.freshness.toFixed(4)),
          explore: Number(chosen.explore.toFixed(4)),
          seenPenalty: Number(chosen.seenPenalty.toFixed(4)),
          satiationPenalty: Number(chosen.satiationPenalty.toFixed(4)),
          jitter: Number(chosen.jitter.toFixed(4)),
          cognitiveLoad: chosen.psych.cognitiveLoad,
          cognitiveTier: chosen.psych.cognitiveTier,
          slot,
          learningScore:
            chosen.learning !== null ? Number(chosen.learning.learningUtility.toFixed(4)) : 0,
          lambdaEff,
          archetype: chosen.archetype,
          reason: buildReasonLabel({
            slot,
            phase: ctx.sessionState.phase,
            targetArchetype,
            archetype: chosen.archetype,
            learningUtility: chosen.learning?.learningUtility ?? null,
            matchedReviewCount: chosen.learning?.matchedReviewCount ?? 0,
            durationSec: chosen.entry.video.durationSec,
            session: chosen.session,
            longTerm: chosen.longTerm,
            circadian: chosen.circadian,
            pacing: chosen.pacing,
            demoPrior: chosen.demoPrior,
            prior: chosen.prior,
            seenPenalty: chosen.seenPenalty,
            isColdStart: ctx.isColdStart,
          }),
        },
      });
    }

    return selected;
  }

  rankCandidatesWithMeta(params: {
    userId: string;
    candidates: readonly IndexedVideo[];
    allCatalog?: readonly IndexedVideo[];
    limit: number;
    excludeKeys?: ReadonlySet<string>;
    recentShownEntries?: readonly IndexedVideo[];
    durationTier?: FeedDurationTier;
    learningModeOverride?: LearningMode;
    focusLanguageOverride?: FocusLanguage;
    planOffset?: number;
    previousPlan?: { phase: RecoPhase; activeMode: LearningMode; planIndex: number };
    sessionSalt?: string;
    nowMs?: number;
    deterministic?: boolean;
  }): {
    items: RankedVideoResult[];
    activeMode: LearningMode;
    activeModeSource: LearningModeSource;
    focusMomentum: number;
    focusScore: number;
    focusZone: LearningMode;
    focusLanguage: FocusLanguage | null;
    availableFocusLanguages: FocusLanguage[];
    exerciseIntensity: number;
    midVideoMuted: boolean;
    modeReasonVi: string;
    phase: RecoPhase;
  } {
    const nowMs = params.nowMs ?? Date.now();
    const allCatalog = params.allCatalog ?? params.candidates;
    const excludeKeys = params.excludeKeys ?? new Set<string>();
    const ctx = this.buildRuntimeContext({
      userId: params.userId,
      allCatalog,
      candidates: params.candidates,
      excludeKeys,
      recentShownEntries: params.recentShownEntries,
      durationTier: params.durationTier,
      learningModeOverride: params.learningModeOverride,
      focusLanguageOverride: params.focusLanguageOverride,
      eventLimit: 45,
      nowMs,
    });
    const items = this.rankCandidates({ ...params, nowMs, precomputedCtx: ctx });
    return {
      items,
      activeMode: ctx.learningMode,
      activeModeSource: ctx.sessionState.learningModeSource,
      focusMomentum: ctx.sessionState.focusMomentum,
      focusScore: ctx.sessionState.focusScore,
      focusZone: ctx.sessionState.focusZone,
      focusLanguage: ctx.focusLanguage,
      availableFocusLanguages: ctx.availableFocusLanguages,
      exerciseIntensity: ctx.sessionState.exerciseIntensity,
      midVideoMuted: ctx.sessionState.midVideoMuted,
      modeReasonVi: ctx.sessionState.modeReasonVi,
      phase: ctx.sessionState.phase,
    };
  }

  inspectUser(params: {
    userId: string;
    catalog: readonly IndexedVideo[];
    topLimit?: number;
    eventLimit?: number;
    learningModeOverride?: LearningMode;
    focusLanguageOverride?: FocusLanguage;
    durationTier?: FeedDurationTier;
    nowMs?: number;
  }): InspectProfileSnapshot {
    const nowMs = params.nowMs ?? Date.now();
    const requestedEventLimit = params.eventLimit ?? 25;
    const ctx = this.buildRuntimeContext({
      userId: params.userId,
      allCatalog: params.catalog,
      candidates: params.catalog,
      learningModeOverride: params.learningModeOverride,
      focusLanguageOverride: params.focusLanguageOverride,
      durationTier: params.durationTier,
      eventLimit: Math.max(45, requestedEventLimit),
      nowMs,
    });

    const groupedLong: InspectProfileSnapshot["longTermAffinities"] = {
      creator: [],
      primary_topic: [],
      big_topic: [],
      label: [],
      keyword: [],
      language: [],
      audio_type: [],
      duration_bucket: [],
      platform: [],
    };

    for (const aff of ctx.affinities.values()) {
      const decayed = decayScore(aff.score, aff.updatedAt, nowMs);
      if (!groupedLong[aff.axis]) continue;
      groupedLong[aff.axis].push({
        value: aff.value,
        score: Number(decayed.toFixed(3)),
        exposures: aff.exposureCount,
        positives: aff.positiveCount,
        negatives: aff.negativeCount,
      });
    }

    for (const axis of Object.keys(groupedLong) as FeatureAxis[]) {
      groupedLong[axis].sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
      groupedLong[axis] = groupedLong[axis].slice(0, 12);
    }

    const extractSessionTop = (axis: FeatureAxis) => {
      const out: Array<{ value: string; score: number }> = [];
      const prefix = `${axis}\0`;
      for (const [key, val] of ctx.sessionState.weights.entries()) {
        if (!key.startsWith(prefix)) continue;
        out.push({ value: key.slice(prefix.length), score: Number(Math.tanh(val).toFixed(3)) });
      }
      out.sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
      return out.slice(0, 8);
    };

    const ranked = this.rankCandidates({
      userId: params.userId,
      candidates: params.catalog,
      allCatalog: params.catalog,
      limit: params.topLimit ?? 15,
      nowMs,
      deterministic: true,
      precomputedCtx: ctx,
    });

    return {
      formulaVersion: this.getFormulaVersion(),
      weights: ctx.weights,
      slotMix: ctx.slotMix,
      psychology: {
        phase: ctx.sessionState.phase,
        phaseLabel: PHASE_LABELS_VI[ctx.sessionState.phase],
        phaseReasonVi: ctx.sessionState.phaseReasonVi,
        scienceNoteVi: ctx.sessionState.scienceNoteVi,
        learningMode: ctx.learningMode,
        learningModeSource: ctx.sessionState.learningModeSource,
        focusMomentum: ctx.sessionState.focusMomentum,
        focusScore: ctx.sessionState.focusScore,
        focusZone: ctx.sessionState.focusZone,
        focusLanguage: ctx.focusLanguage,
        exerciseIntensity: ctx.sessionState.exerciseIntensity,
        softAnchorScore: ctx.sessionState.softAnchorScore,
        softAnchorWeight: ctx.sessionState.softAnchorWeight,
        modeReasonVi: ctx.sessionState.modeReasonVi,
        cognitiveFatigue: ctx.sessionState.cognitiveFatigue,
        targetCognitiveLoad: ctx.sessionState.targetCognitiveLoad,
        inTasteSkipCount: ctx.sessionState.inTasteSkipCount,
        recentSkipCount: ctx.sessionState.recentSkipCount,
        flowLock: ctx.sessionState.flowLock,
        hedonicStreak: ctx.sessionState.hedonicStreak,
        studyAversionSkips: ctx.sessionState.studyAversionSkips,
        deepLearningStreak: ctx.sessionState.deepLearningStreak,
        motivationBridgeCooldown: ctx.sessionState.motivationBridgeCooldown,
        confidenceBoostRemaining: ctx.sessionState.confidenceBoostRemaining,
        effectiveBandShift: ctx.sessionState.effectiveBandShift,
        currentTimeBucket: ctx.currentTimeBucket,
        currentTimeBucketLabel: TIME_BUCKET_META[ctx.currentTimeBucket].label,
        satiatedTopics: ctx.sessionState.satiatedTopics,
        cooledCognitiveTiers: [...ctx.sessionState.cooledCognitiveTiers],
      },
      userId: params.userId,
      sessionMood: {
        eventCount: ctx.sessionState.recentEventCount,
        topCreators: extractSessionTop("creator"),
        topTopics: extractSessionTop("primary_topic"),
        topKeywords: extractSessionTop("keyword"),
        cooledCreators: [...ctx.sessionState.cooledCreators],
        cooledTopics: [...ctx.sessionState.cooledTopics],
      },
      longTermAffinities: groupedLong,
      topNext: ranked.map((item, idx) => ({
        rank: idx + 1,
        videoKey: item.entry.video.key,
        title: item.entry.video.title,
        creator: item.entry.video.creator,
        platform: item.entry.video.platform,
        primaryTopic: item.entry.video.primaryTopic,
        primaryTopicLabel: item.entry.video.primaryTopicLabel,
        bigTopicLabel: item.entry.video.bigTopicLabel,
        durationSec: item.entry.video.durationSec,
        qualityGrade: item.entry.video.qualityGrade,
        selectionScore: item.entry.video.selectionScore,
        breakdown: item.breakdown,
      })),
      recentEvents: ctx.recentEvents.slice(0, requestedEventLimit).map((ev) => {
        const entry = ctx.catalogByKey.get(ev.videoKey);
        return {
          ...ev,
          title: entry?.video.title ?? null,
          creator: entry?.video.creator ?? null,
          primaryTopicLabel: entry?.video.primaryTopicLabel ?? null,
        };
      }),
    };
  }

  getCreatorViewerAffinity(params: {
    userId: string;
    creator: IndexedCreator;
    catalog: readonly IndexedVideo[];
    nowMs?: number;
  }): {
    longTermScore: number | null;
    sessionScore: number | null;
    watchedCount: number;
    likedCount: number;
    savedCount: number;
  } {
    const nowMs = params.nowMs ?? Date.now();
    const interactions = this.store.getAllInteractionsMap(params.userId);
    const affinities = this.store.getAffinityMap(params.userId);

    let watchedCount = 0;
    let likedCount = 0;
    let savedCount = 0;
    for (const entry of params.creator.entries) {
      const inter = interactions.get(entry.video.key);
      if (!inter) continue;
      if (inter.watchCount > 0) watchedCount += 1;
      if (inter.liked) likedCount += 1;
      if (inter.saved) savedCount += 1;
    }

    let bestLongTerm: number | null = null;
    for (const slug of params.creator.recoSlugs) {
      const aff = affinities.get(affinityKey("creator", slug));
      if (!aff) continue;
      const decayed = Number(decayScore(aff.score, aff.updatedAt, nowMs).toFixed(3));
      if (bestLongTerm === null || Math.abs(decayed) > Math.abs(bestLongTerm)) {
        bestLongTerm = decayed;
      }
    }

    const ctx = this.buildRuntimeContext({
      userId: params.userId,
      allCatalog: params.catalog,
      eventLimit: 25,
      nowMs,
    });
    let bestSession: number | null = null;
    for (const slug of params.creator.recoSlugs) {
      const raw = ctx.sessionState.weights.get(affinityKey("creator", slug));
      if (raw === undefined) continue;
      const normalized = Number(Math.tanh(raw).toFixed(3));
      if (bestSession === null || Math.abs(normalized) > Math.abs(bestSession)) {
        bestSession = normalized;
      }
    }

    return {
      longTermScore: bestLongTerm,
      sessionScore: bestSession,
      watchedCount,
      likedCount,
      savedCount,
    };
  }

  buildPersonalProfileInsights(params: {
    userId: string;
    profile: ViewerProfileSummary;
    warehouseStore: WarehouseStore;
    topLimit?: number;
    eventLimit?: number;
    nowMs?: number;
  }): PersonalProfileResponse {
    const nowMs = params.nowMs ?? Date.now();
    const catalog = params.warehouseStore.getAllIndexedVideos();
    const inspect = this.inspectUser({
      userId: params.userId,
      catalog,
      topLimit: params.topLimit ?? 12,
      eventLimit: params.eventLimit ?? 20,
      nowMs,
    });

    const mapAffinity = (
      axis: FeatureAxis,
      items: readonly {
        value: string;
        score: number;
        exposures?: number;
        positives?: number;
        negatives?: number;
      }[],
      limit = 8,
    ): ProfileAffinityItem[] =>
      items.slice(0, limit).map((item) => {
        const meta = formatHumanAxisValue(axis, item.value, params.warehouseStore);
        return {
          value: item.value,
          label: meta.label,
          creatorId: meta.creatorId ?? null,
          platform: meta.platform ?? null,
          score: item.score,
          exposures: item.exposures,
          positives: item.positives,
          negatives: item.negatives,
        };
      });

    const sessionTopCreators = mapAffinity("creator", inspect.sessionMood.topCreators, 6);
    const sessionTopTopics = mapAffinity("primary_topic", inspect.sessionMood.topTopics, 6);
    const sessionTopKeywords = mapAffinity("keyword", inspect.sessionMood.topKeywords, 8);
    const cooledCreators = inspect.sessionMood.cooledCreators.map((value) => {
      const meta = formatHumanAxisValue("creator", value, params.warehouseStore);
      return { value, label: meta.label, creatorId: meta.creatorId ?? null };
    });
    const cooledTopics = inspect.sessionMood.cooledTopics.map((value) => ({
      value,
      label: params.warehouseStore.describeTopicLabel(value),
    }));
    const satiatedTopics = inspect.psychology.satiatedTopics.map((value) => ({
      value,
      label: params.warehouseStore.describeTopicLabel(value),
    }));

    const longTermAffinities = {
      primary_topic: mapAffinity("primary_topic", inspect.longTermAffinities.primary_topic, 8),
      big_topic: mapAffinity("big_topic", inspect.longTermAffinities.big_topic, 6),
      creator: mapAffinity("creator", inspect.longTermAffinities.creator, 8),
      keyword: mapAffinity("keyword", inspect.longTermAffinities.keyword, 10),
      duration_bucket: mapAffinity("duration_bucket", inspect.longTermAffinities.duration_bucket, 4),
      language: mapAffinity("language", inspect.longTermAffinities.language, 5),
      audio_type: mapAffinity("audio_type", inspect.longTermAffinities.audio_type, 5),
      platform: mapAffinity("platform", inspect.longTermAffinities.platform, 4),
    };

    // Build 4-bucket Circadian Profile
    const allTimeAffs = this.store.getAllTimeAffinities(params.userId);
    const byBucket = new Map<TimeBucket, StoredTimeAffinity[]>();
    for (const b of TIME_BUCKET_ORDER) byBucket.set(b, []);
    for (const row of allTimeAffs) {
      byBucket.get(row.timeBucket)?.push(row);
    }

    const bucketExposures: Record<TimeBucket, number> = {
      morning: 0,
      afternoon: 0,
      evening: 0,
      late_night: 0,
    };

    const circadianProfile = TIME_BUCKET_ORDER.map((bucket) => {
      const rows = byBucket.get(bucket) ?? [];
      const meta = TIME_BUCKET_META[bucket];
      const tierScores: Record<CognitiveTier, number> = {
        high: meta.defaultTierPriors.high,
        medium: meta.defaultTierPriors.medium,
        low: meta.defaultTierPriors.low,
      };
      let exposures = 0;
      const topicRows: Array<{
        value: string;
        score: number;
        exposures: number;
        positives: number;
        negatives: number;
      }> = [];

      for (const r of rows) {
        const decayed = Number(decayScore(r.score, r.updatedAt, nowMs).toFixed(3));
        if (r.axis === "cognitive_tier") {
          exposures += r.exposureCount;
          if (r.value === "high" || r.value === "medium" || r.value === "low") {
            const blend = Math.min(1, r.exposureCount / 8);
            tierScores[r.value] =
              meta.defaultTierPriors[r.value] * (1 - blend) + Math.tanh(decayed) * blend;
          }
        } else if (r.axis === "primary_topic" && decayed > 0.05) {
          topicRows.push({
            value: r.value,
            score: decayed,
            exposures: r.exposureCount,
            positives: r.positiveCount,
            negatives: r.negativeCount,
          });
        }
      }

      if (exposures === 0) {
        // Fallback count from primary_topic rows if legacy events exist
        exposures = rows
          .filter((r) => r.axis === "big_topic")
          .reduce((sum, r) => sum + r.exposureCount, 0);
      }
      bucketExposures[bucket] = exposures;

      let dominantTier: CognitiveTier = "medium";
      let bestTierScore = -Infinity;
      for (const tier of ["high", "medium", "low"] as const) {
        if (tierScores[tier] > bestTierScore) {
          bestTierScore = tierScores[tier];
          dominantTier = tier;
        }
      }

      topicRows.sort((a, b) => b.score - a.score);
      return {
        bucket,
        label: meta.shortLabel,
        hoursLabel: meta.hoursLabel,
        isCurrent: bucket === inspect.psychology.currentTimeBucket,
        exposures,
        dominantTier,
        dominantTierLabel: COGNITIVE_TIER_SHORT_VI[dominantTier],
        topTopics: mapAffinity("primary_topic", topicRows, 3),
      };
    });

    // Behavioral OCEAN-inspired traits inferred strictly from real watch/affinity data
    const allWatchEvents = this.store
      .getRecentEvents(params.userId, 120)
      .filter((ev) => ev.eventType === "watch");
    let highLoadCount = 0;
    let highLoadCompleted = 0;
    let arousalWeightedSum = 0;
    let arousalWeightTotal = 0;
    const eventBucketFallback: Record<TimeBucket, number> = { ...bucketExposures };
    const totalStoredBucketExp = TIME_BUCKET_ORDER.reduce((s, b) => s + bucketExposures[b], 0);

    for (const ev of allWatchEvents) {
      const entry = params.warehouseStore.getIndexedByKey(ev.videoKey);
      if (!entry) continue;
      const psych = profileVideoPsychology(entry);
      if (psych.cognitiveTier === "high") {
        highLoadCount += 1;
        if (ev.watchRatio >= 0.92) highLoadCompleted += 1;
      }
      if (ev.reward > 0.1) {
        const w = Math.min(2, ev.reward);
        arousalWeightedSum += psych.arousal * w;
        arousalWeightTotal += w;
      }
      if (totalStoredBucketExp === 0) {
        const ts = Date.parse(ev.createdAt);
        if (Number.isFinite(ts)) {
          const b = resolveTimeBucket(ts, params.profile.timezone || DEFAULT_TIMEZONE);
          eventBucketFallback[b] += 1;
        }
      }
    }

    const allAffinities = this.store.getAffinityMap(params.userId);
    let totalTopicsExposed = 0;
    let positiveTopicCount = 0;
    for (const aff of allAffinities.values()) {
      if (aff.axis !== "primary_topic") continue;
      totalTopicsExposed += 1;
      if (decayScore(aff.score, aff.updatedAt, nowMs) >= 0.12) {
        positiveTopicCount += 1;
      }
    }

    const behavioralTraits = inferBehavioralTraits({
      watchedVideos: params.profile.watchedVideos,
      positiveTopicCount,
      totalTopicsExposed,
      highLoadCompletionRate: highLoadCount > 0 ? highLoadCompleted / highLoadCount : null,
      highLoadCount,
      avgPreferredArousal: arousalWeightTotal > 0 ? arousalWeightedSum / arousalWeightTotal : null,
      bucketExposures: eventBucketFallback,
    });

    // Demographics + Method A Fun Birth-Date Card (0% ranking weight)
    const demoCtx = buildDemographicContext({
      birthDate: params.profile.birthDate,
      gender: params.profile.gender,
      tastePrefs: params.profile.tastePrefs,
      eventCount: params.profile.eventCount,
      nowMs,
    });
    const birthFunCard = computeBirthFunCard({
      birthDate: params.profile.birthDate,
      showBirthFunCard: params.profile.tastePrefs.showBirthFunCard,
      topTopics: longTermAffinities.primary_topic,
      watchedVideos: params.profile.watchedVideos,
      nowMs,
    });

    const watchEvents = inspect.recentEvents.filter((ev) => ev.eventType === "watch");
    const avgRecentReward =
      inspect.recentEvents.length > 0
        ? Number(
            (
              inspect.recentEvents.reduce((sum, ev) => sum + ev.reward, 0) /
              inspect.recentEvents.length
            ).toFixed(2),
          )
        : null;
    const completionRate =
      watchEvents.length > 0
        ? Number(
            (
              watchEvents.filter((ev) => ev.watchRatio >= 0.92).length / watchEvents.length
            ).toFixed(2),
          )
        : null;
    const skipRate =
      watchEvents.length > 0
        ? Number(
            (
              watchEvents.filter((ev) => ev.outcome?.isQuickSkip ?? ev.reward <= -0.45).length / watchEvents.length
            ).toFixed(2),
          )
        : null;

    const stage: "cold_start" | "warming" | "personalized" =
      params.profile.eventCount < 3
        ? "cold_start"
        : params.profile.eventCount < 15
          ? "warming"
          : "personalized";
    const stageLabel =
      stage === "cold_start"
        ? "Khởi động lạnh · Đang dò gu"
        : stage === "warming"
          ? "Đang học gu nhanh"
          : "Cá nhân hóa sâu";

    const aiSummaryVi = buildAiSummaryVi({
      stage,
      phase: inspect.psychology.phase,
      phaseReasonVi: inspect.psychology.phaseReasonVi,
      currentTimeBucket: inspect.psychology.currentTimeBucket,
      topTopics: longTermAffinities.primary_topic,
      topCreators: longTermAffinities.creator,
      sessionTopics: sessionTopTopics,
      cooledTopics,
      cooledCreators,
      watchedVideos: params.profile.watchedVideos,
      slotMix: inspect.slotMix,
    });

    const totalWarehouseVideos = catalog.length;
    const unwatchedRemaining = Math.max(0, totalWarehouseVideos - params.profile.watchedVideos);

    return {
      profile: {
        userId: params.profile.userId,
        displayName: params.profile.displayName,
        description: params.profile.description,
        birthDate: params.profile.birthDate,
        gender: params.profile.gender,
        timezone: params.profile.timezone,
        tastePrefs: params.profile.tastePrefs,
        learningProfiles: params.profile.learningProfiles,
        createdAt: params.profile.createdAt,
        updatedAt: params.profile.updatedAt,
        watchedVideos: params.profile.watchedVideos,
        likedCount: params.profile.likedCount,
        savedCount: params.profile.savedCount,
        eventCount: params.profile.eventCount,
        totalWatchSec: params.profile.totalWatchSec,
        lastEventAt: params.profile.lastEventAt,
      },
      runtime: {
        stage,
        stageLabel,
        aiSummaryVi,
        formulaVersion: inspect.formulaVersion,
        weights: { ...inspect.weights },
        slotMix: { ...inspect.slotMix },
        psychology: {
          ...inspect.psychology,
          satiatedTopics,
        },
        sessionActive: inspect.sessionMood.eventCount > 0,
        totalWarehouseVideos,
        unwatchedRemaining,
        avgRecentReward,
        completionRate,
        skipRate,
      },
      demographics: {
        age: demoCtx.age,
        generation: demoCtx.generation,
        lifeStageLabel: demoCtx.lifeStageLabel,
        genderLabel: demoCtx.genderLabel,
        priorWeightPct: demoCtx.priorWeightPct,
        priorStatusVi: demoCtx.priorStatusVi,
        birthFunCard,
      },
      behavioralTraits,
      circadianProfile,
      sessionMood: {
        eventCount: inspect.sessionMood.eventCount,
        topCreators: sessionTopCreators,
        topTopics: sessionTopTopics,
        topKeywords: sessionTopKeywords,
        cooledCreators,
        cooledTopics,
      },
      longTermAffinities,
      topNext: inspect.topNext.map((item) => {
        const entry = params.warehouseStore.getIndexedByKey(item.videoKey);
        return {
          ...item,
          creatorId: entry?.video.creatorId ?? `${item.platform}:${item.creator.toLowerCase()}`,
          mediaKind: entry?.video.mediaKind ?? "video",
          posterUrl: entry?.video.posterUrl ?? entry?.video.slides[0]?.imageUrl ?? null,
        };
      }),
      recentEvents: inspect.recentEvents.map((ev) => {
        const entry = params.warehouseStore.getIndexedByKey(ev.videoKey);
        return {
          id: ev.id,
          videoKey: ev.videoKey,
          eventType: ev.eventType,
          watchSec: ev.watchSec,
          durationSec: ev.durationSec,
          watchRatio: ev.watchRatio,
          replays: ev.replays,
          reward: ev.reward,
          signals: ev.signals ?? null,
          createdAt: ev.createdAt,
          title: ev.title,
          creator: ev.creator,
          creatorId: entry?.video.creatorId ?? null,
          primaryTopicLabel: ev.primaryTopicLabel,
        };
      }),
    };
  }
}

export { COGNITIVE_TIER_LABELS_VI, profileVideoPsychology };
