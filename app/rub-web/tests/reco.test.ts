import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  computeWatchReward,
  extractVideoFeatures,
  RecommendationEngine,
} from "../server/reco.js";
import { RecoStore } from "../server/reco-store.js";
import { createServer } from "../server/server.js";
import { TaxonomyLookup } from "../server/taxonomy.js";
import { WarehouseStore } from "../server/warehouse.js";

function createRichTestWarehouse(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-reco-test-"));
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

  const insertVideo = db.prepare(`
    INSERT INTO videos (
      video_key, platform, post_id, bundle_relpath, account_handle, post_url, title,
      has_video, has_transcript, duration_sec, width, height, video_codec, audio_type,
      content_format, primary_topic, labels_json, video_language, quality_grade,
      quality_score, selection_score, views, likes, saves, comments, published_at,
      ingested_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, 1080, 1920, 'h264', ?, 'explainer', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertAsset = db.prepare(`
    INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
    VALUES (?, ?, 'video', ?, ?, 12, 'video/mp4', '2026-12-06T09:00:00Z')
  `);

  const fixtures = [
    // AI coding videos across distinct creators
    {
      platform: "tiktok",
      postId: "ai1",
      handle: "dev_alpha",
      title: "Build AI coding agent with Claude #ai #coding",
      dur: 45,
      audio: "speech",
      topic: "technology-ai-tools",
      lang: "en",
      grade: "A",
      score: 82,
      views: 100000,
      likes: 8000,
      saves: 1500,
      ingested: "2026-12-05T10:00:00Z",
    },
    {
      platform: "tiktok",
      postId: "ai2",
      handle: "dev_beta",
      title: "Claude workflow tips for AI coding #ai #coding",
      dur: 50,
      audio: "speech",
      topic: "technology-ai-tools",
      lang: "en",
      grade: "A",
      score: 79,
      views: 80000,
      likes: 6000,
      saves: 1100,
      ingested: "2026-12-05T11:00:00Z",
    },
    {
      platform: "youtube",
      postId: "ai3",
      handle: "dev_gamma",
      title: "Prompt engineering for coding agents #ai",
      dur: 120,
      audio: "speech",
      topic: "technology-ai-tools",
      lang: "en",
      grade: "B",
      score: 76,
      views: 60000,
      likes: 4000,
      saves: null,
      ingested: "2026-12-06T02:00:00Z",
    },
    // Same creator dev_alpha repeated 3 more times to test creator spacing >= 4
    {
      platform: "tiktok",
      postId: "ai4",
      handle: "dev_alpha",
      title: "AI coding terminal tricks part 2 #coding",
      dur: 35,
      audio: "speech",
      topic: "technology-ai-tools",
      lang: "en",
      grade: "A",
      score: 85,
      views: 90000,
      likes: 7500,
      saves: 1200,
      ingested: "2026-12-06T04:00:00Z",
    },
    {
      platform: "tiktok",
      postId: "ai5",
      handle: "dev_alpha",
      title: "AI coding terminal tricks part 3 #coding",
      dur: 38,
      audio: "speech",
      topic: "technology-ai-tools",
      lang: "en",
      grade: "A",
      score: 84,
      views: 88000,
      likes: 7200,
      saves: 1100,
      ingested: "2026-12-06T05:00:00Z",
    },
    // Cooking videos
    {
      platform: "douyin",
      postId: "cook1",
      handle: "chef_mei",
      title: "Món mì xào siêu nhanh buổi tối #cooking #nauan",
      dur: 30,
      audio: "music_only",
      topic: "food-recipes",
      lang: "zh",
      grade: "A",
      score: 88,
      views: null,
      likes: 25000,
      saves: 5000,
      ingested: "2026-12-06T06:00:00Z",
    },
    {
      platform: "douyin",
      postId: "cook2",
      handle: "chef_lin",
      title: "Cách làm bánh trứng giòn rụm #cooking",
      dur: 28,
      audio: "music_only",
      topic: "food-recipes",
      lang: "zh",
      grade: "A",
      score: 86,
      views: null,
      likes: 18000,
      saves: 4000,
      ingested: "2026-12-04T06:00:00Z",
    },
    // Unclassified videos (NULL topic & NULL selection_score)
    {
      platform: "tiktok",
      postId: "un1",
      handle: "fitness_pro",
      title: "Morning stretch routine 10 minutes #fitness",
      dur: 40,
      audio: "speech",
      topic: null,
      lang: "vi",
      grade: null,
      score: null,
      views: 150000,
      likes: 14000,
      saves: 2200,
      ingested: "2026-12-06T08:00:00Z",
    },
    {
      platform: "tiktok",
      postId: "un2",
      handle: "travel_vn",
      title: "Khám phá Đà Lạt mùa sương mù #travel",
      dur: 25,
      audio: "music_only",
      topic: null,
      lang: "vi",
      grade: null,
      score: null,
      views: 95000,
      likes: 9200,
      saves: 1400,
      ingested: "2026-12-06T08:30:00Z",
    },
    {
      platform: "youtube",
      postId: "fin1",
      handle: "finance_vn",
      title: "Quản lý tài chính cá nhân cơ bản #finance",
      dur: 95,
      audio: "speech",
      topic: "finance-personal",
      lang: "vi",
      grade: "B",
      score: 77,
      views: 55000,
      likes: 3200,
      saves: null,
      ingested: "2026-12-05T08:00:00Z",
    },
  ];

  for (const f of fixtures) {
    const key = `${f.platform}:${f.postId}`;
    const bundle = `videos/${f.platform}/${f.postId}`;
    const rel = `${bundle}/media/video.mp4`;
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "TESTVIDEO123");

    insertVideo.run(
      key,
      f.platform,
      f.postId,
      bundle,
      f.handle,
      `https://example.com/${f.postId}`,
      f.title,
      f.dur,
      f.audio,
      f.topic,
      f.topic ? JSON.stringify([f.topic]) : null,
      f.lang,
      f.grade,
      f.score,
      f.score,
      f.views,
      f.likes,
      f.saves,
      50,
      f.ingested,
      f.ingested,
      f.ingested,
    );
    insertAsset.run(`a_${f.postId}`, key, rel, `sha_${f.postId}`);
  }

  db.close();
  return dir;
}

