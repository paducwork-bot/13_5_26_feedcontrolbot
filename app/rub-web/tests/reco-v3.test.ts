import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LEARNING_MODE_LABELS,
  learningModeSchema,
} from "../shared/contracts.js";
import { LearningShadowStore } from "../server/reco-learning.js";
import {
  classifyVideoArchetype,
  detectReliefFlavor,
  resolveLambdaModePhase,
  resolveSlotLearningMultiplier,
  scoreReliefCandidatePrior,
} from "../server/reco-psychology.js";
import {
  computeWatchReward,
  extractVideoFeatures,
  profileVideoPsychology,
  RecommendationEngine,
} from "../server/reco.js";
import { affinityKey, RecoStore } from "../server/reco-store.js";
import { createServer } from "../server/server.js";
import { TaxonomyLookup } from "../server/taxonomy.js";
import { WarehouseStore } from "../server/warehouse.js";

function createS4FixtureWarehouse(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-reco-v3-test-"));

  // 1. warehouse.sqlite3
  const wdb = new DatabaseSync(path.join(dir, "warehouse.sqlite3"));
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

  // 2. warehouse_linguistics.sqlite3
  const ldb = new DatabaseSync(path.join(dir, "warehouse_linguistics.sqlite3"));
  ldb.exec(`
    CREATE TABLE profiler_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO profiler_meta VALUES ('profiler_version', 'linguistics.v1.1');
    CREATE TABLE video_linguistics (
      video_key TEXT PRIMARY KEY,
      language TEXT NOT NULL,
      metadata_language TEXT,
      secondary_language TEXT,
      is_bilingual_mixed INTEGER DEFAULT 0,
      scale_id TEXT NOT NULL,
      band_code TEXT NOT NULL,
      band_index INTEGER NOT NULL,
      difficulty_0_1 REAL NOT NULL,
      active_speech_sec REAL NOT NULL,
      speech_rate_spm REAL NOT NULL,
      duration_sec REAL,
      duration_tier TEXT NOT NULL,
      cue_count INTEGER DEFAULT 12,
      clean_cue_count INTEGER DEFAULT 12,
      token_count INTEGER DEFAULT 120,
      unique_vocab_count INTEGER DEFAULT 65,
      known_dict_ratio REAL DEFAULT 0.88,
      band_histogram_json TEXT DEFAULT '{}',
      top_vocab_json TEXT DEFAULT '[]',
      patterns_json TEXT DEFAULT '[]',
      best_windows_json TEXT DEFAULT '[]',
      audio_type TEXT,
      cloze_eligible INTEGER DEFAULT 1,
      cloze_candidate_count INTEGER DEFAULT 3,
      profiler_confidence REAL DEFAULT 0.9,
      profiler_version TEXT DEFAULT 'linguistics.v1.1',
      sub_pack_sha256 TEXT DEFAULT 'sha_sub',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE video_vocab_index (
      language TEXT NOT NULL,
      normalized_term TEXT NOT NULL,
      video_key TEXT NOT NULL,
      term_band TEXT NOT NULL,
      term_band_index INTEGER NOT NULL,
      occurrence_count INTEGER NOT NULL,
      cue_indices_json TEXT NOT NULL,
      PRIMARY KEY (language, normalized_term, video_key)
    );
  `);

  const insertVideo = wdb.prepare(`
    INSERT INTO videos (
      video_key, platform, post_id, bundle_relpath, account_handle, post_url, title,
      has_video, has_transcript, duration_sec, width, height, video_codec, audio_type,
      content_format, primary_topic, labels_json, video_language, quality_grade,
      quality_score, selection_score, views, likes, saves, comments, published_at,
      ingested_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 1080, 1920, 'h264', ?, 'explainer', ?, ?, ?, ?, ?, ?, ?, ?, ?, 40, ?, ?, ?)
  `);
  const insertAsset = wdb.prepare(`
    INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
    VALUES (?, ?, 'video', ?, ?, 16, 'video/mp4', '2026-12-13T00:00:00Z')
  `);
  const insertLing = ldb.prepare(`
    INSERT INTO video_linguistics (
      video_key, language, scale_id, band_code, band_index, difficulty_0_1,
      active_speech_sec, speech_rate_spm, duration_sec, duration_tier,
      patterns_json, audio_type, profiler_confidence, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-12-13T00:00:00Z')
  `);
  const insertVocab = ldb.prepare(`
    INSERT INTO video_vocab_index (
      language, normalized_term, video_key, term_band, term_band_index, occurrence_count, cue_indices_json
    ) VALUES (?, ?, ?, ?, ?, ?, '[0,2]')
  `);

  interface Fixture {
    platform: string;
    postId: string;
    handle: string;
    title: string;
    dur: number;
    audio: string;
    hasTranscript: number;
    topic: string;
    lang: string;
    score: number;
    ling?: {
      lang: "en" | "zh";
      bandCode: string;
      bandIndex: number;
      diff01: number;
      spm: number;
      terms?: string[];
    };
  }

  const fixtures: Fixture[] = [
    // Pure Relief clips (short high-arousal dance/transformation/music/pets/sports/beauty)
    { platform: "douyin", postId: "rel1", handle: "dance_a", title: "Dance trend 1", dur: 16, audio: "music_only", hasTranscript: 0, topic: "entertainment-dance", lang: "vi", score: 86 },
    { platform: "douyin", postId: "rel2", handle: "dance_b", title: "Dance trend 2", dur: 18, audio: "music_only", hasTranscript: 0, topic: "entertainment-dance", lang: "vi", score: 85 },
    { platform: "tiktok", postId: "rel_tf1", handle: "glow_e", title: "Biến hình cosplay cực đỉnh transition", dur: 19, audio: "music_only", hasTranscript: 0, topic: "fashion-outfits", lang: "vi", score: 85 },
    { platform: "tiktok", postId: "rel_sport", handle: "goal_f", title: "Top football goal highlight", dur: 24, audio: "music_only", hasTranscript: 0, topic: "sports-football", lang: "vi", score: 84 },
    { platform: "tiktok", postId: "rel_beauty", handle: "makeup_g", title: "Daily skincare & makeup glow", dur: 26, audio: "music_only", hasTranscript: 0, topic: "beauty-makeup", lang: "vi", score: 84 },
    { platform: "tiktok", postId: "rel3", handle: "music_c", title: "Chill guitar riff", dur: 22, audio: "music_only", hasTranscript: 0, topic: "entertainment-music-performance", lang: "vi", score: 84 },
    { platform: "tiktok", postId: "rel4", handle: "cat_d", title: "Cute kitten sleeping", dur: 15, audio: "music_only", hasTranscript: 0, topic: "pets-cats", lang: "vi", score: 83 },

    // Motivation Bridge clips
    { platform: "tiktok", postId: "mot1", handle: "jim_rohn", title: "Discipline beats motivation every day", dur: 58, audio: "speech", hasTranscript: 1, topic: "lifestyle-motivation", lang: "en", score: 85, ling: { lang: "en", bandCode: "B1", bandIndex: 3, diff01: 0.42, spm: 145 } },
    { platform: "youtube", postId: "mot2", handle: "growth_mind", title: "Achieve any goal with focused habits", dur: 75, audio: "speech", hasTranscript: 1, topic: "growth-personal-development", lang: "en", score: 84, ling: { lang: "en", bandCode: "B2", bandIndex: 4, diff01: 0.58, spm: 150 } },

    // Stealth Learning clips (spoken EN comedy & vlogs)
    { platform: "youtube", postId: "stl1", handle: "comedy_en", title: "Standup comedy crowd work", dur: 72, audio: "speech", hasTranscript: 1, topic: "entertainment-comedy", lang: "en", score: 84, ling: { lang: "en", bandCode: "B2", bandIndex: 4, diff01: 0.58, spm: 155 } },
    { platform: "tiktok", postId: "stl2", handle: "vlog_en", title: "A day walking around London", dur: 65, audio: "speech", hasTranscript: 1, topic: "personal-vlog", lang: "en", score: 83, ling: { lang: "en", bandCode: "B1", bandIndex: 3, diff01: 0.4, spm: 138 } },
    { platform: "douyin", postId: "stl3", handle: "skit_zh", title: "办公室搞笑日常", dur: 68, audio: "speech", hasTranscript: 1, topic: "entertainment-skits", lang: "zh", score: 83, ling: { lang: "zh", bandCode: "HSK4", bandIndex: 4, diff01: 0.58, spm: 205 } },

    // Pure Study clips at various bands (B1 easy, B2 target, C1 hard, plus long-form >= 180s)
    { platform: "tiktok", postId: "easy1", handle: "en_easy1", title: "Everyday English speaking clearly", dur: 55, audio: "speech", hasTranscript: 1, topic: "education-english-learning", lang: "en", score: 82, ling: { lang: "en", bandCode: "B1", bandIndex: 3, diff01: 0.42, spm: 130 } },
    { platform: "tiktok", postId: "easy2", handle: "en_easy2", title: "Simple English phrases for work", dur: 60, audio: "speech", hasTranscript: 1, topic: "education-english-learning", lang: "en", score: 81, ling: { lang: "en", bandCode: "B1", bandIndex: 3, diff01: 0.44, spm: 132 } },
    { platform: "youtube", postId: "study_b2", handle: "en_b2", title: "IELTS B2 architecture and strategy", dur: 95, audio: "speech", hasTranscript: 1, topic: "education-english-learning", lang: "en", score: 85, ling: { lang: "en", bandCode: "B2", bandIndex: 4, diff01: 0.62, spm: 155, terms: ["strategy", "resilience"] } },
    { platform: "youtube", postId: "study_c1_1", handle: "en_c1a", title: "Epistemology and macroeconomic discourse", dur: 110, audio: "speech", hasTranscript: 1, topic: "knowledge-explainers", lang: "en", score: 85, ling: { lang: "en", bandCode: "C1", bandIndex: 5, diff01: 0.88, spm: 195 } },
    { platform: "youtube", postId: "study_c1_2", handle: "en_c1b", title: "Advanced constitutional jurisprudence", dur: 115, audio: "speech", hasTranscript: 1, topic: "knowledge-explainers", lang: "en", score: 84, ling: { lang: "en", bandCode: "C1", bandIndex: 5, diff01: 0.9, spm: 198 } },

    // Long-form (>= 180s) Deep Listening Immersion clips
    { platform: "youtube", postId: "long_en1", handle: "pod_en1", title: "Deep dive podcast on AI strategy", dur: 480, audio: "speech", hasTranscript: 1, topic: "technology-ai-tools", lang: "en", score: 86, ling: { lang: "en", bandCode: "B2", bandIndex: 4, diff01: 0.62, spm: 158, terms: ["strategy", "framework"] } },
    { platform: "youtube", postId: "long_en2", handle: "pod_en2", title: "Long listening practice about habits", dur: 320, audio: "speech", hasTranscript: 1, topic: "knowledge-explainers", lang: "en", score: 84, ling: { lang: "en", bandCode: "B2", bandIndex: 4, diff01: 0.6, spm: 150, terms: ["resilience"] } },
    { platform: "bilibili", postId: "long_zh1", handle: "pod_zh1", title: "深度播客：如何保持专注学习", dur: 420, audio: "speech", hasTranscript: 1, topic: "education-chinese-learning", lang: "zh", score: 85, ling: { lang: "zh", bandCode: "HSK4", bandIndex: 4, diff01: 0.6, spm: 205 } },
  ];

  for (const f of fixtures) {
    const key = `${f.platform}:${f.postId}`;
    const bundle = `videos/${f.platform}/${f.postId}`;
    const rel = `${bundle}/media/video.mp4`;
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "TESTMP4");

    insertVideo.run(
      key,
      f.platform,
      f.postId,
      bundle,
      f.handle,
      `https://example.com/${f.postId}`,
      f.title,
      f.hasTranscript,
      f.dur,
      f.audio,
      f.topic,
      JSON.stringify([f.topic]),
      f.lang,
      "A",
      f.score,
      f.score,
      100_000,
      9_000,
      1_500,
      "2026-12-12T10:00:00Z",
      "2026-12-12T10:00:00Z",
      "2026-12-12T10:00:00Z",
    );
    insertAsset.run(`a_${f.postId}`, key, rel, `sha_${f.postId}`);

    if (f.ling) {
      const tier = f.dur >= 180 ? "long" : f.dur >= 60 ? "medium" : "short";
      insertLing.run(
        key,
        f.ling.lang,
        f.ling.lang === "en" ? "en_cefr" : "zh_hsk",
        f.ling.bandCode,
        f.ling.bandIndex,
        f.ling.diff01,
        Math.max(15, f.dur * 0.75),
        f.ling.spm,
        f.dur,
        tier,
        JSON.stringify([{ id: "en:connector_contrast", label: "Contrast", count: 2, cues: [0] }]),
        f.audio,
        0.9,
      );
      for (const term of f.ling.terms ?? []) {
        insertVocab.run(f.ling.lang, term, key, f.ling.bandCode, f.ling.bandIndex, 2);
      }
    }
  }

  wdb.close();
  ldb.close();
  return dir;
}

