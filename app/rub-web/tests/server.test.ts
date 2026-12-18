import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createSessionCookieValue,
  loadAuthAccountsFromEnv,
  SESSION_COOKIE_NAME,
} from "../server/auth.js";
import { createServer } from "../server/server.js";
import {
  detectDesktopClientOs,
  hostPlatformToDesktopOs,
  isMacDesktopUserAgent,
  isMobileUserAgent,
  parseAmixerVolumeOutput,
  parseMacOsVolumeSettings,
  parsePactlVolumeOutput,
  parseWindowsVolumeLine,
  parseWpctlVolumeOutput,
  type SystemVolumeAdapter,
} from "../server/system-volume.js";
import { TaxonomyLookup } from "../server/taxonomy.js";
import { buildBridgeScript, createVolumeBridgeServer } from "../server/volume-bridge.js";
import { WarehouseStore } from "../server/warehouse.js";
import {
  detectBrowserDesktopOs,
  isMobileOrTabletBrowser,
  resolveInitialSystemVolume,
  toPerceptualGain,
} from "../src/lib/use-system-volume.js";

function createTestWarehouse(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-warehouse-test-"));
  const db = new DatabaseSync(path.join(dir, "warehouse.sqlite3"));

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
      has_video INTEGER NOT NULL DEFAULT 0,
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
      asset_id TEXT PRIMARY KEY,
      video_key TEXT NOT NULL,
      role TEXT NOT NULL,
      relpath TEXT NOT NULL UNIQUE,
      sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      media_type TEXT,
      verified_at TEXT NOT NULL
    );
  `);

  const writeBundleFile = (rel: string, content: string | Buffer) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return Buffer.byteLength(content);
  };

  // Video 1: TikTok classified with VTT + SRT duplicate, poster frame, assessment, transcript
  const v1Rel = "videos/tiktok/111/media/video.mp4";
  const v1Bytes = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
  writeBundleFile(v1Rel, v1Bytes);
  const f1Rel = "videos/tiktok/111/assessments/frames/middle.jpg";
  writeBundleFile(f1Rel, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const sub1VttRel = "videos/tiktok/111/transcripts/subtitle_01_vi.vtt";
  writeBundleFile(sub1VttRel, "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nXin chào kho video\n");
  const sub1SrtRel = "videos/tiktok/111/transcripts/subtitle_01_vi.srt";
  writeBundleFile(sub1SrtRel, "1\n00:00:00,000 --> 00:00:02,000\nXin chào kho video\n");
  const script1Rel = "videos/tiktok/111/transcripts/script.txt";
  writeBundleFile(script1Rel, "Xin chào kho video tự lưu trữ.");
  const assess1Rel = "videos/tiktok/111/assessments/auto_v2.json";
  writeBundleFile(
    assess1Rel,
    JSON.stringify({
      summary_vi: "Bài giải thích tiếng Anh ngắn gọn.",
      content_structure: {
        hook: "Mở đầu trực diện",
        development: "Ví dụ thực tế",
        close: "Tổng kết nhanh",
      },
      quality: { reasoning_vi: "Rõ ràng và dễ nhớ." },
      cautions: ["Âm thanh hơi nhanh"],
    }),
  );
  writeBundleFile("videos/tiktok/111/metadata/content.txt", "Học cách phát âm chuẩn trong 60 giây");

  // Video 2: Douyin unclassified with numeric handle resolved from metadata.txt + SRT-only subtitle
  const v2Rel = "videos/douyin/222/media/video.mp4";
  writeBundleFile(v2Rel, Buffer.from("DOUYIN_VIDEO_PAYLOAD_BYTES_1234567890"));
  writeBundleFile("videos/douyin/222/metadata/metadata.txt", "Title: Món ngon\nAuthor: Đầu Bếp Mây\n");
  const sub2SrtRel = "videos/douyin/222/transcripts/subtitle_01_zh.srt";
  writeBundleFile(sub2SrtRel, "1\n00:00:01,000 --> 00:00:03,500\n你好世界\n");

  const insertVideo = db.prepare(`
    INSERT INTO videos (
      video_key, platform, post_id, bundle_relpath, account_handle, post_url, title,
      has_video, has_transcript, duration_sec, width, height, video_codec, audio_type,
      content_format, primary_topic, labels_json, video_language, quality_grade,
      quality_score, selection_score, views, likes, saves, comments, published_at,
      ingested_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertVideo.run(
    "tiktok:111",
    "tiktok",
    "111",
    "videos/tiktok/111",
    "teacher_an",
    "https://www.tiktok.com/@teacher_an/video/111",
    "Teacher An trên TikTok",
    1,
    1,
    62.5,
    1080,
    1920,
    "h264",
    "speech",
    "explainer",
    "education-english-learning",
    JSON.stringify(["education-english-learning"]),
    "vi",
    "A",
    88,
    85.5,
    120000,
    9500,
    1200,
    80,
    "2026-12-05T10:00:00Z",
    "2026-12-05T12:00:00Z",
    "2026-12-05T12:00:00Z",
  );

  insertVideo.run(
    "douyin:222",
    "douyin",
    "222",
    "videos/douyin/222",
    "66576548904",
    "https://www.douyin.com/video/222",
    "Nấu ăn nhanh",
    1,
    0,
    45.0,
    1920,
    1080,
    "h264",
    "music_only",
    null,
    null,
    null,
    "zh",
    null,
    null,
    null,
    50000,
    4200,
    500,
    30,
    "2026-12-06T08:00:00Z",
    "2026-12-06T09:00:00Z",
    "2026-12-06T09:00:00Z",
  );

  const insertAsset = db.prepare(`
    INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const now = "2026-12-06T09:00:00Z";
  insertAsset.run("a1", "tiktok:111", "video", v1Rel, "sha256video1111111111111111111111", v1Bytes.length, "video/mp4", now);
  insertAsset.run("a2", "tiktok:111", "frame", f1Rel, "sha256frame1111111111111111111111", 4, "image/jpeg", now);
  insertAsset.run("a3", "tiktok:111", "subtitle", sub1VttRel, "sha256vtt111111111111111111111111", 50, "text/vtt", now);
  insertAsset.run("a4", "tiktok:111", "subtitle", sub1SrtRel, "sha256srt111111111111111111111111", 50, "application/x-subrip", now);
  insertAsset.run("a5", "tiktok:111", "script", script1Rel, "sha256scr111111111111111111111111", 40, "text/plain", now);
  insertAsset.run("a6", "tiktok:111", "assessment", assess1Rel, "sha256ass111111111111111111111111", 200, "application/json", now);
  insertAsset.run("a7", "douyin:222", "video", v2Rel, "sha256video2222222222222222222222", 37, "video/mp4", now);
  insertAsset.run("a8", "douyin:222", "subtitle", sub2SrtRel, "sha256srt222222222222222222222222", 40, "application/x-subrip", now);

  db.close();
  return dir;
}

describe("Rub Warehouse API & Media Streaming", () => {
  let warehouseDir = "";
  let app: Awaited<ReturnType<typeof createServer>>;

  beforeAll(async () => {
    warehouseDir = createTestWarehouse();
    const store = new WarehouseStore({
      warehouseDir,
      taxonomy: new TaxonomyLookup(),
    });
    app = await createServer({ store, logger: false });
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(warehouseDir, { recursive: true, force: true });
  });

  it("reports health without leaking absolute filesystem paths and sets strict CSP", async () => {
    const res = await app.inject({ method: "GET", url: "/api/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("ok");
    expect(body.warehouse.totalVideos).toBe(2);
    expect(JSON.stringify(body)).not.toContain(warehouseDir);
    expect(res.headers["content-security-policy"]).toContain("frame-src 'none'");
    expect(res.headers["content-security-policy"]).not.toContain("youtube");
  });

  it("serves warehouse feed with cleaned TikTok titles, Douyin author resolution, and deduped subtitles", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/feed" });
    expect(res.statusCode).toBe(200);
    const feed = res.json();
    expect(feed.total).toBe(2);
    const tiktokItem = feed.items.find((item: { key: string }) => item.key === "tiktok:111");
    const douyinItem = feed.items.find((item: { key: string }) => item.key === "douyin:222");
    expect(tiktokItem).toBeDefined();
    expect(tiktokItem.title).toBe("Học cách phát âm chuẩn trong 60 giây");
    expect(tiktokItem.orientation).toBe("portrait");
    expect(tiktokItem.subtitles).toHaveLength(1);
    expect(tiktokItem.subtitles[0].label).toBe("Tiếng Việt");

    expect(douyinItem).toBeDefined();
    expect(douyinItem.creator).toBe("Đầu Bếp Mây");
    expect(douyinItem.orientation).toBe("landscape");
  });

  it("filters by platform, topic, search query, and supports seeded random paging", async () => {
    const byPlatform = await app.inject({ method: "GET", url: "/api/v1/feed?platform=douyin" });
    expect(byPlatform.json().items).toHaveLength(1);
    expect(byPlatform.json().items[0].key).toBe("douyin:222");

    const byTopic = await app.inject({ method: "GET", url: "/api/v1/feed?topic=big:education" });
    expect(byTopic.json().items).toHaveLength(1);
    expect(byTopic.json().items[0].key).toBe("tiktok:111");

    const byQuery = await app.inject({ method: "GET", url: "/api/v1/feed?q=Đầu%20Bếp" });
    expect(byQuery.json().items).toHaveLength(1);
    expect(byQuery.json().items[0].key).toBe("douyin:222");

    const page1 = await app.inject({ method: "GET", url: "/api/v1/feed?sort=random&seed=42&limit=1" });
    const page2 = await app.inject({
      method: "GET",
      url: "/api/v1/feed?sort=random&seed=42&cursor=1&limit=1",
    });
    expect(page1.json().items[0].key).not.toBe(page2.json().items[0].key);
  });

  it("streams video with HTTP 206 byte ranges, 416 invalid range, HEAD, and ETag", async () => {
    const partial = await app.inject({
      method: "GET",
      url: "/api/v1/media/tiktok/111/video",
      headers: { range: "bytes=0-9" },
    });
    expect(partial.statusCode).toBe(206);
    expect(partial.headers["content-range"]).toBe("bytes 0-9/36");
    expect(partial.headers["accept-ranges"]).toBe("bytes");
    expect(partial.body).toBe("0123456789");

    const invalid = await app.inject({
      method: "GET",
      url: "/api/v1/media/tiktok/111/video",
      headers: { range: "bytes=999-1000" },
    });
    expect(invalid.statusCode).toBe(416);

    const head = await app.inject({ method: "HEAD", url: "/api/v1/media/tiktok/111/video" });
    expect(head.statusCode).toBe(200);
    expect(head.headers["content-length"]).toBe("36");
    expect(head.body).toBe("");

    const badId = await app.inject({ method: "GET", url: "/api/v1/media/tiktok/..%2Fsecret/video" });
    expect(badId.statusCode).toBe(400);
  });

  it("serves poster frames, WebVTT subtitles (including SRT->VTT conversion), and full details", async () => {
    const poster = await app.inject({ method: "GET", url: "/api/v1/media/tiktok/111/poster" });
    expect(poster.statusCode).toBe(200);
    expect(poster.headers["content-type"]).toBe("image/jpeg");

    const noPoster = await app.inject({ method: "GET", url: "/api/v1/media/douyin/222/poster" });
    expect(noPoster.statusCode).toBe(404);

    const vttFromSrt = await app.inject({
      method: "GET",
      url: "/api/v1/media/douyin/222/subtitles/0",
    });
    expect(vttFromSrt.statusCode).toBe(200);
    expect(vttFromSrt.headers["content-type"]).toContain("text/vtt");
    expect(vttFromSrt.body).toContain("WEBVTT");
    expect(vttFromSrt.body).toContain("00:00:01.000 --> 00:00:03.500");

    const details = await app.inject({ method: "GET", url: "/api/v1/videos/tiktok/111/details" });
    expect(details.statusCode).toBe(200);
    const body = details.json();
    expect(body.summaryVi).toBe("Bài giải thích tiếng Anh ngắn gọn.");
    expect(body.qualityReasoningVi).toBe("Rõ ràng và dễ nhớ.");
    expect(body.contentStructure.hook).toBe("Mở đầu trực diện");
    expect(body.transcript).toBe("Xin chào kho video tự lưu trữ.");
  });

  it("reads canonical auto_v3 summary and quality.reasoning keys when summary_vi/reasoning_vi are absent", async () => {
    const v3Dir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-v3-assessment-test-"));
    try {
      const db = new DatabaseSync(path.join(v3Dir, "warehouse.sqlite3"));
      db.exec(`
        CREATE TABLE videos (
          video_key TEXT PRIMARY KEY, platform TEXT NOT NULL, post_id TEXT NOT NULL,
          bundle_relpath TEXT NOT NULL, account_handle TEXT, profile_url TEXT, post_url TEXT,
          title TEXT, has_video INTEGER NOT NULL DEFAULT 0, has_transcript INTEGER NOT NULL DEFAULT 0,
          duration_sec REAL, width INTEGER, height INTEGER, video_codec TEXT, audio_type TEXT,
          content_format TEXT, primary_topic TEXT, labels_json TEXT, video_language TEXT,
          quality_grade TEXT, quality_score REAL, selection_score REAL, views INTEGER, likes INTEGER,
          saves INTEGER, comments INTEGER, published_at TEXT, ingested_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE assets (
          asset_id TEXT PRIMARY KEY, video_key TEXT NOT NULL, role TEXT NOT NULL,
          relpath TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
          media_type TEXT, verified_at TEXT NOT NULL
        );
      `);
      const videoRel = "videos/tiktok/333/media/video.mp4";
      const assessRel = "videos/tiktok/333/assessments/auto_v3.json";
      fs.mkdirSync(path.join(v3Dir, "videos/tiktok/333/media"), { recursive: true });
      fs.mkdirSync(path.join(v3Dir, "videos/tiktok/333/assessments"), { recursive: true });
      fs.writeFileSync(path.join(v3Dir, videoRel), Buffer.from("FAKE_V3_MP4"));
      fs.writeFileSync(
        path.join(v3Dir, assessRel),
        JSON.stringify({
          schema_version: 3,
          version: "auto_v3",
          summary: "Concise breakdown of prompt engineering patterns.",
          quality: {
            content_score: 86,
            grade: "A",
            dimensions: { content_clarity: 18, information_value: 18 },
            reasoning: "Specific examples and clear step-by-step pacing.",
          },
        }),
      );
      const now = "2026-12-09T05:00:00Z";
      db.prepare(
        `INSERT INTO videos (
          video_key, platform, post_id, bundle_relpath, account_handle, title,
          has_video, has_transcript, audio_type, content_format, primary_topic,
          quality_grade, quality_score, selection_score, ingested_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "tiktok:333",
        "tiktok",
        "333",
        "videos/tiktok/333",
        "ai_builder",
        "AI Builder trên TikTok",
        1,
        1,
        "speech",
        "tutorial",
        "technology-ai-tutorials",
        "A",
        86,
        84.2,
        now,
        now,
      );
      db.prepare(
        `INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("v3a1", "tiktok:333", "video", videoRel, "sha256v3video", 11, "video/mp4", now);
      db.prepare(
        `INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("v3a2", "tiktok:333", "assessment", assessRel, "sha256v3asmt", 250, "application/json", now);
      db.close();

      const v3Store = new WarehouseStore({
        warehouseDir: v3Dir,
        taxonomy: new TaxonomyLookup(),
      });
      const v3App = await createServer({ store: v3Store, logger: false });
      try {
        const feedRes = await v3App.inject({ method: "GET", url: "/api/v1/feed?q=prompt%20engineering" });
        expect(feedRes.statusCode).toBe(200);
        const feedBody = feedRes.json();
        expect(feedBody.items).toHaveLength(1);
        expect(feedBody.items[0].summaryVi).toBe("Concise breakdown of prompt engineering patterns.");

        const detailRes = await v3App.inject({ method: "GET", url: "/api/v1/videos/tiktok/333/details" });
        expect(detailRes.statusCode).toBe(200);
        const detailBody = detailRes.json();
        expect(detailBody.summaryVi).toBe("Concise breakdown of prompt engineering patterns.");
        expect(detailBody.qualityReasoningVi).toBe("Specific examples and clear step-by-step pacing.");
      } finally {
        await v3App.close();
      }
    } finally {
      fs.rmSync(v3Dir, { recursive: true, force: true });
    }
  });
});

