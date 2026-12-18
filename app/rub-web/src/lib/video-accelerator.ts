import type { BootstrapResponse, WarehouseVideo } from "../../shared/contracts";
import {
  bindIosViewer,
  hasIosCache,
  IOS_DISK_BYTES,
  IOS_HISTORY,
  recoverIosFeed,
  resetIosMedia,
} from "./ios-media";
import { api } from "./api";
import { mediaLink } from "./media-network";
import { resetBootstrapRequest } from "./bootstrap-request";
import {
  isFastPreloadLink,
  isSaveDataConnection,
  PREVIEW_SECONDS,
  type NetworkInformationLike,
} from "./preload";

export { getInitialSessionId } from "./bootstrap-request";

export const SW_HEAD_BLOCK_BYTES = 512 * 1024; // 512 KiB Block 0 (matches legacy block bounds tests)
export const SW_BLOCK1_BYTES = 512 * 1024; // 512 KiB Block 1
export const SW_STEADY_BLOCK_BYTES = 1024 * 1024; // 1 MiB aligned steady blocks (Block 2+)
const PLAYBACK_BUCKET_SEC = 20;
const SHORT_VIDEO_MAX_SEC = 12.0; // Short clips (<=12s) unlock preload once >=50% or >=4s buffered
const NORMAL_VIDEO_HEALTHY_BUFFER_SEC = 5.0; // Normal/long videos unlock sequential preload once >=5s buffered ahead
export const DEFAULT_LOOKBEHIND_VIDEOS = 3; // Pin 3 recently watched videos above active inside SW RAM/Disk LRU
export const DEFAULT_LOOKAHEAD_VIDEOS = 5; // Keep window tight at 5 upcoming videos so live feed reranking stays fresh!

export type HlsTierName = "540p" | "1080p" | "1440p";

export interface PrefetchBudgetEnv {
  saveData?: boolean;
  effectiveType?: string | null;
  deviceMemoryGb?: number | null;
  isMobileViewport?: boolean;
  storageQuotaBytes?: number | null;
  storageUsageBytes?: number | null;
}

export interface PrefetchBudget {
  enabled: boolean;
  profile: "disabled" | "mobile" | "desktop";
  lookaheadCount: number;
  ramBudgetBytes: number;
  diskBudgetBytes: number;
  perVideoMaxBytes: number;
  perVideoMaxSec: number;
  mp4ChunkBytes: number;
  wave1Sec: number;
  activeWave1Sec: number;
  stepSec: number;
}

export type ProgressivePrefetchItem =
  | {
      kind: "hls";
      rankOffset: number;
      hlsUrl: string;
      startupTier: HlsTierName;
      deepTier: HlsTierName;
      startSec: number;
      wave1Sec: number;
      maxSec: number;
      stepSec: number;
      skipWave1?: boolean;
    }
  | {
      kind: "mp4";
      rankOffset: number;
      url: string;
      sizeBytes: number;
      startByte: number;
      wave1Bytes: number;
      maxBytes: number;
      chunkBytes: number;
      skipWave1?: boolean;
    };

export interface ProgressivePrefetchPlan {
  mode: "background" | "foreground";
  rapid?: boolean;
  items: ProgressivePrefetchItem[];
}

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

export type VideoQualityMode = "auto" | "1440p" | "1080p" | "540p" | "original";

const QUALITY_STORAGE_KEY = "rub-web-video-quality";
const hlsReadyKeySet = new Set<string>();
const hlsReadyListeners = new Set<() => void>();
let lastAbrWarmSignature = "";
let lastAbrWarmAtMs = 0;
let hlsModulePromise: Promise<typeof import("hls.js/light")> | null = null;

// Zero-rerender playback observers shared between VideoPlayer and progressive prefetch planner
let observedHlsHeight: number | null = null;
let activePlaybackState: {
  videoKey: string;
  currentTimeSec: number;
  durationSec: number;
  bucket20s: number;
} = {
  videoKey: "",
  currentTimeSec: 0,
  durationSec: 0,
  bucket20s: 0,
};
const activeBucketListeners = new Set<(videoKey: string, currentTimeSec: number) => void>();