describe("S4 rub-reco-v3.2 Always-On Auto-Shift, Scientific Two-Way Psychology & Personalized Relaxation", () => {
  let warehouseDir = "";
  let store: WarehouseStore;
  let recoStore: RecoStore;
  let learningStore: LearningShadowStore;
  let engine: RecommendationEngine;
  let app: Awaited<ReturnType<typeof createServer>>;

  const setupLearnerProfile = (userId: string, learningMode: "chill" | "balanced" | "focus" = "balanced") => {
    recoStore.createProfile(userId, `Learner ${userId}`);
    recoStore.updateProfileMetadata(userId, {
      tastePrefs: { learningMode },
      learningProfiles: [
        {
          code: "en",
          cert: "IELTS",
          level: "6.5",
          isPreferred: true,
          skills: { listening: "average", speaking: "average", reading: "strong", writing: "weak" },
          notes: "",
        },
        {
          code: "zh",
          cert: "HSK",
          level: "4",
          isPreferred: false,
          skills: { listening: "strong", speaking: "strong", reading: "weak", writing: "skip" },
          notes: "",
        },
      ],
    });
  };

  beforeAll(async () => {
    warehouseDir = createS4FixtureWarehouse();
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

  it("Contract 5.1 & 5.2: classifies 5 VideoArchetypes cleanly and enforces m_relief = 0.0 across all learningModes", () => {
    expect(classifyVideoArchetype(store.getIndexedByKey("douyin:rel1")!)).toBe("pure_relief");
    expect(classifyVideoArchetype(store.getIndexedByKey("tiktok:mot1")!)).toBe("motivation_bridge");
    expect(classifyVideoArchetype(store.getIndexedByKey("youtube:stl1")!, undefined, "en")).toBe("stealth_learning");
    expect(classifyVideoArchetype(store.getIndexedByKey("youtube:long_en1")!, undefined, "en")).toBe("pure_study");

    // Contract 5.2: m_relief MUST always be strictly 0.0
    expect(resolveSlotLearningMultiplier("relief", "pure_relief")).toBe(0);
    expect(resolveSlotLearningMultiplier("relief", null)).toBe(0);
    expect(resolveSlotLearningMultiplier("exploit", "motivation_bridge")).toBe(0.25);
    expect(resolveSlotLearningMultiplier("exploit", "pure_study")).toBe(1.0);

    // Always-On Auto-Shift learningMode scaling (focus > balanced > chill) + legacy "auto" normalization
    expect(learningModeSchema.parse("auto")).toBe("balanced");
    expect(LEARNING_MODE_LABELS).toEqual({
      chill: "Thư giãn",
      balanced: "Hòa hợp",
      focus: "Tập trung",
    });
    const lChill = resolveLambdaModePhase("chill", "balanced", 0);
    const lBalanced = resolveLambdaModePhase("balanced", "balanced", 0);
    const lFocus = resolveLambdaModePhase("focus", "balanced", 0);
    expect(lFocus).toBeGreaterThan(lBalanced);
    expect(lBalanced).toBeGreaterThan(lChill);
  });

  it("Contract 5.3 (Hedonic Drift + SDT Autonomy): triggers motivation_bridge -> stealth_learning after 3 relief clips and enforces 8-slide cooldown if skipped", () => {
    const uid = "hedonic-tester";
    setupLearnerProfile(uid, "balanced");
    const baseMs = Date.parse("2026-12-13T03:00:00Z"); // 10:00 VN

    // Watch 3 consecutive pure_relief clips -> hedonic adaptation!
    for (const [idx, key] of ["douyin:rel1", "douyin:rel2", "tiktok:rel3"].entries()) {
      const entry = store.getIndexedByKey(key)!;
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: key,
        watchSec: 16,
        durationSec: entry.video.durationSec,
        watchRatio: 0.95,
        replays: 0,
        reward: 0.72,
        features: extractVideoFeatures(entry),
        cognitiveTier: "low",
        nowIso: new Date(baseMs + idx * 20_000).toISOString(),
      });
    }

    const drifted = engine.inspectUser({
      userId: uid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 6,
      nowMs: baseMs + 75_000,
    });
    expect(drifted.formulaVersion).toBe("rub-reco-v4.0");
    expect(drifted.psychology.phase).toBe("hedonic_drift");
    expect(drifted.psychology.hedonicStreak).toBeGreaterThanOrEqual(3);
    expect(drifted.psychology.motivationBridgeCooldown).toBe(0);
    // Slot 0 MUST be motivation_bridge, Slot 1 MUST be stealth_learning!
    expect(drifted.topNext[0]?.breakdown.archetype).toBe("motivation_bridge");
    expect(drifted.topNext[1]?.breakdown.archetype).toBe("stealth_learning");

    // User quick-skips the motivation_bridge clip -> SDT Autonomy 8-slide cooldown!
    const mot1 = store.getIndexedByKey("tiktok:mot1")!;
    recoStore.recordWatchEvent({
      userId: uid,
      videoKey: mot1.video.key,
      watchSec: 0.8,
      durationSec: mot1.video.durationSec,
      watchRatio: 0.01,
      replays: 0,
      reward: -0.68,
      features: extractVideoFeatures(mot1),
      cognitiveTier: profileVideoPsychology(mot1).cognitiveTier,
      nowIso: new Date(baseMs + 85_000).toISOString(),
    });
    // Even if user watches 3 more relief clips right away, motivation cooldown blocks nagging!
    for (const [idx, key] of ["tiktok:rel4", "douyin:rel1", "douyin:rel2"].entries()) {
      const entry = store.getIndexedByKey(key)!;
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: key,
        watchSec: 15,
        durationSec: entry.video.durationSec,
        watchRatio: 0.9,
        replays: 0,
        reward: 0.7,
        features: extractVideoFeatures(entry),
        cognitiveTier: "low",
        nowIso: new Date(baseMs + 100_000 + idx * 20_000).toISOString(),
      });
    }
    const cooled = engine.inspectUser({
      userId: uid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 4,
      nowMs: baseMs + 170_000,
    });
    expect(cooled.psychology.motivationBridgeCooldown).toBe(5); // 8 - 3 slides after skip
    expect(cooled.psychology.phase).not.toBe("hedonic_drift");

    recoStore.deleteProfile(uid);
  });

  it("Contract 5.3 (Study Aversion + ART Micro-Break): triggers pure_relief (m_relief=0) -> stealth_learning after consecutive study skips", () => {
    const uid = "aversion-tester";
    setupLearnerProfile(uid, "focus");
    const baseMs = Date.parse("2026-12-13T03:00:00Z");

    for (const [idx, key] of ["youtube:study_b2", "youtube:study_c1_1"].entries()) {
      const entry = store.getIndexedByKey(key)!;
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: key,
        watchSec: 1.0,
        durationSec: entry.video.durationSec,
        watchRatio: 0.01,
        replays: 0,
        reward: -0.68,
        features: extractVideoFeatures(entry),
        cognitiveTier: "high",
        nowIso: new Date(baseMs + idx * 10_000).toISOString(),
      });
    }

    const averse = engine.inspectUser({
      userId: uid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 5,
      nowMs: baseMs + 30_000,
    });
    expect(averse.psychology.phase).toBe("study_aversion");
    expect(averse.psychology.studyAversionSkips).toBeGreaterThanOrEqual(2);
    // Slot 0 = pure_relief micro-break with strictly ZERO learning penalty (lambdaEff = 0)
    expect(averse.topNext[0]?.breakdown.slot).toBe("relief");
    expect(averse.topNext[0]?.breakdown.archetype).toBe("pure_relief");
    expect(averse.topNext[0]?.breakdown.lambdaEff).toBe(0);
    // Slot 1 = stealth_learning bridge (fun EN/ZH comedy/vlog/skit)
    expect(averse.topNext[1]?.breakdown.archetype).toBe("stealth_learning");

    recoStore.deleteProfile(uid);
  });

  it("Contract 5.3 (Confidence Boost): activates on Cloze struggle and obeys ALL 3 hard exits (skip, <=5 slides, <2 easy candidates)", () => {
    const uid = "confidence-tester";
    setupLearnerProfile(uid, "balanced");
    const baseMs = Date.now();

    const makeDummyCard = (instId: string, word: string) => ({
      instanceId: instId,
      exerciseVersion: 1,
      kind: "cloze" as const,
      language: "en" as const,
      bandCode: "C1",
      sourceVideoKey: "youtube:study_c1_1",
      sourceVideoTitle: "Sample",
      sourceVideoCreator: "en_c1a",
      sourceVideoPosterUrl: null,
      sourceVideoUrl: null,
      sourceVideoDurationSec: 110,
      cueIndex: 0,
      cueStartSec: 0,
      cueEndSec: 5,
      sentenceBefore: "We need ",
      sentenceAfter: " today.",
      translationVi: "Câu mẫu",
      targetWordHint: null,
      targetSource: "band_match" as const,
      options: [
        { id: "a", text: word },
        { id: "b", text: "other" },
      ],
      expiresAt: new Date(baseMs + 3_600_000).toISOString(),
    });

    // Simulate 2 wrong Cloze submissions within 45 min
    for (const idx of [1, 2]) {
      const instId = `inst-wrong-${idx}`;
      recoStore.createExerciseInstance({
        instanceId: instId,
        userId: uid,
        exerciseVersion: 1,
        sourceVideoKey: "youtube:study_c1_1",
        language: "en",
        bandCode: "C1",
        cueIndex: idx,
        targetWord: `word${idx}`,
        correctOptionId: "a",
        fullSentence: "Sample sentence",
        translationVi: "Câu mẫu",
        card: makeDummyCard(instId, `word${idx}`),
        expiresAt: new Date(baseMs + 3_600_000).toISOString(),
      });
      recoStore.gradeExerciseSubmissionAtomic({
        userId: uid,
        instanceId: instId,
        submissionId: `sub-wrong-${idx}`,
        exerciseVersion: 1,
        selectedOptionId: "b",
        skipped: false,
        responseMs: 2500,
      });
    }

    // Active when >= 2 easy candidates exist
    const boosted = engine.inspectUser({
      userId: uid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 5,
      nowMs: baseMs + 5_000,
    });
    expect(boosted.psychology.phase).toBe("confidence_boost");
    expect(boosted.psychology.effectiveBandShift).toBe(-0.8);
    expect(boosted.psychology.confidenceBoostRemaining).toBe(5);

    // Hard exit 3: < 2 easy candidates disables confidence_boost cleanly
    const noEasyCatalog = store
      .getAllIndexedVideos()
      .filter((e) => !["tiktok:easy1", "tiktok:easy2", "tiktok:stl2", "tiktok:mot1"].includes(e.video.key));
    const noEasyInspect = engine.inspectUser({
      userId: uid,
      catalog: noEasyCatalog,
      topLimit: 4,
      nowMs: baseMs + 5_000,
    });
    expect(noEasyInspect.psychology.phase).not.toBe("confidence_boost");

    // Hard exit 2: watching 5 videos after trigger exits automatically
    const watchedKeys = ["tiktok:easy1", "tiktok:easy2", "tiktok:stl2", "youtube:stl1", "youtube:study_b2"];
    for (const [i, k] of watchedKeys.entries()) {
      const entry = store.getIndexedByKey(k)!;
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: k,
        watchSec: 45,
        durationSec: entry.video.durationSec,
        watchRatio: 0.85,
        replays: 0,
        reward: 0.72,
        features: extractVideoFeatures(entry),
        cognitiveTier: profileVideoPsychology(entry).cognitiveTier,
        nowIso: new Date(baseMs + 20_000 + i * 30_000).toISOString(),
      });
    }
    const after5 = engine.inspectUser({
      userId: uid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 4,
      nowMs: baseMs + 200_000,
    });
    expect(after5.psychology.phase).not.toBe("confidence_boost");
    expect(after5.psychology.confidenceBoostRemaining).toBe(0);

    // Hard exit 1: immediate exit on skip after a new wrong-Cloze trigger
    const skipUid = "confidence-skip-exit";
    setupLearnerProfile(skipUid, "balanced");
    for (const idx of [1, 2]) {
      const instId = `inst-skip-wrong-${idx}`;
      recoStore.createExerciseInstance({
        instanceId: instId,
        userId: skipUid,
        exerciseVersion: 1,
        sourceVideoKey: "youtube:study_c1_1",
        language: "en",
        bandCode: "C1",
        cueIndex: idx,
        targetWord: `term${idx}`,
        correctOptionId: "a",
        fullSentence: "Sample",
        translationVi: null,
        card: makeDummyCard(instId, `term${idx}`),
        expiresAt: new Date(baseMs + 3_600_000).toISOString(),
      });
      recoStore.gradeExerciseSubmissionAtomic({
        userId: skipUid,
        instanceId: instId,
        submissionId: `sub-skip-wrong-${idx}`,
        exerciseVersion: 1,
        selectedOptionId: "b",
        skipped: false,
        responseMs: 2000,
      });
    }
    const easy1 = store.getIndexedByKey("tiktok:easy1")!;
    recoStore.recordWatchEvent({
      userId: skipUid,
      videoKey: easy1.video.key,
      watchSec: 0.9,
      durationSec: easy1.video.durationSec,
      watchRatio: 0.02,
      replays: 0,
      reward: -0.68,
      features: extractVideoFeatures(easy1),
      cognitiveTier: "high",
      nowIso: new Date(baseMs + 15_000).toISOString(),
    });
    const exitedOnSkip = engine.inspectUser({
      userId: skipUid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 4,
      nowMs: baseMs + 30_000,
    });
    expect(exitedOnSkip.psychology.phase).not.toBe("confidence_boost");
    expect(exitedOnSkip.psychology.confidenceBoostRemaining).toBe(0);

    recoStore.deleteProfile(uid);
    recoStore.deleteProfile(skipUid);
  });

  it("uses the same ordering and pagination with a duration filter", async () => {
    for (const sort of ["newest", "popular"]) {
      const all = await app.inject({url: `/api/v1/feed?sort=${sort}&limit=30`});
      const long = await app.inject({url: `/api/v1/feed?sort=${sort}&durationTier=long`});
      expect(long.json().items).toEqual(
        all.json().items.filter((v: {durationSec: number}) => v.durationSec >= 180),
      );
    }
    const orders = new Set<string>();
    for (const seed of [1, 17, 324, 829, 9921]) {
      const base = `/api/v1/feed?sort=random&durationTier=long&seed=${seed}`;
      const page = await app.inject({url: base});
      const tail = await app.inject({url: base + "&cursor=1"});
      expect(tail.json().items).toEqual(page.json().items.slice(1));
      orders.add(JSON.stringify(page.json().items.map((v: {key: string}) => v.key)));
    }
    expect(orders.size).toBeGreaterThan(1);
  });

  it("API integration: supports persisted learningMode, implicit deep focus_flow, dedicated durationTier=long tab, and learningBadges", async () => {
    // Configure owner with EN IELTS 6.5 + ZH HSK 4 + learningMode="focus" via HTTP PUT
    const putRes = await app.inject({
      method: "PUT",
      url: "/api/v1/profile/me",
      payload: {
        tastePrefs: { learningMode: "focus" },
        learningProfiles: [
          {
            code: "en",
            cert: "IELTS",
            level: "6.5",
            isPreferred: true,
            skills: { listening: "average", speaking: "average", reading: "strong", writing: "weak" },
            notes: "",
          },
          {
            code: "zh",
            cert: "HSK",
            level: "4",
            isPreferred: false,
            skills: { listening: "strong", speaking: "strong", reading: "weak", writing: "skip" },
            notes: "",
          },
        ],
      },
    });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.json().profile.tastePrefs.learningMode).toBe("focus");
    expect(putRes.json().runtime.formulaVersion).toBe("rub-reco-v4.0");

    // Seed cached OnlyDict SRS review words so reviewOverlap + badges trigger
    recoStore.upsertLearnerSyncCache({
      canonicalUserId: "owner",
      provider: "onlydict",
      subjectId: "od-1",
      externalEmail: "learner@example.com",
      externalName: "Learner",
      tier: "free",
      tierLabel: "Basic (Free)",
      nativeLanguage: "vi",
      preferredLanguage: "en",
      learningLanguages: ["en", "zh"],
      onlydictProfiles: [{ code: "en", cert: "IELTS", level: "6.5", isPreferred: true }],
      streakDays: 3,
      recentActivityCount: 5,
      vocabStats: { total: 2, unlearned: 1, unsure: 1 },
      lookupSummary: { total: 4, uniqueWords: 2, recentWords: [] },
      reviewVocab: [
        { id: "v1", word: "strategy", meaning: "chiến lược", language: "en", status: "unlearned", reviewCount: 0, lastReviewedAt: null, phonetic: null, sentence: null },
        { id: "v2", word: "framework", meaning: "khung", language: "en", status: "unsure", reviewCount: 1, lastReviewedAt: null, phonetic: null, sentence: null },
      ],
      examRecords: [],
      syncedAt: new Date().toISOString(),
      syncError: null,
    });

    // Bootstrap exposes persisted learningMode
    const bootRes = await app.inject({ method: "GET", url: "/api/bootstrap?limit=6" });
    expect(bootRes.statusCode).toBe(200);
    expect(bootRes.json().learningMode).toBe("focus");

    // Dedicated Long-Form Listening tab (`durationTier=long`) returns ONLY >= 180s videos with learning badges
    const longRes = await app.inject({
      method: "GET",
      url: "/api/v1/feed?sort=recommended&durationTier=long&limit=6",
    });
    expect(longRes.statusCode).toBe(200);
    const longItems = longRes.json().items as Array<{
      key: string;
      durationSec: number;
      learningBadge?: { language: string; bandCode: string; matchedReviewCount: number; badgeVi: string } | null;
    }>;
    // In v4.0 Focus mode with preferred language EN, durationTier=long strictly locks to EN (2 EN long videos, ZH excluded)
    expect(longItems.length).toBe(2);
    for (const item of longItems) {
      expect(item.durationSec).toBeGreaterThanOrEqual(180);
      expect(item.learningBadge).toBeTruthy();
      expect(item.learningBadge?.language).toBe("en");
    }
    // `youtube:long_en1` matches BOTH review terms ("strategy", "framework") at B2 -> ranks #1!
    expect(longItems[0]?.key).toBe("youtube:long_en1");
    expect(longItems[0]?.learningBadge?.matchedReviewCount).toBe(2);
    expect(longItems[0]?.learningBadge?.badgeVi).toContain("2 từ ôn");

    // Watching 2 engaged target-language stealth/study videos triggers implicit Deep Learning focus_flow
    const baseMs = Date.now();
    for (const [idx, key] of ["youtube:stl1", "tiktok:stl2"].entries()) {
      const entry = store.getIndexedByKey(key)!;
      recoStore.recordWatchEvent({
        userId: "owner",
        videoKey: key,
        watchSec: 55,
        durationSec: entry.video.durationSec,
        watchRatio: 0.85,
        replays: 0,
        reward: 0.78,
        features: extractVideoFeatures(entry),
        cognitiveTier: "medium",
        nowIso: new Date(baseMs - (2 - idx) * 60_000).toISOString(),
      });
    }
    const flowInspect = engine.inspectUser({
      userId: "owner",
      catalog: store.getAllIndexedVideos(),
      topLimit: 5,
      nowMs: baseMs,
    });
    expect(flowInspect.psychology.phase).toBe("focus_flow");
    expect(flowInspect.psychology.deepLearningStreak).toBeGreaterThanOrEqual(2);
    expect(flowInspect.slotMix.relief).toBe(0);
    expect(flowInspect.psychology.learningMode).toBe("focus");
  });

  it("Always-On Auto-Shift: smoothly overrides contradictory nudges, decays soft clicks after 4 watches, and exposes activeMode on feed APIs", async () => {
    const uid = "autoshift-tester";
    setupLearnerProfile(uid, "chill");
    const baseMs = Date.now();

    // 1. Fresh user click to "chill" is respected initially as a soft user_nudge
    const freshChill = engine.inspectUser({
      userId: uid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 4,
      nowMs: baseMs + 1_000,
    });
    expect(freshChill.psychology.learningMode).toBe("chill");
    expect(freshChill.psychology.learningModeSource).toBe("user_nudge");

    // 2. Watching engaged target-language study videos smoothly climbs focusScore (no jarring 0.78 teleport in v4.0!)
    //    and once past the soft-anchor TTL / sustained study streak, lifts cleanly into focus!
    const scoreBeforeStudy = freshChill.psychology.focusScore ?? 15;
    for (const [idx, key] of ["youtube:study_b2", "youtube:stl1"].entries()) {
      const entry = store.getIndexedByKey(key)!;
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: key,
        watchSec: 80,
        durationSec: entry.video.durationSec,
        watchRatio: 0.95,
        replays: 0,
        reward: 0.86,
        features: extractVideoFeatures(entry),
        cognitiveTier: profileVideoPsychology(entry).cognitiveTier,
        nowIso: new Date(baseMs + 10_000 + idx * 30_000).toISOString(),
      });
    }
    const climbed = engine.inspectUser({
      userId: uid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 4,
      nowMs: baseMs + 80_000,
    });
    expect(climbed.psychology.focusScore!).toBeGreaterThan(scoreBeforeStudy);

    // 3. Even if user nudges "focus" (80), 2 consecutive quick-skips on study videos smoothly step down
    //    out of Focus into Balanced recovery (67 <= 67 hysteresis, NOT crashing straight to Chill!)
    recoStore.updateProfileMetadata(uid, {
      tastePrefs: { learningMode: "focus", learningModeNudgedAt: new Date(baseMs + 85_000).toISOString() },
    });
    for (const [idx, key] of ["youtube:study_c1_1", "youtube:study_c1_2"].entries()) {
      const entry = store.getIndexedByKey(key)!;
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: key,
        watchSec: 0.8,
        durationSec: entry.video.durationSec,
        watchRatio: 0.01,
        replays: 0,
        reward: -0.72,
        isQuickSkip: true,
        longTermScale: 0.28,
        features: extractVideoFeatures(entry),
        cognitiveTier: "high",
        nowIso: new Date(baseMs + 90_000 + idx * 5_000).toISOString(),
      });
    }
    const autoCooled = engine.inspectUser({
      userId: uid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 4,
      nowMs: baseMs + 20 * 60_000,
    });
    expect(autoCooled.psychology.phase).toBe("study_aversion");
    expect(autoCooled.psychology.learningMode).toBe("balanced");
    expect(autoCooled.psychology.learningModeSource).toBe("auto");

    // 4. Feed API returns live activeMode + activeModeSource + modeReasonVi
    const feedRes = await app.inject({ method: "GET", url: "/api/v1/feed?sort=recommended&limit=4" });
    expect(feedRes.statusCode).toBe(200);
    const feedJson = feedRes.json();
    expect(["chill", "balanced", "focus"]).toContain(feedJson.activeMode);
    expect(["auto", "user_nudge"]).toContain(feedJson.activeModeSource);
    expect(typeof feedJson.modeReasonVi).toBe("string");

    recoStore.deleteProfile(uid);
  });

  it("Two-Speed Quick-Skip Protection: rapid skips pivot session mood immediately without destroying established long-term taste", () => {
    const uid = "skip-protect-tester";
    setupLearnerProfile(uid, "balanced");
    const baseMs = Date.parse("2026-12-13T03:00:00Z");

    // Build established long-term taste for education-english-learning via 3 clean completions
    for (const [idx, key] of ["tiktok:easy1", "tiktok:easy2", "youtube:study_b2"].entries()) {
      const entry = store.getIndexedByKey(key)!;
      const rw = computeWatchReward({
        watchSec: (entry.video.durationSec ?? 60) * 0.96,
        durationSec: entry.video.durationSec,
        maxProgress: 0.96,
        replays: 0,
      });
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: key,
        watchSec: (entry.video.durationSec ?? 60) * 0.96,
        durationSec: entry.video.durationSec,
        watchRatio: rw.watchRatio,
        replays: 0,
        reward: rw.reward,
        longTermScale: rw.longTermScale,
        isQuickSkip: rw.isQuickSkip,
        features: extractVideoFeatures(entry),
        cognitiveTier: "high",
        nowIso: new Date(baseMs + idx * 120_000).toISOString(),
      });
    }

    const topicKey = affinityKey("primary_topic", "education-english-learning");
    const scoreBeforeSkips = recoStore.getAffinityMap(uid).get(topicKey)?.score ?? 0;
    expect(scoreBeforeSkips).toBeGreaterThan(0.4);

    // Later that evening, user is tired and quick-skips 3 English study videos in a burst
    const eveningMs = baseMs + 6 * 3_600_000;
    for (const [idx, key] of ["tiktok:easy1", "tiktok:easy2", "youtube:study_b2"].entries()) {
      const entry = store.getIndexedByKey(key)!;
      const skip = computeWatchReward({
        watchSec: 0.7,
        durationSec: entry.video.durationSec,
        maxProgress: 0.01,
        signals: { dwellSec: 0.7, exitDirection: "next" },
      });
      expect(skip.isQuickSkip).toBe(true);
      expect(skip.longTermScale).toBeLessThan(0.35);
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: key,
        watchSec: 0.7,
        durationSec: entry.video.durationSec,
        watchRatio: skip.watchRatio,
        replays: 0,
        reward: skip.reward,
        longTermScale: skip.longTermScale,
        isQuickSkip: skip.isQuickSkip,
        signals: { dwellSec: 0.7, exitDirection: "next" },
        features: extractVideoFeatures(entry),
        cognitiveTier: "high",
        nowIso: new Date(eveningMs + idx * 8_000).toISOString(),
      });
    }

    // Long-term taste MUST remain solidly positive (context mismatch != hate!)
    const scoreAfterSkips = recoStore.getAffinityMap(uid).get(topicKey)?.score ?? 0;
    expect(scoreAfterSkips).toBeGreaterThan(scoreBeforeSkips * 0.75);

    // Yet short-term session immediately cools the topic & drops focusScore cleanly via bounded deltas!
    const pivoted = engine.inspectUser({
      userId: uid,
      catalog: store.getAllIndexedVideos(),
      topLimit: 5,
      nowMs: eveningMs + 30_000,
    });
    expect(pivoted.sessionMood.cooledTopics).toContain("education-english-learning");
    expect(pivoted.psychology.focusScore!).toBeLessThanOrEqual(30);
    expect(["chill", "balanced"]).toContain(pivoted.psychology.learningMode);

    recoStore.deleteProfile(uid);
  });

  it("3-Tier Personalized Relaxation: detects biến hình/dance universal baseline, applies soft gender priors, and yields to personal relief taste", () => {
    const tfEntry = store.getIndexedByKey("tiktok:rel_tf1")!;
    const danceEntry = store.getIndexedByKey("douyin:rel1")!;
    const sportEntry = store.getIndexedByKey("tiktok:rel_sport")!;
    const beautyEntry = store.getIndexedByKey("tiktok:rel_beauty")!;
    const catEntry = store.getIndexedByKey("tiktok:rel4")!;

    // Universal minimal relief baseline: biến hình + dance classify as pure_relief and share strong universal lift
    expect(detectReliefFlavor(tfEntry).isTransformation).toBe(true);
    expect(detectReliefFlavor(danceEntry).isDance).toBe(true);
    expect(classifyVideoArchetype(tfEntry)).toBe("pure_relief");

    const tfPsych = profileVideoPsychology(tfEntry);
    const sportPsych = profileVideoPsychology(sportEntry);
    const beautyPsych = profileVideoPsychology(beautyEntry);

    // Cold-start gender calibration: male favors sports over beauty; female favors beauty over sports; both enjoy dance/biến hình
    const maleSportPrior = scoreReliefCandidatePrior({
      entry: sportEntry,
      psych: sportPsych,
      gender: "male",
      reliefExposureCount: 0,
    });
    const maleBeautyPrior = scoreReliefCandidatePrior({
      entry: beautyEntry,
      psych: beautyPsych,
      gender: "male",
      reliefExposureCount: 0,
    });
    const femaleBeautyPrior = scoreReliefCandidatePrior({
      entry: beautyEntry,
      psych: beautyPsych,
      gender: "female",
      reliefExposureCount: 0,
    });
    const femaleSportPrior = scoreReliefCandidatePrior({
      entry: sportEntry,
      psych: sportPsych,
      gender: "female",
      reliefExposureCount: 0,
    });
    const maleTfPrior = scoreReliefCandidatePrior({
      entry: tfEntry,
      psych: tfPsych,
      gender: "male",
      reliefExposureCount: 0,
    });
    const femaleTfPrior = scoreReliefCandidatePrior({
      entry: tfEntry,
      psych: tfPsych,
      gender: "female",
      reliefExposureCount: 0,
    });

    expect(maleSportPrior).toBeGreaterThan(maleBeautyPrior);
    expect(femaleBeautyPrior).toBeGreaterThan(femaleSportPrior);
    expect(maleTfPrior).toBeGreaterThan(0.15);
    expect(femaleTfPrior).toBeGreaterThan(0.15);

    // As relief exposure history grows, soft gender prior decays smoothly
    const decayedMaleSport = scoreReliefCandidatePrior({
      entry: sportEntry,
      psych: sportPsych,
      gender: "male",
      reliefExposureCount: 30,
    });
    expect(decayedMaleSport).toBeLessThan(maleSportPrior * 0.25);

    // Personal relief behavior overrides cold-start gender prior completely
    const uid = "male-cat-lover";
    recoStore.createProfile(uid, "Male Cat Lover");
    recoStore.updateProfileMetadata(uid, { gender: "male" });
    const baseMs = Date.parse("2026-12-13T03:00:00Z");

    // Male user loves cute cats and quick-skips football
    for (let i = 0; i < 3; i += 1) {
      recoStore.recordWatchEvent({
        userId: uid,
        videoKey: catEntry.video.key,
        watchSec: 15,
        durationSec: catEntry.video.durationSec,
        watchRatio: 1.0,
        replays: 0,
        reward: 0.9,
        features: extractVideoFeatures(catEntry),
        cognitiveTier: "low",
        nowIso: new Date(baseMs + i * 30_000).toISOString(),
      });
    }
    recoStore.recordWatchEvent({
      userId: uid,
      videoKey: sportEntry.video.key,
      watchSec: 0.7,
      durationSec: sportEntry.video.durationSec,
      watchRatio: 0.03,
      replays: 0,
      reward: -0.72,
      isQuickSkip: true,
      features: extractVideoFeatures(sportEntry),
      cognitiveTier: "low",
      nowIso: new Date(baseMs + 100_000).toISOString(),
    });

    const reliefRanked = engine.rankCandidates({
      userId: uid,
      candidates: [sportEntry, catEntry],
      allCatalog: store.getAllIndexedVideos(),
      limit: 2,
      learningModeOverride: "chill",
      nowMs: baseMs + 120_000,
      deterministic: true,
    });
    expect(reliefRanked[0]?.entry.video.key).toBe(catEntry.video.key);

    recoStore.deleteProfile(uid);
  });
});
