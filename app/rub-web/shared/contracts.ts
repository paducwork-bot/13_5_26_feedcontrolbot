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

export const learningModeSchema = z
  .enum(["chill", "balanced", "focus", "auto"])
  .transform((value): "chill" | "balanced" | "focus" => (value === "auto" ? "balanced" : value));
export type LearningMode = z.infer<typeof learningModeSchema>;

export const learningModeSourceSchema = z.enum(["auto", "user_nudge"]);
export type LearningModeSource = z.infer<typeof learningModeSourceSchema>;

export const focusLanguageSchema = z.enum(["en", "zh"]);
export type FocusLanguage = z.infer<typeof focusLanguageSchema>;

export const rubFeatureFlagsSchema = z.object({
  focusV4Enabled: z.boolean().default(true),
  midVideoCheckEnabled: z.boolean().default(true),
  recallPairEnabled: z.boolean().default(true),
  deepPracticeEnabled: z.boolean().default(false),
  examBankEnabled: z.boolean().default(false),
});
export type RubFeatureFlags = z.infer<typeof rubFeatureFlagsSchema>;

export const exerciseSurfaceSchema = z.enum([
  "mid_video_check",
  "post_video_recall",
  "deep_practice",
]);
export type ExerciseSurface = z.infer<typeof exerciseSurfaceSchema>;

export const exerciseKindSchema = z.enum([
  "cloze",
  "pattern_cloze",
  "listening_check",
  "chunk_order",
  "mid_video_check",
]);
export type ExerciseKind = z.infer<typeof exerciseKindSchema>;

export const videoArchetypeSchema = z.enum([
  "pure_study",
  "stealth_learning",
  "motivation_bridge",
  "pure_relief",
  "micro_exercise",
]);
export type VideoArchetype = z.infer<typeof videoArchetypeSchema>;

export const feedDurationTierSchema = z.enum(["all", "long", "short"]);
export type FeedDurationTier = z.infer<typeof feedDurationTierSchema>;

export const learningBadgeSchema = z.object({
  language: z.enum(["en", "zh"]),
  bandCode: z.string().min(1).max(16),
  archetype: videoArchetypeSchema,
  matchedReviewCount: z.number().int().nonnegative().default(0),
  durationMinutes: z.number().int().nonnegative().nullable().default(null),
  badgeVi: z.string().min(1).max(80),
});
export type LearningBadge = z.infer<typeof learningBadgeSchema>;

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
  decisionId: z.string().uuid().optional(),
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
  learningBadge: learningBadgeSchema.nullable().optional(),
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
  durationTier: feedDurationTierSchema.optional(),
  learningMode: learningModeSchema.optional(),
  focusLanguage: focusLanguageSchema.optional(),
  q: z.string().trim().min(1).max(120).optional(),
  sort: sortModeSchema.default("recommended"),
  seed: z.coerce.number().int().min(1).max(2147483647).optional(),
  cursor: z.coerce.number().int().min(0).max(100000).default(0),
  limit: z.coerce.number().int().min(1).max(30).default(12),
  sessionId: z.string().trim().min(1).max(80).optional(),
  exclude: z.string().trim().max(12000).optional(),
  includeExercises: z
    .union([z.boolean(), z.enum(["1", "0", "true", "false"])])
    .transform((v) => v === true || v === "1" || v === "true")
    .default(false),
});
export type FeedQuery = z.infer<typeof feedQuerySchema>;

