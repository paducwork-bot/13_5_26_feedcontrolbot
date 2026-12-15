import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  computeWatchFocusDelta,
  evaluateEffectiveFocus,
  FOCUS_DECAY_HALF_LIFE_MS,
  resolveFocusZone,
  resolveTargetDurationSec,
  scoreDurationCurve,
} from "../server/focus-state.js";
import {
  generateMidVideoCheckpointsForVideo,
  generateRecallPairForVideo,
  interleaveExercisesIntoFeedV4,
  splitSentenceIntoChunks,
} from "../server/reco-exercises.js";
import { LearningShadowStore, LINGUISTICS_DB_FILENAME } from "../server/reco-learning.js";
import { RecoStore } from "../server/reco-store.js";
import { FORMULA_VERSION, LEGACY_FORMULA_VERSION, RecommendationEngine } from "../server/reco.js";
import { createServer } from "../server/server.js";
import { TaxonomyLookup } from "../server/taxonomy.js";
import { WarehouseStore } from "../server/warehouse.js";
import {
  mergeTailRerankSlides,
  pruneBufferedExercisesAfterIndex,
  pruneMismatchedLanguageSlidesAfterIndex,
} from "../src/lib/exercise-pruner.js";
import { findAdjacentVideoSlideIndices, resolveSlidePreloadMode } from "../src/lib/preload.js";

