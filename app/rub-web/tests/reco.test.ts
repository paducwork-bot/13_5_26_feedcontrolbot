import { PlaybackCoverage } from "../src/lib/playback-coverage.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  computeWatchReward,
  extractVideoFeatures,
  prepareRecommendationIndex,
  profileVideoPsychology,
  RecommendationEngine,
} from "../server/reco.js";
import {
  buildDemographicContext,
  computeBirthFunCard,
  computeDemographicPriorWeight,
  resolveTimeBucket,
} from "../server/reco-psychology.js";
import { RecoStore } from "../server/reco-store.js";
import { createServer } from "../server/server.js";
import { TaxonomyLookup } from "../server/taxonomy.js";
import { WarehouseStore } from "../server/warehouse.js";
import { feedResponseSchema, personalProfileResponseSchema } from "../shared/contracts.js";
import { feedContinuation, mergeTailRerankSlides, extractVideosFromSlides } from "../src/lib/exercise-pruner.js";
import { DecisionRegistry } from "../server/reco-decisions.js";
import type { FeedSlideItem } from "../shared/contracts.js";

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
    // Light entertainment / dance / music / education fixtures for rub-reco-v2 pacing tests
    {
      platform: "tiktok",
      postId: "edu1",
      handle: "eng_coach",
      title: "English grammar tenses mastery lesson 1 #english",
      dur: 70,
      audio: "speech",
      topic: "education-english-learning",
      lang: "en",
      grade: "A",
      score: 84,
      views: 110000,
      likes: 9000,
      saves: 2100,
      ingested: "2026-12-06T07:00:00Z",
    },
    {
      platform: "tiktok",
      postId: "edu2",
      handle: "cn_teacher",
      title: "HSK 4 Chinese pronunciation & grammar drill #chinese",
      dur: 80,
      audio: "speech",
      topic: "education-chinese-learning",
      lang: "zh",
      grade: "A",
      score: 83,
      views: 95000,
      likes: 7800,
      saves: 1900,
      ingested: "2026-12-06T07:10:00Z",
    },
    {
      platform: "youtube",
      postId: "edu3",
      handle: "sci_lab",
      title: "How quantum memory works explained clearly #science",
      dur: 110,
      audio: "speech",
      topic: "education-science-education",
      lang: "en",
      grade: "A",
      score: 82,
      views: 120000,
      likes: 8500,
      saves: 1700,
      ingested: "2026-12-06T07:20:00Z",
    },
    {
      platform: "douyin",
      postId: "dance1",
      handle: "dancer_lin",
      title: "Trend nhảy siêu cuốn cuối tuần #dance #nhay",
      dur: 18,
      audio: "music_only",
      topic: "entertainment-dance",
      lang: "zh",
      grade: "A",
      score: 86,
      views: null,
      likes: 42000,
      saves: 6200,
      ingested: "2026-12-06T08:15:00Z",
    },
    {
      platform: "tiktok",
      postId: "music1",
      handle: "vibe_beats",
      title: "Chill acoustic cover buổi tối #music",
      dur: 24,
      audio: "music_only",
      topic: "entertainment-music-performance",
      lang: "vi",
      grade: "A",
      score: 84,
      views: 140000,
      likes: 16000,
      saves: 2800,
      ingested: "2026-12-06T08:20:00Z",
    },
    {
      platform: "tiktok",
      postId: "comedy1",
      handle: "fun_skits",
      title: "Tình huống hài công sở 15 giây #comedy",
      dur: 16,
      audio: "speech_with_music",
      topic: "entertainment-comedy",
      lang: "vi",
      grade: "B",
      score: 79,
      views: 130000,
      likes: 13000,
      saves: 1500,
      ingested: "2026-12-06T08:25:00Z",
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

  it("excludes seek gaps and repeated sections even when the final frame is reached", () => {
    const coverage = new PlaybackCoverage();
    coverage.add(0, 10);
    coverage.add(2, 10);
    coverage.add(18, 20);
    expect(coverage.seconds).toBe(12);
    expect(computeWatchReward({
      watchSec: 20, durationSec: 20, maxProgress: 1, coveredSec: coverage.seconds,
    })).toMatchObject({ watchRatio: 0.6, signalKind: "mid_drop" });
    coverage.add(9, 19);
    expect(coverage.seconds).toBe(20);
  });

  it("keeps attention, playback coverage and study actions independent", () => {
    const partial = computeWatchReward({ watchSec: 39, durationSec: 600, maxProgress: 0.065 });
    expect(partial).toMatchObject({ watchRatio: 0.065, signalKind: "mid_drop", learningIntent: false });
    expect(partial.attentionScore).toBeGreaterThan(0.8);
    expect(partial.reward).toBeLessThan(0.6);
    const almost = computeWatchReward({ watchSec: 91.99, durationSec: 100 });
    expect(almost.signalKind).toBe("mid_drop");
    expect(computeWatchReward({ watchSec: 92, durationSec: 100 }).signalKind).toBe("clean_complete");
    expect(computeWatchReward({ watchSec: 12, durationSec: 12, maxProgress: 0.4,
      signals: { seekBackCount: 2, subtitleInteractions: 2 } })).toMatchObject({
      watchRatio: 0.4, signalKind: "mid_drop", learningIntent: true,
    });
    expect(computeWatchReward({ watchSec: 5, durationSec: 10,
      signals: { pauseCount: 1, pauseSec: 20 } }).signalKind).toBe("mid_drop");
    expect(computeWatchReward({ watchSec: 45, durationSec: null }).signalKind).toBe("mid_drop");
    expect(computeWatchReward({ watchSec: 4, durationSec: 4 }).signalKind).toBe("clean_complete");
  });

  it("continues each pinned prefix and restarts at the first slot on phase change", () => {
    const engine = new RecommendationEngine(recoStore);
    const candidates = store.getAllIndexedVideos();
    const params = { userId: "phase-check", candidates, limit: 10, deterministic: true };
    const ref = engine.rankCandidatesWithMeta(params);
    expect(ref.items).toHaveLength(10);
    for (let n = 1; n <= 30; n++) {
      const previousPlan = { ...ref, planIndex: (n - 1) % 10 };
      const [first] = engine.rankCandidates({ ...params, previousPlan, limit: 1 });
      expect(first!.planIndex).toBe(n % 10);
      expect(first!.breakdown.slot).toBe(ref.items[n % 10]!.breakdown.slot);
    }
    const [reset] = engine.rankCandidates({
      ...params, previousPlan: { ...ref, phase: "study_aversion", planIndex: 6 },
    });
    expect(reset!.planIndex).toBe(0);
    recoStore.deleteProfile(params.userId);
  });

  it("delivers the full balanced mix across 50 one-swipe tail refreshes", () => {
    const engine = new RecommendationEngine(recoStore);
    const registry = new DecisionRegistry();
    const userId = "balanced-simulation";
    const seed = store.getAllIndexedVideos()[0]!;
    const candidates = Array.from({ length: 100 }, (_, i) => ({
      ...seed,
      video: { ...seed.video, key: "tiktok:" + i, accountHandle: "creator" + i, primaryTopic: "topic" + i },
    }));
    const nowMs = Date.parse("2026-12-14T05:00:00Z");
    // Establish a neutral history before the active session.
    for (const entry of candidates.slice(-3)) {
      recoStore.recordWatchEvent({
        userId, videoKey: entry.video.key, watchSec: 10, durationSec: 30,
        watchRatio: 1 / 3, replays: 0, reward: 0, features: [],
        nowIso: new Date(nowMs - 24 * 3600_000).toISOString(),
      });
    }
    function rank(prefix: FeedSlideItem[]): FeedSlideItem[] {
      const head = extractVideosFromSlides(prefix);
      const cursor = feedContinuation(head);
      const previousPlan = registry.resolve(userId, {
        decisionId: cursor.previousDecisionId, videoKey: cursor.recentKeys.at(-1) ?? "",
      });
      const ranking = engine.rankCandidatesWithMeta({
        userId, candidates, nowMs, previousPlan, limit: 12,
        planOffset: cursor.planOffset, excludeKeys: new Set(cursor.excludeKeys),
      });
      expect(ranking.phase).toBe("balanced");
      return ranking.items.map((item) => ({
        kind: "video", id: item.entry.video.key,
        video: { ...item.entry.video, decisionId: registry.issue(userId, undefined, ranking, item) },
      }));
    }
    try {
      let queue = rank([]);
      for (let i = 0; i < 50; i++) {
        const slide = queue[i]!;
        if (slide.kind !== "video") throw new Error("Expected video");
        const decision = registry.resolve(userId, {
          videoKey: slide.video.key, decisionId: slide.video.decisionId,
        });
        recoStore.recordImpression(decision!);
        const keep = i + 3;
        queue = mergeTailRerankSlides(queue, rank(queue.slice(0, keep)), i + 1, keep);
      }
      const { slots } = recoStore.getDeliveryMetrics(userId);
      expect([slots.exploit.shown, slots.explore.shown, slots.relief.shown, slots.fresh.shown])
        .toEqual([30, 10, 5, 5]);
    } finally {
      recoStore.deleteProfile(userId);
    }
  });

  it("counts active cards once, binds decisions to the viewer, and attributes first watches", async () => {
    const sessionId = "delivery-test";
    const userId = "delivery-test";
    const prior = recoStore.getActiveDefaultUserId();
    recoStore.createProfile(userId, "Delivery");
    recoStore.setActiveDefaultUserId(userId);
    try {
      const res = await app.inject({ method: "GET", url: "/api/v1/feed?sort=recommended&sessionId=" + sessionId });
      const feed = feedResponseSchema.parse(res.json());
      const prefix = feed.items.slice(0, 3);
      const next = await app.inject({
        method: "POST", url: "/api/v1/feed/next", payload: {
          ...feedContinuation(prefix), sessionId, limit: 1,
        },
      });
      const card = feedResponseSchema.parse(next.json()).items[0]!;
      const event = { decisionId: card.decisionId, videoKey: card.key, sessionId };
      expect(event.decisionId).toBeTruthy();
      const show = (payload = event) => app.inject({ method: "POST", url: "/api/v1/events/impression", payload });
      const metrics = () => recoStore.getDeliveryMetrics(userId);
      expect(metrics().total.shown).toBe(0);
      await show({ ...event, sessionId: "other" });
      await show({ ...event, videoKey: prefix[0]!.key });
      recoStore.setActiveDefaultUserId(prior);
      await show();
      recoStore.setActiveDefaultUserId(userId);
      expect(metrics().total.shown).toBe(0);
      expect((await show()).statusCode).toBe(200);
      await show();
      expect(metrics().total.shown).toBe(1);
      expect(metrics().slots.relief.shown).toBe(1);
      const watch = (watchSec: number, payload = event) => app.inject({
        method: "POST", url: "/api/v1/events/watch",
        payload: { ...payload, watchSec, durationSec: 600, maxProgress: watchSec / 600 },
      });
      expect((await watch(39)).statusCode).toBe(200);
      await watch(600);
      expect(metrics().total).toMatchObject({ shown: 1, watched: 1, complete: 0 });
      const earlier = { ...event, videoKey: prefix[0]!.key, decisionId: prefix[0]!.decisionId };
      await watch(1, earlier);
      await show(earlier);
      expect(metrics().total).toMatchObject({ shown: 2, watched: 2, skips: 1 });
      expect(metrics().durations.long.watched).toBe(2);
      const inspect = await app.inject({ method: "GET", url: "/api/internal/reco/inspect",
        headers: { host: "127.0.0.1:3220" } });
      expect(inspect.json().inspect.delivery).toEqual(metrics());
      recoStore.resetProfile(userId);
      expect(metrics().total.shown).toBe(0);
    } finally {
      recoStore.setActiveDefaultUserId(prior);
      recoStore.deleteProfile(userId);
    }
  });

  it("extracts features cleanly for both classified and unclassified videos", () => {
    const unclassified = store.getIndexedByKey("tiktok:un1")!;
    const feats = extractVideoFeatures(unclassified);
    expect(feats.some((f) => f.axis === "creator" && f.value === "tiktok:fitness_pro")).toBe(true);
    expect(feats.some((f) => f.axis === "keyword" && f.value === "fitness")).toBe(true);
    expect(feats.some((f) => f.axis === "duration_bucket" && f.value === "20-60s")).toBe(true);
    expect(feats.some((f) => f.axis === "primary_topic")).toBe(false);
  });

  it("keeps ranking and session tie breaks identical after warming shared features", () => {
    const engine = new RecommendationEngine(recoStore);
    const catalog = [...store.getAllIndexedVideos()];
    const params = {
      userId: recoStore.getActiveDefaultUserId(),
      sessionSalt: "sample:tiếng-Việt",
      nowMs: Date.UTC(2026, 11, 7),
      limit: 12,
    };
    const cold = engine.rankCandidates({ ...params, candidates: [...catalog] });
    prepareRecommendationIndex(catalog);
    const warm = engine.rankCandidates({ ...params, candidates: catalog });
    expect(warm).toEqual(cold);
    expect(warm.length).toBeGreaterThan(1);
    for (const { entry, breakdown } of warm) {
      const input = `${params.sessionSalt}:${entry.video.key}`;
      let hash = 2166136261;
      for (let i = 0; i < input.length; i++) {
        hash = Math.imul(hash ^ input.charCodeAt(i), 16777619);
      }
      const jitter = (((hash >>> 0) % 10000) / 10000 - 0.5) * 0.038;
      expect(breakdown.jitter).toBe(Number(jitter.toFixed(4)));
    }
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
    expect(body.inspect.formulaVersion).toBe("rub-reco-v4.0");
    expect(body.inspect.topNext).toHaveLength(5);
    expect(body.inspect.recentEvents.length).toBeGreaterThan(0);
    expect(body.inspect.psychology.phase).toBeDefined();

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

  it("profiles cognitive load cleanly and triggers automatic relief pacing after consecutive education videos", () => {
    const edu1 = store.getIndexedByKey("tiktok:edu1")!;
    const edu2 = store.getIndexedByKey("tiktok:edu2")!;
    const edu3 = store.getIndexedByKey("youtube:edu3")!;
    const dance1 = store.getIndexedByKey("douyin:dance1")!;

    expect(profileVideoPsychology(edu1).cognitiveTier).toBe("high");
    expect(profileVideoPsychology(dance1).cognitiveTier).toBe("low");

    const uid = "fatigue-tester";
    recoStore.createProfile(uid, "Fatigue Tester");
    const baseMs = Date.parse("2026-12-10T02:00:00Z"); // 09:00 Asia/Ho_Chi_Minh (morning)

    // Watch 3 heavy education videos back-to-back (even with high positive engagement!)
    for (const [idx, entry] of [edu1, edu2, edu3].entries()) {
      const ts = new Date(baseMs + idx * 75_000).toISOString();
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: entry.video.key,
        watchSec: 65,
        durationSec: entry.video.durationSec,
        watchRatio: 0.9,
        replays: 0,
        reward: 0.75,
        features: extractVideoFeatures(entry),
        cognitiveTier: profileVideoPsychology(entry).cognitiveTier,
        nowIso: ts,
      });
    }

    const engine = new RecommendationEngine(recoStore);
    const afterEduMs = baseMs + 240_000;
    const inspectTired = engine.inspectUser({
      userId: uid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 6,
      nowMs: afterEduMs,
    });

    expect(inspectTired.psychology.cognitiveFatigue).toBeGreaterThanOrEqual(0.62);
    expect(inspectTired.psychology.phase).toBe("relief_needed");
    expect(inspectTired.topNext[0]?.breakdown.slot).toBe("relief");
    expect(inspectTired.topNext[0]?.breakdown.cognitiveTier).toBe("low");

    // Watching a dance/relief video recovers fatigue smoothly
    recoStore.recordWatchEvent({
      userId: uid,
      videoKey: dance1.video.key,
      watchSec: 18,
      durationSec: dance1.video.durationSec,
      watchRatio: 1.0,
      replays: 0,
      reward: 0.75,
      features: extractVideoFeatures(dance1),
      cognitiveTier: "low",
      nowIso: new Date(afterEduMs + 25_000).toISOString(),
    });
    const inspectRecovered = engine.inspectUser({
      userId: uid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 4,
      nowMs: afterEduMs + 40_000,
    });
    expect(inspectRecovered.psychology.cognitiveFatigue).toBeLessThan(
      inspectTired.psychology.cognitiveFatigue,
    );
    expect(inspectRecovered.psychology.phase).toBe("balanced");
    recoStore.deleteProfile(uid);
  });

  it("activates FlowLock when a user in a deep-learning streak quick-skips a light relief video", () => {
    const uid = "flow-tester";
    recoStore.createProfile(uid, "Flow Tester");
    const edu1 = store.getIndexedByKey("tiktok:edu1")!;
    const edu2 = store.getIndexedByKey("tiktok:edu2")!;
    const dance1 = store.getIndexedByKey("douyin:dance1")!;
    const baseMs = Date.parse("2026-12-10T02:00:00Z");

    for (const [idx, entry] of [edu1, edu2].entries()) {
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: entry.video.key,
        watchSec: 68,
        durationSec: entry.video.durationSec,
        watchRatio: 0.95,
        replays: 0,
        reward: 0.75,
        features: extractVideoFeatures(entry),
        cognitiveTier: "high",
        nowIso: new Date(baseMs + idx * 80_000).toISOString(),
      });
    }
    // User fast-skips the light dance clip -> signals "don't interrupt my learning flow!"
    recoStore.recordWatchEvent({
      userId: uid,
      videoKey: dance1.video.key,
      watchSec: 0.7,
      durationSec: dance1.video.durationSec,
      watchRatio: 0.04,
      replays: 0,
      reward: -0.65,
      features: extractVideoFeatures(dance1),
      cognitiveTier: "low",
      nowIso: new Date(baseMs + 165_000).toISOString(),
    });

    const engine = new RecommendationEngine(recoStore);
    const inspect = engine.inspectUser({
      userId: uid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 5,
      nowMs: baseMs + 170_000,
    });
    expect(inspect.psychology.flowLock).toBe(true);
    expect(inspect.psychology.phase).toBe("focus_flow");
    expect(inspect.slotMix.relief).toBe(0);
    expect(inspect.topNext[0]?.breakdown.cognitiveTier).toBe("high");
    recoStore.deleteProfile(uid);
  });

  it("automatically detects Mood Pivot when quick-skipping videos that match established long-term taste", () => {
    const uid = "mood-pivot-tester";
    recoStore.createProfile(uid, "Mood Pivot Tester");
    const ai1 = store.getIndexedByKey("tiktok:ai1")!;
    const ai2 = store.getIndexedByKey("tiktok:ai2")!;
    const ai3 = store.getIndexedByKey("youtube:ai3")!;
    const ai4 = store.getIndexedByKey("tiktok:ai4")!;
    const dance1 = store.getIndexedByKey("douyin:dance1")!;

    // Yesterday: user strongly loved AI/tech videos (established baseline taste)
    const yesterdayMs = Date.parse("2026-12-09T03:00:00Z");
    for (const [idx, entry] of [ai1, ai2].entries()) {
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: entry.video.key,
        watchSec: 55,
        durationSec: entry.video.durationSec,
        watchRatio: 1.1,
        replays: 1,
        reward: 1.05,
        features: extractVideoFeatures(entry),
        cognitiveTier: "high",
        nowIso: new Date(yesterdayMs + idx * 60_000).toISOString(),
      });
    }

    // Today evening: user fast-skips 2 AI videos that match their established long-term taste
    const todayMs = Date.parse("2026-12-10T13:00:00Z"); // 20:00 Vietnam
    for (const [idx, entry] of [ai3, ai4].entries()) {
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: entry.video.key,
        watchSec: 0.8,
        durationSec: entry.video.durationSec,
        watchRatio: 0.02,
        replays: 0,
        reward: -0.65,
        features: extractVideoFeatures(entry),
        cognitiveTier: "high",
        nowIso: new Date(todayMs + idx * 10_000).toISOString(),
      });
    }

    const engine = new RecommendationEngine(recoStore);
    const pivoted = engine.inspectUser({
      userId: uid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 5,
      nowMs: todayMs + 25_000,
    });
    expect(pivoted.psychology.inTasteSkipCount).toBeGreaterThanOrEqual(2);
    expect(pivoted.psychology.phase).toBe("mood_pivot");
    expect(pivoted.psychology.cooledCognitiveTiers).toContain("high");
    expect(pivoted.psychology.targetCognitiveLoad).toBeLessThanOrEqual(0.25);
    expect(pivoted.topNext[0]?.breakdown.cognitiveTier).toBe("low");

    // Once user latches onto a light dance video, skip streak clears and new mood locks in
    recoStore.recordWatchEvent({
      userId: uid,
      videoKey: dance1.video.key,
      watchSec: 18,
      durationSec: dance1.video.durationSec,
      watchRatio: 1.0,
      replays: 0,
      reward: 0.75,
      features: extractVideoFeatures(dance1),
      cognitiveTier: "low",
      nowIso: new Date(todayMs + 50_000).toISOString(),
    });
    const latched = engine.inspectUser({
      userId: uid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 4,
      nowMs: todayMs + 60_000,
    });
    expect(latched.psychology.inTasteSkipCount).toBe(0);
    expect(latched.psychology.phase).toBe("balanced");
    recoStore.deleteProfile(uid);
  });

  it("adapts circadian buckets by timezone and enforces Method A decaying demographic priors (0% zodiac weight)", async () => {
    // Morning vs Late Night in Asia/Ho_Chi_Minh
    expect(resolveTimeBucket(Date.parse("2026-12-10T01:30:00Z"), "Asia/Ho_Chi_Minh")).toBe(
      "morning",
    ); // 08:30
    expect(resolveTimeBucket(Date.parse("2026-12-10T16:30:00Z"), "Asia/Ho_Chi_Minh")).toBe(
      "late_night",
    ); // 23:30

    // Demographic prior decays exponentially toward 0% as behavior accumulates
    expect(computeDemographicPriorWeight(0)).toBeCloseTo(0.22, 3);
    expect(computeDemographicPriorWeight(15)).toBeLessThan(0.1);
    expect(computeDemographicPriorWeight(65)).toBe(0);

    // Method A guarantee: two users with same age cohort (1996) but different zodiac signs get identical demoPrior scores
    const demoAries = buildDemographicContext({
      birthDate: "1996-04-01",
      gender: "male",
      tastePrefs: { learnVsFun: 0, exploreAppetite: 0, energyLevel: 0, showBirthFunCard: true },
      eventCount: 0,
      nowMs: Date.parse("2026-12-10T02:00:00Z"),
    });
    const demoScorpio = buildDemographicContext({
      birthDate: "1996-11-01",
      gender: "male",
      tastePrefs: { learnVsFun: 0, exploreAppetite: 0, energyLevel: 0, showBirthFunCard: true },
      eventCount: 0,
      nowMs: Date.parse("2026-12-10T02:00:00Z"),
    });
    for (const entry of store.getAllIndexedVideos()) {
      const psych = profileVideoPsychology(entry);
      expect(demoAries.scoreCandidate(entry, psych)).toBe(
        demoScorpio.scoreCandidate(entry, psych),
      );
    }

    // Fun birth card is purely UX storytelling with explicit 0% ranking note
    const funCard = computeBirthFunCard({
      birthDate: "1996-04-01",
      showBirthFunCard: true,
      topTopics: [{ value: "education-english-learning", label: "Tiếng Anh", score: 0.8 }],
      watchedVideos: 25,
      nowMs: Date.parse("2026-12-10T02:00:00Z"),
    });
    expect(funCard?.zodiacName).toBe("Bạch Dương");
    expect(funCard?.rankingImpactNote).toContain("0%");

    // Profile PUT endpoint validates invalid dates & timezones and persists valid demographics
    const badDateRes = await app.inject({
      method: "PUT",
      url: "/api/v1/profile/me",
      payload: { birthDate: "2020-02-30" },
    });
    expect(badDateRes.statusCode).toBe(400);

    const badTzRes = await app.inject({
      method: "PUT",
      url: "/api/v1/profile/me",
      payload: { timezone: "Mars/Olympus_Mons" },
    });
    expect(badTzRes.statusCode).toBe(400);

    const updateRes = await app.inject({
      method: "PUT",
      url: "/api/v1/profile/me",
      payload: {
        birthDate: "1996-08-15",
        gender: "male",
        timezone: "Asia/Ho_Chi_Minh",
        tastePrefs: { learnVsFun: 0.2, exploreAppetite: 0.3, energyLevel: -0.1, showBirthFunCard: true },
      },
    });
    expect(updateRes.statusCode).toBe(200);
    const parsedProfile = personalProfileResponseSchema.parse(updateRes.json());
    expect(parsedProfile.profile.birthDate).toBe("1996-08-15");
    expect(parsedProfile.profile.gender).toBe("male");
    expect(parsedProfile.demographics.generation).toBe("Millennial");
    expect(parsedProfile.demographics.birthFunCard?.zodiacName).toBe("Sư Tử");
    expect(parsedProfile.circadianProfile).toHaveLength(4);
    expect(parsedProfile.behavioralTraits.length).toBeGreaterThanOrEqual(3);
  });

  it("incorporates all micro-signals (pause, rewatch, rewind, dwell swipe-away, volume up/down, return-to-previous, creator-visit, external-open) into rewards and rankings", async () => {
    // 1. Intentional pause boosts reward & protects against false quick-skip
    const quickSkip = computeWatchReward({
      watchSec: 1.5,
      durationSec: 30,
      maxProgress: 0.05,
      signals: { dwellSec: 1.5, exitDirection: "next" },
    });
    const pausedRead = computeWatchReward({
      watchSec: 1.5,
      durationSec: 30,
      maxProgress: 0.05,
      signals: { dwellSec: 7.5, pauseCount: 1, pauseSec: 6.0, exitDirection: "next" },
    });
    expect(quickSkip.reward).toBeLessThanOrEqual(-0.55);
    expect(pausedRead.reward).toBeGreaterThan(0);

    // 2. Clean 1x completion vs context-aware rewatch (active study rewatch boosts strongly; passive music/dance loops stay capped)
    const normalWatch = computeWatchReward({ watchSec: 30, durationSec: 30, maxProgress: 1.0 });
    const activeRewatched = computeWatchReward({
      watchSec: 60,
      durationSec: 30,
      maxProgress: 1.0,
      replays: 2,
      signals: { seekBackCount: 1, subtitleInteractions: 1 },
      videoContext: { primaryTopic: "education-english-learning", audioType: "speech", archetype: "pure_study" },
    });
    const passiveDanceLoop = computeWatchReward({
      watchSec: 90,
      durationSec: 30,
      maxProgress: 1.0,
      replays: 3,
      videoContext: { primaryTopic: "entertainment-dance", audioType: "music_only", archetype: "pure_relief" },
    });
    const rewound = computeWatchReward({
      watchSec: 20,
      durationSec: 30,
      maxProgress: 0.65,
      signals: { seekBackCount: 2 },
    });
    const plainMid = computeWatchReward({ watchSec: 20, durationSec: 30, maxProgress: 0.65 });
    const fakeScrubForward = computeWatchReward({
      watchSec: 3,
      durationSec: 60,
      maxProgress: 0.95,
      signals: { dwellSec: 3.5, seekForwardCount: 3, exitDirection: "next" },
    });
    expect(normalWatch.signalKind).toBe("clean_complete");
    expect(activeRewatched.signalKind).toBe("active_rewatch");
    expect(activeRewatched.reward).toBeGreaterThan(normalWatch.reward + 0.4);
    expect(passiveDanceLoop.signalKind).toBe("passive_loop");
    expect(passiveDanceLoop.reward - normalWatch.reward).toBeLessThanOrEqual(0.15);
    expect(passiveDanceLoop.axisMultipliers?.creator).toBeLessThan(1);
    expect(rewound.reward).toBeGreaterThan(plainMid.reward + 0.2);
    expect(fakeScrubForward.reward).toBeLessThan(0.15);

    // 3. Fast swipe-away vs accidental overshoot when scrolling UP back to previous video
    const instantSwipe = computeWatchReward({
      watchSec: 0.7,
      durationSec: 40,
      maxProgress: 0.02,
      signals: { dwellSec: 0.7, exitDirection: "next" },
    });
    const overshootBack = computeWatchReward({
      watchSec: 0.7,
      durationSec: 40,
      maxProgress: 0.02,
      signals: { dwellSec: 0.7, exitDirection: "prev" },
    });
    expect(instantSwipe.reward).toBeLessThanOrEqual(-0.65);
    expect(overshootBack.reward).toBeCloseTo(-0.04, 2);

    // 4. Going back to previous video (returnedFromNext) gives strong positive revisit bonus + axis multipliers
    const normalShort = computeWatchReward({
      watchSec: 12,
      durationSec: 40,
      maxProgress: 0.3,
    });
    const returnedRevisit = computeWatchReward({
      watchSec: 12,
      durationSec: 40,
      maxProgress: 0.3,
      signals: { dwellSec: 12, returnedFromNext: true, exitDirection: "next" },
    });
    expect(returnedRevisit.reward).toBeGreaterThan(normalShort.reward + 0.3);
    expect(returnedRevisit.axisMultipliers?.creator).toBeGreaterThan(1);

    // 5. Volume up / unmute boosts reward & audio_type learning; volume down / mute only penalizes on early exit
    const volUp = computeWatchReward({
      watchSec: 15,
      durationSec: 30,
      maxProgress: 0.5,
      signals: { unmuteCount: 1, volumeUpCount: 1, volumeDelta: 0.35 },
    });
    const volNeutral = computeWatchReward({ watchSec: 15, durationSec: 30, maxProgress: 0.5 });
    const muteEarlyExit = computeWatchReward({
      watchSec: 8,
      durationSec: 30,
      maxProgress: 0.27,
      signals: { muteCount: 1, volumeDelta: -0.5, exitDirection: "next" },
    });
    const neutralEarlyExit = computeWatchReward({
      watchSec: 8,
      durationSec: 30,
      maxProgress: 0.27,
      signals: { exitDirection: "next" },
    });
    const muteFullWatch = computeWatchReward({
      watchSec: 30,
      durationSec: 30,
      maxProgress: 1.0,
      signals: { muteCount: 1, volumeDelta: -0.5 },
    });
    expect(volUp.reward).toBeGreaterThan(volNeutral.reward + 0.2);
    expect(volUp.axisMultipliers?.audio_type).toBeGreaterThan(1.5);
    expect(muteEarlyExit.reward).toBeLessThan(neutralEarlyExit.reward - 0.1);
    expect(muteFullWatch.reward).toBe(normalWatch.reward);

    // 6. End-to-end API: watch signals persisted & visible in profile, creator-visit & external-open deduped, volume saved
    const uid = "micro_signals_test";
    recoStore.createProfile(uid, "Micro Signals Test");
    const prevDefault = recoStore.getActiveDefaultUserId();
    recoStore.setActiveDefaultUserId(uid);

    try {
      const watchRes = await app.inject({
        method: "POST",
        url: "/api/v1/events/watch",
        payload: {
          videoKey: "douyin:cook1",
          watchSec: 18,
          durationSec: 30,
          maxProgress: 0.6,
          replays: 1,
          signals: {
            dwellSec: 23.5,
            pauseCount: 2,
            pauseSec: 5.5,
            seekBackCount: 1,
            unmuteCount: 1,
            volumeUpCount: 1,
            volumeDelta: 0.3,
            returnedFromNext: true,
            exitDirection: "next",
            fullscreenEntered: true,
            slowdownUsed: true,
            subtitleInteractions: 2,
          },
        },
      });
      expect(watchRes.statusCode).toBe(200);
      expect(watchRes.json().reward).toBeGreaterThan(1.4);

      const creatorRes1 = await app.inject({
        method: "POST",
        url: "/api/v1/events/creator-visit",
        payload: { videoKey: "douyin:cook1" },
      });
      expect(creatorRes1.statusCode).toBe(200);
      expect(creatorRes1.json().reward).toBeCloseTo(0.5, 2);

      // Immediate duplicate within 30 minutes is deduped cleanly
      const creatorRes2 = await app.inject({
        method: "POST",
        url: "/api/v1/events/creator-visit",
        payload: { videoKey: "douyin:cook1" },
      });
      expect(creatorRes2.statusCode).toBe(200);
      expect(creatorRes2.json().reward).toBe(0);

      const extRes = await app.inject({
        method: "POST",
        url: "/api/v1/events/external-open",
        payload: { videoKey: "douyin:cook1" },
      });
      expect(extRes.statusCode).toBe(200);
      expect(extRes.json().reward).toBeCloseTo(0.38, 2);

      const profileRes = await app.inject({ method: "GET", url: "/api/v1/profile/me" });
      expect(profileRes.statusCode).toBe(200);
      const profileData = personalProfileResponseSchema.parse(profileRes.json());
      const watchEv = profileData.recentEvents.find((e) => e.eventType === "watch");
      expect(watchEv?.signals?.pauseCount).toBe(2);
      expect(watchEv?.signals?.returnedFromNext).toBe(true);
      expect(watchEv?.signals?.volumeUpCount).toBe(1);
      expect(profileData.recentEvents.some((e) => e.eventType === "creator_visit")).toBe(true);
      expect(profileData.recentEvents.some((e) => e.eventType === "external_open")).toBe(true);

      // Playback preferences persist volume cleanly
      const volPrefRes = await app.inject({
        method: "PUT",
        url: "/api/v1/settings/playback",
        payload: { muted: false, volume: 0.65 },
      });
      expect(volPrefRes.statusCode).toBe(200);
      expect(volPrefRes.json().volume).toBe(0.65);
      expect(volPrefRes.json().muted).toBe(false);
    } finally {
      recoStore.setActiveDefaultUserId(prevDefault);
      recoStore.deleteProfile(uid);
    }
  });

  it("delivers sharp single-swipe sensitivity, duration-fair long-video rewards, video-grouped session decay, and zero platform/language bleed", () => {
    // 1. Duration-fair rewards: watching 45s of a 180s video is strongly positive (not negative!)
    const longPartial = computeWatchReward({
      watchSec: 45,
      durationSec: 180,
      maxProgress: 0.25,
    });
    const shortFull = computeWatchReward({
      watchSec: 7,
      durationSec: 7,
      maxProgress: 1.0,
    });
    const longFull = computeWatchReward({
      watchSec: 60,
      durationSec: 60,
      maxProgress: 1.0,
    });
    expect(longPartial.reward).toBeGreaterThanOrEqual(0.55);
    expect(longFull.reward).toBeGreaterThan(shortFull.reward + 0.1);

    // 2. Single-swipe positive lift & single quick-skip suppression across slots
    const uid = "sensitivity_bench";
    recoStore.createProfile(uid, "Sensitivity Bench");
    const engine = new RecommendationEngine(recoStore);
    const baseMs = Date.parse("2026-12-10T06:00:00Z"); // 13:00 afternoon (neutral circadian)

    const cook1 = store.getIndexedByKey("douyin:cook1")!;
    const cook2 = store.getIndexedByKey("douyin:cook2")!;
    const ai1 = store.getIndexedByKey("tiktok:ai1")!;
    const ai2 = store.getIndexedByKey("tiktok:ai2")!;
    const fin1 = store.getIndexedByKey("youtube:fin1")!;

    try {
      // Quick-skip cook1 (<1s), then full-watch + like + save + creator_visit ai1 (4 events on 1 video!)
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: cook1.video.key,
        watchSec: 0.6,
        durationSec: cook1.video.durationSec,
        watchRatio: 0.02,
        replays: 0,
        signals: { dwellSec: 0.6, exitDirection: "next" },
        reward: -0.72,
        features: extractVideoFeatures(cook1),
        cognitiveTier: profileVideoPsychology(cook1).cognitiveTier,
        nowIso: new Date(baseMs).toISOString(),
      });
      // Watch fin1 positively right BEFORE ai1 to verify multi-event on ai1 doesn't drown out fin1!
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: fin1.video.key,
        watchSec: 85,
        durationSec: fin1.video.durationSec,
        watchRatio: 0.89,
        replays: 0,
        reward: 0.82,
        features: extractVideoFeatures(fin1),
        cognitiveTier: profileVideoPsychology(fin1).cognitiveTier,
        nowIso: new Date(baseMs + 30_000).toISOString(),
      });
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: ai1.video.key,
        watchSec: 45,
        durationSec: ai1.video.durationSec,
        watchRatio: 1.0,
        replays: 0,
        reward: 0.82,
        features: extractVideoFeatures(ai1),
        cognitiveTier: profileVideoPsychology(ai1).cognitiveTier,
        nowIso: new Date(baseMs + 90_000).toISOString(),
      });
      recoStore.recordToggleInteraction({
        userId: uid,
        videoKey: ai1.video.key,
        kind: "like",
        value: true,
        features: extractVideoFeatures(ai1),
        cognitiveTier: profileVideoPsychology(ai1).cognitiveTier,
        nowIso: new Date(baseMs + 91_000).toISOString(),
      });
      recoStore.recordToggleInteraction({
        userId: uid,
        videoKey: ai1.video.key,
        kind: "save",
        value: true,
        features: extractVideoFeatures(ai1),
        cognitiveTier: profileVideoPsychology(ai1).cognitiveTier,
        nowIso: new Date(baseMs + 92_000).toISOString(),
      });
      recoStore.recordMicroAction({
        userId: uid,
        videoKey: ai1.video.key,
        action: "creator_visit",
        features: extractVideoFeatures(ai1),
        cognitiveTier: profileVideoPsychology(ai1).cognitiveTier,
        nowIso: new Date(baseMs + 93_000).toISOString(),
      });

      const ranked = engine.rankCandidates({
        userId: uid,
        candidates: store.getAllIndexedVideos(),
        limit: 8,
        excludeKeys: new Set([cook1.video.key, ai1.video.key, fin1.video.key]),
        recentShownEntries: [cook1, fin1, ai1],
        nowMs: baseMs + 100_000,
        deterministic: true,
      });

      // Unseen AI video from a DIFFERENT creator (dev_beta / dev_gamma) jumps straight to #1!
      expect(ranked[0]?.entry.video.primaryTopic).toBe("technology-ai-tools");
      expect(ranked[0]?.entry.video.accountHandle).not.toBe("dev_alpha");

      // Cooled cooking topic (cook2) is strongly suppressed out of top 5 (even across explore/fresh slots!)
      const cook2Rank = ranked.findIndex((r) => r.entry.video.key === cook2.video.key);
      expect(cook2Rank === -1 || cook2Rank >= 5).toBe(true);

      // Unrelated TikTok/English video (edu1) has near-zero context bleed compared to genuine topic match (ai2)
      const ai2Scored = ranked.find((r) => r.entry.video.key === ai2.video.key);
      const edu1Scored = ranked.find((r) => r.entry.video.key === "tiktok:edu1");
      expect(ai2Scored).toBeDefined();
      if (ai2Scored && edu1Scored) {
        expect(ai2Scored.breakdown.session).toBeGreaterThan(0.5);
        expect(edu1Scored.breakdown.session).toBeLessThan(0.16);
      }

      // Video-grouped session mood preserves fin1's topic even after 4 sub-events on ai1!
      const inspect = engine.inspectUser({
        userId: uid,
        catalog: store.getAllIndexedVideos(),
        topLimit: 5,
        nowMs: baseMs + 100_000,
      });
      const finSession = inspect.sessionMood.topTopics.find((t) => t.value === "finance-personal");
      expect(finSession).toBeDefined();
      expect(finSession!.score).toBeGreaterThan(0.45);

      // Balanced formula weights sum to ~1.00 with behavioral signals dominating (>= 0.62)
      const w = inspect.weights;
      const sum =
        w.session +
        w.longTerm +
        w.circadian +
        w.pacing +
        w.demoPrior +
        w.prior +
        w.freshness +
        w.explore;
      expect(sum).toBeCloseTo(1.0, 2);
      expect(w.session + w.longTerm).toBeGreaterThanOrEqual(0.62);
    } finally {
      recoStore.deleteProfile(uid);
    }
  });
});
