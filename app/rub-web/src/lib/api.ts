import { z } from "zod";
import { takeBootstrapRequest } from "./bootstrap-request";
import { retryOnTransientError } from "./exercise-pruner";
import {
  abrWarmResponseSchema,
  apiErrorSchema,
  authActionResponseSchema,
  authStatusResponseSchema,
  bootstrapResponseSchema,
  type CommentSource,
  createVideoCommentResponseSchema,
  creatorAccountResponseSchema,
  type CreatorSortMode,
  deleteAccountResponseSchema,
  deleteVideoCommentResponseSchema,
  eventAckResponseSchema,
  type ExerciseAttemptRequest,
  exerciseAttemptResponseSchema,
  exerciseCheckpointsResponseSchema,
  exerciseForVideoResponseSchema,
  type FeedDurationTier,
  type FeedNextRequest,
  feedResponseSchema,
  type FocusAnchorRequest,
  focusAnchorResponseSchema,
  type FocusLanguage,
  type LearningMode,
  type MediaFormatFilter,
  onlydictLinkActionResponseSchema,
  onlydictSyncActionResponseSchema,
  onlydictSyncSummarySchema,
  personalProfileResponseSchema,
  type Platform,
  type PlaybackPreferencesPatch,
  playbackPreferencesSchema,
  type ProfileUpdateRequest,
  type SortMode,
  type SubtitleAlignRequest,
  subtitleAlignResponseSchema,
  type SubtitleLookupRequest,
  subtitleLookupResponseSchema,
  type SubtitleSettingsPatch,
  subtitleSettingsSchema,
  subtitleTimelineResponseSchema,
  type SubtitleTranslateRequest,
  subtitleTranslateResponseSchema,
  type SubtitleTranslateStreamEvent,
  subtitleTranslateStreamEventSchema,
  type SubtitleTranslateStreamRequest,
  systemVolumeStateSchema,
  type SystemVolumeUpdate,
  toggleCommentLikeResponseSchema,
  topicsResponseSchema,
  updateVideoCommentResponseSchema,
  userInteractionsStateSchema,
  videoCommentsResponseSchema,
  videoDetailsSchema,
  warehouseVideoSchema,
  type WatchEventRequest,
} from "../../shared/contracts";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

type ApiRequestInit = RequestInit & { timeoutMs?: number };

