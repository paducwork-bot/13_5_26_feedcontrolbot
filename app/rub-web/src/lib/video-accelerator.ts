import type { BootstrapResponse, WarehouseVideo } from "../../shared/contracts";
import { api } from "./api";
import { isSaveDataConnection } from "./preload";

export const SW_HEAD_BLOCK_BYTES = 512 * 1024; // 512 KiB Block 0 (matches rub-media-sw.js v2)
export const SW_BLOCK1_BYTES = 512 * 1024; // 512 KiB Block 1 (fast handoff, zero 2 MiB head-of-line stall)
export const SW_STEADY_BLOCK_BYTES = 1024 * 1024; // 1 MiB aligned steady blocks (Block 2+)
const SHORT_VIDEO_MAX_SEC = 12.0; // Short clips (<=12s) unlock preload once >=50% or >=4s buffered
const NORMAL_VIDEO_HEALTHY_BUFFER_SEC = 5.0; // Normal/long videos unlock sequential preload once >=5s buffered ahead
const HEAD_WARM_SLIDE_START_OFFSET = 2; // active+1 mounts <video preload="auto">; SW sequentially warms heads for active+2..+4
const HEAD_WARM_SLIDE_END_OFFSET = 4; // Prepares 4 upcoming videos total (+1 decoded + +2/+3/+4 first few seconds in RAM)

export function byteOffsetToBlockIndex(offset: number): number {
  if (offset < SW_HEAD_BLOCK_BYTES) return 0;
  if (offset < SW_HEAD_BLOCK_BYTES + SW_BLOCK1_BYTES) return 1;
  return 2 + Math.floor((offset - SW_HEAD_BLOCK_BYTES - SW_BLOCK1_BYTES) / SW_STEADY_BLOCK_BYTES);
}

export function blockByteBounds(
  blockIdx: number,
  totalSize: number,
): { start: number; end: number } {
  let start: number;
  let size: number;
  if (blockIdx === 0) {
    start = 0;
    size = SW_HEAD_BLOCK_BYTES;
  } else if (blockIdx === 1) {
    start = SW_HEAD_BLOCK_BYTES;
    size = SW_BLOCK1_BYTES;
  } else {
    start = SW_HEAD_BLOCK_BYTES + SW_BLOCK1_BYTES + (blockIdx - 2) * SW_STEADY_BLOCK_BYTES;
    size = SW_STEADY_BLOCK_BYTES;
  }
  const rawEnd = start + size - 1;
  const end = totalSize > 0 ? Math.min(totalSize - 1, rawEnd) : rawEnd;
  return { start, end };
}

export function buildVersionedMediaUrl(
  baseUrl: string | null | undefined,
  version: string | null | undefined,
): string | null {
  if (!baseUrl) return null;
  const cleanVer = version?.trim();
  if (!cleanVer) return baseUrl;
  const sep = baseUrl.includes("?") ? "&" : "?";
  return `${baseUrl}${sep}v=${encodeURIComponent(cleanVer)}`;
}

