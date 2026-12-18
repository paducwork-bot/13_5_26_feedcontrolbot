import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  ABR_PROFILE_VERSION,
  ABR_ULTRA_PROFILE_VERSION,
  AbrCacheManager,
  buildAbrCacheKey,
  buildAbrCacheKeyForSource,
  buildFfmpegAbrArgs,
  HLS_FILE_NAME_RE,
  isEligibleForAbr,
  resolveAbrProfileVersion,
  resolveAbrTiersForSource,
} from "../server/abr.js";
import { createServer } from "../server/server.js";
import { WarehouseStore } from "../server/warehouse.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("HLS ABR eligibility & path security", () => {
  it("selects heavy, high-bitrate, >1080p, or non-universal codec videos while skipping tiny clips", () => {
    // Lightweight 2 MiB 1080p 20s clip (0.8 Mbps H.264) -> no need for ABR
    expect(
      isEligibleForAbr({
        sizeBytes: 2 * 1024 * 1024,
        durationSec: 20,
        width: 1080,
        height: 1920,
        videoCodec: "h264",
      }),
    ).toBe(false);

    // >= 6 MiB clip -> eligible
    expect(
      isEligibleForAbr({
        sizeBytes: 8 * 1024 * 1024,
        durationSec: 60,
        width: 1080,
        height: 1920,
        videoCodec: "hevc",
      }),
    ).toBe(true);

    // High bitrate (>= 2 Mbps) even if short (< 6 MiB) -> eligible
    expect(
      isEligibleForAbr({
        sizeBytes: 3 * 1024 * 1024,
        durationSec: 8,
        width: 1080,
        height: 1920,
        videoCodec: "hevc",
      }),
    ).toBe(true);

    // 4K 2160p -> always eligible
    expect(
      isEligibleForAbr({
        sizeBytes: 3 * 1024 * 1024,
        durationSec: 15,
        width: 2160,
        height: 3840,
        videoCodec: "hevc",
      }),
    ).toBe(true);

    // VP9 -> eligible for universal H.264 ABR delivery
    expect(
      isEligibleForAbr({
        sizeBytes: 2 * 1024 * 1024,
        durationSec: 20,
        width: 1080,
        height: 1920,
        videoCodec: "vp9",
      }),
    ).toBe(true);
  });

  it("strictly validates HLS filenames to prevent path traversal or metadata exposure", () => {
    expect(HLS_FILE_NAME_RE.test("master.m3u8")).toBe(true);
    expect(HLS_FILE_NAME_RE.test("v540p.m3u8")).toBe(true);
    expect(HLS_FILE_NAME_RE.test("v1080p.m3u8")).toBe(true);
    expect(HLS_FILE_NAME_RE.test("v1440p.m3u8")).toBe(true);
    expect(HLS_FILE_NAME_RE.test("v540p_seg_0000.ts")).toBe(true);
    expect(HLS_FILE_NAME_RE.test("v1080p_seg_0123.ts")).toBe(true);
    expect(HLS_FILE_NAME_RE.test("v1440p_seg_0456.ts")).toBe(true);

    expect(HLS_FILE_NAME_RE.test("abr-meta.json")).toBe(false);
    expect(HLS_FILE_NAME_RE.test("../master.m3u8")).toBe(false);
    expect(HLS_FILE_NAME_RE.test("v540p_seg_0000.ts/..")).toBe(false);
    expect(HLS_FILE_NAME_RE.test("v720p.m3u8")).toBe(false);
    expect(HLS_FILE_NAME_RE.test("")).toBe(false);
  });

  it("selects 1/2/3-tier ABR ladders without upscaling and isolates v2 cache keys for >=1280p", () => {
    expect(resolveAbrTiersForSource(540, 960)).toEqual(["540p"]);
    expect(resolveAbrTiersForSource(1080, 1920)).toEqual(["540p", "1080p"]);
    expect(resolveAbrTiersForSource(1440, 2560)).toEqual(["540p", "1080p", "1440p"]);
    expect(resolveAbrTiersForSource(3840, 2160)).toEqual(["540p", "1080p", "1440p"]);

    expect(resolveAbrProfileVersion({ width: 1080, height: 1920 })).toBe(ABR_PROFILE_VERSION);
    expect(resolveAbrProfileVersion({ width: 1440, height: 2560 })).toBe(ABR_ULTRA_PROFILE_VERSION);

    const args3 = buildFfmpegAbrArgs({
      sourcePath: "/in.mp4",
      outDir: "/out",
      tiers: ["540p", "1080p", "1440p"],
      hasAudio: true,
      useMacHwDecode: true,
      useMacHwEncode: true,
    });
    expect(args3[args3.indexOf("-filter_complex") + 1]).toContain("[0:v]split=3");
    expect(args3[args3.indexOf("-var_stream_map") + 1]).toBe(
      "v:0,a:0,name:540p v:1,a:1,name:1080p v:2,a:2,name:1440p",
    );
    expect(args3).toContain("-b:v:2");
    expect(args3[args3.indexOf("-b:v:2") + 1]).toBe("5000k");
  });

  it("preserves v1 cache for <=1080p while upgrading >=1280p to v2 and cleaning superseded v1", async () => {
    const cacheDir = makeTempDir("rub-abr-v2-");
    const sha1080 = "aaaaaaaaaaaaaaaa1111111111111111aaaaaaaaaaaaaaaa1111111111111111";
    const sha2k = "bbbbbbbbbbbbbbbb2222222222222222bbbbbbbbbbbbbbbb2222222222222222";
    for (const sha of [sha1080, sha2k]) {
      const legacyDir = path.join(cacheDir, buildAbrCacheKey(sha, ABR_PROFILE_VERSION));
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(path.join(legacyDir, "master.m3u8"), "#EXTM3U\n");
      fs.writeFileSync(path.join(legacyDir, "v540p_seg_0000.ts"), Buffer.alloc(4096));
    }

    const manager = new AbrCacheManager({
      cacheDir,
      enabled: true,
      maxBytes: 32 * 1024 * 1024,
      transcodeFn: async (_job, tmpDir) => {
        fs.writeFileSync(path.join(tmpDir, "master.m3u8"), "#EXTM3U\nv1440p.m3u8\n");
        fs.writeFileSync(path.join(tmpDir, "v1440p.m3u8"), "#EXTM3U\n#EXT-X-ENDLIST\n");
        return { tiers: ["540p", "1080p", "1440p"] };
      },
    });

    expect(manager.hasReady(sha1080, { width: 1080, height: 1920 })).toBe(true);
    expect(manager.hasReady(sha2k, { width: 1440, height: 2560 })).toBe(false);

    manager.enqueue(
      {
        videoKey: "douyin:2k",
        sha256: sha2k,
        sourcePath: "/nonexistent/2k.mp4",
        sizeBytes: 25 * 1024 * 1024,
        durationSec: 40,
        width: 1440,
        height: 2560,
        videoCodec: "hevc",
        hasAudioStream: true,
      },
      "high",
    );
    await manager.waitForIdle();

    expect(manager.hasReady(sha2k, { width: 1440, height: 2560 })).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, buildAbrCacheKey(sha2k, ABR_PROFILE_VERSION)))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(cacheDir, buildAbrCacheKey(sha1080, ABR_PROFILE_VERSION)))).toBe(
      true,
    );
    await manager.close();
  });

  it("prunes orphaned and stale v1 entries on startup while refusing empty valid-key sets", async () => {
    const cacheDir = makeTempDir("rub-abr-prune-");
    const shaKeep1080 = "1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa";
    const shaKeep2k = "2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb";
    const shaOrphan = "3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc";

    const dirs = [
      buildAbrCacheKey(shaKeep1080, ABR_PROFILE_VERSION),
      buildAbrCacheKey(shaKeep2k, ABR_PROFILE_VERSION), // stale v1 for a 2K video
      buildAbrCacheKey(shaKeep2k, ABR_ULTRA_PROFILE_VERSION), // active v2 for the 2K video
      buildAbrCacheKey(shaOrphan, ABR_PROFILE_VERSION), // deleted/pruned video
    ];
    for (const d of dirs) {
      const full = path.join(cacheDir, d);
      fs.mkdirSync(full, { recursive: true });
      fs.writeFileSync(path.join(full, "master.m3u8"), "#EXTM3U\n");
      fs.writeFileSync(path.join(full, "v540p_seg_0000.ts"), Buffer.alloc(8192));
    }

    const manager = new AbrCacheManager({ cacheDir, enabled: true, maxBytes: 32 * 1024 * 1024 });
    expect(manager.getStats().entryCount).toBe(4);

    // Safety guard: empty valid set never wipes cache
    expect(manager.pruneStaleEntries(new Set())).toEqual({ removedCount: 0, freedBytes: 0 });
    expect(manager.getStats().entryCount).toBe(4);

    const valid = new Set([
      buildAbrCacheKeyForSource(shaKeep1080, { width: 1080, height: 1920 }),
      buildAbrCacheKeyForSource(shaKeep2k, { width: 1440, height: 2560 }),
    ]);
    const res = manager.pruneStaleEntries(valid);
    expect(res.removedCount).toBe(2);
    expect(res.freedBytes).toBeGreaterThanOrEqual(16384);
    expect(manager.getStats().entryCount).toBe(2);
    expect(fs.existsSync(path.join(cacheDir, dirs[0]!))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, dirs[1]!))).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, dirs[2]!))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, dirs[3]!))).toBe(false);
    await manager.close();
  });
});

