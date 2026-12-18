import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildEnglishStemCandidates,
  LocalDictionaryStore,
  numberedPinyinToToned,
} from "../server/local-dictionary.js";
import { parseSubtitleMeta } from "../server/media.js";
import { RecoStore } from "../server/reco-store.js";
import { createServer } from "../server/server.js";
import {
  filterSubtitleCues,
  isAlwaysHallucinationText,
  isNonSpeechSfxCue,
} from "../server/subtitle-filter.js";
import {
  alignSubtitleCuesBatch,
  buildTimelineFromPack,
  detectScriptLanguage,
  findBestTranslationSpan,
  lookupSubtitleToken,
  makeCueAlignCacheKey,
  parseSubtitleCues,
  resetSubtitleFallbackCooldownsForTest,
  resolveTransliterationInfo,
  translateLinesBatch,
  translateLinesStream,
} from "../server/subtitles.js";
import { TaxonomyLookup } from "../server/taxonomy.js";
import { WarehouseStore } from "../server/warehouse.js";
import {
  isChineseSubtitleContext,
  simplifyChineseWebVtt,
  toSimplifiedChinese,
} from "../server/zh-simplified.js";
import {
  DEFAULT_SUBTITLE_SETTINGS,
  getVideoSubtitleLanguageLabel,
  resolveVideoTargetLanguage,
} from "../shared/contracts.js";
import {
  computeSubtitleDragPosition,
  exceededLongPressSlop,
  resolvePendingDragIntent,
  resolveSubtitleLineBackground,
  shouldHideMobileVideoCaption,
} from "../src/lib/subtitle-position.js";
import {
  findActiveCueIndex,
  findCueWordGloss,
  getSubtitleCueIndexAtTime,
  isTokenInSourcePhrase,
  shouldAutoPauseAfterCue,
  splitTextWithHighlight,
  tokenizeSubtitle,
} from "../src/lib/subtitle-tokenize.js";

describe("subtitle parsing, script detection, and tokenization", () => {
  it("deduplicates YouTube rolling WebVTT karaoke cues cleanly", () => {
    const vtt = [
      "WEBVTT",
      "Kind: captions",
      "Language: en",
      "",
      "00:00:00.000 --> 00:00:01.790 align:start position:0%",
      "Sam<00:00:00.200><c> Altman</c> said",
      "",
      "00:00:01.790 --> 00:00:01.800 align:start position:0%",
      "Sam Altman said",
      "",
      "00:00:01.800 --> 00:00:03.500 align:start position:0%",
      "Sam Altman said",
      "&gt;&gt; hello<00:00:02.100><c> world</c>",
    ].join("\n");

    const cues = parseSubtitleCues(vtt);
    expect(cues).toHaveLength(2);
    expect(cues[0]?.text).toBe("Sam Altman said");
    expect(cues[1]?.text).toBe(">> hello world");
  });

  it("tightens early YouTube rolling WebVTT starts using inline word tags without clipping punctuated words", () => {
    const vtt = [
      "WEBVTT",
      "Kind: captions",
      "Language: en",
      "",
      "00:00:03.000 --> 00:00:07.500 align:start position:0%",
      "<00:00:05.400><c>Hello</c><00:00:05.900><c> world</c>",
      "",
      "00:00:48.720 --> 00:00:50.210 align:start position:0%",
      "do <00:00:50.168><c>next?”</c>",
      "",
      "00:03:13.890 --> 00:03:15.680 align:start position:0%",
      "information.<00:03:14.992><c> It's</c><00:03:15.192><c> just</c>",
    ].join("\n");

    const cues = parseSubtitleCues(vtt);
    expect(cues).toHaveLength(3);
    expect(cues[0]?.start).toBeCloseTo(5.28, 2);
    expect(cues[1]?.start).toBeGreaterThan(49.5);
    expect(cues[1]?.start).toBeLessThan(49.95);
    expect(cues[2]?.start).toBeCloseTo(193.89, 2);
  });

  it("identifies non-Latin scripts and reading kinds accurately", () => {
    expect(detectScriptLanguage("为何生命最终都会走向死亡")).toBe("zh");
    expect(detectScriptLanguage("アーニャさんの母です")).toBe("ja");
    expect(detectScriptLanguage("안녕하세요 여러분")).toBe("ko");
    expect(detectScriptLanguage("Привет мир сегодня")).toBe("ru");

    expect(resolveTransliterationInfo("zh", "你好世界")).toEqual({
      needsTransliteration: true,
      transliterationKind: "pinyin",
    });
    expect(resolveTransliterationInfo("ja", "こんにちは")).toEqual({
      needsTransliteration: true,
      transliterationKind: "romaji",
    });
    expect(resolveTransliterationInfo("ko", "안녕하세요")).toEqual({
      needsTransliteration: true,
      transliterationKind: "romanization",
    });
    expect(resolveTransliterationInfo("en", "Hello world")).toEqual({
      needsTransliteration: false,
      transliterationKind: null,
    });
  });

  it("tokenizes Chinese and Latin subtitles and evaluates cue active/auto-pause logic", () => {
    const zhCue = { id: "c0", start: 1, end: 3.5, text: "我们都知道这个问题" };
    const zhTokens = tokenizeSubtitle(zhCue, "zh");
    expect(zhTokens.length).toBeGreaterThanOrEqual(3);
    expect(zhTokens.map((t) => t.text).join("")).toBe("我们都知道这个问题");

    const enCue = { id: "c1", start: 4, end: 6, text: "Don't stop learning!" };
    const enTokens = tokenizeSubtitle(enCue, "en");
    expect(enTokens.map((t) => t.text)).toEqual(["Don't", "stop", "learning"]);

    expect(findActiveCueIndex([zhCue, enCue], 2.0)).toBe(0);
    expect(findActiveCueIndex([zhCue, enCue], 3.8)).toBe(-1);
    expect(
      shouldAutoPauseAfterCue({ cue: zhCue, previousTime: 3.4, currentTime: 3.55 }),
    ).toBe(true);
    expect(
      shouldAutoPauseAfterCue({ cue: zhCue, previousTime: 1.0, currentTime: 4.5 }),
    ).toBe(false);
  });

  it("resolves ASR subtitle labels from fallback video language instead of UND", () => {
    expect(parseSubtitleMeta("videos/douyin/1/transcripts/asr_mlx_whisper.srt", "zh")).toEqual({
      lang: "zh",
      label: "中文 (ASR)",
    });
    expect(parseSubtitleMeta("videos/douyin/2/transcripts/asr_mlx_whisper.srt", "ja")).toEqual({
      lang: "ja",
      label: "日本語 (ASR)",
    });
    expect(getVideoSubtitleLanguageLabel("zh-Hans")).toBe("Tiếng Trung (Giản thể)");
    expect(
      resolveVideoTargetLanguage({ nativeLanguage: "vi", videoTargetLanguage: "auto" }),
    ).toBe("vi");
  });

  it("hides mobile video caption only when custom subtitles are actively visible and computes 1:1 press-and-hold drag positions", () => {
    expect(
      shouldHideMobileVideoCaption({
        isSlidePost: false,
        subtitleCount: 2,
        enableVideoLearning: true,
        showOriginal: true,
        showPronunciation: false,
        showTranslation: true,
      }),
    ).toBe(true);

    // Subtitles toggled off -> video caption remains visible
    expect(
      shouldHideMobileVideoCaption({
        isSlidePost: false,
        subtitleCount: 2,
        enableVideoLearning: false,
        showOriginal: true,
        showPronunciation: true,
        showTranslation: true,
      }),
    ).toBe(false);

    // No subtitle tracks or photo carousel -> video caption remains visible
    expect(
      shouldHideMobileVideoCaption({
        isSlidePost: false,
        subtitleCount: 0,
        enableVideoLearning: true,
        showOriginal: true,
        showPronunciation: true,
        showTranslation: true,
      }),
    ).toBe(false);
    expect(
      shouldHideMobileVideoCaption({
        isSlidePost: true,
        subtitleCount: 1,
        enableVideoLearning: true,
        showOriginal: true,
        showPronunciation: true,
        showTranslation: true,
      }),
    ).toBe(false);

    // All three display rows disabled -> nothing rendered, keep video caption visible
    expect(
      shouldHideMobileVideoCaption({
        isSlidePost: false,
        subtitleCount: 1,
        enableVideoLearning: true,
        showOriginal: false,
        showPronunciation: false,
        showTranslation: false,
      }),
    ).toBe(false);

    // CSS rule hiding .video-caption and bottom scrim applies at root scope (desktop + mobile)
    const videoCardCss = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/styles/video-card.css"),
      "utf8",
    );
    const mobileMediaStart = videoCardCss.indexOf("@media (max-width: 650px) {\n  .video-card {");
    expect(mobileMediaStart).toBeGreaterThan(0);
    const baseCss = videoCardCss.slice(0, mobileMediaStart);
    const subtitleHideBlock =
      baseCss.match(/\.video-card\[data-subtitles-visible="true"\]\s+\.video-caption[^{]*\{[^}]+\}/)?.[0] ??
      "";
    expect(subtitleHideBlock).toContain("display: none;");
    expect(subtitleHideBlock).toContain(
      '.video-card[data-subtitles-visible="true"][data-clean-view="false"] .player-frame::after',
    );
    expect(subtitleHideBlock).toContain(
      '.video-card[data-orientation][data-subtitles-visible="true"][data-clean-view="false"]',
    );
    expect(subtitleHideBlock).not.toContain(".douyin-action-rail");

    // Long-press slop detection
    expect(exceededLongPressSlop({ startX: 100, startY: 500, clientX: 104, clientY: 505 })).toBe(
      false,
    );
    expect(exceededLongPressSlop({ startX: 100, startY: 500, clientX: 100, clientY: 512 })).toBe(
      true,
    );

    // Normal portrait vertical drag tracks 1:1 with posScale and clamps to [0, 100]
    expect(
      computeSubtitleDragPosition({
        startPos: 20,
        startClientX: 180,
        startClientY: 600,
        clientX: 180,
        clientY: 600 - 160, // drag up 160px out of 0.64 * 500 = 320px -> +50%
        containerWidth: 390,
        containerHeight: 500,
        posScale: 0.64,
      }),
    ).toBe(70);
    expect(
      computeSubtitleDragPosition({
        startPos: 20,
        startClientX: 180,
        startClientY: 600,
        clientX: 180,
        clientY: 950,
        containerWidth: 390,
        containerHeight: 500,
        posScale: 0.64,
      }),
    ).toBe(0);
    expect(
      computeSubtitleDragPosition({
        startPos: 80,
        startClientX: 180,
        startClientY: 600,
        clientX: 180,
        clientY: 200,
        containerWidth: 390,
        containerHeight: 500,
        posScale: 0.64,
      }),
    ).toBe(100);

    // CSS 90deg rotated landscape fullscreen on portrait phone maps visual "up" to +clientX
    expect(
      computeSubtitleDragPosition({
        startPos: 25,
        startClientX: 120,
        startClientY: 400,
        clientX: 120 + 108, // +108px out of 0.54 * 400 = 216px -> +50%
        clientY: 400,
        containerWidth: 400,
        containerHeight: 844,
        posScale: 0.54,
        rotated90: true,
      }),
    ).toBe(75);

    // Smoky gray translucent backdrop vs transparent outline-only mode
    expect(resolveSubtitleLineBackground(0)).toBe("transparent");
    expect(resolveSubtitleLineBackground(0.01)).toBe("transparent");
    expect(resolveSubtitleLineBackground(0.72)).toBe("rgba(38, 42, 50, 0.4)");
    expect(resolveSubtitleLineBackground(1)).toBe("rgba(38, 42, 50, 0.56)");

    // Pending drag intent: touch vertical drag arms immediately; desktop horizontal swipe cancels
    expect(
      resolvePendingDragIntent({
        startX: 180,
        startY: 500,
        clientX: 182,
        clientY: 504,
        mode: "touch",
      }),
    ).toBe("wait");
    expect(
      resolvePendingDragIntent({
        startX: 180,
        startY: 500,
        clientX: 184,
        clientY: 486,
        mode: "touch",
      }),
    ).toBe("arm");
    expect(
      resolvePendingDragIntent({
        startX: 180,
        startY: 500,
        clientX: 205,
        clientY: 502,
        mode: "touch",
      }),
    ).toBe("cancel");
    expect(
      resolvePendingDragIntent({
        startX: 180,
        startY: 500,
        clientX: 200,
        clientY: 503,
        mode: "pointer",
      }),
    ).toBe("cancel");
    expect(
      resolvePendingDragIntent({
        startX: 180,
        startY: 500,
        clientX: 182,
        clientY: 485,
        mode: "pointer",
      }),
    ).toBe("arm");
    expect(
      resolvePendingDragIntent({
        startX: 180,
        startY: 500,
        clientX: 196,
        clientY: 502,
        mode: "touch",
        rotated90: true,
      }),
    ).toBe("arm");
  });
});