describe("Rub Warehouse Multi-Format TikTok Display (Photo, Carousel, Live Photo, Audio)", () => {
  let multiDir = "";
  let multiApp: Awaited<ReturnType<typeof createServer>>;

  const makePngHeader = (width: number, height: number): Buffer => {
    const buf = Buffer.alloc(32);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
    buf.writeUInt32BE(width, 16);
    buf.writeUInt32BE(height, 20);
    return buf;
  };

  beforeAll(async () => {
    multiDir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-multiformat-test-"));
    const db = new DatabaseSync(path.join(multiDir, "warehouse.sqlite3"));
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
        has_video INTEGER NOT NULL DEFAULT 0,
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
        asset_id TEXT PRIMARY KEY,
        video_key TEXT NOT NULL,
        role TEXT NOT NULL,
        relpath TEXT NOT NULL UNIQUE,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        media_type TEXT,
        verified_at TEXT NOT NULL
      );
    `);

    const writeFile = (rel: string, data: Buffer | string) => {
      const full = path.join(multiDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, data);
      return Buffer.byteLength(data);
    };

    const now = "2026-12-06T10:00:00Z";
    const insertVideo = db.prepare(`
      INSERT INTO videos (
        video_key, platform, post_id, bundle_relpath, account_handle, post_url, title,
        has_video, has_transcript, duration_sec, width, height, video_codec, audio_type,
        content_format, primary_topic, labels_json, video_language, quality_grade,
        quality_score, selection_score, views, likes, saves, comments, published_at,
        ingested_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertAsset = db.prepare(`
      INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // 1. Single photo post (landscape 1600x900 inferred from PNG header) + disk-only m4a audio fallback
    const p1Img = "videos/tiktok/photo1/media/image_01.png";
    const p1Size = writeFile(p1Img, makePngHeader(1600, 900));
    writeFile("videos/tiktok/photo1/audio/audio.m4a", Buffer.from("M4A_DISK_FALLBACK_AUDIO_BYTES"));
    insertVideo.run(
      "tiktok:photo1", "tiktok", "photo1", "videos/tiktok/photo1", "snap_creator",
      "https://www.tiktok.com/@snap_creator/photo/photo1", "Single Photo Post",
      0, 0, null, null, null, null, "no_audio", null, null, null, null, null, null, 70,
      1000, 120, 10, 5, now, now, now,
    );
    insertAsset.run("m1", "tiktok:photo1", "image", p1Img, "sha256photo1img010000000000000000", p1Size, "image/png", now);

    // 2. Multi-photo carousel (natural numeric sort: 01, 02, 10) + background audio
    const c1 = "videos/tiktok/car1/media/image_01.png";
    const c2 = "videos/tiktok/car1/media/image_02.png";
    const c10 = "videos/tiktok/car1/media/image_10.png";
    const cAud = "videos/tiktok/car1/audio/audio.mp3";
    const c1Sz = writeFile(c1, makePngHeader(1080, 1440));
    const c2Sz = writeFile(c2, makePngHeader(1080, 1440));
    const c10Sz = writeFile(c10, makePngHeader(1080, 1440));
    const cAudSz = writeFile(cAud, Buffer.from("MP3_BACKGROUND_TRACK_0123456789"));
    insertVideo.run(
      "tiktok:car1", "tiktok", "car1", "videos/tiktok/car1", "slides_creator",
      "https://www.tiktok.com/@slides_creator/photo/car1", "Swipeable Photo Carousel",
      0, 0, null, null, null, null, "music_only", null, null, null, null, null, null, 85,
      5000, 400, 50, 20, now, now, now,
    );
    insertAsset.run("m2", "tiktok:car1", "image", c10, "sha256car1img1000000000000000000", c10Sz, "image/png", now);
    insertAsset.run("m3", "tiktok:car1", "image", c1, "sha256car1img0100000000000000000", c1Sz, "image/png", now);
    insertAsset.run("m4", "tiktok:car1", "image", c2, "sha256car1img0200000000000000000", c2Sz, "image/png", now);
    insertAsset.run("m5", "tiktok:car1", "audio", cAud, "sha256car1aud0100000000000000000", cAudSz, "audio/mpeg", now);

    // 3. Mixed Live Photo Carousel (slide 1 live, slide 2 still, slide 3 live)
    const l1Img = "videos/tiktok/live1/media/image_01.png";
    const l1Vid = "videos/tiktok/live1/media/image_01.mp4";
    const l2Img = "videos/tiktok/live1/media/image_02.png";
    const l3Img = "videos/tiktok/live1/media/image_03.png";
    const l3Vid = "videos/tiktok/live1/media/image_03.mp4";
    const l1ImgSz = writeFile(l1Img, makePngHeader(1080, 1920));
    const l1VidSz = writeFile(l1Vid, Buffer.from("LIVE_CLIP_SLIDE_1_BYTES_ABCDEF"));
    const l2ImgSz = writeFile(l2Img, makePngHeader(1080, 1920));
    const l3ImgSz = writeFile(l3Img, makePngHeader(1080, 1920));
    const l3VidSz = writeFile(l3Vid, Buffer.from("LIVE_CLIP_SLIDE_3_BYTES_GHIJKL"));
    insertVideo.run(
      "tiktok:live1", "tiktok", "live1", "videos/tiktok/live1", "live_creator",
      "https://www.tiktok.com/@live_creator/photo/live1", "Live Photo Swipe Album",
      0, 0, null, null, null, null, "music_only", null, null, null, null, null, null, 92,
      8000, 900, 80, 30, now, now, now,
    );
    insertAsset.run("m6", "tiktok:live1", "image", l1Img, "sha256live1img100000000000000000", l1ImgSz, "image/png", now);
    insertAsset.run("m7", "tiktok:live1", "live_video", l1Vid, "sha256live1vid100000000000000000", l1VidSz, "video/mp4", now);
    insertAsset.run("m8", "tiktok:live1", "image", l2Img, "sha256live1img200000000000000000", l2ImgSz, "image/png", now);
    insertAsset.run("m9", "tiktok:live1", "image", l3Img, "sha256live1img300000000000000000", l3ImgSz, "image/png", now);
    insertAsset.run("m10", "tiktok:live1", "live_video", l3Vid, "sha256live1vid300000000000000000", l3VidSz, "video/mp4", now);

    // 4. Video with 0-byte corrupt video.mp4 falling back to valid video_02.mp4
    const vBad = "videos/tiktok/vid1/media/video.mp4";
    const vGood = "videos/tiktok/vid1/media/video_02.mp4";
    writeFile(vBad, Buffer.alloc(0));
    const vGoodSz = writeFile(vGood, Buffer.from("VALID_FALLBACK_MP4_PAYLOAD"));
    insertVideo.run(
      "tiktok:vid1", "tiktok", "vid1", "videos/tiktok/vid1", "video_creator",
      "https://www.tiktok.com/@video_creator/video/vid1", "Fallback Video Post",
      1, 0, 15, 720, 1280, "h264", "speech", null, null, null, null, null, null, 60,
      3000, 200, 20, 10, now, now, now,
    );
    insertAsset.run("m11", "tiktok:vid1", "video", vBad, "sha256bad00000000000000000000000", 0, "video/mp4", now);
    insertAsset.run("m12", "tiktok:vid1", "video", vGood, "sha256good0000000000000000000000", vGoodSz, "video/mp4", now);

    db.close();

    const store = new WarehouseStore({ warehouseDir: multiDir, taxonomy: new TaxonomyLookup() });
    multiApp = await createServer({ store, logger: false });
  });

  afterAll(async () => {
    await multiApp.close();
    fs.rmSync(multiDir, { recursive: true, force: true });
  });

  it("indexes photos, carousels, mixed live-photo albums, and videos with format counts", async () => {
    const topicsRes = await multiApp.inject({ method: "GET", url: "/api/v1/topics" });
    expect(topicsRes.statusCode).toBe(200);
    const topics = topicsRes.json();
    expect(topics.totalVideos).toBe(4);
    expect(topics.formats).toEqual([
      { format: "video", label: "Video", count: 1 },
      { format: "photo", label: "Ảnh lướt", count: 2 },
      { format: "live_photo", label: "Ảnh Live", count: 1 },
    ]);

    const photoFeed = await multiApp.inject({
      method: "GET",
      url: "/api/v1/feed?format=photo&sort=newest",
    });
    expect(photoFeed.statusCode).toBe(200);
    const photoKeys = photoFeed.json().items.map((item: { key: string }) => item.key);
    expect(photoKeys).toContain("tiktok:photo1");
    expect(photoKeys).toContain("tiktok:car1");
    expect(photoKeys).toHaveLength(2);

    const singlePhoto = photoFeed
      .json()
      .items.find((item: { key: string }) => item.key === "tiktok:photo1");
    expect(singlePhoto.mediaKind).toBe("photo");
    expect(singlePhoto.width).toBe(1600);
    expect(singlePhoto.height).toBe(900);
    expect(singlePhoto.orientation).toBe("landscape");
    expect(singlePhoto.videoUrl).toBeNull();

    const carousel = photoFeed
      .json()
      .items.find((item: { key: string }) => item.key === "tiktok:car1");
    expect(carousel.mediaKind).toBe("photo_carousel");
    expect(carousel.slideCount).toBe(3);
    expect(carousel.audioUrl).toBe("/api/v1/media/tiktok/car1/audio");
    expect(carousel.slides.map((s: { index: number }) => s.index)).toEqual([0, 1, 2]);

    const liveFeed = await multiApp.inject({
      method: "POST",
      url: "/api/v1/feed/next",
      payload: { format: "live_photo", limit: 10 },
    });
    expect(liveFeed.statusCode).toBe(200);
    const liveItem = liveFeed.json().items[0];
    expect(liveItem.key).toBe("tiktok:live1");
    expect(liveItem.mediaKind).toBe("live_photo_carousel");
    expect(liveItem.hasLivePhoto).toBe(true);
    expect(liveItem.slides.map((s: { kind: string }) => s.kind)).toEqual([
      "live_photo",
      "image",
      "live_photo",
    ]);
  });

  it("streams slide images, HTTP 206 live-photo clips, background audio, and non-empty fallback video", async () => {
    const slideImg = await multiApp.inject({
      method: "GET",
      url: "/api/v1/media/tiktok/live1/slides/1/image",
    });
    expect(slideImg.statusCode).toBe(200);
    expect(slideImg.headers["content-type"]).toBe("image/png");

    const livePartial = await multiApp.inject({
      method: "GET",
      url: "/api/v1/media/tiktok/live1/slides/0/video",
      headers: { range: "bytes=0-8" },
    });
    expect(livePartial.statusCode).toBe(206);
    expect(livePartial.body).toBe("LIVE_CLIP");

    const stillNoVideo = await multiApp.inject({
      method: "GET",
      url: "/api/v1/media/tiktok/live1/slides/1/video",
    });
    expect(stillNoVideo.statusCode).toBe(404);

    const audioPartial = await multiApp.inject({
      method: "GET",
      url: "/api/v1/media/tiktok/car1/audio",
      headers: { range: "bytes=0-9" },
    });
    expect(audioPartial.statusCode).toBe(206);
    expect(audioPartial.headers["content-type"]).toBe("audio/mpeg");
    expect(audioPartial.headers["accept-ranges"]).toBe("bytes");
    expect(audioPartial.headers["content-disposition"]).toContain("tiktok_car1_music.mp3");
    expect(audioPartial.body).toBe("MP3_BACKGR");

    const safariAudioProbe = await multiApp.inject({
      method: "GET",
      url: "/api/v1/media/tiktok/photo1/audio",
      headers: { range: "bytes=0-1" },
    });
    expect(safariAudioProbe.statusCode).toBe(206);
    expect(safariAudioProbe.headers["content-type"]).toBe("audio/mp4");
    expect(safariAudioProbe.headers["content-disposition"]).toContain("tiktok_photo1_music.m4a");
    expect(safariAudioProbe.body).toBe("M4");

    const fallbackVideo = await multiApp.inject({
      method: "GET",
      url: "/api/v1/media/tiktok/vid1/video",
    });
    expect(fallbackVideo.statusCode).toBe(200);
    expect(fallbackVideo.body).toBe("VALID_FALLBACK_MP4_PAYLOAD");
  });
});

describe("Static SPA Asset Serving & Rebuild Resilience", () => {
  let warehouseDir = "";
  let staticDir = "";
  let spaApp: Awaited<ReturnType<typeof createServer>>;

  beforeAll(async () => {
    warehouseDir = createTestWarehouse();
    staticDir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-static-test-"));
    fs.mkdirSync(path.join(staticDir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(staticDir, "index.html"),
      '<!doctype html><html><head><script type="module" src="/assets/index-old.js"></script></head><body><div id="root"></div></body></html>',
    );
    fs.writeFileSync(path.join(staticDir, "assets", "index-old.js"), "console.log('old');");

    const store = new WarehouseStore({
      warehouseDir,
      taxonomy: new TaxonomyLookup(),
    });
    spaApp = await createServer({ store, staticDir, logger: false });
  });

  afterAll(async () => {
    await spaApp.close();
    fs.rmSync(warehouseDir, { recursive: true, force: true });
    fs.rmSync(staticDir, { recursive: true, force: true });
  });

  it("serves rebuilt hashed assets added after server startup with immutable cache headers", async () => {
    // Simulate a Vite rebuild while the Fastify server is already running
    fs.rmSync(path.join(staticDir, "assets", "index-old.js"));
    fs.writeFileSync(path.join(staticDir, "assets", "index-new.js"), "console.log('new');");
    fs.writeFileSync(
      path.join(staticDir, "index.html"),
      '<!doctype html><html><head><script type="module" src="/assets/index-new.js"></script></head><body><div id="root"></div></body></html>',
    );

    const htmlRes = await spaApp.inject({ method: "GET", url: "/" });
    expect(htmlRes.statusCode).toBe(200);
    expect(htmlRes.headers["content-type"]).toContain("text/html");
    expect(htmlRes.headers["cache-control"]).toBe("no-cache");
    expect(htmlRes.body).toContain("/assets/index-new.js");

    const jsRes = await spaApp.inject({ method: "GET", url: "/assets/index-new.js" });
    expect(jsRes.statusCode).toBe(200);
    expect(jsRes.headers["content-type"]).toContain("javascript");
    expect(jsRes.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(jsRes.body).toBe("console.log('new');");
  });

  it("returns 404 (not index.html) for missing assets and file extensions while preserving SPA fallback", async () => {
    const missingJs = await spaApp.inject({ method: "GET", url: "/assets/index-old.js" });
    expect(missingJs.statusCode).toBe(404);
    expect(missingJs.headers["content-type"]).toContain("application/json");
    expect(missingJs.headers["cache-control"]).toBe("no-store");

    const missingFavicon = await spaApp.inject({ method: "GET", url: "/favicon.ico" });
    expect(missingFavicon.statusCode).toBe(404);
    expect(missingFavicon.headers["cache-control"]).toBe("no-store");

    const missingApi = await spaApp.inject({ method: "GET", url: "/api/v1/does-not-exist" });
    expect(missingApi.statusCode).toBe(404);
    expect(missingApi.headers["cache-control"]).toBe("no-store");

    const spaRoute = await spaApp.inject({ method: "GET", url: "/saved" });
    expect(spaRoute.statusCode).toBe(200);
    expect(spaRoute.headers["content-type"]).toContain("text/html");
    expect(spaRoute.headers["cache-control"]).toBe("no-cache");
    expect(spaRoute.body).toContain('<div id="root"></div>');
  });

  it("picks the largest non-empty video asset when a bundle contains multiple video files", async () => {
    const multiDir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-multivideo-test-"));
    try {
      const db = new DatabaseSync(path.join(multiDir, "warehouse.sqlite3"));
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
          has_video INTEGER NOT NULL DEFAULT 0,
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
          asset_id TEXT PRIMARY KEY,
          video_key TEXT NOT NULL,
          role TEXT NOT NULL,
          relpath TEXT NOT NULL UNIQUE,
          sha256 TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          media_type TEXT,
          verified_at TEXT NOT NULL
        );
      `);
      const smallRel = "videos/douyin/999/media/video.mp4";
      const hdRel = "videos/douyin/999/media/video_02.mp4";
      const smallBuf = Buffer.from("SMALL_540P");
      const hdBuf = Buffer.from("LARGER_1080P_HIGHER_QUALITY_VIDEO_PAYLOAD_BYTES");
      fs.mkdirSync(path.join(multiDir, "videos/douyin/999/media"), { recursive: true });
      fs.writeFileSync(path.join(multiDir, smallRel), smallBuf);
      fs.writeFileSync(path.join(multiDir, hdRel), hdBuf);

      const now = "2026-12-06T12:00:00Z";
      db.prepare(
        `INSERT INTO videos (
          video_key, platform, post_id, bundle_relpath, title, has_video, has_transcript,
          ingested_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("douyin:999", "douyin", "999", "videos/douyin/999", "HD test", 1, 0, now, now);
      db.prepare(
        `INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("v1", "douyin:999", "video", smallRel, "sha_small", smallBuf.length, "video/mp4", now);
      db.prepare(
        `INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("v2", "douyin:999", "video", hdRel, "sha_hd", hdBuf.length, "video/mp4", now);
      db.close();

      const store = new WarehouseStore({
        warehouseDir: multiDir,
        taxonomy: new TaxonomyLookup(),
      });
      const testApp = await createServer({ store, logger: false });
      try {
        const res = await testApp.inject({ method: "GET", url: "/api/v1/media/douyin/999/video" });
        expect(res.statusCode).toBe(200);
        expect(res.body).toBe(hdBuf.toString("utf-8"));
      } finally {
        await testApp.close();
      }
    } finally {
      fs.rmSync(multiDir, { recursive: true, force: true });
    }
  });

  it("prioritizes verified lyrics tracks over ASR and hides subtitles on instrumental videos", async () => {
    const lyrDir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-lyrics-test-"));
    try {
      const db = new DatabaseSync(path.join(lyrDir, "warehouse.sqlite3"));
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
          has_video INTEGER NOT NULL DEFAULT 0,
          has_transcript INTEGER NOT NULL DEFAULT 0,
          duration_sec REAL,
          width INTEGER,
          height INTEGER,
          video_codec TEXT,
          audio_type TEXT,
          content_format TEXT,
          has_vocals INTEGER,
          lyrics_status TEXT,
          song_title TEXT,
          song_artist TEXT,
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
          asset_id TEXT PRIMARY KEY,
          video_key TEXT NOT NULL,
          role TEXT NOT NULL,
          relpath TEXT NOT NULL UNIQUE,
          sha256 TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          media_type TEXT,
          verified_at TEXT NOT NULL
        );
      `);
      const now = "2026-12-07T10:00:00Z";
      for (const pid of ["vocal1", "inst1"]) {
        fs.mkdirSync(path.join(lyrDir, `videos/tiktok/${pid}/media`), { recursive: true });
        fs.mkdirSync(path.join(lyrDir, `videos/tiktok/${pid}/transcripts`), { recursive: true });
        fs.writeFileSync(path.join(lyrDir, `videos/tiktok/${pid}/media/video.mp4`), "MP4_DATA");
      }
      const asrContent = "1\n00:00:00,000 --> 00:00:03,000\nWrong ASR lyric\n";
      const verContent = "1\n00:00:00,000 --> 00:00:03,000\nLời bài hát chuẩn\n";
      const hallContent = "1\n00:00:00,000 --> 00:00:05,000\n양파\n";

      fs.writeFileSync(path.join(lyrDir, "videos/tiktok/vocal1/transcripts/asr_mlx_whisper.srt"), asrContent);
      fs.writeFileSync(path.join(lyrDir, "videos/tiktok/vocal1/transcripts/lyrics_verified_vi.srt"), verContent);
      fs.writeFileSync(path.join(lyrDir, "videos/tiktok/vocal1/transcripts/script.txt"), "Lời bài hát chuẩn\n");
      fs.writeFileSync(path.join(lyrDir, "videos/tiktok/inst1/transcripts/asr_mlx_whisper.srt"), hallContent);
      fs.writeFileSync(path.join(lyrDir, "videos/tiktok/inst1/transcripts/script.txt"), "양파\n");

      db.prepare(
        `INSERT INTO videos (
          video_key, platform, post_id, bundle_relpath, title, has_video, has_transcript,
          audio_type, has_vocals, lyrics_status, song_title, song_artist, ingested_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "tiktok:vocal1",
        "tiktok",
        "vocal1",
        "videos/tiktok/vocal1",
        "Song clip",
        1,
        1,
        "music_only",
        1,
        "verified",
        "Chờ Một Người",
        "Ca Sĩ Demo",
        now,
        now,
      );
      db.prepare(
        `INSERT INTO videos (
          video_key, platform, post_id, bundle_relpath, title, has_video, has_transcript,
          audio_type, has_vocals, lyrics_status, song_title, song_artist, ingested_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "tiktok:inst1",
        "tiktok",
        "inst1",
        "videos/tiktok/inst1",
        "Beat clip",
        1,
        1,
        "music_only",
        0,
        "instrumental",
        null,
        null,
        now,
        now,
      );

      const insAsset = db.prepare(
        `INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insAsset.run("a1", "tiktok:vocal1", "video", "videos/tiktok/vocal1/media/video.mp4", "s1", 8, "video/mp4", now);
      insAsset.run("a2", "tiktok:vocal1", "subtitle", "videos/tiktok/vocal1/transcripts/asr_mlx_whisper.srt", "s2", asrContent.length, "application/x-subrip", now);
      insAsset.run("a3", "tiktok:vocal1", "subtitle", "videos/tiktok/vocal1/transcripts/lyrics_verified_vi.srt", "s3", verContent.length, "application/x-subrip", now);
      insAsset.run("a4", "tiktok:vocal1", "script", "videos/tiktok/vocal1/transcripts/script.txt", "s4", 20, "text/plain", now);

      insAsset.run("b1", "tiktok:inst1", "video", "videos/tiktok/inst1/media/video.mp4", "s5", 8, "video/mp4", now);
      insAsset.run("b2", "tiktok:inst1", "subtitle", "videos/tiktok/inst1/transcripts/asr_mlx_whisper.srt", "s6", hallContent.length, "application/x-subrip", now);
      insAsset.run("b3", "tiktok:inst1", "script", "videos/tiktok/inst1/transcripts/script.txt", "s7", 8, "text/plain", now);
      db.close();

      const store = new WarehouseStore({
        warehouseDir: lyrDir,
        taxonomy: new TaxonomyLookup(),
      });
      const testApp = await createServer({ store, logger: false });
      try {
        const vocalDet = await testApp.inject({
          method: "GET",
          url: "/api/v1/videos/tiktok/vocal1/details",
        });
        expect(vocalDet.statusCode).toBe(200);
        const vocalJson = vocalDet.json();
        expect(vocalJson.video.subtitles[0].label).toBe("🎵 Lời bài hát (Tiếng Việt)");
        expect(vocalJson.songTitle).toBe("Chờ Một Người");
        expect(vocalJson.songArtist).toBe("Ca Sĩ Demo");
        expect(vocalJson.lyricsStatus).toBe("verified");
        expect(vocalJson.transcript).toBe("Lời bài hát chuẩn");

        const instDet = await testApp.inject({
          method: "GET",
          url: "/api/v1/videos/tiktok/inst1/details",
        });
        expect(instDet.statusCode).toBe(200);
        const instJson = instDet.json();
        expect(instJson.video.subtitles).toEqual([]);
        expect(instJson.video.hasTranscript).toBe(false);
        expect(instJson.transcript).toBeNull();
        expect(instJson.lyricsStatus).toBe("instrumental");
      } finally {
        await testApp.close();
      }
    } finally {
      fs.rmSync(lyrDir, { recursive: true, force: true });
    }
  });

  it("enforces access token auth for non-loopback requests, allows signed cookie login, and blocks cross-origin mutations", async () => {
    const authDir = createTestWarehouse();
    const authStore = new WarehouseStore({
      warehouseDir: authDir,
      taxonomy: new TaxonomyLookup(),
    });
    const protectedApp = await createServer({
      store: authStore,
      logger: false,
      accessToken: "super-secret-rub-passphrase",
      publicAppUrl: "https://rub.mexxai.com",
    });

    const tunnelHeaders = {
      host: "rub.mexxai.com",
      "cf-connecting-ip": "203.0.113.42",
      "x-forwarded-proto": "https",
    };

    try {
      // Unauthenticated public request via tunnel -> 401 on feed & media
      const unauthFeed = await protectedApp.inject({
        method: "GET",
        url: "/api/v1/feed",
        headers: tunnelHeaders,
      });
      expect(unauthFeed.statusCode).toBe(401);

      const unauthVideo = await protectedApp.inject({
        method: "GET",
        url: "/api/v1/media/tiktok/111/video",
        headers: tunnelHeaders,
      });
      expect(unauthVideo.statusCode).toBe(401);

      // Public health does not leak internal warehouse metadata before login
      const unauthHealth = await protectedApp.inject({
        method: "GET",
        url: "/api/health",
        headers: tunnelHeaders,
      });
      expect(unauthHealth.statusCode).toBe(200);
      expect(unauthHealth.json()).toEqual({ status: "ok", authRequired: true });

      // Direct loopback request (dashboard on 127.0.0.1) still works without cookie
      const localFeed = await protectedApp.inject({
        method: "GET",
        url: "/api/v1/feed",
        headers: { host: "127.0.0.1:3220" },
      });
      expect(localFeed.statusCode).toBe(200);

      // Wrong password rejected with 401
      const badLogin = await protectedApp.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { ...tunnelHeaders, origin: "https://rub.mexxai.com" },
        payload: { token: "wrong-password" },
      });
      expect(badLogin.statusCode).toBe(401);

      // Correct password issues HttpOnly Secure SameSite=Lax cookie
      const goodLogin = await protectedApp.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { ...tunnelHeaders, origin: "https://rub.mexxai.com" },
        payload: { token: "super-secret-rub-passphrase" },
      });
      expect(goodLogin.statusCode).toBe(200);
      const setCookie = String(goodLogin.headers["set-cookie"] ?? "");
      expect(setCookie).toContain("rub_session=v2.owner.");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("Secure");
      expect(setCookie).toContain("SameSite=Lax");
      const cookiePair = setCookie.split(";")[0] ?? "";

      // Authenticated tunnel request succeeds and serves media with private Cache-Control
      const authFeed = await protectedApp.inject({
        method: "GET",
        url: "/api/v1/feed",
        headers: { ...tunnelHeaders, cookie: cookiePair },
      });
      expect(authFeed.statusCode).toBe(200);

      const authVideo = await protectedApp.inject({
        method: "GET",
        url: "/api/v1/media/tiktok/111/video",
        headers: { ...tunnelHeaders, cookie: cookiePair, range: "bytes=0-9" },
      });
      expect(authVideo.statusCode).toBe(206);
      expect(authVideo.headers["cache-control"]).toBe("private, max-age=86400");

      // Cross-origin sendBeacon / POST mutation is blocked with 403 even with valid cookie
      const evilBeacon = await protectedApp.inject({
        method: "POST",
        url: "/api/v1/events/watch",
        headers: {
          ...tunnelHeaders,
          cookie: cookiePair,
          "content-type": "text/plain",
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
        payload: JSON.stringify({ videoKey: "tiktok:111", watchSec: 5 }),
      });
      expect(evilBeacon.statusCode).toBe(403);

      // Same-origin mutation with valid cookie succeeds
      const validWatch = await protectedApp.inject({
        method: "POST",
        url: "/api/v1/events/watch",
        headers: {
          ...tunnelHeaders,
          cookie: cookiePair,
          origin: "https://rub.mexxai.com",
          "sec-fetch-site": "same-origin",
        },
        payload: { videoKey: "tiktok:111", watchSec: 12, durationSec: 15 },
      });
      expect(validWatch.statusCode).toBe(200);

      // Logout clears cookie
      const logoutRes = await protectedApp.inject({
        method: "POST",
        url: "/api/auth/logout",
        headers: { ...tunnelHeaders, cookie: cookiePair, origin: "https://rub.mexxai.com" },
        payload: {},
      });
      expect(logoutRes.statusCode).toBe(200);
      expect(String(logoutRes.headers["set-cookie"] ?? "")).toContain("Max-Age=0");

      // Legacy v1 cookie issued before multi-account upgrade still authenticates as owner
      const legacyV1 = createSessionCookieValue("super-secret-rub-passphrase");
      const legacyFeed = await protectedApp.inject({
        method: "GET",
        url: "/api/auth/status",
        headers: { ...tunnelHeaders, cookie: `${SESSION_COOKIE_NAME}=${legacyV1}` },
      });
      expect(legacyFeed.statusCode).toBe(200);
      expect(legacyFeed.json().authenticated).toBe(true);
      expect(legacyFeed.json().user.userId).toBe("owner");
    } finally {
      await protectedApp.close();
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });
});

describe("Multi-Account Passkey Auth, Creator Account Screen & Personal AI Profile API", () => {
  let multiUserDir = "";
  let app: Awaited<ReturnType<typeof createServer>>;

  const tunnelHeaders = {
    host: "rub.mexxai.com",
    "cf-connecting-ip": "203.0.113.88",
    "x-forwarded-proto": "https",
  };

  beforeAll(async () => {
    multiUserDir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-accounts-creator-test-"));
    const db = new DatabaseSync(path.join(multiUserDir, "warehouse.sqlite3"));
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
        has_video INTEGER NOT NULL DEFAULT 0,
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
        asset_id TEXT PRIMARY KEY,
        video_key TEXT NOT NULL,
        role TEXT NOT NULL,
        relpath TEXT NOT NULL UNIQUE,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        media_type TEXT,
        verified_at TEXT NOT NULL
      );
    `);

    const writeFile = (rel: string, content: string | Buffer) => {
      const full = path.join(multiUserDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      return Buffer.byteLength(content);
    };

    const insertVideo = db.prepare(`
      INSERT INTO videos (
        video_key, platform, post_id, bundle_relpath, account_handle, profile_url, post_url, title,
        has_video, has_transcript, duration_sec, width, height, video_codec, audio_type,
        content_format, primary_topic, labels_json, video_language, quality_grade,
        quality_score, selection_score, views, likes, saves, comments, published_at,
        ingested_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 1080, 1920, 'h264', 'speech', 'explainer', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertAsset = db.prepare(`
      INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Douyin creator with 2 videos sharing the same profile_url (sec_uid) but different account_handle values
    const dySecUrl = "https://www.douyin.com/user/MS4wLjABAAAA_TEST_SEC_UID_001";
    const d1Sz = writeFile("videos/douyin/d1/media/video.mp4", "DOUYIN_V1");
    const d2Sz = writeFile("videos/douyin/d2/media/video.mp4", "DOUYIN_V2");
    insertVideo.run(
      "douyin:d1",
      "douyin",
      "d1",
      "videos/douyin/d1",
      "99887766",
      dySecUrl,
      "https://www.douyin.com/video/d1",
      "Chụp ảnh đường phố ban đêm",
      1,
      32,
      "creative-video-editing",
      JSON.stringify(["creative-video-editing"]),
      "zh",
      "A",
      89,
      86,
      0,
      15000,
      900,
      120,
      "2026-12-07T08:00:00Z",
      "2026-12-07T09:00:00Z",
      "2026-12-07T09:00:00Z",
    );
    insertVideo.run(
      "douyin:d2",
      "douyin",
      "d2",
      "videos/douyin/d2",
      "K教摄影",
      dySecUrl,
      "https://www.douyin.com/video/d2",
      "Bố cục ánh sáng chân dung",
      1,
      28,
      "creative-video-editing",
      JSON.stringify(["creative-video-editing"]),
      "zh",
      "B",
      78,
      75,
      0,
      8000,
      400,
      60,
      "2026-12-06T08:00:00Z",
      "2026-12-06T09:00:00Z",
      "2026-12-06T09:00:00Z",
    );
    insertAsset.run("da1", "douyin:d1", "video", "videos/douyin/d1/media/video.mp4", "sha_d1", d1Sz, "video/mp4", "2026-12-07T09:00:00Z");
    insertAsset.run("da2", "douyin:d2", "video", "videos/douyin/d2/media/video.mp4", "sha_d2", d2Sz, "video/mp4", "2026-12-06T09:00:00Z");

    // TikTok creator with 1 video (with profile_url) + 1 photo post (missing profile_url) sharing handle
    const t1Sz = writeFile("videos/tiktok/t1/media/video.mp4", "TIKTOK_V1");
    const pngBuf = Buffer.alloc(32);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngBuf, 0);
    pngBuf.writeUInt32BE(1080, 16);
    pngBuf.writeUInt32BE(1440, 20);
    const t2Sz = writeFile("videos/tiktok/t2/media/image_01.png", pngBuf);
    insertVideo.run(
      "tiktok:t1",
      "tiktok",
      "t1",
      "videos/tiktok/t1",
      "ai.so.easy",
      "https://www.tiktok.com/@ai.so.easy",
      "https://www.tiktok.com/@ai.so.easy/video/t1",
      "Mẹo dùng AI mỗi ngày",
      1,
      48,
      "technology-ai-tools",
      JSON.stringify(["technology-ai-tools"]),
      "vi",
      "A",
      90,
      88,
      250000,
      19000,
      2100,
      240,
      "2026-12-07T10:00:00Z",
      "2026-12-07T11:00:00Z",
      "2026-12-07T11:00:00Z",
    );
    insertVideo.run(
      "tiktok:t2",
      "tiktok",
      "t2",
      "videos/tiktok/t2",
      "ai.so.easy",
      null,
      "https://www.tiktok.com/@ai.so.easy/photo/t2",
      "Bộ ảnh cheat sheet prompt AI",
      0,
      null,
      "technology-ai-tools",
      JSON.stringify(["technology-ai-tools"]),
      "vi",
      "B",
      80,
      79,
      90000,
      7500,
      900,
      50,
      "2026-12-08T10:00:00Z",
      "2026-12-08T11:00:00Z",
      "2026-12-08T11:00:00Z",
    );
    insertAsset.run("ta1", "tiktok:t1", "video", "videos/tiktok/t1/media/video.mp4", "sha_t1", t1Sz, "video/mp4", "2026-12-07T11:00:00Z");
    insertAsset.run("ta2", "tiktok:t2", "image", "videos/tiktok/t2/media/image_01.png", "sha_t2", t2Sz, "image/png", "2026-12-08T11:00:00Z");
    db.close();

    const accounts = loadAuthAccountsFromEnv({
      RUB_ACCESS_TOKEN: "pass-owner-alpha",
      RUB_OWNER_NAME: "Anh Đức",
      RUB_ACCOUNT_ACC2: "pass-member-beta|Tài khoản 2|Gu công nghệ",
      RUB_ACCOUNT_ACC3: "pass-member-gamma|Tài khoản 3",
      RUB_ACCOUNT_DUP: "pass-member-beta|Duplicate Ignored",
    });
    expect(accounts.map((a) => a.userId)).toEqual(["owner", "acc2", "acc3"]);

    const store = new WarehouseStore({
      warehouseDir: multiUserDir,
      taxonomy: new TaxonomyLookup(),
    });
    app = await createServer({
      store,
      accounts,
      publicAppUrl: "https://rub.mexxai.com",
      logger: false,
    });
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(multiUserDir, { recursive: true, force: true });
  });

  it("isolates sessions, likes, watch telemetry, and AI personal profiles by login passkey", async () => {
    const loginOwner = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { ...tunnelHeaders, origin: "https://rub.mexxai.com" },
      payload: { token: "pass-owner-alpha" },
    });
    expect(loginOwner.statusCode).toBe(200);
    expect(loginOwner.json().user.userId).toBe("owner");
    const ownerCookie = String(loginOwner.headers["set-cookie"] ?? "").split(";")[0] ?? "";

    const loginAcc2 = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { ...tunnelHeaders, origin: "https://rub.mexxai.com" },
      payload: { token: "pass-member-beta" },
    });
    expect(loginAcc2.statusCode).toBe(200);
    expect(loginAcc2.json().user).toMatchObject({
      userId: "acc2",
      displayName: "Tài khoản 2",
      description: "Gu công nghệ",
    });
    const acc2Cookie = String(loginAcc2.headers["set-cookie"] ?? "").split(";")[0] ?? "";

    // Owner watches & likes TikTok AI video; acc2 does nothing
    const watchRes = await app.inject({
      method: "POST",
      url: "/api/v1/events/watch",
      headers: { ...tunnelHeaders, cookie: ownerCookie, origin: "https://rub.mexxai.com" },
      payload: { videoKey: "tiktok:t1", watchSec: 46, durationSec: 48, maxProgress: 0.96, replays: 1 },
    });
    expect(watchRes.statusCode).toBe(200);
    expect(watchRes.json().userId).toBe("owner");

    const likeRes = await app.inject({
      method: "POST",
      url: "/api/v1/interactions/like",
      headers: { ...tunnelHeaders, cookie: ownerCookie, origin: "https://rub.mexxai.com" },
      payload: { videoKey: "tiktok:t1", value: true },
    });
    expect(likeRes.statusCode).toBe(200);
    expect(likeRes.json().userId).toBe("owner");

    // Owner personal profile reflects watched/liked signals and Vietnamese topic labels
    const ownerProfileRes = await app.inject({
      method: "GET",
      url: "/api/v1/profile/me",
      headers: { ...tunnelHeaders, cookie: ownerCookie },
    });
    expect(ownerProfileRes.statusCode).toBe(200);
    const ownerProfile = ownerProfileRes.json();
    expect(ownerProfile.profile.userId).toBe("owner");
    expect(ownerProfile.profile.watchedVideos).toBe(1);
    expect(ownerProfile.profile.likedCount).toBe(1);
    expect(ownerProfile.longTermAffinities.primary_topic[0]).toMatchObject({
      value: "technology-ai-tools",
      label: "Công cụ AI",
    });
    expect(ownerProfile.topNext.length).toBeGreaterThan(0);
    expect(ownerProfile.recentEvents.length).toBe(2);

    // Account 2 remains completely isolated (cold start, 0 likes, 0 watches)
    const acc2ProfileRes = await app.inject({
      method: "GET",
      url: "/api/v1/profile/me",
      headers: { ...tunnelHeaders, cookie: acc2Cookie },
    });
    expect(acc2ProfileRes.statusCode).toBe(200);
    const acc2Profile = acc2ProfileRes.json();
    expect(acc2Profile.profile.userId).toBe("acc2");
    expect(acc2Profile.profile.displayName).toBe("Tài khoản 2");
    expect(acc2Profile.profile.watchedVideos).toBe(0);
    expect(acc2Profile.profile.likedCount).toBe(0);
    expect(acc2Profile.runtime.stage).toBe("cold_start");

    // PUT /api/v1/profile/me enforces auth + Same-Origin CSRF and keeps demographics isolated per account
    const unauthPut = await app.inject({
      method: "PUT",
      url: "/api/v1/profile/me",
      headers: { ...tunnelHeaders, origin: "https://rub.mexxai.com" },
      payload: { birthDate: "1996-05-10", gender: "male" },
    });
    expect(unauthPut.statusCode).toBe(401);

    const crossOriginPut = await app.inject({
      method: "PUT",
      url: "/api/v1/profile/me",
      headers: { ...tunnelHeaders, cookie: ownerCookie, origin: "https://evil.example" },
      payload: { birthDate: "1996-05-10", gender: "male" },
    });
    expect(crossOriginPut.statusCode).toBe(403);

    const ownerPut = await app.inject({
      method: "PUT",
      url: "/api/v1/profile/me",
      headers: { ...tunnelHeaders, cookie: ownerCookie, origin: "https://rub.mexxai.com" },
      payload: { birthDate: "1996-05-10", gender: "male", timezone: "Asia/Ho_Chi_Minh" },
    });
    expect(ownerPut.statusCode).toBe(200);
    expect(ownerPut.json().profile.birthDate).toBe("1996-05-10");
    expect(ownerPut.json().demographics.generation).toBe("Millennial");

    const acc2AfterOwnerPut = await app.inject({
      method: "GET",
      url: "/api/v1/profile/me",
      headers: { ...tunnelHeaders, cookie: acc2Cookie },
    });
    expect(acc2AfterOwnerPut.statusCode).toBe(200);
    expect(acc2AfterOwnerPut.json().profile.birthDate).toBeNull();
    expect(acc2AfterOwnerPut.json().profile.gender).toBe("unspecified");

    // Cookie takes precedence over loopback fallback when switching accounts locally on 127.0.0.1
    const loopbackWithCookie = await app.inject({
      method: "GET",
      url: "/api/auth/status",
      headers: { host: "127.0.0.1:3220", cookie: acc2Cookie },
    });
    expect(loopbackWithCookie.statusCode).toBe(200);
    expect(loopbackWithCookie.json().user.userId).toBe("acc2");
  });

  it("canonicalizes creator accounts across Douyin sec_uid & TikTok handles and returns stats + viewer affinity", async () => {
    const loginOwner = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { ...tunnelHeaders, origin: "https://rub.mexxai.com" },
      payload: { token: "pass-owner-alpha" },
    });
    const ownerCookie = String(loginOwner.headers["set-cookie"] ?? "").split(";")[0] ?? "";

    // Douyin creator merges numeric handle '99887766' and 'K教摄影' under sec_uid, choosing 'K教摄影' as displayName
    const dyRes = await app.inject({
      method: "GET",
      url: `/api/v1/creator?id=${encodeURIComponent("douyin:MS4wLjABAAAA_TEST_SEC_UID_001")}&sort=popular`,
      headers: { ...tunnelHeaders, cookie: ownerCookie },
    });
    expect(dyRes.statusCode).toBe(200);
    const dyBody = dyRes.json();
    expect(dyBody.creator.displayName).toBe("K教摄影");
    expect(dyBody.creator.stats.videoCount).toBe(2);
    expect(dyBody.creator.stats.totalLikes).toBe(23000);
    expect(dyBody.creator.stats.totalViews).toBeNull();
    expect(dyBody.items.map((v: { key: string }) => v.key)).toEqual(["douyin:d1", "douyin:d2"]);

    // TikTok creator merges video (with profile_url) + photo (without profile_url), supports format filter, and exposes owner's affinity
    const ttAll = await app.inject({
      method: "GET",
      url: `/api/v1/creator?id=${encodeURIComponent("tiktok:ai.so.easy")}&sort=newest`,
      headers: { ...tunnelHeaders, cookie: ownerCookie },
    });
    expect(ttAll.statusCode).toBe(200);
    const ttBody = ttAll.json();
    expect(ttBody.creator.stats.videoCount).toBe(2);
    expect(ttBody.creator.stats.pureVideoCount).toBe(1);
    expect(ttBody.creator.stats.photoCount).toBe(1);
    expect(ttBody.creator.viewerAffinity.watchedCount).toBe(1);
    expect(ttBody.creator.viewerAffinity.likedCount).toBe(1);
    expect(ttBody.creator.viewerAffinity.longTermScore).toBeGreaterThan(0);
    expect(ttBody.items.map((v: { key: string }) => v.key)).toEqual(["tiktok:t2", "tiktok:t1"]);

    const ttPhotosOnly = await app.inject({
      method: "GET",
      url: `/api/v1/creator?id=${encodeURIComponent("tiktok:ai.so.easy")}&format=photo`,
      headers: { ...tunnelHeaders, cookie: ownerCookie },
    });
    expect(ttPhotosOnly.statusCode).toBe(200);
    expect(ttPhotosOnly.json().items.map((v: { key: string }) => v.key)).toEqual(["tiktok:t2"]);
  });

  it("persists per-user playback and subtitle preferences with CSRF protection and account isolation", async () => {
    const loginOwner = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { ...tunnelHeaders, origin: "https://rub.mexxai.com" },
      payload: { token: "pass-owner-alpha" },
    });
    const ownerCookie = String(loginOwner.headers["set-cookie"] ?? "").split(";")[0] ?? "";

    const loginAcc2 = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { ...tunnelHeaders, origin: "https://rub.mexxai.com" },
      payload: { token: "pass-member-beta" },
    });
    expect(loginAcc2.statusCode).toBe(200);
    const acc2Cookie = String(loginAcc2.headers["set-cookie"] ?? "").split(";")[0] ?? "";

    // 1. Defaults on first visit (unmuted at 100% pass-through so device speaker state governs output)
    const defaultRes = await app.inject({
      method: "GET",
      url: "/api/v1/settings/playback",
      headers: { ...tunnelHeaders, cookie: ownerCookie },
    });
    expect(defaultRes.statusCode).toBe(200);
    expect(defaultRes.json()).toEqual({
      muted: false,
      volume: 1,
      playbackRate: 1,
      autoNext: false,
      cleanView: false,
    });

    // 2. Cross-origin mutation blocked by CSRF
    const badOrigin = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/playback",
      headers: { ...tunnelHeaders, cookie: ownerCookie, origin: "https://evil.example" },
      payload: { muted: false },
    });
    expect(badOrigin.statusCode).toBe(403);

    // 3. Invalid payload rejected
    const invalidRes = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/playback",
      headers: { ...tunnelHeaders, cookie: ownerCookie, origin: "https://rub.mexxai.com" },
      payload: { playbackRate: 99 },
    });
    expect(invalidRes.statusCode).toBe(400);

    // 4. Owner explicitly mutes, sets volume 0.75, 1.5x speed, autoNext, cleanView, and turns subtitles OFF
    const putPlayback = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/playback",
      headers: { ...tunnelHeaders, cookie: ownerCookie, origin: "https://rub.mexxai.com" },
      payload: { muted: true, volume: 0.75, playbackRate: 1.5, autoNext: true, cleanView: true },
    });
    expect(putPlayback.statusCode).toBe(200);
    expect(putPlayback.json()).toEqual({
      muted: true,
      volume: 0.75,
      playbackRate: 1.5,
      autoNext: true,
      cleanView: true,
    });

    const putSubtitles = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/subtitles",
      headers: { ...tunnelHeaders, cookie: ownerCookie, origin: "https://rub.mexxai.com" },
      payload: { enableVideoLearning: false },
    });
    expect(putSubtitles.statusCode).toBe(200);
    expect(putSubtitles.json().enableVideoLearning).toBe(false);

    // 5. Re-fetching for owner returns the exact saved state
    const getOwnerPlayback = await app.inject({
      method: "GET",
      url: "/api/v1/settings/playback",
      headers: { ...tunnelHeaders, cookie: ownerCookie },
    });
    expect(getOwnerPlayback.json()).toEqual({
      muted: true,
      volume: 0.75,
      playbackRate: 1.5,
      autoNext: true,
      cleanView: true,
    });

    const getOwnerSubs = await app.inject({
      method: "GET",
      url: "/api/v1/settings/subtitles",
      headers: { ...tunnelHeaders, cookie: ownerCookie },
    });
    expect(getOwnerSubs.json().enableVideoLearning).toBe(false);

    // 6. Account 2 stays completely isolated with default settings
    const getAcc2Playback = await app.inject({
      method: "GET",
      url: "/api/v1/settings/playback",
      headers: { ...tunnelHeaders, cookie: acc2Cookie },
    });
    expect(getAcc2Playback.json()).toEqual({
      muted: false,
      volume: 1,
      playbackRate: 1,
      autoNext: false,
      cleanView: false,
    });

    const getAcc2Subs = await app.inject({
      method: "GET",
      url: "/api/v1/settings/subtitles",
      headers: { ...tunnelHeaders, cookie: acc2Cookie },
    });
    expect(getAcc2Subs.json().enableVideoLearning).toBe(true);
  });
});

