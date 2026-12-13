import { z } from "zod";
import { subtitleSettingsSchema } from "./subtitle-contracts.js";

export * from "./subtitle-contracts.js";

export const platformSchema = z.enum(["tiktok", "douyin", "youtube", "bilibili"]);
export type Platform = z.infer<typeof platformSchema>;

export const postIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export const orientationSchema = z.enum(["landscape", "portrait"]);
export type Orientation = z.infer<typeof orientationSchema>;

export const sortModeSchema = z.enum(["recommended", "newest", "popular", "random"]);
export type SortMode = z.infer<typeof sortModeSchema>;

export const mediaKindSchema = z.enum([
  "video",
  "photo",
  "photo_carousel",
  "live_photo",
  "live_photo_carousel",
]);
export type MediaKind = z.infer<typeof mediaKindSchema>;

export const mediaFormatFilterSchema = z.enum(["video", "photo", "live_photo"]);
export type MediaFormatFilter = z.infer<typeof mediaFormatFilterSchema>;

export const mediaSlideSchema = z.object({
  index: z.number().int().nonnegative(),
  kind: z.enum(["image", "live_photo", "video"]),
  imageUrl: z.string().nullable(),
  videoUrl: z.string().nullable(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  durationSec: z.number().nonnegative().nullable(),
});
export type MediaSlide = z.infer<typeof mediaSlideSchema>;

export const subtitleTrackSchema = z.object({
  index: z.number().int().nonnegative(),
  lang: z.string().min(1).max(32),
  label: z.string().min(1).max(80),
  url: z.string().min(1),
  timelineUrl: z.string().min(1).optional(),
});
export type SubtitleTrack = z.infer<typeof subtitleTrackSchema>;

export const warehouseVideoSchema = z.object({
  key: z.string().min(1).max(160),
  platform: platformSchema,
  postId: postIdSchema,
  mediaKind: mediaKindSchema,
  orientation: orientationSchema,
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  durationSec: z.number().nonnegative().nullable(),
  title: z.string().min(1).max(400),
  creator: z.string().min(1).max(160),
  creatorId: z.string().min(1).max(200),
  accountHandle: z.string().nullable(),
  profileUrl: z.string().nullable(),
  postUrl: z.string().nullable(),
  primaryTopic: z.string().nullable(),
  primaryTopicLabel: z.string().nullable(),
  bigTopic: z.string().nullable(),
  bigTopicLabel: z.string().nullable(),
  labels: z.array(z.string()),
  videoLanguage: z.string().nullable(),
  qualityGrade: z.string().nullable(),
  qualityScore: z.number().nullable(),
  selectionScore: z.number().nullable(),
  views: z.number().int().nonnegative().nullable(),
  likes: z.number().int().nonnegative().nullable(),
  saves: z.number().int().nonnegative().nullable(),
  comments: z.number().int().nonnegative().nullable(),
  summaryVi: z.string().nullable(),
  publishedAt: z.string().nullable(),
  ingestedAt: z.string(),
  videoCodec: z.string().nullable(),
  videoSizeBytes: z.number().int().nonnegative().nullable().optional(),
  videoVersion: z.string().min(1).max(32).nullable().optional(),
  posterVersion: z.string().min(1).max(32).nullable().optional(),
  hasPoster: z.boolean(),
  hasTranscript: z.boolean(),
  videoUrl: z.string().min(1).nullable(),
  hlsUrl: z.string().min(1).nullable().optional(),
  hlsReady: z.boolean().optional(),
  posterUrl: z.string().nullable(),
  audioUrl: z.string().min(1).nullable(),
  slides: z.array(mediaSlideSchema),
  slideCount: z.number().int().nonnegative(),
  hasLivePhoto: z.boolean(),
  hasSubtitlePack: z.boolean().optional(),
  subtitles: z.array(subtitleTrackSchema),
});
export type WarehouseVideo = z.infer<typeof warehouseVideoSchema>;

export const abrWarmRequestSchema = z.object({
  keys: z.array(z.string().min(1).max(160)).min(1).max(12),
});

export const abrWarmResponseSchema = z.object({
  enabled: z.boolean(),
  readyKeys: z.array(z.string()),
  queuedKeys: z.array(z.string()),
  usedBytes: z.number().nonnegative(),
  maxBytes: z.number().nonnegative(),
  entryCount: z.number().int().nonnegative(),
});
export type AbrWarmResponse = z.infer<typeof abrWarmResponseSchema>;

export const videoDetailsSchema = z.object({
  video: warehouseVideoSchema,
  caption: z.string().nullable(),
  summaryVi: z.string().nullable(),
  visualObservation: z.string().nullable(),
  contentStructure: z
    .object({
      hook: z.string().nullable().optional(),
      development: z.string().nullable().optional(),
      close: z.string().nullable().optional(),
    })
    .nullable(),
  qualityReasoningVi: z.string().nullable(),
  qualityDimensions: z.record(z.string(), z.number()).nullable(),
  cautions: z.array(z.string()),
  transcript: z.string().nullable(),
  audioType: z.string().nullable(),
  contentFormat: z.string().nullable(),
  lyricsStatus: z.string().nullable().optional(),
  songTitle: z.string().nullable().optional(),
  songArtist: z.string().nullable().optional(),
});
export type VideoDetails = z.infer<typeof videoDetailsSchema>;

export const topicSummarySchema = z.object({
  id: z.string().min(1).max(120),
  kind: z.enum(["big_topic", "topic", "unclassified"]),
  label: z.string().min(1).max(120),
  count: z.number().int().nonnegative(),
});
export type TopicSummary = z.infer<typeof topicSummarySchema>;

export const topicsResponseSchema = z.object({
  totalVideos: z.number().int().nonnegative(),
  platforms: z.array(
    z.object({
      platform: platformSchema,
      count: z.number().int().nonnegative(),
    }),
  ),
  formats: z.array(
    z.object({
      format: mediaFormatFilterSchema,
      label: z.string().min(1).max(80),
      count: z.number().int().nonnegative(),
    }),
  ),
  topics: z.array(topicSummarySchema),
});
export type TopicsResponse = z.infer<typeof topicsResponseSchema>;

export const videoKeySchema = z
  .string()
  .trim()
  .regex(/^(tiktok|douyin|youtube|bilibili):[A-Za-z0-9_-]{1,128}$/);

export const userIdSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/);

