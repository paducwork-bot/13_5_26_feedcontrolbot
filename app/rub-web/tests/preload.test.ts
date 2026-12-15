import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import type { WarehouseVideo } from "../shared/contracts.js";
import { isVideoElementPlayable, resolveSlidePreloadMode } from "../src/lib/preload.js";
import {
  blockByteBounds,
  buildProgressivePrefetchPlan,
  buildSwBypassMediaUrl,
  buildVersionedMediaUrl,
  byteOffsetToBlockIndex,
  computePrefetchTargetBytes,
  DEFAULT_LOOKAHEAD_VIDEOS,
  isBufferHealthyForPreload,
  resolvePrefetchBudget,
  resolveHlsLevelIndex,
  resolvePreferredHlsTier,
  SW_BLOCK1_BYTES,
  SW_HEAD_BLOCK_BYTES,
  SW_STEADY_BLOCK_BYTES,
} from "../src/lib/video-accelerator.js";

function makeMockVideo(
  id: number,
  overrides: Partial<WarehouseVideo> = {},
): WarehouseVideo {
  return {
    key: `douyin:v${id}`,
    platform: "douyin",
    postId: `v${id}`,
    mediaKind: "video",
    slides: [],
    audioUrl: null,
    caption: `Video ${id}`,
    authorName: "Creator",
    authorHandle: "@creator",
    authorId: "creator_1",
    topic: "Skits",
    topics: ["Skits"],
    tags: [],
    durationSec: 20,
    width: 1080,
    height: 1920,
    videoCodec: "h264",
    videoSizeBytes: 5 * 1024 * 1024,
    videoUrl: `/api/v1/media/douyin/v${id}/video`,
    videoVersion: `ver${String(id).padStart(9, "0")}`,
    hlsUrl: null,
    hlsReady: false,
    posterUrl: `/api/v1/media/douyin/v${id}/poster.jpg`,
    posterVersion: `p${String(id).padStart(9, "0")}`,
    sourceUrl: null,
    likeCount: 100,
    commentCount: 10,
    shareCount: 5,
    viewCount: 1000,
    qualityScore: 80,
    qualityTier: "B",
    summary: "",
    createdAt: "2026-12-13T00:00:00.000Z",
    subtitles: [],
    ...overrides,
  };
}

describe("resolveSlidePreloadMode", () => {
  it("prioritizes the active video alone until it becomes ready", () => {
    const base = {
      active: 0,
      settledActive: 0,
      activeReady: false,
      next1Ready: false,
      saveData: false,
    };
    expect(resolveSlidePreloadMode({ ...base, index: 0 })).toBe("active");
    expect(resolveSlidePreloadMode({ ...base, index: 1 })).toBe("none");
    expect(resolveSlidePreloadMode({ ...base, index: 2 })).toBe("none");
  });

  it("preloads only next+1 with auto and keeps next+2/+3 unmounted to avoid decoder and upload congestion", () => {
    const base = {
      active: 2,
      settledActive: 2,
      activeReady: true,
      next1Ready: false,
      saveData: false,
    };
    expect(resolveSlidePreloadMode({ ...base, index: 0 })).toBe("none");
    expect(resolveSlidePreloadMode({ ...base, index: 1 })).toBe("metadata");
    expect(resolveSlidePreloadMode({ ...base, index: 2 })).toBe("active");
    expect(resolveSlidePreloadMode({ ...base, index: 3 })).toBe("auto");
    expect(resolveSlidePreloadMode({ ...base, index: 4 })).toBe("none");
    expect(resolveSlidePreloadMode({ ...base, index: 5 })).toBe("none");
  });

  it("caps forward preloading at next+1 even after next+1 becomes ready", () => {
    const base = {
      active: 2,
      settledActive: 2,
      activeReady: true,
      next1Ready: true,
      saveData: false,
    };
    expect(resolveSlidePreloadMode({ ...base, index: 3 })).toBe("auto");
    expect(resolveSlidePreloadMode({ ...base, index: 4 })).toBe("none");
    expect(resolveSlidePreloadMode({ ...base, index: 5 })).toBe("none");
  });

  it("pauses forward preloading while rapid scrolling has not settled", () => {
    const base = {
      active: 5,
      settledActive: 2,
      activeReady: true,
      next1Ready: true,
      saveData: false,
    };
    expect(resolveSlidePreloadMode({ ...base, index: 4 })).toBe("metadata");
    expect(resolveSlidePreloadMode({ ...base, index: 5 })).toBe("active");
    expect(resolveSlidePreloadMode({ ...base, index: 6 })).toBe("none");
  });

  it("limits lookahead to next+1 metadata on Save-Data / 2G connections", () => {
    const base = {
      active: 1,
      settledActive: 1,
      activeReady: true,
      next1Ready: true,
      saveData: true,
    };
    expect(resolveSlidePreloadMode({ ...base, index: 2 })).toBe("metadata");
    expect(resolveSlidePreloadMode({ ...base, index: 3 })).toBe("none");
  });

  it("halts all forward preloads immediately while active video is buffering", () => {
    const base = {
      active: 2,
      settledActive: 2,
      activeReady: true,
      activeBuffering: true,
      next1Ready: true,
      saveData: false,
    };
    expect(resolveSlidePreloadMode({ ...base, index: 1 })).toBe("metadata");
    expect(resolveSlidePreloadMode({ ...base, index: 2 })).toBe("active");
    expect(resolveSlidePreloadMode({ ...base, index: 3 })).toBe("none");
    expect(resolveSlidePreloadMode({ ...base, index: 4 })).toBe("none");
  });

  it("promotes the next video to auto immediately on demand (forceNextPreload) so lag on active never deadlocks scrolling", () => {
    const base = {
      active: 2,
      settledActive: 1,
      activeReady: false,
      activeBuffering: true,
      next1Ready: false,
      forceNextPreload: true,
      saveData: true,
    };
    expect(resolveSlidePreloadMode({ ...base, index: 2 })).toBe("active");
    expect(resolveSlidePreloadMode({ ...base, index: 3 })).toBe("auto");
    expect(resolveSlidePreloadMode({ ...base, index: 4 })).toBe("none");
  });

  it("keeps an already-playable next video mounted in metadata mode across active buffering or settle windows", () => {
    const base = {
      active: 4,
      settledActive: 5,
      activeReady: false,
      activeBuffering: true,
      next1Ready: true,
      next1Playable: true,
      saveData: false,
    };
    expect(resolveSlidePreloadMode({ ...base, index: 5 })).toBe("metadata");
    expect(resolveSlidePreloadMode({ ...base, index: 6 })).toBe("none");
  });
});