export const feedNextRequestSchema = z.object({
  topic: z.string().trim().min(1).max(120).optional(),
  platform: platformSchema.optional(),
  format: mediaFormatFilterSchema.optional(),
  durationTier: feedDurationTierSchema.optional(),
  learningMode: learningModeSchema.optional(),
  focusLanguage: focusLanguageSchema.optional(),
  q: z.string().trim().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(30).default(12),
  sessionId: z.string().trim().min(1).max(80).optional(),
  excludeKeys: z.array(videoKeySchema).max(600).default([]),
  recentKeys: z.array(videoKeySchema).max(20).default([]),
  previousDecisionId: z.string().uuid().optional(),
  planOffset: z.number().int().min(0).max(1_000_000).optional(),
  includeExercises: z.boolean().optional(),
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

export const impressionRequestSchema = z.object({
  decisionId: z.string().uuid(),
  videoKey: videoKeySchema,
  sessionId: z.string().trim().min(1).max(80).optional(),
});

export const watchEventRequestSchema = z.object({
  eventId: z.string().trim().min(1).max(100).optional(),
  decisionId: z.string().uuid().optional(),
  videoKey: videoKeySchema,
  sessionId: z.string().trim().min(1).max(80).optional(),
  watchSec: z.number().min(0).max(7200),
  durationSec: z.number().min(0).max(7200).nullable().optional(),
  maxProgress: z.number().min(0).max(1).optional(),
  coveredSec: z.number().min(0).max(7200).optional(),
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
  commentCounts: z.record(z.string(), z.number().int().nonnegative()).optional(),
});
export type UserInteractionsState = z.infer<typeof userInteractionsStateSchema>;

export const commentIdSchema = z.string().uuid();

export const commentAuthorRoleSchema = z.enum(["user", "ai"]);
export type CommentAuthorRole = z.infer<typeof commentAuthorRoleSchema>;

export const commentAiStatusSchema = z.enum(["open", "resolved"]);
export type CommentAiStatus = z.infer<typeof commentAiStatusSchema>;

export const commentSourceSchema = z.enum(["feed", "creator"]);
export type CommentSource = z.infer<typeof commentSourceSchema>;

export const videoCommentSchema = z.object({
  id: commentIdSchema,
  videoKey: videoKeySchema,
  parentId: commentIdSchema.nullable(),
  replyToDisplayName: z.string().min(1).max(120).nullable(),
  userId: z.string().min(1).max(64),
  authorDisplayName: z.string().min(1).max(120),
  authorRole: commentAuthorRoleSchema,
  body: z.string().min(1).max(2000),
  videoTimeSec: z.number().min(0).max(86400).nullable(),
  likeCount: z.number().int().nonnegative(),
  liked: z.boolean(),
  pinned: z.boolean(),
  aiStatus: commentAiStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  canEdit: z.boolean(),
  canDelete: z.boolean(),
});
export type VideoComment = z.infer<typeof videoCommentSchema>;

export const videoCommentThreadSchema = videoCommentSchema.extend({
  replies: z.array(videoCommentSchema),
});
export type VideoCommentThread = z.infer<typeof videoCommentThreadSchema>;

export const videoCommentsQuerySchema = z.object({
  cursor: z.coerce.number().int().min(0).max(100000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export type VideoCommentsQuery = z.infer<typeof videoCommentsQuerySchema>;

export const videoCommentsResponseSchema = z.object({
  videoKey: videoKeySchema,
  totalCount: z.number().int().nonnegative(),
  rootCount: z.number().int().nonnegative(),
  items: z.array(videoCommentThreadSchema),
  nextCursor: z.number().int().nonnegative().nullable(),
});
export type VideoCommentsResponse = z.infer<typeof videoCommentsResponseSchema>;

export const createVideoCommentRequestSchema = z.object({
  body: z.string().trim().min(1, "Vui lòng nhập nội dung bình luận.").max(2000),
  parentId: commentIdSchema.nullable().optional(),
  videoTimeSec: z.number().min(0).max(86400).nullable().optional(),
  source: commentSourceSchema.default("feed"),
});
export type CreateVideoCommentRequest = z.infer<typeof createVideoCommentRequestSchema>;

export const createVideoCommentResponseSchema = z.object({
  comment: videoCommentSchema,
  totalCount: z.number().int().nonnegative(),
  rootCount: z.number().int().nonnegative(),
});
export type CreateVideoCommentResponse = z.infer<typeof createVideoCommentResponseSchema>;

export const updateVideoCommentRequestSchema = z.object({
  body: z.string().trim().min(1, "Vui lòng nhập nội dung bình luận.").max(2000),
});
export type UpdateVideoCommentRequest = z.infer<typeof updateVideoCommentRequestSchema>;

export const updateVideoCommentResponseSchema = z.object({
  comment: videoCommentSchema,
});
export type UpdateVideoCommentResponse = z.infer<typeof updateVideoCommentResponseSchema>;

export const deleteVideoCommentResponseSchema = z.object({
  ok: z.boolean(),
  id: commentIdSchema,
  videoKey: videoKeySchema,
  deletedCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
  rootCount: z.number().int().nonnegative(),
});
export type DeleteVideoCommentResponse = z.infer<typeof deleteVideoCommentResponseSchema>;

export const toggleCommentLikeRequestSchema = z.object({
  value: z.boolean(),
});
export type ToggleCommentLikeRequest = z.infer<typeof toggleCommentLikeRequestSchema>;

export const toggleCommentLikeResponseSchema = z.object({
  ok: z.boolean(),
  id: commentIdSchema,
  liked: z.boolean(),
  likeCount: z.number().int().nonnegative(),
});
export type ToggleCommentLikeResponse = z.infer<typeof toggleCommentLikeResponseSchema>;

export const internalCommentsQuerySchema = z.object({
  status: z.enum(["open", "resolved", "all"]).default("all"),
  userId: userIdSchema.optional(),
  videoKey: videoKeySchema.optional(),
  q: z.string().trim().min(1).max(200).optional(),
  includeAi: z
    .union([z.boolean(), z.enum(["1", "0", "true", "false"])])
    .transform((v) => v === true || v === "1" || v === "true")
    .default(true),
  cursor: z.coerce.number().int().min(0).max(100000).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type InternalCommentsQuery = z.infer<typeof internalCommentsQuerySchema>;

export const internalCommentPatchRequestSchema = z
  .object({
    aiStatus: commentAiStatusSchema.optional(),
    aiNote: z.string().trim().max(4000).nullable().optional(),
    pinned: z.boolean().optional(),
    replyBody: z.string().trim().min(1).max(2000).optional(),
  })
  .refine(
    (v) =>
      v.aiStatus !== undefined ||
      v.aiNote !== undefined ||
      v.pinned !== undefined ||
      v.replyBody !== undefined,
    { message: "At least one update field must be provided" },
  );
export type InternalCommentPatchRequest = z.infer<typeof internalCommentPatchRequestSchema>;

export const eventAckResponseSchema = z.object({
  ok: z.boolean(),
  userId: z.string(),
  reward: z.number(),
  idempotentReplay: z.boolean().optional(),
  focusScore: z.number().min(0).max(100).optional(),
  focusZone: learningModeSchema.optional(),
  focusLanguage: focusLanguageSchema.nullable().optional(),
  exerciseIntensity: z.number().min(0).max(1).optional(),
});
export type EventAckResponse = z.infer<typeof eventAckResponseSchema>;

export const focusAnchorRequestSchema = z
  .object({
    mode: learningModeSchema.optional(),
    targetScore: z.number().min(0).max(100).optional(),
    focusLanguage: focusLanguageSchema.optional(),
    muteMidVideoForSession: z.boolean().optional(),
    resetAnchor: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.mode !== undefined ||
      v.targetScore !== undefined ||
      v.focusLanguage !== undefined ||
      v.muteMidVideoForSession !== undefined ||
      v.resetAnchor !== undefined,
    { message: "At least one focus control field must be provided" },
  );
export type FocusAnchorRequest = z.infer<typeof focusAnchorRequestSchema>;

export const focusAnchorResponseSchema = z.object({
  ok: z.boolean(),
  focusScore: z.number().min(0).max(100),
  focusZone: learningModeSchema,
  activeMode: learningModeSchema,
  activeModeSource: learningModeSourceSchema,
  focusMomentum: z.number(),
  focusLanguage: focusLanguageSchema.nullable(),
  exerciseIntensity: z.number().min(0).max(1),
  midVideoMuted: z.boolean(),
  modeReasonVi: z.string(),
});
export type FocusAnchorResponse = z.infer<typeof focusAnchorResponseSchema>;

export const clozeOptionSchema = z.object({
  id: z.string().min(1).max(16),
  text: z.string().min(1).max(120),
});
export type ClozeOption = z.infer<typeof clozeOptionSchema>;

export const clozeExerciseCardSchema = z.object({
  instanceId: z.string().min(1).max(80),
  exerciseVersion: z.number().int().positive(),
  kind: exerciseKindSchema.default("cloze"),
  surface: exerciseSurfaceSchema.optional(),
  exerciseGroupId: z.string().min(1).max(80).nullable().optional(),
  stepIndex: z.number().int().positive().optional(),
  stepTotal: z.number().int().positive().optional(),
  promptTitleVi: z.string().max(160).nullable().optional(),
  patternLabel: z.string().max(120).nullable().optional(),
  hidePromptTextBeforeAnswer: z.boolean().optional(),
  triggerAtSec: z.number().nonnegative().nullable().optional(),
  language: z.enum(["en", "zh"]),
  bandCode: z.string().min(1).max(16),
  sourceVideoKey: z.string().min(1).max(160),
  sourceVideoTitle: z.string().max(300),
  sourceVideoCreator: z.string().max(160),
  sourceVideoPosterUrl: z.string().nullable(),
  sourceVideoUrl: z.string().nullable(),
  sourceVideoDurationSec: z.number().nullable(),
  cueIndex: z.number().int().nonnegative(),
  cueStartSec: z.number().nonnegative(),
  cueEndSec: z.number().nonnegative(),
  sentenceBefore: z.string(),
  sentenceAfter: z.string(),
  translationVi: z.string().nullable(),
  targetWordHint: z.string().nullable(),
  targetSource: z.enum(["onlydict_srs", "onlydict_lookup", "band_match"]),
  options: z.array(clozeOptionSchema).min(2).max(6),
  chunks: z.array(clozeOptionSchema).min(3).max(6).optional(),
  expiresAt: z.string(),
});
export type ClozeExerciseCard = z.infer<typeof clozeExerciseCardSchema>;

export const feedSlideItemSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("video"),
    id: z.string(),
    video: warehouseVideoSchema,
  }),
  z.object({
    kind: z.literal("exercise"),
    id: z.string(),
    exercise: clozeExerciseCardSchema,
  }),
]);
export type FeedSlideItem = z.infer<typeof feedSlideItemSchema>;

export const EXERCISE_MAX_RESPONSE_MS = 600_000;

export const exerciseAttemptRequestSchema = z.object({
  instanceId: z.string().trim().min(1).max(80),
  submissionId: z.string().trim().min(1).max(100),
  exerciseVersion: z.number().int().positive().default(1),
  selectedOptionId: z.string().trim().min(1).max(16).nullable().optional(),
  selectedOrder: z.array(z.string().trim().min(1).max(16)).max(8).optional(),
  skipped: z.boolean().default(false),
  responseMs: z
    .number()
    .finite()
    .min(0)
    .default(0)
    .transform((value) => Math.min(EXERCISE_MAX_RESPONSE_MS, Math.max(0, Math.trunc(value)))),
});
export type ExerciseAttemptRequest = z.infer<typeof exerciseAttemptRequestSchema>;

export const exerciseAttemptResponseSchema = z.object({
  ok: z.boolean(),
  idempotentReplay: z.boolean().default(false),
  skipped: z.boolean(),
  correct: z.boolean(),
  selectedOptionId: z.string().nullable(),
  correctOptionId: z.string(),
  correctOrder: z.array(z.string()).optional(),
  correctWord: z.string(),
  fullSentence: z.string(),
  translationVi: z.string().nullable(),
  explanationVi: z.string(),
  surface: exerciseSurfaceSchema.optional(),
  cooldownVideos: z.number().int().nonnegative(),
  consecutiveSkips: z.number().int().nonnegative(),
  midVideoMuted: z.boolean().optional(),
  focusScore: z.number().min(0).max(100).optional(),
  focusZone: learningModeSchema.optional(),
  exerciseIntensity: z.number().min(0).max(1).optional(),
  outboxEnqueued: z.boolean().default(false),
  outboxDelivered: z.boolean().default(false),
});
export type ExerciseAttemptResponse = z.infer<typeof exerciseAttemptResponseSchema>;

export const exerciseForVideoRequestSchema = z.object({
  videoKey: videoKeySchema,
  count: z.number().int().min(1).max(2).optional(),
});
export type ExerciseForVideoRequest = z.infer<typeof exerciseForVideoRequestSchema>;

export const exerciseForVideoResponseSchema = z.object({
  ok: z.boolean(),
  exercise: clozeExerciseCardSchema.nullable(),
  exercises: z.array(clozeExerciseCardSchema).optional(),
  reason: z.string().nullable().default(null),
});
export type ExerciseForVideoResponse = z.infer<typeof exerciseForVideoResponseSchema>;

export const exerciseCheckpointsRequestSchema = z.object({
  videoKey: videoKeySchema,
});
export type ExerciseCheckpointsRequest = z.infer<typeof exerciseCheckpointsRequestSchema>;

export const exerciseCheckpointsResponseSchema = z.object({
  ok: z.boolean(),
  checkpoints: z.array(clozeExerciseCardSchema),
  muted: z.boolean().default(false),
  reason: z.string().nullable().default(null),
});
export type ExerciseCheckpointsResponse = z.infer<typeof exerciseCheckpointsResponseSchema>;

export const feedResponseSchema = z.object({
  items: z.array(warehouseVideoSchema),
  slides: z.array(feedSlideItemSchema).optional(),
  exerciseCooldownVideos: z.number().int().nonnegative().optional(),
  activeMode: learningModeSchema.optional(),
  activeModeSource: learningModeSourceSchema.optional(),
  focusMomentum: z.number().optional(),
  focusScore: z.number().min(0).max(100).optional(),
  focusZone: learningModeSchema.optional(),
  focusLanguage: focusLanguageSchema.nullable().optional(),
  availableFocusLanguages: z.array(focusLanguageSchema).optional(),
  exerciseIntensity: z.number().min(0).max(1).optional(),
  midVideoMuted: z.boolean().optional(),
  featureFlags: rubFeatureFlagsSchema.optional(),
  modeReasonVi: z.string().optional(),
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

export const ssoModeSchema = z.enum(["off", "dual", "sso_required"]);
export type SsoMode = z.infer<typeof ssoModeSchema>;

export const authUserSchema = z.object({
  userId: z.string().min(1).max(64),
  displayName: z.string().min(1).max(120),
  description: z.string().max(240),
});
export type AuthUser = z.infer<typeof authUserSchema>;

export const onlydictSessionSummarySchema = z.object({
  authenticated: z.boolean(),
  subjectId: z.string().nullable().default(null),
  email: z.string().nullable().default(null),
  name: z.string().nullable().default(null),
  isLinked: z.boolean().default(false),
  linkedCanonicalUserId: z.string().nullable().default(null),
});
export type OnlyDictSessionSummary = z.infer<typeof onlydictSessionSummarySchema>;

export const authStatusResponseSchema = z.object({
  authRequired: z.boolean(),
  authenticated: z.boolean(),
  isLoopback: z.boolean().optional(),
  accountCount: z.number().int().nonnegative().optional(),
  user: authUserSchema.nullable().optional(),
  authMethod: z
    .enum(["cookie", "header", "onlydict_sso", "dual_same_subject", "loopback", "open", "none"])
    .optional(),
  ssoMode: ssoModeSchema.optional(),
  onlydictPublicUrl: z.string().optional(),
  conflict: z.boolean().optional(),
  conflictMessageVi: z.string().nullable().optional(),
  upstreamUnavailable: z.boolean().optional(),
  canLink: z.boolean().optional(),
  linkCsrfToken: z.string().nullable().optional(),
  rubSession: z
    .object({
      userId: z.string(),
      displayName: z.string(),
    })
    .nullable()
    .optional(),
  onlydictSession: onlydictSessionSummarySchema.nullable().optional(),
});
export type AuthStatusResponse = z.infer<typeof authStatusResponseSchema>;

export const authActionResponseSchema = z.object({
  ok: z.boolean(),
  authenticated: z.boolean(),
  user: authUserSchema.nullable().optional(),
  mobileTicket: z.string().optional(),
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
  "hedonic_drift",
  "study_aversion",
  "confidence_boost",
]);
export type RecoPhase = z.infer<typeof recoPhaseSchema>;

export const recoSlotTypeSchema = z.enum(["exploit", "relief", "explore", "fresh"]);
export type RecoSlotType = z.infer<typeof recoSlotTypeSchema>;

export const profileTastePrefsSchema = z.object({
  learnVsFun: z.number().min(-1).max(1).default(0),
  exploreAppetite: z.number().min(-1).max(1).default(0),
  energyLevel: z.number().min(-1).max(1).default(0),
  showBirthFunCard: z.boolean().default(true),
  learningMode: learningModeSchema.default("balanced"),
  learningModeNudgedAt: z.string().nullable().default(null),
});
export type ProfileTastePrefs = z.infer<typeof profileTastePrefsSchema>;

export const profileTastePrefsPatchSchema = z.object({
  learnVsFun: z.number().min(-1).max(1).optional(),
  exploreAppetite: z.number().min(-1).max(1).optional(),
  energyLevel: z.number().min(-1).max(1).optional(),
  showBirthFunCard: z.boolean().optional(),
  learningMode: learningModeSchema.optional(),
  learningModeNudgedAt: z.string().nullable().optional(),
});
export type ProfileTastePrefsPatch = z.infer<typeof profileTastePrefsPatchSchema>;

export const DEFAULT_PROFILE_TASTE_PREFS: ProfileTastePrefs = profileTastePrefsSchema.parse({});

export const learningLanguageCodeSchema = z.enum(["en", "zh", "ja", "ko", "de", "fr", "es"]);
export type LearningLanguageCode = z.infer<typeof learningLanguageCodeSchema>;

export const skillFocusStateSchema = z.enum(["weak", "average", "strong", "skip"]);
export type SkillFocusState = z.infer<typeof skillFocusStateSchema>;

export const languageSkillMatrixSchema = z.object({
  listening: skillFocusStateSchema.default("average"),
  speaking: skillFocusStateSchema.default("average"),
  reading: skillFocusStateSchema.default("average"),
  writing: skillFocusStateSchema.default("average"),
});
export type LanguageSkillMatrix = z.infer<typeof languageSkillMatrixSchema>;

export const DEFAULT_LANGUAGE_SKILLS: LanguageSkillMatrix = languageSkillMatrixSchema.parse({});

export const userLearningLanguageProfileSchema = z.object({
  code: learningLanguageCodeSchema,
  cert: z.string().trim().min(1).max(32),
  level: z.string().trim().min(1).max(32),
  isPreferred: z.boolean().default(false),
  skills: languageSkillMatrixSchema.default(DEFAULT_LANGUAGE_SKILLS),
  notes: z.string().trim().max(300).default(""),
});
export type UserLearningLanguageProfile = z.infer<typeof userLearningLanguageProfileSchema>;

export const onlydictReviewVocabItemSchema = z.object({
  id: z.string(),
  word: z.string(),
  meaning: z.string().default(""),
  language: z.string().default("en"),
  status: z.enum(["unlearned", "unsure", "favorite", "learned"]).default("unlearned"),
  reviewCount: z.number().int().nonnegative().default(0),
  lastReviewedAt: z.string().nullable().default(null),
  phonetic: z.string().nullable().default(null),
  sentence: z.string().nullable().default(null),
});
export type OnlyDictReviewVocabItem = z.infer<typeof onlydictReviewVocabItemSchema>;

export const onlydictExamRecordSchema = z.object({
  id: z.string(),
  skill: z.string(),
  title: z.string(),
  date: z.string(),
  score: z.string().optional(),
});
export type OnlyDictExamRecord = z.infer<typeof onlydictExamRecordSchema>;

export const onlydictSyncSummarySchema = z.object({
  ssoMode: ssoModeSchema,
  onlydictPublicUrl: z.string(),
  linked: z.boolean(),
  isTemporarySsoProfile: z.boolean().default(false),
  canLinkNow: z.boolean().default(false),
  linkCsrfToken: z.string().nullable().default(null),
  onlydictSessionActive: z.boolean().default(false),
  subjectId: z.string().nullable().default(null),
  externalEmail: z.string().nullable().default(null),
  externalName: z.string().nullable().default(null),
  linkedAt: z.string().nullable().default(null),
  tier: z.string().nullable().default(null),
  tierLabel: z.string().nullable().default(null),
  nativeLanguage: z.string().default("vi"),
  preferredLanguage: z.string().default("en"),
  learningLanguages: z.array(z.string()).default([]),
  streakDays: z.number().int().nonnegative().default(0),
  recentActivityCount: z.number().int().nonnegative().default(0),
  vocabTotal: z.number().int().nonnegative().default(0),
  vocabDueCount: z.number().int().nonnegative().default(0),
  vocabByStatus: z.record(z.string(), z.number().int().nonnegative()).default({}),
  lookupTotal: z.number().int().nonnegative().default(0),
  lookupUniqueWords: z.number().int().nonnegative().default(0),
  topReviewVocab: z.array(onlydictReviewVocabItemSchema).default([]),
  examRecords: z.array(onlydictExamRecordSchema).default([]),
  syncedAt: z.string().nullable().default(null),
  syncError: z.string().nullable().default(null),
  outboxPendingCount: z.number().int().nonnegative().default(0),
});
export type OnlyDictSyncSummary = z.infer<typeof onlydictSyncSummarySchema>;

export const onlydictSyncActionResponseSchema = z.object({
  ok: z.boolean(),
  pulled: z.boolean(),
  pushed: z.boolean().default(false),
  pushError: z.string().nullable().default(null),
  mergedLearningProfiles: z.array(userLearningLanguageProfileSchema).optional(),
  summary: onlydictSyncSummarySchema,
});
export type OnlyDictSyncActionResponse = z.infer<typeof onlydictSyncActionResponseSchema>;

export const onlydictLinkActionResponseSchema = z.object({
  ok: z.boolean(),
  canonicalUserId: z.string(),
  subjectId: z.string(),
  alreadyLinkedToSame: z.boolean().default(false),
  synced: z.boolean().default(false),
  syncError: z.string().nullable().default(null),
  user: authUserSchema,
});
export type OnlyDictLinkActionResponse = z.infer<typeof onlydictLinkActionResponseSchema>;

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
  tastePrefs: profileTastePrefsPatchSchema.optional(),
  learningProfiles: z.array(userLearningLanguageProfileSchema).max(7).optional(),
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
  learningScore: z.number().optional(),
  lambdaEff: z.number().optional(),
  archetype: videoArchetypeSchema.optional(),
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
    learningProfiles: z.array(userLearningLanguageProfileSchema).default([]),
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
      learningMode: learningModeSchema.optional(),
      learningModeSource: learningModeSourceSchema.optional(),
      focusMomentum: z.number().optional(),
      focusScore: z.number().min(0).max(100).optional(),
      focusZone: learningModeSchema.optional(),
      focusLanguage: focusLanguageSchema.nullable().optional(),
      exerciseIntensity: z.number().min(0).max(1).optional(),
      softAnchorScore: z.number().nullable().optional(),
      softAnchorWeight: z.number().optional(),
      modeReasonVi: z.string().optional(),
      scienceNoteVi: z.string().optional(),
      hedonicStreak: z.number().int().nonnegative().optional(),
      studyAversionSkips: z.number().int().nonnegative().optional(),
      deepLearningStreak: z.number().int().nonnegative().optional(),
      motivationBridgeCooldown: z.number().int().nonnegative().optional(),
      confidenceBoostRemaining: z.number().int().nonnegative().optional(),
      effectiveBandShift: z.number().optional(),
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
  onlydictSync: onlydictSyncSummarySchema.nullable().optional(),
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

export const LEARNING_MODE_LABELS: Record<LearningMode, string> = {
  chill: "Thư giãn",
  balanced: "Hòa hợp",
  focus: "Tập trung",
};

export const VIDEO_ARCHETYPE_LABELS_VI: Record<VideoArchetype, string> = {
  pure_study: "Học sâu",
  stealth_learning: "Học lồng giải trí",
  motivation_bridge: "Cầu nối động lực",
  pure_relief: "Xả não nhanh",
  micro_exercise: "Bài tập Cloze",
};

export const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;

export const playbackPreferencesSchema = z.object({
  muted: z.boolean().default(false),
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

export const deleteAccountRequestSchema = z.object({
  confirm: z.literal("DELETE"),
});
export type DeleteAccountRequest = z.infer<typeof deleteAccountRequestSchema>;

export const deleteAccountResponseSchema = z.object({
  ok: z.boolean(),
  deleted: z.boolean(),
  userId: z.string(),
  deletedProfileRow: z.boolean(),
  unlinkedOnlyDict: z.boolean(),
  onlydictAccountUrl: z.string(),
});
export type DeleteAccountResponse = z.infer<typeof deleteAccountResponseSchema>;

export const bootstrapResponseSchema = z.object({
  auth: authStatusResponseSchema,
  topics: topicsResponseSchema.optional(),
  interactions: userInteractionsStateSchema.optional(),
  subtitleSettings: subtitleSettingsSchema.optional(),
  playbackPreferences: playbackPreferencesSchema.optional(),
  systemVolume: systemVolumeStateSchema.optional(),
  learningMode: learningModeSchema.optional(),
  learningModeSource: learningModeSourceSchema.optional(),
  focusScore: z.number().min(0).max(100).optional(),
  focusZone: learningModeSchema.optional(),
  focusLanguage: focusLanguageSchema.nullable().optional(),
  availableFocusLanguages: z.array(focusLanguageSchema).optional(),
  exerciseIntensity: z.number().min(0).max(1).optional(),
  midVideoMuted: z.boolean().optional(),
  featureFlags: rubFeatureFlagsSchema.optional(),
  modeReasonVi: z.string().optional(),
  feed: feedResponseSchema.optional(),
});
export type BootstrapResponse = z.infer<typeof bootstrapResponseSchema>;