export const feedQuerySchema = z.object({
  topic: z.string().trim().min(1).max(120).optional(),
  platform: platformSchema.optional(),
  format: mediaFormatFilterSchema.optional(),
  q: z.string().trim().min(1).max(120).optional(),
  sort: sortModeSchema.default("recommended"),
  seed: z.coerce.number().int().min(1).max(2147483647).optional(),
  cursor: z.coerce.number().int().min(0).max(100000).default(0),
  limit: z.coerce.number().int().min(1).max(30).default(12),
  sessionId: z.string().trim().min(1).max(80).optional(),
  exclude: z.string().trim().max(12000).optional(),
});
export type FeedQuery = z.infer<typeof feedQuerySchema>;

export const feedNextRequestSchema = z.object({
  topic: z.string().trim().min(1).max(120).optional(),
  platform: platformSchema.optional(),
  format: mediaFormatFilterSchema.optional(),
  q: z.string().trim().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(30).default(12),
  sessionId: z.string().trim().min(1).max(80).optional(),
  excludeKeys: z.array(videoKeySchema).max(600).default([]),
  recentKeys: z.array(videoKeySchema).max(20).default([]),
});
export type FeedNextRequest = z.infer<typeof feedNextRequestSchema>;

export const watchExitDirectionSchema = z.enum(["next", "prev", "exit", "auto_next"]);
export type WatchExitDirection = z.infer<typeof watchExitDirectionSchema>;

export const watchSignalsSchema = z.object({
  dwellSec: z.number().min(0).max(7200).optional(),
  pauseCount: z.number().int().min(0).max(200).optional(),
  pauseSec: z.number().min(0).max(1800).optional(),
  seekBackCount: z.number().int().min(0).max(200).optional(),
  seekForwardCount: z.number().int().min(0).max(200).optional(),
  unmuteCount: z.number().int().min(0).max(100).optional(),
  muteCount: z.number().int().min(0).max(100).optional(),
  volumeUpCount: z.number().int().min(0).max(100).optional(),
  volumeDownCount: z.number().int().min(0).max(100).optional(),
  volumeDelta: z.number().min(-1).max(1).optional(),
  returnedFromNext: z.boolean().optional(),
  exitDirection: watchExitDirectionSchema.optional(),
  fullscreenEntered: z.boolean().optional(),
  slowdownUsed: z.boolean().optional(),
  speedupUsed: z.boolean().optional(),
  subtitleInteractions: z.number().int().min(0).max(200).optional(),
  creatorOpened: z.boolean().optional(),
  carouselSwipes: z.number().int().min(0).max(200).optional(),
  livePhotoHolds: z.number().int().min(0).max(100).optional(),
});
export type WatchMicroSignals = z.infer<typeof watchSignalsSchema>;

