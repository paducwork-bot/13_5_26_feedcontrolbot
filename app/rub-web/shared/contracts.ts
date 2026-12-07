import { z } from "zod";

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
  accountHandle: z.string().nullable(),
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
  hasPoster: z.boolean(),
  hasTranscript: z.boolean(),
  videoUrl: z.string().min(1).nullable(),
  posterUrl: z.string().nullable(),
  audioUrl: z.string().min(1).nullable(),
  slides: z.array(mediaSlideSchema),
  slideCount: z.number().int().nonnegative(),
  hasLivePhoto: z.boolean(),
  subtitles: z.array(subtitleTrackSchema),
});
export type WarehouseVideo = z.infer<typeof warehouseVideoSchema>;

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

export const watchEventRequestSchema = z.object({
  videoKey: videoKeySchema,
  sessionId: z.string().trim().min(1).max(80).optional(),
  watchSec: z.number().min(0).max(7200),
  durationSec: z.number().min(0).max(7200).nullable().optional(),
  maxProgress: z.number().min(0).max(1).optional(),
  replays: z.number().int().min(0).max(100).default(0),
  detailsOpened: z.boolean().optional(),
});
export type WatchEventRequest = z.infer<typeof watchEventRequestSchema>;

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