let resolvedStorageQuotaBytes: number | null = null;
let resolvedStorageUsageBytes: number | null = null;
let budgetSentToSw = false;

export function loadHlsModule(): Promise<typeof import("hls.js/light")> {
  if (!hlsModulePromise) {
    hlsModulePromise = import("hls.js/light");
  }
  return hlsModulePromise;
}

let autoUsesNative: boolean | undefined;

export function preferNativeHls(mode: VideoQualityMode): boolean {
  if (mode !== "auto" || typeof document === "undefined") return false;
  // Managed Media Source routes playlist and segment requests through the
  // same service worker that receives the app's background downloads.
  if (hasIosCache() && "ManagedMediaSource" in window) return false;
  // Some browsers advertise native HLS but bypass the shared preview
  // cache. Only opt into managed loading when AVC/AAC can be decoded.
  if (autoUsesNative !== undefined) return autoUsesNative;
  const managed = (globalThis as typeof globalThis & {
    ManagedMediaSource?: typeof MediaSource;
  }).ManagedMediaSource;
  const chromium = typeof window !== "undefined" &&
    ("chrome" in window || /(?:Chrome|Chromium)\//.test(globalThis.navigator?.userAgent ?? ""));
  const source = managed ?? (chromium ? window.MediaSource : undefined);
  if (source?.isTypeSupported?.('video/mp4; codecs="avc1.4d001f, mp4a.40.2"')) {
    autoUsesNative = false;
    return false;
  }
  autoUsesNative = Boolean(
    document.createElement("video").canPlayType("application/vnd.apple.mpegurl"),
  );
  return autoUsesNative;
}

export function loadVideoQualityMode(): VideoQualityMode {
  if (typeof window === "undefined") return "auto";
  try {
    const raw = window.localStorage.getItem(QUALITY_STORAGE_KEY);
    if (
      raw === "auto" ||
      raw === "1440p" ||
      raw === "1080p" ||
      raw === "540p" ||
      raw === "original"
    ) {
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

type HlsCandidate = Pick<WarehouseVideo, "key" | "mediaKind" | "hlsUrl" | "hlsReady">;

/** Limit speculative decoding to an uninterrupted run of adaptive videos. */
export function canPrimeSecondHls(
  next: HlsCandidate | undefined,
  second: HlsCandidate | undefined,
): boolean {
  if (next?.mediaKind !== "video" || second?.mediaKind !== "video") return false;
  if (!isVideoHlsReady(next) || !isVideoHlsReady(second)) return false;
  const device = globalThis.navigator as Navigator & {
    connection?: NetworkInformationLike;
    deviceMemory?: number;
  };
  if (device?.connection && !isFastPreloadLink(device.connection)) return false;
  if (device?.deviceMemory && device.deviceMemory <= 4) return false;
  return loadVideoQualityMode() === "auto";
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

export function reportObservedHlsHeight(height: number | null): void {
  if (typeof height === "number" && Number.isFinite(height) && height > 0) {
    observedHlsHeight = height;
  }
}

export function getObservedHlsHeight(): number | null {
  return observedHlsHeight;
}

export function resolvePreferredHlsTier(
  qualityMode: VideoQualityMode,
  height: number | null,
): HlsTierName {
  if (qualityMode === "540p") return "540p";
  if (qualityMode === "1080p") return "1080p";
  if (qualityMode === "1440p") return "1440p";
  // Auto ABR: match what hls.js actually picked (1440p on fast links with 2K source, 1080p mid, 540p slow)
  if (typeof height === "number" && height >= 1200) return "1440p";
  if (typeof height === "number" && height >= 720) return "1080p";
  return "540p";
}

export function resolveHlsLevelIndex(
  levels: ReadonlyArray<{ height?: number; width?: number; bitrate?: number }>,
  qualityMode: VideoQualityMode,
): number {
  if (qualityMode === "auto" || qualityMode === "original" || levels.length === 0) return -1;
  const target = qualityMode === "540p" ? 540 : qualityMode === "1080p" ? 1080 : 1440;
  const indexed = levels.map((lvl, index) => {
    const w = typeof lvl.width === "number" && lvl.width > 0 ? lvl.width : 0;
    const h = typeof lvl.height === "number" && lvl.height > 0 ? lvl.height : 0;
    const shortSide = w > 0 && h > 0 ? Math.min(w, h) : h;
    const bitrate = typeof lvl.bitrate === "number" && lvl.bitrate > 0 ? lvl.bitrate : 0;
    return { index, shortSide, bitrate };
  });
  indexed.sort((a, b) => a.shortSide - b.shortSide || a.bitrate - b.bitrate || a.index - b.index);

  const hasDims = indexed.some((item) => item.shortSide > 0);
  if (!hasDims) {
    if (qualityMode === "540p") return indexed[0]!.index;
    if (qualityMode === "1440p") return indexed[indexed.length - 1]!.index;
    return indexed.length >= 3 ? indexed[indexed.length - 2]!.index : indexed[indexed.length - 1]!.index;
  }

  let best: (typeof indexed)[number] | null = null;
  for (const item of indexed) {
    if (item.shortSide > 0 && item.shortSide <= target + 40) {
      best = item;
    }
  }
  return best ? best.index : indexed[0]!.index;
}

export function reportActivePlaybackPosition(
  videoKey: string,
  currentTimeSec: number,
  durationSec: number | null | undefined,
): void {
  if (!videoKey || !Number.isFinite(currentTimeSec)) return;
  const safeTime = Math.max(0, currentTimeSec);
  const safeDur = typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0
    ? durationSec
    : activePlaybackState.videoKey === videoKey
      ? activePlaybackState.durationSec
      : 0;
  const bucket20s = Math.floor(safeTime / PLAYBACK_BUCKET_SEC);
  const sameVideo = activePlaybackState.videoKey === videoKey;
  const bucketAdvanced = sameVideo && bucket20s > activePlaybackState.bucket20s;
  activePlaybackState = {
    videoKey,
    currentTimeSec: safeTime,
    durationSec: safeDur,
    bucket20s,
  };
  if (bucketAdvanced) {
    for (const fn of activeBucketListeners) {
      fn(videoKey, safeTime);
    }
  }
}

export function getActivePlaybackPosition(videoKey: string | null | undefined): number {
  if (!videoKey || activePlaybackState.videoKey !== videoKey) return 0;
  return activePlaybackState.currentTimeSec;
}

export function subscribeActivePlaybackBucket(
  listener: (videoKey: string, currentTimeSec: number) => void,
): () => void {
  activeBucketListeners.add(listener);
  return () => {
    activeBucketListeners.delete(listener);
  };
}

/**
 * Resolves an automatic, zero-config RAM/Disk/Window budget tuned to desktop browsers,
 * mobile browsers/WebViews, constrained RAM devices, and cellular connections.
 */
export function resolvePrefetchBudget(env?: PrefetchBudgetEnv): PrefetchBudget {
  const saveData = env?.saveData ?? isSaveDataConnection();
  const effectiveType = (env?.effectiveType ?? readConnectionEffectiveType() ?? "").toLowerCase();

  if (saveData || effectiveType === "slow-2g" || effectiveType === "2g") {
    return {
      enabled: false,
      profile: "disabled",
      lookaheadCount: 0,
      ramBudgetBytes: 8 * 1024 * 1024,
      diskBudgetBytes: 0,
      perVideoMaxBytes: 0,
      perVideoMaxSec: 0,
      mp4ChunkBytes: 1024 * 1024,
      wave1Sec: PREVIEW_SECONDS,
      activeWave1Sec: 6,
      stepSec: 8,
    };
  }

  const deviceMemoryGb = env?.deviceMemoryGb ?? readDeviceMemoryGb();
  const isMobileViewport = env?.isMobileViewport ?? detectMobileViewport();
  const isConstrained =
    effectiveType === "3g" ||
    isMobileViewport ||
    (typeof deviceMemoryGb === "number" && deviceMemoryGb > 0 && deviceMemoryGb < 4);

  const baseDiskBudget = hasIosCache()
    ? IOS_DISK_BYTES
    : (isConstrained ? 96 : 250) * 1024 * 1024;
  const quota = env?.storageQuotaBytes ?? resolvedStorageQuotaBytes;
  const usage = env?.storageUsageBytes ?? resolvedStorageUsageBytes;
  let diskBudgetBytes = baseDiskBudget;
  if (typeof quota === "number" && Number.isFinite(quota) && quota > 0) {
    const freeBytes = Math.max(0, quota - Math.max(0, usage ?? 0));
    // Never consume more than 10% of remaining browser origin storage quota
    const safeCap = Math.floor(freeBytes * 0.1);
    diskBudgetBytes = Math.min(baseDiskBudget, Math.max(0, safeCap));
  }

  if (isConstrained) {
    return {
      enabled: true,
      profile: "mobile",
      lookaheadCount: DEFAULT_LOOKAHEAD_VIDEOS,
      ramBudgetBytes: 16 * 1024 * 1024,
      diskBudgetBytes,
      perVideoMaxBytes: 12 * 1024 * 1024,
      perVideoMaxSec: 45,
      mp4ChunkBytes: 1024 * 1024,
      wave1Sec: PREVIEW_SECONDS,
      activeWave1Sec: 10,
      stepSec: 10,
    };
  }

  return {
    enabled: true,
    profile: "desktop",
    lookaheadCount: DEFAULT_LOOKAHEAD_VIDEOS,
    ramBudgetBytes: 32 * 1024 * 1024,
    diskBudgetBytes,
    perVideoMaxBytes: 30 * 1024 * 1024,
    perVideoMaxSec: 90,
    mp4ChunkBytes: 2 * 1024 * 1024,
    wave1Sec: PREVIEW_SECONDS,
    activeWave1Sec: 12,
    stepSec: 12,
  };
}

function readConnectionEffectiveType(): string | null {
  if (typeof navigator === "undefined") return null;
  const conn = (navigator as Navigator & { connection?: { effectiveType?: string } }).connection;
  return conn?.effectiveType ?? null;
}

function readDeviceMemoryGb(): number | null {
  if (typeof navigator === "undefined") return null;
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return typeof mem === "number" && Number.isFinite(mem) ? mem : null;
}

function detectMobileViewport(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if (typeof window.matchMedia === "function") {
      if (window.matchMedia("(max-width: 768px)").matches) return true;
      if (window.matchMedia("(pointer: coarse)").matches) return true;
    }
  } catch {
    // Ignore matchMedia issues
  }
  return false;
}

/** Estimate a two-second MP4 preview from average bitrate, capped to one chunk. */
export function computePrefetchTargetBytes(
  video: Pick<WarehouseVideo, "videoSizeBytes" | "durationSec">,
  chunkBytes: number,
): number {
  const size = video.videoSizeBytes ?? 0;
  const dur = video.durationSec ?? 0;
  const estimate =
    size > 0 && dur > 0 ? Math.ceil((size / dur) * PREVIEW_SECONDS) : SW_HEAD_BLOCK_BYTES;
  return Math.min(size || chunkBytes, chunkBytes, Math.max(256 * 1024, estimate));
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

export interface BuildProgressivePlanOptions {
  rapid?: boolean;
  highLatency?: boolean;
  limited?: boolean;
  isHidden: boolean;
  next1Ready: boolean;
  activeCurrentTimeSec?: number;
  qualityMode?: VideoQualityMode;
  observedHlsHeight?: number | null;
  budget?: PrefetchBudget;
  deferTailBehindActivePlusOne?: boolean;
}

/**
 * Resolves `hls.js` `backBufferLength` (seconds retained in MSE SourceBuffer behind `currentTime`)
 * so looping back to 0:00 or swiping up to `-1` does not discard the video that just finished playing.
 */
export function resolveHlsBackBufferLength(env?: PrefetchBudgetEnv): number {
  const budget = resolvePrefetchBudget(env);
  if (budget.profile === "desktop") return 90;
  if (budget.profile === "mobile") return 45;
  return 30;
}

export interface CacheWindowUrls {
  previousUrls: string[];
  upcomingUrls: string[];
}

export function collectCacheWindowUrls(
  items: readonly WarehouseVideo[],
  activeIndex: number,
  options?: {
    lookbehind?: number;
    lookahead?: number;
    includeAnchorInPrevious?: boolean;
  },
): CacheWindowUrls {
  const previousUrls: string[] = [];
  const upcomingUrls: string[] = [];
  if (items.length === 0 || activeIndex < 0) {
    return { previousUrls, upcomingUrls };
  }
  const clampedActive = Math.min(items.length - 1, activeIndex);
  const lookbehind = Math.max(0, options?.lookbehind ?? DEFAULT_LOOKBEHIND_VIDEOS);
  const lookahead = Math.max(0, options?.lookahead ?? DEFAULT_LOOKAHEAD_VIDEOS);
  const seen = new Set<string>();

  const prevStart = options?.includeAnchorInPrevious ? clampedActive : clampedActive - 1;
  for (let i = prevStart; i >= 0 && previousUrls.length < lookbehind; i -= 1) {
    const video = items[i];
    if (!video) continue;
    const url = resolveVideoStreamUrl(video) ?? resolveHlsMasterUrl(video);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    previousUrls.push(url);
  }

  for (let i = clampedActive + 1; i < items.length && upcomingUrls.length < lookahead; i += 1) {
    const video = items[i];
    if (!video) continue;
    const url = resolveVideoStreamUrl(video) ?? resolveHlsMasterUrl(video);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    upcomingUrls.push(url);
  }

  return { previousUrls, upcomingUrls };
}

/**
 * Pure, platform-agnostic planner that produces a multi-wave progressive prefetch plan
 * for the active video + up to 5 upcoming videos (`active` + `+1..+5`).
 * Only the active video gets a deep buffer. Upcoming items share the same
 * short preview budget so reranking or rapid skips do not fetch entire clips.
 */
export function buildProgressivePrefetchPlan(
  items: readonly WarehouseVideo[],
  activeIndex: number,
  options: BuildProgressivePlanOptions,
): ProgressivePrefetchPlan | null {
  const budget = options.budget ?? resolvePrefetchBudget();
  if (!budget.enabled || items.length === 0 || activeIndex < 0 || activeIndex >= items.length) {
    return null;
  }

  // Native players may never decode a frame before activation.
  // Warm just their opening range until frame 0 is ready, keeping the rest idle.
  const waitingForNext =
    !options.isHidden && items[activeIndex + 1]?.videoUrl && !options.next1Ready;

  const qualityMode = options.qualityMode ?? loadVideoQualityMode();
  const preferOriginal = qualityMode === "original";
  const deepTier = options.limited && qualityMode === "auto" ? "540p" : resolvePreferredHlsTier(
    qualityMode,
    options.observedHlsHeight !== undefined ? options.observedHlsHeight : observedHlsHeight,
  );
  const activeTime = Math.max(0, options.activeCurrentTimeSec ?? 0);

  // When a round trip alone approaches one swipe, overlap the next two
  // openings. Never expand the window for manual high tiers or MP4.
  const next = items[activeIndex + 1];
  const second = items[activeIndex + 2];
  const overlap =
    options.highLatency &&
    qualityMode === "auto" &&
    next?.mediaKind === "video" &&
    second?.mediaKind === "video" &&
    isVideoHlsReady(next) &&
    isVideoHlsReady(second);
  const parallel =
    !options.isHidden &&
    !options.deferTailBehindActivePlusOne &&
    (overlap || (options.rapid && !options.limited));
  let maxOffset = Math.max(1, budget.lookaheadCount);
  if (parallel) maxOffset = Math.min(2, maxOffset);
  else if (options.limited || options.deferTailBehindActivePlusOne || waitingForNext) maxOffset = 1;

  const planItems: ProgressivePrefetchItem[] = [];

  // During quick skips the player handles its own stream. Start deeper
  // caching on the first playback bucket tick, or when the tab goes idle.
  const warmActive = options.isHidden || (!options.limited && activeTime >= PLAYBACK_BUCKET_SEC);
  for (let offset = warmActive ? 0 : 1; offset <= maxOffset; offset += 1) {
    const video = items[activeIndex + offset];
    if (!video) continue;

    const isActive = offset === 0;
    const durSec =
      typeof video.durationSec === "number" && Number.isFinite(video.durationSec) && video.durationSec > 0
        ? video.durationSec
        : 0;

    if (!preferOriginal && isVideoHlsReady(video)) {
      const hlsUrl = resolveHlsMasterUrl(video);
      if (hlsUrl) {
        const startSec = isActive ? Math.floor(activeTime) : 0;
        if (durSec > 0 && startSec >= durSec - 0.5) {
          continue;
        }
        const targetWave1 = isActive ? budget.activeWave1Sec : budget.wave1Sec;
        const remainingSec = durSec > 0 ? Math.max(0.5, durSec - startSec) : 0;
        const wave1Sec = remainingSec > 0 ? Math.min(targetWave1, remainingSec) : targetWave1;
        const maxSec = !isActive || options.limited
          ? wave1Sec
          : remainingSec > 0
            ? Math.min(durSec, startSec + budget.perVideoMaxSec)
            : startSec + budget.perVideoMaxSec;
        // Match hls.js startLevel: manual 1440p/1080p starts on that tier, auto starts on 540p
        // for cold slides and continues on deepTier for active slides already past startup.
        const startupTier: HlsTierName =
          qualityMode === "1440p" || qualityMode === "1080p"
            ? qualityMode
            : isActive && activeTime >= 4
              ? deepTier
              : "540p";
        planItems.push({
          kind: "hls",
          rankOffset: offset,
          hlsUrl,
          startupTier,
          deepTier,
          startSec,
          wave1Sec,
          maxSec: Math.max(startSec + wave1Sec, maxSec),
          stepSec: budget.stepSec,
        });
        continue;
      }
    }

    const url = resolveVideoStreamUrl(video);
    if (!url) continue;
    const sizeBytes = video.videoSizeBytes ?? 0;
    const chunkBytes = budget.mp4ChunkBytes;

    // Estimate chunk-aligned start byte for active mid-playback continuation; always 0 for upcoming slides
    let startByte = 0;
    if (isActive && activeTime > 2 && durSec > 0 && sizeBytes > chunkBytes) {
      const ratio = Math.min(0.95, Math.max(0, activeTime / durSec));
      startByte = Math.floor((sizeBytes * ratio) / chunkBytes) * chunkBytes;
    }

    if (sizeBytes > 0 && startByte >= sizeBytes) {
      continue;
    }

    const wave1Bytes = isActive
      ? Math.min(chunkBytes, sizeBytes > 0 ? sizeBytes - startByte : chunkBytes)
      : computePrefetchTargetBytes(video, chunkBytes);
    const rawMax = startByte + budget.perVideoMaxBytes;
    const maxBytes = !isActive || options.limited
      ? startByte + wave1Bytes
      : sizeBytes > 0
        ? Math.min(sizeBytes, rawMax)
        : rawMax;

    planItems.push({
      kind: "mp4",
      rankOffset: offset,
      url,
      sizeBytes,
      startByte,
      wave1Bytes: Math.max(1, wave1Bytes),
      maxBytes: Math.max(startByte + wave1Bytes, maxBytes),
      chunkBytes,
    });
  }

  if (planItems.length === 0) return null;
  return {
    mode: options.isHidden ? "background" : "foreground",
    ...(parallel ? { rapid: true } : {}),
    items: planItems,
  };
}

let swRegistrationStarted = false;
let pendingActiveMsg: { url: string | null; sizeBytes: number } | null = null;
let pendingCacheWindowMsg: CacheWindowUrls | null = null;
let lastCacheWindowSig = "";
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

export function syncAcceleratorBudgetToSw(): void {
  const budget = resolvePrefetchBudget();
  if (
    postToSw({
      type: "CONFIGURE_BUDGET",
      ramBudgetBytes: budget.ramBudgetBytes,
      diskBudgetBytes: budget.diskBudgetBytes,
    })
  ) {
    budgetSentToSw = true;
  }
}

function flushPendingSwMessages(): void {
  if (!getActiveSw()) return;
  syncAcceleratorBudgetToSw();
  if (pendingMetaItems.length > 0) {
    const batch = pendingMetaItems;
    pendingMetaItems = [];
    postToSw({ type: "REGISTER_MEDIA_META", items: batch });
  }
  if (pendingActiveMsg) {
    const active = pendingActiveMsg;
    postToSw({ type: "SET_ACTIVE_MEDIA", url: active.url, sizeBytes: active.sizeBytes });
  }
  if (pendingCacheWindowMsg) {
    const win = pendingCacheWindowMsg;
    if (
      postToSw({
        type: "SET_CACHE_WINDOW",
        previousUrls: win.previousUrls,
        upcomingUrls: win.upcomingUrls,
      })
    ) {
      lastCacheWindowSig = `${win.previousUrls.join(",")}|${win.upcomingUrls.join(",")}`;
    }
  }
}

export function initVideoAccelerator(): void {
  if (swRegistrationStarted) return;
  if (typeof window === "undefined" || typeof navigator === "undefined") return;
  if (!("serviceWorker" in navigator)) return;
  swRegistrationStarted = true;

  // Query browser storage quota once asynchronously so disk LRU adapts safely on mobile/low-disk devices
  if (typeof navigator.storage?.estimate === "function") {
    void navigator.storage
      .estimate()
      .then((est) => {
        if (typeof est.quota === "number" && Number.isFinite(est.quota)) {
          resolvedStorageQuotaBytes = est.quota;
        }
        if (typeof est.usage === "number" && Number.isFinite(est.usage)) {
          resolvedStorageUsageBytes = est.usage;
        }
        syncAcceleratorBudgetToSw();
      })
      .catch(() => {});
  }

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    budgetSentToSw = false;
    lastCacheWindowSig = "";
    flushPendingSwMessages();
  });

  if (hasIosCache()) {
    // iOS can reap the worker without changing the page's controller.
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) flushPendingSwMessages();
    });
  }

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
  if (
    video?.mediaKind !== "video" ||
    !isVideoHlsReady(video) ||
    isSaveDataConnection() ||
    globalThis.document?.hidden
  ) return;
  const mode = loadVideoQualityMode();
  if (mode !== "540p" && (mode !== "auto" || preferNativeHls(mode))) return;
  const hlsUrl = resolveHlsMasterUrl(video);
  if (hlsUrl) warmHlsOpening(hlsUrl, "540p");
}