export const watchEventRequestSchema = z.object({
  videoKey: videoKeySchema,
  sessionId: z.string().trim().min(1).max(80).optional(),
  watchSec: z.number().min(0).max(7200),
  durationSec: z.number().min(0).max(7200).nullable().optional(),
  maxProgress: z.number().min(0).max(1).optional(),
  replays: z.number().int().min(0).max(100).default(0),
  detailsOpened: z.boolean().optional(),
  signals: watchSignalsSchema.optional(),
});
export type WatchEventRequest = z.infer<typeof watchEventRequestSchema>;

export const viewerEventTypeSchema = z.enum([
  "watch",
  "like",
  "unlike",
  "save",
  "unsave",
  "details",
  "creator_visit",
  "external_open",
]);
export type ViewerEventType = z.infer<typeof viewerEventTypeSchema>;

export const interactionToggleRequestSchema = z.object({
  videoKey: videoKeySchema,
  value: z.boolean(),
  sessionId: z.string().trim().min(1).max(80).optional(),
});
export type InteractionToggleRequest = z.infer<typeof interactionToggleRequestSchema>;

export const detailsEventRequestSchema = z.object({
  videoKey: videoKeySchema,
  sessionId: z.string().trim().min(1).max(80).optional(),
});
export type DetailsEventRequest = z.infer<typeof detailsEventRequestSchema>;

export const userInteractionsStateSchema = z.object({
  userId: z.string().min(1).max(64),
  displayName: z.string().min(1).max(120),
  likedKeys: z.array(z.string()),
  savedKeys: z.array(z.string()),
});
export type UserInteractionsState = z.infer<typeof userInteractionsStateSchema>;

export const eventAckResponseSchema = z.object({
  ok: z.boolean(),
  userId: z.string(),
  reward: z.number(),
});
export type EventAckResponse = z.infer<typeof eventAckResponseSchema>;

export const feedResponseSchema = z.object({
  items: z.array(warehouseVideoSchema),
  total: z.number().int().nonnegative(),
  nextCursor: z.number().int().nonnegative().nullable(),
  sort: sortModeSchema,
  seed: z.number().int().nullable(),
});
export type FeedResponse = z.infer<typeof feedResponseSchema>;

export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

export const authUserSchema = z.object({
  userId: z.string().min(1).max(64),
  displayName: z.string().min(1).max(120),
  description: z.string().max(240),
});
export type AuthUser = z.infer<typeof authUserSchema>;

export const authStatusResponseSchema = z.object({
  authRequired: z.boolean(),
  authenticated: z.boolean(),
  isLoopback: z.boolean().optional(),
  accountCount: z.number().int().nonnegative().optional(),
  user: authUserSchema.nullable().optional(),
});
export type AuthStatusResponse = z.infer<typeof authStatusResponseSchema>;

export const authActionResponseSchema = z.object({
  ok: z.boolean(),
  authenticated: z.boolean(),
  user: authUserSchema.nullable().optional(),
});
export type AuthActionResponse = z.infer<typeof authActionResponseSchema>;

export const creatorSortModeSchema = z.enum(["newest", "popular", "recommended"]);
export type CreatorSortMode = z.infer<typeof creatorSortModeSchema>;

export const creatorQuerySchema = z.object({
  id: z.string().trim().min(1).max(200),
  sort: creatorSortModeSchema.default("newest"),
  format: mediaFormatFilterSchema.optional(),
});
export type CreatorQuery = z.infer<typeof creatorQuerySchema>;

export const creatorTopicSummarySchema = z.object({
  id: z.string(),
  label: z.string(),
  count: z.number().int().nonnegative(),
});