export function buildSwBypassMediaUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  if (/[?&]sw=0(?:&|$)/.test(url)) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}sw=0`;
}

export type VideoQualityMode = "auto" | "1080p" | "540p" | "original";

const QUALITY_STORAGE_KEY = "rub-web-video-quality";
const hlsReadyKeySet = new Set<string>();
const hlsReadyListeners = new Set<() => void>();
let lastAbrWarmSignature = "";
let lastAbrWarmAtMs = 0;
let hlsModulePromise: Promise<typeof import("hls.js/light")> | null = null;

export function loadHlsModule(): Promise<typeof import("hls.js/light")> {
  if (!hlsModulePromise) {
    hlsModulePromise = import("hls.js/light");
  }
  return hlsModulePromise;
}

export function loadVideoQualityMode(): VideoQualityMode {
  if (typeof window === "undefined") return "auto";
  try {
    const raw = window.localStorage.getItem(QUALITY_STORAGE_KEY);
    if (raw === "auto" || raw === "1080p" || raw === "540p" || raw === "original") {
      return raw;
    }
  } catch {
    // Ignore storage access errors
  }
  return "auto";
}

export function saveVideoQualityMode(mode: VideoQualityMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(QUALITY_STORAGE_KEY, mode);
  } catch {
    // Ignore storage access errors
  }
}

export function markHlsReadyKeys(keys: readonly string[]): void {
  let changed = false;
  for (const key of keys) {
    if (key && !hlsReadyKeySet.has(key)) {
      hlsReadyKeySet.add(key);
      changed = true;
    }
  }
  if (changed) {
    for (const fn of hlsReadyListeners) fn();
  }
}

export function subscribeHlsReady(listener: () => void): () => void {
  hlsReadyListeners.add(listener);
  return () => {
    hlsReadyListeners.delete(listener);
  };
}

export function isVideoHlsReady(video: Pick<WarehouseVideo, "key" | "hlsUrl" | "hlsReady">): boolean {
  if (!video.hlsUrl) return false;
  return Boolean(video.hlsReady || hlsReadyKeySet.has(video.key));
}

export function resolveHlsMasterUrl(video: Pick<WarehouseVideo, "hlsUrl" | "videoVersion">): string | null {
  return buildVersionedMediaUrl(video.hlsUrl, video.videoVersion);
}

export function resolveVideoStreamUrl(video: WarehouseVideo): string | null {
  return buildVersionedMediaUrl(video.videoUrl, video.videoVersion);
}

export function resolvePosterImageUrl(video: WarehouseVideo): string | null {
  return buildVersionedMediaUrl(video.posterUrl, video.posterVersion);
}

/**
 * Computes optimal byte budget to pre-warm ONLY the first few seconds of an upcoming
 * feed slide based on its real bitrate and distance from the active slide.
 */
export function computePrefetchTargetBytes(
  video: Pick<WarehouseVideo, "videoSizeBytes" | "durationSec">,
  rankOffset: number,
): number {
  const size = video.videoSizeBytes ?? 0;
  const dur = video.durationSec ?? 0;
  const bytesPerSec = size > 0 && dur > 0 ? size / dur : 250 * 1024; // Default ~2 Mbps estimate

  let desired: number;
  if (rankOffset <= 1) {
    // Next slide (+1): ~6s head (1.5 MiB .. 2.5 MiB)
    desired = Math.max(1536 * 1024, Math.min(2560 * 1024, Math.ceil(bytesPerSec * 6)));
  } else if (rankOffset === 2) {
    // Slide +2: ~5s head (1 MiB .. 2 MiB)
    desired = Math.max(1024 * 1024, Math.min(2048 * 1024, Math.ceil(bytesPerSec * 5)));
  } else if (rankOffset === 3) {
    // Slide +3: ~4s head (768 KiB .. 1.5 MiB)
    desired = Math.max(768 * 1024, Math.min(1536 * 1024, Math.ceil(bytesPerSec * 4)));
  } else {
    // Slide +4+: ~3s head (512 KiB .. 1 MiB)
    desired = Math.max(512 * 1024, Math.min(1024 * 1024, Math.ceil(bytesPerSec * 3)));
  }

  return size > 0 ? Math.min(size, desired) : desired;
}

export interface BufferHealthInput {
  currentTime: number;
  bufferedEnd: number;
  duration: number;
  readyState: number;
  buffering: boolean;
}

/**
 * Determines whether the currently active video has enough smooth playback runway to
 * sequentially preload the next upcoming slides without stalling playback:
 * - Must NOT be buffering and must have future frames decoded (readyState >= 3).
 * - Fully buffered (within 0.35s of end): always healthy.
 * - Short clips (<= 12s): >= 50% buffered (or >= 4s ahead).
 * - Normal & long videos (> 12s): >= 5s buffered ahead (or >= 80% complete).
 */
export function isBufferHealthyForPreload({
  currentTime,
  bufferedEnd,
  duration,
  readyState,
  buffering,
}: BufferHealthInput): boolean {
  if (buffering || readyState < 3) return false;
  const ahead = Math.max(0, bufferedEnd - currentTime);
  if (duration > 0) {
    if (bufferedEnd >= duration - 0.35) {
      return true;
    }
    if (duration <= SHORT_VIDEO_MAX_SEC) {
      return bufferedEnd / duration >= 0.5 || ahead >= 4.0;
    }
    if (bufferedEnd / duration >= 0.8) {
      return true;
    }
  }
  return ahead >= NORMAL_VIDEO_HEALTHY_BUFFER_SEC;
}

let swRegistrationStarted = false;
let pendingActiveMsg: { url: string | null; sizeBytes: number } | null = null;
let pendingMetaItems: Array<{ url: string; sizeBytes: number }> = [];

function getActiveSw(): ServiceWorker | null {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  return navigator.serviceWorker.controller ?? null;
}

function postToSw(message: unknown): boolean {
  const sw = getActiveSw();
  if (!sw) return false;
  try {
    sw.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

function flushPendingSwMessages(): void {
  if (!getActiveSw()) return;
  if (pendingMetaItems.length > 0) {
    const batch = pendingMetaItems;
    pendingMetaItems = [];
    postToSw({ type: "REGISTER_MEDIA_META", items: batch });
  }
  if (pendingActiveMsg) {
    const active = pendingActiveMsg;
    postToSw({ type: "SET_ACTIVE_MEDIA", url: active.url, sizeBytes: active.sizeBytes });
  }
}

export function initVideoAccelerator(): void {
  if (swRegistrationStarted) return;
  if (typeof window === "undefined" || typeof navigator === "undefined") return;
  if (!("serviceWorker" in navigator)) return;
  swRegistrationStarted = true;

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    flushPendingSwMessages();
  });

  window.addEventListener("rub:unauthorized", () => {
    clearAcceleratorMediaCache();
  });

  void navigator.serviceWorker
    .register("/rub-media-sw.js", { scope: "/", updateViaCache: "none" })
    .then(() => {
      flushPendingSwMessages();
    })
    .catch(() => {
      // Non-secure LAN HTTP or private mode: gracefully falls back to direct server 206 streaming
    });
}

export function registerVideosMeta(videos: readonly WarehouseVideo[]): void {
  const items: Array<{ url: string; sizeBytes: number }> = [];
  for (const video of videos) {
    const url = resolveVideoStreamUrl(video);
    if (url && video.videoSizeBytes && video.videoSizeBytes > 0) {
      items.push({ url, sizeBytes: video.videoSizeBytes });
    }
  }
  if (items.length === 0) return;
  if (!postToSw({ type: "REGISTER_MEDIA_META", items })) {
    pendingMetaItems = [...pendingMetaItems.slice(-100), ...items];
  }
}

export function setActiveMediaVideo(video: WarehouseVideo | null | undefined): void {
  const url = video ? resolveVideoStreamUrl(video) : null;
  const sizeBytes = video?.videoSizeBytes ?? 0;
  pendingActiveMsg = { url, sizeBytes };
  postToSw({ type: "SET_ACTIVE_MEDIA", url, sizeBytes });
}

export function setActiveBufferHealth(healthy: boolean): void {
  postToSw({ type: "SET_ACTIVE_BUFFER_HEALTH", healthy });
}

export function prefetchImmediateVideoHead(video: WarehouseVideo | null | undefined): void {
  if (!video) return;
  const poster = resolvePosterImageUrl(video);
  if (poster && typeof Image !== "undefined") {
    const img = new Image();
    img.decoding = "async";
    img.src = poster;
  }
  if (isSaveDataConnection()) return;

  const preferOriginal = loadVideoQualityMode() === "original";
  if (!preferOriginal && isVideoHlsReady(video)) {
    void loadHlsModule().catch(() => {});
    const hlsUrl = resolveHlsMasterUrl(video);
    if (hlsUrl) {
      postToSw({ type: "WARM_IMMEDIATE_HEAD", item: { kind: "hls", hlsUrl } });
      return;
    }
  }

  const url = resolveVideoStreamUrl(video);
  if (url) {
    const sizeBytes = video.videoSizeBytes ?? 0;
    const targetBytes = sizeBytes > 0 ? Math.min(sizeBytes, 1024 * 1024) : 1024 * 1024;
    postToSw({
      type: "WARM_IMMEDIATE_HEAD",
      item: { kind: "mp4", url, sizeBytes, targetBytes },
    });
  }
}

export function cancelUpcomingPrefetch(): void {
  postToSw({ type: "CANCEL_WARM_QUEUE" });
}

export function requestAbrWarmupForUpcoming(
  items: readonly WarehouseVideo[],
  activeIndex: number,
  saveData: boolean,
): void {
  if (saveData || items.length === 0) return;
  const keys: string[] = [];
  for (let offset = 0; offset <= 6; offset += 1) {
    const item = items[activeIndex + offset];
    if (!item?.hlsUrl) continue;
    if (item.hlsReady) {
      markHlsReadyKeys([item.key]);
      continue;
    }
    if (hlsReadyKeySet.has(item.key)) continue;
    keys.push(item.key);
  }
  if (keys.length === 0) return;
  const sig = keys.join(",");
  const now = Date.now();
  if (sig === lastAbrWarmSignature && now - lastAbrWarmAtMs < 4_000) {
    return;
  }
  lastAbrWarmSignature = sig;
  lastAbrWarmAtMs = now;
  void api
    .warmAbr(keys)
    .then((res) => {
      if (res.readyKeys.length > 0) {
        markHlsReadyKeys(res.readyKeys);
      }
    })
    .catch(() => {
      // Non-blocking background warmup: ignore transient failures
    });
}

export function scheduleUpcomingPrefetch(
  items: readonly WarehouseVideo[],
  activeIndex: number,
  saveData: boolean,
  options?: { next1Ready?: boolean },
): void {
  if (saveData || items.length === 0) {
    cancelUpcomingPrefetch();
    return;
  }
  // Strict sequential order: wait until active+1 (mounted <video preload="auto">) is decoded/ready
  // before sequentially warming the first few seconds of active+2, +3, +4 in SW RAM!
  const next1 = items[activeIndex + 1];
  const next1HasVideo = Boolean(next1 && next1.videoUrl);
  if (next1HasVideo && options?.next1Ready === false) {
    cancelUpcomingPrefetch();
    return;
  }

  const preferOriginal = loadVideoQualityMode() === "original";
  const queue: Array<
    | { kind: "hls"; hlsUrl: string }
    | { kind: "mp4"; url: string; sizeBytes: number; targetBytes: number }
  > = [];
  for (let offset = HEAD_WARM_SLIDE_START_OFFSET; offset <= HEAD_WARM_SLIDE_END_OFFSET; offset += 1) {
    const upcoming = items[activeIndex + offset];
    if (!upcoming) continue;
    if (!preferOriginal && isVideoHlsReady(upcoming)) {
      const hlsUrl = resolveHlsMasterUrl(upcoming);
      if (hlsUrl) {
        queue.push({ kind: "hls", hlsUrl });
        continue;
      }
    }
    const url = resolveVideoStreamUrl(upcoming);
    if (!url) continue;
    queue.push({
      kind: "mp4",
      url,
      sizeBytes: upcoming.videoSizeBytes ?? 0,
      targetBytes: computePrefetchTargetBytes(upcoming, offset),
    });
  }
  if (queue.length > 0) {
    postToSw({ type: "WARM_HEAD_QUEUE", queue });
  }
}

export function invalidateAcceleratorMediaUrl(url: string | null | undefined): void {
  if (!url) return;
  postToSw({ type: "INVALIDATE_MEDIA_URL", url });
}

export function clearAcceleratorMediaCache(): void {
  pendingActiveMsg = null;
  pendingMetaItems = [];
  postToSw({ type: "CLEAR_MEDIA_CACHE" });
  if (typeof caches !== "undefined") {
    void Promise.allSettled([
      caches.delete("rub-video-blocks-v1"),
      caches.delete("rub-video-blocks-v2"),
      caches.delete("rub-video-prefix-v3"),
      caches.delete("rub-video-prefix-v4"),
      caches.delete("rub-static-media-v1"),
    ]);
  }
}

// Single-RTT Cold-Start Bootstrap Cache
let bootstrapSessionId = "";
let bootstrapPromise: Promise<BootstrapResponse | null> | null = null;
let bootstrapData: BootstrapResponse | null = null;
let bootstrapConsumedFeed = false;

export function getInitialSessionId(): string {
  if (!bootstrapSessionId) {
    bootstrapSessionId = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }
  return bootstrapSessionId;
}

export function startBootstrapPrefetch(): Promise<BootstrapResponse | null> {
  if (bootstrapPromise) return bootstrapPromise;
  const sessionId = getInitialSessionId();
  bootstrapPromise = api
    .bootstrap({ sessionId, limit: 12 })
    .then((data) => {
      bootstrapData = data;
      if (data.feed && data.feed.items.length > 0) {
        registerVideosMeta(data.feed.items);
        // Immediately warm video #0's opening head + poster + hls.light chunk BEFORE React mounts <video>!
        prefetchImmediateVideoHead(data.feed.items[0]);
        if (
          !isSaveDataConnection() &&
          loadVideoQualityMode() !== "original" &&
          data.feed.items.slice(0, 3).some((item) => isVideoHlsReady(item))
        ) {
          void loadHlsModule().catch(() => {});
        }
      }
      return data;
    })
    .catch(() => null);
  return bootstrapPromise;
}

export function peekBootstrapData(): BootstrapResponse | null {
  return bootstrapData;
}

export function consumeInitialBootstrapFeed(): BootstrapResponse | null {
  if (!bootstrapData || bootstrapConsumedFeed) return null;
  bootstrapConsumedFeed = true;
  return bootstrapData;
}

export function resetBootstrapCache(): void {
  bootstrapPromise = null;
  bootstrapData = null;
  bootstrapConsumedFeed = false;
}
