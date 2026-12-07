import { z } from "zod";
import {
  apiErrorSchema,
  eventAckResponseSchema,
  type FeedNextRequest,
  feedResponseSchema,
  type MediaFormatFilter,
  type Platform,
  type SortMode,
  topicsResponseSchema,
  userInteractionsStateSchema,
  videoDetailsSchema,
  warehouseVideoSchema,
  type WatchEventRequest,
} from "../../shared/contracts";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function request(path: string, options: RequestInit = {}) {
  const response = await fetch(`/api${path}`, {
    ...options,
    credentials: "same-origin",
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
    signal: options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(15000)])
      : AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    if (response.status === 401 && typeof window !== "undefined" && !path.startsWith("/auth/")) {
      window.dispatchEvent(new CustomEvent("rub:unauthorized"));
    }
    const parsed = apiErrorSchema.safeParse(await response.json().catch(() => null));
    throw new ApiError(
      parsed.success
        ? parsed.data.error.message
        : "Không thể tải dữ liệu từ kho video. Vui lòng thử lại.",
      response.status,
    );
  }
  return response.status === 204 ? null : response.json();
}

export interface FeedRequestParams {
  topic?: string;
  platform?: Platform;
  format?: MediaFormatFilter;
  q?: string;
  sort?: SortMode;
  seed?: number | null;
  cursor?: number;
  limit?: number;
  sessionId?: string;
}

const byKeysResponseSchema = z.object({
  items: z.array(warehouseVideoSchema),
});

const authStatusResponseSchema = z.object({
  authRequired: z.boolean(),
  authenticated: z.boolean(),
});

const authActionResponseSchema = z.object({
  ok: z.boolean(),
  authenticated: z.boolean(),
});

export const api = {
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

  async logout() {
    return authActionResponseSchema.parse(
      await request("/auth/logout", {
        method: "POST",
        body: JSON.stringify({}),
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
    if (params.q) search.set("q", params.q);
    if (params.sort) search.set("sort", params.sort);
    if (params.seed) search.set("seed", String(params.seed));
    if (params.sessionId) search.set("sessionId", params.sessionId);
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

  async videosByKeys(keys: readonly string[], signal?: AbortSignal) {
    if (keys.length === 0) return [];
    const search = new URLSearchParams({ keys: keys.join(",") });
    const parsed = byKeysResponseSchema.parse(
      await request(`/v1/videos/by-keys?${search.toString()}`, { signal }),
    );
    return parsed.items;
  },

  async videoDetails(platform: Platform, postId: string, signal?: AbortSignal) {
    return videoDetailsSchema.parse(
      await request(
        `/v1/videos/${encodeURIComponent(platform)}/${encodeURIComponent(postId)}/details`,
        { signal },
      ),
    );
  },
};