export const creatorAccountSummarySchema = z.object({
  id: z.string().min(1).max(200),
  platform: platformSchema,
  displayName: z.string().min(1).max(160),
  handle: z.string().nullable(),
  profileUrl: z.string().nullable(),
  avatarPosterUrl: z.string().nullable(),
  stats: z.object({
    videoCount: z.number().int().nonnegative(),
    pureVideoCount: z.number().int().nonnegative(),
    photoCount: z.number().int().nonnegative(),
    totalViews: z.number().int().nonnegative().nullable(),
    totalLikes: z.number().int().nonnegative().nullable(),
    avgSelectionScore: z.number().nullable(),
    topGrade: z.string().nullable(),
  }),
  topics: z.array(creatorTopicSummarySchema),
  viewerAffinity: z.object({
    longTermScore: z.number().nullable(),
    sessionScore: z.number().nullable(),
    watchedCount: z.number().int().nonnegative(),
    likedCount: z.number().int().nonnegative(),
    savedCount: z.number().int().nonnegative(),
  }),
});
export type CreatorAccountSummary = z.infer<typeof creatorAccountSummarySchema>;

export const creatorAccountResponseSchema = z.object({
  creator: creatorAccountSummarySchema,
  items: z.array(warehouseVideoSchema),
  total: z.number().int().nonnegative(),
  sort: creatorSortModeSchema,
  format: mediaFormatFilterSchema.nullable(),
});
export type CreatorAccountResponse = z.infer<typeof creatorAccountResponseSchema>;

export const genderSchema = z.enum(["male", "female", "other", "unspecified"]);
export type Gender = z.infer<typeof genderSchema>;

export const timeBucketSchema = z.enum(["morning", "afternoon", "evening", "late_night"]);
export type TimeBucket = z.infer<typeof timeBucketSchema>;

export const cognitiveTierSchema = z.enum(["high", "medium", "low"]);
export type CognitiveTier = z.infer<typeof cognitiveTierSchema>;

export const recoPhaseSchema = z.enum([
  "cold_start",
  "balanced",
  "relief_needed",
  "mood_pivot",
  "focus_flow",
]);
export type RecoPhase = z.infer<typeof recoPhaseSchema>;

export const recoSlotTypeSchema = z.enum(["exploit", "relief", "explore", "fresh"]);
export type RecoSlotType = z.infer<typeof recoSlotTypeSchema>;

export const profileTastePrefsSchema = z.object({
  learnVsFun: z.number().min(-1).max(1).default(0),
  exploreAppetite: z.number().min(-1).max(1).default(0),
  energyLevel: z.number().min(-1).max(1).default(0),
  showBirthFunCard: z.boolean().default(true),
});
export type ProfileTastePrefs = z.infer<typeof profileTastePrefsSchema>;

export const DEFAULT_PROFILE_TASTE_PREFS: ProfileTastePrefs = profileTastePrefsSchema.parse({});

export const profileUpdateRequestSchema = z.object({
  displayName: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(240).optional(),
  birthDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  gender: genderSchema.optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  tastePrefs: profileTastePrefsSchema.partial().optional(),
});
export type ProfileUpdateRequest = z.infer<typeof profileUpdateRequestSchema>;

export const scoreBreakdownSchema = z.object({
  total: z.number(),
  session: z.number(),
  longTerm: z.number(),
  circadian: z.number(),
  pacing: z.number(),
  demoPrior: z.number(),
  prior: z.number(),
  freshness: z.number(),
  explore: z.number(),
  seenPenalty: z.number(),
  satiationPenalty: z.number(),
  jitter: z.number(),
  cognitiveLoad: z.number(),
  cognitiveTier: cognitiveTierSchema,
  slot: recoSlotTypeSchema,
  reason: z.string(),
});

export const profileAffinityItemSchema = z.object({
  value: z.string(),
  label: z.string(),
  creatorId: z.string().nullable().optional(),
  platform: platformSchema.nullable().optional(),
  score: z.number(),
  exposures: z.number().int().nonnegative().optional(),
  positives: z.number().int().nonnegative().optional(),
  negatives: z.number().int().nonnegative().optional(),
});
export type ProfileAffinityItem = z.infer<typeof profileAffinityItemSchema>;

