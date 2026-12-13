import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { resolveSlidePreloadMode } from "../src/lib/preload.js";
import {
  blockByteBounds,
  buildSwBypassMediaUrl,
  buildVersionedMediaUrl,
  byteOffsetToBlockIndex,
  computePrefetchTargetBytes,
  isBufferHealthyForPreload,
  SW_BLOCK1_BYTES,
  SW_HEAD_BLOCK_BYTES,
  SW_STEADY_BLOCK_BYTES,
} from "../src/lib/video-accelerator.js";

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
});

describe("video-accelerator block math & buffer health", () => {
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

    // High-bitrate 4K clip: +1 caps at 2.5 MiB, +2 at 2 MiB, +3 at 1.5 MiB, +4 at 1 MiB
    const heavy = { videoSizeBytes: 80 * 1024 * 1024, durationSec: 40 };
    expect(computePrefetchTargetBytes(heavy, 1)).toBe(2560 * 1024);
    expect(computePrefetchTargetBytes(heavy, 2)).toBe(2048 * 1024);
    expect(computePrefetchTargetBytes(heavy, 3)).toBe(1536 * 1024);
    expect(computePrefetchTargetBytes(heavy, 4)).toBe(1024 * 1024);

    // Tiny clip clamps to exact file size
    expect(computePrefetchTargetBytes({ videoSizeBytes: 400_000, durationSec: 8 }, 2)).toBe(
      400_000,
    );
  });

  it("unlocks sequential preload once active video has >=5s smooth runway (>=50% on short clips) and pauses while buffering", () => {
    // 8s short clip at 25% buffered: not ready yet
    expect(
      isBufferHealthyForPreload({
        currentTime: 0,
        bufferedEnd: 2.0,
        duration: 8,
        readyState: 3,
        buffering: false,
      }),
    ).toBe(false);

    // 8s short clip at 55% buffered with readyState 3: unlocks next slide!
    expect(
      isBufferHealthyForPreload({
        currentTime: 0.5,
        bufferedEnd: 4.5,
        duration: 8,
        readyState: 3,
        buffering: false,
      }),
    ).toBe(true);

    // Long 276s video with only 3s ahead: not yet
    expect(
      isBufferHealthyForPreload({
        currentTime: 1,
        bufferedEnd: 4,
        duration: 276,
        readyState: 3,
        buffering: false,
      }),
    ).toBe(false);

    // Long 276s video with 6s ahead & readyState 3: unlocks sequential lookahead immediately!
    expect(
      isBufferHealthyForPreload({
        currentTime: 1,
        bufferedEnd: 7,
        duration: 276,
        readyState: 3,
        buffering: false,
      }),
    ).toBe(true);

    // Buffering always returns false regardless of bufferedEnd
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
});

