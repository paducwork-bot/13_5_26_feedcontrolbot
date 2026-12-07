import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../server/server.js";
import { TaxonomyLookup } from "../server/taxonomy.js";
import { WarehouseStore } from "../server/warehouse.js";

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
    expect(feed.items[0].key).toBe("tiktok:111");
    expect(feed.items[0].title).toBe("Học cách phát âm chuẩn trong 60 giây");
    expect(feed.items[0].orientation).toBe("portrait");
    expect(feed.items[0].subtitles).toHaveLength(1);
    expect(feed.items[0].subtitles[0].label).toBe("Tiếng Việt");

    expect(feed.items[1].key).toBe("douyin:222");
    expect(feed.items[1].creator).toBe("Đầu Bếp Mây");
    expect(feed.items[1].orientation).toBe("landscape");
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
    expect(body.contentStructure.hook).toBe("Mở đầu trực diện");
    expect(body.transcript).toBe("Xin chào kho video tự lưu trữ.");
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
      expect(setCookie).toContain("rub_session=v1.");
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
    } finally {
      await protectedApp.close();
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });
});
