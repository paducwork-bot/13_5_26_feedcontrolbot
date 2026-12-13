import {
  type CognitiveTier,
  DEFAULT_PROFILE_TASTE_PREFS,
  type PersonalProfileResponse,
  PLATFORM_LABELS,
  type Platform,
  type ProfileAffinityItem,
  type RecoPhase,
  type RecoSlotType,
  type TimeBucket,
  type WarehouseVideo,
  type WatchMicroSignals,
} from "../shared/contracts.js";
import {
  buildDemographicContext,
  COGNITIVE_TIER_LABELS_VI,
  COGNITIVE_TIER_SHORT_VI,
  computeBirthFunCard,
  DEFAULT_TIMEZONE,
  inferBehavioralTraits,
  PHASE_LABELS_VI,
  profileVideoPsychology,
  resolveCircadianTargetLoad,
  resolveTimeBucket,
  scoreCircadianFit,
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
}

export interface RankedVideoResult {
  entry: IndexedVideo;
  breakdown: ScoreBreakdown;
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
  cognitiveFatigue: number;
  targetCognitiveLoad: number;
  inTasteSkipCount: number;
  recentSkipCount: number;
  flowLock: boolean;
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

export const FORMULA_VERSION = "rub-reco-v2.1";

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

/**
 * Compute bounded behavioral reward R in [-1.0, +2.0] from a watch session.
 * Incorporates TikTok/Douyin-style implicit micro-signals: swipe-away dwell time,
 * overshoot protection when returning to a previous video, intentional pauses,
 * replays/rewinds, volume up/down & mute/unmute, fullscreen, slowdown, subtitle study,
 * and carousel exploration.
 */
export function computeWatchReward(params: {
  watchSec: number;
  durationSec: number | null;
  maxProgress?: number;
  replays?: number;
  liked?: boolean;
  saved?: boolean;
  detailsOpened?: boolean;
  signals?: WatchMicroSignals;
}): {
  watchRatio: number;
  reward: number;
  axisMultipliers?: Partial<Record<FeatureAxis, number>>;
} {
  const signals = params.signals;
  const effDur = Math.max(
    typeof params.durationSec === "number" && Number.isFinite(params.durationSec) && params.durationSec > 0
      ? params.durationSec
      : 15,
    5,
  );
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

  const rawProgressFloor =
    typeof params.maxProgress === "number" && Number.isFinite(params.maxProgress)
      ? clamp(params.maxProgress, 0, 1)
      : 0;
  // Prevent forward-scrubbing and bailing out from faking a high completion ratio
  const progressFloor =
    seekForwardCount > 0 && rawRatio < 0.4
      ? Math.min(rawProgressFloor, rawRatio + 0.18)
      : rawProgressFloor;
  // Give credit for pausing intentionally to read text, diagrams, or study frames
  const pauseAttentionRatio =
    pauseCount > 0 && pauseSec >= 1.0 ? (Math.min(pauseSec, 20) * 0.45) / effDur : 0;
  // Duration-fair absolute attention floor: watching 20-45s of a 3-min YouTube video is real engagement, not a partial drop
  const absAttentionFloor =
    effDur > 30 && params.watchSec >= 12
      ? clamp(params.watchSec / 45, 0, 0.85)
      : 0;
  const watchRatio = clamp(
    Math.max(rawRatio + pauseAttentionRatio, progressFloor, absAttentionFloor),
    0,
    2.5,
  );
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
    exitDirection === "prev" && dwellSec < 2.2 && !hasPositiveAction && watchRatio < 0.2;

  // Duration maturity multiplier for full completion: finishing a 45s+ video signals stronger intent than passively finishing a 6s clip
  const completionDurScale =
    effDur < 10 ? 0.88 : effDur < 20 ? 0.96 : effDur >= 45 ? 1.09 : 1.0;

  let reward = 0;

  if (isAccidentalOvershoot) {
    reward = -0.04;
  } else if (dwellSec < 2.0 && params.watchSec < 2.0 && watchRatio < 0.15 && !hasPositiveAction) {
    reward = dwellSec < 1.0 ? -0.72 : -0.58;
  } else if (watchRatio < 0.45) {
    const t = clamp((watchRatio - 0.15) / 0.3, 0, 1);
    reward = -0.14 + t * 0.26;
    if (exitDirection === "next" && dwellSec < 3.5 && watchRatio < 0.22 && !hasPositiveAction) {
      reward = Math.min(reward, -0.32);
    }
  } else if (watchRatio < 0.85) {
    const t = clamp((watchRatio - 0.45) / 0.4, 0, 1);
    reward = 0.22 + t * 0.36;
  } else {
    reward = 0.75 * completionDurScale;
  }

  // 1. Rewatch / loop replay signal
  const effectiveReplays = Math.max(replays, watchRatio > 1.15 ? watchRatio - 1.0 : 0);
  if (effectiveReplays > 0) {
    reward += Math.min(effectiveReplays * 0.36, 0.65);
  }

  // 2. Scrolled back UP to revisit this previous video and actually engaged
  if (returnedFromNext && (dwellSec >= 1.0 || watchRatio >= 0.15 || hasPositiveAction)) {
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
    watchRatio < 0.55 &&
    !params.liked &&
    !params.saved &&
    replays === 0
  ) {
    const audioPenalty =
      muteCount > 0 ? 0.16 : Math.min(0.1 + Math.abs(Math.min(0, volumeDelta)) * 0.14, 0.18);
    reward -= audioPenalty;
  }

  // 7. Repeated forward skipping without finishing suggests impatience
  if (seekForwardCount >= 2 && watchRatio < 0.5 && !hasPositiveAction) {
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
  if (returnedFromNext) {
    axisMultipliers.creator = 1.4;
    axisMultipliers.primary_topic = 1.35;
  }

  return {
    watchRatio: Number(watchRatio.toFixed(3)),
    reward: Number(clamp(reward, -1.0, 2.0).toFixed(4)),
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

const videoRefTimestampCache = new WeakMap<WarehouseVideo, number>();

function computeFreshness(video: WarehouseVideo, nowMs: number): number {
  let ts = videoRefTimestampCache.get(video);
  if (ts === undefined) {
    const refIso = video.ingestedAt || video.publishedAt;
    ts = refIso ? Date.parse(refIso) : NaN;
    videoRefTimestampCache.set(video, ts);
  }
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
}

function buildSessionState(params: {
  recentEvents: readonly StoredEvent[];
  recentShownEntries?: readonly IndexedVideo[];
  featuresByKey: Map<string, VideoFeatureItem[]>;
  psychByKey: Map<string, VideoPsychologyProfile>;
  catalogByKey: Map<string, IndexedVideo>;
  affinities: Map<string, StoredAffinity>;
  circadianTargetLoad: number;
  learnVsFunSlider: number;
  isColdStart: boolean;
  nowMs: number;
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
      ev.reward <= -0.45 &&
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

  // 3. Implicit Mood Shift Detection (Anh Duc's insight: quick-skipping videos that match usual taste!)
  let recentSkipCount = 0;
  let inTasteSkipCount = 0;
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

    const isQuickSkip =
      ev.reward <= -0.35 || (ev.watchRatio < 0.28 && evDwell < 8 && ev.reward < 0);
    if (!isQuickSkip) continue;

    recentSkipCount += 1;
    const feats = params.featuresByKey.get(ev.videoKey) ?? [];
    const psych = params.psychByKey.get(ev.videoKey);
    const entry = params.catalogByKey.get(ev.videoKey);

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
      } else if (!likedLowAfterSkip && (ev.reward <= -0.35 || (ev.watchRatio < 0.25 && ev.watchSec < 6))) {
        skippedLowRecently = true;
      }
    }
  }
  const flowLock =
    highLoadEngagedCount >= 2 &&
    skippedLowRecently &&
    !likedLowAfterSkip &&
    skippedTierCounts.high === 0;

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

  // 6. Determine real-time psychological phase & target cognitive load
  const reliefThreshold = clamp(0.62 + params.learnVsFunSlider * 0.12, 0.48, 0.78);
  let phase: RecoPhase = params.isColdStart ? "cold_start" : "balanced";
  let targetCognitiveLoad = params.circadianTargetLoad;
  let pivotTargetTier: CognitiveTier | null = null;
  let phaseReasonVi = "Nhịp xem đang ổn định — giữ gu dài hạn và xoay vòng mượt các chủ đề bạn thích.";

  const moodPivotTriggered = inTasteSkipCount >= 2 || recentSkipCount >= 3;

  if (moodPivotTriggered) {
    phase = "mood_pivot";
    for (const bt of moodPivotBigTopics) cooledBigTopics.add(bt);

    if (skippedTierCounts.high >= skippedTierCounts.low && skippedTierCounts.high > 0) {
      cooledCognitiveTiers.add("high");
      targetCognitiveLoad = 0.18;
      pivotTargetTier = "low";
      phaseReasonVi =
        inTasteSkipCount >= 2
          ? `Bạn vừa lướt nhanh qua ${inTasteSkipCount} video nặng não vốn đúng gu dài hạn — AI tự hiểu bạn đang muốn đổi mood sang giải trí nhẹ/nhảy/nhạc.`
          : `Bạn vừa lướt nhanh ${recentSkipCount} video liên tiếp — AI tự động xoay sang nội dung nhẹ đầu và mở rộng khám phá để bắt lại mạch.`;
    } else if (skippedTierCounts.low > skippedTierCounts.high && skippedTierCounts.low > 0) {
      cooledCognitiveTiers.add("low");
      targetCognitiveLoad = 0.68;
      pivotTargetTier = "high";
      phaseReasonVi =
        inTasteSkipCount >= 2
          ? `Bạn vừa lướt nhanh qua ${inTasteSkipCount} video giải trí nhẹ vốn hợp gu — AI tự hiểu bạn đang muốn đổi nhịp sang nội dung có chiều sâu hơn.`
          : `Bạn vừa lướt nhanh ${recentSkipCount} video nhẹ liên tiếp — AI thử đổi sang nội dung chiều sâu và chủ đề mới.`;
    } else {
      cooledCognitiveTiers.add("medium");
      targetCognitiveLoad = cognitiveFatigue >= 0.45 ? 0.2 : 0.52;
      pivotTargetTier = cognitiveFatigue >= 0.45 ? "low" : null;
      phaseReasonVi = `AI phát hiện bạn đang lướt nhanh tìm cảm giác mới (${recentSkipCount} lượt) — tự động tăng tỷ lệ khám phá và đổi tông nội dung.`;
    }
  } else if (flowLock) {
    phase = "focus_flow";
    targetCognitiveLoad = 0.78;
    phaseReasonVi =
      "Bạn đang tập trung xem chuỗi nội dung chiều sâu và bỏ qua clip giải trí — AI bật FlowLock, tạm giữ nhịp học sâu không cắt mạch.";
  } else if (cognitiveFatigue >= reliefThreshold) {
    phase = "relief_needed";
    targetCognitiveLoad = 0.18;
    pivotTargetTier = "low";
    phaseReasonVi = `Tải nhận thức phiên đạt ${Math.round(cognitiveFatigue * 100)}% sau chuỗi video học/chiều sâu — AI tự chèn 1–2 video xả não hợp gu (nhảy, nhạc, hài, thú cưng) để hồi phục.`;
  } else if (params.isColdStart) {
    phase = "cold_start";
    phaseReasonVi =
      "Tài khoản đang khởi động lạnh — AI kết hợp nhịp sinh học theo giờ, độ tuổi/nhân khẩu học (nếu có) và video chất lượng cao để dò gu.";
  }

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
  } else if (phase === "relief_needed") {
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

function resolveSlotPattern(
  phase: RecoPhase,
  pivotTargetTier: CognitiveTier | null,
  exploreAppetite: number,
): { pattern: RecoSlotType[]; slotMix: SlotMixSummary } {
  let pattern: RecoSlotType[];
  if (phase === "relief_needed") {
    pattern = [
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
    ];
  } else if (phase === "mood_pivot") {
    if (pivotTargetTier === "high") {
      pattern = [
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
      ];
    } else {
      pattern = [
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
    }
  } else if (phase === "focus_flow") {
    pattern = [
      "exploit",
      "exploit",
      "exploit",
      "exploit",
      "explore",
      "exploit",
      "exploit",
      "exploit",
      "explore",
      "fresh",
    ];
  } else if (phase === "cold_start") {
    pattern = [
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
    ];
  } else {
    pattern = [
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
      pattern[6] = "explore";
    } else if (exploreAppetite <= -0.4) {
      pattern[7] = "exploit";
    }
  }

  const counts = { exploit: 0, relief: 0, explore: 0, fresh: 0 };
  for (const s of pattern) counts[s] += 10;
  return { pattern, slotMix: counts };
}

function stableHashFloat(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

function buildReasonLabel(params: {
  slot: RecoSlotType;
  phase: RecoPhase;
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
    if (params.phase === "mood_pivot") return "Đổi mood sang giải trí nhẹ";
    if (params.phase === "relief_needed") return "Xả não đổi vị sau chuỗi nặng";
    return "Đổi vị nhẹ nhàng";
  }
  if (params.slot === "explore") {
    return params.phase === "mood_pivot" ? "Thăm dò mood mới" : "Khám phá chủ đề/kênh mới";
  }
  if (params.slot === "fresh") return "Video mới vào kho";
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
  if (params.phase === "mood_pivot" || params.phase === "relief_needed" || params.phase === "focus_flow") {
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
  return {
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

export class RecommendationEngine {
  private readonly store: RecoStore;

  constructor(store: RecoStore) {
    this.store = store;
  }

  private buildRuntimeContext(params: {
    userId: string;
    allCatalog: readonly IndexedVideo[];
    recentShownEntries?: readonly IndexedVideo[];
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

    const sessionState = buildSessionState({
      recentEvents,
      recentShownEntries: params.recentShownEntries,
      featuresByKey,
      psychByKey,
      catalogByKey,
      affinities,
      circadianTargetLoad,
      learnVsFunSlider: tastePrefs.learnVsFun,
      isColdStart,
      nowMs: params.nowMs,
    });

    const demoCtx = buildDemographicContext({
      birthDate: profile.birthDate,
      gender: profile.gender,
      tastePrefs,
      eventCount: profile.eventCount,
      nowMs: params.nowMs,
    });

    const weights = resolveEffectiveWeights(demoCtx.priorWeight, sessionState.phase);
    const { pattern: slotPattern, slotMix } = resolveSlotPattern(
      sessionState.phase,
      sessionState.pivotTargetTier,
      tastePrefs.exploreAppetite,
    );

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
      sessionState,
      demoCtx,
      weights,
      slotPattern,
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
        recentShownEntries: params.recentShownEntries,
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

    interface ScoredCandidate {
      entry: IndexedVideo;
      creatorKey: string;
      topicKey: string | null;
      bigTopicKey: string | null;
      psych: VideoPsychologyProfile;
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
      exploitScore: number;
      reliefRankScore: number;
      exploreRankScore: number;
      freshRankScore: number;
      unwatched: boolean;
    }

    const pool: ScoredCandidate[] = [];
    const hasSessionEvents = ctx.sessionState.recentEventCount > 0;
    const hasDecayedAffinities = decayedAffinities.size > 0;

    for (const entry of params.candidates) {
      if (excludeKeys.has(entry.video.key)) continue;

      const compiled =
        ctx.compiledByKey.get(entry.video.key) ?? compileEntryReco(entry, platformStats);
      const psych = compiled.psych;
      const creatorKey = compiled.creatorKey;
      const topicKey = entry.video.primaryTopic;
      const bigTopicKey = entry.video.bigTopic;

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
      if (ctx.sessionState.phase === "relief_needed" || ctx.sessionState.phase === "mood_pivot") {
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
      const freshness = computeFreshness(entry.video, nowMs);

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
        ctx.sessionState.phase === "relief_needed" &&
        !ctx.sessionState.flowLock &&
        psych.cognitiveTier === "high"
      ) {
        satiationPenalty += 0.24 * ctx.sessionState.cognitiveFatigue;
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
        : (stableHashFloat(`${saltBase}:${entry.video.key}`) - 0.5) * 0.038;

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

      // Relief / Palate-Cleanser ranking: strongly prefers low-load light videos matching secondary personal taste + high quality
      const reliefBase = 1 - psych.cognitiveLoad;
      const reliefTierBonus =
        psych.cognitiveTier === "low" ? 0.28 : psych.cognitiveTier === "medium" ? -0.02 : -0.45;
      const slotCoolingPenalty =
        (isCreatorCooled ? 0.42 : 0) +
        (isTopicCooled ? (topicSkipStreak >= 2 ? 0.4 : 0.28) : 0) +
        (isBigTopicCooled ? 0.28 : 0) +
        (isTierCooled ? 0.28 : 0);
      const reliefRankScore =
        0.44 * reliefBase +
        reliefTierBonus +
        0.24 * Math.max(-0.2, longTermScore) +
        0.22 * prior +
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
        jitter,
        exploitScore,
        reliefRankScore,
        exploreRankScore,
        freshRankScore,
        unwatched,
      });
    }

    // Stage 4: Dynamic Waveform Slot-Mixed Diversity Re-Ranking
    const selected: RankedVideoResult[] = [];
    const usedKeys = new Set<string>();

    const recentCreators: string[] = [];
    const recentTopics: Array<string | null> = [];
    const recentBigTopics: Array<string | null> = [];
    const recentTiers: CognitiveTier[] = [];
    const recentPlatforms: Platform[] = [];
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
    }

    const targetCount = Math.min(params.limit, pool.length);

    for (let pos = 0; pos < targetCount; pos += 1) {
      const slot = ctx.slotPattern[pos % ctx.slotPattern.length] ?? "exploit";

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
      const consecutiveHighLoad =
        !ctx.sessionState.flowLock &&
        last3Tiers.length === 3 &&
        last3Tiers.every((t) => t === "high");
      const last4Platforms = recentPlatforms.slice(-4);
      const platformFatigued =
        last4Platforms.length === 4 && last4Platforms.every((p) => p === last4Platforms[0])
          ? last4Platforms[0]
          : null;

      let best: ScoredCandidate | null = null;
      let bestAdjusted = -Infinity;

      const pickFrom = (enforceHardDiversity: boolean) => {
        for (const cand of pool) {
          if (usedKeys.has(cand.entry.video.key)) continue;

          if (enforceHardDiversity) {
            if (last4Creators.has(cand.creatorKey)) continue;
            if (topicBlocked && cand.topicKey === topicBlocked) continue;
          }

          let base =
            slot === "relief"
              ? cand.reliefRankScore
              : slot === "explore"
                ? cand.exploreRankScore
                : slot === "fresh"
                  ? cand.freshRankScore
                  : cand.exploitScore;

          if (last4Creators.has(cand.creatorKey)) base -= 0.4;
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

      selected.push({
        entry: chosen.entry,
        breakdown: {
          total: Number(chosen.exploitScore.toFixed(4)),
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
          reason: buildReasonLabel({
            slot,
            phase: ctx.sessionState.phase,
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

  inspectUser(params: {
    userId: string;
    catalog: readonly IndexedVideo[];
    topLimit?: number;
    eventLimit?: number;
    nowMs?: number;
  }): InspectProfileSnapshot {
    const nowMs = params.nowMs ?? Date.now();
    const requestedEventLimit = params.eventLimit ?? 25;
    const ctx = this.buildRuntimeContext({
      userId: params.userId,
      allCatalog: params.catalog,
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
      formulaVersion: FORMULA_VERSION,
      weights: ctx.weights,
      slotMix: ctx.slotMix,
      psychology: {
        phase: ctx.sessionState.phase,
        phaseLabel: PHASE_LABELS_VI[ctx.sessionState.phase],
        phaseReasonVi: ctx.sessionState.phaseReasonVi,
        cognitiveFatigue: ctx.sessionState.cognitiveFatigue,
        targetCognitiveLoad: ctx.sessionState.targetCognitiveLoad,
        inTasteSkipCount: ctx.sessionState.inTasteSkipCount,
        recentSkipCount: ctx.sessionState.recentSkipCount,
        flowLock: ctx.sessionState.flowLock,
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
        if (ev.watchRatio >= 0.7) highLoadCompleted += 1;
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
              watchEvents.filter((ev) => ev.watchRatio >= 0.85).length / watchEvents.length
            ).toFixed(2),
          )
        : null;
    const skipRate =
      watchEvents.length > 0
        ? Number(
            (
              watchEvents.filter((ev) => ev.reward <= -0.45).length / watchEvents.length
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
