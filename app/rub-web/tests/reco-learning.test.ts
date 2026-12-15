import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  LearningShadowStore,
  LINGUISTICS_DB_FILENAME,
  resolveNativeTargetBand,
} from "../server/reco-learning.js";
import { RecoStore } from "../server/reco-store.js";
import { createServer } from "../server/server.js";
import { TaxonomyLookup } from "../server/taxonomy.js";
import { WarehouseStore } from "../server/warehouse.js";

function createTestWarehouseFixture(): {
  rootDir: string;
  warehouseDir: string;
  store: WarehouseStore;
  linguisticsDbPath: string;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-learning-test-"));
  const warehouseDir = path.join(rootDir, "warehouse");
  fs.mkdirSync(warehouseDir, { recursive: true });

  const wdb = new DatabaseSync(path.join(warehouseDir, "warehouse.sqlite3"));
  wdb.exec(`
    CREATE TABLE videos (
      video_key TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      post_id TEXT NOT NULL,
      bundle_relpath TEXT NOT NULL,
      account_handle TEXT,
      profile_url TEXT,
      post_url TEXT,
      title TEXT,
      source_status TEXT NOT NULL DEFAULT 'complete',
      has_video INTEGER NOT NULL DEFAULT 1,
      has_audio_stream INTEGER NOT NULL DEFAULT 1,
      has_transcript INTEGER NOT NULL DEFAULT 1,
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
      relpath TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      media_type TEXT
    );
  `);

  const fixtures = [
    {
      key: "youtube:en_b2_long",
      platform: "youtube",
      postId: "en_b2_long",
      title: "How global supply chains adapt to algorithmic disruption",
      dur: 320,
      topic: "knowledge-explainers",
      lang: "en",
    },
    {
      key: "tiktok:en_a1_short",
      platform: "tiktok",
      postId: "en_a1_short",
      title: "Morning coffee routine",
      dur: 25,
      topic: "lifestyle-daily-life",
      lang: "en",
    },
    {
      key: "bilibili:zh_hsk4_long",
      platform: "bilibili",
      postId: "zh_hsk4_long",
      title: "为什么很多年轻人开始重视阅读能力",
      dur: 260,
      topic: "education-chinese-learning",
      lang: "zh",
    },
    {
      key: "douyin:zh_hsk2_short",
      platform: "douyin",
      postId: "zh_hsk2_short",
      title: "今天天气真好一起去喝茶",
      dur: 20,
      topic: "lifestyle-daily-life",
      lang: "zh",
    },
  ];

  for (const fx of fixtures) {
    const mediaRel = `videos/${fx.platform}/${fx.postId}/media/video.mp4`;
    const mediaAbs = path.join(warehouseDir, mediaRel);
    fs.mkdirSync(path.dirname(mediaAbs), { recursive: true });
    fs.writeFileSync(mediaAbs, Buffer.from("fake-mp4-data"));

    wdb
      .prepare(
        `INSERT INTO videos (
           video_key, platform, post_id, bundle_relpath, account_handle, title,
           duration_sec, width, height, video_codec, audio_type, primary_topic,
           labels_json, video_language, quality_grade, quality_score, selection_score,
           ingested_at, updated_at
         ) VALUES (?, ?, ?, ?, '@creator', ?, ?, 1080, 1920, 'h264', 'speech', ?, '[]', ?, 'A', 88, 86,
           '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')`,
      )
      .run(
        fx.key,
        fx.platform,
        fx.postId,
        `videos/${fx.platform}/${fx.postId}`,
        fx.title,
        fx.dur,
        fx.topic,
        fx.lang,
      );
    wdb
      .prepare(
        `INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type)
         VALUES (?, ?, 'video', ?, 'sha_v', 13, 'video/mp4')`,
      )
      .run(`asset_${fx.postId}`, fx.key, mediaRel);
  }
  wdb.close();

  const linguisticsDbPath = path.join(warehouseDir, LINGUISTICS_DB_FILENAME);
  const ldb = new DatabaseSync(linguisticsDbPath);
  ldb.exec(`
    CREATE TABLE profiler_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO profiler_meta VALUES ('profiler_version', 'linguistics.v1');
    CREATE TABLE video_linguistics (
      video_key TEXT PRIMARY KEY,
      language TEXT NOT NULL,
      metadata_language TEXT,
      secondary_language TEXT,
      is_bilingual_mixed INTEGER NOT NULL DEFAULT 0,
      scale_id TEXT NOT NULL,
      band_code TEXT NOT NULL,
      band_index INTEGER NOT NULL,
      difficulty_0_1 REAL NOT NULL,
      active_speech_sec REAL NOT NULL,
      speech_rate_spm REAL NOT NULL,
      duration_sec REAL,
      duration_tier TEXT NOT NULL,
      cue_count INTEGER NOT NULL,
      clean_cue_count INTEGER NOT NULL,
      token_count INTEGER NOT NULL,
      unique_vocab_count INTEGER NOT NULL,
      known_dict_ratio REAL NOT NULL,
      band_histogram_json TEXT NOT NULL,
      top_vocab_json TEXT NOT NULL,
      patterns_json TEXT NOT NULL,
      best_windows_json TEXT NOT NULL,
      audio_type TEXT,
      cloze_eligible INTEGER NOT NULL DEFAULT 0,
      cloze_candidate_count INTEGER NOT NULL DEFAULT 0,
      profiler_confidence REAL NOT NULL,
      profiler_version TEXT NOT NULL,
      sub_pack_sha256 TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE video_vocab_index (
      language TEXT NOT NULL,
      normalized_term TEXT NOT NULL,
      video_key TEXT NOT NULL,
      occurrence_count INTEGER NOT NULL,
      term_band TEXT NOT NULL,
      term_band_index INTEGER NOT NULL,
      cue_indices_json TEXT NOT NULL,
      PRIMARY KEY (language, normalized_term, video_key)
    );
    CREATE TABLE video_pattern_index (
      language TEXT NOT NULL,
      pattern_id TEXT NOT NULL,
      video_key TEXT NOT NULL,
      occurrence_count INTEGER NOT NULL,
      cue_indices_json TEXT NOT NULL,
      PRIMARY KEY (language, pattern_id, video_key)
    );
  `);

  const insertLing = ldb.prepare(`
    INSERT INTO video_linguistics VALUES (
      ?, ?, ?, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?, 20, 20, 120, 70, 0.9, '{}', '[]', ?, '[]',
      'speech', 1, 10, ?, 'linguistics.v1', 'sha_pack', '2026-12-13T00:00:00Z'
    )
  `);

  insertLing.run(
    "youtube:en_b2_long",
    "en",
    "en",
    "en_cefr",
    "B2",
    4,
    0.62,
    240,
    155,
    320,
    "long",
    JSON.stringify([
      { id: "en:academic_hedging", label: "Academic hedging", count: 4, cues: [1, 3] },
      { id: "en:connector_contrast", label: "Contrast connectors", count: 3, cues: [2, 5] },
    ]),
    0.94,
  );
  insertLing.run(
    "tiktok:en_a1_short",
    "en",
    "en",
    "en_cefr",
    "A1",
    1,
    0.08,
    20,
    105,
    25,
    "micro",
    "[]",
    0.9,
  );
  insertLing.run(
    "bilibili:zh_hsk4_long",
    "zh",
    "zh",
    "zh_hsk",
    "HSK4",
    4,
    0.61,
    200,
    220,
    260,
    "long",
    JSON.stringify([{ id: "zh:suiran_danshi", label: "虽然…但是", count: 3, cues: [1, 4] }]),
    0.92,
  );
  insertLing.run(
    "douyin:zh_hsk2_short",
    "zh",
    "zh",
    "zh_hsk",
    "HSK2",
    2,
    0.22,
    18,
    130,
    20,
    "micro",
    "[]",
    0.88,
  );

  const insertVocab = ldb.prepare(`INSERT INTO video_vocab_index VALUES (?, ?, ?, ?, ?, ?, ?)`);
  insertVocab.run("en", "disruption", "youtube:en_b2_long", 4, "B2", 4, "[1,2,4,9]");
  insertVocab.run("en", "algorithm", "youtube:en_b2_long", 3, "B2", 4, "[2,5,8]");
  insertVocab.run("en", "coffee", "tiktok:en_a1_short", 2, "A1", 1, "[0,1]");
  insertVocab.run("zh", "阅读", "bilibili:zh_hsk4_long", 5, "HSK4", 4, "[1,3,5]");
  insertVocab.run("zh", "能力", "bilibili:zh_hsk4_long", 3, "HSK4", 4, "[2,6]");
  insertVocab.run("zh", "喝茶", "douyin:zh_hsk2_short", 2, "HSK2", 2, "[0,1]");
  ldb.close();

  const store = new WarehouseStore({ warehouseDir, taxonomy: new TaxonomyLookup() });
  return { rootDir, warehouseDir, store, linguisticsDbPath };
}