export const personalProfileResponseSchema = z.object({
  profile: z.object({
    userId: z.string(),
    displayName: z.string(),
    description: z.string(),
    birthDate: z.string().nullable(),
    gender: genderSchema,
    timezone: z.string(),
    tastePrefs: profileTastePrefsSchema,
    createdAt: z.string(),
    updatedAt: z.string(),
    watchedVideos: z.number().int().nonnegative(),
    likedCount: z.number().int().nonnegative(),
    savedCount: z.number().int().nonnegative(),
    eventCount: z.number().int().nonnegative(),
    totalWatchSec: z.number().nonnegative(),
    lastEventAt: z.string().nullable(),
  }),
  runtime: z.object({
    stage: z.enum(["cold_start", "warming", "personalized"]),
    stageLabel: z.string(),
    aiSummaryVi: z.string(),
    formulaVersion: z.string(),
    weights: z.object({
      session: z.number(),
      longTerm: z.number(),
      circadian: z.number(),
      pacing: z.number(),
      demoPrior: z.number(),
      prior: z.number(),
      freshness: z.number(),
      explore: z.number(),
    }),
    slotMix: z.object({
      exploit: z.number(),
      relief: z.number(),
      explore: z.number(),
      fresh: z.number(),
    }),
    psychology: z.object({
      phase: recoPhaseSchema,
      phaseLabel: z.string(),
      phaseReasonVi: z.string(),
      cognitiveFatigue: z.number(),
      targetCognitiveLoad: z.number(),
      inTasteSkipCount: z.number().int().nonnegative(),
      recentSkipCount: z.number().int().nonnegative(),
      flowLock: z.boolean(),
      currentTimeBucket: timeBucketSchema,
      currentTimeBucketLabel: z.string(),
      satiatedTopics: z.array(
        z.object({
          value: z.string(),
          label: z.string(),
        }),
      ),
      cooledCognitiveTiers: z.array(cognitiveTierSchema),
    }),
    sessionActive: z.boolean(),
    totalWarehouseVideos: z.number().int().nonnegative(),
    unwatchedRemaining: z.number().int().nonnegative(),
    avgRecentReward: z.number().nullable(),
    completionRate: z.number().nullable(),
    skipRate: z.number().nullable(),
  }),
  demographics: z.object({
    age: z.number().int().nullable(),
    generation: z.string().nullable(),
    lifeStageLabel: z.string().nullable(),
    genderLabel: z.string(),
    priorWeightPct: z.number(),
    priorStatusVi: z.string(),
    birthFunCard: z
      .object({
        zodiacName: z.string(),
        zodiacSymbol: z.string(),
        zodiacElement: z.string(),
        lifePathNumber: z.number().int(),
        lifePathTitle: z.string(),
        stereotypeVi: z.string(),
        realityComparisonVi: z.string(),
        rankingImpactNote: z.string(),
      })
      .nullable(),
  }),
  behavioralTraits: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      score: z.number().min(0).max(100),
      summaryVi: z.string(),
      confidence: z.enum(["low", "medium", "high"]),
    }),
  ),
  circadianProfile: z.array(
    z.object({
      bucket: timeBucketSchema,
      label: z.string(),
      hoursLabel: z.string(),
      isCurrent: z.boolean(),
      exposures: z.number().int().nonnegative(),
      dominantTier: cognitiveTierSchema,
      dominantTierLabel: z.string(),
      topTopics: z.array(profileAffinityItemSchema),
    }),
  ),
  sessionMood: z.object({
    eventCount: z.number().int().nonnegative(),
    topCreators: z.array(profileAffinityItemSchema),
    topTopics: z.array(profileAffinityItemSchema),
    topKeywords: z.array(profileAffinityItemSchema),
    cooledCreators: z.array(
      z.object({
        value: z.string(),
        label: z.string(),
        creatorId: z.string().nullable().optional(),
      }),
    ),
    cooledTopics: z.array(
      z.object({
        value: z.string(),
        label: z.string(),
      }),
    ),
  }),
  longTermAffinities: z.object({
    primary_topic: z.array(profileAffinityItemSchema),
    big_topic: z.array(profileAffinityItemSchema),
    creator: z.array(profileAffinityItemSchema),
    keyword: z.array(profileAffinityItemSchema),
    duration_bucket: z.array(profileAffinityItemSchema),
    language: z.array(profileAffinityItemSchema),
    audio_type: z.array(profileAffinityItemSchema),
    platform: z.array(profileAffinityItemSchema),
  }),
  topNext: z.array(
    z.object({
      rank: z.number().int().positive(),
      videoKey: z.string(),
      title: z.string(),
      creator: z.string(),
      creatorId: z.string(),
      platform: platformSchema,
      mediaKind: mediaKindSchema,
      posterUrl: z.string().nullable(),
      primaryTopic: z.string().nullable(),
      primaryTopicLabel: z.string().nullable(),
      bigTopicLabel: z.string().nullable(),
      durationSec: z.number().nullable(),
      qualityGrade: z.string().nullable(),
      selectionScore: z.number().nullable(),
      breakdown: scoreBreakdownSchema,
    }),
  ),
  recentEvents: z.array(
    z.object({
      id: z.number().int(),
      videoKey: z.string(),
      eventType: viewerEventTypeSchema,
      watchSec: z.number(),
      durationSec: z.number().nullable(),
      watchRatio: z.number(),
      replays: z.number().int(),
      reward: z.number(),
      signals: watchSignalsSchema.nullable().optional(),
      createdAt: z.string(),
      title: z.string().nullable(),
      creator: z.string().nullable(),
      creatorId: z.string().nullable(),
      primaryTopicLabel: z.string().nullable(),
    }),
  ),
});
export type PersonalProfileResponse = z.infer<typeof personalProfileResponseSchema>;

