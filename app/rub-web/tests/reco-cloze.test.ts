import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  exerciseAttemptRequestSchema,
  type FeedSlideItem,
  type WarehouseVideo,
} from "../shared/contracts.js";
import { buildAccountSessionSetCookie, type AuthAccountConfig } from "../server/auth.js";
import { OnlyDictBridge, type FetchLike } from "../server/onlydict-bridge.js";
import {
  generateClozeExerciseForVideo,
  interleaveExercisesIntoFeed,
} from "../server/reco-cloze.js";
import { LearningShadowStore, LINGUISTICS_DB_FILENAME } from "../server/reco-learning.js";
import { ONLYDICT_PROVIDER, RecoStore } from "../server/reco-store.js";
import { createServer } from "../server/server.js";
import { WarehouseStore } from "../server/warehouse.js";
import {
  clampExerciseResponseMs,
  extractVideosFromSlides,
  feedContinuation,
  mergeTailRerankSlides,
  pruneBufferedExercisesAfterIndex,
  pruneExpiredExercisesAfterIndex,
  recordQuickSkipAndCheckAversion,
  retryOnTransientError,
} from "../src/lib/exercise-pruner.js";

const tempDirs: string[] = [];

function createClozeFixture(): {
  warehouseDir: string;
  store: WarehouseStore;
  learningStore: LearningShadowStore;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-cloze-test-"));
  tempDirs.push(rootDir);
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

  const now = "2026-12-13T00:00:00Z";
  const videoFixtures = [
    {
      key: "tiktok:en_short_1",
      platform: "tiktok",
      postId: "en_short_1",
      title: "Clear English study clip 1",
      dur: 45,
      lang: "en",
      audioType: "speech",
      cues: [
        { start: 1.0, end: 4.5, text: "Modern teams rely on transparent communication during tough sprints." },
        { start: 5.0, end: 8.5, text: "This strategy produces significant progress over several months." },
      ],
      viCues: [
        "Các nhóm hiện đại dựa vào giao tiếp minh bạch trong giai đoạn căng thẳng.",
        "Chiến lược này tạo ra tiến bộ đáng kể qua nhiều tháng.",
      ],
    },
    {
      key: "tiktok:en_short_2",
      platform: "tiktok",
      postId: "en_short_2",
      title: "Clear English study clip 2",
      dur: 50,
      lang: "en",
      audioType: "speech",
      cues: [
        { start: 1.0, end: 4.0, text: "Good engineering requires careful planning before writing production code." },
      ],
      viCues: ["Kỹ thuật tốt đòi hỏi lên kế hoạch kỹ trước khi viết code sản phẩm."],
    },
    {
      key: "tiktok:en_short_3",
      platform: "tiktok",
      postId: "en_short_3",
      title: "Clear English study clip 3",
      dur: 55,
      lang: "en",
      audioType: "speech",
      cues: [
        { start: 1.0, end: 4.0, text: "Small daily habits build lasting resilience over time." },
      ],
      viCues: ["Thói quen nhỏ mỗi ngày xây dựng sự bền bỉ lâu dài theo thời gian."],
    },
    {
      key: "douyin:zh_short_4",
      platform: "douyin",
      postId: "zh_short_4",
      title: "Học tiếng Trung HSK4 ngắn",
      dur: 60,
      lang: "zh",
      audioType: "speech",
      cues: [
        { start: 1.0, end: 5.0, text: "保持良好的学习习惯对提高阅读效率很有帮助。" },
      ],
      viCues: ["Duy trì thói quen học tốt rất có ích cho việc nâng cao hiệu suất đọc."],
    },
    {
      key: "youtube:en_long_5",
      platform: "youtube",
      postId: "en_long_5",
      title: "Deep long podcast over 3 minutes",
      dur: 620,
      lang: "en",
      audioType: "speech",
      cues: [
        { start: 12.0, end: 16.5, text: "Distributed systems demand reliable consensus under network partitions." },
      ],
      viCues: ["Hệ thống phân tán đòi hỏi đồng thuận tin cậy khi mạng bị chia cắt."],
    },
    {
      key: "tiktok:music_only_6",
      platform: "tiktok",
      postId: "music_only_6",
      title: "Music video only",
      dur: 30,
      lang: "en",
      audioType: "music_only",
      cues: [{ start: 0.5, end: 4.0, text: "Dancing through the midnight lights with melody." }],
      viCues: ["Nhảy múa dưới ánh đèn nửa đêm."],
    },
  ];

  const insVideo = wdb.prepare(`
    INSERT INTO videos (
      video_key, platform, post_id, bundle_relpath, account_handle, title,
      source_status, has_video, has_audio_stream, has_transcript, duration_sec,
      audio_type, content_format, primary_topic, labels_json, video_language,
      quality_grade, quality_score, selection_score, ingested_at, updated_at
    ) VALUES (?, ?, ?, ?, '@coach', ?, 'complete', 1, 1, 1, ?, ?, 'video', 'knowledge-explainers', '[]', ?, 'A', 88, 88, ?, ?)
  `);
  const insAsset = wdb.prepare(`
    INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type)
    VALUES (?, ?, 'video', ?, ?, 1024, 'video/mp4')
  `);

  for (const vf of videoFixtures) {
    const rel = `videos/${vf.platform}/${vf.postId}`;
    const bundleDir = path.join(warehouseDir, rel);
    fs.mkdirSync(path.join(bundleDir, "transcripts"), { recursive: true });
    fs.writeFileSync(path.join(bundleDir, "video.mp4"), Buffer.alloc(1024));
    fs.writeFileSync(
      path.join(bundleDir, "transcripts", "sub_pack.json"),
      JSON.stringify({
        schema_version: "onlydict.subtitle_pack.v1",
        source_language: vf.lang,
        cues: vf.cues,
        translations: {
          vi: {
            cues: vf.viCues,
          },
        },
      }),
      "utf8",
    );
    insVideo.run(
      vf.key,
      vf.platform,
      vf.postId,
      rel,
      vf.title,
      vf.dur,
      vf.audioType,
      vf.lang,
      now,
      now,
    );
    insAsset.run(`a_${vf.postId}`, vf.key, `${rel}/video.mp4`, "a".repeat(64));
  }
  wdb.close();

  const ldb = new DatabaseSync(path.join(warehouseDir, LINGUISTICS_DB_FILENAME));
  ldb.exec(`
    CREATE TABLE profiler_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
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
  `);
  ldb.prepare(`INSERT INTO profiler_meta VALUES ('profiler_version', 'linguistics.v1.1')`).run();

  const insLing = ldb.prepare(`
    INSERT INTO video_linguistics VALUES (
      ?, ?, ?, NULL, 0, ?, ?, ?, 0.6, ?, 150, ?, ?, 2, 2, 20, 12, 0.9,
      '{}', '[]', '[]', '[]', ?, ?, 2, ?, 'linguistics.v1.1', 'sha123', ?
    )
  `);
  const insVocab = ldb.prepare(`
    INSERT INTO video_vocab_index VALUES (?, ?, ?, 1, ?, ?, ?)
  `);

  insLing.run("tiktok:en_short_1", "en", "en", "en_cefr", "B2", 4, 40, 45, "short", "speech", 1, 0.91, now);
  insVocab.run("en", "significant", "tiktok:en_short_1", "B2", 4, "[1]");
  insVocab.run("en", "strategy", "tiktok:en_short_1", "B2", 4, "[1]");
  insVocab.run("en", "transparent", "tiktok:en_short_1", "B2", 4, "[0]");

  insLing.run("tiktok:en_short_2", "en", "en", "en_cefr", "B2", 4, 42, 50, "short", "speech", 1, 0.88, now);
  insVocab.run("en", "planning", "tiktok:en_short_2", "B1", 3, "[0]");
  insVocab.run("en", "engineering", "tiktok:en_short_2", "B2", 4, "[0]");

  insLing.run("tiktok:en_short_3", "en", "en", "en_cefr", "B2", 4, 48, 55, "short", "speech", 1, 0.9, now);
  insVocab.run("en", "resilience", "tiktok:en_short_3", "C1", 5, "[0]");
  insVocab.run("en", "habits", "tiktok:en_short_3", "B1", 3, "[0]");

  insLing.run("douyin:zh_short_4", "zh", "zh", "zh_hsk", "HSK4", 4, 52, 60, "short", "speech", 1, 0.92, now);
  insVocab.run("zh", "效率", "douyin:zh_short_4", "HSK4", 4, "[0]");
  insVocab.run("zh", "习惯", "douyin:zh_short_4", "HSK4", 4, "[0]");

  insLing.run("youtube:en_long_5", "en", "en", "en_cefr", "B2", 4, 580, 620, "long", "speech", 1, 0.94, now);
  insVocab.run("en", "consensus", "youtube:en_long_5", "C1", 5, "[0]");
  insVocab.run("en", "reliable", "youtube:en_long_5", "B2", 4, "[0]");

  // Music-only video should be rejected by quality gate even if cloze_eligible=1
  insLing.run("tiktok:music_only_6", "en", "en", "en_cefr", "B1", 3, 25, 30, "short", "music_only", 1, 0.9, now);
  insVocab.run("en", "midnight", "tiktok:music_only_6", "B1", 3, "[0]");

  ldb.close();

  const store = new WarehouseStore({ warehouseDir });
  const learningStore = new LearningShadowStore(warehouseDir);
  return { warehouseDir, store, learningStore };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("S3 Contextual Video Cloze, Atomic Grading & Pre-Fetch Queue Pruner", () => {
  it("enforces Cloze quality gates (rejects music_only, ensures single occurrence & script-absent distractors, prioritizes OnlyDict SRS)", async () => {
    const { store, learningStore } = createClozeFixture();
    const recoStore = new RecoStore(":memory:");
    try {
      recoStore.createProfile("owner", "Anh Đức", "");
      recoStore.upsertLearnerSyncCache({
        canonicalUserId: "owner",
        provider: ONLYDICT_PROVIDER,
        subjectId: "od_sub_1",
        externalEmail: "duc@mexxai.com",
        externalName: "Duc",
        tier: "normal",
        tierLabel: "Basic",
        nativeLanguage: "vi",
        preferredLanguage: "en",
        learningLanguages: ["en"],
        onlydictProfiles: [],
        reviewVocab: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            word: "significant",
            meaning: "đáng kể",
            language: "en",
            status: "unlearned",
            reviewCount: 0,
            lastReviewedAt: null,
            phonetic: "/sɪɡˈnɪf.ɪ.kənt/",
            sentence: null,
          },
        ],
        vocabStats: { total: 1, unlearned: 1 },
        lookupSummary: {},
        streakDays: 2,
        recentActivityCount: 5,
        examRecords: [],
        syncedAt: new Date().toISOString(),
        syncError: null,
      });

      // 1. Rejects music_only clip
      const musicEntry = store.getIndexedByKey("tiktok:music_only_6")!;
      const musicRes = await generateClozeExerciseForVideo({
        userId: "owner",
        entry: musicEntry,
        learningProfiles: [],
        learnerCache: recoStore.getLearnerSyncCache("owner"),
        learningStore,
        recoStore,
        warehouseStore: store,
      });
      expect(musicRes.exercise).toBeNull();
      expect(musicRes.reason).toBe("video_not_cloze_eligible");

      // 2. Picks OnlyDict SRS target "significant", verifies 4 unique options and zero distractors present in script
      const enEntry = store.getIndexedByKey("tiktok:en_short_1")!;
      const enRes = await generateClozeExerciseForVideo({
        userId: "owner",
        entry: enEntry,
        learningProfiles: [],
        learnerCache: recoStore.getLearnerSyncCache("owner"),
        learningStore,
        recoStore,
        warehouseStore: store,
      });
      expect(enRes.exercise).not.toBeNull();
      const card = enRes.exercise!;
      expect(card.targetSource).toBe("onlydict_srs");
      expect(card.options.length).toBe(4);
      expect(card.sentenceBefore + card.sentenceAfter).not.toContain("significant");
      expect((card as Record<string, unknown>).correctOptionId).toBeUndefined();
      expect(card.translationVi).toContain("đáng kể");
      const fullScript =
        "modern teams rely on transparent communication during tough sprints. this strategy produces significant progress over several months.";
      const distractors = card.options.filter((o) => o.text.toLowerCase() !== "significant");
      expect(distractors.length).toBe(3);
      for (const d of distractors) {
        expect(fullScript.includes(d.text.toLowerCase())).toBe(false);
      }

      // 3. Generates Simplified Chinese Cloze cleanly
      const zhEntry = store.getIndexedByKey("douyin:zh_short_4")!;
      const zhRes = await generateClozeExerciseForVideo({
        userId: "owner",
        entry: zhEntry,
        learningProfiles: [],
        learnerCache: null,
        learningStore,
        recoStore,
        warehouseStore: store,
      });
      expect(zhRes.exercise).not.toBeNull();
      expect(zhRes.exercise?.language).toBe("zh");
      expect(zhRes.exercise?.options.length).toBe(4);
    } finally {
      learningStore.close();
      recoStore.close();
    }
  });

  it("never interleaves Cloze inline for long videos (>3m), supports atomic server grading, idempotency before expiry/version, skip cooldowns, and non-promoting OnlyDict outbox delivery", async () => {
    const { store, learningStore } = createClozeFixture();
    const recoStore = new RecoStore(":memory:");
    const deliveredToOnlyDict: Array<Record<string, unknown>> = [];

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/auth/get-session")) {
        return new Response(
          JSON.stringify({
            session: {
              id: "sess_s3",
              userId: "od_user_s3",
              expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            },
            user: { id: "od_user_s3", email: "duc@mexxai.com", name: "Anh Duc" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/learning")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        deliveredToOnlyDict.push(body);
        return new Response(JSON.stringify({ ok: true, data: null }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const accounts: AuthAccountConfig[] = [
      { userId: "owner", token: "owner-s3-tok", displayName: "Anh Đức", description: "" },
      { userId: "acc2", token: "acc2-s3-tok", displayName: "Other", description: "" },
    ];
    const bridge = new OnlyDictBridge({ ssoMode: "dual", fetchFn: mockFetch });
    recoStore.createProfile("owner", "Anh Đức", "");
    recoStore.createProfile("acc2", "Other", "");
    recoStore.linkExternalIdentityAtomic({
      provider: ONLYDICT_PROVIDER,
      subjectId: "od_user_s3",
      canonicalUserId: "owner",
      externalEmail: "duc@mexxai.com",
    });
    recoStore.upsertLearnerSyncCache({
      canonicalUserId: "owner",
      provider: ONLYDICT_PROVIDER,
      subjectId: "od_user_s3",
      externalEmail: "duc@mexxai.com",
      externalName: "Anh Duc",
      tier: "normal",
      tierLabel: "Basic",
      nativeLanguage: "vi",
      preferredLanguage: "en",
      learningLanguages: ["en"],
      onlydictProfiles: [],
      reviewVocab: [
        {
          id: "00000000-0000-4000-8000-000000000099",
          word: "consensus",
          meaning: "đồng thuận",
          language: "en",
          status: "unlearned",
          reviewCount: 0,
          lastReviewedAt: null,
          phonetic: null,
          sentence: null,
        },
      ],
      vocabStats: { total: 1, unlearned: 1 },
      lookupSummary: {},
      streakDays: 1,
      recentActivityCount: 2,
      examRecords: [],
      syncedAt: new Date().toISOString(),
      syncError: null,
    });

    const app = await createServer({
      store,
      recoStore,
      learningStore,
      accounts,
      publicAppUrl: "https://rub.mexxai.com",
      ssoMode: "dual",
      onlydictBridge: bridge,
    });

    const ownerCookie = `${buildAccountSessionSetCookie(accounts[0]!, true).split(";")[0]!}; __Secure-better-auth.session_token=od_valid`;
    const acc2Cookie = buildAccountSessionSetCookie(accounts[1]!, true).split(";")[0]!;

    try {
      // 1. Long-only batch NEVER interleaves inline exercise!
      const longOnly = store.getIndexedByKey("youtube:en_long_5")!;
      const longInterleave = await interleaveExercisesIntoFeed({
        userId: "owner",
        entries: [
          { entry: longOnly, video: longOnly.video },
          { entry: longOnly, video: longOnly.video },
          { entry: longOnly, video: longOnly.video },
          { entry: longOnly, video: longOnly.video },
        ],
        learningStore,
        recoStore,
        warehouseStore: store,
      });
      expect(longInterleave.slides.every((s) => s.kind === "video")).toBe(true);

      // 2. Post-watch on-demand Cloze for the long video works!
      const forVideoRes = await app.inject({
        method: "POST",
        url: "/api/v1/exercises/for-video",
        headers: {
          host: "rub.mexxai.com",
          origin: "https://rub.mexxai.com",
          cookie: ownerCookie,
        },
        payload: { videoKey: "youtube:en_long_5" },
      });
      expect(forVideoRes.statusCode).toBe(200);
      const card = forVideoRes.json().exercise;
      expect(card).not.toBeNull();
      const targetOpt = card.options.find(
        (o: { id: string; text: string }) => o.text.toLowerCase() === "consensus",
      );
      expect(targetOpt).toBeDefined();

      // 3. Another user cannot submit owner's exercise -> 404
      const wrongOwner = await app.inject({
        method: "POST",
        url: "/api/v1/exercises/attempt",
        headers: {
          host: "rub.mexxai.com",
          origin: "https://rub.mexxai.com",
          cookie: acc2Cookie,
        },
        payload: {
          instanceId: card.instanceId,
          submissionId: "sub_wrong_user",
          selectedOptionId: targetOpt.id,
        },
      });
      expect(wrongOwner.statusCode).toBe(404);

      // 4. Valid first submission grades atomically & delivers review.record WITHOUT promoting unlearned -> learned!
      const subRes = await app.inject({
        method: "POST",
        url: "/api/v1/exercises/attempt",
        headers: {
          host: "rub.mexxai.com",
          origin: "https://rub.mexxai.com",
          cookie: ownerCookie,
        },
        payload: {
          instanceId: card.instanceId,
          submissionId: "sub_idem_001",
          exerciseVersion: 1,
          selectedOptionId: targetOpt.id,
          skipped: false,
          responseMs: 2400,
        },
      });
      expect(subRes.statusCode).toBe(200);
      const subBody = subRes.json();
      expect(subBody.correct).toBe(true);
      expect(subBody.idempotentReplay).toBe(false);
      expect(subBody.outboxEnqueued).toBe(true);
      expect(subBody.outboxDelivered).toBe(true);
      expect(deliveredToOnlyDict.length).toBe(1);
      expect(deliveredToOnlyDict[0]?.action).toBe("review.record");
      // Contract 2.1: NEVER auto-promotes unlearned -> learned on a single MCQ!
      expect(deliveredToOnlyDict[0]?.status).toBe("unsure");

      // 5. Contract 2.1: Idempotent replay of SAME submissionId succeeds EVEN with future nowMs (expired) & bumped exerciseVersion!
      const replay = recoStore.gradeExerciseSubmissionAtomic({
        userId: "owner",
        instanceId: card.instanceId,
        submissionId: "sub_idem_001",
        exerciseVersion: 99,
        selectedOptionId: targetOpt.id,
        skipped: false,
        responseMs: 2400,
        nowMs: Date.now() + 999 * 60_000,
      });
      expect(replay.ok).toBe(true);
      if (replay.ok) {
        expect(replay.response.idempotentReplay).toBe(true);
        expect(replay.response.outboxDelivered).toBe(true);
        expect(replay.outboxEvent).toBeNull();
        expect(replay.response.correct).toBe(true);
      }

      // 6. Conflicting payload on SAME submissionId -> 409 SUBMISSION_CONFLICT
      const otherOpt = card.options.find((o: { id: string }) => o.id !== targetOpt.id);
      const conflictSub = await app.inject({
        method: "POST",
        url: "/api/v1/exercises/attempt",
        headers: {
          host: "rub.mexxai.com",
          origin: "https://rub.mexxai.com",
          cookie: ownerCookie,
        },
        payload: {
          instanceId: card.instanceId,
          submissionId: "sub_idem_001",
          exerciseVersion: 1,
          selectedOptionId: otherOpt.id,
        },
      });
      expect(conflictSub.statusCode).toBe(409);
      expect(conflictSub.json().error.code).toBe("SUBMISSION_CONFLICT");

      // 7. New submissionId against already consumed instance -> 409 INSTANCE_ALREADY_CONSUMED
      const secondSub = await app.inject({
        method: "POST",
        url: "/api/v1/exercises/attempt",
        headers: {
          host: "rub.mexxai.com",
          origin: "https://rub.mexxai.com",
          cookie: ownerCookie,
        },
        payload: {
          instanceId: card.instanceId,
          submissionId: "sub_different_002",
          exerciseVersion: 1,
          selectedOptionId: targetOpt.id,
        },
      });
      expect(secondSub.statusCode).toBe(409);
      expect(secondSub.json().error.code).toBe("INSTANCE_ALREADY_CONSUMED");

      // 8. Skip cooldown progression: 1 skip -> 6 videos; 2 consecutive skips -> 15 videos / 20 min
      const gen1 = await app.inject({
        method: "POST",
        url: "/api/v1/exercises/for-video",
        headers: { host: "rub.mexxai.com", origin: "https://rub.mexxai.com", cookie: ownerCookie },
        payload: { videoKey: "tiktok:en_short_1" },
      });
      const skip1 = await app.inject({
        method: "POST",
        url: "/api/v1/exercises/attempt",
        headers: { host: "rub.mexxai.com", origin: "https://rub.mexxai.com", cookie: ownerCookie },
        payload: {
          instanceId: gen1.json().exercise.instanceId,
          submissionId: "sub_skip_1",
          skipped: true,
        },
      });
      expect(skip1.statusCode).toBe(200);
      expect(skip1.json().cooldownVideos).toBe(6);

      // During cooldown, /api/v1/feed?includeExercises=1 emits 0 exercise slides!
      const feedDuringCooldown = await app.inject({
        method: "GET",
        url: "/api/v1/feed?sort=recommended&includeExercises=1&limit=10",
        headers: { host: "rub.mexxai.com", cookie: ownerCookie },
      });
      expect(feedDuringCooldown.statusCode).toBe(200);
      expect(feedDuringCooldown.json().exerciseCooldownVideos).toBe(6);
      expect(
        (feedDuringCooldown.json().slides as FeedSlideItem[]).every((s) => s.kind === "video"),
      ).toBe(true);

      // 2nd consecutive skip escalates cooldown to 15 videos
      const gen2 = await app.inject({
        method: "POST",
        url: "/api/v1/exercises/for-video",
        headers: { host: "rub.mexxai.com", origin: "https://rub.mexxai.com", cookie: ownerCookie },
        payload: { videoKey: "tiktok:en_short_2" },
      });
      const skip2 = await app.inject({
        method: "POST",
        url: "/api/v1/exercises/attempt",
        headers: { host: "rub.mexxai.com", origin: "https://rub.mexxai.com", cookie: ownerCookie },
        payload: {
          instanceId: gen2.json().exercise.instanceId,
          submissionId: "sub_skip_2",
          skipped: true,
        },
      });
      expect(skip2.statusCode).toBe(200);
      expect(skip2.json().cooldownVideos).toBe(15);
      expect(skip2.json().consecutiveSkips).toBe(2);
    } finally {
      await app.close();
      learningStore.close();
      recoStore.close();
    }
  });

  it("prunes all buffered upcoming exercises strictly after activeIndex and detects rapid-skip aversion", () => {
    const fakeVideo = (key: string) => ({ key }) as unknown as WarehouseVideo;
    const fakeExercise = (id: string) =>
      ({
        instanceId: id,
        exerciseVersion: 1,
        kind: "cloze" as const,
      }) as unknown as Extract<FeedSlideItem, { kind: "exercise" }>["exercise"];

    const slides: FeedSlideItem[] = [
      { kind: "video", id: "v0", video: fakeVideo("v0") },
      { kind: "exercise", id: "ex1", exercise: fakeExercise("ex1") },
      { kind: "video", id: "v2", video: fakeVideo("v2") },
      { kind: "exercise", id: "ex3", exercise: fakeExercise("ex3") },
      { kind: "video", id: "v4", video: fakeVideo("v4") },
      { kind: "exercise", id: "ex5", exercise: fakeExercise("ex5") },
    ];

    const pruned = pruneBufferedExercisesAfterIndex(slides, 1);
    expect(pruned.prunedCount).toBe(2);
    expect(pruned.slides.map((s) => s.id)).toEqual(["v0", "ex1", "v2", "v4"]);

    const t0 = 1_000_000;
    const first = recordQuickSkipAndCheckAversion([], 1.8, t0);
    expect(first.aversionTriggered).toBe(false);
    const second = recordQuickSkipAndCheckAversion(first.timestamps, 2.1, t0 + 5_000);
    expect(second.aversionTriggered).toBe(false);
    const third = recordQuickSkipAndCheckAversion(second.timestamps, 1.5, t0 + 9_000);
    expect(third.aversionTriggered).toBe(true);

    // Regression test: tail rerank at active=0 must NEVER erase or push away an upcoming exercise at index 3!
    const currentQueue: FeedSlideItem[] = [
      { kind: "video", id: "v0", video: fakeVideo("v0") },
      { kind: "video", id: "v1", video: fakeVideo("v1") },
      { kind: "video", id: "v2", video: fakeVideo("v2") },
      { kind: "exercise", id: "ex_keep", exercise: fakeExercise("ex_keep") },
      { kind: "video", id: "v4", video: fakeVideo("v4") },
    ];
    const freshTail: FeedSlideItem[] = [
      { kind: "video", id: "v5", video: fakeVideo("v5") },
      { kind: "exercise", id: "ex_dup", exercise: fakeExercise("ex_dup") },
    ];
    const merged = mergeTailRerankSlides(currentQueue, freshTail, 0, 2);
    expect(merged.map((s) => s.id)).toEqual(["v0", "v1", "v2", "ex_keep", "v5"]);
    expect(feedContinuation(extractVideosFromSlides(merged.slice(0, 4)))).toMatchObject({
      planOffset: 3, recentKeys: ["v0", "v1", "v2"],
    });
  });

  it("keeps Cloze cards valid for 24h (not 30m), clamps long responseMs (>10m), prunes expired buffered cards, and bounds slow OnlyDict outbox latency", async () => {
    const { store, learningStore } = createClozeFixture();
    const recoStore = new RecoStore(":memory:");
    const pendingResolvers: Array<() => void> = [];

    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/auth/get-session")) {
        return new Response(
          JSON.stringify({
            session: {
              id: "sess_s3_ttl",
              userId: "od_user_s3_ttl",
              expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            },
            user: { id: "od_user_s3_ttl", email: "duc@mexxai.com", name: "Anh Duc" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/learning")) {
        // Simulate a stalled OnlyDict upstream (> 2s)
        await new Promise<void>((resolve) => {
          pendingResolvers.push(resolve);
        });
        return new Response(JSON.stringify({ ok: true, data: null }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const accounts: AuthAccountConfig[] = [
      { userId: "owner", token: "owner-ttl-tok", displayName: "Anh Đức", description: "" },
    ];
    const bridge = new OnlyDictBridge({ ssoMode: "dual", fetchFn: mockFetch });
    recoStore.createProfile("owner", "Anh Đức", "");
    recoStore.linkExternalIdentityAtomic({
      provider: ONLYDICT_PROVIDER,
      subjectId: "od_user_s3_ttl",
      canonicalUserId: "owner",
      externalEmail: "duc@mexxai.com",
    });

    const app = await createServer({
      store,
      recoStore,
      learningStore,
      accounts,
      publicAppUrl: "https://rub.onlydict.com",
      ssoMode: "dual",
      onlydictBridge: bridge,
    });
    const ownerCookie = `${buildAccountSessionSetCookie(accounts[0]!, true).split(";")[0]!}; __Secure-better-auth.session_token=od_valid_ttl`;

    try {
      // 1. responseMs > 600_000 (e.g., user paused 30 min on Cloze card) must be clamped, NEVER rejected with 400!
      const parsedLongResponse = exerciseAttemptRequestSchema.safeParse({
        instanceId: "ex_demo",
        submissionId: "sub_demo",
        selectedOptionId: "a",
        responseMs: 1_800_000,
      });
      expect(parsedLongResponse.success).toBe(true);
      if (parsedLongResponse.success) {
        expect(parsedLongResponse.data.responseMs).toBe(600_000);
      }

      // 2. Freshly generated Cloze exercise remains valid 6 hours later (exceeding old 30m TTL)
      const enEntry = store.getIndexedByKey("tiktok:en_short_1")!;
      const gen = await generateClozeExerciseForVideo({
        userId: "owner",
        entry: enEntry,
        learningProfiles: [],
        learnerCache: null,
        learningStore,
        recoStore,
        warehouseStore: store,
      });
      expect(gen.exercise).not.toBeNull();
      const card = gen.exercise!;
      const sixHoursLater = Date.now() + 6 * 3_600_000;
      const graded6h = recoStore.gradeExerciseSubmissionAtomic({
        userId: "owner",
        instanceId: card.instanceId,
        submissionId: "sub_after_6h",
        exerciseVersion: card.exerciseVersion,
        selectedOptionId: card.options[0]!.id,
        skipped: false,
        responseMs: 4200,
        nowMs: sixHoursLater,
      });
      expect(graded6h.ok).toBe(true);

      // 3. Genuinely expired card (> 24h) still rejects new submissions with 410 EXERCISE_EXPIRED,
      //    while idempotent replay of an already-submitted submissionId still succeeds at +48h.
      const replay48h = recoStore.gradeExerciseSubmissionAtomic({
        userId: "owner",
        instanceId: card.instanceId,
        submissionId: "sub_after_6h",
        exerciseVersion: card.exerciseVersion,
        selectedOptionId: card.options[0]!.id,
        skipped: false,
        responseMs: 4200,
        nowMs: Date.now() + 48 * 3_600_000,
      });
      expect(replay48h.ok).toBe(true);

      const genExpired = await generateClozeExerciseForVideo({
        userId: "owner",
        entry: store.getIndexedByKey("tiktok:en_short_2")!,
        learningProfiles: [],
        learnerCache: null,
        learningStore,
        recoStore,
        warehouseStore: store,
      });
      expect(genExpired.exercise).not.toBeNull();
      const expiredRes = recoStore.gradeExerciseSubmissionAtomic({
        userId: "owner",
        instanceId: genExpired.exercise!.instanceId,
        submissionId: "sub_after_25h",
        exerciseVersion: genExpired.exercise!.exerciseVersion,
        selectedOptionId: genExpired.exercise!.options[0]!.id,
        skipped: false,
        responseMs: 2000,
        nowMs: Date.now() + 25 * 3_600_000,
      });
      expect(expiredRes.ok).toBe(false);
      if (!expiredRes.ok) {
        expect(expiredRes.statusCode).toBe(410);
        expect(expiredRes.code).toBe("EXERCISE_EXPIRED");
      }

      // 4. Slow/stalled OnlyDict outbox flush must NOT block POST /api/v1/exercises/attempt until full 3s timeout!
      const forVideo = await app.inject({
        method: "POST",
        url: "/api/v1/exercises/for-video",
        headers: {
          host: "rub.onlydict.com",
          origin: "https://rub.onlydict.com",
          cookie: ownerCookie,
        },
        payload: { videoKey: "youtube:en_long_5" },
      });
      expect(forVideo.statusCode).toBe(200);
      const liveCard = forVideo.json().exercise;
      expect(liveCard).not.toBeNull();

      const startedAt = Date.now();
      const attemptRes = await app.inject({
        method: "POST",
        url: "/api/v1/exercises/attempt",
        headers: {
          host: "rub.onlydict.com",
          origin: "https://rub.onlydict.com",
          cookie: ownerCookie,
        },
        payload: {
          instanceId: liveCard.instanceId,
          submissionId: "sub_slow_onlydict",
          exerciseVersion: liveCard.exerciseVersion,
          selectedOptionId: liveCard.options[0].id,
          skipped: false,
          responseMs: 1_500_000,
        },
      });
      const elapsedMs = Date.now() - startedAt;
      expect(attemptRes.statusCode).toBe(200);
      expect(attemptRes.json().outboxEnqueued).toBe(true);
      expect(attemptRes.json().outboxDelivered).toBe(false);
      expect(elapsedMs).toBeLessThan(2_000);

      // 5. mergeTailRerankSlides evicts an expired buffered exercise instead of locking it forever!
      const fakeVideo = (key: string) => ({ key }) as unknown as WarehouseVideo;
      const nowMs = Date.parse("2026-12-14T10:00:00.000Z");
      const expiredEx = {
        instanceId: "ex_stale",
        exerciseVersion: 1,
        kind: "cloze" as const,
        sourceVideoKey: "v1",
        expiresAt: new Date(nowMs - 5 * 60_000).toISOString(),
      } as unknown as Extract<FeedSlideItem, { kind: "exercise" }>["exercise"];
      const freshEx = {
        instanceId: "ex_fresh",
        exerciseVersion: 1,
        kind: "cloze" as const,
        sourceVideoKey: "v5",
        expiresAt: new Date(nowMs + 24 * 3_600_000).toISOString(),
      } as unknown as Extract<FeedSlideItem, { kind: "exercise" }>["exercise"];
      const queueWithStale: FeedSlideItem[] = [
        { kind: "video", id: "v0", video: fakeVideo("v0") },
        { kind: "video", id: "v1", video: fakeVideo("v1") },
        { kind: "exercise", id: "ex_stale", exercise: expiredEx },
        { kind: "video", id: "v2", video: fakeVideo("v2") },
      ];
      const freshTail: FeedSlideItem[] = [
        { kind: "video", id: "v5", video: fakeVideo("v5") },
        { kind: "exercise", id: "ex_fresh", exercise: freshEx },
      ];
      const merged = mergeTailRerankSlides(queueWithStale, freshTail, 0, 2, nowMs);
      expect(merged.some((s) => s.id === "ex_stale")).toBe(false);
      expect(merged.some((s) => s.id === "ex_fresh")).toBe(true);

      // 6. pruneExpiredExercisesAfterIndex strips expired buffered cards strictly after activeIndex without touching activeIndex
      const mixedSlides: FeedSlideItem[] = [
        { kind: "exercise", id: "ex_active_stale", exercise: expiredEx },
        { kind: "video", id: "v1", video: fakeVideo("v1") },
        { kind: "exercise", id: "ex_upcoming_stale", exercise: expiredEx },
        { kind: "exercise", id: "ex_upcoming_fresh", exercise: freshEx },
      ];
      const prunedExpired = pruneExpiredExercisesAfterIndex(mixedSlides, 0, nowMs);
      expect(prunedExpired.prunedCount).toBe(1);
      expect(prunedExpired.slides.map((s) => s.id)).toEqual([
        "ex_active_stale",
        "v1",
        "ex_upcoming_fresh",
      ]);

      // 7. clampExerciseResponseMs & retryOnTransientError (retries transient network errors once, never retries HTTP ApiError)
      expect(clampExerciseResponseMs(-50)).toBe(0);
      expect(clampExerciseResponseMs(1_800_000)).toBe(600_000);

      let transientAttempts = 0;
      const recovered = await retryOnTransientError(
        async () => {
          transientAttempts += 1;
          if (transientAttempts === 1) throw new TypeError("Load failed");
          return "graded_ok";
        },
        { maxRetries: 1, retryDelayMs: 5, shouldRetry: (err) => err instanceof TypeError },
      );
      expect(recovered).toBe("graded_ok");
      expect(transientAttempts).toBe(2);

      let apiErrAttempts = 0;
      await expect(
        retryOnTransientError(
          async () => {
            apiErrAttempts += 1;
            throw new Error("HTTP 410");
          },
          { maxRetries: 2, retryDelayMs: 5, shouldRetry: () => false },
        ),
      ).rejects.toThrow("HTTP 410");
      expect(apiErrAttempts).toBe(1);
    } finally {
      for (const resolve of pendingResolvers) resolve();
      await new Promise((r) => setTimeout(r, 20));
      await app.close();
      learningStore.close();
      recoStore.close();
    }
  });
});