describe("LearningShadowStore & per-user proficiency profiles (S1)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps IELTS 6.5 and HSK 4 onto native language scales without cross-language distortion", () => {
    const en = resolveNativeTargetBand({ code: "en", cert: "IELTS", level: "6.5" });
    expect(en.bandIndex).toBe(4.0);
    expect(en.bandLabel).toBe("B2");

    const zh = resolveNativeTargetBand({ code: "zh", cert: "HSK", level: "4" });
    expect(zh.bandIndex).toBe(4.0);
    expect(zh.bandLabel).toBe("HSK4");
  });

  it("ranks B2/HSK4 long videos with matching review terms and skill hints at top", () => {
    const fx = createTestWarehouseFixture();
    tempDirs.push(fx.rootDir);
    const shadow = new LearningShadowStore(fx.warehouseDir);
    try {
      const profiles = [
        {
          code: "en" as const,
          cert: "IELTS",
          level: "6.5",
          isPreferred: true,
          skills: {
            listening: "average" as const,
            speaking: "average" as const,
            reading: "strong" as const,
            writing: "weak" as const,
          },
          notes: "Cần nâng từ nối & diễn đạt viết học thuật",
        },
        {
          code: "zh" as const,
          cert: "HSK",
          level: "4",
          isPreferred: false,
          skills: {
            listening: "strong" as const,
            speaking: "strong" as const,
            reading: "weak" as const,
            writing: "skip" as const,
          },
          notes: "Không cần luyện viết chữ Hán",
        },
      ];

      const enSnap = shadow.inspectShadow({
        userId: "owner",
        learningProfiles: profiles,
        warehouseStore: fx.store,
        languageFilter: "en",
        reviewTerms: [{ term: "disruption" }, { term: "algorithm" }],
      });
      expect(enSnap.available).toBe(true);
      expect(enSnap.topMatches[0]?.videoKey).toBe("youtube:en_b2_long");
      expect(enSnap.topMatches[0]?.reviewOverlap).toBeGreaterThan(0);
      expect(enSnap.topMatches[0]?.matchedTerms.map((t) => t.term)).toContain("disruption");
      expect(enSnap.topMatches[0]?.skillHintsVi.some((h) => h.includes("Viết"))).toBe(true);

      const zhSnap = shadow.inspectShadow({
        userId: "owner",
        learningProfiles: profiles,
        warehouseStore: fx.store,
        languageFilter: "zh",
        reviewTerms: [{ term: "阅读" }, { term: "能力" }],
      });
      expect(zhSnap.topMatches[0]?.videoKey).toBe("bilibili:zh_hsk4_long");
      expect(zhSnap.topMatches[0]?.skillHintsVi.some((h) => h.includes("Bỏ qua bài tập Viết"))).toBe(
        true,
      );
      expect(zhSnap.topMatches[0]?.skillHintsVi.some((h) => h.includes("luyện Đọc"))).toBe(true);
      expect(zhSnap.supplyMatrix.length).toBe(2);
    } finally {
      shadow.close();
    }
  });

  it("persists learningProfiles via PUT /api/v1/profile/me and guards loopback shadow endpoint", async () => {
    const fx = createTestWarehouseFixture();
    tempDirs.push(fx.rootDir);
    const recoStore = new RecoStore(":memory:");
    const learningStore = new LearningShadowStore(fx.warehouseDir);
    const app = await createServer({
      store: fx.store,
      recoStore,
      learningStore,
      logger: false,
    });

    try {
      const putRes = await app.inject({
        method: "PUT",
        url: "/api/v1/profile/me",
        headers: { host: "127.0.0.1:3220" },
        payload: {
          learningProfiles: [
            {
              code: "en",
              cert: "IELTS",
              level: "6.5",
              isPreferred: true,
              skills: { listening: "average", speaking: "average", reading: "strong", writing: "weak" },
              notes: "Mạnh reading, yếu writing",
            },
            {
              code: "zh",
              cert: "HSK",
              level: "4",
              isPreferred: false,
              skills: { listening: "strong", speaking: "strong", reading: "weak", writing: "skip" },
              notes: "Mạnh nghe nói, yếu đọc, bỏ viết",
            },
          ],
        },
      });
      expect(putRes.statusCode).toBe(200);
      const putBody = putRes.json();
      expect(putBody.profile.learningProfiles).toHaveLength(2);
      expect(putBody.profile.learningProfiles[1].skills.writing).toBe("skip");

      // Loopback shadow call succeeds
      const shadowOk = await app.inject({
        method: "GET",
        url: "/api/internal/reco/learning-shadow?lang=zh&reviewTerms=%E9%98%85%E8%AF%BB",
        headers: { host: "127.0.0.1:3220" },
      });
      expect(shadowOk.statusCode).toBe(200);
      expect(shadowOk.json().topMatches[0]?.videoKey).toBe("bilibili:zh_hsk4_long");

      // Proxied public call to loopback-only endpoint is rejected with 403
      const shadowBlocked = await app.inject({
        method: "GET",
        url: "/api/internal/reco/learning-shadow",
        headers: { host: "rub.mexxai.com", "cf-connecting-ip": "1.2.3.4" },
      });
      expect(shadowBlocked.statusCode).toBe(403);
    } finally {
      await app.close();
      learningStore.close();
      recoStore.close();
    }
  });
});