describe("rub-media-sw.js v6 sequential head-cache + direct native streaming", () => {
  function loadSwHarness(
    upstreamFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  ) {
    const swPath = path.resolve(process.cwd(), "public/rub-media-sw.js");
    const code = fs.readFileSync(swPath, "utf8");
    const listeners = new Map<string, Array<(event: any) => void>>();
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
            bucket!.set(key, resp.clone());
          },
          async delete(key: string) {
            return bucket!.delete(key);
          },
          async keys() {
            return Array.from(bucket!.keys());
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
        for (const fn of listeners.get("message") ?? []) fn({ data });
      },
    };
  }

  it("warms HLS + MP4 heads strictly one-by-one, serves instant hits from RAM, and never intercepts misses or tail ranges", async () => {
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
      await new Promise((resolve) => setTimeout(resolve, 8));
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

    await new Promise((resolve) => setTimeout(resolve, 120));

    // Strictly sequential: maxConcurrent === 1, in exact order v2 -> v3 HLS (master -> 540p -> seg0) -> v4!
    expect(maxConcurrent).toBe(1);
    expect(fetchOrder).toEqual([
      `/api/v1/media/tiktok/v2/video?v=222222222222|bytes=0-${headLen - 1}`,
      "/api/v1/media/douyin/v3/hls/master.m3u8?v=333333333333|",
      "/api/v1/media/douyin/v3/hls/v540p.m3u8|",
      "/api/v1/media/douyin/v3/hls/v540p_seg_0000.ts|",
      `/api/v1/media/tiktok/v4/video?v=444444444444|bytes=0-${headLen - 1}`,
    ]);

    // Swiping onto v2 gets an instant RAM 206 head hit for bytes=0-
    const hitResp = await sw.dispatchFetch(v2Url, { Range: "bytes=0-" });
    expect(hitResp).not.toBeNull();
    expect(hitResp!.status).toBe(206);
    expect(hitResp!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v8:head-hit");
    const hitBytes = new Uint8Array(await hitResp!.arrayBuffer());
    expect(Buffer.compare(Buffer.from(hitBytes), Buffer.from(payloads.get("/api/v1/media/tiktok/v2/video?v=222222222222")!))).toBe(0);

    // Swiping onto HLS v3 gets instant RAM hit for master + seg0, while seg1 passes straight through!
    const seg0Hit = await sw.dispatchFetch("https://rub.mexxai.com/api/v1/media/douyin/v3/hls/v540p_seg_0000.ts");
    expect(seg0Hit).not.toBeNull();
    expect(seg0Hit!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v8:hls-hit");
    expect(await seg0Hit!.text()).toBe("SEG0-BYTES");
    expect(sw.dispatchFetch("https://rub.mexxai.com/api/v1/media/douyin/v3/hls/v540p_seg_0001.ts")).toBeNull();

    // Follow-up MP4 Range past the warmed head MUST NOT be intercepted
    expect(sw.dispatchFetch(v2Url, { Range: `bytes=${headLen}-` })).toBeNull();

    // Explicit ?sw=0 bypass MUST NOT be intercepted
    expect(sw.dispatchFetch(`${v2Url}&sw=0`, { Range: "bytes=0-" })).toBeNull();

    // INVALIDATE_MEDIA_URL evicts cached head cleanly
    sw.dispatchMessage({ type: "INVALIDATE_MEDIA_URL", url: v2Url });
    expect(sw.dispatchFetch(v2Url, { Range: "bytes=0-" })).toBeNull();
  });

  it("supports WARM_IMMEDIATE_HEAD for cold-start video #0 before playback starts", async () => {
    const hlsBodies = new Map<string, { body: string; type: string }>([
      [
        "/api/v1/media/douyin/v0/hls/master.m3u8",
        {
          body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nv540p.m3u8\n",
          type: "application/vnd.apple.mpegurl; charset=utf-8",
        },
      ],
      [
        "/api/v1/media/douyin/v0/hls/v540p.m3u8",
        {
          body: "#EXTM3U\n#EXTINF:2.0,\nv540p_seg_0000.ts\n",
          type: "application/vnd.apple.mpegurl; charset=utf-8",
        },
      ],
      [
        "/api/v1/media/douyin/v0/hls/v540p_seg_0000.ts",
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

    // Even before SET_ACTIVE_BUFFER_HEALTH(true), WARM_IMMEDIATE_HEAD warms video #0
    sw.dispatchMessage({
      type: "WARM_IMMEDIATE_HEAD",
      item: {
        kind: "hls",
        hlsUrl: "https://rub.mexxai.com/api/v1/media/douyin/v0/hls/master.m3u8?v=000000000000",
      },
    });
    // Setting active media to the same video #0 must NOT abort its immediate warmup
    sw.dispatchMessage({
      type: "SET_ACTIVE_MEDIA",
      url: "https://rub.mexxai.com/api/v1/media/douyin/v0/video?v=000000000000",
    });

    await new Promise((resolve) => setTimeout(resolve, 40));

    const segHit = await sw.dispatchFetch("https://rub.mexxai.com/api/v1/media/douyin/v0/hls/v540p_seg_0000.ts");
    expect(segHit).not.toBeNull();
    expect(segHit!.headers.get("X-Rub-Accel")).toBe("rub-media-sw-v8:hls-hit");
    expect(await segHit!.text()).toBe("COLD-START-SEG0");
  });
});