async function request(path: string, options: ApiRequestInit = {}) {
  const { timeoutMs = 15000, ...fetchOptions } = options;
  const signal = fetchOptions.keepalive
    ? fetchOptions.signal
    : fetchOptions.signal
      ? AbortSignal.any([fetchOptions.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
  const response = await fetch(`/api${path}`, {
    ...fetchOptions,
    credentials: "same-origin",
    headers: {
      ...(fetchOptions.body ? { "Content-Type": "application/json" } : {}),
      ...fetchOptions.headers,
    },
    ...(signal ? { signal } : {}),
  });
  return readResponse(path, response);
}

async function readResponse(path: string, response: Response) {
  if (!response.ok) {
    const parsed = apiErrorSchema.safeParse(await response.json().catch(() => null));
    const errCode = parsed.success ? parsed.data.error.code : "";
    if (typeof window !== "undefined" && !path.startsWith("/auth/")) {
      if (response.status === 401) {
        window.dispatchEvent(new CustomEvent("rub:unauthorized"));
      } else if (response.status === 409 && errCode === "AUTH_SUBJECT_CONFLICT") {
        window.dispatchEvent(new CustomEvent("rub:auth-conflict"));
      } else if (response.status === 503 && errCode === "AUTH_UPSTREAM_UNAVAILABLE") {
        window.dispatchEvent(new CustomEvent("rub:auth-unavailable"));
      }
    }
    throw new ApiError(
      parsed.success
        ? parsed.data.error.message
        : "Không thể tải dữ liệu từ kho video. Vui lòng thử lại.",
      response.status,
      parsed.success ? parsed.data.error.code : undefined,
    );
  }
  return response.status === 204 ? null : response.json();
}

export interface FeedRequestParams {
  topic?: string;
  platform?: Platform;
  format?: MediaFormatFilter;
  durationTier?: FeedDurationTier;
  learningMode?: LearningMode;
  focusLanguage?: FocusLanguage;
  q?: string;
  sort?: SortMode;
  seed?: number | null;
  cursor?: number;
  limit?: number;
  sessionId?: string;
  includeExercises?: boolean;
}

const byKeysResponseSchema = z.object({
  items: z.array(warehouseVideoSchema),
});

export const api = {
  async bootstrap() {
    return takeBootstrapRequest(async (response) =>
      bootstrapResponseSchema.parse(await readResponse("/bootstrap", response)),
    );
  },

  async authStatus(signal?: AbortSignal) {
    return authStatusResponseSchema.parse(await request("/auth/status", { signal }));
  },

  async login(token: string) {
    return authActionResponseSchema.parse(
      await request("/auth/login", {
        method: "POST",
        body: JSON.stringify({ token }),
      }),
    );
  },

  async loginOnlyDict(email: string, password: string) {
    return authActionResponseSchema.parse(
      await request("/auth/onlydict-login", {
        method: "POST",
        body: JSON.stringify({ email, password }),
      }),
    );
  },

  async logout() {
    return authActionResponseSchema.parse(
      await request("/auth/logout", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
  },

  async deleteAccount() {
    return deleteAccountResponseSchema.parse(
      await request("/account", {
        method: "DELETE",
        body: JSON.stringify({ confirm: "DELETE" }),
      }),
    );
  },

  async linkOnlyDict(csrfToken: string) {
    return onlydictLinkActionResponseSchema.parse(
      await request("/v1/auth/link-onlydict", {
        method: "POST",
        headers: { "X-Rub-Link-Csrf": csrfToken },
        body: JSON.stringify({ csrfToken }),
      }),
    );
  },

  async unlinkOnlyDict() {
    return z
      .object({ ok: z.boolean(), unlinked: z.boolean(), userId: z.string() })
      .parse(
        await request("/v1/auth/unlink-onlydict", {
          method: "POST",
          body: JSON.stringify({}),
        }),
      );
  },

  async getOnlyDictSync(signal?: AbortSignal) {
    return onlydictSyncSummarySchema.parse(await request("/v1/onlydict/sync", { signal }));
  },

  async syncOnlyDict(direction: "pull" | "push" | "both" = "pull") {
    return onlydictSyncActionResponseSchema.parse(
      await request("/v1/onlydict/sync", {
        method: "POST",
        body: JSON.stringify({ direction }),
        timeoutMs: 20000,
      }),
    );
  },

  async topics(signal?: AbortSignal) {
    return topicsResponseSchema.parse(await request("/v1/topics", { signal }));
  },

  async feed(params: FeedRequestParams = {}, signal?: AbortSignal) {
    const search = new URLSearchParams();
    if (params.topic) search.set("topic", params.topic);
    if (params.platform) search.set("platform", params.platform);
    if (params.format) search.set("format", params.format);
    if (params.durationTier && params.durationTier !== "all") {
      search.set("durationTier", params.durationTier);
    }
    if (params.learningMode) search.set("learningMode", params.learningMode);
    if (params.focusLanguage) search.set("focusLanguage", params.focusLanguage);
    if (params.q) search.set("q", params.q);
    if (params.sort) search.set("sort", params.sort);
    if (params.seed) search.set("seed", String(params.seed));
    if (params.sessionId) search.set("sessionId", params.sessionId);
    if (params.includeExercises) search.set("includeExercises", "1");
    search.set("cursor", String(params.cursor ?? 0));
    search.set("limit", String(params.limit ?? 12));
    return feedResponseSchema.parse(await request(`/v1/feed?${search.toString()}`, { signal }));
  },

  async feedNext(payload: FeedNextRequest, signal?: AbortSignal) {
    return feedResponseSchema.parse(
      await request("/v1/feed/next", {
        method: "POST",
        body: JSON.stringify(payload),
        signal,
      }),
    );
  },

  async submitExerciseAttempt(payload: ExerciseAttemptRequest) {
    return retryOnTransientError(
      async () =>
        exerciseAttemptResponseSchema.parse(
          await request("/v1/exercises/attempt", {
            method: "POST",
            body: JSON.stringify(payload),
            timeoutMs: 12000,
          }),
        ),
      {
        maxRetries: 1,
        retryDelayMs: 450,
        shouldRetry: (err) => !(err instanceof ApiError),
      },
    );
  },

  async requestExerciseForVideo(videoKey: string, count?: number) {
    return exerciseForVideoResponseSchema.parse(
      await request("/v1/exercises/for-video", {
        method: "POST",
        body: JSON.stringify({ videoKey, ...(count ? { count } : {}) }),
      }),
    );
  },

  async requestExerciseCheckpoints(videoKey: string, signal?: AbortSignal) {
    return exerciseCheckpointsResponseSchema.parse(
      await request("/v1/exercises/checkpoints", {
        method: "POST",
        body: JSON.stringify({ videoKey }),
        signal,
      }),
    );
  },

  async setFocusAnchor(payload: FocusAnchorRequest) {
    return focusAnchorResponseSchema.parse(
      await request("/v1/profile/focus-anchor", {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    );
  },

  async interactionsState(signal?: AbortSignal) {
    return userInteractionsStateSchema.parse(
      await request("/v1/interactions/state", { signal }),
    );
  },

  async toggleLike(videoKey: string, value: boolean, sessionId?: string) {
    return eventAckResponseSchema.parse(
      await request("/v1/interactions/like", {
        method: "POST",
        body: JSON.stringify({ videoKey, value, sessionId }),
      }),
    );
  },

  async toggleSave(videoKey: string, value: boolean, sessionId?: string) {
    return eventAckResponseSchema.parse(
      await request("/v1/interactions/save", {
        method: "POST",
        body: JSON.stringify({ videoKey, value, sessionId }),
      }),
    );
  },

  async videoComments(
    platform: Platform,
    postId: string,
    params: { cursor?: number; limit?: number } = {},
    signal?: AbortSignal,
  ) {
    const search = new URLSearchParams();
    search.set("cursor", String(params.cursor ?? 0));
    search.set("limit", String(params.limit ?? 30));
    return videoCommentsResponseSchema.parse(
      await request(
        `/v1/videos/${encodeURIComponent(platform)}/${encodeURIComponent(postId)}/comments?${search.toString()}`,
        { signal },
      ),
    );
  },

  async createVideoComment(
    platform: Platform,
    postId: string,
    payload: {
      body: string;
      parentId?: string | null;
      videoTimeSec?: number | null;
      source?: CommentSource;
    },
  ) {
    return createVideoCommentResponseSchema.parse(
      await request(
        `/v1/videos/${encodeURIComponent(platform)}/${encodeURIComponent(postId)}/comments`,
        {
          method: "POST",
          body: JSON.stringify(payload),
        },
      ),
    );
  },

  async updateVideoComment(commentId: string, body: string) {
    return updateVideoCommentResponseSchema.parse(
      await request(`/v1/comments/${encodeURIComponent(commentId)}`, {
        method: "PATCH",
        body: JSON.stringify({ body }),
      }),
    );
  },

  async deleteVideoComment(commentId: string) {
    return deleteVideoCommentResponseSchema.parse(
      await request(`/v1/comments/${encodeURIComponent(commentId)}`, {
        method: "DELETE",
      }),
    );
  },

  async toggleCommentLike(commentId: string, value: boolean) {
    return toggleCommentLikeResponseSchema.parse(
      await request(`/v1/comments/${encodeURIComponent(commentId)}/like`, {
        method: "POST",
        body: JSON.stringify({ value }),
      }),
    );
  },

  async recordImpression(decisionId: string, videoKey: string, sessionId: string) {
    await request("/v1/events/impression", {
      method: "POST",
      body: JSON.stringify({ decisionId, videoKey, sessionId }),
    });
  },

  async recordWatch(payload: WatchEventRequest) {
    return eventAckResponseSchema.parse(
      await request("/v1/events/watch", {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    );
  },

  sendWatchBeacon(payload: WatchEventRequest) {
    try {
      const body = JSON.stringify(payload);
      if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
        const blob = new Blob([body], { type: "application/json" });
        if (navigator.sendBeacon("/api/v1/events/watch", blob)) return;
      }
      void fetch("/api/v1/events/watch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: true,
        credentials: "same-origin",
      });
    } catch {
      // Ignore beacon transport errors on unload
    }
  },

  async recordDetails(videoKey: string, sessionId?: string) {
    return eventAckResponseSchema.parse(
      await request("/v1/events/details", {
        method: "POST",
        body: JSON.stringify({ videoKey, sessionId }),
      }),
    );
  },

  async recordCreatorVisit(videoKey: string, sessionId?: string) {
    return eventAckResponseSchema.parse(
      await request("/v1/events/creator-visit", {
        method: "POST",
        body: JSON.stringify({ videoKey, sessionId }),
      }),
    );
  },

  async recordExternalOpen(videoKey: string, sessionId?: string) {
    return eventAckResponseSchema.parse(
      await request("/v1/events/external-open", {
        method: "POST",
        body: JSON.stringify({ videoKey, sessionId }),
      }),
    );
  },

  async videosByKeys(keys: readonly string[], signal?: AbortSignal) {
    if (keys.length === 0) return [];
    const search = new URLSearchParams({ keys: keys.join(",") });
    const parsed = byKeysResponseSchema.parse(
      await request(`/v1/videos/by-keys?${search.toString()}`, { signal }),
    );
    return parsed.items;
  },

  async warmAbr(keys: readonly string[], signal?: AbortSignal) {
    const clean = keys.slice(0, 12);
    if (clean.length === 0) {
      return {
        enabled: true,
        readyKeys: [],
        queuedKeys: [],
        usedBytes: 0,
        maxBytes: 0,
        entryCount: 0,
      };
    }
    return abrWarmResponseSchema.parse(
      await request("/v1/media/abr/warm", {
        method: "POST",
        body: JSON.stringify({ keys: clean }),
        signal,
      }),
    );
  },

  async videoDetails(platform: Platform, postId: string, signal?: AbortSignal) {
    return videoDetailsSchema.parse(
      await request(
        `/v1/videos/${encodeURIComponent(platform)}/${encodeURIComponent(postId)}/details`,
        { signal },
      ),
    );
  },

  async creatorAccount(
    params: { id: string; sort?: CreatorSortMode; format?: MediaFormatFilter },
    signal?: AbortSignal,
  ) {
    const search = new URLSearchParams({ id: params.id });
    if (params.sort) search.set("sort", params.sort);
    if (params.format) search.set("format", params.format);
    return creatorAccountResponseSchema.parse(
      await request(`/v1/creator?${search.toString()}`, { signal }),
    );
  },

  async personalProfile(signal?: AbortSignal) {
    return personalProfileResponseSchema.parse(await request("/v1/profile/me", { signal }));
  },

  async updatePersonalProfile(patch: ProfileUpdateRequest) {
    return personalProfileResponseSchema.parse(
      await request("/v1/profile/me", {
        method: "PUT",
        body: JSON.stringify(patch),
      }),
    );
  },

  async subtitleSettings(signal?: AbortSignal) {
    return subtitleSettingsSchema.parse(await request("/v1/settings/subtitles", { signal }));
  },

  async updateSubtitleSettings(patch: SubtitleSettingsPatch, options?: { keepalive?: boolean }) {
    return subtitleSettingsSchema.parse(
      await request("/v1/settings/subtitles", {
        method: "PUT",
        body: JSON.stringify(patch),
        keepalive: options?.keepalive,
      }),
    );
  },

  async playbackPreferences(signal?: AbortSignal) {
    return playbackPreferencesSchema.parse(await request("/v1/settings/playback", { signal }));
  },

  async updatePlaybackPreferences(
    patch: PlaybackPreferencesPatch,
    options?: { keepalive?: boolean },
  ) {
    return playbackPreferencesSchema.parse(
      await request("/v1/settings/playback", {
        method: "PUT",
        body: JSON.stringify(patch),
        keepalive: options?.keepalive,
      }),
    );
  },

  async systemVolume(signal?: AbortSignal) {
    return systemVolumeStateSchema.parse(await request("/v1/system/volume", { signal, timeoutMs: 4000 }));
  },

  async setSystemVolume(update: SystemVolumeUpdate) {
    return systemVolumeStateSchema.parse(
      await request("/v1/system/volume", {
        method: "PUT",
        body: JSON.stringify(update),
        timeoutMs: 4000,
      }),
    );
  },

  async subtitleTimeline(
    platform: Platform,
    postId: string,
    trackIndex: number,
    targetLang: string,
    signal?: AbortSignal,
    chunk?: { offset?: number; limit?: number; startSec?: number },
  ) {
    const search = new URLSearchParams({ targetLang });
    if (chunk?.offset !== undefined) search.set("offset", String(chunk.offset));
    if (chunk?.limit !== undefined) search.set("limit", String(chunk.limit));
    if (chunk?.startSec !== undefined) search.set("startSec", chunk.startSec.toFixed(2));
    return subtitleTimelineResponseSchema.parse(
      await request(
        `/v1/media/${encodeURIComponent(platform)}/${encodeURIComponent(postId)}/subtitles/${trackIndex}/timeline?${search.toString()}`,
        { signal, timeoutMs: 25000 },
      ),
    );
  },

  async translateSubtitleLines(payload: SubtitleTranslateRequest, signal?: AbortSignal) {
    return subtitleTranslateResponseSchema.parse(
      await request("/v1/subtitles/translate", {
        method: "POST",
        body: JSON.stringify(payload),
        signal,
        timeoutMs: 45000,
      }),
    );
  },

  async translateSubtitleStream(
    payload: SubtitleTranslateStreamRequest,
    onEvent: (event: SubtitleTranslateStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<{ receivedCount: number }> {
    const combinedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(65000)])
      : AbortSignal.timeout(65000);
    const response = await fetch("/api/v1/subtitles/translate-stream", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/x-ndjson, application/json",
      },
      body: JSON.stringify(payload),
      signal: combinedSignal,
    });
    if (!response.ok) {
      if (response.status === 401 && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("rub:unauthorized"));
      }
      const parsedErr = apiErrorSchema.safeParse(await response.json().catch(() => null));
      throw new ApiError(
        parsedErr.success
          ? parsedErr.data.error.message
          : "Không thể dịch phụ đề lúc này. Vui lòng thử lại.",
        response.status,
        parsedErr.success ? parsedErr.data.error.code : undefined,
      );
    }

    let receivedCount = 0;
    const emitLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      try {
        const parsed = subtitleTranslateStreamEventSchema.safeParse(JSON.parse(trimmed));
        if (parsed.success) {
          receivedCount += 1;
          onEvent(parsed.data);
        }
      } catch {
        // Ignore malformed NDJSON chunk
      }
    };

    if (!response.body) {
      const fullText = await response.text();
      for (const line of fullText.split(/\r?\n/)) {
        emitLine(line);
      }
      return { receivedCount };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          emitLine(line);
          nl = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const line of buffer.split(/\r?\n/)) {
          emitLine(line);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return { receivedCount };
  },

  async alignSubtitleCues(payload: SubtitleAlignRequest, signal?: AbortSignal) {
    return subtitleAlignResponseSchema.parse(
      await request("/v1/subtitles/align", {
        method: "POST",
        body: JSON.stringify(payload),
        signal,
        timeoutMs: 45000,
      }),
    );
  },

  async lookupSubtitleToken(payload: SubtitleLookupRequest, signal?: AbortSignal) {
    return subtitleLookupResponseSchema.parse(
      await request("/v1/subtitles/lookup", {
        method: "POST",
        body: JSON.stringify(payload),
        signal,
      }),
    );
  },
};
