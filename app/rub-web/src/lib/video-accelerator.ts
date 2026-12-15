import type { BootstrapResponse, WarehouseVideo } from "../../shared/contracts";
import { api } from "./api";
import { resetBootstrapRequest } from "./bootstrap-request";
import { isSaveDataConnection } from "./preload";

export { getInitialSessionId } from "./bootstrap-request";

export const SW_HEAD_BLOCK_BYTES = 512 * 1024; // 512 KiB Block 0 (matches legacy block bounds tests)
export const SW_BLOCK1_BYTES = 512 * 1024; // 512 KiB Block 1
export const SW_STEADY_BLOCK_BYTES = 1024 * 1024; // 1 MiB aligned steady blocks (Block 2+)
const SHORT_VIDEO_MAX_SEC = 12.0; // Short clips (<=12s) unlock preload once >=50% or >=4s buffered
const NORMAL_VIDEO_HEALTHY_BUFFER_SEC = 5.0; // Normal/long videos unlock sequential preload once >=5s buffered ahead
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

let nativeHlsSupported: boolean | undefined;

export function preferNativeHls(mode: VideoQualityMode): boolean {
  if (mode !== "auto" || typeof document === "undefined") return false;
  nativeHlsSupported ??= Boolean(
    document.createElement("video").canPlayType("application/vnd.apple.mpegurl"),
  );
  return nativeHlsSupported;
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
  const bucket20s = Math.floor(safeTime / 20);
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
      wave1Sec: 4,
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

  const baseDiskBudget = isConstrained ? 96 * 1024 * 1024 : 250 * 1024 * 1024;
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
      wave1Sec: 6,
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
    wave1Sec: 6,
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
    // Slide +4/+5: ~3s head (512 KiB .. 1 MiB)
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

export interface BuildProgressivePlanOptions {
  isHidden: boolean;
  next1Ready: boolean;
  activeCurrentTimeSec?: number;
  qualityMode?: VideoQualityMode;
  observedHlsHeight?: number | null;
  budget?: PrefetchBudget;
  deferTailBehindActivePlusOne?: boolean;
}

/**
 * Pure, platform-agnostic planner that produces a multi-wave progressive prefetch plan
 * for the active video + up to 5 upcoming videos (`active` + `+1..+5`).
 * Portable across Web Service Worker and future mobile app native cache layers.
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

  // While visible, wait until DOM <video preload="auto"> on active+1 decodes frame 0 before SW warms tail;
  // while hidden, Chrome suspends DOM video decoding so we bypass the next1Ready gate completely!
  const next1 = items[activeIndex + 1];
  const next1HasVideo = Boolean(next1 && next1.videoUrl);
  if (!options.isHidden && next1HasVideo && !options.next1Ready) {
    return null;
  }

  const qualityMode = options.qualityMode ?? loadVideoQualityMode();
  const preferOriginal = qualityMode === "original";
  const deepTier = resolvePreferredHlsTier(
    qualityMode,
    options.observedHlsHeight !== undefined ? options.observedHlsHeight : observedHlsHeight,
  );
  const activeTime = Math.max(0, options.activeCurrentTimeSec ?? 0);

  // During the ~300ms tail-rerank window right after tab hide, warm only pinned slides (active & +1)
  // so zero bytes are wasted on +2..+5 slides that scheduleTailRerank is about to replace.
  const maxOffset = options.deferTailBehindActivePlusOne
    ? 1
    : Math.max(1, budget.lookaheadCount);

  const planItems: ProgressivePrefetchItem[] = [];

  for (let offset = 0; offset <= maxOffset; offset += 1) {
    const video = items[activeIndex + offset];
    if (!video) continue;

    // When visible, active video is already streaming directly on DOM; still allow active deepening
    // from currentTime forward once healthy, or always include active when tab is hidden.
    const isActive = offset === 0;
    const durSec =
      typeof video.durationSec === "number" && Number.isFinite(video.durationSec) && video.durationSec > 0
        ? video.durationSec
        : 0;

    if (!preferOriginal && isVideoHlsReady(video)) {
      const hlsUrl = resolveHlsMasterUrl(video);
      if (hlsUrl) {
        const startSec = isActive ? Math.floor(activeTime) : 0;
        const uncappedMax = startSec + budget.perVideoMaxSec;
        const maxSec = durSec > 0 ? Math.min(durSec, uncappedMax) : uncappedMax;
        if (durSec > 0 && startSec >= durSec - 0.5) {
          continue;
        }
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
          wave1Sec: isActive ? budget.activeWave1Sec : budget.wave1Sec,
          maxSec: Math.max(startSec + budget.wave1Sec, maxSec),
          stepSec: budget.stepSec,
          // When visible, active DOM & active+1 DOM already cover the opening few seconds
          skipWave1: !options.isHidden && offset === 1 && options.next1Ready,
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

    // Align Wave 1 to chunkBytes so moving a slide from +5 -> +4 -> ... -> active never re-fetches!
    const wave1Bytes = sizeBytes > 0 ? Math.min(sizeBytes - startByte, chunkBytes) : chunkBytes;
    const rawMax = startByte + budget.perVideoMaxBytes;
    const maxBytes = sizeBytes > 0 ? Math.min(sizeBytes, rawMax) : rawMax;

    planItems.push({
      kind: "mp4",
      rankOffset: offset,
      url,
      sizeBytes,
      startByte,
      wave1Bytes: Math.max(1, wave1Bytes),
      maxBytes: Math.max(startByte + wave1Bytes, maxBytes),
      chunkBytes,
      skipWave1: !options.isHidden && offset === 1 && options.next1Ready,
    });
  }

  if (planItems.length === 0) return null;
  return {
    mode: options.isHidden ? "background" : "foreground",
    items: planItems,
  };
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

  const qualityMode = loadVideoQualityMode();
  const preferOriginal = qualityMode === "original";
  const budget = resolvePrefetchBudget();
  if (!preferOriginal && isVideoHlsReady(video)) {
    if (!preferNativeHls(qualityMode)) void loadHlsModule().catch(() => {});
    const hlsUrl = resolveHlsMasterUrl(video);
    if (hlsUrl) {
      postToSw({
        type: "WARM_IMMEDIATE_HEAD",
        item: {
          kind: "hls",
          hlsUrl,
          startupTier: qualityMode === "1440p" || qualityMode === "1080p" ? qualityMode : "540p",
          wave1Sec: 4,
        },
      });
      return;
    }
  }

  const url = resolveVideoStreamUrl(video);
  if (url) {
    const sizeBytes = video.videoSizeBytes ?? 0;
    const chunkBytes = budget.mp4ChunkBytes;
    const targetBytes = sizeBytes > 0 ? Math.min(sizeBytes, chunkBytes) : chunkBytes;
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
  const plan = buildProgressivePrefetchPlan(items, activeIndex, {
    isHidden,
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
      caches.delete("rub-media-prefetch-v1"),
      caches.delete("rub-media-prefetch-v2"),
    ]);
  }
}

// Single-RTT Cold-Start Bootstrap Cache
let bootstrapGeneration = 0;
let bootstrapPromise: Promise<BootstrapResponse | null> | null = null;
let bootstrapData: BootstrapResponse | null = null;
let bootstrapConsumedFeed = false;

export function startBootstrapPrefetch(): Promise<BootstrapResponse | null> {
  if (bootstrapPromise) return bootstrapPromise;
  const generation = bootstrapGeneration;
  bootstrapPromise = api
    .bootstrap()
    .then((data) => {
      if (!data || generation !== bootstrapGeneration) return null;
      bootstrapData = data;
      if (data.feed && data.feed.items.length > 0) {
        registerVideosMeta(data.feed.items);
        // Warm the poster and media before the player mounts.
        prefetchImmediateVideoHead(data.feed.items[0]);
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
  bootstrapGeneration += 1;
  resetBootstrapRequest();
  bootstrapPromise = null;
  bootstrapData = null;
  bootstrapConsumedFeed = false;
}