function warmHlsOpening(hlsUrl: string, startupTier: HlsTierName) {
  postToSw({
    type: "WARM_IMMEDIATE_HEAD",
    item: { kind: "hls", hlsUrl, startupTier, wave1Sec: PREVIEW_SECONDS, parallel: true },
  });
}

export function syncCacheWindowToSw(
  items: readonly WarehouseVideo[],
  activeIndex: number,
  options?: { includeAnchorInPrevious?: boolean },
): void {
  const win = collectCacheWindowUrls(items, activeIndex, {
    ...options,
    lookbehind: hasIosCache() ? IOS_HISTORY : DEFAULT_LOOKBEHIND_VIDEOS,
  });
  const sig = `${win.previousUrls.join(",")}|${win.upcomingUrls.join(",")}`;
  pendingCacheWindowMsg = win;
  if (sig === lastCacheWindowSig && getActiveSw()) return;
  if (
    postToSw({
      type: "SET_CACHE_WINDOW",
      previousUrls: win.previousUrls,
      upcomingUrls: win.upcomingUrls,
    })
  ) {
    lastCacheWindowSig = sig;
  }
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

  const qualityMode = loadVideoQualityMode();
  const preferOriginal = qualityMode === "original";
  const budget = resolvePrefetchBudget();
  if (!preferOriginal && isVideoHlsReady(video)) {
    if (!preferNativeHls(qualityMode)) void loadHlsModule().catch(() => {});
    const hlsUrl = resolveHlsMasterUrl(video);
    if (hlsUrl) {
      const tier = qualityMode === "1440p" || qualityMode === "1080p" ? qualityMode : "540p";
      warmHlsOpening(hlsUrl, tier);
      return;
    }
  }

  const url = resolveVideoStreamUrl(video);
  if (url) {
    const sizeBytes = video.videoSizeBytes ?? 0;
    const chunkBytes = budget.mp4ChunkBytes;
    const targetBytes = computePrefetchTargetBytes(video, chunkBytes);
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
  for (let offset = 0; offset <= DEFAULT_LOOKAHEAD_VIDEOS; offset += 1) {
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
  options?: {
    rapid?: boolean;
    highLatency?: boolean;
    next1Ready?: boolean;
    isHidden?: boolean;
    deferTailBehindActivePlusOne?: boolean;
  },
): void {
  if (saveData || items.length === 0) {
    cancelUpcomingPrefetch();
    return;
  }

  if (!budgetSentToSw) {
    syncAcceleratorBudgetToSw();
  }

  const activeItem = items[activeIndex];
  const isHidden = Boolean(options?.isHidden);
  if (isHidden && hasIosCache() && getActiveSw()) {
    // The native queue owns background traffic. Avoid a duplicate SW fetch.
    cancelUpcomingPrefetch();
    return;
  }
  const plan = buildProgressivePrefetchPlan(items, activeIndex, {
    isHidden,
    rapid: options?.rapid,
    highLatency: options?.highLatency,
    limited: mediaLink() === "limited",
    next1Ready: options?.next1Ready ?? true,
    activeCurrentTimeSec: getActivePlaybackPosition(activeItem?.key),
    deferTailBehindActivePlusOne: options?.deferTailBehindActivePlusOne,
  });

  if (!plan) {
    cancelUpcomingPrefetch();
    return;
  }

  postToSw({
    type: "WARM_PROGRESSIVE_QUEUE",
    plan,
    forceAllow: isHidden,
  });
}

export function invalidateAcceleratorMediaUrl(url: string | null | undefined): void {
  if (!url) return;
  postToSw({ type: "INVALIDATE_MEDIA_URL", url });
}

export function clearAcceleratorMediaCache(): void {
  resetIosMedia();
  pendingActiveMsg = null;
  pendingCacheWindowMsg = null;
  lastCacheWindowSig = "";
  pendingMetaItems = [];
  postToSw({ type: "CLEAR_MEDIA_CACHE" });
  if (typeof caches !== "undefined") {
    void Promise.allSettled([
      caches.delete("rub-video-blocks-v1"),
      caches.delete("rub-video-blocks-v2"),
      caches.delete("rub-video-prefix-v3"),
      caches.delete("rub-video-prefix-v4"),
      caches.delete("rub-static-media-v1"),
      caches.delete("rub-media-prefetch-v1"),
      caches.delete("rub-media-prefetch-v2"),
    ]);
  }
}

// Single-RTT Cold-Start Bootstrap Cache
let iosHistory: WarehouseVideo[] = [];
export function getIosHistory() {
  return iosHistory;
}

let bootstrapGeneration = 0;
let bootstrapPromise: Promise<BootstrapResponse | null> | null = null;
let bootstrapData: BootstrapResponse | null = null;
let bootstrapConsumedFeed = false;

export function startBootstrapPrefetch(): Promise<BootstrapResponse | null> {
  if (bootstrapPromise) return bootstrapPromise;
  const generation = bootstrapGeneration;
  bootstrapPromise = api
    .bootstrap()
    .then(async (data) => {
      if (!data || generation !== bootstrapGeneration) return null;
      if (hasIosCache() && data.auth.authenticated && data.auth.user && data.feed) {
        bindIosViewer(data.auth.user.userId, clearAcceleratorMediaCache);
        const history = await recoverIosFeed((keys, signal) => api.videosByKeys(keys, signal));
        if (generation !== bootstrapGeneration) return null;
        iosHistory = history;
      }
      bootstrapData = data;
      if (data.feed && data.feed.items.length > 0) {
        registerVideosMeta(data.feed.items);
        // Warm the poster and media before the player mounts.
        prefetchImmediateVideoHead(iosHistory.at(-1) ?? data.feed.items[0]);
        const mode = loadVideoQualityMode();
        if (
          !isSaveDataConnection() &&
          mode !== "original" &&
          data.feed.items.slice(1, 3).some((item) => isVideoHlsReady(item)) &&
          !preferNativeHls(mode)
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
  iosHistory = [];
  bootstrapGeneration += 1;
  resetBootstrapRequest();
  bootstrapPromise = null;
  bootstrapData = null;
  bootstrapConsumedFeed = false;
}