describe("isVideoElementPlayable", () => {
  it("requires HAVE_FUTURE_DATA (readyState>=3) or >=1.5s buffered runway at readyState=2", () => {
    expect(
      isVideoElementPlayable({ readyState: 1, bufferedEnd: 5, durationSec: 20 }),
    ).toBe(false);
    expect(
      isVideoElementPlayable({ readyState: 2, bufferedEnd: 0.25, durationSec: 20 }),
    ).toBe(false);
    expect(
      isVideoElementPlayable({ readyState: 2, bufferedEnd: 1.6, durationSec: 20 }),
    ).toBe(true);
    expect(
      isVideoElementPlayable({ readyState: 3, bufferedEnd: 0.4, durationSec: 20 }),
    ).toBe(true);
    expect(
      isVideoElementPlayable({ readyState: 4, bufferedEnd: 10, durationSec: 20, hasError: true }),
    ).toBe(false);
    // Very short clips (<3s) unlock at >=50% or near EOF
    expect(
      isVideoElementPlayable({ readyState: 2, bufferedEnd: 0.9, durationSec: 1.5 }),
    ).toBe(true);
  });
});

describe("video-accelerator block math, adaptive budgets & progressive planner", () => {
  it("partitions byte offsets into contiguous disjoint aligned blocks (512K / 512K / 1M+)", () => {
    const total = 10 * 1024 * 1024;
    expect(byteOffsetToBlockIndex(0)).toBe(0);
    expect(byteOffsetToBlockIndex(SW_HEAD_BLOCK_BYTES - 1)).toBe(0);
    expect(byteOffsetToBlockIndex(SW_HEAD_BLOCK_BYTES)).toBe(1);
    expect(byteOffsetToBlockIndex(SW_HEAD_BLOCK_BYTES + SW_BLOCK1_BYTES - 1)).toBe(1);
    expect(byteOffsetToBlockIndex(SW_HEAD_BLOCK_BYTES + SW_BLOCK1_BYTES)).toBe(2);
    expect(
      byteOffsetToBlockIndex(SW_HEAD_BLOCK_BYTES + SW_BLOCK1_BYTES + SW_STEADY_BLOCK_BYTES),
    ).toBe(3);

    const b0 = blockByteBounds(0, total);
    const b1 = blockByteBounds(1, total);
    const b2 = blockByteBounds(2, total);
    const b3 = blockByteBounds(3, total);
    expect(b0).toEqual({ start: 0, end: SW_HEAD_BLOCK_BYTES - 1 });
    expect(b1.start).toBe(b0.end + 1);
    expect(b2.start).toBe(b1.end + 1);
    expect(b3.start).toBe(b2.end + 1);

    // Small file clamps cleanly at EOF
    expect(blockByteBounds(0, 123_456)).toEqual({ start: 0, end: 123_455 });
  });

  it("appends content hash query cleanly and scales head-only warmup budget by bitrate & distance", () => {
    expect(buildVersionedMediaUrl("/api/v1/media/tiktok/1/video", "abc123456789")).toBe(
      "/api/v1/media/tiktok/1/video?v=abc123456789",
    );
    expect(buildVersionedMediaUrl("/api/v1/media/tiktok/1/video", null)).toBe(
      "/api/v1/media/tiktok/1/video",
    );

    const heavy = { videoSizeBytes: 80 * 1024 * 1024, durationSec: 40 };
    expect(computePrefetchTargetBytes(heavy, 1)).toBe(2560 * 1024);
    expect(computePrefetchTargetBytes(heavy, 2)).toBe(2048 * 1024);
    expect(computePrefetchTargetBytes(heavy, 3)).toBe(1536 * 1024);
    expect(computePrefetchTargetBytes(heavy, 4)).toBe(1024 * 1024);

    expect(computePrefetchTargetBytes({ videoSizeBytes: 400_000, durationSec: 8 }, 2)).toBe(
      400_000,
    );
  });

  it("unlocks sequential preload once active video has >=5s smooth runway (>=50% on short clips) and pauses while buffering", () => {
    expect(
      isBufferHealthyForPreload({
        currentTime: 0,
        bufferedEnd: 2.0,
        duration: 8,
        readyState: 3,
        buffering: false,
      }),
    ).toBe(false);

    expect(
      isBufferHealthyForPreload({
        currentTime: 0.5,
        bufferedEnd: 4.5,
        duration: 8,
        readyState: 3,
        buffering: false,
      }),
    ).toBe(true);

    expect(
      isBufferHealthyForPreload({
        currentTime: 1,
        bufferedEnd: 4,
        duration: 276,
        readyState: 3,
        buffering: false,
      }),
    ).toBe(false);

    expect(
      isBufferHealthyForPreload({
        currentTime: 1,
        bufferedEnd: 7,
        duration: 276,
        readyState: 3,
        buffering: false,
      }),
    ).toBe(true);

    expect(
      isBufferHealthyForPreload({
        currentTime: 2,
        bufferedEnd: 30,
        duration: 60,
        readyState: 4,
        buffering: true,
      }),
    ).toBe(false);
  });

  it("builds idempotent ?sw=0 bypass URLs while preserving content version hashes", () => {
    expect(buildSwBypassMediaUrl("/api/v1/media/tiktok/1/video?v=abc123456789")).toBe(
      "/api/v1/media/tiktok/1/video?v=abc123456789&sw=0",
    );
    expect(buildSwBypassMediaUrl("/api/v1/media/tiktok/1/video?v=abc123456789&sw=0")).toBe(
      "/api/v1/media/tiktok/1/video?v=abc123456789&sw=0",
    );
    expect(buildSwBypassMediaUrl("/api/v1/media/tiktok/1/video")).toBe(
      "/api/v1/media/tiktok/1/video?sw=0",
    );
    expect(buildSwBypassMediaUrl(null)).toBeNull();
  });

  it("adapts RAM/Disk/per-video budgets automatically for desktop, mobile, low storage quota, and Save-Data", () => {
    const desktop = resolvePrefetchBudget({
      saveData: false,
      effectiveType: "4g",
      deviceMemoryGb: 8,
      isMobileViewport: false,
      storageQuotaBytes: 10 * 1024 * 1024 * 1024,
      storageUsageBytes: 100 * 1024 * 1024,
    });
    expect(desktop.enabled).toBe(true);
    expect(desktop.profile).toBe("desktop");
    expect(desktop.lookaheadCount).toBe(DEFAULT_LOOKAHEAD_VIDEOS);
    expect(desktop.ramBudgetBytes).toBe(32 * 1024 * 1024);
    expect(desktop.diskBudgetBytes).toBe(250 * 1024 * 1024);
    expect(desktop.perVideoMaxSec).toBe(90);
    expect(desktop.perVideoMaxBytes).toBe(30 * 1024 * 1024);

    const mobile = resolvePrefetchBudget({
      saveData: false,
      effectiveType: "4g",
      deviceMemoryGb: 4,
      isMobileViewport: true,
      storageQuotaBytes: 4 * 1024 * 1024 * 1024,
      storageUsageBytes: 0,
    });
    expect(mobile.enabled).toBe(true);
    expect(mobile.profile).toBe("mobile");
    expect(mobile.ramBudgetBytes).toBe(16 * 1024 * 1024);
    expect(mobile.diskBudgetBytes).toBe(96 * 1024 * 1024);
    expect(mobile.perVideoMaxSec).toBe(45);
    expect(mobile.mp4ChunkBytes).toBe(1024 * 1024);

    // Constrained device storage clamps disk budget to <= 10% of remaining quota
    const lowDisk = resolvePrefetchBudget({
      saveData: false,
      effectiveType: "4g",
      deviceMemoryGb: 8,
      isMobileViewport: false,
      storageQuotaBytes: 500 * 1024 * 1024,
      storageUsageBytes: 100 * 1024 * 1024,
    });
    expect(lowDisk.diskBudgetBytes).toBe(40 * 1024 * 1024);

    const saveData = resolvePrefetchBudget({ saveData: true });
    expect(saveData.enabled).toBe(false);
    expect(saveData.profile).toBe("disabled");
  });

  it("matches HLS tier dynamically to quality mode & observed ABR height", () => {
    expect(resolvePreferredHlsTier("540p", 1440)).toBe("540p");
    expect(resolvePreferredHlsTier("1080p", 540)).toBe("1080p");
    expect(resolvePreferredHlsTier("1440p", 540)).toBe("1440p");
    expect(resolvePreferredHlsTier("auto", 1440)).toBe("1440p");
    expect(resolvePreferredHlsTier("auto", 1290)).toBe("1440p");
    expect(resolvePreferredHlsTier("auto", 1080)).toBe("1080p");
    expect(resolvePreferredHlsTier("auto", 720)).toBe("1080p");
    expect(resolvePreferredHlsTier("auto", 540)).toBe("540p");
    expect(resolvePreferredHlsTier("auto", null)).toBe("540p");
  });

  it("picks the exact orientation-safe HLS level index for 2-tier and 3-tier playlists", () => {
    const portrait3 = [
      { width: 540, height: 960, bitrate: 1_000_000 },
      { width: 1080, height: 1920, bitrate: 2_500_000 },
      { width: 1440, height: 2560, bitrate: 5_100_000 },
    ];
    expect(resolveHlsLevelIndex(portrait3, "auto")).toBe(-1);
    expect(resolveHlsLevelIndex(portrait3, "540p")).toBe(0);
    expect(resolveHlsLevelIndex(portrait3, "1080p")).toBe(1);
    expect(resolveHlsLevelIndex(portrait3, "1440p")).toBe(2);

    // Selecting 1440p on a 2-tier (1080p max) source gracefully locks to 1080p
    const landscape2 = [
      { width: 960, height: 540, bitrate: 1_000_000 },
      { width: 1920, height: 1080, bitrate: 2_500_000 },
    ];
    expect(resolveHlsLevelIndex(landscape2, "1080p")).toBe(1);
    expect(resolveHlsLevelIndex(landscape2, "1440p")).toBe(1);
  });

  it("builds a 5-video progressive plan that bypasses next1Ready on hidden tabs and defers tail during rerank", () => {
    const desktopBudget = resolvePrefetchBudget({
      saveData: false,
      effectiveType: "4g",
      deviceMemoryGb: 8,
      isMobileViewport: false,
    });
    const feed = Array.from({ length: 8 }, (_, idx) =>
      makeMockVideo(idx, {
        durationSec: idx === 0 ? 600 : 18,
        videoSizeBytes: idx === 0 ? 120 * 1024 * 1024 : 5 * 1024 * 1024,
        hlsUrl: idx === 0 || idx === 2 ? `/api/v1/media/douyin/v${idx}/hls/master.m3u8` : null,
        hlsReady: idx === 0 || idx === 2,
      }),
    );

    // Visible tab waits for next1Ready so DOM <video preload="auto"> isn't starved
    expect(
      buildProgressivePrefetchPlan(feed, 0, {
        isHidden: false,
        next1Ready: false,
        budget: desktopBudget,
      }),
    ).toBeNull();

    // Hidden tab bypasses next1Ready and caps lookahead strictly at active + 5 upcoming videos (+1..+5)
    const hiddenPlan = buildProgressivePrefetchPlan(feed, 0, {
      isHidden: true,
      next1Ready: false,
      activeCurrentTimeSec: 34,
      qualityMode: "auto",
      observedHlsHeight: 1080,
      budget: desktopBudget,
    });
    expect(hiddenPlan).not.toBeNull();
    expect(hiddenPlan!.mode).toBe("background");
    expect(hiddenPlan!.items).toHaveLength(6); // active (0) + 5 upcoming (+1..+5)
    expect(hiddenPlan!.items.map((item) => item.rankOffset)).toEqual([0, 1, 2, 3, 4, 5]);

    // Active long HLS starts from currentTime=34s, caps at +90s (124s), and stays on observed 1080p tier!
    const activeItem = hiddenPlan!.items[0];
    expect(activeItem.kind).toBe("hls");
    if (activeItem.kind === "hls") {
      expect(activeItem.startSec).toBe(34);
      expect(activeItem.maxSec).toBe(124);
      expect(activeItem.startupTier).toBe("1080p");
      expect(activeItem.deepTier).toBe("1080p");
    }

    // Upcoming HLS (+2) starts on 540p for instant ABR startLevel=0, then deepens on observed 1080p!
    const hls2 = hiddenPlan!.items[2];
    expect(hls2.kind).toBe("hls");
    if (hls2.kind === "hls") {
      expect(hls2.startSec).toBe(0);
      expect(hls2.maxSec).toBe(18); // Full short clip!
      expect(hls2.startupTier).toBe("540p");
      expect(hls2.deepTier).toBe("1080p");
    }

    // During brief rerank window after tab hide, only pinned slides (active & +1) are warmed
    const deferredPlan = buildProgressivePrefetchPlan(feed, 0, {
      isHidden: true,
      next1Ready: false,
      deferTailBehindActivePlusOne: true,
      budget: desktopBudget,
    });
    expect(deferredPlan!.items.map((item) => item.rankOffset)).toEqual([0, 1]);
  });
});

