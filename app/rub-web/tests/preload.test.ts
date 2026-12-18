import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { WarehouseVideo } from "../shared/contracts.js";
import { isVideoElementPlayable, resolveSlidePreloadMode } from "../src/lib/preload.js";
import {
  blockByteBounds,
  buildProgressivePrefetchPlan,
  buildSwBypassMediaUrl,
  buildVersionedMediaUrl,
  byteOffsetToBlockIndex,
  collectCacheWindowUrls,
  computePrefetchTargetBytes,
  DEFAULT_LOOKAHEAD_VIDEOS,
  DEFAULT_LOOKBEHIND_VIDEOS,
  isBufferHealthyForPreload,
  resolveHlsBackBufferLength,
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
    expect(resolveSlidePreloadMode({ ...base, index: 3, saveData: true })).toBe("metadata");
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

  it("prepares the incoming player during a drag unless Save-Data is on", () => {
    const base = {
      active: 2,
      settledActive: 1,
      activeReady: false,
      activeBuffering: true,
      next1Ready: false,
      forceNextPreload: true,
      saveData: false,
    };
    expect(resolveSlidePreloadMode({ ...base, index: 2 })).toBe("active");
    expect(resolveSlidePreloadMode({ ...base, index: 3 })).toBe("auto");
    expect(resolveSlidePreloadMode({ ...base, index: 3, saveData: true })).toBe("none");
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

  it("appends content hash query cleanly and estimates two seconds of MP4 within a single range", () => {
    expect(buildVersionedMediaUrl("/api/v1/media/tiktok/1/video", "abc123456789")).toBe(
      "/api/v1/media/tiktok/1/video?v=abc123456789",
    );
    expect(buildVersionedMediaUrl("/api/v1/media/tiktok/1/video", null)).toBe(
      "/api/v1/media/tiktok/1/video",
    );

    const chunk = 1024 * 1024;
    expect(computePrefetchTargetBytes({ videoSizeBytes: 80 * chunk, durationSec: 40 }, chunk))
      .toBe(chunk);
    expect(computePrefetchTargetBytes({ videoSizeBytes: 10 * chunk, durationSec: 40 }, chunk))
      .toBe(chunk / 2);
    expect(computePrefetchTargetBytes({ videoSizeBytes: 400_000, durationSec: 8 }, chunk))
      .toBe(256 * 1024);
    expect(computePrefetchTargetBytes({ videoSizeBytes: 80_000, durationSec: 1 }, chunk))
      .toBe(80_000);
    expect(computePrefetchTargetBytes({ durationSec: null }, chunk)).toBe(SW_HEAD_BLOCK_BYTES);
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

    expect(resolveHlsBackBufferLength({ isMobileViewport: false, deviceMemoryGb: 8 })).toBe(90);
    expect(resolveHlsBackBufferLength({ isMobileViewport: true, deviceMemoryGb: 4 })).toBe(45);
    expect(resolveHlsBackBufferLength({ saveData: true })).toBe(30);
  });

  it("collects 3 watched (-1..-3) and 5 upcoming (+1..+5) video URLs while skipping photo posts and anchoring on exercise slides", () => {
    const feed = Array.from({ length: 14 }, (_, idx) =>
      makeMockVideo(idx, idx === 4 || idx === 7 ? { mediaKind: "photo", videoUrl: null } : {}),
    );
    expect(DEFAULT_LOOKBEHIND_VIDEOS).toBe(3);
    expect(DEFAULT_LOOKAHEAD_VIDEOS).toBe(5);

    const win = collectCacheWindowUrls(feed, 5);
    expect(win.previousUrls).toEqual([
      "/api/v1/media/douyin/v3/video?v=ver000000003",
      "/api/v1/media/douyin/v2/video?v=ver000000002",
      "/api/v1/media/douyin/v1/video?v=ver000000001",
    ]);
    expect(win.upcomingUrls).toEqual([
      "/api/v1/media/douyin/v6/video?v=ver000000006",
      "/api/v1/media/douyin/v8/video?v=ver000000008",
      "/api/v1/media/douyin/v9/video?v=ver000000009",
      "/api/v1/media/douyin/v10/video?v=ver000000010",
      "/api/v1/media/douyin/v11/video?v=ver000000011",
    ]);

    // When active slide is an exercise right after video #5, keep video #5 inside previousUrls
    const exWin = collectCacheWindowUrls(feed, 5, { includeAnchorInPrevious: true });
    expect(exWin.previousUrls).toEqual([
      "/api/v1/media/douyin/v5/video?v=ver000000005",
      "/api/v1/media/douyin/v3/video?v=ver000000003",
      "/api/v1/media/douyin/v2/video?v=ver000000002",
    ]);
    expect(exWin.upcomingUrls).toHaveLength(5);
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

    const previewBytes = Math.ceil((5 * 1024 * 1024 * 2) / 18);
    // A native metadata-only player may never decode frame 0. Warm just its head.
    expect(
      buildProgressivePrefetchPlan(feed, 0, {
        isHidden: false,
        next1Ready: false,
        budget: desktopBudget,
      }),
    ).toMatchObject({ items: [{ rankOffset: 1, maxBytes: previewBytes }] });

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

    // Immediate next (+1) is also limited to its opening range when hidden.
    const next1Item = hiddenPlan!.items[1];
    expect(next1Item.kind).toBe("mp4");
    if (next1Item.kind === "mp4") {
      expect(next1Item.maxBytes).toBe(previewBytes);
      expect(next1Item.skipWave1).toBeUndefined();
    }

    // Upcoming HLS (+2) starts on 540p for instant ABR startLevel=0, capped strictly to opening head (wave1Sec=2s)
    const hls2 = hiddenPlan!.items[2];
    expect(hls2.kind).toBe("hls");
    if (hls2.kind === "hls") {
      expect(hls2.startSec).toBe(0);
      expect(hls2.wave1Sec).toBe(2);
      expect(hls2.maxSec).toBe(2);
      expect(hls2.startupTier).toBe("540p");
      expect(hls2.deepTier).toBe("1080p");
    }

    // Upcoming MP4 (+3..+5) stay capped at a single bitrate-based range so watched videos are not evicted
    for (const offset of [3, 4, 5]) {
      const tail = hiddenPlan!.items[offset];
      expect(tail.kind).toBe("mp4");
      if (tail.kind === "mp4") {
        expect(tail.wave1Bytes).toBe(previewBytes);
        expect(tail.maxBytes).toBe(tail.wave1Bytes);
      }
    }

    // Foreground plan with next1Ready=true does not skip Wave 1 on +1 either
    const fgPlan = buildProgressivePrefetchPlan(feed, 0, {
      isHidden: false,
      next1Ready: true,
      budget: desktopBudget,
    });
    expect(fgPlan).not.toBeNull();
    expect(fgPlan!.items.map((item) => item.rankOffset)).toEqual([1, 2, 3, 4, 5]);
    expect(fgPlan!.items[0]).toMatchObject({ kind: "mp4", maxBytes: previewBytes });
    const continued = buildProgressivePrefetchPlan(feed, 0, {
      isHidden: false,
      next1Ready: true,
      activeCurrentTimeSec: 20,
      budget: desktopBudget,
    });
    expect(continued?.items[0]).toMatchObject({ rankOffset: 0, startSec: 20, maxSec: 110 });

    for (const isHidden of [false, true]) {
      const plan = buildProgressivePrefetchPlan(feed, 1, {
        isHidden, next1Ready: true, budget: desktopBudget,
      });
      expect(plan?.items.find((item) => item.rankOffset === 1)).toMatchObject({
        kind: "hls",
        wave1Sec: 2,
        maxSec: 2,
      });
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

describe("rub-media-sw.js v11 2-tier RAM+Disk cache, write-through & pinned window", () => {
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
      ReadableStream,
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
          waitUntil(p: Promise<unknown>) {
            waitUntilPromises.push(Promise.resolve(p));
          },
        };
        for (const fn of listeners.get("fetch") ?? []) fn(event);
        return responsePromise;
      },
      dispatchMessage(data: unknown, postMessage?: (value: unknown) => void) {
        const event = {
          ports: postMessage ? [{ postMessage }] : [],
          data,
          waitUntil(p: Promise<unknown>) {
            waitUntilPromises.push(Promise.resolve(p));
          },
        };
        for (const fn of listeners.get("message") ?? []) fn(event);
      },
    };
  }

  it("changes preview breadth and quality for rapid, limited, and manual modes", () => {
    const clips = Array.from({ length: 7 }, (_, i) => makeMockVideo(i, {
      hlsReady: true, hlsUrl: "/api/v1/media/douyin/v" + i + "/hls/abcdef123456/master.m3u8",
    }));
    const opts = { isHidden: false, next1Ready: false, rapid: true, observedHlsHeight: 1440 };
    const quick = buildProgressivePrefetchPlan(clips, 0, opts)!;
    expect(quick.rapid).toBe(true);
    expect(quick.items.map(item => item.rankOffset)).toEqual([1, 2]);
    expect(quick.items.every(item => item.kind === "hls" && item.maxSec === 2)).toBe(true);
    const slow = buildProgressivePrefetchPlan(clips, 0, { ...opts, limited: true, activeCurrentTimeSec: 22 })!;
    expect(slow.items).toHaveLength(1);
    expect(slow.items[0]).toMatchObject({ rankOffset: 1, deepTier: "540p" });
    expect(slow.rapid).toBeUndefined();
    const manual = buildProgressivePrefetchPlan(clips, 0, { ...opts, limited: true, qualityMode: "1080p" })!;
    expect(manual.items[0]).toMatchObject({ startupTier: "1080p", deepTier: "1080p" });
  });

  it("overlaps two delayed Auto openings without widening manual, hidden or mixed plans", () => {
    const clips = [0, 1, 2].map((i) => makeMockVideo(i, {
      hlsReady: true,
      hlsUrl: `/api/v1/media/tiktok/v${i}/hls/abcdef123456/master.m3u8`,
    }));
    const opts = { limited: true, highLatency: true, isHidden: false, next1Ready: false };
    const delayed = buildProgressivePrefetchPlan(clips, 0, opts)!;
    expect(delayed.rapid).toBe(true);
    expect(delayed.items.map((item) => item.rankOffset)).toEqual([1, 2]);
    expect(delayed.items.every((item) => item.kind === "hls" &&
      item.startupTier === "540p" && item.maxSec === 2)).toBe(true);
    const manual = buildProgressivePrefetchPlan(clips, 0, { ...opts, qualityMode: "1080p" })!;
    expect(manual.items).toHaveLength(1);
    const hidden = buildProgressivePrefetchPlan(clips, 0, { ...opts, isHidden: true })!;
    expect(hidden.items.map((item) => item.rankOffset)).toEqual([0, 1]);
    expect(hidden.rapid).toBeUndefined();
    const mixed = [clips[0]!, clips[1]!, makeMockVideo(4, { hlsReady: false })];
    expect(buildProgressivePrefetchPlan(mixed, 0, opts)!.items).toHaveLength(1);
  });

  it("starts both rapid previews concurrently and ignores a repeated plan", async () => {
    const items = [1, 2].map((rankOffset) => ({
      kind: "hls", rankOffset, wave1Sec: 2, maxSec: 2,
      hlsUrl: `/api/v1/media/tiktok/v${rankOffset}/hls/abcdef123456/master.m3u8`,
    }));
    const urls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const sw = loadSwHarness(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("master.m3u8")) {
        await gate;
        return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nv540p.m3u8");
      }
      if (url.endsWith(".m3u8")) {
        return new Response("#EXTM3U\n#EXTINF:1.96,\nv540p_seg_0000.ts\n#EXTINF:2,\nv540p_seg_0001.ts");
      }
      return new Response("video");
    });
    const msg = { type: "WARM_PROGRESSIVE_QUEUE", forceAllow: true,
      plan: { mode: "foreground", rapid: true, items } };
    sw.dispatchMessage(msg);
    // Neither opening waits for the master responses before fetching the
    // warehouse's guaranteed first variant and first segment.
    await vi.waitFor(() => expect(urls).toHaveLength(6));
    sw.dispatchMessage(msg);
    release();
    await sw.flushWaitUntil();
    expect(urls).toHaveLength(6);
    expect(urls.filter((url) => url.endsWith("_0000.ts"))).toHaveLength(2);
    expect(urls.some((url) => url.endsWith("_0001.ts"))).toBe(false);
  });

  it("shares an opening with the player and reuses full native ranges across a cold wake", async () => {
    const base = "https://rub.mexxai.com/api/v1/media/tiktok/v1/hls/abcdef123456/";
    const segment = base + "v540p_seg_0000.ts";
    const disk = createSharedCachesMock();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const net = vi.fn(async (input: RequestInfo | URL) => {
      await gate;
      return new Response("test", { headers: {
        "Content-Type": String(input).endsWith(".ts") ? "video/mp2t" : "application/vnd.apple.mpegurl",
        ETag: '"test"',
      } });
    });
    const sw = loadSwHarness(net, disk);
    await sw.waitForHydration();
    sw.dispatchMessage({ type: "WARM_IMMEDIATE_HEAD",
      item: { kind: "hls", hlsUrl: base + "master.m3u8", parallel: true } });
    await vi.waitFor(() => expect(net).toHaveBeenCalledTimes(3));
    const player = sw.dispatchFetch(segment);
    const native = sw.dispatchFetch(segment, { Range: "bytes=0-" });
    release();
    expect(await (await player)!.text()).toBe("test");
    expect(await (await native)!.text()).toBe("test");
    await sw.flushWaitUntil();
    const cold = loadSwHarness(net, disk);
    await cold.waitForHydration();
    for (const worker of [sw, cold]) {
      const response = await worker.dispatchFetch(segment, { Range: "bytes=0-" });
      expect(response!.status).toBe(206);
      expect(response!.headers.get("Content-Range")).toBe("bytes 0-3/4");
      expect(response!.headers.get("Content-Type")).toBe("video/mp2t");
      expect(response!.headers.get("ETag")).toBe('"test"');
      expect(response!.headers.get("X-Rub-Join-Ms")).toBeNull();
      expect(await response!.text()).toBe("test");
      for (const range of ["bytes=1-", "bytes=0-1", "bytes=-2", "bytes=0-1,2-3"]) {
        expect(worker.dispatchFetch(segment, { Range: range })).toBeNull();
      }
      expect(worker.dispatchFetch(segment, { Range: "bytes=0-", "If-Range": '"test"' })).toBeNull();
      expect(worker.dispatchFetch(segment + "?sw=0", { Range: "bytes=0-" })).toBeNull();
    }
    expect(net).toHaveBeenCalledTimes(3);
  });

  it("keeps an incoming preview at activation and aborts abandoned openings on rerank", async () => {
    const base = "https://rub.mexxai.com/api/v1/media/tiktok/";
    const hlsUrl = base + "v2/hls/abcdef123456/master.m3u8";
    const video = (id: number) => base + "v" + id + "/video?v=abcdef123456";
    const net = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")));
      }));
    const sw = loadSwHarness(net);
    sw.dispatchMessage({ type: "SET_ACTIVE_MEDIA", url: video(0) });
    sw.dispatchMessage({ type: "SET_CACHE_WINDOW", upcomingUrls: [video(1), video(2)] });
    sw.dispatchMessage({
      type: "WARM_PROGRESSIVE_QUEUE", forceAllow: true,
      plan: { mode: "foreground", rapid: true, items: [1, 2].map((rankOffset) => ({
        rankOffset, kind: "hls", wave1Sec: 2, maxSec: 2,
        hlsUrl: hlsUrl.replace("/v2/", "/v" + rankOffset + "/"),
      })) },
    });
    await vi.waitFor(() => expect(net).toHaveBeenCalledTimes(6));
    sw.dispatchMessage({ type: "SET_ACTIVE_MEDIA", url: video(1) });
    sw.dispatchMessage({ type: "SET_CACHE_WINDOW", upcomingUrls: [video(2)] });
    expect(net.mock.calls.every(([, init]) => !init?.signal?.aborted)).toBe(true);
    sw.dispatchMessage({ type: "SET_CACHE_WINDOW", upcomingUrls: [video(3)] });
    for (const [url, init] of net.mock.calls) {
      expect(init?.signal?.aborted).toBe(String(url).includes("/tiktok/v2/"));
    }
    sw.dispatchMessage({ type: "CLEAR_MEDIA_CACHE" });
    await sw.flushWaitUntil();
  });

  it("shares one HLS request across warmup and two players, even if the queue is cancelled", async () => {
    const master = "https://rub.mexxai.com/api/v1/media/douyin/shared/hls/abcdef123456/master.m3u8";
    let finish!: (value: Response) => void;
    const net = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      new Promise<Response>(resolve => { finish = resolve; }));
    const sw = loadSwHarness(net);
    await sw.waitForHydration();
    sw.dispatchMessage({ type: "WARM_IMMEDIATE_HEAD", item: { kind: "hls", hlsUrl: master } });
    await vi.waitFor(() => expect(net).toHaveBeenCalledOnce());
    const first = sw.dispatchFetch(master);
    const second = sw.dispatchFetch(master);
    sw.dispatchMessage({ type: "SET_ACTIVE_MEDIA", url: "/api/v1/media/douyin/other/video?v=001122334455" });
    expect(net.mock.calls[0]![1]?.signal?.aborted).toBe(false);
    finish(new Response("shared"));
    expect(await (await first)!.text()).toBe("shared");
    expect(await (await second)!.text()).toBe("shared");
    await sw.flushWaitUntil();
    expect(await (await sw.dispatchFetch(master))!.text()).toBe("shared");
    expect(net).toHaveBeenCalledOnce();
  });

  it("forgets rejected HLS requests and cancels outstanding transfers at logout", async () => {
    const path = "https://rub.mexxai.com/api/v1/media/douyin/v5/hls/abcdef123456/v540p_seg_0001.ts";
    const net = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")));
      });
    }).mockRejectedValueOnce(new Error("connection lost"));
    const sw = loadSwHarness(net);
    await sw.waitForHydration();
    await expect(sw.dispatchFetch(path)).rejects.toThrow("connection lost");
    await sw.flushWaitUntil();
    const retried = sw.dispatchFetch(path);
    sw.dispatchMessage({ type: "CLEAR_MEDIA_CACHE" });
    await expect(retried).rejects.toThrow("cancelled");
    await sw.flushWaitUntil();
    expect(net).toHaveBeenCalledTimes(2);
  });

  it("streams only missing gaps for a large WebKit MP4 request and replays it from disk", async () => {
    const path = "https://rub.mexxai.com/api/v1/media/tiktok/big/video?v=abcdef123456";
    const data = new Uint8Array(5 * 1024 * 1024 + 73);
    for (let n = 0; n < data.length; n++) data[n] = (n * 31) % 251;
    const ranges: string[] = [];
    const disk = createSharedCachesMock();
    const sw = loadSwHarness(async (input, init) => {
      const range = new Headers(init?.headers ?? (input as Request).headers).get("Range")!;
      ranges.push(range);
      const [start, end] = range.slice(6).split("-").map(Number) as [number, number];
      return new Response(data.slice(start, end + 1), {
        status: 206, headers: {
          "Content-Range": `bytes ${start}-${end}/${data.length}`,
          "Content-Length": String(end - start + 1),
          "Content-Type": "video/mp4", ETag: '"abcdef123456012345678901"',
        },
      });
    }, disk);
    await sw.waitForHydration();
    for (const range of ["bytes=0-262143", "bytes=524288-786431"]) {
      await (await sw.dispatchFetch(path, { Range: range }))!.arrayBuffer();
      await sw.flushWaitUntil();
    }
    ranges.length = 0;
    const response = await sw.dispatchFetch(path, { Range: "bytes=0-99999999" });
    expect(response!.status).toBe(206);
    expect(response!.headers.get("Content-Range")).toBe(`bytes 0-${data.length - 1}/${data.length}`);
    expect(Buffer.compare(Buffer.from(await response!.arrayBuffer()), data)).toBe(0);
    expect(ranges).toEqual(["bytes=262144-524287", "bytes=786432-" + (data.length - 1)]);
    const offline = vi.fn(async () => new Response(null, { status: 503 }));
    const cold = loadSwHarness(offline, disk);
    await cold.waitForHydration();
    const replay = await cold.dispatchFetch(path, { Range: "bytes=123-99999999" });
    expect(Buffer.compare(Buffer.from(await replay!.arrayBuffer()), data.subarray(123))).toBe(0);
    expect(offline).not.toHaveBeenCalled();
    expect(cold.dispatchFetch(path, { Range: "bytes=0-99", "If-Range": '"changed"' })).toBeNull();
    expect(cold.dispatchFetch(path, { Range: "bytes=0-3,15-20" })).toBeNull();
  });

  it("aborts the pending MP4 gap on logout even after returning the prefix", async () => {
    const path = "/api/v1/media/tiktok/partial/video?v=abcdef123456";
    const net = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")));
      }));
    const sw = loadSwHarness(net);
    await new Promise((resolve) => sw.dispatchMessage({
      type: "IMPORT_IOS_MEDIA", job: { path, start: 0, end: 3, total: 8, data: new Uint8Array(4) },
    }, resolve));
    const response = await sw.dispatchFetch("https://rub.mexxai.com" + path, { Range: "bytes=0-7" });
    const reader = response!.body!.getReader();
    expect((await reader.read()).value?.length).toBe(4);
    await vi.waitFor(() => expect(net).toHaveBeenCalledOnce());
    sw.dispatchMessage({ type: "CLEAR_MEDIA_CACHE" });
    expect(net.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    await expect(reader.read()).rejects.toThrow("cancelled");
    await sw.flushWaitUntil();
  });

  it("rejects a changed MP4 version instead of mixing two assets", async () => {
    const path = "/api/v1/media/tiktok/small/video?v=abcdef123456";
    const sw = loadSwHarness(async () => new Response("abcd", {status: 206, headers: {
      "Content-Range": "bytes 4-7/8", "Content-Length": "4", ETag: '"changed"',
    }}));
    await sw.waitForHydration();
    await new Promise(resolve => sw.dispatchMessage({type: "IMPORT_IOS_MEDIA",
      job: {path, start: 0, end: 3, total: 8, data: new Uint8Array(4)}}, resolve));
    const response = await sw.dispatchFetch("https://rub.mexxai.com" + path, { Range: "bytes=0-7" });
    await expect(response!.arrayBuffer()).rejects.toThrow("Unexpected media range");
  });

  it("imports native background results and plays both formats after a cold wake without network", async () => {
    const net = vi.fn(async () => new Response(null, { status: 404 }));
    const disk = createSharedCachesMock();
    const sw = loadSwHarness(net, disk);
    await sw.waitForHydration();
    const base = "/api/v1/media/tiktok/v1/hls/abcdef123456/";
    const mp4 = "/api/v1/media/douyin/v2/video?v=abcdef123456";
    const plan = { items: [
      { kind: "hls", hlsUrl: base + "master.m3u8", rankOffset: 0,
        deepTier: "540p", startSec: 4, maxSec: 40 },
      { kind: "mp4", url: mp4, rankOffset: 1, startByte: 0, maxBytes: 4, sizeBytes: 20 },
    ] };
    const request = (worker: typeof sw, data: unknown) =>
      new Promise<any>((resolve) => worker.dispatchMessage(data, resolve));
    const jobs = await request(sw, { type: "PLAN_IOS_MEDIA", plan });
    expect(jobs).toHaveLength(13);
    expect(jobs[0].path).toBe(base + "v540p_seg_0002.ts");
    expect(jobs[12]).toEqual({ path: mp4, start: 0, end: 3, total: 20 });
    for (const job of [jobs[0], jobs[12]]) {
      expect(await request(sw, { type: "IMPORT_IOS_MEDIA",
        job: { ...job, data: new Uint8Array([1, 2, 3, 4]) } })).toBe(true);
    }
    const wake = loadSwHarness(net, disk);
    await wake.waitForHydration();
    const missing = await request(wake, { type: "PLAN_IOS_MEDIA", plan });
    expect(missing.some((job: any) => job.path === mp4 || job.path === jobs[0].path)).toBe(false);
    const origin = "https://rub.mexxai.com";
    const ts = await wake.dispatchFetch(origin + jobs[0].path);
    const range = await wake.dispatchFetch(origin + mp4, { Range: "bytes=1-3" });
    expect(ts?.headers.get("Content-Type")).toBe("video/mp2t");
    expect(range?.status).toBe(206);
    expect(new Uint8Array(await range!.arrayBuffer())).toEqual(new Uint8Array([2, 3, 4]));
    expect(net).not.toHaveBeenCalled();
    for (const job of [
      { ...jobs[12], end: 4 }, { ...jobs[0], path: base + "master.m3u8" },
      { ...jobs[12], path: "https://other.example" + mp4 },
    ]) {
      expect(await request(wake, { type: "IMPORT_IOS_MEDIA",
        job: { ...job, data: new Uint8Array(4) } })).toBe(false);
    }
  });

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

    // Tiny Range probe and explicit ?sw=0 bypass return null synchronously (zero interception)
    expect(sw.dispatchFetch(v1Url, { Range: "bytes=0-1" })).toBeNull();
    expect(sw.dispatchFetch(`${v1Url}&sw=0`, { Range: "bytes=0-" })).toBeNull();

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
    expect(hitResp!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:head-hit");
    const hitBytes = new Uint8Array(await hitResp!.arrayBuffer());
    expect(
      Buffer.compare(
        Buffer.from(hitBytes),
        Buffer.from(payloads.get("/api/v1/media/tiktok/v2/video?v=222222222222")!),
      ),
    ).toBe(0);

    const seg0Hit = await sw.dispatchFetch("https://rub.mexxai.com/api/v1/media/douyin/v3/hls/v540p_seg_0000.ts");
    expect(seg0Hit).not.toBeNull();
    expect(seg0Hit!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:hls-hit");
    expect(await seg0Hit!.text()).toBe("SEG0-BYTES");

    // Explicit ?sw=0 bypass MUST NOT be intercepted even when cached
    expect(sw.dispatchFetch(`${v2Url}&sw=0`, { Range: "bytes=0-" })).toBeNull();

    // INVALIDATE_MEDIA_URL evicts from BOTH RAM and Disk cleanly
    sw.dispatchMessage({ type: "INVALIDATE_MEDIA_URL", url: v2Url });
    await sw.flushWaitUntil();
    const afterInvalidate = await sw.dispatchFetch(v2Url, { Range: "bytes=0-" });
    expect(afterInvalidate!.headers.get("X-Rub-Accel")).toBeNull();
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
    expect(coldHlsHit!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:disk-hls-hit");
    expect(await coldHlsHit!.text()).toBe("1080P-SEG-4");

    // Second fetch for same segment is now promoted to hot RAM (<1ms)!
    const promotedHlsHit = await sw2.dispatchFetch(
      "https://rub.mexxai.com/api/v1/media/douyin/hls1/hls/v1080p_seg_0004.ts",
    );
    expect(promotedHlsHit!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:hls-hit");

    // Chunked MP4 reads across ALL 3 chunks (0..512K, 512K..1024K, 1024K..EOF) straight from Disk -> 206!
    const c0 = await sw2.dispatchFetch(mp4Url, { Range: "bytes=0-" });
    const c1 = await sw2.dispatchFetch(mp4Url, { Range: `bytes=${mp4Chunk}-` });
    const c2 = await sw2.dispatchFetch(mp4Url, { Range: `bytes=${mp4Chunk * 2}-` });
    expect(c0!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:disk-chunk-hit");
    expect(c1!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:disk-chunk-hit");
    expect(c2!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:disk-chunk-hit");
    const stitched = Buffer.concat([
      Buffer.from(await c0!.arrayBuffer()),
      Buffer.from(await c1!.arrayBuffer()),
      Buffer.from(await c2!.arrayBuffer()),
    ]);
    expect(Buffer.compare(stitched, Buffer.from(fullMp4))).toBe(0);

    // Zero network requests needed after SW restart!
    expect(sw2NetworkCalls).toBe(0);

    // Save-Data / zero disk budget disables write-through and skips interception synchronously
    sw2.dispatchMessage({ type: "CONFIGURE_BUDGET", diskBudgetBytes: 0 });
    await sw2.flushWaitUntil();
    expect(
      sw2.dispatchFetch("https://rub.mexxai.com/api/v1/media/tiktok/uncached/video?v=999999999999", {
        Range: "bytes=0-",
      }),
    ).toBeNull();
    expect(
      sw2.dispatchFetch("https://rub.mexxai.com/api/v1/media/douyin/uncached/hls/v540p_seg_0000.ts"),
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
    expect(segHit!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:hls-hit");
    expect(await segHit!.text()).toBe("COLD-START-SEG0");
    const staleMiss = await sw.dispatchFetch(
      "https://rub.mexxai.com/api/v1/media/douyin/v0/hls/ffffffffffff/v540p_seg_0000.ts",
    );
    expect(staleMiss!.status).toBe(404);
    expect(staleMiss!.headers.get("X-Rub-Accel")).toBeNull();
  });

  it("writes through watched HLS segments and MP4 206 chunks to RAM and Disk for instant replay", async () => {
    const sharedCaches = createSharedCachesMock();
    const mp4Body = new Uint8Array(256 * 1024);
    for (let i = 0; i < mp4Body.length; i += 1) mp4Body[i] = (i * 11 + 3) & 0xff;
    let upstreamHits = 0;

    const sw1 = loadSwHarness(async (input) => {
      upstreamHits += 1;
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("v1080p_seg_0000.ts")) {
        return new Response("WATCHED-HLS-SEG0", {
          status: 200,
          headers: { "Content-Type": "video/mp2t", ETag: '"s0"' },
        });
      }
      return new Response(mp4Body, {
        status: 206,
        headers: {
          "Content-Type": "video/mp4",
          "Content-Range": `bytes 0-${mp4Body.length - 1}/${mp4Body.length * 2}`,
          "Content-Length": String(mp4Body.length),
          "X-Media-Size": String(mp4Body.length * 2),
          ETag: '"m0"',
        },
      });
    }, sharedCaches);
    await sw1.waitForHydration();

    const hlsSeg = "https://rub.mexxai.com/api/v1/media/douyin/wt1/hls/111111111111/v1080p_seg_0000.ts";
    const mp4Url = "https://rub.mexxai.com/api/v1/media/tiktok/wt2/video?v=222222222222";

    const firstHls = await sw1.dispatchFetch(hlsSeg);
    expect(firstHls!.headers.get("X-Rub-Accel")).toBeNull();
    expect(await firstHls!.text()).toBe("WATCHED-HLS-SEG0");

    const firstMp4 = await sw1.dispatchFetch(mp4Url, { Range: "bytes=0-" });
    expect(firstMp4!.headers.get("X-Rub-Accel")).toBeNull();
    expect(new Uint8Array(await firstMp4!.arrayBuffer()).byteLength).toBe(mp4Body.length);
    await sw1.flushWaitUntil();
    expect(upstreamHits).toBe(2);

    // Replay inside same SW hits RAM with 0 upstream calls
    const replayHls = await sw1.dispatchFetch(hlsSeg);
    expect(replayHls!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:hls-hit");
    const replayMp4 = await sw1.dispatchFetch(mp4Url, { Range: "bytes=0-" });
    expect(replayMp4!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:head-hit");
    expect(upstreamHits).toBe(2);

    // After SW restart (empty RAM), both survive on Disk Cache API
    let sw2Hits = 0;
    const sw2 = loadSwHarness(async () => {
      sw2Hits += 1;
      return new Response("unexpected", { status: 500 });
    }, sharedCaches);
    await sw2.waitForHydration();
    const diskHls = await sw2.dispatchFetch(hlsSeg);
    expect(diskHls!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:disk-hls-hit");
    const diskMp4 = await sw2.dispatchFetch(mp4Url, { Range: "bytes=0-" });
    expect(diskMp4!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:disk-chunk-hit");
    expect(Buffer.compare(Buffer.from(await diskMp4!.arrayBuffer()), Buffer.from(mp4Body))).toBe(0);
    expect(sw2Hits).toBe(0);
  });

  it.each([3, 10])("evicts unpinned entries before %i watched videos, active and +1", async (count) => {
    const previous = Array.from({ length: count }, (_, index) => "prev" + (index + 1));
    const sharedCaches = createSharedCachesMock();
    const blockSize = 100 * 1024;
    const makeSeg = (fill: number) => new Uint8Array(blockSize).fill(fill);
    const segUrl = (id: string) =>
      `https://rub.mexxai.com/api/v1/media/douyin/${id}/hls/aaaaaaaaaaaa/v540p_seg_0000.ts`;
    const vidUrl = (id: string) => `https://rub.mexxai.com/api/v1/media/douyin/${id}/video?v=aaaaaaaaaaaa`;

    const sw1 = loadSwHarness(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const code = url.charCodeAt(url.indexOf("/douyin/") + 8);
      return new Response(makeSeg(code), {
        status: 200,
        headers: { "Content-Type": "video/mp2t", "Content-Length": String(blockSize) },
      });
    }, sharedCaches);
    await sw1.waitForHydration();
    sw1.dispatchMessage({ type: "CONFIGURE_BUDGET", diskBudgetBytes: blockSize * (count + 2) });
    await sw1.flushWaitUntil();

    // Seed older watched videos first, then newer unpinned (reranked-out) videos
    for (const id of [...previous.slice().reverse(), "stale1", "stale2"]) {
      const r = await sw1.dispatchFetch(segUrl(id));
      await r!.arrayBuffer();
      await sw1.flushWaitUntil();
    }

    sw1.dispatchMessage({ type: "SET_ACTIVE_MEDIA", url: vidUrl("active") });
    sw1.dispatchMessage({
      type: "SET_CACHE_WINDOW",
      previousUrls: previous.map(vidUrl),
      upcomingUrls: [vidUrl("next1"), vidUrl("next2")],
    });

    // The oldest watched video must survive both newer stale entries.
    for (const id of ["active", "next1"]) {
      const r = await sw1.dispatchFetch(segUrl(id));
      await r!.arrayBuffer();
      await sw1.flushWaitUntil();
    }

    const sw2 = loadSwHarness(async () => new Response("miss", { status: 404 }), sharedCaches);
    await sw2.waitForHydration();
    for (const kept of [...previous, "active", "next1"]) {
      const hit = await sw2.dispatchFetch(segUrl(kept));
      expect(hit!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:disk-hls-hit");
    }
    for (const evicted of ["stale1", "stale2"]) {
      const miss = await sw2.dispatchFetch(segUrl(evicted));
      expect(miss!.status).toBe(404);
      expect(miss!.headers.get("X-Rub-Accel")).toBeNull();
    }
  });

  it("stitches explicit MP4 ranges crossing contiguous cached chunk boundaries across RAM and Disk", async () => {
    const sharedCaches = createSharedCachesMock();
    const chunkSize = 256 * 1024;
    const totalSize = chunkSize * 2;
    const full = new Uint8Array(totalSize);
    for (let i = 0; i < totalSize; i += 1) full[i] = (i * 19 + 5) & 0xff;
    const mp4Url = "https://rub.mexxai.com/api/v1/media/tiktok/span1/video?v=cccccccccccc";
    let upstreamCalls = 0;

    const sw1 = loadSwHarness(async (input) => {
      upstreamCalls += 1;
      const req = input as Request;
      const m = req.headers.get("Range")?.match(/^bytes=(\d+)-(\d*)$/);
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Math.min(totalSize - 1, Number(m[2])) : Math.min(totalSize - 1, start + chunkSize - 1);
      const slice = full.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          "Content-Type": "video/mp4",
          "Content-Range": `bytes ${start}-${end}/${totalSize}`,
          "Content-Length": String(slice.byteLength),
          "X-Media-Size": String(totalSize),
        },
      });
    }, sharedCaches);
    await sw1.waitForHydration();

    // Populate chunk 0 and chunk 1 via write-through
    await (await sw1.dispatchFetch(mp4Url, { Range: "bytes=0-" }))!.arrayBuffer();
    await (await sw1.dispatchFetch(mp4Url, { Range: `bytes=${chunkSize}-` }))!.arrayBuffer();
    await sw1.flushWaitUntil();
    expect(upstreamCalls).toBe(2);

    // Cross-boundary explicit range from RAM
    const ramSpan = await sw1.dispatchFetch(mp4Url, { Range: "bytes=100000-400000" });
    expect(ramSpan!.status).toBe(206);
    expect(ramSpan!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:span-hit");
    expect(ramSpan!.headers.get("Content-Range")).toBe(`bytes 100000-400000/${totalSize}`);
    expect(Buffer.compare(Buffer.from(await ramSpan!.arrayBuffer()), Buffer.from(full.subarray(100000, 400001)))).toBe(0);
    expect(upstreamCalls).toBe(2);

    // Cross-boundary explicit range + EOF overshoot clamp after SW restart (from Disk)
    let sw2Calls = 0;
    const sw2 = loadSwHarness(async () => {
      sw2Calls += 1;
      return new Response("unexpected", { status: 500 });
    }, sharedCaches);
    await sw2.waitForHydration();
    const diskSpan = await sw2.dispatchFetch(mp4Url, { Range: "bytes=100000-999999" });
    expect(diskSpan!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v11:span-hit");
    expect(diskSpan!.headers.get("Content-Range")).toBe(`bytes 100000-${totalSize - 1}/${totalSize}`);
    expect(Buffer.compare(Buffer.from(await diskSpan!.arrayBuffer()), Buffer.from(full.subarray(100000)))).toBe(0);
    expect(sw2Calls).toBe(0);
  });

  it("warms +1..+5 heads before deepening active in foreground progressive mode", async () => {
    const fetchOrder: string[] = [];
    const makePlaylist = () =>
      "#EXTM3U\n#EXTINF:1.96,\nv540p_seg_0000.ts\n#EXTINF:2.0,\nv540p_seg_0001.ts\n";
    const sw = loadSwHarness(async (input) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const p = new URL(rawUrl).pathname;
      fetchOrder.push(p);
      if (p.endsWith("master.m3u8")) {
        return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000\nv540p.m3u8\n", {
          status: 200,
          headers: { "Content-Type": "application/vnd.apple.mpegurl" },
        });
      }
      if (p.endsWith("v540p.m3u8")) {
        return new Response(makePlaylist(), {
          status: 200,
          headers: { "Content-Type": "application/vnd.apple.mpegurl" },
        });
      }
      return new Response("TS", { status: 200, headers: { "Content-Type": "video/mp2t" } });
    });
    await sw.waitForHydration();

    sw.dispatchMessage({ type: "SET_ACTIVE_BUFFER_HEALTH", healthy: true });
    sw.dispatchMessage({
      type: "WARM_PROGRESSIVE_QUEUE",
      plan: {
        mode: "foreground",
        items: [
          {
            kind: "hls",
            rankOffset: 0,
            hlsUrl: "https://rub.mexxai.com/api/v1/media/douyin/act/hls/master.m3u8",
            startupTier: "540p",
            deepTier: "540p",
            startSec: 0,
            wave1Sec: 4,
            maxSec: 4,
            stepSec: 4,
          },
          {
            kind: "hls",
            rankOffset: 2,
            hlsUrl: "https://rub.mexxai.com/api/v1/media/douyin/up2/hls/master.m3u8",
            startupTier: "540p",
            deepTier: "1080p",
            startSec: 0,
            wave1Sec: 2,
            maxSec: 2,
            stepSec: 4,
          },
        ],
      },
    });
    await sw.flushWaitUntil();

    const up2Idx = fetchOrder.indexOf("/api/v1/media/douyin/up2/hls/v540p_seg_0000.ts");
    const actIdx = fetchOrder.indexOf("/api/v1/media/douyin/act/hls/v540p_seg_0000.ts");
    expect(up2Idx).toBeGreaterThan(-1);
    expect(fetchOrder.filter((url) => url.includes("/up2/") && url.endsWith(".ts"))).toHaveLength(1);
    expect(actIdx).toBeGreaterThan(up2Idx);
  });
});