export const PLATFORM_LABELS: Record<Platform, string> = {
  tiktok: "TikTok",
  douyin: "Douyin",
  youtube: "YouTube",
  bilibili: "Bilibili",
};

export const SORT_LABELS: Record<SortMode, string> = {
  recommended: "Đề xuất",
  newest: "Mới nhất",
  popular: "Nổi bật",
  random: "Ngẫu nhiên",
};

export const MEDIA_KIND_LABELS: Record<MediaKind, string> = {
  video: "Video",
  photo: "Ảnh",
  photo_carousel: "Ảnh lướt",
  live_photo: "Ảnh Live",
  live_photo_carousel: "Ảnh Live lướt",
};

export const MEDIA_FORMAT_FILTER_LABELS: Record<MediaFormatFilter, string> = {
  video: "Video",
  photo: "Ảnh lướt",
  live_photo: "Ảnh Live",
};

export const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;

export const playbackPreferencesSchema = z.object({
  muted: z.boolean().default(true),
  volume: z.number().min(0).max(1).default(1),
  playbackRate: z.number().min(0.5).max(3).default(1),
  autoNext: z.boolean().default(false),
  cleanView: z.boolean().default(false),
});
export type PlaybackPreferences = z.infer<typeof playbackPreferencesSchema>;

export const playbackPreferencesPatchSchema = playbackPreferencesSchema.partial();
export type PlaybackPreferencesPatch = z.infer<typeof playbackPreferencesPatchSchema>;

export const DEFAULT_PLAYBACK_PREFERENCES: PlaybackPreferences =
  playbackPreferencesSchema.parse({});

export const SYSTEM_VOLUME_BRIDGE_PORT = 3221;

export const desktopOsSchema = z.enum(["macos", "windows", "linux"]);
export type DesktopOs = z.infer<typeof desktopOsSchema>;

export const systemVolumeSourceSchema = z.enum(["macos", "windows", "linux", "browser"]);
export type SystemVolumeSource = z.infer<typeof systemVolumeSourceSchema>;

export const systemVolumeStateSchema = z.object({
  supported: z.boolean(),
  volume: z.number().min(0).max(1),
  muted: z.boolean(),
  source: systemVolumeSourceSchema,
});
export type SystemVolumeState = z.infer<typeof systemVolumeStateSchema>;

export const systemVolumeUpdateSchema = z
  .object({
    volume: z.number().min(0).max(1).optional(),
    muted: z.boolean().optional(),
  })
  .refine((data) => data.volume !== undefined || data.muted !== undefined, {
    message: "At least one of volume or muted must be provided",
  });
export type SystemVolumeUpdate = z.infer<typeof systemVolumeUpdateSchema>;

export const bootstrapResponseSchema = z.object({
  auth: authStatusResponseSchema,
  topics: topicsResponseSchema.optional(),
  interactions: userInteractionsStateSchema.optional(),
  subtitleSettings: subtitleSettingsSchema.optional(),
  playbackPreferences: playbackPreferencesSchema.optional(),
  feed: feedResponseSchema.optional(),
});
export type BootstrapResponse = z.infer<typeof bootstrapResponseSchema>;