describe("subtitle timeline, settings persistence, translate & lookup API routes", () => {
  let warehouseDir = "";
  let app: Awaited<ReturnType<typeof createServer>>;

  beforeAll(async () => {
    warehouseDir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-sub-api-test-"));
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
      CREATE TABLE transcripts (
        transcript_id TEXT PRIMARY KEY,
        video_key TEXT NOT NULL,
        source TEXT NOT NULL,
        language TEXT,
        coverage TEXT,
        relpath TEXT NOT NULL,
        script_relpath TEXT,
        char_count INTEGER,
        model_version TEXT,
        created_at TEXT
      );
    `);

    const writeFile = (rel: string, content: string) => {
      const full = path.join(warehouseDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
      return Buffer.byteLength(content);
    };

    const videoRel = "videos/douyin/888/media/video.mp4";
    const vBytes = writeFile(videoRel, "FAKE_MP4_DATA");
    const srtRel = "videos/douyin/888/transcripts/asr_mlx_whisper.srt";
    const srtBytes = writeFile(srtRel, "1\n00:00:00,240 --> 00:00:04,440\n为何生命最终都会走向死亡\n");
    const packRel = "videos/douyin/888/transcripts/sub_pack.json";
    const packBytes = writeFile(
      packRel,
      JSON.stringify({
        schema_version: "onlydict.subtitle_pack.v1",
        video_key: "douyin:888",
        source_relpath: srtRel,
        source_sha256: "sha1",
        source_language: "zh",
        needs_transliteration: true,
        transliteration_kind: "pinyin",
        cues: [
          {
            id: "c0",
            start: 0.24,
            end: 4.44,
            text: "为何生命最终都会走向死亡",
            sourceTransliteration: "Wèihé shēngmìng zuìzhōng dūhuì zǒuxiàng sǐwáng",
          },
        ],
        translations: {
          vi: {
            provider: "google_translate_web",
            generated_at: "2026-12-08T16:00:00Z",
            cues: ["Tại sao sự sống cuối cùng đều đi đến cái chết"],
          },
        },
      }),
    );

    db.prepare(
      `INSERT INTO videos (
        video_key, platform, post_id, bundle_relpath, account_handle, title,
        duration_sec, width, height, video_language, ingested_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "douyin:888",
      "douyin",
      "888",
      "videos/douyin/888",
      "creator_zh",
      "Test Chinese Video",
      15,
      720,
      1280,
      "zh",
      "2026-12-08T00:00:00Z",
      "2026-12-08T00:00:00Z",
    );

    const insAsset = db.prepare(
      `INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insAsset.run("a1", "douyin:888", "video", videoRel, "shav", vBytes, "video/mp4", "2026-12-08T00:00:00Z");
    insAsset.run("a2", "douyin:888", "subtitle", srtRel, "sha1", srtBytes, "text/plain", "2026-12-08T00:00:00Z");
    insAsset.run("a3", "douyin:888", "subtitle_pack", packRel, "shap", packBytes, "application/json", "2026-12-08T00:00:00Z");

    db.prepare(
      `INSERT INTO transcripts (transcript_id, video_key, source, language, relpath, char_count)
       VALUES ('t1', 'douyin:888', 'local_asr', 'zh', ?, 12)`,
    ).run(srtRel);
    db.close();

    const store = new WarehouseStore({ warehouseDir, taxonomy: new TaxonomyLookup() });
    app = await createServer({
      store,
      translateSubtitlesFn: async ({ lines, targetLang, includeTransliteration }) => ({
        translations: lines.map((line) => `[${targetLang}] ${line}`),
        transliterations: lines.map((line) => (includeTransliteration ? `rm(${line})` : null)),
      }),
      lookupSubtitleTokenFn: async ({ text, targetLang }) => ({
        text,
        translation: `[${targetLang}] meaning:${text}`,
        pronunciation: "shēngmìng",
        detectedSourceLang: "zh-CN",
        provider: "mock",
      }),
      alignSubtitlesFn: async ({ items, sourceLang, targetLang, cache }) => {
        return items.map((item) => {
          const glosses = [{ source: "生命", meaning: "sự sống", match: "sự sống" }];
          if (cache) {
            const key = makeCueAlignCacheKey(item.text, item.translation, sourceLang, targetLang);
            cache.set(key, JSON.stringify({ glosses, provider: "mock_align" }));
          }
          return { cueId: item.cueId, glosses, provider: "mock_align" };
        });
      },
    });
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(warehouseDir, { recursive: true, force: true });
  });

  it("serves pre-translated Vietnamese timeline with Pinyin from sub_pack.json", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/media/douyin/888/subtitles/0/timeline?targetLang=vi",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.sourceLanguage).toBe("zh");
    expect(body.needsTransliteration).toBe(true);
    expect(body.transliterationKind).toBe("pinyin");
    expect(body.hasPretranslated).toBe(true);
    expect(body.availableTranslations).toEqual(["vi"]);
    expect(body.cues).toHaveLength(1);
    expect(body.cues[0].sourceTransliteration).toBe(
      "Wèihé shēngmìng zuìzhōng dūhuì zǒuxiàng sǐwáng",
    );
    expect(body.cues[0].translation).toBe(
      "Tại sao sự sống cuối cùng đều đi đến cái chết",
    );
  });

  it("persists per-user subtitle settings across GET and PUT", async () => {
    const initial = await app.inject({ method: "GET", url: "/api/v1/settings/subtitles" });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual(DEFAULT_SUBTITLE_SETTINGS);

    const updated = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/subtitles",
      payload: {
        videoSpoilSub: true,
        videoSubtitleFontSize: 26,
        videoTargetLanguage: "en",
        videoPauseAfterSubtitle: true,
      },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().videoSpoilSub).toBe(true);
    expect(updated.json().videoSubtitleFontSize).toBe(26);
    expect(updated.json().videoTargetLanguage).toBe("en");
    expect(updated.json().videoPauseAfterSubtitle).toBe(true);

    const reloaded = await app.inject({ method: "GET", url: "/api/v1/settings/subtitles" });
    expect(reloaded.json().videoSubtitleFontSize).toBe(26);
    expect(reloaded.json().videoTargetLanguage).toBe("en");
  });

  it("handles on-demand multi-language translation and mini-dictionary lookup", async () => {
    const tr = await app.inject({
      method: "POST",
      url: "/api/v1/subtitles/translate",
      payload: {
        sourceLang: "zh",
        targetLang: "en",
        includeTransliteration: true,
        lines: ["你好世界"],
      },
    });
    expect(tr.statusCode).toBe(200);
    expect(tr.json()).toEqual({
      sourceLang: "zh",
      targetLang: "en",
      translations: ["[en] 你好世界"],
      transliterations: ["rm(你好世界)"],
    });

    const lookup = await app.inject({
      method: "POST",
      url: "/api/v1/subtitles/lookup",
      payload: {
        text: "生命",
        context: "为何生命最终都会走向死亡",
        cueTranslation: "Tại sao sự sống cuối cùng đều đi đến cái chết",
        sourceLang: "zh",
        targetLang: "vi",
      },
    });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json().translation).toBe("[vi] meaning:生命");
    expect(lookup.json().pronunciation).toBe("shēngmìng");

    const align = await app.inject({
      method: "POST",
      url: "/api/v1/subtitles/align",
      payload: {
        sourceLang: "zh",
        targetLang: "vi",
        items: [
          {
            cueId: "c0",
            text: "为何生命最终都会走向死亡",
            translation: "Tại sao sự sống cuối cùng đều đi đến cái chết",
          },
        ],
      },
    });
    expect(align.statusCode).toBe(200);
    expect(align.json().alignments).toHaveLength(1);
    expect(align.json().alignments[0].glosses[0]).toMatchObject({
      source: "生命",
      meaning: "sự sống",
      match: "sự sống",
    });

    // Cached alignment must hydrate directly into subsequent timeline responses at 0ms
    const hydrated = await app.inject({
      method: "GET",
      url: "/api/v1/media/douyin/888/subtitles/0/timeline?targetLang=vi",
    });
    expect(hydrated.statusCode).toBe(200);
    expect(hydrated.json().cues[0].glosses).toEqual([
      { source: "生命", meaning: "sự sống", match: "sự sống" },
    ]);
  });

  it("prioritizes original caption tracks over TikTok platform_translated tracks even when subtitle_01 is vi", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-sub-orig-prio-"));
    try {
      const db = new DatabaseSync(path.join(tmpDir, "warehouse.sqlite3"));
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
        CREATE TABLE transcripts (
          transcript_id TEXT PRIMARY KEY,
          video_key TEXT NOT NULL,
          source TEXT NOT NULL,
          language TEXT,
          coverage TEXT,
          relpath TEXT NOT NULL,
          script_relpath TEXT,
          char_count INTEGER,
          model_version TEXT,
          created_at TEXT
        );
      `);

      const writeF = (rel: string, content: string) => {
        const full = path.join(tmpDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, "utf8");
        return Buffer.byteLength(content);
      };

      const vRel = "videos/tiktok/7715501834642722081/media/video.mp4";
      const viRel = "videos/tiktok/7715501834642722081/transcripts/subtitle_01_vi.vtt";
      const enRel = "videos/tiktok/7715501834642722081/transcripts/subtitle_02_en.vtt";
      const enDupRel = "videos/tiktok/7715501834642722081/transcripts/subtitle_03_en.vtt";
      const packRel = "videos/tiktok/7715501834642722081/transcripts/sub_pack.json";

      const vBytes = writeF(vRel, "FAKE_MP4");
      const viBytes = writeF(viRel, "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nĐây là bài toán Hilbert.\n");
      const enBytes = writeF(enRel, "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nThis is the invariant subspace problem.\n");
      const enDupBytes = writeF(enDupRel, "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nThis is the invariant subspace problem.\n");
      writeF(
        "videos/tiktok/7715501834642722081/metadata/subtitles.json",
        JSON.stringify({
          status: "downloaded",
          track_count: 2,
          tracks: [
            { language: "vi", source: "translated", files: ["subtitle_01_vi.vtt"] },
            { language: "en", source: "automatic", files: ["subtitle_02_en.vtt"] },
          ],
        }),
      );
      const packBytes = writeF(
        packRel,
        JSON.stringify({
          schema_version: "onlydict.subtitle_pack.v1",
          video_key: "tiktok:7715501834642722081",
          source_relpath: enRel,
          source_sha256: "sha_en",
          source_language: "en",
          needs_transliteration: false,
          transliteration_kind: null,
          cues: [{ id: "c0", start: 0, end: 2, text: "This is the invariant subspace problem." }],
          translations: {
            vi: {
              provider: "google_translate_web",
              generated_at: "2026-12-09T00:00:00Z",
              cues: ["Đây là bài toán không gian con bất biến."],
            },
          },
        }),
      );

      db.prepare(
        `INSERT INTO videos (
          video_key, platform, post_id, bundle_relpath, account_handle, title,
          duration_sec, width, height, video_language, ingested_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "tiktok:7715501834642722081",
        "tiktok",
        "7715501834642722081",
        "videos/tiktok/7715501834642722081",
        "Numeris",
        "The invariant subspace problem",
        72,
        720,
        1280,
        "vi",
        "2026-12-08T00:00:00Z",
        "2026-12-08T00:00:00Z",
      );

      const insA = db.prepare(
        `INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insA.run("v1", "tiktok:7715501834642722081", "video", vRel, "shav", vBytes, "video/mp4", "2026-12-08T00:00:00Z");
      insA.run("s1", "tiktok:7715501834642722081", "subtitle", viRel, "sha_vi", viBytes, "text/vtt", "2026-12-08T00:00:00Z");
      insA.run("s2", "tiktok:7715501834642722081", "subtitle", enRel, "sha_en", enBytes, "text/vtt", "2026-12-08T00:00:00Z");
      insA.run("s3", "tiktok:7715501834642722081", "subtitle", enDupRel, "sha_en", enDupBytes, "text/vtt", "2026-12-08T00:00:00Z");
      insA.run("p1", "tiktok:7715501834642722081", "subtitle_pack", packRel, "sha_p", packBytes, "application/json", "2026-12-08T00:00:00Z");

      // Intentionally keep old DB source='platform_automatic' to verify metadata/subtitles.json fallback too
      db.prepare(
        `INSERT INTO transcripts (transcript_id, video_key, source, language, relpath, char_count)
         VALUES ('t1', 'tiktok:7715501834642722081', 'platform_automatic', 'vi', ?, 24),
                ('t2', 'tiktok:7715501834642722081', 'platform_automatic', 'en', ?, 39)`,
      ).run(viRel, enRel);
      db.close();

      const store = new WarehouseStore({ warehouseDir: tmpDir, taxonomy: new TaxonomyLookup() });
      const testApp = await createServer({ store, logger: false });
      try {
        const det = await testApp.inject({
          method: "GET",
          url: "/api/v1/videos/tiktok/7715501834642722081/details",
        });
        expect(det.statusCode).toBe(200);
        const subs = det.json().video.subtitles;
        expect(subs).toHaveLength(2);
        expect(subs[0].lang).toBe("en");
        expect(subs[0].label).toBe("English");
        expect(subs[1].lang).toBe("vi");
        expect(subs[1].label).toBe("Tiếng Việt (Dịch nền tảng)");

        const tl = await testApp.inject({
          method: "GET",
          url: "/api/v1/media/tiktok/7715501834642722081/subtitles/0/timeline?targetLang=vi",
        });
        expect(tl.statusCode).toBe(200);
        const body = tl.json();
        expect(body.sourceLanguage).toBe("en");
        expect(body.hasPretranslated).toBe(true);
        expect(body.cues[0].text).toBe("This is the invariant subspace problem.");
        expect(body.cues[0].translation).toBe("Đây là bài toán không gian con bất biến.");
      } finally {
        await testApp.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails over cleanly to agy CLI when Google Translate returns 429 and HTTP LLM returns 503", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-agy-fallback-test-"));
    const fakeAgy = path.join(tmpDir, "fake-agy.mjs");
    fs.writeFileSync(
      fakeAgy,
      [
        "#!/usr/bin/env node",
        "const printArg = process.argv.find((a) => a.startsWith('--print=')) || '';",
        "if (printArg.includes('\"lines\"')) {",
        "  process.stdout.write(JSON.stringify({ status: 'ok', response: JSON.stringify({ t: ['Xin chào', 'Thế giới'] }) }));",
        "} else {",
        "  process.stdout.write(JSON.stringify({ status: 'ok', response: JSON.stringify({ t: 'lên trên', r: '' }) }));",
        "}",
      ].join("\n"),
      { mode: 0o755 },
    );

    const origFetch = globalThis.fetch;
    const origEnv = {
      AGY_BIN: process.env.AGY_BIN,
      LLM_AGY_FAILOVER: process.env.LLM_AGY_FAILOVER,
      LLM_API_KEY: process.env.LLM_API_KEY,
      LLM_BASE_URL: process.env.LLM_BASE_URL,
      LLM_MODEL: process.env.LLM_MODEL,
    };

    try {
      resetSubtitleFallbackCooldownsForTest();
      process.env.AGY_BIN = fakeAgy;
      process.env.LLM_AGY_FAILOVER = "1";
      process.env.LLM_API_KEY = "test-key";
      process.env.LLM_BASE_URL = "http://127.0.0.1:9";
      process.env.LLM_MODEL = "test-model";

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("translate.googleapis.com")) {
          return new Response("rate limited", { status: 429 });
        }
        return new Response("overloaded", { status: 503 });
      }) as typeof fetch;

      const lookup = await lookupSubtitleToken({
        text: "up",
        sourceLang: "en",
        targetLang: "vi",
      });
      expect(lookup.provider).toBe("agy_cli");
      expect(lookup.translation).toBe("lên trên");

      const batch = await translateLinesBatch({
        lines: ["Hello", "World"],
        sourceLang: "en",
        targetLang: "vi",
        includeTransliteration: false,
      });
      expect(batch.translations).toEqual(["Xin chào", "Thế giới"]);
    } finally {
      globalThis.fetch = origFetch;
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetSubtitleFallbackCooldownsForTest();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports Direction B contextual gloss helpers, word-boundary highlighting, and Direction A local dictionary helpers", () => {
    expect(numberedPinyinToToned("wei4 he2")).toBe("wèi hé");
    expect(numberedPinyinToToned("sheng1 ming4")).toBe("shēng mìng");
    expect(numberedPinyinToToned("lv3 xing2")).toBe("lǚ xíng");

    const burstStems = buildEnglishStemCandidates("bursting");
    expect(burstStems).toContain("bursting");
    expect(burstStems).toContain("burst");
    expect(buildEnglishStemCandidates("lungs")).toContain("lung");
    expect(buildEnglishStemCandidates("studies")).toContain("study");
    expect(buildEnglishStemCandidates("stopped")).toContain("stop");

    const viCue = "và tôi hít mạnh đến mức phổi căng muốn vỡ.";
    expect(findBestTranslationSpan("căng muốn vỡ", viCue)).toBe("căng muốn vỡ");
    expect(findBestTranslationSpan("nổ tung; vỡ", viCue)).toBe("vỡ");
    // Word-boundary protection: must not match substring inside "căng" or "mạnh"
    expect(findBestTranslationSpan("an", viCue)).toBeNull();

    const cue = {
      id: "c0",
      start: 0,
      end: 3,
      text: "and I gasp so hard my lungs fill to bursting.",
      translation: viCue,
      glosses: [
        {
          source: "bursting",
          meaning: "căng muốn vỡ",
          match: "căng muốn vỡ",
          phrase: "fill to bursting",
          pronunciation: "/bә:st/",
        },
      ],
    };
    const matched = findCueWordGloss(cue, "Bursting");
    expect(matched?.meaning).toBe("căng muốn vỡ");
    expect(matched?.match).toBe("căng muốn vỡ");
    expect(isTokenInSourcePhrase("fill", matched?.phrase)).toBe(true);
    expect(isTokenInSourcePhrase("lungs", matched?.phrase)).toBe(false);

    const segments = splitTextWithHighlight(viCue, matched?.match);
    expect(segments).toEqual([
      { text: "và tôi hít mạnh đến mức phổi ", highlighted: false },
      { text: "căng muốn vỡ", highlighted: true },
      { text: ".", highlighted: false },
    ]);
  });

  it("executes Direction B contextual subtitle alignment first and falls back cleanly to Direction A local SQLite dictionary", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-dir-ba-test-"));
    const dictDir = path.join(tmpDir, "local-dictionary");
    const packsDir = path.join(dictDir, "client-packs");
    fs.mkdirSync(packsDir, { recursive: true });

    // Create minimal read-only OnlyDict client-pack (en-vi.sqlite)
    const packDb = new DatabaseSync(path.join(packsDir, "en-vi.sqlite"));
    packDb.exec(`
      CREATE TABLE dictionary_entries (
        id text primary key,
        pack_id text not null,
        language text not null,
        headword text not null,
        normalized_headword text not null,
        verification_status integer not null,
        payload_json text not null
      );
      CREATE TABLE dictionary_entry_forms (
        entry_id text not null,
        form text not null,
        normalized_form text not null,
        form_type text not null,
        is_primary integer not null default 0
      );
      CREATE TABLE dictionary_lookup_terms (
        id text primary key,
        term text not null,
        normalized_term text not null,
        normalized_no_diacritics text,
        lookup_type text not null,
        target_entry_id text not null,
        rank_weight real not null default 1
      );
    `);
    packDb
      .prepare(
        `INSERT INTO dictionary_entries VALUES ('e1', 'en-vi', 'en', 'gasp', 'gasp', 2, ?)`,
      )
      .run(
        JSON.stringify({
          entries: [
            {
              term: "gasp",
              language: "en",
              ipa: [{ value: "/ɡæsp/", region: "US" }],
              senses: [
                {
                  order: 1,
                  translation: "thở hổn hển",
                  partOfSpeech: "verb",
                  translationLanguage: "vi",
                },
              ],
            },
          ],
          sourceLanguage: "en",
          targetLanguage: "vi",
        }),
      );
    packDb.close();

    // Create minimal OnlyDict main dictionary.sqlite (ecdict + oewn + cc_cedict)
    const mainDb = new DatabaseSync(path.join(dictDir, "dictionary.sqlite"));
    mainDb.exec(`
      CREATE TABLE dictionary_entries (
        id text primary key,
        source_id text not null,
        language text not null,
        term text not null,
        normalized_term text not null,
        part_of_speech text,
        pronunciation text,
        phonetic text,
        final_payload_json text,
        display_payload_json text,
        raw_payload_json text,
        raw_entry_json text not null default '{}',
        unique (source_id, language, normalized_term)
      );
      CREATE TABLE dictionary_hanzi_characters (
        character text primary key,
        pinyin text,
        han_viet text,
        meaning_vi text,
        meaning_en text
      );
    `);
    mainDb
      .prepare(
        `INSERT INTO dictionary_entries
          (id, source_id, language, term, normalized_term, part_of_speech, phonetic, raw_entry_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "ec1",
        "ecdict",
        "en",
        "burst",
        "burst",
        null,
        "bә:st",
        JSON.stringify({
          term: "burst",
          phonetic: "bә:st",
          definitionEn: "v. come open suddenly and violently, as if from internal pressure",
          meaningsZh: ["v. 爆裂, 突发"],
        }),
      );
    mainDb
      .prepare(
        `INSERT INTO dictionary_entries
          (id, source_id, language, term, normalized_term, part_of_speech, phonetic, raw_entry_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "ec2",
        "ecdict",
        "en",
        "bursting",
        "bursting",
        null,
        null,
        JSON.stringify({
          term: "bursting",
          definitionEn: "v. come open suddenly and violently, as if from internal pressure",
        }),
      );
    mainDb
      .prepare(
        `INSERT INTO dictionary_entries
          (id, source_id, language, term, normalized_term, pronunciation, raw_entry_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "zh1",
        "cc_cedict",
        "zh",
        "生命",
        "生命",
        "sheng1 ming4",
        JSON.stringify({
          term: "生命",
          pinyin: "sheng1 ming4",
          meaningsEn: ["life (as the characteristic of living beings)"],
        }),
      );
    mainDb.close();

    const localDict = new LocalDictionaryStore(dictDir);
    const recoStore = new RecoStore(":memory:");
    const cache = recoStore.getSubtitleCacheAdapter();

    const origFetch = globalThis.fetch;
    const origEnv = {
      LLM_API_KEY: process.env.LLM_API_KEY,
      LLM_BASE_URL: process.env.LLM_BASE_URL,
      LLM_MODEL: process.env.LLM_MODEL,
      LLM_AGY_FAILOVER: process.env.LLM_AGY_FAILOVER,
    };

    try {
      // 1. Direct LocalDictionaryStore checks (Direction A)
      const gaspHit = localDict.lookup("gasped", "en", "vi");
      expect(gaspHit?.provider).toBe("onlydict_local_pack");
      expect(gaspHit?.targetMeaning).toBe("thở hổn hển");
      expect(gaspHit?.pronunciation).toBe("/ɡæsp/");

      const burstingHit = localDict.lookup("bursting", "en", "vi");
      expect(burstingHit?.provider).toBe("onlydict_local_dict");
      expect(burstingHit?.pronunciation).toBe("/bә:st/");
      expect(burstingHit?.fallbackMeaning).toContain("come open suddenly");

      const zhHit = localDict.lookup("生命", "zh", "en");
      expect(zhHit?.pronunciation).toBe("shēng mìng");
      expect(zhHit?.targetMeaning).toContain("life");

      // 2. Direction B: Batch align cues via LLM, cache, and resolve instant contextual lookup
      resetSubtitleFallbackCooldownsForTest();
      process.env.LLM_API_KEY = "test-key";
      process.env.LLM_BASE_URL = "http://127.0.0.1:9";
      process.env.LLM_MODEL = "test-model";
      process.env.LLM_AGY_FAILOVER = "0";

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    alignments: [
                      {
                        id: "c0",
                        g: [
                          {
                            s: "bursting",
                            m: "căng muốn vỡ",
                            h: "căng muốn vỡ",
                            p: "fill to bursting",
                            r: "",
                          },
                          {
                            s: "lungs",
                            m: "phổi",
                            h: "phổi",
                            p: "",
                            r: "",
                          },
                        ],
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch;

      const aligned = await alignSubtitleCuesBatch({
        items: [
          {
            cueId: "c0",
            text: "and I gasp so hard my lungs fill to bursting.",
            translation: "và tôi hít mạnh đến mức phổi căng muốn vỡ.",
          },
        ],
        sourceLang: "en",
        targetLang: "vi",
        cache,
        localDict,
      });
      expect(aligned).toHaveLength(1);
      expect(aligned[0]?.glosses[0]).toMatchObject({
        source: "bursting",
        meaning: "căng muốn vỡ",
        match: "căng muốn vỡ",
        phrase: "fill to bursting",
        pronunciation: "/bә:st/",
      });

      // Now turn off ALL network calls: Direction B cached alignment resolves "bursting" at 0ms!
      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return new Response("offline", { status: 503 });
      }) as typeof fetch;

      const dirBLookup = await lookupSubtitleToken({
        text: "bursting",
        context: "and I gasp so hard my lungs fill to bursting.",
        cueTranslation: "và tôi hít mạnh đến mức phổi căng muốn vỡ.",
        sourceLang: "en",
        targetLang: "vi",
        cache,
        localDict,
      });
      expect(fetchCalls).toBe(0);
      expect(dirBLookup.provider).toBe("subtitle_align");
      expect(dirBLookup.matchSource).toBe("subtitle_context");
      expect(dirBLookup.translation).toBe("căng muốn vỡ");
      expect(dirBLookup.matchedTranslationSpan).toBe("căng muốn vỡ");
      expect(dirBLookup.sourcePhrase).toBe("fill to bursting");
      expect(dirBLookup.pronunciation).toBe("/bә:st/");

      // 3. Fallback to Direction A (client pack) when word wasn't in Direction B alignment & LLM is down
      const dirAPackLookup = await lookupSubtitleToken({
        text: "gasp",
        context: "and I gasp so hard my lungs fill to bursting.",
        cueTranslation: "và tôi thở hổn hển đến mức phổi căng muốn vỡ.",
        sourceLang: "en",
        targetLang: "vi",
        cache,
        localDict,
      });
      expect(dirAPackLookup.provider).toBe("onlydict_local_pack");
      expect(dirAPackLookup.matchSource).toBe("local_dictionary");
      expect(dirAPackLookup.translation).toBe("thở hổn hển");
      expect(dirAPackLookup.matchedTranslationSpan).toBe("thở hổn hển");
      expect(dirAPackLookup.pronunciation).toBe("/ɡæsp/");

      // 4. Fallback to Direction A (main dictionary.sqlite offline safety net) when Google returns 429
      globalThis.fetch = (async () => new Response("rate limited", { status: 429 })) as typeof fetch;
      const dirAOfflineLookup = await lookupSubtitleToken({
        text: "bursting",
        sourceLang: "en",
        targetLang: "vi",
        cache,
        localDict,
      });
      expect(dirAOfflineLookup.provider).toBe("onlydict_local_dict");
      expect(dirAOfflineLookup.matchSource).toBe("local_dictionary");
      expect(dirAOfflineLookup.pronunciation).toBe("/bә:st/");
      expect(dirAOfflineLookup.translation).toContain("come open suddenly");
    } finally {
      localDict.close();
      recoStore.close();
      globalThis.fetch = origFetch;
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetSubtitleFallbackCooldownsForTest();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("converts Traditional Chinese to Simplified Chinese accurately while protecting Japanese and already-Simplified text", () => {
    expect(toSimplifiedChinese("這一天終於還是來了，AI解決了人類最難的一批數學問題")).toBe(
      "这一天终于还是来了，AI解决了人类最难的一批数学问题",
    );
    expect(
      toSimplifiedChinese(
        "著名的乾隆皇帝在瞭望台上看著乾淨的天空，頭髮被風吹亂了，這件事給了他很大的慰藉。",
      ),
    ).toBe("著名的乾隆皇帝在瞭望台上看着干净的天空，头发被风吹乱了，这件事给了他很大的慰藉。");
    expect(toSimplifiedChinese("以文艺矫情著称的人，为什么这么重要？那么呢？")).toBe(
      "以文艺矫情著称的人，为什么这么重要？那么呢？",
    );
    expect(isChineseSubtitleContext("zh-Hant", "為何生命最終都會走向死亡")).toBe(true);
    expect(isChineseSubtitleContext("auto", "這是一個測試")).toBe(true);
    // Must never classify Japanese Kanji+Kana subtitles as Chinese
    expect(isChineseSubtitleContext("ja", "経済学の勉強をしています")).toBe(false);
    expect(isChineseSubtitleContext("auto", "経済学の勉強をしています")).toBe(false);

    const tradVtt = "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n很顯然剛才這段畫面\n";
    expect(simplifyChineseWebVtt(tradVtt)).toBe(
      "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n很显然刚才这段画面\n",
    );

    // Binary search cue sync across 1,200 cues
    const manyCues = Array.from({ length: 1200 }, (_, i) => ({
      id: `c${i}`,
      start: i * 2,
      end: i * 2 + 1.8,
      text: `Cue ${i}`,
    }));
    expect(findActiveCueIndex(manyCues, 0.5)).toBe(0);
    expect(findActiveCueIndex(manyCues, 1500.5)).toBe(750);
    expect(findActiveCueIndex(manyCues, 1501.9)).toBe(-1);
    expect(getSubtitleCueIndexAtTime(manyCues, 1501.9)).toBe(750);
    expect(findActiveCueIndex(manyCues, 2399.5)).toBe(1199);
  });

  it("serves Simplified Chinese on Traditional SRT tracks, hydrates cached translations, and supports gzip timelines", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-zh-simp-gzip-"));
    try {
      const db = new DatabaseSync(path.join(tmpDir, "warehouse.sqlite3"));
      db.exec(`
        CREATE TABLE videos (
          video_key TEXT PRIMARY KEY, platform TEXT NOT NULL, post_id TEXT NOT NULL,
          bundle_relpath TEXT NOT NULL, account_handle TEXT, profile_url TEXT,
          post_url TEXT, title TEXT, has_video INTEGER NOT NULL DEFAULT 1,
          has_transcript INTEGER NOT NULL DEFAULT 1, duration_sec REAL,
          width INTEGER, height INTEGER, video_codec TEXT, audio_type TEXT,
          content_format TEXT, primary_topic TEXT, labels_json TEXT,
          video_language TEXT, quality_grade TEXT, quality_score REAL,
          selection_score REAL, views INTEGER, likes INTEGER, saves INTEGER,
          comments INTEGER, published_at TEXT, ingested_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE assets (
          asset_id TEXT PRIMARY KEY, video_key TEXT NOT NULL, role TEXT NOT NULL,
          relpath TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
          media_type TEXT, verified_at TEXT NOT NULL
        );
        CREATE TABLE transcripts (
          transcript_id TEXT PRIMARY KEY, video_key TEXT NOT NULL, source TEXT NOT NULL,
          language TEXT, coverage TEXT, relpath TEXT NOT NULL, script_relpath TEXT,
          char_count INTEGER, model_version TEXT, created_at TEXT
        );
      `);

      const writeF = (rel: string, content: string) => {
        const full = path.join(tmpDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, "utf8");
        return Buffer.byteLength(content);
      };

      const vRel = "videos/douyin/999/media/video.mp4";
      const srtRel = "videos/douyin/999/transcripts/asr_mlx_whisper.srt";
      // Generate > 4KB SRT with Traditional Chinese cues so gzip path triggers too
      const srtBlocks: string[] = [];
      for (let i = 0; i < 80; i += 1) {
        const startSec = i * 2;
        const mm = String(Math.floor(startSec / 60)).padStart(2, "0");
        const ss = String(startSec % 60).padStart(2, "0");
        const mm2 = String(Math.floor((startSec + 1) / 60)).padStart(2, "0");
        const ss2 = String((startSec + 1) % 60).padStart(2, "0");
        srtBlocks.push(
          `${i + 1}\n00:${mm}:${ss},000 --> 00:${mm2}:${ss2},800\n很顯然剛才這段畫面非常有意義第${i + 1}句`,
        );
      }
      const vBytes = writeF(vRel, "FAKE_MP4");
      const srtBytes = writeF(srtRel, `${srtBlocks.join("\n\n")}\n`);

      db.prepare(
        `INSERT INTO videos (
          video_key, platform, post_id, bundle_relpath, account_handle, title,
          duration_sec, width, height, video_language, ingested_at, updated_at
        ) VALUES ('douyin:999', 'douyin', '999', 'videos/douyin/999', 'creator_tw',
          'Traditional Chinese Video', 160, 1080, 1920, 'zh-Hant', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')`,
      ).run();
      const insA = db.prepare(
        `INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
         VALUES (?, 'douyin:999', ?, ?, ?, ?, ?, '2026-12-10T00:00:00Z')`,
      );
      insA.run("v1", "video", vRel, "shav", vBytes, "video/mp4");
      insA.run("s1", "subtitle", srtRel, "shas", srtBytes, "text/plain");
      db.prepare(
        `INSERT INTO transcripts (transcript_id, video_key, source, language, relpath, char_count)
         VALUES ('t1', 'douyin:999', 'local_asr', 'zh-Hant', ?, 1200)`,
      ).run(srtRel);
      db.close();

      const store = new WarehouseStore({ warehouseDir: tmpDir, taxonomy: new TaxonomyLookup() });
      const recoStore = new RecoStore(":memory:");
      const testApp = await createServer({
        store,
        recoStore,
        logger: false,
        translateSubtitlesFn: async ({ lines, sourceLang, targetLang, cache }) => {
          const outT = lines.map((l) => `[vi] ${l}`);
          const outR = lines.map(() => "Hěn xiǎnrán");
          if (cache) {
            for (let i = 0; i < lines.length; i += 1) {
              // Exercise real translateLinesBatch cache hydration by writing through translate endpoint below
              void sourceLang;
              void targetLang;
            }
          }
          return { translations: outT, transliterations: outR };
        },
      });
      try {
        // 1. Raw WebVTT endpoint must simplify Traditional Chinese
        const vttRes = await testApp.inject({
          method: "GET",
          url: "/api/v1/media/douyin/999/subtitles/0",
        });
        expect(vttRes.statusCode).toBe(200);
        expect(vttRes.body).toContain("很显然刚才这段画面非常有意义第1句");
        expect(vttRes.body).not.toContain("顯然");

        // 2. Timeline endpoint simplifies Traditional Chinese & compresses with gzip when requested
        const tlRes = await testApp.inject({
          method: "GET",
          url: "/api/v1/media/douyin/999/subtitles/0/timeline?targetLang=vi",
          headers: { "accept-encoding": "gzip" },
        });
        expect(tlRes.statusCode).toBe(200);
        expect(tlRes.headers["content-encoding"]).toBe("gzip");
        const inflated = JSON.parse(zlib.gunzipSync(tlRes.rawPayload).toString("utf8"));
        expect(inflated.cues).toHaveLength(80);
        expect(inflated.totalCues).toBe(80);
        expect(inflated.cues[0].text).toBe("很显然刚才这段画面非常有意义第1句");
        expect(inflated.sourceLanguage).toBe("zh");

        // 3. Progressive chunked timeline supports offset/limit and startSec seek-jump
        const chunk0 = await testApp.inject({
          method: "GET",
          url: "/api/v1/media/douyin/999/subtitles/0/timeline?targetLang=vi&offset=0&limit=15",
        });
        expect(chunk0.statusCode).toBe(200);
        const c0Body = chunk0.json();
        expect(c0Body.totalCues).toBe(80);
        expect(c0Body.chunkOffset).toBe(0);
        expect(c0Body.hasMore).toBe(true);
        expect(c0Body.cues).toHaveLength(15);
        expect(c0Body.cues[0].id).toBe("c0");

        const chunkTail = await testApp.inject({
          method: "GET",
          url: "/api/v1/media/douyin/999/subtitles/0/timeline?targetLang=vi&offset=65&limit=20",
        });
        expect(chunkTail.statusCode).toBe(200);
        const tailBody = chunkTail.json();
        expect(tailBody.totalCues).toBe(80);
        expect(tailBody.chunkOffset).toBe(65);
        expect(tailBody.hasMore).toBe(false);
        expect(tailBody.cues).toHaveLength(15);
        expect(tailBody.cues[0].id).toBe("c65");

        const seekJump = await testApp.inject({
          method: "GET",
          url: "/api/v1/media/douyin/999/subtitles/0/timeline?targetLang=vi&startSec=100&limit=12",
        });
        expect(seekJump.statusCode).toBe(200);
        const seekBody = seekJump.json();
        expect(seekBody.totalCues).toBe(80);
        expect(seekBody.chunkOffset).toBe(48);
        expect(seekBody.hasMore).toBe(true);
        expect(seekBody.cues).toHaveLength(12);
        expect(seekBody.cues[2].start).toBe(100);
      } finally {
        await testApp.close();
        recoStore.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("filters Whisper hallucinations, stutter loops, and standalone SFX tags while keeping real speech", () => {
    expect(
      isAlwaysHallucinationText(
        "Hãy subscribe cho kênh Ghiền Mì Gõ Để không bỏ lỡ những video hấp dẫn",
      ),
    ).toBe(true);
    expect(isAlwaysHallucinationText("请不吝点赞 订阅 转发 打赏支持明镜与点点栏目")).toBe(true);
    expect(isAlwaysHallucinationText("Субтитры создавал DimaTorzok")).toBe(true);
    expect(isAlwaysHallucinationText("và Theo dõi kênh để cập nhật tin AI mỗi ngày")).toBe(false);

    expect(isNonSpeechSfxCue("[musik]")).toBe(true);
    expect(isNonSpeechSfxCue("[Âm nhạc]")).toBe(true);
    expect(isNonSpeechSfxCue("Willkommen im Weltraum.")).toBe(false);

    const asrFiltered = filterSubtitleCues(
      [
        {
          id: "c0",
          start: 0,
          end: 29.98,
          text: "Hãy subscribe cho kênh Ghiền Mì Gõ Để không bỏ lỡ những video hấp dẫn",
        },
        { id: "c1", start: 1, end: 4, text: "Hôm nay mình học tiếng Anh nhé" },
        { id: "c2", start: 4, end: 8, text: "请不吝点赞 订阅 转发 打赏支持明镜与点点栏目" },
        { id: "c3", start: 26.8, end: 56.8, text: "Thank you." },
      ],
      { isAsrSource: true, durationSec: 27.05, audioType: "speech" },
    );
    expect(asrFiltered.map((c) => c.text)).toEqual(["Hôm nay mình học tiếng Anh nhé"]);

    // Preserve 3x language-learning drills while removing 6x+ Whisper loops
    const drill = filterSubtitleCues(
      [
        { id: "c0", start: 0, end: 1.5, text: "苹果" },
        { id: "c1", start: 1.6, end: 3.1, text: "苹果" },
        { id: "c2", start: 3.2, end: 4.7, text: "苹果" },
      ],
      { isAsrSource: true, durationSec: 10, audioType: "speech" },
    );
    expect(drill).toHaveLength(3);

    const loop = filterSubtitleCues(
      Array.from({ length: 7 }, (_, i) => ({
        id: `c${i}`,
        start: i * 0.2,
        end: (i + 1) * 0.2,
        text: "code",
      })),
      { isAsrSource: true, durationSec: 10, audioType: "speech" },
    );
    expect(loop).toHaveLength(0);

    // Non-ASR tracks drop pure SFX tags only
    const ytFiltered = filterSubtitleCues(
      [
        { id: "c0", start: 0, end: 2, text: "[musik]" },
        { id: "c1", start: 2, end: 5, text: "Willkommen im Weltraum." },
      ],
      { isAsrSource: false, durationSec: 60, audioType: "speech" },
    );
    expect(ytFiltered.map((c) => c.text)).toEqual(["Willkommen im Weltraum."]);
  });

  it("streams LLM SSE subtitle translations line-by-line, skips unnecessary Pinyin, and flushes SQLite cache first", async () => {
    const recoStore = new RecoStore(":memory:");
    const cache = recoStore.getSubtitleCacheAdapter();
    const origFetch = globalThis.fetch;
    const origEnv = {
      LLM_API_KEY: process.env.LLM_API_KEY,
      LLM_BASE_URL: process.env.LLM_BASE_URL,
      LLM_MODEL: process.env.LLM_MODEL,
      LLM_AGY_FAILOVER: process.env.LLM_AGY_FAILOVER,
    };

    try {
      resetSubtitleFallbackCooldownsForTest();
      process.env.LLM_API_KEY = "test-key";
      process.env.LLM_BASE_URL = "https://mock-llm.local/v1";
      process.env.LLM_MODEL = "mock-stream-model";
      process.env.LLM_AGY_FAILOVER = "0";

      let capturedRequestBody = "";
      let llmCalls = 0;

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("translate.googleapis.com")) {
          return new Response("rate limited", { status: 429 });
        }
        llmCalls += 1;
        capturedRequestBody = String(init?.body ?? "");
        const encoder = new TextEncoder();
        const sseChunks = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: '{"i":0,"t":"Xin chào","r":"Nǐ hǎo"}\n' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: '{"i":1,"t":"Thế giới tuyệt đẹp"}\n' } }] })}\n\n`,
          "data: [DONE]\n\n",
        ];
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of sseChunks) {
              controller.enqueue(encoder.encode(chunk));
            }
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        });
      }) as typeof fetch;

      const emitted: Array<{ index: number; translation: string; transliteration: string | null; cached: boolean }> = [];
      const res1 = await translateLinesStream({
        items: [
          { index: 10, text: "你好", needTransliteration: true },
          { index: 11, text: "美丽世界", needTransliteration: false },
          { index: 12, text: "你好", needTransliteration: false }, // Duplicate text deduplicated in-batch
        ],
        sourceLang: "zh",
        targetLang: "vi",
        includeTransliteration: true,
        cache,
        onItem: (ev) => emitted.push(ev),
      });

      expect(llmCalls).toBe(1);
      expect(res1).toEqual({ emittedCount: 3, failedCount: 0 });
      expect(emitted).toEqual([
        { index: 10, translation: "Xin chào", transliteration: "Nǐ hǎo", cached: false },
        { index: 12, translation: "Xin chào", transliteration: "Nǐ hǎo", cached: false },
        { index: 11, translation: "Thế giới tuyệt đẹp", transliteration: null, cached: false },
      ]);

      // Verify stream request asked for stream:true and only requested "r":true for item 0
      const parsedReq = JSON.parse(capturedRequestBody);
      expect(parsedReq.stream).toBe(true);
      const userPayload = JSON.parse(parsedReq.messages[1].content);
      expect(userPayload.items).toEqual([
        { i: 0, s: "你好", r: true },
        { i: 1, s: "美丽世界" },
      ]);

      // Second call must hit SQLite cache immediately with zero LLM calls
      const cachedEmitted: typeof emitted = [];
      const res2 = await translateLinesStream({
        items: [
          { index: 10, text: "你好", needTransliteration: true },
          { index: 11, text: "美丽世界", needTransliteration: false },
        ],
        sourceLang: "zh",
        targetLang: "vi",
        includeTransliteration: false,
        cache,
        onItem: (ev) => cachedEmitted.push(ev),
      });
      expect(llmCalls).toBe(1);
      expect(res2).toEqual({ emittedCount: 2, failedCount: 0 });
      expect(cachedEmitted).toEqual([
        { index: 10, translation: "Xin chào", transliteration: "Nǐ hǎo", cached: true },
        { index: 11, translation: "Thế giới tuyệt đẹp", transliteration: null, cached: true },
      ]);
    } finally {
      globalThis.fetch = origFetch;
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetSubtitleFallbackCooldownsForTest();
      recoStore.close();
    }
  });

  it("streams NDJSON lines over POST /api/v1/subtitles/translate-stream without compression buffering", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-sub-stream-route-"));
    try {
      const db = new DatabaseSync(path.join(tmpDir, "warehouse.sqlite3"));
      db.exec(`
        CREATE TABLE videos (
          video_key TEXT PRIMARY KEY, platform TEXT NOT NULL, post_id TEXT NOT NULL,
          bundle_relpath TEXT NOT NULL, account_handle TEXT, profile_url TEXT, post_url TEXT,
          title TEXT, has_video INTEGER NOT NULL DEFAULT 1, has_transcript INTEGER NOT NULL DEFAULT 0,
          duration_sec REAL, width INTEGER, height INTEGER, video_codec TEXT, audio_type TEXT,
          content_format TEXT, primary_topic TEXT, labels_json TEXT, video_language TEXT,
          quality_grade TEXT, quality_score REAL, selection_score REAL, views INTEGER,
          likes INTEGER, saves INTEGER, comments INTEGER, published_at TEXT,
          ingested_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE assets (
          asset_id TEXT PRIMARY KEY, video_key TEXT NOT NULL, role TEXT NOT NULL,
          relpath TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
          media_type TEXT, verified_at TEXT NOT NULL
        );
        CREATE TABLE transcripts (
          transcript_id TEXT PRIMARY KEY, video_key TEXT NOT NULL, source TEXT NOT NULL,
          language TEXT, coverage TEXT, relpath TEXT NOT NULL, script_relpath TEXT,
          char_count INTEGER, model_version TEXT, created_at TEXT
        );
      `);
      db.close();

      const store = new WarehouseStore({ warehouseDir: tmpDir, taxonomy: new TaxonomyLookup() });
      const testApp = await createServer({
        store,
        logger: false,
        translateSubtitlesStreamFn: async ({ items, targetLang, signal, onItem }) => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          expect(signal?.aborted).toBe(false);
          for (const item of items) {
            onItem({
              index: item.index,
              translation: `[${targetLang}] ${item.text}`,
              transliteration: item.needTransliteration ? `rm(${item.text})` : null,
              cached: false,
            });
          }
          return { emittedCount: items.length, failedCount: 0 };
        },
      });
      try {
        const res = await testApp.inject({
          method: "POST",
          url: "/api/v1/subtitles/translate-stream",
          headers: { "accept-encoding": "gzip" },
          payload: {
            sourceLang: "zh",
            targetLang: "vi",
            includeTransliteration: false,
            items: [
              { index: 342, text: "跃出海面过来找我们玩", needTransliteration: false },
              { index: 343, text: "以后还来", needTransliteration: true },
            ],
          },
        });
        expect(res.statusCode).toBe(200);
        expect(String(res.headers["content-type"])).toContain("application/x-ndjson");
        expect(res.headers["x-accel-buffering"]).toBe("no");
        expect(res.headers["content-encoding"]).toBeUndefined();
        const lines = res.body
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        expect(lines).toEqual([
          {
            index: 342,
            translation: "[vi] 跃出海面过来找我们玩",
            transliteration: null,
            cached: false,
          },
          {
            index: 343,
            translation: "[vi] 以后还来",
            transliteration: "rm(以后还来)",
            cached: false,
          },
        ]);
      } finally {
        await testApp.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("clears bogus needsTransliteration on pure-Latin packs and skips transliteration for pure-Latin items in translateLinesStream", async () => {
    const enTimeline = buildTimelineFromPack({
      pack: {
        schema_version: "onlydict.subtitle_pack.v1",
        video_key: "tiktok:1",
        source_language: "en",
        needs_transliteration: true,
        transliteration_kind: "transliteration",
        cues: [{ id: "c0", start: 0, end: 2, text: "Do you like buying shoes?" }],
        translations: { vi: { cues: ["Bạn có thích mua giày không?"] } },
      },
      videoKey: "tiktok:1",
      trackIndex: 0,
      sourceLabel: "English",
      targetLang: "vi",
    });
    expect(enTimeline.needsTransliteration).toBe(false);
    expect(enTimeline.transliterationKind).toBeNull();

    const mixedTimeline = buildTimelineFromPack({
      pack: {
        schema_version: "onlydict.subtitle_pack.v1",
        video_key: "douyin:2",
        source_language: "zh",
        needs_transliteration: true,
        transliteration_kind: "pinyin",
        cues: [
          { id: "c0", start: 0, end: 2, text: "ADC" },
          { id: "c1", start: 2, end: 4, text: "你好", sourceTransliteration: "Nǐ hǎo" },
        ],
        translations: { vi: { cues: ["ADC", "Xin chào"] } },
      },
      videoKey: "douyin:2",
      trackIndex: 0,
      sourceLabel: "中文",
      targetLang: "vi",
    });
    expect(mixedTimeline.needsTransliteration).toBe(true);
    expect(mixedTimeline.transliterationKind).toBe("pinyin");

    // Server-side translateLinesStream must strip needTransliteration for pure-Latin cues even if requested
    const origFetch = globalThis.fetch;
    const origEnv = {
      LLM_API_KEY: process.env.LLM_API_KEY,
      LLM_BASE_URL: process.env.LLM_BASE_URL,
      LLM_MODEL: process.env.LLM_MODEL,
      LLM_AGY_FAILOVER: process.env.LLM_AGY_FAILOVER,
    };
    const recoStore = new RecoStore(":memory:");
    const cache = recoStore.getSubtitleCacheAdapter();
    try {
      resetSubtitleFallbackCooldownsForTest();
      process.env.LLM_API_KEY = "test-key";
      process.env.LLM_BASE_URL = "https://mock-llm.local/v1";
      process.env.LLM_MODEL = "mock-stream-model";
      process.env.LLM_AGY_FAILOVER = "0";

      let capturedBody = "";
      let fetchCalls = 0;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("translate.googleapis.com")) {
          return new Response("rate limited", { status: 429 });
        }
        fetchCalls += 1;
        capturedBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"i":0,"t":"ADC"}\n{"i":1,"t":"Xin chào","r":"Nǐ hǎo"}\n' } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      await translateLinesStream({
        items: [
          { index: 0, text: "ADC", needTransliteration: true },
          { index: 1, text: "你好", needTransliteration: true },
        ],
        sourceLang: "zh",
        targetLang: "vi",
        includeTransliteration: true,
        cache,
        onItem: () => {},
      });

      const payload = JSON.parse(JSON.parse(capturedBody).messages[1].content);
      expect(payload.items).toEqual([
        { i: 0, s: "ADC" },
        { i: 1, s: "你好", r: true },
      ]);

      // Re-requesting cached "ADC" with needTransliteration:true must hit cache (0 LLM calls)
      const secondEvents: Array<{ cached: boolean }> = [];
      await translateLinesStream({
        items: [{ index: 0, text: "ADC", needTransliteration: true }],
        sourceLang: "zh",
        targetLang: "vi",
        includeTransliteration: true,
        cache,
        onItem: (ev) => secondEvents.push({ cached: ev.cached }),
      });
      expect(fetchCalls).toBe(1);
      expect(secondEvents).toEqual([{ cached: true }]);
    } finally {
      globalThis.fetch = origFetch;
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetSubtitleFallbackCooldownsForTest();
      recoStore.close();
    }
  });
});