describe("TikTok-style Recommendation Engine & API", () => {
  let warehouseDir = "";
  let recoDbPath = "";
  let store: WarehouseStore;
  let recoStore: RecoStore;
  let app: Awaited<ReturnType<typeof createServer>>;

  beforeAll(async () => {
    warehouseDir = createRichTestWarehouse();
    recoDbPath = path.join(warehouseDir, "rub_reco.sqlite3");
    store = new WarehouseStore({ warehouseDir, taxonomy: new TaxonomyLookup() });
    recoStore = new RecoStore(recoDbPath);
    app = await createServer({ store, recoStore, logger: false });
  });

  afterAll(async () => {
    await app.close();
    recoStore.close();
    fs.rmSync(warehouseDir, { recursive: true, force: true });
  });

  it("computes bounded behavioral watch rewards for skip, partial, completion, and replay", () => {
    const fastSkip = computeWatchReward({ watchSec: 0.8, durationSec: 40 });
    expect(fastSkip.reward).toBeLessThan(-0.5);

    const likedQuick = computeWatchReward({ watchSec: 1.2, durationSec: 40, liked: true });
    expect(likedQuick.reward).toBeGreaterThan(-0.2);

    const completed = computeWatchReward({ watchSec: 38, durationSec: 40 });
    expect(completed.reward).toBeGreaterThanOrEqual(0.75);

    const replayed = computeWatchReward({ watchSec: 75, durationSec: 40, replays: 1 });
    expect(replayed.reward).toBeGreaterThan(completed.reward);
    expect(replayed.reward).toBeLessThanOrEqual(2.0);
  });

  it("extracts features cleanly for both classified and unclassified videos", () => {
    const unclassified = store.getIndexedByKey("tiktok:un1")!;
    const feats = extractVideoFeatures(unclassified);
    expect(feats.some((f) => f.axis === "creator" && f.value === "tiktok:fitness_pro")).toBe(true);
    expect(feats.some((f) => f.axis === "keyword" && f.value === "fitness")).toBe(true);
    expect(feats.some((f) => f.axis === "duration_bucket" && f.value === "20-60s")).toBe(true);
    expect(feats.some((f) => f.axis === "primary_topic")).toBe(false);
  });

  it("adapts next recommendations in real time after watching/liking/saving and cooling skipped topics", async () => {
    // Quick-skip cooking video -> cools food-recipes & chef_mei
    const skipRes = await app.inject({
      method: "POST",
      url: "/api/v1/events/watch",
      payload: { videoKey: "douyin:cook1", watchSec: 0.7, durationSec: 30, replays: 0 },
    });
    expect(skipRes.statusCode).toBe(200);
    expect(skipRes.json().reward).toBeLessThan(-0.5);

    // Watch full + replay + like + save AI coding video
    const watchRes = await app.inject({
      method: "POST",
      url: "/api/v1/events/watch",
      payload: { videoKey: "tiktok:ai1", watchSec: 60, durationSec: 45, replays: 1 },
    });
    expect(watchRes.statusCode).toBe(200);
    expect(watchRes.json().reward).toBeGreaterThan(1.0);

    await app.inject({
      method: "POST",
      url: "/api/v1/interactions/like",
      payload: { videoKey: "tiktok:ai1", value: true },
    });
    await app.inject({
      method: "POST",
      url: "/api/v1/interactions/save",
      payload: { videoKey: "tiktok:ai1", value: true },
    });

    // Interaction state persists both like & save
    const stateRes = await app.inject({ method: "GET", url: "/api/v1/interactions/state" });
    expect(stateRes.statusCode).toBe(200);
    expect(stateRes.json().likedKeys).toContain("tiktok:ai1");
    expect(stateRes.json().savedKeys).toContain("tiktok:ai1");

    // Next recommendations should prioritize unseen AI coding videos ahead of cooking
    const nextRes = await app.inject({
      method: "POST",
      url: "/api/v1/feed/next",
      payload: {
        limit: 6,
        excludeKeys: ["douyin:cook1", "tiktok:ai1"],
        recentKeys: ["tiktok:ai1"],
      },
    });
    expect(nextRes.statusCode).toBe(200);
    const items = nextRes.json().items as Array<{ key: string; primaryTopic: string | null }>;
    expect(items.length).toBe(6);
    expect(items[0]?.primaryTopic).toBe("technology-ai-tools");
    // Excluded keys never appear
    expect(items.some((i) => i.key === "tiktok:ai1" || i.key === "douyin:cook1")).toBe(false);
    // Cook2 (cooled topic) should not be #1
    expect(items[0]?.key).not.toBe("douyin:cook2");
  });

  it("enforces creator spacing (>= 4 slides) across ranked pages when distinct creators exist", () => {
    const engine = new RecommendationEngine(recoStore);
    const ranked = engine.rankCandidates({
      userId: "owner",
      candidates: store.getAllIndexedVideos(),
      limit: 8,
      deterministic: true,
    });
    const creators = ranked.map((r) => r.entry.video.accountHandle);
    for (let i = 0; i < creators.length; i += 1) {
      for (let j = i + 1; j < Math.min(i + 4, creators.length); j += 1) {
        if (creators[i] === "dev_alpha") {
          expect(creators[j]).not.toBe("dev_alpha");
        }
      }
    }
  });

  it("supports isolated test profiles, active switching, reset, and blocks non-loopback internal calls", async () => {
    // Public / proxied requests must be blocked from internal endpoints
    const blockedCf = await app.inject({
      method: "GET",
      url: "/api/internal/reco/profiles",
      headers: { host: "rub.mexxai.com", "cf-connecting-ip": "1.2.3.4" },
    });
    expect(blockedCf.statusCode).toBe(403);

    const blockedXff = await app.inject({
      method: "GET",
      url: "/api/internal/reco/profiles",
      headers: { host: "127.0.0.1:3220", "x-forwarded-for": "8.8.8.8" },
    });
    expect(blockedXff.statusCode).toBe(403);

    // Direct loopback works
    const createRes = await app.inject({
      method: "POST",
      url: "/api/internal/reco/profiles",
      headers: { host: "127.0.0.1:3220" },
      payload: {
        userId: "test-cooking",
        displayName: "Test Cooking",
        description: "Gu nấu ăn",
        activate: true,
      },
    });
    expect(createRes.statusCode).toBe(200);
    expect(createRes.json().activeUserId).toBe("test-cooking");

    // New profile has clean interaction state (owner's likes do not leak)
    const cleanState = await app.inject({ method: "GET", url: "/api/v1/interactions/state" });
    expect(cleanState.json().userId).toBe("test-cooking");
    expect(cleanState.json().likedKeys).toHaveLength(0);

    // Inspect endpoint returns formula breakdown
    const inspectRes = await app.inject({
      method: "GET",
      url: "/api/internal/reco/inspect?userId=owner&topLimit=5",
      headers: { host: "127.0.0.1:3220" },
    });
    expect(inspectRes.statusCode).toBe(200);
    const body = inspectRes.json();
    expect(body.inspect.formulaVersion).toBe("rub-reco-v1");
    expect(body.inspect.topNext).toHaveLength(5);
    expect(body.inspect.recentEvents.length).toBeGreaterThan(0);

    // Switch back to owner and reset test-cooking
    await app.inject({
      method: "POST",
      url: "/api/internal/reco/active",
      headers: { host: "127.0.0.1:3220" },
      payload: { userId: "owner" },
    });
    const delRes = await app.inject({
      method: "POST",
      url: "/api/internal/reco/delete",
      headers: { host: "127.0.0.1:3220" },
      payload: { userId: "test-cooking" },
    });
    expect(delRes.statusCode).toBe(200);
  });
});
