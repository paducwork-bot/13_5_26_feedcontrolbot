import type { Platform, WarehouseVideo } from "../shared/contracts.js";
import {
  affinityKey,
  decayScore,
  type FeatureAxis,
  type RecoStore,
  type StoredAffinity,
  type StoredEvent,
  type StoredInteraction,
  type VideoFeatureItem,
} from "./reco-store.js";
import type { IndexedVideo } from "./warehouse.js";

export type RecoSlotType = "exploit" | "explore" | "fresh";

export interface ScoreBreakdown {
  total: number;
  session: number;
  longTerm: number;
  prior: number;
  freshness: number;
  explore: number;
  seenPenalty: number;
  jitter: number;
  slot: RecoSlotType;
  reason: string;
}

export interface RankedVideoResult {
  entry: IndexedVideo;
  breakdown: ScoreBreakdown;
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
  weights: typeof FORMULA_WEIGHTS;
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

export const FORMULA_VERSION = "rub-reco-v1";

export const FORMULA_WEIGHTS = {
  session: 0.35,
  longTerm: 0.3,
  prior: 0.18,
  freshness: 0.09,
  explore: 0.08,
} as const;

const AXIS_WEIGHTS: Record<FeatureAxis, number> = {
  creator: 0.26,
  primary_topic: 0.26,
  big_topic: 0.1,
  label: 0.1,
  keyword: 0.14,
  language: 0.05,
  audio_type: 0.04,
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

  // Prioritize hashtags first
  for (const match of combined.matchAll(/#([\p{L}\p{N}_-]{2,28})/gu)) {
    const tag = match[1]?.trim();
    if (!tag || STOPWORDS.has(tag) || /^\d+$/.test(tag) || seen.has(tag)) continue;
    seen.add(tag);
    tokens.push(tag);
    if (tokens.length >= 4) break;
  }

  // Extract Latin/Vietnamese words (length >= 3) and CJK terms (length 2..6)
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
 * Mirrors TikTok's implicit watch signals: quick-skip penalty, completion bonus,
 * and strong replay/loop signal.
 */
export function computeWatchReward(params: {
  watchSec: number;
  durationSec: number | null;
  maxProgress?: number;
  replays?: number;
  liked?: boolean;
  saved?: boolean;
  detailsOpened?: boolean;
}): { watchRatio: number; reward: number } {
  const effDur = Math.max(
    typeof params.durationSec === "number" && Number.isFinite(params.durationSec) && params.durationSec > 0
      ? params.durationSec
      : 15,
    5,
  );
  const rawRatio = Math.max(params.watchSec, 0) / effDur;
  const progressFloor =
    typeof params.maxProgress === "number" && Number.isFinite(params.maxProgress)
      ? clamp(params.maxProgress, 0, 1)
      : 0;
  const watchRatio = clamp(Math.max(rawRatio, progressFloor), 0, 2.5);
  const replays = Math.max(0, Math.floor(params.replays ?? 0));

  let reward = 0;
  const hasPositiveAction = Boolean(params.liked || params.saved || params.detailsOpened);

  if (params.watchSec < 2.0 && watchRatio < 0.15 && !hasPositiveAction) {
    reward = params.watchSec < 1.0 ? -0.65 : -0.55;
  } else if (watchRatio < 0.45) {
    // Smooth ramp from -0.12 (at 0.15) to +0.08 (at 0.45)
    const t = clamp((watchRatio - 0.15) / 0.3, 0, 1);
    reward = -0.12 + t * 0.2;
  } else if (watchRatio < 0.85) {
    // Engaged watch: +0.25 to +0.55
    const t = clamp((watchRatio - 0.45) / 0.4, 0, 1);
    reward = 0.25 + t * 0.3;
  } else {
    // Completed watch
    reward = 0.75;
  }

  const effectiveReplays = Math.max(replays, watchRatio > 1.15 ? watchRatio - 1.0 : 0);
  if (effectiveReplays > 0) {
    reward += Math.min(effectiveReplays * 0.3, 0.45);
  }

  return {
    watchRatio: Number(watchRatio.toFixed(3)),
    reward: Number(clamp(reward, -1.0, 2.0).toFixed(4)),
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
    // Smooth logistic curve mapped to [0, 1]
    engNorm = 1 / (1 + Math.exp(-1.1 * z));
  }

  const aiScore = video.selectionScore ?? video.qualityScore;
  if (aiScore !== null && Number.isFinite(aiScore)) {
    const normalizedAi = clamp(aiScore / 100, 0, 1);
    return 0.78 * normalizedAi + 0.22 * engNorm;
  }

  // Unclassified fallback: blend platform-normalized engagement with neutral prior (0.50)
  // so unclassified videos compete fairly without overpowering A-grade classified videos
  return 0.65 * engNorm + 0.35 * 0.5;
}

function computeFreshness(video: WarehouseVideo, nowMs: number): number {
  const refIso = video.ingestedAt || video.publishedAt;
  const ts = refIso ? Date.parse(refIso) : NaN;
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
    // Quick-skipped videos stay cooled down longer
    return 1.35 * Math.pow(0.5, daysSince / 14);
  }
  if (interaction.saved || interaction.maxWatchRatio >= 0.85) {
    // Completed or saved videos still step back, but recover gently after 7 days
    return 0.95 * Math.pow(0.5, daysSince / 7);
  }
  return 1.1 * Math.pow(0.5, daysSince / 10);
}

interface SessionState {
  weights: Map<string, number>;
  cooledCreators: Set<string>;
  cooledTopics: Set<string>;
  recentEventCount: number;
}

function buildSessionState(
  recentEvents: readonly StoredEvent[],
  featuresByKey: Map<string, VideoFeatureItem[]>,
  nowMs: number,
): SessionState {
  const weights = new Map<string, number>();
  const cooledCreators = new Set<string>();
  const cooledTopics = new Set<string>();

  const sessionEvents = recentEvents.filter((ev) => {
    const ts = Date.parse(ev.createdAt);
    if (!Number.isFinite(ts)) return false;
    return nowMs - ts <= 2 * 60 * 60 * 1000; // last 2 hours
  }).slice(0, 15);

  for (let i = 0; i < sessionEvents.length; i += 1) {
    const ev = sessionEvents[i]!;
    const feats = featuresByKey.get(ev.videoKey);
    if (!feats) continue;

    const ts = Date.parse(ev.createdAt);
    const ageMin = Number.isFinite(ts) ? Math.max(0, (nowMs - ts) / 60_000) : 0;
    const recencyWeight = Math.pow(0.78, i) * Math.pow(0.5, ageMin / 30);

    for (const feat of feats) {
      const k = affinityKey(feat.axis, feat.value);
      weights.set(k, (weights.get(k) ?? 0) + ev.reward * recencyWeight);

      if (i < 5 && ev.eventType === "watch" && ev.reward <= -0.45) {
        if (feat.axis === "creator") cooledCreators.add(feat.value);
        if (feat.axis === "primary_topic") cooledTopics.add(feat.value);
      }
    }
  }

  return {
    weights,
    cooledCreators,
    cooledTopics,
    recentEventCount: sessionEvents.length,
  };
}

function scoreFeatureVector(
  features: readonly VideoFeatureItem[],
  lookupScore: (axis: FeatureAxis, value: string) => number | null,
): number {
  const byAxis = new Map<FeatureAxis, number[]>();
  for (const feat of features) {
    const s = lookupScore(feat.axis, feat.value);
    if (s === null) continue;
    const arr = byAxis.get(feat.axis);
    if (arr) arr.push(s);
    else byAxis.set(feat.axis, [s]);
  }

  let weightedSum = 0;
  let presentWeight = 0;

  for (const [axis, values] of byAxis.entries()) {
    const axisWeight = AXIS_WEIGHTS[axis] ?? 0;
    if (axisWeight <= 0 || values.length === 0) continue;
    const avg = values.reduce((acc, n) => acc + n, 0) / values.length;
    weightedSum += axisWeight * Math.tanh(avg);
    presentWeight += axisWeight;
  }

  if (presentWeight <= 0) return 0;
  // Dynamic re-normalization with soft confidence damping when only very few axes exist
  const normalized = weightedSum / presentWeight;
  const coverageFactor = Math.min(1, presentWeight / 0.35);
  return normalized * coverageFactor;
}

function stableHashFloat(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

function resolveSlotType(index: number): RecoSlotType {
  const mod = index % 10;
  if (mod === 3 || mod === 6) return "explore";
  if (mod === 9) return "fresh";
  return "exploit";
}

function buildReasonLabel(params: {
  slot: RecoSlotType;
  session: number;
  longTerm: number;
  prior: number;
  freshness: number;
  explore: number;
  seenPenalty: number;
  isColdStart: boolean;
}): string {
  if (params.seenPenalty > 0.25) return "Quay vòng video cũ";
  if (params.slot === "explore") return "Khám phá chủ đề/kênh mới";
  if (params.slot === "fresh") return "Video mới vào kho";
  if (params.isColdStart) return "Top chất lượng khởi đầu";
  if (params.session >= 0.22 && params.session >= params.longTerm) {
    return "Khớp mood đang lướt";
  }
  if (params.longTerm >= 0.18) {
    return "Hợp gu dài hạn";
  }
  if (params.prior >= 0.72) {
    return "Điểm chất lượng cao";
  }
  return "Đề xuất cân bằng";
}

export class RecommendationEngine {
  private readonly store: RecoStore;

  constructor(store: RecoStore) {
    this.store = store;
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
  }): RankedVideoResult[] {
    const nowMs = params.nowMs ?? Date.now();
    const allCatalog = params.allCatalog ?? params.candidates;
    const excludeKeys = params.excludeKeys ?? new Set<string>();
    const interactions = this.store.getAllInteractionsMap(params.userId);
    const affinities = this.store.getAffinityMap(params.userId);
    const recentEvents = this.store.getRecentEvents(params.userId, 25);

    const featuresByKey = new Map<string, VideoFeatureItem[]>();
    for (const entry of allCatalog) {
      featuresByKey.set(entry.video.key, extractVideoFeatures(entry));
    }

    const platformStats = computePlatformStats(allCatalog);
    const sessionState = buildSessionState(recentEvents, featuresByKey, nowMs);
    const isColdStart = recentEvents.length < 3;
    const windowBucket = Math.floor(nowMs / (15 * 60 * 1000)); // shifts gently every 15m
    const saltBase = params.sessionSalt || `${params.userId}:${windowBucket}`;

    interface ScoredCandidate {
      entry: IndexedVideo;
      creatorKey: string;
      topicKey: string | null;
      session: number;
      longTerm: number;
      prior: number;
      freshness: number;
      explore: number;
      seenPenalty: number;
      jitter: number;
      exploitScore: number;
      exploreRankScore: number;
      freshRankScore: number;
      unwatched: boolean;
    }

    const pool: ScoredCandidate[] = [];

    for (const entry of params.candidates) {
      if (excludeKeys.has(entry.video.key)) continue;

      const feats = featuresByKey.get(entry.video.key) ?? extractVideoFeatures(entry);
      const creatorFeat = feats.find((f) => f.axis === "creator");
      const creatorKey = creatorFeat?.value ?? `${entry.video.platform}:unknown`;
      const topicKey = entry.video.primaryTopic;

      // 1. Short-term session score
      let sessionScore = 0;
      if (sessionState.recentEventCount > 0) {
        sessionScore = scoreFeatureVector(feats, (axis, value) => {
          const val = sessionState.weights.get(affinityKey(axis, value));
          return val !== undefined ? val : null;
        });
        if (sessionState.cooledCreators.has(creatorKey)) sessionScore -= 0.35;
        if (topicKey && sessionState.cooledTopics.has(topicKey)) sessionScore -= 0.2;
        sessionScore = clamp(sessionScore, -1, 1);
      }

      // 2. Long-term decayed affinity score
      const longTermScore =
        affinities.size > 0
          ? clamp(
              scoreFeatureVector(feats, (axis, value) => {
                const aff = affinities.get(affinityKey(axis, value));
                if (!aff) return null;
                return decayScore(aff.score, aff.updatedAt, nowMs);
              }),
              -1,
              1,
            )
          : 0;

      // 3. Prior quality & platform-normalized engagement
      const prior = computePriorQuality(entry.video, platformStats);

      // 4. Freshness
      const freshness = computeFreshness(entry.video, nowMs);

      // 5. UCB-inspired exploration bonus for under-exposed creators/topics
      const creatorExp = affinities.get(affinityKey("creator", creatorKey))?.exposureCount ?? 0;
      const topicExp = topicKey
        ? affinities.get(affinityKey("primary_topic", topicKey))?.exposureCount ?? 0
        : 0;
      const explore = 1 / Math.sqrt(1 + creatorExp + 0.5 * topicExp);

      // 6. Seen cooldown penalty
      const interaction = interactions.get(entry.video.key);
      const seenPenalty = computeSeenPenalty(interaction, nowMs);
      const unwatched = !interaction || interaction.watchCount === 0;

      // 7. Gentle jitter so repeated opens don't freeze in identical order
      const jitter = params.deterministic
        ? 0
        : (stableHashFloat(`${saltBase}:${entry.video.key}`) - 0.5) * 0.06;

      const exploitScore =
        FORMULA_WEIGHTS.session * sessionScore +
        FORMULA_WEIGHTS.longTerm * longTermScore +
        FORMULA_WEIGHTS.prior * prior +
        FORMULA_WEIGHTS.freshness * freshness +
        FORMULA_WEIGHTS.explore * explore +
        jitter -
        seenPenalty;

      const exploreRankScore =
        0.45 * explore +
        0.35 * prior +
        0.2 * clamp(exploitScore, -1, 1) +
        (unwatched ? 0.15 : -0.45) +
        jitter;

      const freshRankScore =
        0.55 * freshness +
        0.3 * prior +
        0.15 * clamp(exploitScore, -1, 1) +
        (unwatched ? 0.15 : -0.45) +
        jitter;

      pool.push({
        entry,
        creatorKey,
        topicKey,
        session: sessionScore,
        longTerm: longTermScore,
        prior,
        freshness,
        explore,
        seenPenalty,
        jitter,
        exploitScore,
        exploreRankScore,
        freshRankScore,
        unwatched,
      });
    }

    // Stage 4: Slot-mixed diversity re-ranking
    const selected: RankedVideoResult[] = [];
    const usedKeys = new Set<string>();

    // Seed sliding window with recently shown slides from the client session
    const recentCreators: string[] = [];
    const recentTopics: Array<string | null> = [];
    const recentPlatforms: Platform[] = [];
    for (const prev of params.recentShownEntries ?? []) {
      const slug = (prev.video.accountHandle || prev.video.creator || "unknown")
        .trim()
        .replace(/^@+/, "")
        .toLowerCase();
      recentCreators.push(`${prev.video.platform}:${slug}`);
      recentTopics.push(prev.video.primaryTopic);
      recentPlatforms.push(prev.video.platform);
    }

    const targetCount = Math.min(params.limit, pool.length);

    for (let pos = 0; pos < targetCount; pos += 1) {
      const slot = resolveSlotType(pos);

      const last4Creators = new Set(recentCreators.slice(-4));
      const last2Topics = recentTopics.slice(-2);
      const topicBlocked =
        last2Topics.length === 2 &&
        last2Topics[0] !== null &&
        last2Topics[0] === last2Topics[1]
          ? last2Topics[0]
          : null;
      const lastTopic = recentTopics.length > 0 ? recentTopics[recentTopics.length - 1] : null;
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
            slot === "explore"
              ? cand.exploreRankScore
              : slot === "fresh"
                ? cand.freshRankScore
                : cand.exploitScore;

          // Soft diversity nudges
          if (last4Creators.has(cand.creatorKey)) base -= 0.4;
          if (lastTopic && cand.topicKey === lastTopic) base -= 0.12;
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
      recentPlatforms.push(chosen.entry.video.platform);

      selected.push({
        entry: chosen.entry,
        breakdown: {
          total: Number(chosen.exploitScore.toFixed(4)),
          session: Number(chosen.session.toFixed(4)),
          longTerm: Number(chosen.longTerm.toFixed(4)),
          prior: Number(chosen.prior.toFixed(4)),
          freshness: Number(chosen.freshness.toFixed(4)),
          explore: Number(chosen.explore.toFixed(4)),
          seenPenalty: Number(chosen.seenPenalty.toFixed(4)),
          jitter: Number(chosen.jitter.toFixed(4)),
          slot,
          reason: buildReasonLabel({
            slot,
            session: chosen.session,
            longTerm: chosen.longTerm,
            prior: chosen.prior,
            freshness: chosen.freshness,
            explore: chosen.explore,
            seenPenalty: chosen.seenPenalty,
            isColdStart,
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
    const byKey = new Map<string, IndexedVideo>();
    const featuresByKey = new Map<string, VideoFeatureItem[]>();
    for (const entry of params.catalog) {
      byKey.set(entry.video.key, entry);
      featuresByKey.set(entry.video.key, extractVideoFeatures(entry));
    }

    const recentEvents = this.store.getRecentEvents(params.userId, params.eventLimit ?? 25);
    const sessionState = buildSessionState(recentEvents, featuresByKey, nowMs);
    const affinities = this.store.getAffinityMap(params.userId);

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

    for (const aff of affinities.values()) {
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
      for (const [key, val] of sessionState.weights.entries()) {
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
    });

    return {
      formulaVersion: FORMULA_VERSION,
      weights: FORMULA_WEIGHTS,
      userId: params.userId,
      sessionMood: {
        eventCount: sessionState.recentEventCount,
        topCreators: extractSessionTop("creator"),
        topTopics: extractSessionTop("primary_topic"),
        topKeywords: extractSessionTop("keyword"),
        cooledCreators: [...sessionState.cooledCreators],
        cooledTopics: [...sessionState.cooledTopics],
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
      recentEvents: recentEvents.map((ev) => {
        const entry = byKey.get(ev.videoKey);
        return {
          ...ev,
          title: entry?.video.title ?? null,
          creator: entry?.video.creator ?? null,
          primaryTopicLabel: entry?.video.primaryTopicLabel ?? null,
        };
      }),
    };
  }
}