describe("AbrCacheManager LRU budget & server HLS routes", () => {
  it("enforces bounded LRU eviction, cleans orphan temp dirs, and preserves recently accessed entries", async () => {
    const cacheDir = makeTempDir("rub-abr-lru-");
    // Pre-create an orphaned .tmp folder to confirm startup cleanup
    const orphanDir = path.join(cacheDir, "deadbeef01234567_v1.tmp-999-abcd");
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, "partial.ts"), Buffer.alloc(1024));

    const payloadBytes = 9 * 1024 * 1024; // 9 MiB per cached entry; budget = 16 MiB (fits 1 entry at a time cleanly, evicts oldest when 2nd finishes)
    const manager = new AbrCacheManager({
      cacheDir,
      enabled: true,
      maxBytes: 19 * 1024 * 1024, // Fits 2 entries (18 MiB), evicts LRU when 3rd (27 MiB > 19 MiB) lands
      transcodeFn: async (_job, tmpDir) => {
        fs.writeFileSync(
          path.join(tmpDir, "master.m3u8"),
          "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=540x960\nv540p.m3u8\n",
        );
        fs.writeFileSync(
          path.join(tmpDir, "v540p.m3u8"),
          "#EXTM3U\n#EXTINF:2.0,\nv540p_seg_0000.ts\n#EXT-X-ENDLIST\n",
        );
        fs.writeFileSync(path.join(tmpDir, "v540p_seg_0000.ts"), Buffer.alloc(payloadBytes, 0x47));
        return { tiers: ["540p"] };
      },
    });

    expect(fs.existsSync(orphanDir)).toBe(false);

    const makeJob = (id: string, sha: string) => ({
      videoKey: `tiktok:${id}`,
      sha256: sha,
      sourcePath: "/nonexistent/mock.mp4",
      sizeBytes: 20 * 1024 * 1024,
      durationSec: 30,
      width: 1080,
      height: 1920,
      videoCodec: "hevc",
      hasAudioStream: true,
    });

    const sha1 = "1111111111111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const sha2 = "2222222222222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const sha3 = "3333333333333333cccccccccccccccccccccccccccccccccccccccccccccccc";

    manager.enqueue(makeJob("1", sha1), "high");
    await manager.waitForIdle();
    await new Promise((r) => setTimeout(r, 15));

    manager.enqueue(makeJob("2", sha2), "high");
    await manager.waitForIdle();
    await new Promise((r) => setTimeout(r, 15));

    // Access entry 1 so entry 2 becomes least-recently-used!
    const hit1 = manager.resolveHlsFile(sha1, "master.m3u8");
    expect(hit1).not.toBeNull();
    await new Promise((r) => setTimeout(r, 15));

    // Enqueue entry 3 -> exceeds 19 MiB -> MUST evict entry 2 (LRU) while keeping entry 1 and entry 3!
    manager.enqueue(makeJob("3", sha3), "high");
    await manager.waitForIdle();

    expect(manager.hasReady(sha1)).toBe(true);
    expect(manager.hasReady(sha2)).toBe(false);
    expect(manager.hasReady(sha3)).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, buildAbrCacheKey(sha2)))).toBe(false);
    expect(manager.getStats().usedBytes).toBeLessThanOrEqual(19 * 1024 * 1024);

    await manager.close();
  });

  it("wires /api/v1/media/abr/warm and /api/v1/media/:platform/:postId/hls/:file end-to-end", async () => {
    const warehouseDir = makeTempDir("rub-abr-wh-");
    const cacheDir = makeTempDir("rub-abr-srv-");
    const videoDir = path.join(warehouseDir, "videos/douyin/heavy4k/media");
    fs.mkdirSync(videoDir, { recursive: true });
    fs.writeFileSync(path.join(videoDir, "video.mp4"), Buffer.alloc(128, 0x00));

    const db = new DatabaseSync(path.join(warehouseDir, "warehouse.sqlite3"));
    db.exec(`
      CREATE TABLE videos (
        video_key TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        post_id TEXT NOT NULL,
        bundle_relpath TEXT NOT NULL,
        account_handle TEXT,
        profile_url TEXT,
        post_url TEXT,
        title TEXT,
        has_video INTEGER NOT NULL DEFAULT 1,
        has_audio_stream INTEGER DEFAULT 1,
        has_transcript INTEGER NOT NULL DEFAULT 0,
        duration_sec REAL,
        width INTEGER,
        height INTEGER,
        video_codec TEXT,
        audio_type TEXT,
        content_format TEXT,
        primary_topic TEXT,
        labels_json TEXT,
        video_language TEXT,
        quality_grade TEXT,
        quality_score REAL,
        selection_score REAL,
        views INTEGER,
        likes INTEGER,
        saves INTEGER,
        comments INTEGER,
        published_at TEXT,
        ingested_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE assets (
        video_key TEXT NOT NULL,
        role TEXT NOT NULL,
        relpath TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        media_type TEXT
      );
    `);

    const sha = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
    db.prepare(
      `INSERT INTO videos (video_key, platform, post_id, bundle_relpath, title, duration_sec, width, height, video_codec, ingested_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "douyin:heavy4k",
      "douyin",
      "heavy4k",
      "videos/douyin/heavy4k",
      "4K Heavy Sample",
      15.0,
      2160,
      3840,
      "hevc",
      "2026-12-12T00:00:00Z",
      "2026-12-12T00:00:00Z",
    );
    db.prepare(
      `INSERT INTO assets (video_key, role, relpath, sha256, size_bytes, media_type)
       VALUES (?, 'video', ?, ?, ?, 'video/mp4')`,
    ).run("douyin:heavy4k", "videos/douyin/heavy4k/media/video.mp4", sha, 18 * 1024 * 1024);
    db.close();

    const store = new WarehouseStore({ warehouseDir });
    const abrCache = new AbrCacheManager({
      cacheDir,
      enabled: true,
      maxBytes: 64 * 1024 * 1024,
      transcodeFn: async (_job, tmpDir) => {
        fs.writeFileSync(
          path.join(tmpDir, "master.m3u8"),
          "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=540x960\nv540p.m3u8\n",
        );
        fs.writeFileSync(
          path.join(tmpDir, "v540p.m3u8"),
          "#EXTM3U\n#EXTINF:2.0,\nv540p_seg_0000.ts\n#EXT-X-ENDLIST\n",
        );
        fs.writeFileSync(path.join(tmpDir, "v540p_seg_0000.ts"), Buffer.from("TS-SEGMENT-BYTES"));
        return { tiers: ["540p", "1080p"] };
      },
    });

    const app = await createServer({ store, abrCache });
    try {
      // Initial feed marks eligible heavy 4K video with hlsUrl + hlsReady=false
      const feedBefore = await app.inject({ method: "GET", url: "/api/v1/feed?sort=newest" });
      expect(feedBefore.statusCode).toBe(200);
      const itemBefore = feedBefore.json().items[0];
      expect(itemBefore.hlsUrl).toBe(`/api/v1/media/douyin/heavy4k/hls/${sha.slice(0, 12)}/master.m3u8`);
      expect(itemBefore.hlsReady).toBe(false);

      // Requesting master.m3u8 before ready returns 202 encoding (non-blocking!)
      const masterEarly = await app.inject({
        method: "GET",
        url: "/api/v1/media/douyin/heavy4k/hls/master.m3u8",
      });
      expect(masterEarly.statusCode).toBe(202);
      expect(masterEarly.json().ready).toBe(false);

      await abrCache.waitForIdle();

      // POST /api/v1/media/abr/warm reports readyKeys
      const warmRes = await app.inject({
        method: "POST",
        url: "/api/v1/media/abr/warm",
        payload: { keys: ["douyin:heavy4k"] },
      });
      expect(warmRes.statusCode).toBe(200);
      expect(warmRes.json().readyKeys).toEqual(["douyin:heavy4k"]);

      const versioned = await app.inject({ method: "GET", url: itemBefore.hlsUrl! });
      expect(versioned.statusCode).toBe(200);
      expect(versioned.headers["cache-control"]).toContain("immutable");
      const versionedSeg = await app.inject({
        method: "GET",
        url: `/api/v1/media/douyin/heavy4k/hls/${sha.slice(0, 12)}/v540p_seg_0000.ts`,
      });
      expect(versionedSeg.statusCode).toBe(200);
      expect(versionedSeg.headers["cache-control"]).toContain("immutable");
      const unversionedSeg = await app.inject({
        method: "GET",
        url: "/api/v1/media/douyin/heavy4k/hls/v540p_seg_0000.ts",
      });
      expect(unversionedSeg.statusCode).toBe(200);
      expect(unversionedSeg.headers["cache-control"]).not.toContain("immutable");
      const stale = await app.inject({
        method: "GET", url: "/api/v1/media/douyin/heavy4k/hls/old/v540p_seg_0000.ts",
      });
      expect(stale.statusCode).toBe(404);

      // Now master.m3u8 and segment serve cleanly with immutable cache headers
      const masterReady = await app.inject({
        method: "GET",
        url: `/api/v1/media/douyin/heavy4k/hls/master.m3u8?v=${sha.slice(0, 12)}`,
      });
      expect(masterReady.statusCode).toBe(200);
      expect(masterReady.headers["content-type"]).toContain("application/vnd.apple.mpegurl");
      expect(masterReady.headers["cache-control"]).toContain("immutable");
      expect(masterReady.body).toContain("v540p.m3u8");

      const segReady = await app.inject({
        method: "GET",
        url: `/api/v1/media/douyin/heavy4k/hls/v540p_seg_0000.ts?v=${sha.slice(0, 12)}`,
      });
      expect(segReady.statusCode).toBe(200);
      expect(segReady.headers["content-type"]).toBe("video/mp2t");
      expect(segReady.body).toBe("TS-SEGMENT-BYTES");

      // Invalid HLS filename is strictly blocked with 400
      const badFile = await app.inject({
        method: "GET",
        url: "/api/v1/media/douyin/heavy4k/hls/abr-meta.json",
      });
      expect(badFile.statusCode).toBe(400);

      // /api/health reports live ABR stats
      const health = await app.inject({ method: "GET", url: "/api/health" });
      expect(health.statusCode).toBe(200);
      expect(health.json().abr.entryCount).toBe(1);
    } finally {
      await app.close();
    }
  });

  it("serves pre-compressed Brotli static assets and preserves SW headers + warm metaCache", async () => {
    const warehouseDir = makeTempDir("rub-perf-wh-");
    const staticDir = makeTempDir("rub-perf-static-");
    const cacheDir = makeTempDir("rub-perf-cache-");
    const metaCachePath = path.join(cacheDir, "catalog-meta-cache.json");

    fs.mkdirSync(path.join(staticDir, "assets"), { recursive: true });
    const jsBody = "console.log('rub-fast-bundle');".repeat(80);
    fs.writeFileSync(path.join(staticDir, "assets/app.js"), jsBody, "utf8");
    fs.writeFileSync(
      path.join(staticDir, "assets/app.js.br"),
      zlib.brotliCompressSync(Buffer.from(jsBody, "utf8")),
    );
    const swBody = "// sw body\n".repeat(150);
    fs.writeFileSync(path.join(staticDir, "rub-media-sw.js"), swBody, "utf8");
    fs.writeFileSync(
      path.join(staticDir, "rub-media-sw.js.br"),
      zlib.brotliCompressSync(Buffer.from(swBody, "utf8")),
    );

    const videoDir = path.join(warehouseDir, "videos/tiktok/fast1/media");
    const assessDir = path.join(warehouseDir, "videos/tiktok/fast1/assessments");
    fs.mkdirSync(videoDir, { recursive: true });
    fs.mkdirSync(assessDir, { recursive: true });
    fs.writeFileSync(path.join(videoDir, "video.mp4"), Buffer.alloc(64, 0x11));
    fs.writeFileSync(
      path.join(assessDir, "auto_v3.json"),
      JSON.stringify({ summary_vi: "Tóm tắt ấm từ cache đĩa" }),
    );

    const db = new DatabaseSync(path.join(warehouseDir, "warehouse.sqlite3"));
    db.exec(`
      CREATE TABLE videos (
        video_key TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        post_id TEXT NOT NULL,
        bundle_relpath TEXT NOT NULL,
        account_handle TEXT,
        profile_url TEXT,
        post_url TEXT,
        title TEXT,
        has_video INTEGER NOT NULL DEFAULT 1,
        has_transcript INTEGER NOT NULL DEFAULT 0,
        duration_sec REAL,
        width INTEGER,
        height INTEGER,
        video_codec TEXT,
        audio_type TEXT,
        content_format TEXT,
        primary_topic TEXT,
        labels_json TEXT,
        video_language TEXT,
        quality_grade TEXT,
        quality_score REAL,
        selection_score REAL,
        views INTEGER,
        likes INTEGER,
        saves INTEGER,
        comments INTEGER,
        published_at TEXT,
        ingested_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE assets (
        video_key TEXT NOT NULL,
        role TEXT NOT NULL,
        relpath TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        media_type TEXT
      );
    `);
    db.prepare(
      `INSERT INTO videos (video_key, platform, post_id, bundle_relpath, title, ingested_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "tiktok:fast1",
      "tiktok",
      "fast1",
      "videos/tiktok/fast1",
      "Fast Video",
      "2026-12-12T00:00:00Z",
      "2026-12-12T00:00:00Z",
    );
    db.prepare(
      `INSERT INTO assets (video_key, role, relpath, sha256, size_bytes, media_type)
       VALUES (?, 'video', ?, ?, ?, 'video/mp4')`,
    ).run("tiktok:fast1", "videos/tiktok/fast1/media/video.mp4", "a".repeat(64), 64);
    db.prepare(
      `INSERT INTO assets (video_key, role, relpath, sha256, size_bytes, media_type)
       VALUES (?, 'assessment', ?, ?, ?, 'application/json')`,
    ).run("tiktok:fast1", "videos/tiktok/fast1/assessments/auto_v3.json", "b".repeat(64), 50);
    db.close();

    // First store loads assessment and persists meta cache
    const store1 = new WarehouseStore({ warehouseDir, metaCachePath });
    expect(store1.getVideo("tiktok", "fast1")?.video.summaryVi).toBe("Tóm tắt ấm từ cache đĩa");
    await new Promise((r) => setTimeout(r, 350));
    expect(fs.existsSync(metaCachePath)).toBe(true);

    // Delete assessment JSON on disk; second store hydrates summaryVi purely from warm metaCache without disk read
    fs.rmSync(path.join(assessDir, "auto_v3.json"));
    const store2 = new WarehouseStore({ warehouseDir, metaCachePath });
    expect(store2.getVideo("tiktok", "fast1")?.video.summaryVi).toBe("Tóm tắt ấm từ cache đĩa");

    const app = await createServer({ store: store2, staticDir });
    try {
      const jsRes = await app.inject({
        method: "GET",
        url: "/assets/app.js",
        headers: { "accept-encoding": "br, gzip" },
      });
      expect(jsRes.statusCode).toBe(200);
      expect(jsRes.headers["content-encoding"]).toBe("br");
      expect(jsRes.headers["cache-control"]).toContain("immutable");
      expect(zlib.brotliDecompressSync(jsRes.rawPayload).toString("utf8")).toBe(jsBody);

      const swRes = await app.inject({
        method: "GET",
        url: "/rub-media-sw.js",
        headers: { "accept-encoding": "br" },
      });
      expect(swRes.statusCode).toBe(200);
      expect(swRes.headers["content-encoding"]).toBe("br");
      expect(swRes.headers["service-worker-allowed"]).toBe("/");
      expect(swRes.headers["cache-control"]).toContain("no-store");
    } finally {
      await app.close();
    }
  });
});