describe("macOS 2-way system volume sync API and helpers", () => {
  let volDir: string;
  let app: Awaited<ReturnType<typeof createServer>>;
  let mockState = { volume: 0.44, muted: false };
  let writeCalls = 0;

  const tunnelHeaders = {
    host: "rub.mexxai.com",
    "cf-connecting-ip": "203.0.113.50",
    "x-forwarded-proto": "https",
  };
  const macDesktopUa =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const iphoneUa =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
  const windowsUa =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

  beforeAll(async () => {
    volDir = createTestWarehouse();
    const accounts = loadAuthAccountsFromEnv({
      RUB_ACCESS_TOKEN: "pass-owner-vol",
      RUB_OWNER_NAME: "Anh Đức",
      RUB_ACCOUNT_ACC2: "pass-member-vol|Tài khoản 2",
    });
    const mockAdapter: SystemVolumeAdapter = {
      async read() {
        return {
          supported: true,
          volume: mockState.volume,
          muted: mockState.muted,
          source: "macos",
        };
      },
      async write(update) {
        writeCalls += 1;
        if (typeof update.volume === "number") {
          mockState.volume = Number(Math.max(0, Math.min(1, update.volume)).toFixed(2));
        }
        if (typeof update.muted === "boolean") {
          mockState.muted = update.muted;
        } else if (typeof update.volume === "number") {
          mockState.muted = mockState.volume <= 0;
        }
        return {
          supported: true,
          volume: mockState.volume,
          muted: mockState.muted,
          source: "macos",
        };
      },
    };
    const store = new WarehouseStore({
      warehouseDir: volDir,
      taxonomy: new TaxonomyLookup(),
    });
    app = await createServer({
      store,
      accounts,
      publicAppUrl: "https://rub.mexxai.com",
      systemVolumeAdapter: mockAdapter,
      logger: false,
    });
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(volDir, { recursive: true, force: true });
  });

  it("parses osascript volume settings, classifies User-Agents, and computes perceptual gain", () => {
    expect(
      parseMacOsVolumeSettings(
        "output volume:56, input volume:50, alert volume:100, output muted:false\n",
      ),
    ).toEqual({
      supported: true,
      volume: 0.56,
      muted: false,
      source: "macos",
    });

    expect(
      parseMacOsVolumeSettings(
        "output volume:40, input volume:50, alert volume:100, output muted:true",
      ),
    ).toEqual({
      supported: true,
      volume: 0.4,
      muted: true,
      source: "macos",
    });

    // External HDMI/DAC devices without macOS software volume return `missing value`
    expect(
      parseMacOsVolumeSettings(
        "output volume:missing value, input volume:50, alert volume:100, output muted:missing value",
      ),
    ).toEqual({
      supported: false,
      volume: 1,
      muted: false,
      source: "browser",
    });

    expect(isMacDesktopUserAgent(macDesktopUa)).toBe(true);
    expect(isMobileUserAgent(macDesktopUa)).toBe(false);
    expect(isMacDesktopUserAgent(iphoneUa)).toBe(false);
    expect(isMobileUserAgent(iphoneUa)).toBe(true);
    expect(isMacDesktopUserAgent(windowsUa)).toBe(false);
    expect(isMobileUserAgent(windowsUa)).toBe(false);

    expect(toPerceptualGain(0)).toBe(0);
    expect(toPerceptualGain(1)).toBe(1);
    expect(toPerceptualGain(0.5)).toBeCloseTo(Math.pow(0.5, 1.8), 3);

    // Mobile & iPadOS detection: iPhone, Android, and iPadOS desktop-UA (Macintosh + maxTouchPoints > 1)
    expect(isMobileOrTabletBrowser(iphoneUa, 5)).toBe(true);
    expect(
      isMobileOrTabletBrowser(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36",
        5,
      ),
    ).toBe(true);
    expect(isMobileOrTabletBrowser(macDesktopUa, 5)).toBe(true);
    expect(detectBrowserDesktopOs(macDesktopUa, 5)).toBeNull();
    expect(isMobileOrTabletBrowser(macDesktopUa, 0)).toBe(false);
    expect(detectBrowserDesktopOs(macDesktopUa, 0)).toBe("macos");
    expect(detectBrowserDesktopOs(windowsUa, 0)).toBe("windows");

    // Initial bootstrap systemVolume hydration (desktop only, skipped when preferring local bridge)
    expect(
      resolveInitialSystemVolume({
        hardwareVolumeOnly: false,
        preferBridge: false,
        bootSystemVolume: { supported: true, volume: 0.39, muted: false, source: "macos" },
      }),
    ).toEqual({ synced: true, source: "macos", volume: 0.39, muted: false });
    expect(
      resolveInitialSystemVolume({
        hardwareVolumeOnly: false,
        preferBridge: false,
        bootSystemVolume: { supported: true, volume: 0.39, muted: true, source: "macos" },
      }),
    ).toEqual({ synced: true, source: "macos", volume: 0.39, muted: true });
    expect(
      resolveInitialSystemVolume({
        hardwareVolumeOnly: true,
        preferBridge: false,
        bootSystemVolume: { supported: true, volume: 0.39, muted: false, source: "macos" },
      }),
    ).toEqual({ synced: false, source: "browser", volume: 1, muted: false });
    expect(
      resolveInitialSystemVolume({
        hardwareVolumeOnly: false,
        preferBridge: true,
        bootSystemVolume: { supported: true, volume: 0.39, muted: false, source: "macos" },
      }),
    ).toEqual({ synced: false, source: "browser", volume: 1, muted: false });
    expect(
      resolveInitialSystemVolume({
        hardwareVolumeOnly: false,
        preferBridge: false,
        bootSystemVolume: { supported: false, volume: 0.2, muted: true, source: "browser" },
      }),
    ).toEqual({ synced: false, source: "browser", volume: 1, muted: false });
  });

  it("gates 2-way host macOS volume sync to loopback desktop and authenticated owner on macOS", async () => {
    mockState = { volume: 0.44, muted: false };
    writeCalls = 0;

    // 1. Direct loopback desktop can read & write host macOS volume
    const localGet = await app.inject({
      method: "GET",
      url: "/api/v1/system/volume",
      headers: { host: "127.0.0.1:3220", "user-agent": macDesktopUa },
    });
    expect(localGet.statusCode).toBe(200);
    expect(localGet.json()).toEqual({
      supported: true,
      volume: 0.44,
      muted: false,
      source: "macos",
    });

    // /api/bootstrap embeds live host systemVolume on frame 0 for loopback desktop (no unauthenticated leak)
    const localBoot = await app.inject({
      method: "GET",
      url: "/api/bootstrap?limit=2",
      headers: { host: "127.0.0.1:3220", "user-agent": macDesktopUa },
    });
    expect(localBoot.statusCode).toBe(200);
    expect(localBoot.json().systemVolume).toEqual({
      supported: true,
      volume: 0.44,
      muted: false,
      source: "macos",
    });

    const localPut = await app.inject({
      method: "PUT",
      url: "/api/v1/system/volume",
      headers: {
        host: "127.0.0.1:3220",
        origin: "http://127.0.0.1:3220",
        "user-agent": macDesktopUa,
      },
      payload: { volume: 0.62, muted: false },
    });
    expect(localPut.statusCode).toBe(200);
    expect(localPut.json()).toEqual({
      supported: true,
      volume: 0.62,
      muted: false,
      source: "macos",
    });
    expect(mockState).toEqual({ volume: 0.62, muted: false });

    // Login owner & acc2 via public tunnel
    const loginOwner = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { ...tunnelHeaders, origin: "https://rub.mexxai.com" },
      payload: { token: "pass-owner-vol" },
    });
    const ownerCookie = String(loginOwner.headers["set-cookie"] ?? "").split(";")[0] ?? "";

    const loginAcc2 = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { ...tunnelHeaders, origin: "https://rub.mexxai.com" },
      payload: { token: "pass-member-vol" },
    });
    const acc2Cookie = String(loginAcc2.headers["set-cookie"] ?? "").split(";")[0] ?? "";

    // 2. Owner on macOS desktop via https://rub.mexxai.com gets full 2-way sync
    const ownerMacGet = await app.inject({
      method: "GET",
      url: "/api/v1/system/volume",
      headers: { ...tunnelHeaders, cookie: ownerCookie, "user-agent": macDesktopUa },
    });
    expect(ownerMacGet.statusCode).toBe(200);
    expect(ownerMacGet.json()).toEqual({
      supported: true,
      volume: 0.62,
      muted: false,
      source: "macos",
    });

    const ownerMacBoot = await app.inject({
      method: "GET",
      url: "/api/bootstrap?limit=2",
      headers: { ...tunnelHeaders, cookie: ownerCookie, "user-agent": macDesktopUa },
    });
    expect(ownerMacBoot.statusCode).toBe(200);
    expect(ownerMacBoot.json().systemVolume).toEqual({
      supported: true,
      volume: 0.62,
      muted: false,
      source: "macos",
    });

    const ownerMacPut = await app.inject({
      method: "PUT",
      url: "/api/v1/system/volume",
      headers: {
        ...tunnelHeaders,
        cookie: ownerCookie,
        origin: "https://rub.mexxai.com",
        "user-agent": macDesktopUa,
      },
      payload: { volume: 0.78 },
    });
    expect(ownerMacPut.statusCode).toBe(200);
    expect(ownerMacPut.json()).toEqual({
      supported: true,
      volume: 0.78,
      muted: false,
      source: "macos",
    });

    // 3. Owner on iPhone stays isolated on browser audio and cannot change Mac speakers
    const writesBeforeBlocked = writeCalls;
    const ownerIphoneGet = await app.inject({
      method: "GET",
      url: "/api/v1/system/volume",
      headers: { ...tunnelHeaders, cookie: ownerCookie, "user-agent": iphoneUa },
    });
    expect(ownerIphoneGet.statusCode).toBe(200);
    expect(ownerIphoneGet.json()).toEqual({
      supported: false,
      volume: 1,
      muted: false,
      source: "browser",
    });

    const ownerIphonePut = await app.inject({
      method: "PUT",
      url: "/api/v1/system/volume",
      headers: {
        ...tunnelHeaders,
        cookie: ownerCookie,
        origin: "https://rub.mexxai.com",
        "user-agent": iphoneUa,
      },
      payload: { volume: 0.1 },
    });
    expect(ownerIphonePut.statusCode).toBe(403);

    // 4. Owner on Windows desktop stays isolated on browser audio
    const ownerWinGet = await app.inject({
      method: "GET",
      url: "/api/v1/system/volume",
      headers: { ...tunnelHeaders, cookie: ownerCookie, "user-agent": windowsUa },
    });
    expect(ownerWinGet.statusCode).toBe(200);
    expect(ownerWinGet.json().supported).toBe(false);

    // 5. Secondary account (acc2) even on macOS desktop cannot read or control host Mac volume
    const acc2MacGet = await app.inject({
      method: "GET",
      url: "/api/v1/system/volume",
      headers: { ...tunnelHeaders, cookie: acc2Cookie, "user-agent": macDesktopUa },
    });
    expect(acc2MacGet.statusCode).toBe(200);
    expect(acc2MacGet.json().supported).toBe(false);

    const acc2MacBoot = await app.inject({
      method: "GET",
      url: "/api/bootstrap?limit=2",
      headers: { ...tunnelHeaders, cookie: acc2Cookie, "user-agent": macDesktopUa },
    });
    expect(acc2MacBoot.statusCode).toBe(200);
    expect(acc2MacBoot.json().systemVolume).toBeUndefined();

    const acc2MacPut = await app.inject({
      method: "PUT",
      url: "/api/v1/system/volume",
      headers: {
        ...tunnelHeaders,
        cookie: acc2Cookie,
        origin: "https://rub.mexxai.com",
        "user-agent": macDesktopUa,
      },
      payload: { muted: true },
    });
    expect(acc2MacPut.statusCode).toBe(403);
    expect(writeCalls).toBe(writesBeforeBlocked);

    // 6. Cross-origin CSRF & invalid payload are rejected
    const csrfRes = await app.inject({
      method: "PUT",
      url: "/api/v1/system/volume",
      headers: {
        ...tunnelHeaders,
        cookie: ownerCookie,
        origin: "https://evil.example",
        "user-agent": macDesktopUa,
      },
      payload: { volume: 0.2 },
    });
    expect(csrfRes.statusCode).toBe(403);

    const invalidVol = await app.inject({
      method: "PUT",
      url: "/api/v1/system/volume",
      headers: {
        ...tunnelHeaders,
        cookie: ownerCookie,
        origin: "https://rub.mexxai.com",
        "user-agent": macDesktopUa,
      },
      payload: { volume: 1.5 },
    });
    expect(invalidVol.statusCode).toBe(400);
    expect(mockState).toEqual({ volume: 0.78, muted: false });

    // 7. Bridge download route serves OS-specific zero-Node scripts with strict Origin allowlist
    const winScriptRes = await app.inject({
      method: "GET",
      url: "/api/v1/system/volume-bridge/download?os=windows",
      headers: { ...tunnelHeaders, cookie: ownerCookie, "user-agent": windowsUa },
    });
    expect(winScriptRes.statusCode).toBe(200);
    expect(winScriptRes.headers["content-disposition"]).toContain("rub-volume-sync-windows.cmd");
    expect(winScriptRes.body).toContain("IAudioEndpointVolume");
    expect(winScriptRes.body).toContain("TcpListener");
    expect(winScriptRes.body).toContain("Access-Control-Allow-Private-Network: true");
    expect(winScriptRes.body).toContain("https://rub.mexxai.com");
    expect(winScriptRes.body).toContain("\r\n");
    // Ensure the PowerShell split marker only appears once (never inside the cmd invocation line)
    expect(winScriptRes.body.match(/#RUB_PS_START/g)?.length).toBe(1);
    // Ensure no top-level C# `using` directive appears after the first namespace declaration
    const csharpPart = winScriptRes.body.split("$src = @'")[1]?.split("'@")[0] ?? "";
    const firstNsIdx = csharpPart.indexOf("namespace RubAudio");
    expect(firstNsIdx).toBeGreaterThan(0);
    expect(csharpPart.slice(firstNsIdx)).not.toMatch(/^using\s+System\./m);

    const autoLinuxRes = await app.inject({
      method: "GET",
      url: "/api/v1/system/volume-bridge/download",
      headers: {
        ...tunnelHeaders,
        cookie: ownerCookie,
        "user-agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      },
    });
    expect(autoLinuxRes.statusCode).toBe(200);
    expect(autoLinuxRes.headers["content-disposition"]).toContain("rub-volume-sync-linux.sh");
    expect(autoLinuxRes.body).toContain("wpctl");
    expect(autoLinuxRes.body).toContain("pactl");
    expect(autoLinuxRes.body).toContain("amixer");

    const badOsRes = await app.inject({
      method: "GET",
      url: "/api/v1/system/volume-bridge/download?os=android",
      headers: { ...tunnelHeaders, cookie: ownerCookie },
    });
    expect(badOsRes.statusCode).toBe(400);
  });

  it("supports Windows and Linux volume parsers, Windows host gating, and local loopback bridge CORS/PNA", async () => {
    // 1. Cross-platform OS output parsers
    expect(parseWindowsVolumeLine("VOL:64,MUTED:0")).toEqual({
      supported: true,
      volume: 0.64,
      muted: false,
      source: "windows",
    });
    expect(parseWindowsVolumeLine("VOL:0,MUTED:1")).toEqual({
      supported: true,
      volume: 0,
      muted: true,
      source: "windows",
    });
    expect(parseWindowsVolumeLine("UNSUPPORTED")).toEqual({
      supported: false,
      volume: 1,
      muted: false,
      source: "browser",
    });

    expect(parseWpctlVolumeOutput("Volume: 0.72\n")).toEqual({
      supported: true,
      volume: 0.72,
      muted: false,
      source: "linux",
    });
    expect(parseWpctlVolumeOutput("Volume: 0.35 [MUTED]\n")).toEqual({
      supported: true,
      volume: 0.35,
      muted: true,
      source: "linux",
    });
    expect(
      parsePactlVolumeOutput(
        "Volume: front-left: 39321 /  60% / -13.31 dB, front-right: 39321 /  60% / -13.31 dB",
        "Mute: no",
      ),
    ).toEqual({
      supported: true,
      volume: 0.6,
      muted: false,
      source: "linux",
    });
    expect(parseAmixerVolumeOutput("  Front Left: Playback 42 [68%] [-16.50dB] [off]")).toEqual({
      supported: true,
      volume: 0.68,
      muted: true,
      source: "linux",
    });

    // 2. Desktop OS & host platform detection
    expect(detectDesktopClientOs(macDesktopUa)).toBe("macos");
    expect(detectDesktopClientOs(windowsUa)).toBe("windows");
    expect(
      detectDesktopClientOs(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      ),
    ).toBe("linux");
    expect(
      detectDesktopClientOs(
        "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      ),
    ).toBe("linux");
    expect(detectDesktopClientOs(iphoneUa)).toBeNull();
    expect(hostPlatformToDesktopOs("darwin")).toBe("macos");
    expect(hostPlatformToDesktopOs("win32")).toBe("windows");
    expect(hostPlatformToDesktopOs("linux")).toBe("linux");

    // 3. When rub-web server runs on Windows, owner on Windows desktop gets direct 2-way host sync
    const winState = { volume: 0.55, muted: false };
    const winAdapter: SystemVolumeAdapter = {
      async read() {
        return { supported: true, volume: winState.volume, muted: winState.muted, source: "windows" };
      },
      async write(update) {
        if (typeof update.volume === "number") winState.volume = Number(update.volume.toFixed(2));
        if (typeof update.muted === "boolean") winState.muted = update.muted;
        return { supported: true, volume: winState.volume, muted: winState.muted, source: "windows" };
      },
    };
    const winApp = await createServer({
      store: new WarehouseStore({ warehouseDir: volDir, taxonomy: new TaxonomyLookup() }),
      accounts: loadAuthAccountsFromEnv({ RUB_ACCESS_TOKEN: "win-owner-pass" }),
      publicAppUrl: "https://rub.mexxai.com",
      systemVolumeAdapter: winAdapter,
      hostDesktopOs: "windows",
      logger: false,
    });
    try {
      const loginWin = await winApp.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { ...tunnelHeaders, origin: "https://rub.mexxai.com" },
        payload: { token: "win-owner-pass" },
      });
      const winCookie = String(loginWin.headers["set-cookie"] ?? "").split(";")[0] ?? "";

      const winHostGet = await winApp.inject({
        method: "GET",
        url: "/api/v1/system/volume",
        headers: { ...tunnelHeaders, cookie: winCookie, "user-agent": windowsUa },
      });
      expect(winHostGet.json()).toEqual({
        supported: true,
        volume: 0.55,
        muted: false,
        source: "windows",
      });

      // Mac client visiting a Windows-hosted server does not mutate Windows host speakers
      const macRemoteGet = await winApp.inject({
        method: "GET",
        url: "/api/v1/system/volume",
        headers: { ...tunnelHeaders, cookie: winCookie, "user-agent": macDesktopUa },
      });
      expect(macRemoteGet.json().supported).toBe(false);

      // CSP allows loopback local volume bridge while keeping frame-src 'none'
      const cspCheck = await winApp.inject({
        method: "GET",
        url: "/api/health",
      });
      expect(cspCheck.headers["content-security-policy"]).toContain(
        "connect-src 'self' http://127.0.0.1:3221",
      );
      expect(cspCheck.headers["content-security-policy"]).toContain("frame-src 'none'");
    } finally {
      await winApp.close();
    }

    // 4. Local loopback volume bridge handler enforces strict Origin + PNA headers + 2-way sync
    const bridge = createVolumeBridgeServer({
      adapter: winAdapter,
      allowedOrigins: ["https://rub.mexxai.com"],
    });
    const invokeBridge = async (opts: {
      method: string;
      url: string;
      headers?: Record<string, string>;
      body?: string;
    }) => {
      const req = new EventEmitter() as IncomingMessage;
      req.method = opts.method;
      req.url = opts.url;
      req.headers = opts.headers ?? {};
      let statusCode = 0;
      let resHeaders: Record<string, string> = {};
      let resBody = "";
      const res = {
        writeHead(code: number, headers: Record<string, string>) {
          statusCode = code;
          resHeaders = headers;
        },
        end(chunk?: string | Buffer) {
          if (chunk) resBody += chunk.toString();
        },
      } as unknown as ServerResponse;

      const done = bridge.handleRequest(req, res);
      if (opts.body !== undefined) {
        req.emit("data", Buffer.from(opts.body, "utf8"));
      }
      req.emit("end");
      await done;
      return { statusCode, headers: resHeaders, body: resBody };
    };

    const pnaOk = await invokeBridge({
      method: "OPTIONS",
      url: "/volume",
      headers: { origin: "https://rub.mexxai.com" },
    });
    expect(pnaOk.statusCode).toBe(204);
    expect(pnaOk.headers["Access-Control-Allow-Origin"]).toBe("https://rub.mexxai.com");
    expect(pnaOk.headers["Access-Control-Allow-Private-Network"]).toBe("true");

    const pnaEvil = await invokeBridge({
      method: "OPTIONS",
      url: "/volume",
      headers: { origin: "https://evil.example" },
    });
    expect(pnaEvil.statusCode).toBe(403);
    expect(pnaEvil.headers["Access-Control-Allow-Origin"]).toBeUndefined();

    const bridgePut = await invokeBridge({
      method: "PUT",
      url: "/volume",
      headers: { origin: "https://rub.mexxai.com", "content-type": "application/json" },
      body: JSON.stringify({ volume: 0.82, muted: false }),
    });
    expect(bridgePut.statusCode).toBe(200);
    expect(JSON.parse(bridgePut.body)).toEqual({
      supported: true,
      volume: 0.82,
      muted: false,
      source: "windows",
    });

    const bridgePutNoOrigin = await invokeBridge({
      method: "PUT",
      url: "/volume",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ volume: 0.1 }),
    });
    expect(bridgePutNoOrigin.statusCode).toBe(403);
    expect(winState.volume).toBe(0.82);

    // 5. Verify buildBridgeScript produces valid artifacts for macOS as well
    const macScript = buildBridgeScript("macos", ["https://rub.mexxai.com"]);
    expect(macScript.filename).toBe("rub-volume-sync-macos.command");
    expect(macScript.body).toContain("/usr/bin/osascript");
    expect(macScript.body).toContain("https://rub.mexxai.com");
  });

  it("blocks cross-origin CSRF on /api/internal/reco/* and rejects malformed subtitle language codes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-csrf-hardening-"));
    const app = await createServer({
      store: new WarehouseStore({ warehouseDir: tmpDir, taxonomy: new TaxonomyLookup() }),
      recoDbPath: path.join(tmpDir, "reco-csrf-hardening.sqlite3"),
      publicAppUrl: "https://rub.mexxai.com",
      hostDesktopOs: "macos",
      logger: false,
      systemVolumeAdapter: {
        read: async () => ({ supported: true, volume: 0.5, muted: false, source: "macos" }),
        write: async () => ({ supported: true, volume: 0.5, muted: false, source: "macos" }),
      },
    });
    try {
      // Cross-site text/plain CSRF against /api/internal/reco/reset must be blocked with 403
      const csrfInternal = await app.inject({
        method: "POST",
        url: "/api/internal/reco/reset",
        headers: {
          host: "127.0.0.1:3220",
          origin: "https://evil.example",
          "content-type": "text/plain",
        },
        payload: JSON.stringify({ userId: "owner" }),
      });
      expect(csrfInternal.statusCode).toBe(403);

      // Non-loopback host volume control must fail closed when auth is disabled (open mode)
      const remoteOpenVol = await app.inject({
        method: "GET",
        url: "/api/v1/system/volume",
        headers: {
          host: "rub.mexxai.com",
          "cf-connecting-ip": "203.0.113.10",
          "cf-ray": "abc123",
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0",
        },
      });
      expect(remoteOpenVol.statusCode).toBe(200);
      expect(remoteOpenVol.json().supported).toBe(false);

      // Malformed language codes must be rejected by Zod regex (prevents LocalDictionaryStore key flooding)
      const badLang = await app.inject({
        method: "POST",
        url: "/api/v1/subtitles/lookup",
        headers: {
          host: "127.0.0.1:3220",
          origin: "http://127.0.0.1:3220",
        },
        payload: { text: "hello", sourceLang: "../etc", targetLang: "vi" },
      });
      expect(badLang.statusCode).toBe(400);
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("serves single-RTT /api/bootstrap, immutable versioned media headers, If-Range, and Brotli/Gzip API compression", async () => {
    const tmpDir = createTestWarehouse();
    const secretToken = "boot-test-secret-token-99";
    const bootApp = await createServer({
      store: new WarehouseStore({ warehouseDir: tmpDir, taxonomy: new TaxonomyLookup() }),
      accessToken: secretToken,
      bypassLoopbackAuth: false,
      logger: false,
    });
    try {
      // 1. Unauthenticated /api/bootstrap returns auth status ONLY (no feed/topics leak)
      const unauth = await bootApp.inject({
        method: "GET",
        url: "/api/bootstrap",
        headers: { host: "rub.mexxai.com" },
      });
      expect(unauth.statusCode).toBe(200);
      const unauthBody = unauth.json();
      expect(unauthBody.auth.authenticated).toBe(false);
      expect(unauthBody.feed).toBeUndefined();
      expect(unauthBody.topics).toBeUndefined();
      expect(unauthBody.systemVolume).toBeUndefined();

      // 2. Authenticated /api/bootstrap collapses auth + topics + interactions + settings + feed in 1 Brotli response
      const authBoot = await bootApp.inject({
        method: "GET",
        url: "/api/bootstrap?sessionId=test_sess&limit=10",
        headers: {
          host: "rub.mexxai.com",
          "x-rub-token": secretToken,
          "accept-encoding": "br, gzip",
        },
      });
      expect(authBoot.statusCode).toBe(200);
      expect(authBoot.headers["content-encoding"]).toBe("br");
      const decompressed = JSON.parse(zlib.brotliDecompressSync(authBoot.rawPayload).toString("utf8"));
      expect(decompressed.auth.authenticated).toBe(true);
      expect(decompressed.topics.totalVideos).toBe(2);
      expect(decompressed.feed.items).toHaveLength(2);
      const v1 = decompressed.feed.items.find((v: { key: string }) => v.key === "tiktok:111");
      expect(v1.videoSizeBytes).toBe(36);
      expect(v1.videoVersion).toBe("sha256video1");

      // 3. Versioned media URL (?v=<sha12>) gets immutable Cache-Control + X-Media-Size + strict If-Range
      const versionedVideo = await bootApp.inject({
        method: "GET",
        url: `/api/v1/media/tiktok/111/video?v=${v1.videoVersion}`,
        headers: {
          host: "rub.mexxai.com",
          "x-rub-token": secretToken,
          range: "bytes=0-9",
        },
      });
      expect(versionedVideo.statusCode).toBe(206);
      expect(versionedVideo.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
      expect(versionedVideo.headers["x-media-size"]).toBe("36");
      expect(versionedVideo.body).toBe("0123456789");

      // Mismatched If-Range falls back to 200 full entity per RFC 7233
      const mismatchIfRange = await bootApp.inject({
        method: "GET",
        url: "/api/v1/media/tiktok/111/video",
        headers: {
          host: "rub.mexxai.com",
          "x-rub-token": secretToken,
          range: "bytes=0-9",
          "if-range": '"stale-etag"',
        },
      });
      expect(mismatchIfRange.statusCode).toBe(200);
      expect(mismatchIfRange.body).toHaveLength(36);
    } finally {
      await bootApp.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