describe("rub-media-sw.js v10 2-tier RAM+Disk cache & progressive multi-wave buffering", () => {
  function createSharedCachesMock() {
    const cacheBuckets = new Map<string, Map<string, Response>>();
    const cachesMock = {
      async open(name: string) {
        let bucket = cacheBuckets.get(name);
        if (!bucket) {
          bucket = new Map();
          cacheBuckets.set(name, bucket);
        }
        return {
          async match(key: string) {
            const hit = bucket!.get(key);
            return hit ? hit.clone() : undefined;
          },
          async put(key: string, resp: Response) {
            // Mirror real Fetch/Cache API spec: reject HTTP 206 Partial Content!
            if (resp.status === 206) {
              throw new TypeError("Partial response (status code 206) is unsupported");
            }
            bucket!.set(key, resp.clone());
          },
          async delete(key: string) {
            return bucket!.delete(key);
          },
          async keys() {
            return Array.from(bucket!.keys()).map((url) => new Request(url));
          },
        };
      },
      async keys() {
        return Array.from(cacheBuckets.keys());
      },
      async delete(name: string) {
        return cacheBuckets.delete(name);
      },
    };
    return { cacheBuckets, cachesMock };
  }

  function loadSwHarness(
    upstreamFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
    sharedCaches?: ReturnType<typeof createSharedCachesMock>,
  ) {
    const swPath = path.resolve(process.cwd(), "public/rub-media-sw.js");
    const code = fs.readFileSync(swPath, "utf8");
    const listeners = new Map<string, Array<(event: any) => void>>();
    const { cacheBuckets, cachesMock } = sharedCaches ?? createSharedCachesMock();
    const waitUntilPromises: Array<Promise<unknown>> = [];

    const selfMock: Record<string, unknown> = {
      location: { origin: "https://rub.mexxai.com" },
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() },
      addEventListener(type: string, fn: (event: any) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    };
    selfMock.self = selfMock;

    const sandbox = {
      ...selfMock,
      caches: cachesMock,
      fetch: upstreamFetch,
      URL,
      Headers,
      Request,
      Response,
      AbortController,
      TextDecoder,
      Uint8Array,
      Promise,
      Number,
      String,
      Boolean,
      Math,
      Set,
      Map,
      Array,
      encodeURIComponent,
    };

    vm.runInNewContext(code, sandbox, { filename: "rub-media-sw.js" });

    return {
      cacheBuckets,
      waitUntilPromises,
      async waitForHydration() {
        await new Promise((resolve) => setTimeout(resolve, 10));
      },
      async flushWaitUntil() {
        await Promise.allSettled(waitUntilPromises.splice(0));
      },
      dispatchFetch(url: string, headers: Record<string, string> = {}) {
        let responsePromise: Promise<Response> | null = null;
        const req = new Request(url, { method: "GET", headers });
        const event = {
          request: req,
          respondWith(p: Promise<Response> | Response) {
            responsePromise = Promise.resolve(p);
          },
        };
        for (const fn of listeners.get("fetch") ?? []) fn(event);
        return responsePromise;
      },
      dispatchMessage(data: unknown) {
        const event = {
          data,
          waitUntil(p: Promise<unknown>) {
            waitUntilPromises.push(Promise.resolve(p));
          },
        };
        for (const fn of listeners.get("message") ?? []) fn(event);
      },
    };
  }

  it("warms HLS + MP4 heads strictly one-by-one, serves instant hits from RAM, and never intercepts misses once hydrated", async () => {
    const totalSize = 5 * 1024 * 1024;
    const headLen = 512 * 1024;
    const makePayload = (seed: number) => {
      const buf = new Uint8Array(headLen);
      for (let i = 0; i < headLen; i += 1) buf[i] = (i + seed) & 0xff;
      return buf;
    };
    const payloads = new Map<string, Uint8Array>([
      ["/api/v1/media/tiktok/v2/video?v=222222222222", makePayload(2)],
      ["/api/v1/media/tiktok/v4/video?v=444444444444", makePayload(4)],
    ]);
    const hlsBodies = new Map<string, { body: string; type: string }>([
      [
        "/api/v1/media/douyin/v3/hls/master.m3u8",
        {
          body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nv540p.m3u8\n",
          type: "application/vnd.apple.mpegurl; charset=utf-8",
        },
      ],
      [
        "/api/v1/media/douyin/v3/hls/v540p.m3u8",
        {
          body: "#EXTM3U\n#EXTINF:2.0,\nv540p_seg_0000.ts\n#EXTINF:2.0,\nv540p_seg_0001.ts\n",
          type: "application/vnd.apple.mpegurl; charset=utf-8",
        },
      ],
      [
        "/api/v1/media/douyin/v3/hls/v540p_seg_0000.ts",
        { body: "SEG0-BYTES", type: "video/mp2t" },
      ],
    ]);

    let concurrent = 0;
    let maxConcurrent = 0;
    const fetchOrder: string[] = [];

    const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl, "https://rub.mexxai.com");
      const range = new Headers(init?.headers).get("Range") ?? "";
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      fetchOrder.push(`${parsed.pathname}${parsed.search}|${range}`);
      await new Promise((resolve) => setTimeout(resolve, 6));
      concurrent -= 1;

      const hls = hlsBodies.get(parsed.pathname);
      if (hls) {
        return new Response(hls.body, {
          status: 200,
          headers: { "Content-Type": hls.type, ETag: '"etag-hls"' },
        });
      }

      const data = payloads.get(`${parsed.pathname}${parsed.search}`);
      if (!data) {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          status: 200,
          headers: { "Content-Type": "image/jpeg" },
        });
      }
      return new Response(data, {
        status: 206,
        headers: {
          "Content-Type": "video/mp4",
          "Content-Range": `bytes 0-${data.byteLength - 1}/${totalSize}`,
          "Content-Length": String(data.byteLength),
          "X-Media-Size": String(totalSize),
          ETag: '"etag-head"',
        },
      });
    };

    const sw = loadSwHarness(mockFetch);
    await sw.waitForHydration();

    const v1Url = "https://rub.mexxai.com/api/v1/media/tiktok/v1/video?v=111111111111";
    const v2Url = "https://rub.mexxai.com/api/v1/media/tiktok/v2/video?v=222222222222";
    const v3Hls = "https://rub.mexxai.com/api/v1/media/douyin/v3/hls/master.m3u8?v=333333333333";
    const v4Url = "https://rub.mexxai.com/api/v1/media/tiktok/v4/video?v=444444444444";

    // Uncached active video MUST NOT be intercepted (direct native C++ streaming!)
    expect(sw.dispatchFetch(v1Url, { Range: "bytes=0-" })).toBeNull();

    // Activate healthy buffer -> sequentially warm v2 (MP4) -> v3 (HLS) -> v4 (MP4)!
    sw.dispatchMessage({ type: "SET_ACTIVE_MEDIA", url: v1Url });
    sw.dispatchMessage({ type: "SET_ACTIVE_BUFFER_HEALTH", healthy: true });
    sw.dispatchMessage({
      type: "WARM_HEAD_QUEUE",
      queue: [
        { kind: "mp4", url: v2Url, sizeBytes: totalSize, targetBytes: headLen },
        { kind: "hls", hlsUrl: v3Hls },
        { kind: "mp4", url: v4Url, sizeBytes: totalSize, targetBytes: headLen },
      ],
    });

    await sw.flushWaitUntil();

    expect(maxConcurrent).toBe(1);
    expect(fetchOrder).toEqual([
      `/api/v1/media/tiktok/v2/video?v=222222222222|bytes=0-${headLen - 1}`,
      "/api/v1/media/douyin/v3/hls/master.m3u8?v=333333333333|",
      "/api/v1/media/douyin/v3/hls/v540p.m3u8|",
      "/api/v1/media/douyin/v3/hls/v540p_seg_0000.ts|",
      `/api/v1/media/tiktok/v4/video?v=444444444444|bytes=0-${headLen - 1}`,
    ]);

    const hitResp = await sw.dispatchFetch(v2Url, { Range: "bytes=0-" });
    expect(hitResp).not.toBeNull();
    expect(hitResp!.status).toBe(206);
    expect(hitResp!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v10:head-hit");
    const hitBytes = new Uint8Array(await hitResp!.arrayBuffer());
    expect(
      Buffer.compare(
        Buffer.from(hitBytes),
        Buffer.from(payloads.get("/api/v1/media/tiktok/v2/video?v=222222222222")!),
      ),
    ).toBe(0);

    const seg0Hit = await sw.dispatchFetch("https://rub.mexxai.com/api/v1/media/douyin/v3/hls/v540p_seg_0000.ts");
    expect(seg0Hit).not.toBeNull();
    expect(seg0Hit!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v10:hls-hit");
    expect(await seg0Hit!.text()).toBe("SEG0-BYTES");
    expect(sw.dispatchFetch("https://rub.mexxai.com/api/v1/media/douyin/v3/hls/v540p_seg_0001.ts")).toBeNull();

    // Follow-up MP4 Range past the warmed head MUST NOT be intercepted
    expect(sw.dispatchFetch(v2Url, { Range: `bytes=${headLen}-` })).toBeNull();
    // Explicit ?sw=0 bypass MUST NOT be intercepted
    expect(sw.dispatchFetch(`${v2Url}&sw=0`, { Range: "bytes=0-" })).toBeNull();

    // INVALIDATE_MEDIA_URL evicts from BOTH RAM and Disk cleanly
    sw.dispatchMessage({ type: "INVALIDATE_MEDIA_URL", url: v2Url });
    await sw.flushWaitUntil();
    expect(sw.dispatchFetch(v2Url, { Range: "bytes=0-" })).toBeNull();
  });

  it("deepens HLS + chunked MP4 wave-by-wave, matches 1080p tier, and survives SW termination via Disk Cache API", async () => {
    const sharedCaches = createSharedCachesMock();
    const mp4Chunk = 512 * 1024;
    const mp4Total = 1200 * 1024; // 3 chunks: 512K + 512K + 176K
    const fullMp4 = new Uint8Array(mp4Total);
    for (let i = 0; i < mp4Total; i += 1) fullMp4[i] = (i * 7 + 13) & 0xff;

    const hlsMap = new Map<string, { body: string; type: string }>([
      [
        "/api/v1/media/douyin/hls1/hls/master.m3u8",
        {
          body: [
            "#EXTM3U",
            "#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=540x960",
            "v540p.m3u8",
            "#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1080x1920",
            "v1080p.m3u8",
          ].join("\n"),
          type: "application/vnd.apple.mpegurl; charset=utf-8",
        },
      ],
      [
        "/api/v1/media/douyin/hls1/hls/v540p.m3u8",
        {
          body: [
            "#EXTM3U",
            "#EXTINF:2.0,",
            "v540p_seg_0000.ts",
            "#EXTINF:2.0,",
            "v540p_seg_0001.ts",
            "#EXTINF:2.0,",
            "v540p_seg_0002.ts",
            "#EXTINF:2.0,",
            "v540p_seg_0003.ts",
            "#EXTINF:2.0,",
            "v540p_seg_0004.ts",
          ].join("\n"),
          type: "application/vnd.apple.mpegurl; charset=utf-8",
        },
      ],
      [
        "/api/v1/media/douyin/hls1/hls/v1080p.m3u8",
        {
          body: [
            "#EXTM3U",
            "#EXTINF:2.0,",
            "v1080p_seg_0000.ts",
            "#EXTINF:2.0,",
            "v1080p_seg_0001.ts",
            "#EXTINF:2.0,",
            "v1080p_seg_0002.ts",
            "#EXTINF:2.0,",
            "v1080p_seg_0003.ts",
            "#EXTINF:2.0,",
            "v1080p_seg_0004.ts",
          ].join("\n"),
          type: "application/vnd.apple.mpegurl; charset=utf-8",
        },
      ],
    ]);
    for (let i = 0; i < 5; i += 1) {
      hlsMap.set(`/api/v1/media/douyin/hls1/hls/v540p_seg_000${i}.ts`, {
        body: `540P-SEG-${i}`,
        type: "video/mp2t",
      });
      hlsMap.set(`/api/v1/media/douyin/hls1/hls/v1080p_seg_000${i}.ts`, {
        body: `1080P-SEG-${i}`,
        type: "video/mp2t",
      });
    }

    const fetchLog: string[] = [];
    let maxConcurrent = 0;
    let concurrent = 0;

    const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl, "https://rub.mexxai.com");
      const rangeHeader = new Headers(init?.headers).get("Range") ?? "";
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      fetchLog.push(`${parsed.pathname}|${rangeHeader}`);
      await new Promise((resolve) => setTimeout(resolve, 2));
      concurrent -= 1;

      const hls = hlsMap.get(parsed.pathname);
      if (hls) {
        return new Response(hls.body, {
          status: 200,
          headers: { "Content-Type": hls.type, ETag: '"hls-v1"' },
        });
      }

      if (parsed.pathname === "/api/v1/media/tiktok/mp4full/video") {
        const m = rangeHeader.match(/^bytes=(\d+)-(\d+)$/);
        if (m) {
          const start = Number(m[1]);
          const end = Math.min(mp4Total - 1, Number(m[2]));
          const slice = fullMp4.subarray(start, end + 1);
          return new Response(slice, {
            status: 206,
            headers: {
              "Content-Type": "video/mp4",
              "Content-Range": `bytes ${start}-${end}/${mp4Total}`,
              "Content-Length": String(slice.byteLength),
              "X-Media-Size": String(mp4Total),
              ETag: '"mp4-v1"',
            },
          });
        }
      }
      return new Response("not found", { status: 404 });
    };

    // SW instance #1: runs progressive background warmup and writes every segment/chunk to Disk Cache API
    const sw1 = loadSwHarness(mockFetch, sharedCaches);
    await sw1.waitForHydration();

    const mp4Url = "https://rub.mexxai.com/api/v1/media/tiktok/mp4full/video?v=aaaaaaaaaaaa";
    const hlsUrl = "https://rub.mexxai.com/api/v1/media/douyin/hls1/hls/master.m3u8?v=bbbbbbbbbbbb";

    sw1.dispatchMessage({
      type: "WARM_PROGRESSIVE_QUEUE",
      forceAllow: true,
      plan: {
        mode: "background",
        items: [
          {
            kind: "hls",
            rankOffset: 1,
            hlsUrl,
            startupTier: "540p",
            deepTier: "1080p",
            startSec: 0,
            wave1Sec: 4,
            maxSec: 10,
            stepSec: 4,
          },
          {
            kind: "mp4",
            rankOffset: 2,
            url: mp4Url,
            sizeBytes: mp4Total,
            startByte: 0,
            wave1Bytes: mp4Chunk,
            maxBytes: mp4Total,
            chunkBytes: mp4Chunk,
          },
        ],
      },
    });

    // Must register waitUntil so Chrome keeps the background worker alive cleanly!
    expect(sw1.waitUntilPromises.length).toBeGreaterThan(0);
    await sw1.flushWaitUntil();

    // Strictly sequential (never congests upload)
    expect(maxConcurrent).toBe(1);
    // Wave 1 warmed HLS 540p startup + 1080p handoff AND MP4 Chunk 0 BEFORE Wave 2 deepened HLS 1080p & MP4 Chunk 1/2!
    const mp4Chunk0Idx = fetchLog.indexOf(`/api/v1/media/tiktok/mp4full/video|bytes=0-${mp4Chunk - 1}`);
    const hlsDeepSeg4Idx = fetchLog.indexOf("/api/v1/media/douyin/hls1/hls/v1080p_seg_0004.ts|");
    const mp4Chunk2Idx = fetchLog.indexOf(
      `/api/v1/media/tiktok/mp4full/video|bytes=${mp4Chunk * 2}-${mp4Total - 1}`,
    );
    expect(mp4Chunk0Idx).toBeGreaterThan(0);
    expect(hlsDeepSeg4Idx).toBeGreaterThan(mp4Chunk0Idx);
    expect(mp4Chunk2Idx).toBeGreaterThan(mp4Chunk0Idx);

    // Now simulate Chrome KILLING SW #1 while tab was hidden and cold-starting a brand-new SW #2 (empty RAM!)
    let sw2NetworkCalls = 0;
    const sw2 = loadSwHarness(async () => {
      sw2NetworkCalls += 1;
      return new Response("unexpected network call", { status: 500 });
    }, sharedCaches);

    // Cold wake (BEFORE waitForHydration!): very first fetch MUST STILL HIT DISK CACHE with 0 network calls!
    const coldHlsHit = await sw2.dispatchFetch(
      "https://rub.mexxai.com/api/v1/media/douyin/hls1/hls/v1080p_seg_0004.ts",
    );
    expect(coldHlsHit).not.toBeNull();
    expect(coldHlsHit!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v10:disk-hls-hit");
    expect(await coldHlsHit!.text()).toBe("1080P-SEG-4");

    // Second fetch for same segment is now promoted to hot RAM (<1ms)!
    const promotedHlsHit = await sw2.dispatchFetch(
      "https://rub.mexxai.com/api/v1/media/douyin/hls1/hls/v1080p_seg_0004.ts",
    );
    expect(promotedHlsHit!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v10:hls-hit");

    // Chunked MP4 reads across ALL 3 chunks (0..512K, 512K..1024K, 1024K..EOF) straight from Disk -> 206!
    const c0 = await sw2.dispatchFetch(mp4Url, { Range: "bytes=0-" });
    const c1 = await sw2.dispatchFetch(mp4Url, { Range: `bytes=${mp4Chunk}-` });
    const c2 = await sw2.dispatchFetch(mp4Url, { Range: `bytes=${mp4Chunk * 2}-` });
    expect(c0!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v10:disk-chunk-hit");
    expect(c1!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v10:disk-chunk-hit");
    expect(c2!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v10:disk-chunk-hit");
    const stitched = Buffer.concat([
      Buffer.from(await c0!.arrayBuffer()),
      Buffer.from(await c1!.arrayBuffer()),
      Buffer.from(await c2!.arrayBuffer()),
    ]);
    expect(Buffer.compare(stitched, Buffer.from(fullMp4))).toBe(0);

    // Zero network requests needed after SW restart!
    expect(sw2NetworkCalls).toBe(0);

    // Uncached URL after hydration returns null synchronously (zero interception!)
    expect(
      sw2.dispatchFetch("https://rub.mexxai.com/api/v1/media/tiktok/uncached/video?v=999999999999", {
        Range: "bytes=0-",
      }),
    ).toBeNull();

    // CLEAR_MEDIA_CACHE (logout / 401) wipes both RAM and Disk Cache API completely
    sw2.dispatchMessage({ type: "CLEAR_MEDIA_CACHE" });
    await sw2.flushWaitUntil();
    expect(sharedCaches.cacheBuckets.has("rub-media-prefetch-v2")).toBe(false);
    expect(sw2.dispatchFetch(mp4Url, { Range: "bytes=0-" })).toBeNull();
  });

  it("supports WARM_IMMEDIATE_HEAD for cold-start video #0 before playback starts", async () => {
    const hlsBodies = new Map<string, { body: string; type: string }>([
      [
        "/api/v1/media/douyin/v0/hls/000000000000/master.m3u8",
        {
          body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nv540p.m3u8\n",
          type: "application/vnd.apple.mpegurl; charset=utf-8",
        },
      ],
      [
        "/api/v1/media/douyin/v0/hls/000000000000/v540p.m3u8",
        {
          body: "#EXTM3U\n#EXTINF:2.0,\nv540p_seg_0000.ts\n",
          type: "application/vnd.apple.mpegurl; charset=utf-8",
        },
      ],
      [
        "/api/v1/media/douyin/v0/hls/000000000000/v540p_seg_0000.ts",
        { body: "COLD-START-SEG0", type: "video/mp2t" },
      ],
    ]);

    const sw = loadSwHarness(async (input) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl, "https://rub.mexxai.com");
      const hit = hlsBodies.get(parsed.pathname);
      if (!hit) return new Response("missing", { status: 404 });
      return new Response(hit.body, {
        status: 200,
        headers: { "Content-Type": hit.type, ETag: '"etag-v0"' },
      });
    });

    sw.dispatchMessage({
      type: "WARM_IMMEDIATE_HEAD",
      item: {
        kind: "hls",
        hlsUrl: "https://rub.mexxai.com/api/v1/media/douyin/v0/hls/000000000000/master.m3u8",
      },
    });
    sw.dispatchMessage({
      type: "SET_ACTIVE_MEDIA",
      url: "https://rub.mexxai.com/api/v1/media/douyin/v0/video?v=000000000000",
    });

    await sw.flushWaitUntil();

    const segHit = await sw.dispatchFetch("https://rub.mexxai.com/api/v1/media/douyin/v0/hls/000000000000/v540p_seg_0000.ts");
    expect(segHit).not.toBeNull();
    expect(segHit!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v10:hls-hit");
    expect(await segHit!.text()).toBe("COLD-START-SEG0");
    expect(sw.dispatchFetch(
      "https://rub.mexxai.com/api/v1/media/douyin/v0/hls/ffffffffffff/v540p_seg_0000.ts",
    )).toBeNull();
  });
});