function createV4FixtureWarehouse(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-reco-v4-test-"));
  const dbPath = path.join(dir, "warehouse.sqlite3");
  const db = new DatabaseSync(dbPath);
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
      quality_grade TEXT DEFAULT 'A',
      quality_score REAL DEFAULT 8.5,
      selection_score REAL DEFAULT 85,
      views INTEGER DEFAULT 50000,
      likes INTEGER DEFAULT 3500,
      saves INTEGER DEFAULT 400,
      comments INTEGER DEFAULT 90,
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

  const lingPath = path.join(dir, LINGUISTICS_DB_FILENAME);
  const lingDb = new DatabaseSync(lingPath);
  lingDb.exec(`
    CREATE TABLE profiler_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO profiler_meta VALUES ('profiler_version', 'linguistics.v1.1');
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
      video_key TEXT NOT NULL,
      language TEXT NOT NULL,
      normalized_term TEXT NOT NULL,
      occurrence_count INTEGER NOT NULL,
      term_band TEXT NOT NULL,
      term_band_index INTEGER NOT NULL,
      cue_indices_json TEXT NOT NULL,
      PRIMARY KEY (video_key, language, normalized_term)
    );
    CREATE TABLE video_pattern_index (
      video_key TEXT NOT NULL,
      language TEXT NOT NULL,
      pattern_id TEXT NOT NULL,
      pattern_label TEXT NOT NULL,
      occurrence_count INTEGER NOT NULL,
      cue_indices_json TEXT NOT NULL,
      PRIMARY KEY (video_key, language, pattern_id)
    );
  `);

  const nowIso = "2026-12-14T08:00:00.000Z";
  const addVideo = (spec: {
    platform: string;
    postId: string;
    creator: string;
    topic: string;
    lang: string | null;
    audioType: string;
    durationSec: number;
    hasTranscript?: boolean;
    profiled?: {
      lang: "en" | "zh";
      bandCode: string;
      bandIndex: number;
      diff: number;
      mixed?: boolean;
    };
  }) => {
    const key = `${spec.platform}:${spec.postId}`;
    const bundleRel = `videos/${spec.platform}/${spec.postId}`;
    const mediaDir = path.join(dir, bundleRel, "media");
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.writeFileSync(path.join(mediaDir, "video.mp4"), Buffer.from("0000", "utf8"));
    db.prepare(
      `INSERT INTO videos (
         video_key, platform, post_id, bundle_relpath, account_handle, title,
         has_video, has_transcript, duration_sec, width, height, audio_type,
         primary_topic, labels_json, video_language, quality_grade, quality_score,
         selection_score, ingested_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 1080, 1920, ?, ?, '[]', ?, 'A', 8.8, 88, ?, ?)`,
    ).run(
      key,
      spec.platform,
      spec.postId,
      bundleRel,
      spec.creator,
      `${spec.postId} title`,
      spec.hasTranscript === false ? 0 : 1,
      spec.durationSec,
      spec.audioType,
      spec.topic,
      spec.lang,
      nowIso,
      nowIso,
    );
    db.prepare(
      `INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
       VALUES (?, ?, 'video', ?, ?, 4, 'video/mp4', ?)`,
    ).run(`asset_${key}`, key, `${bundleRel}/media/video.mp4`, `sha_${spec.postId}`, nowIso);

    if (spec.profiled) {
      const p = spec.profiled;
      const tier =
        spec.durationSec < 25
          ? "micro"
          : spec.durationSec < 90
            ? "short"
            : spec.durationSec < 180
              ? "medium"
              : "long";
      lingDb
        .prepare(
          `INSERT INTO video_linguistics VALUES (
             ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 20, 18, 220, 95, 0.88,
             '{}', '[]', '[]', '[]', ?, 1, 5, 0.9, 'linguistics.v1.1', 'sha1', ?
           )`,
        )
        .run(
          key,
          p.lang,
          p.lang,
          p.mixed ? 1 : 0,
          p.lang === "en" ? "en_cefr" : "zh_hsk",
          p.bandCode,
          p.bandIndex,
          p.diff,
          Math.max(15, spec.durationSec * 0.75),
          p.lang === "en" ? 145 : 190,
          spec.durationSec,
          tier,
          spec.audioType,
          nowIso,
        );
    }
  };

  // EN videos spanning short (35s), ~3m (185s), 5m+ (340s), 10m+ (660s-780s), plus short EN motivation/fun micro-break!
  for (let i = 1; i <= 4; i += 1) {
    addVideo({
      platform: "youtube",
      postId: `en_10m_${i}`,
      creator: `en_prof_${i}`,
      topic: "education-english-learning",
      lang: "en",
      audioType: "speech",
      durationSec: 640 + i * 35,
      profiled: { lang: "en", bandCode: "B2", bandIndex: 4, diff: 0.6 },
    });
    addVideo({
      platform: "youtube",
      postId: `en_5m_${i}`,
      creator: `en_mid_${i}`,
      topic: "knowledge-explainers",
      lang: "en",
      audioType: "speech",
      durationSec: 320 + i * 20,
      profiled: { lang: "en", bandCode: "B2", bandIndex: 4, diff: 0.58 },
    });
    addVideo({
      platform: "youtube",
      postId: `en_3m_${i}`,
      creator: `en_three_${i}`,
      topic: "education-vocabulary",
      lang: "en",
      audioType: "speech",
      durationSec: 175 + i * 10,
      profiled: { lang: "en", bandCode: "B1", bandIndex: 3, diff: 0.48 },
    });
  }
  addVideo({
    platform: "tiktok",
    postId: "en_mot_short",
    creator: "en_coach",
    topic: "lifestyle-motivation",
    lang: "en",
    audioType: "speech",
    durationSec: 48,
    profiled: { lang: "en", bandCode: "B1", bandIndex: 3, diff: 0.45 },
  });
  addVideo({
    platform: "tiktok",
    postId: "en_fun_short",
    creator: "en_comic",
    topic: "entertainment-comedy",
    lang: "en",
    audioType: "speech",
    durationSec: 42,
    profiled: { lang: "en", bandCode: "B1", bandIndex: 3, diff: 0.46 },
  });

  // ZH videos spanning 10m+, 5m+, and short fun micro-break
  for (let i = 1; i <= 4; i += 1) {
    addVideo({
      platform: "bilibili",
      postId: `zh_10m_${i}`,
      creator: `zh_prof_${i}`,
      topic: "education-chinese-learning",
      lang: "zh",
      audioType: "speech",
      durationSec: 650 + i * 30,
      profiled: { lang: "zh", bandCode: "HSK4", bandIndex: 4, diff: 0.6 },
    });
  }
  addVideo({
    platform: "douyin",
    postId: "zh_fun_short",
    creator: "zh_comic",
    topic: "entertainment-skits",
    lang: "zh",
    audioType: "speech",
    durationSec: 55,
    profiled: { lang: "zh", bandCode: "HSK4", bandIndex: 4, diff: 0.55 },
  });

  // VI & null-language short relief clips (must NEVER leak into EN or ZH Focus!)
  for (let i = 1; i <= 4; i += 1) {
    addVideo({
      platform: "tiktok",
      postId: `vi_short_${i}`,
      creator: `vi_creator_${i}`,
      topic: "entertainment-comedy",
      lang: "vi",
      audioType: "speech",
      durationSec: 32 + i * 4,
    });
    addVideo({
      platform: "douyin",
      postId: `null_dance_${i}`,
      creator: `dance_${i}`,
      topic: "entertainment-dance",
      lang: null,
      audioType: "music_only",
      durationSec: 25 + i * 3,
      hasTranscript: false,
    });
  }

  // Attach realistic sub_pack.json + vocab/pattern/window fixtures for Phase 2 & Phase 3 tests
  const attachSubtitleFixture = (params: {
    key: string;
    bundleRel: string;
    lang: "en" | "zh";
    cues: Array<{ start: number; end: number; text: string }>;
    viCues: string[];
    vocab: Array<{ term: string; band: string; bandIndex: number; cues: number[] }>;
    patterns: Array<{ id: string; label: string; count: number; cues: number[] }>;
    bestWindows: Array<{
      startSec: number;
      endSec: number;
      cueStartIdx: number;
      cueEndIdx: number;
      cueCount: number;
      score: number;
    }>;
  }) => {
    const transDir = path.join(dir, params.bundleRel, "transcripts");
    fs.mkdirSync(transDir, { recursive: true });
    fs.writeFileSync(
      path.join(transDir, "sub_pack.json"),
      JSON.stringify({
        schema_version: "onlydict.subtitle_pack.v1",
        source_language: params.lang,
        cues: params.cues,
        translations: { vi: { cues: params.viCues } },
      }),
      "utf8",
    );
    lingDb
      .prepare(
        `UPDATE video_linguistics
         SET patterns_json = ?, best_windows_json = ?, cloze_eligible = 1, cloze_candidate_count = ?
         WHERE video_key = ?`,
      )
      .run(
        JSON.stringify(params.patterns),
        JSON.stringify(params.bestWindows),
        params.vocab.length,
        params.key,
      );
    const insVocab = lingDb.prepare(
      `INSERT OR REPLACE INTO video_vocab_index
       (video_key, language, normalized_term, occurrence_count, term_band, term_band_index, cue_indices_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const v of params.vocab) {
      insVocab.run(params.key, params.lang, v.term, v.cues.length, v.band, v.bandIndex, JSON.stringify(v.cues));
    }
    const insPat = lingDb.prepare(
      `INSERT OR REPLACE INTO video_pattern_index
       (video_key, language, pattern_id, pattern_label, occurrence_count, cue_indices_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const p of params.patterns) {
      insPat.run(params.key, params.lang, p.id, p.label, p.count, JSON.stringify(p.cues));
    }
  };

  attachSubtitleFixture({
    key: "youtube:en_10m_1",
    bundleRel: "videos/youtube/en_10m_1",
    lang: "en",
    cues: [
      { start: 10.0, end: 15.0, text: "Welcome back to our deep English workshop today." },
      { start: 165.0, end: 171.2, text: "Consistent study habits build remarkable fluency across every skill." },
      { start: 368.0, end: 374.5, text: "However, careful reflection prevents repeated mistakes during long interviews." },
      { start: 558.0, end: 564.8, text: "Strong learners cultivate patient curiosity whenever facing complex lectures." },
    ],
    viCues: [
      "Chào mừng trở lại buổi học tiếng Anh chuyên sâu hôm nay.",
      "Thói quen học đều đặn xây dựng sự trôi chảy đáng kinh ngạc ở mọi kỹ năng.",
      "Tuy nhiên, suy ngẫm cẩn thận giúp tránh lỗi lặp lại trong các buổi phỏng vấn dài.",
      "Người học giỏi nuôi dưỡng sự tò mò kiên nhẫn khi gặp bài giảng phức tạp.",
    ],
    vocab: [
      { term: "fluency", band: "B2", bandIndex: 4, cues: [1] },
      { term: "reflection", band: "B2", bandIndex: 4, cues: [2] },
      { term: "cultivate", band: "C1", bandIndex: 5, cues: [3] },
      { term: "curiosity", band: "B2", bandIndex: 4, cues: [3] },
    ],
    patterns: [
      {
        id: "en:connector_contrast",
        label: "Contrast connectors (however/although/despite/whereas)",
        count: 1,
        cues: [2],
      },
    ],
    bestWindows: [
      { startSec: 150, endSec: 200, cueStartIdx: 1, cueEndIdx: 1, cueCount: 1, score: 6.2 },
      { startSec: 350, endSec: 400, cueStartIdx: 2, cueEndIdx: 2, cueCount: 1, score: 6.5 },
      { startSec: 540, endSec: 590, cueStartIdx: 3, cueEndIdx: 3, cueCount: 1, score: 6.1 },
    ],
  });

  attachSubtitleFixture({
    key: "youtube:en_3m_1",
    bundleRel: "videos/youtube/en_3m_1",
    lang: "en",
    cues: [
      { start: 22.0, end: 27.0, text: "Daily reading widens vocabulary naturally across unfamiliar technical domains." },
      { start: 86.0, end: 92.4, text: "Clear explanations simplify difficult concepts for busy software engineers." },
      { start: 132.0, end: 138.0, text: "Focused listening strengthens pronunciation and conversational confidence rapidly." },
    ],
    viCues: [
      "Đọc hằng ngày mở rộng từ vựng tự nhiên trong các lĩnh vực kỹ thuật mới.",
      "Giải thích rõ ràng đơn giản hóa các khái niệm khó cho kỹ sư phần mềm bận rộn.",
      "Nghe tập trung củng cố phát âm và sự tự tin giao tiếp nhanh chóng.",
    ],
    vocab: [
      { term: "unfamiliar", band: "B2", bandIndex: 4, cues: [0] },
      { term: "simplify", band: "B2", bandIndex: 4, cues: [1] },
      { term: "confidence", band: "B1", bandIndex: 3, cues: [2] },
    ],
    patterns: [],
    bestWindows: [
      { startSec: 70, endSec: 120, cueStartIdx: 1, cueEndIdx: 1, cueCount: 1, score: 5.5 },
    ],
  });

  attachSubtitleFixture({
    key: "tiktok:en_mot_short",
    bundleRel: "videos/tiktok/en_mot_short",
    lang: "en",
    cues: [
      { start: 5.0, end: 11.0, text: "Small steady steps transform ordinary routines into extraordinary mastery." },
      { start: 18.0, end: 24.5, text: "Although progress feels slow, persistence delivers lasting breakthroughs eventually." },
      { start: 30.0, end: 36.0, text: "Dedicated learners embrace difficult challenges with quiet determination daily." },
    ],
    viCues: [
      "Những bước đi nhỏ đều đặn biến thói quen thường ngày thành sự tinh thông phi thường.",
      "Mặc dù tiến bộ có vẻ chậm, sự kiên trì cuối cùng sẽ mang lại đột phá bền vững.",
      "Người học tận tâm đón nhận thử thách khó với sự quyết tâm lặng lẽ mỗi ngày.",
    ],
    vocab: [
      { term: "mastery", band: "B2", bandIndex: 4, cues: [0] },
      { term: "persistence", band: "B2", bandIndex: 4, cues: [1] },
      { term: "determination", band: "B2", bandIndex: 4, cues: [2] },
    ],
    patterns: [
      {
        id: "en:connector_contrast",
        label: "Contrast connectors (however/although/despite/whereas)",
        count: 1,
        cues: [1],
      },
    ],
    bestWindows: [{ startSec: 0, endSec: 40, cueStartIdx: 0, cueEndIdx: 2, cueCount: 3, score: 5.0 }],
  });

  attachSubtitleFixture({
    key: "bilibili:zh_10m_1",
    bundleRel: "videos/bilibili/zh_10m_1",
    lang: "zh",
    cues: [
      { start: 150.0, end: 156.5, text: "每天坚持深度阅读能够明显提高我们的中文表达能力。" },
      { start: 365.0, end: 372.0, text: "虽然过程比较辛苦，但是持续练习一定会带来明显进步。" },
      { start: 560.0, end: 567.0, text: "专注倾听真实对话有助于掌握自然的语调和节奏。" },
    ],
    viCues: [
      "Mỗi ngày kiên trì đọc sâu có thể nâng cao rõ rệt năng lực diễn đạt tiếng Trung.",
      "Tuy quá trình khá vất vả, nhưng luyện tập đều đặn chắc chắn sẽ mang lại tiến bộ rõ rệt.",
      "Tập trung lắng nghe hội thoại thực tế giúp nắm vững ngữ điệu và nhịp điệu tự nhiên.",
    ],
    vocab: [
      { term: "表达", band: "HSK4", bandIndex: 4, cues: [0] },
      { term: "练习", band: "HSK3", bandIndex: 3, cues: [1] },
      { term: "掌握", band: "HSK4", bandIndex: 4, cues: [2] },
    ],
    patterns: [
      {
        id: "zh:suiran_danshi",
        label: "虽然…但是… (Tuy… nhưng…)",
        count: 1,
        cues: [1],
      },
    ],
    bestWindows: [
      { startSec: 140, endSec: 180, cueStartIdx: 0, cueEndIdx: 0, cueCount: 1, score: 6.4 },
      { startSec: 350, endSec: 390, cueStartIdx: 1, cueEndIdx: 1, cueCount: 1, score: 6.8 },
    ],
  });

  db.close();
  lingDb.close();
  return dir;
}

describe("ADR-0014 rub-reco-v4.0 Focus Core, Hysteresis, Duration Curve & Single-Language Lock", () => {
  let warehouseDir = "";
  let store: WarehouseStore;
  let recoStore: RecoStore;
  let learningStore: LearningShadowStore;
  let engine: RecommendationEngine;
  let app: Awaited<ReturnType<typeof createServer>>;

  const setupBilingualUser = (userId: string, preferred: "en" | "zh" = "en") => {
    recoStore.createProfile(userId, `User ${userId}`);
    recoStore.updateProfileMetadata(userId, {
      learningProfiles: [
        {
          code: "en",
          cert: "IELTS",
          level: "6.5",
          isPreferred: preferred === "en",
          skills: { listening: "average", speaking: "average", reading: "strong", writing: "weak" },
          notes: "",
        },
        {
          code: "zh",
          cert: "HSK",
          level: "4",
          isPreferred: preferred === "zh",
          skills: { listening: "strong", speaking: "strong", reading: "weak", writing: "skip" },
          notes: "",
        },
      ],
    });
  };

  beforeAll(async () => {
    warehouseDir = createV4FixtureWarehouse();
    store = new WarehouseStore({ warehouseDir, taxonomy: new TaxonomyLookup() });
    recoStore = new RecoStore(path.join(warehouseDir, "rub_reco.sqlite3"));
    learningStore = new LearningShadowStore(warehouseDir);
    engine = new RecommendationEngine(recoStore, learningStore);
    app = await createServer({ store, recoStore, learningStore, logger: false });
  });

  afterAll(async () => {
    await app.close();
    learningStore.close();
    recoStore.close();
    fs.rmSync(warehouseDir, { recursive: true, force: true });
  });

  it("enforces exact ±3 hysteresis boundaries (26/27/28, 32/33/34, 66/67/68, 72/73/74)", () => {
    // Balanced -> Chill at <= 27
    expect(resolveFocusZone(26, "balanced")).toBe("chill");
    expect(resolveFocusZone(27, "balanced")).toBe("chill");
    expect(resolveFocusZone(28, "balanced")).toBe("balanced");

    // Chill -> Balanced at >= 33
    expect(resolveFocusZone(32, "chill")).toBe("chill");
    expect(resolveFocusZone(33, "chill")).toBe("balanced");
    expect(resolveFocusZone(34, "chill")).toBe("balanced");

    // Focus -> Balanced at <= 67
    expect(resolveFocusZone(66, "focus")).toBe("balanced");
    expect(resolveFocusZone(67, "focus")).toBe("balanced");
    expect(resolveFocusZone(68, "focus")).toBe("focus");

    // Balanced -> Focus at >= 73
    expect(resolveFocusZone(72, "balanced")).toBe("balanced");
    expect(resolveFocusZone(73, "balanced")).toBe("focus");
    expect(resolveFocusZone(74, "balanced")).toBe("focus");
  });

  it("Mandatory Critic case: evaluates decayed preScore/preZone BEFORE delta (82/focus -> rest -> 66/balanced +4 => 70/balanced)", () => {
    const uid = "decay-before-delta";
    setupBilingualUser(uid, "en");
    // 02:00 UTC = 09:00 VN -> circadian baseline ~59 (56 + 3 learning nudge)
    const startMs = Date.parse("2026-12-14T02:00:00Z");
    recoStore.setFocusAnchor({
      userId: uid,
      targetScore: 82,
      ttlSec: 300, // expires after 5 min
      nowMs: startMs,
    });
    const saved = recoStore.getFocusState(uid)!;
    expect(saved.confirmedScore).toBe(82);
    expect(saved.resolvedZone).toBe("focus");

    // Compute exact idle duration so decayedScore reaches ~66 (below 67 -> preZone = "balanced")
    // baseline ≈ 59; 59 + (82 - 59) * 2^(-t / 45m) = 66 => factor ≈ 7/23 ≈ 0.304 => t ≈ 77.3 min
    const restMs = startMs + 77 * 60_000;
    const pre = evaluateEffectiveFocus(saved, {
      nowMs: restMs,
      timezone: "Asia/Ho_Chi_Minh",
      learningActive: true,
      defaultFocusLanguage: "en",
    });
    expect(pre.score).toBeLessThanOrEqual(67);
    expect(pre.score).toBeGreaterThanOrEqual(64.5);
    expect(pre.zone).toBe("balanced");

    // Apply +4 delta inside watch transaction -> postScore ~70, MUST stay "balanced" because 70 < 73!
    const enVid = store.getIndexedByKey("youtube:en_10m_1")!;
    const ack = recoStore.recordWatchEvent({
      eventId: "watch-decay-test-1",
      userId: uid,
      videoKey: enVid.video.key,
      watchSec: 120,
      durationSec: enVid.video.durationSec,
      watchRatio: 0.25,
      replays: 0,
      reward: 0.5,
      features: [],
      cognitiveTier: "high",
      focusDelta: 4,
      nowIso: new Date(restMs).toISOString(),
    });
    expect(ack.focusScore).toBeGreaterThanOrEqual(68.5);
    expect(ack.focusScore).toBeLessThan(73);
    expect(ack.focusZone).toBe("balanced");

    recoStore.deleteProfile(uid);
  });

  it("keeps GET/feed/bootstrap/inspect strictly pure-read and deduplicates retried watch eventId", async () => {
    const uid = "pure-read-dedupe";
    setupBilingualUser(uid, "en");
    const t0 = Date.parse("2026-12-14T03:00:00Z");
    recoStore.setFocusAnchor({ userId: uid, targetScore: 76, nowMs: t0 });
    const before = recoStore.getFocusState(uid)!;

    // Repeated pure reads MUST NEVER touch viewer_focus_state
    for (let i = 0; i < 4; i += 1) {
      engine.rankCandidatesWithMeta({
        userId: uid,
        candidates: store.getAllIndexedVideos(),
        limit: 6,
        nowMs: t0 + i * 60_000,
      });
      engine.inspectUser({
        userId: uid,
        catalog: store.getAllIndexedVideos(),
        topLimit: 5,
        nowMs: t0 + i * 60_000,
      });
    }
    const afterReads = recoStore.getFocusState(uid)!;
    expect(afterReads.updatedAt).toBe(before.updatedAt);
    expect(afterReads.confirmedScore).toBe(before.confirmedScore);

    // Watch retry with same eventId must NOT double-count score, watchCount, or updatedAt
    const enVid = store.getIndexedByKey("youtube:en_5m_1")!;
    const first = recoStore.recordWatchEvent({
      eventId: "evt-unique-001",
      userId: uid,
      videoKey: enVid.video.key,
      watchSec: 320,
      durationSec: enVid.video.durationSec,
      watchRatio: 0.96,
      replays: 0,
      reward: 0.85,
      features: [],
      cognitiveTier: "high",
      focusDelta: 6,
      videoLanguage: "en",
      countForExercisePacing: true,
      nowIso: new Date(t0 + 10_000).toISOString(),
    });
    const stateAfterFirst = recoStore.getFocusState(uid)!;
    const interAfterFirst = recoStore.getInteraction(uid, enVid.video.key)!;

    const retry = recoStore.recordWatchEvent({
      eventId: "evt-unique-001",
      userId: uid,
      videoKey: enVid.video.key,
      watchSec: 320,
      durationSec: enVid.video.durationSec,
      watchRatio: 0.96,
      replays: 0,
      reward: 0.85,
      features: [],
      cognitiveTier: "high",
      focusDelta: 6,
      videoLanguage: "en",
      countForExercisePacing: true,
      nowIso: new Date(t0 + 25_000).toISOString(),
    });
    const stateAfterRetry = recoStore.getFocusState(uid)!;
    const interAfterRetry = recoStore.getInteraction(uid, enVid.video.key)!;

    expect(first.idempotentReplay).toBe(false);
    expect(retry.idempotentReplay).toBe(true);
    expect(retry.focusScore).toBe(first.focusScore);
    expect(stateAfterRetry.confirmedScore).toBe(stateAfterFirst.confirmedScore);
    expect(stateAfterRetry.updatedAt).toBe(stateAfterFirst.updatedAt);
    expect(interAfterRetry.watchCount).toBe(interAfterFirst.watchCount);

    recoStore.deleteProfile(uid);
  });

  it("shapes duration continuously along 0-100 (15->short, 30->~3m, 50->5m+, 75->10m+) and falls back cleanly", () => {
    expect(resolveTargetDurationSec(15)).toBeLessThanOrEqual(45);
    expect(resolveTargetDurationSec(30)).toBe(180);
    expect(resolveTargetDurationSec(50)).toBeGreaterThanOrEqual(300);
    expect(resolveTargetDurationSec(70)).toBeGreaterThanOrEqual(600);
    expect(scoreDurationCurve({ durationSec: 900, focusScore: 80, slotRole: "normal" })).toBeGreaterThan(
      scoreDurationCurve({ durationSec: 45, focusScore: 80, slotRole: "normal" }),
    );
    expect(scoreDurationCurve({ durationSec: 35, focusScore: 15, slotRole: "normal" })).toBeGreaterThan(
      scoreDurationCurve({ durationSec: 650, focusScore: 15, slotRole: "normal" }),
    );

    const uid = "duration-curve-user";
    setupBilingualUser(uid, "en");
    const t0 = Date.parse("2026-12-14T04:00:00Z");

    // Score 15 (Chill): top results are short (< 60s)
    recoStore.setFocusAnchor({ userId: uid, targetScore: 15, nowMs: t0 });
    const chillRank = engine.rankCandidatesWithMeta({
      userId: uid,
      candidates: store.getAllIndexedVideos(),
      limit: 5,
      deterministic: true,
      nowMs: t0 + 1000,
    });
    expect(chillRank.focusZone).toBe("chill");
    const chillShortCount = chillRank.items.filter((x) => (x.entry.video.durationSec ?? 999) <= 60).length;
    expect(chillShortCount).toBeGreaterThanOrEqual(4);

    // Score 78 (Focus EN): top study slots are >= 10m (600s+)!
    recoStore.setFocusAnchor({ userId: uid, targetScore: 78, focusLanguage: "en", nowMs: t0 + 2000 });
    const focusRank = engine.rankCandidatesWithMeta({
      userId: uid,
      candidates: store.getAllIndexedVideos(),
      limit: 6,
      deterministic: true,
      nowMs: t0 + 3000,
    });
    expect(focusRank.focusZone).toBe("focus");
    const focus10mCount = focusRank.items.filter((x) => (x.entry.video.durationSec ?? 0) >= 600).length;
    expect(focus10mCount).toBeGreaterThanOrEqual(3);

    // Fallback test: when all 10m EN videos are excluded, gracefully falls back to 5m+ EN (never leaks VI/ZH!)
    const exclude10m = new Set(["youtube:en_10m_1", "youtube:en_10m_2", "youtube:en_10m_3", "youtube:en_10m_4"]);
    const fallbackRank = engine.rankCandidatesWithMeta({
      userId: uid,
      candidates: store.getAllIndexedVideos(),
      excludeKeys: exclude10m,
      limit: 5,
      deterministic: true,
      nowMs: t0 + 4000,
    });
    expect(fallbackRank.items.length).toBeGreaterThanOrEqual(4);
    expect(fallbackRank.items.every((x) => x.entry.video.videoLanguage === "en")).toBe(true);
    expect(fallbackRank.items.filter((x) => (x.entry.video.durationSec ?? 0) >= 300).length).toBeGreaterThanOrEqual(3);

    recoStore.deleteProfile(uid);
  });

  it("enforces 100% single-language lock in Focus for BOTH EN and ZH (including micro-breaks) and purges frontend queue", () => {
    const uid = "lang-lock-user";
    setupBilingualUser(uid, "en");
    const t0 = Date.parse("2026-12-14T04:00:00Z");

    // Lock Focus EN -> 100% EN (zero VI, zero ZH, zero null!)
    recoStore.setFocusAnchor({ userId: uid, targetScore: 80, focusLanguage: "en", nowMs: t0 });
    const enFocus = engine.rankCandidatesWithMeta({
      userId: uid,
      candidates: store.getAllIndexedVideos(),
      limit: 10,
      deterministic: true,
      nowMs: t0 + 1000,
    });
    expect(enFocus.items.length).toBeGreaterThanOrEqual(8);
    for (const item of enFocus.items) {
      expect(item.entry.video.videoLanguage).toBe("en");
    }

    // Switch Focus language to ZH -> 100% ZH (zero EN, zero VI, zero null!)
    recoStore.setFocusAnchor({ userId: uid, focusLanguage: "zh", nowMs: t0 + 2000 });
    const zhFocus = engine.rankCandidatesWithMeta({
      userId: uid,
      candidates: store.getAllIndexedVideos(),
      limit: 5,
      deterministic: true,
      nowMs: t0 + 3000,
    });
    expect(zhFocus.items.length).toBeGreaterThanOrEqual(4);
    for (const item of zhFocus.items) {
      expect(item.entry.video.videoLanguage).toBe("zh");
    }

    // Frontend queue pruner strips upcoming mismatched-language slides while preserving active slide
    const fakeSlides = [
      { kind: "video" as const, id: "video:youtube:en_10m_1", video: store.getIndexedByKey("youtube:en_10m_1")!.video },
      { kind: "video" as const, id: "video:tiktok:vi_short_1", video: store.getIndexedByKey("tiktok:vi_short_1")!.video },
      { kind: "video" as const, id: "video:bilibili:zh_10m_1", video: store.getIndexedByKey("bilibili:zh_10m_1")!.video },
      { kind: "video" as const, id: "video:youtube:en_10m_2", video: store.getIndexedByKey("youtube:en_10m_2")!.video },
    ];
    const purged = pruneMismatchedLanguageSlidesAfterIndex(fakeSlides, 0, "en");
    expect(purged.prunedCount).toBe(2);
    expect(purged.slides.map((s) => s.id)).toEqual([
      "video:youtube:en_10m_1",
      "video:youtube:en_10m_2",
    ]);

    recoStore.deleteProfile(uid);
  });

  it("decouples exercise skips from focusScore (skipping lowers exerciseIntensity, keeps Focus!) and preserves video preload across exercise slides", () => {
    const uid = "decoupled-exercise";
    setupBilingualUser(uid, "en");
    const t0 = Date.parse("2026-12-14T05:00:00Z");
    recoStore.setFocusAnchor({ userId: uid, targetScore: 80, focusLanguage: "en", nowMs: t0 });

    const instId = "ex-skip-focus-1";
    recoStore.createExerciseInstance({
      instanceId: instId,
      userId: uid,
      exerciseVersion: 1,
      surface: "post_video_recall",
      language: "en",
      bandCode: "B2",
      sourceVideoKey: "youtube:en_10m_1",
      cueIndex: 1,
      targetWord: "resilience",
      correctOptionId: "a",
      fullSentence: "Building resilience takes time.",
      translationVi: "Xây dựng sự bền bỉ cần thời gian.",
      card: {
        instanceId: instId,
        exerciseVersion: 1,
        kind: "cloze",
        surface: "post_video_recall",
        language: "en",
        bandCode: "B2",
        sourceVideoKey: "youtube:en_10m_1",
        sourceVideoTitle: "Sample",
        sourceVideoCreator: "en_prof_1",
        sourceVideoPosterUrl: null,
        sourceVideoUrl: null,
        sourceVideoDurationSec: 675,
        cueIndex: 1,
        cueStartSec: 10,
        cueEndSec: 14,
        sentenceBefore: "Building ",
        sentenceAfter: " takes time.",
        translationVi: "Xây dựng sự bền bỉ cần thời gian.",
        targetWordHint: "B2",
        targetSource: "band_match",
        options: [
          { id: "a", text: "resilience" },
          { id: "b", text: "framework" },
        ],
        expiresAt: new Date(t0 + 3_600_000).toISOString(),
      },
      expiresAt: new Date(t0 + 3_600_000).toISOString(),
    });

    const skipRes = recoStore.gradeExerciseSubmissionAtomic({
      userId: uid,
      instanceId: instId,
      submissionId: "sub-skip-focus-1",
      exerciseVersion: 1,
      selectedOptionId: null,
      skipped: true,
      responseMs: 1200,
      nowMs: t0 + 1000,
    });
    expect(skipRes.ok).toBe(true);
    if (skipRes.ok) {
      // Skipping an exercise MUST keep Focus intact while lowering exerciseIntensity!
      expect(skipRes.response.focusZone).toBe("focus");
      expect(skipRes.response.focusScore).toBeGreaterThanOrEqual(79);
      expect(skipRes.response.exerciseIntensity).toBeLessThan(0.65);
    }

    // Video-relative preload budget: 2 exercise slides between Video 0 and Video 3 must NOT starve Video 3!
    const slides = [
      { kind: "video" },
      { kind: "exercise" },
      { kind: "exercise" },
      { kind: "video" },
    ];
    const adj = findAdjacentVideoSlideIndices(slides, 0);
    expect(adj.prevVideoIndex).toBeNull();
    expect(adj.nextVideoIndex).toBe(3);
    expect(
      resolveSlidePreloadMode({
        index: 3,
        active: 0,
        settledActive: 0,
        activeReady: true,
        next1Ready: false,
        saveData: false,
        prevVideoIndex: adj.prevVideoIndex,
        nextVideoIndex: adj.nextVideoIndex,
      }),
    ).toBe("auto");

    // Soft anchor API + DELETE /api/account cleanup + v3.2 feature-flag rollback
    expect(computeWatchFocusDelta({
      archetype: "pure_study",
      cognitiveTier: "high",
      durationSec: 650,
      watchRatio: 0.96,
      dwellSec: 620,
      reward: 0.9,
      replays: 0,
      isQuickSkip: false,
      hasStudyMicro: true,
    })).toBeLessThanOrEqual(10);

    const v3Engine = new RecommendationEngine(recoStore, learningStore, { focusV4Enabled: false });
    expect(v3Engine.getFormulaVersion()).toBe(LEGACY_FORMULA_VERSION);
    expect(engine.getFormulaVersion()).toBe(FORMULA_VERSION);

    // Account deletion cleans viewer_focus_state completely
    recoStore.deleteUserAccountData(uid);
    expect(recoStore.getFocusState(uid)).toBeNull();
  });

  it("exposes POST /api/v1/profile/focus-anchor and protects multi-slide exercise groups in mergeTailRerankSlides", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/profile/focus-anchor",
      payload: { targetScore: 84, focusLanguage: "en", muteMidVideoForSession: true },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.focusScore).toBe(84);
    expect(body.focusZone).toBe("focus");
    expect(body.focusLanguage).toBe("en");
    expect(body.midVideoMuted).toBe(true);

    // Unmute cleanly
    const res2 = await app.inject({
      method: "POST",
      url: "/api/v1/profile/focus-anchor",
      payload: { muteMidVideoForSession: false, resetAnchor: true },
    });
    expect(res2.statusCode).toBe(200);
    expect(res2.json().midVideoMuted).toBe(false);

    // Group-aware mergeTailRerankSlides protects Slide 2/2 when Slide 1/2 is queued ahead
    const v1 = store.getIndexedByKey("youtube:en_10m_1")!.video;
    const v2 = store.getIndexedByKey("youtube:en_10m_2")!.video;
    const makeEx = (id: string, step: number) => ({
      kind: "exercise" as const,
      id: `exercise:${id}`,
      exercise: {
        instanceId: id,
        exerciseVersion: 1,
        kind: "cloze" as const,
        surface: "post_video_recall" as const,
        exerciseGroupId: "grp_pair_1",
        stepIndex: step,
        stepTotal: 2,
        language: "en" as const,
        bandCode: "B2",
        sourceVideoKey: v1.key,
        sourceVideoTitle: v1.title,
        sourceVideoCreator: v1.creator,
        sourceVideoPosterUrl: null,
        sourceVideoUrl: null,
        sourceVideoDurationSec: v1.durationSec,
        cueIndex: step,
        cueStartSec: step * 5,
        cueEndSec: step * 5 + 3,
        sentenceBefore: "A ",
        sentenceAfter: " B",
        translationVi: null,
        targetWordHint: null,
        targetSource: "band_match" as const,
        options: [
          { id: "a", text: "word" },
          { id: "b", text: "other" },
        ],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    });
    const latest = [
      { kind: "video" as const, id: `video:${v1.key}`, video: v1 },
      makeEx("ex_1", 1),
      makeEx("ex_2", 2),
    ];
    const fresh = [{ kind: "video" as const, id: `video:${v2.key}`, video: v2 }];
    const merged = mergeTailRerankSlides(latest, fresh, 0, 2);
    expect(merged.map((s) => s.id)).toEqual([
      `video:${v1.key}`,
      "exercise:ex_1",
      "exercise:ex_2",
      `video:${v2.key}`,
    ]);
  });

  it("Phase 2: generates cue-boundary Mid-Video Checkpoints with duration/spacing caps, <40ms latency, language lock, and isolated 2-skip mute", async () => {
    const uid = "midvideo-phase2-user";
    setupBilingualUser(uid, "en");
    const profile = recoStore.ensureProfile(uid);
    const enLong = store.getIndexedByKey("youtube:en_10m_1")!;
    const enMed = store.getIndexedByKey("youtube:en_3m_1")!;
    const enShort = store.getIndexedByKey("tiktok:en_mot_short")!;
    const zhLong = store.getIndexedByKey("bilibili:zh_10m_1")!;

    // 1. Focus < 55 -> no checkpoints
    const lowFocus = await generateMidVideoCheckpointsForVideo({
      userId: uid,
      entry: enLong,
      learningProfiles: profile.learningProfiles,
      learnerCache: null,
      learningStore,
      recoStore,
      warehouseStore: store,
      focusScore: 45,
      focusZone: "balanced",
      focusLanguage: "en",
      exerciseIntensity: 0.8,
      midVideoMuted: false,
      midVideoCheckEnabled: true,
    });
    expect(lowFocus.checkpoints).toHaveLength(0);
    expect(lowFocus.reason).toBe("focus_below_threshold");

    // 2. Short video (< 90s) -> 0 checkpoints
    const shortRes = await generateMidVideoCheckpointsForVideo({
      userId: uid,
      entry: enShort,
      learningProfiles: profile.learningProfiles,
      learnerCache: null,
      learningStore,
      recoStore,
      warehouseStore: store,
      focusScore: 80,
      focusZone: "focus",
      focusLanguage: "en",
      exerciseIntensity: 0.8,
      midVideoMuted: false,
      midVideoCheckEnabled: true,
    });
    expect(shortRes.checkpoints).toHaveLength(0);
    expect(shortRes.reason).toBe("video_too_short");

    // 3. Language lock in Focus EN rejects ZH video
    const zhMismatch = await generateMidVideoCheckpointsForVideo({
      userId: uid,
      entry: zhLong,
      learningProfiles: profile.learningProfiles,
      learnerCache: null,
      learningStore,
      recoStore,
      warehouseStore: store,
      focusScore: 80,
      focusZone: "focus",
      focusLanguage: "en",
      exerciseIntensity: 0.8,
      midVideoMuted: false,
      midVideoCheckEnabled: true,
    });
    expect(zhMismatch.checkpoints).toHaveLength(0);
    expect(zhMismatch.reason).toBe("language_mismatch");

    // 4. 90-299s video -> max 1 checkpoint anchored at exact cue.end
    const medRes = await generateMidVideoCheckpointsForVideo({
      userId: uid,
      entry: enMed,
      learningProfiles: profile.learningProfiles,
      learnerCache: null,
      learningStore,
      recoStore,
      warehouseStore: store,
      focusScore: 78,
      focusZone: "focus",
      focusLanguage: "en",
      exerciseIntensity: 0.8,
      midVideoMuted: false,
      midVideoCheckEnabled: true,
    });
    expect(medRes.checkpoints).toHaveLength(1);
    expect(medRes.checkpoints[0]!.surface).toBe("mid_video_check");
    expect(medRes.checkpoints[0]!.triggerAtSec).toBe(medRes.checkpoints[0]!.cueEndSec);

    // 5. >= 600s video -> 2-3 checkpoints spaced >= 180s, generated in < 40ms
    const tStart = performance.now();
    const longRes = await generateMidVideoCheckpointsForVideo({
      userId: uid,
      entry: enLong,
      learningProfiles: profile.learningProfiles,
      learnerCache: null,
      learningStore,
      recoStore,
      warehouseStore: store,
      focusScore: 85,
      focusZone: "focus",
      focusLanguage: "en",
      exerciseIntensity: 0.85,
      midVideoMuted: false,
      midVideoCheckEnabled: true,
    });
    const elapsedMs = performance.now() - tStart;
    expect(elapsedMs).toBeLessThan(40);
    expect(longRes.checkpoints.length).toBeGreaterThanOrEqual(2);
    expect(longRes.checkpoints.length).toBeLessThanOrEqual(3);
    for (let i = 1; i < longRes.checkpoints.length; i += 1) {
      const gap =
        (longRes.checkpoints[i]!.triggerAtSec ?? 0) -
        (longRes.checkpoints[i - 1]!.triggerAtSec ?? 0);
      expect(gap).toBeGreaterThanOrEqual(180);
    }

    // 6. Skipping 2 consecutive mid-video checks mutes mid-video for session WITHOUT poisoning post_video_recall!
    const cp1 = longRes.checkpoints[0]!;
    const cp2 = longRes.checkpoints[1]!;
    const s1 = recoStore.gradeExerciseSubmissionAtomic({
      userId: uid,
      instanceId: cp1.instanceId,
      submissionId: "mid-skip-1",
      exerciseVersion: 1,
      selectedOptionId: null,
      skipped: true,
      responseMs: 900,
    });
    expect(s1.ok).toBe(true);
    if (s1.ok) expect(s1.response.midVideoMuted).toBe(false);

    const s2 = recoStore.gradeExerciseSubmissionAtomic({
      userId: uid,
      instanceId: cp2.instanceId,
      submissionId: "mid-skip-2",
      exerciseVersion: 1,
      selectedOptionId: null,
      skipped: true,
      responseMs: 900,
    });
    expect(s2.ok).toBe(true);
    if (s2.ok) {
      expect(s2.response.midVideoMuted).toBe(true);
    }
    // Idempotent replay on mid-video submission
    const s2Retry = recoStore.gradeExerciseSubmissionAtomic({
      userId: uid,
      instanceId: cp2.instanceId,
      submissionId: "mid-skip-2",
      exerciseVersion: 1,
      selectedOptionId: null,
      skipped: true,
      responseMs: 900,
    });
    expect(s2Retry.ok).toBe(true);
    if (s2Retry.ok) expect(s2Retry.response.idempotentReplay).toBe(true);

    // Crucial Critic invariant: post_video_recall cooldown MUST NOT be poisoned by mid_video_check skips!
    expect(recoStore.isSurfaceExerciseOnCooldown(uid, "post_video_recall", "en").active).toBe(false);
    expect(recoStore.isExerciseOnCooldown(uid).active).toBe(false);

    // 7. Feature flag rollback disables checkpoints cleanly
    const disabledRes = await generateMidVideoCheckpointsForVideo({
      userId: uid,
      entry: enLong,
      learningProfiles: profile.learningProfiles,
      learnerCache: null,
      learningStore,
      recoStore,
      warehouseStore: store,
      focusScore: 85,
      focusZone: "focus",
      focusLanguage: "en",
      exerciseIntensity: 0.85,
      midVideoMuted: false,
      midVideoCheckEnabled: false,
    });
    expect(disabledRes.checkpoints).toHaveLength(0);
    expect(disabledRes.reason).toBe("feature_disabled");

    // 8. Live HTTP route POST /api/v1/exercises/checkpoints works cleanly
    await app.inject({
      method: "POST",
      url: "/api/v1/profile/focus-anchor",
      payload: { targetScore: 80, focusLanguage: "en", muteMidVideoForSession: false },
    });
    const httpCp = await app.inject({
      method: "POST",
      url: "/api/v1/exercises/checkpoints",
      payload: { videoKey: "youtube:en_10m_1" },
    });
    expect(httpCp.statusCode).toBe(200);
    const httpCpJson = httpCp.json();
    expect(httpCpJson.ok).toBe(true);
    expect(httpCpJson.checkpoints.length).toBeGreaterThanOrEqual(2);

    recoStore.deleteProfile(uid);
  });

  it("Phase 3: generates 2-Slide Rapid Recall Pairs (EN & ZH) with distinct cue/target, pattern/listening/chunk_order grading, and safe group pruning", async () => {
    const uid = "recall-pair-phase3-user";
    setupBilingualUser(uid, "en");
    const profile = recoStore.ensureProfile(uid);
    const enLong = store.getIndexedByKey("youtube:en_10m_1")!;
    const zhLong = store.getIndexedByKey("bilibili:zh_10m_1")!;
    const enShort = store.getIndexedByKey("tiktok:en_mot_short")!;

    // 1. EN 2-Slide Recall Pair
    const enPair = await generateRecallPairForVideo({
      userId: uid,
      entry: enLong,
      learningProfiles: profile.learningProfiles,
      learnerCache: null,
      learningStore,
      recoStore,
      warehouseStore: store,
      desiredCount: 2,
      requiredLanguage: "en",
      allowRecentlySeen: true,
    });
    expect(enPair.exercises).toHaveLength(2);
    const [enSlide1, enSlide2] = enPair.exercises;
    expect(enSlide1!.kind).toBe("cloze");
    expect(enSlide1!.stepIndex).toBe(1);
    expect(enSlide1!.stepTotal).toBe(2);
    expect(enSlide2!.stepIndex).toBe(2);
    expect(enSlide2!.stepTotal).toBe(2);
    expect(enSlide1!.exerciseGroupId).toBeTruthy();
    expect(enSlide2!.exerciseGroupId).toBe(enSlide1!.exerciseGroupId);
    // Strict distinct cueIndex invariant!
    expect(enSlide2!.cueIndex).not.toBe(enSlide1!.cueIndex);
    expect(["pattern_cloze", "listening_check", "chunk_order"]).toContain(enSlide2!.kind);

    // 2. ZH 2-Slide Recall Pair
    const zhPair = await generateRecallPairForVideo({
      userId: uid,
      entry: zhLong,
      learningProfiles: profile.learningProfiles,
      learnerCache: null,
      learningStore,
      recoStore,
      warehouseStore: store,
      desiredCount: 2,
      requiredLanguage: "zh",
      allowRecentlySeen: true,
    });
    expect(zhPair.exercises).toHaveLength(2);
    expect(zhPair.exercises[0]!.language).toBe("zh");
    expect(zhPair.exercises[1]!.language).toBe("zh");
    expect(zhPair.exercises[1]!.cueIndex).not.toBe(zhPair.exercises[0]!.cueIndex);

    // 3. chunk_order splitter + atomic server-side grading (right order, wrong order, idempotent replay)
    const enChunks = splitSentenceIntoChunks(
      "Consistent study habits build remarkable fluency across every skill.",
      "en",
    );
    expect(enChunks).not.toBeNull();
    expect(enChunks!.length).toBeGreaterThanOrEqual(4);
    const zhChunks = splitSentenceIntoChunks(
      "每天坚持深度阅读能够明显提高我们的中文表达能力。",
      "zh",
    );
    expect(zhChunks).not.toBeNull();
    expect(zhChunks!.length).toBeGreaterThanOrEqual(4);

    // Persist a chunk_order instance and test exact server-side grading
    const chunkInstId = "ex_chunk_order_test_1";
    const chunkOpts = enChunks!.map((t, idx) => ({ id: `c${idx + 1}`, text: t }));
    const correctOrder = chunkOpts.map((c) => c.id);
    const wrongOrder = [...correctOrder].reverse();
    recoStore.createExerciseInstance({
      instanceId: chunkInstId,
      userId: uid,
      exerciseVersion: 1,
      kind: "chunk_order",
      surface: "post_video_recall",
      groupId: "grp_chunk_1",
      stepIndex: 2,
      stepTotal: 2,
      answerPayload: { correctOrder },
      language: "en",
      bandCode: "B2",
      sourceVideoKey: enLong.video.key,
      cueIndex: 1,
      targetWord: "Consistent study habits build remarkable fluency across every skill.",
      correctOptionId: "c1",
      fullSentence: "Consistent study habits build remarkable fluency across every skill.",
      translationVi: null,
      card: {
        instanceId: chunkInstId,
        exerciseVersion: 1,
        kind: "chunk_order",
        surface: "post_video_recall",
        exerciseGroupId: "grp_chunk_1",
        stepIndex: 2,
        stepTotal: 2,
        language: "en",
        bandCode: "B2",
        sourceVideoKey: enLong.video.key,
        sourceVideoTitle: enLong.video.title,
        sourceVideoCreator: enLong.video.creator,
        sourceVideoPosterUrl: null,
        sourceVideoUrl: null,
        sourceVideoDurationSec: enLong.video.durationSec,
        cueIndex: 1,
        cueStartSec: 165,
        cueEndSec: 171,
        sentenceBefore: "",
        sentenceAfter: "",
        translationVi: null,
        targetWordHint: "4 cụm · B2",
        targetSource: "band_match",
        options: chunkOpts,
        chunks: chunkOpts,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const gradedRight = recoStore.gradeExerciseSubmissionAtomic({
      userId: uid,
      instanceId: chunkInstId,
      submissionId: "sub_chunk_right_1",
      exerciseVersion: 1,
      selectedOptionId: null,
      selectedOrder: correctOrder,
      skipped: false,
      responseMs: 3200,
    });
    expect(gradedRight.ok).toBe(true);
    if (gradedRight.ok) {
      expect(gradedRight.response.correct).toBe(true);
      expect(gradedRight.response.correctOrder).toEqual(correctOrder);
    }

    // Wrong order on a second chunk_order instance -> correct: false
    const chunkInstId2 = "ex_chunk_order_test_2";
    recoStore.createExerciseInstance({
      instanceId: chunkInstId2,
      userId: uid,
      exerciseVersion: 1,
      kind: "chunk_order",
      surface: "post_video_recall",
      answerPayload: { correctOrder },
      language: "en",
      bandCode: "B2",
      sourceVideoKey: enLong.video.key,
      cueIndex: 2,
      targetWord: "test",
      correctOptionId: "c1",
      fullSentence: "Consistent study habits build remarkable fluency across every skill.",
      translationVi: null,
      card: {
        ...enSlide1!,
        instanceId: chunkInstId2,
        kind: "chunk_order",
        options: chunkOpts,
        chunks: chunkOpts,
      },
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const gradedWrong = recoStore.gradeExerciseSubmissionAtomic({
      userId: uid,
      instanceId: chunkInstId2,
      submissionId: "sub_chunk_wrong_1",
      exerciseVersion: 1,
      selectedOptionId: null,
      selectedOrder: wrongOrder,
      skipped: false,
      responseMs: 2500,
    });
    expect(gradedWrong.ok).toBe(true);
    if (gradedWrong.ok) expect(gradedWrong.response.correct).toBe(false);

    // 4. Skipping Slide 1/2 prunes Slide 2/2 cleanly with zero orphaned slides
    const pairFeedSlides = [
      { kind: "video" as const, id: `video:${enLong.video.key}`, video: enLong.video },
      { kind: "exercise" as const, id: `exercise:${enSlide1!.instanceId}`, exercise: enSlide1! },
      { kind: "exercise" as const, id: `exercise:${enSlide2!.instanceId}`, exercise: enSlide2! },
      { kind: "video" as const, id: `video:${enShort.video.key}`, video: enShort.video },
    ];
    const prunedAfterSkip = pruneBufferedExercisesAfterIndex(pairFeedSlides, 1);
    expect(prunedAfterSkip.prunedCount).toBe(1);
    expect(prunedAfterSkip.slides.map((s) => s.id)).toEqual([
      `video:${enLong.video.key}`,
      `exercise:${enSlide1!.instanceId}`,
      `video:${enShort.video.key}`,
    ]);

    // 5. interleaveExercisesIntoFeedV4: Chill suppresses, Focus>=65 emits 2-slide pair, recallPairEnabled:false degrades to 1 slide
    const shortEntries = [
      { entry: enLong, video: enLong.video },
      { entry: enShort, video: enShort.video },
      { entry: enShort, video: { ...enShort.video, key: "tiktok:en_mot_short_copy" } },
    ];
    const chillInterleaved = await interleaveExercisesIntoFeedV4({
      userId: uid,
      entries: shortEntries,
      learningStore,
      recoStore,
      warehouseStore: store,
      focusScore: 18,
      focusZone: "chill",
      focusLanguage: "en",
      exerciseIntensity: 0.8,
      recallPairEnabled: true,
      focusV4Enabled: true,
    });
    expect(chillInterleaved.slides.every((s) => s.kind === "video")).toBe(true);

    const focusInterleaved = await interleaveExercisesIntoFeedV4({
      userId: uid,
      entries: shortEntries,
      learningStore,
      recoStore,
      warehouseStore: store,
      focusScore: 80,
      focusZone: "focus",
      focusLanguage: "en",
      exerciseIntensity: 0.75,
      recallPairEnabled: true,
      focusV4Enabled: true,
    });
    const insertedEx = focusInterleaved.slides.filter((s) => s.kind === "exercise");
    expect(insertedEx).toHaveLength(2);
    expect(insertedEx.every((s) => s.kind === "exercise" && s.exercise.language === "en")).toBe(true);

    const singleFallback = await interleaveExercisesIntoFeedV4({
      userId: uid,
      entries: shortEntries,
      learningStore,
      recoStore,
      warehouseStore: store,
      focusScore: 80,
      focusZone: "focus",
      focusLanguage: "en",
      exerciseIntensity: 0.75,
      recallPairEnabled: false,
      focusV4Enabled: true,
    });
    expect(singleFallback.slides.filter((s) => s.kind === "exercise")).toHaveLength(1);

    // 6. Live HTTP route POST /api/v1/exercises/for-video returns both `exercise` (v3.1) and `exercises` (v4.0 pair)
    const httpForVid = await app.inject({
      method: "POST",
      url: "/api/v1/exercises/for-video",
      payload: { videoKey: "youtube:en_10m_1", count: 2 },
    });
    expect(httpForVid.statusCode).toBe(200);
    const httpForVidJson = httpForVid.json();
    expect(httpForVidJson.ok).toBe(true);
    expect(httpForVidJson.exercise).toBeTruthy();
    expect(httpForVidJson.exercises).toHaveLength(2);

    recoStore.deleteProfile(uid);
  });
});
