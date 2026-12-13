import assert from "node:assert/strict";
import { test, after } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { randomUUID } from "node:crypto";

const dir = mkdtempSync(join(tmpdir(), "feedcontrol-rec-tests-"));
await build({
  stdin: {
    contents:
      'export { default as app, BOT_COMMANDS } from "./src/index.ts"; export * from "./src/account-pools.ts"; export * from "./src/recommendations.ts";',
    resolveDir: process.cwd(),
  },
  outfile: join(dir, "app.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
});

const {
  app,
  BOT_COMMANDS,
  importAssessment,
  decide,
  parseRecommendationQuery,
  recommendPlatforms,
  renderDraftCard,
} = await import(pathToFileURL(join(dir, "app.mjs")));

after(() => rmSync(dir, { recursive: true, force: true }));

function setup(options = {}) {
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys=ON;");
  const pre0008 = [
    "0001_schema.sql",
    "0002_admin_interactions.sql",
    "0003_delivery_status.sql",
    "0004_account_pool_reviews.sql",
    "0005_account_review_messages.sql",
    "0006_pool_capacity_guard.sql",
    "0007_account_deep_profile.sql",
  ];
  for (const file of pre0008) {
    sql.exec(readFileSync("migrations/" + file, "utf8"));
  }
  sql.prepare("INSERT INTO Topics VALUES(?,?)").run("Education and languages", 711);

  if (options.before0008) {
    options.before0008(sql);
  }
  sql.exec(readFileSync("migrations/0008_recommendation_requests.sql", "utf8"));
  sql.exec(readFileSync("migrations/0009_recommendation_candidate_feedback.sql", "utf8"));
  sql.exec(readFileSync("migrations/0010_scheduled_discovery.sql", "utf8"));
  sql.exec(readFileSync("migrations/0011_discovery_limit_range.sql", "utf8"));
  sql.exec(readFileSync("migrations/0012_d1_read_optimization_indexes.sql", "utf8"));
  sql.exec(readFileSync("migrations/0013_weak_account_reviews.sql", "utf8"));
  sql.exec(readFileSync("migrations/0014_performance_indexes.sql", "utf8"));
  sql.exec(readFileSync("migrations/0015_weak_account_video_cleanup.sql", "utf8"));

  const execute = (query, args, kind) => {
    const st = sql.prepare(query);
    if (kind === "run") {
      const result = st.run(...args);
      return { meta: { changes: Number(result.changes) } };
    }
    if (kind === "first") return st.get(...args) || null;
    return { results: st.all(...args) };
  };
  const DB = {
    prepare(query) {
      return {
        args: [],
        query,
        bind(...args) {
          return { ...this, args };
        },
        async first() {
          return execute(this.query, this.args, "first");
        },
        async all() {
          return execute(this.query, this.args, "all");
        },
        async run() {
          return execute(this.query, this.args, "run");
        },
      };
    },
    async batch(stmts) {
      sql.exec("BEGIN");
      try {
        const results = stmts.map((s) => execute(s.query, s.args, "run"));
        sql.exec("COMMIT");
        return results;
      } catch (e) {
        sql.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return {
    env: {
      DB,
      ADMIN_USER_ID: "1",
      GROUP_CHAT_ID: "-1001",
      BOT_TOKEN: "test",
      INTERNAL_API_SECRET: "test-secret",
    },
    sql,
  };
}

function mockTelegram() {
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const method = String(url).split("/").pop();
    const payload = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ method, payload });
    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), {
      headers: { "content-type": "application/json" },
    });
  };
  return {
    calls,
    restore() {
      globalThis.fetch = origFetch;
    },
  };
}

async function recApi(env, path, payload, secret = "test-secret") {
  const response = await app.request(
    "https://local/api/recommendations" + path,
    {
      method: payload === undefined ? "GET" : "POST",
      headers: { "x-api-secret": secret, "content-type": "application/json" },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    },
    env,
  );
  return { status: response.status, data: await response.json() };
}

async function webhook(env, update) {
  const response = await app.request(
    "https://local/webhook",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(update),
    },
    env,
  );
  return { status: response.status, data: await response.json() };
}

test("deterministic parser distinguishes spoken/instruction vs target language, exclusions, and unresolved location_scope", () => {
  const res1 = parseRecommendationQuery(
    "Kênh dạy tiếng Anh bằng tiếng Đức, video nói chuyện, không ảnh/slideshow",
  );
  assert.equal(res1.constraints.spoken_language, "de");
  assert.equal(res1.constraints.instruction_language, "de");
  assert.equal(res1.constraints.target_language, "en");
  assert.equal(res1.constraints.format, "video");
  assert.deepEqual(res1.constraints.exclude_traits, ["no_slideshow"]);
  assert.deepEqual(res1.unresolved_fields, []);
  assert.deepEqual(res1.selected_platforms, ["tiktok", "youtube"]);

  const res2 = parseRecommendationQuery(
    [
      "Chủ đề: học tiếng Anh",
      "Ngôn ngữ nói: tiếng Đức",
      "Ngôn ngữ dạy: tiếng Anh",
      "Địa điểm: Đức",
      "Định dạng: video",
      "Loại trừ: không slideshow, không bán hàng",
    ].join("\n"),
  );
  assert.equal(res2.constraints.location, "Đức");
  assert.equal(res2.constraints.location_scope, null);
  assert.deepEqual(res2.unresolved_fields, ["location_scope"]);
  assert.deepEqual(res2.constraints.exclude_traits, ["no_slideshow", "no_hard_sell"]);

  const res3 = parseRecommendationQuery("Địa điểm: creator sống ở Đức\nĐịnh dạng: video");
  assert.equal(res3.constraints.location, "Đức");
  assert.equal(res3.constraints.location_scope, "creator_location");
  assert.deepEqual(res3.unresolved_fields, []);

  // Unrecognized explicit exclusion must trigger unresolved_fields rather than silently dropping.
  const res4 = parseRecommendationQuery("Chủ đề: nấu ăn\nLoại trừ: không quá ồn ào");
  assert.ok(res4.unresolved_fields.includes("exclude_traits"));
});

test("platform auto-selection maps zh to Douyin/Bilibili and removes YouTube/Bilibili for image_album", () => {
  const zhVideo = parseRecommendationQuery(
    "Chủ đề: ẩm thực\nNgôn ngữ nói: tiếng Trung\nĐịnh dạng: video",
  );
  assert.deepEqual(zhVideo.selected_platforms, ["douyin", "bilibili"]);

  const deVideo = parseRecommendationQuery(
    "Chủ đề: lịch sử\nNgôn ngữ nói: tiếng Đức\nĐịnh dạng: video",
  );
  assert.deepEqual(deVideo.selected_platforms, ["tiktok", "youtube"]);

  const zhAlbum = parseRecommendationQuery(
    "Chủ đề: phối đồ\nNgôn ngữ nói: tiếng Trung\nĐịnh dạng: ảnh-slide",
  );
  assert.equal(zhAlbum.constraints.format, "image_album");
  assert.deepEqual(zhAlbum.selected_platforms, ["tiktok", "douyin"]);
  assert.ok(!zhAlbum.selected_platforms.includes("youtube"));
  assert.ok(!zhAlbum.selected_platforms.includes("bilibili"));

  const enAlbum = recommendPlatforms({
    topic: "fashion",
    spoken_language: "en",
    instruction_language: null,
    target_language: null,
    location: null,
    location_scope: null,
    format: "image_album",
    exclude_traits: [],
    style_notes: null,
  });
  assert.deepEqual(enAlbum, ["tiktok", "douyin"]);
});

test("migration 0008 backfills User_Taste_Sources, triggers increment source_revision, and lifecycle delete preserves taste history", async () => {
  const { env, sql } = setup({
    before0008(db) {
      db.prepare("INSERT INTO Links (id, profile_url, topic_name) VALUES (?, ?, ?)").run(
        "link-existing",
        "https://www.tiktok.com/@legacy_manual",
        "Education and languages",
      );
    },
  });

  // 1. Backfill check
  const backfilled = sql
    .prepare("SELECT profile_url, source_type FROM User_Taste_Sources WHERE user_id='default'")
    .all();
  assert.equal(backfilled.length, 1);
  assert.equal(backfilled[0].profile_url, "https://www.tiktok.com/@legacy_manual");
  assert.equal(backfilled[0].source_type, "manual_link");

  const rev0 = sql
    .prepare(
      "SELECT source_revision, built_revision FROM User_Taste_Profiles WHERE user_id='default'",
    )
    .get();
  assert.equal(rev0.source_revision, 1);
  assert.equal(rev0.built_revision, 0);

  // 2. Manual Link insert triggers upsert + source_revision increment
  sql
    .prepare("INSERT INTO Links (id, profile_url, topic_name) VALUES (?, ?, ?)")
    .run("link-2", "https://www.youtube.com/@manual_added", "Education and languages");
  const rev1 = sql
    .prepare("SELECT source_revision FROM User_Taste_Profiles WHERE user_id='default'")
    .get().source_revision;
  assert.ok(rev1 > rev0.source_revision);
  assert.equal(
    sql
      .prepare("SELECT source_type FROM User_Taste_Sources WHERE profile_url=?")
      .get("https://www.youtube.com/@manual_added").source_type,
    "manual_link",
  );

  // 3. Account review approval triggers upsert with account_key + source_type='approved' + source_revision increment
  const observed = new Date().toISOString();
  const reqId = randomUUID();
  await importAssessment(env, {
    request_id: reqId,
    platform: "tiktok",
    account_id: "999",
    profile_url: "https://www.tiktok.com/@approved_creator",
    handle: "approved_creator",
    display_name: "Approved Creator",
    language: ["de", "en"],
    topics: ["education-english-learning"],
    consistency_score: 90,
    observed_at: observed,
    latest_post_at: observed,
    followers: 1000,
    total_likes: 5000,
    evidence_summary: "Teaches English in German",
    method_version: "manual.v1",
    coverage: "sample",
    posts: [
      {
        post_id: "p999",
        post_url: "https://www.tiktok.com/@approved_creator/video/p999",
        published_at: observed,
        caption: "English lesson",
        views: 100,
        likes: 10,
        shares: 1,
        comments: 1,
        topic_id: "education-english-learning",
        language: "de",
      },
    ],
  });
  const revBeforeApprove = sql
    .prepare("SELECT source_revision FROM User_Taste_Profiles WHERE user_id='default'")
    .get().source_revision;
  assert.equal(await decide(env, reqId, "approved", "1"), "approved");
  const revAfterApprove = sql
    .prepare("SELECT source_revision FROM User_Taste_Profiles WHERE user_id='default'")
    .get().source_revision;
  assert.ok(revAfterApprove > revBeforeApprove);

  const approvedSource = sql
    .prepare("SELECT account_key, source_type FROM User_Taste_Sources WHERE profile_url=?")
    .get("https://www.tiktok.com/@approved_creator");
  assert.equal(approvedSource.account_key, "tiktok:999");
  assert.equal(approvedSource.source_type, "approved");

  // 4. Lifecycle cleanup deleting Links MUST NOT delete User_Taste_Sources
  sql.prepare("DELETE FROM Links WHERE profile_url=?").run("https://www.tiktok.com/@legacy_manual");
  sql
    .prepare("DELETE FROM Links WHERE profile_url=?")
    .run("https://www.tiktok.com/@approved_creator");
  const preservedCount = sql
    .prepare("SELECT COUNT(*) n FROM User_Taste_Sources WHERE user_id='default'")
    .get().n;
  assert.equal(preservedCount, 3);
});

test("taste-profile commit never advances built_revision when source_revision moved ahead mid-build", async () => {
  const { env, sql } = setup();
  // Unauthorized check
  assert.equal((await recApi(env, "/taste-profile/status", undefined, "wrong")).status, 401);

  const status1 = await recApi(env, "/taste-profile/status");
  assert.equal(status1.status, 200);
  const capturedRev = status1.data.source_revision;

  // Simulate a new link saved while runner is building the profile
  sql
    .prepare("INSERT INTO Links (id, profile_url, topic_name) VALUES (?, ?, ?)")
    .run("link-race", "https://www.tiktok.com/@midbuild", "Education and languages");
  const currentRev = sql
    .prepare("SELECT source_revision FROM User_Taste_Profiles WHERE user_id='default'")
    .get().source_revision;
  assert.ok(currentRev > capturedRev);

  // Commit with stale captured_source_revision
  const commitStale = await recApi(env, "/taste-profile/commit", {
    captured_source_revision: capturedRev,
    warehouse_fingerprint: "fp-stale",
    source_account_count: 1,
    deterministic_stats_json: { topics: { "education-english-learning": 1 } },
    profile_summary_json: { summary: "old" },
    profile_text: "Old profile",
  });
  assert.equal(commitStale.status, 200);
  assert.equal(commitStale.data.synced, false);
  assert.equal(commitStale.data.built_revision, 0);
  assert.equal(commitStale.data.source_revision, currentRev);

  // Commit with matching current source_revision succeeds and syncs
  const commitFresh = await recApi(env, "/taste-profile/commit", {
    captured_source_revision: currentRev,
    warehouse_fingerprint: "fp-fresh",
    source_account_count: 1,
    deterministic_stats_json: { topics: { "education-english-learning": 1 } },
    profile_summary_json: { summary: "fresh" },
    profile_text: "Fresh profile",
  });
  assert.equal(commitFresh.status, 200);
  assert.equal(commitFresh.data.synced, true);
  assert.equal(commitFresh.data.built_revision, currentRev);
});

test("/find_new flow enforces clarification gate, draft_version locking, anti-double-click, and private-chat-only auth", async () => {
  const { env, sql } = setup();
  const tg = mockTelegram();
  try {
    // Step 1: /find_new prompts user
    await webhook(env, {
      message: { chat: { id: 1, type: "private" }, from: { id: 1 }, text: "/find_new" },
    });
    const state = sql.prepare("SELECT action FROM Admin_State WHERE user_id='1'").get();
    assert.equal(state.action, "find_new_await_query");

    // Step 2: Send query with ambiguous location -> unresolved_fields=['location_scope'] locks start button
    await webhook(env, {
      message: {
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "Chủ đề: học tiếng Anh\nNgôn ngữ nói: tiếng Đức\nĐịa điểm: Đức\nĐịnh dạng: video",
      },
    });
    const req = sql.prepare("SELECT * FROM Recommendation_Requests").get();
    assert.equal(req.status, "draft");
    assert.equal(req.draft_version, 1);
    assert.deepEqual(JSON.parse(req.unresolved_fields_json), ["location_scope"]);

    const card1 = renderDraftCard(req, null);
    const allCb1 = card1.replyMarkup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(!allCb1.some((cb) => cb?.startsWith("rec:go:")));
    assert.ok(allCb1.includes(`rec:c:${req.request_id}:1:loc_cr`));

    // Attempt raw rec:go while unresolved -> MUST stay draft
    await webhook(env, {
      callback_query: {
        id: "cb-blocked",
        from: { id: 1 },
        data: `rec:go:${req.request_id}:1`,
        message: { message_id: 2, chat: { id: 1, type: "private" } },
      },
    });
    assert.equal(
      sql
        .prepare("SELECT status FROM Recommendation_Requests WHERE request_id=?")
        .get(req.request_id).status,
      "draft",
    );

    // Group chat rec: callback MUST be rejected even for ADMIN_USER_ID
    await webhook(env, {
      callback_query: {
        id: "cb-group",
        from: { id: 1 },
        data: `rec:c:${req.request_id}:1:loc_cr`,
        message: { message_id: 2, chat: { id: -1001, type: "supergroup" } },
      },
    });
    assert.equal(
      sql
        .prepare("SELECT draft_version FROM Recommendation_Requests WHERE request_id=?")
        .get(req.request_id).draft_version,
      1,
    );

    // Step 3: Clarify location_scope -> increments draft_version to 2 & unlocks rec:go
    await webhook(env, {
      callback_query: {
        id: "cb-clarify",
        from: { id: 1 },
        data: `rec:c:${req.request_id}:1:loc_cr`,
        message: { message_id: 2, chat: { id: 1, type: "private" } },
      },
    });
    const reqV2 = sql
      .prepare("SELECT * FROM Recommendation_Requests WHERE request_id=?")
      .get(req.request_id);
    assert.equal(reqV2.draft_version, 2);
    assert.deepEqual(JSON.parse(reqV2.unresolved_fields_json), []);
    assert.equal(JSON.parse(reqV2.parsed_constraints_json).location_scope, "creator_location");

    // Step 4: Toggle platform on stale version v1 -> rejected
    await webhook(env, {
      callback_query: {
        id: "cb-stale",
        from: { id: 1 },
        data: `rec:p:${req.request_id}:1:dy`,
        message: { message_id: 2, chat: { id: 1, type: "private" } },
      },
    });
    assert.equal(
      sql
        .prepare("SELECT draft_version FROM Recommendation_Requests WHERE request_id=?")
        .get(req.request_id).draft_version,
      2,
    );

    // Toggle Douyin on current version v2 -> increments to v3
    await webhook(env, {
      callback_query: {
        id: "cb-toggle",
        from: { id: 1 },
        data: `rec:p:${req.request_id}:2:dy`,
        message: { message_id: 2, chat: { id: 1, type: "private" } },
      },
    });
    const reqV3 = sql
      .prepare("SELECT * FROM Recommendation_Requests WHERE request_id=?")
      .get(req.request_id);
    assert.equal(reqV3.draft_version, 3);
    assert.deepEqual(JSON.parse(reqV3.selected_platforms_json), ["tiktok", "youtube", "douyin"]);

    // Stale confirm (v2) MUST NOT queue
    await webhook(env, {
      callback_query: {
        id: "cb-go-stale",
        from: { id: 1 },
        data: `rec:go:${req.request_id}:2`,
        message: { message_id: 2, chat: { id: 1, type: "private" } },
      },
    });
    assert.equal(
      sql
        .prepare("SELECT status FROM Recommendation_Requests WHERE request_id=?")
        .get(req.request_id).status,
      "draft",
    );

    // Step 5: Double-click confirm at v3 -> only transitions once
    const editCountBefore = tg.calls.filter((c) => c.method === "editMessageText").length;
    await Promise.all([
      webhook(env, {
        callback_query: {
          id: "cb-go-1",
          from: { id: 1 },
          data: `rec:go:${req.request_id}:3`,
          message: { message_id: 2, chat: { id: 1, type: "private" } },
        },
      }),
      webhook(env, {
        callback_query: {
          id: "cb-go-2",
          from: { id: 1 },
          data: `rec:go:${req.request_id}:3`,
          message: { message_id: 2, chat: { id: 1, type: "private" } },
        },
      }),
    ]);
    assert.equal(
      sql
        .prepare("SELECT status FROM Recommendation_Requests WHERE request_id=?")
        .get(req.request_id).status,
      "queued",
    );
    const editCountAfter = tg.calls.filter((c) => c.method === "editMessageText").length;
    assert.equal(editCountAfter - editCountBefore, 1);

    // Step 6: Claim, heartbeat, finish, and enqueue candidate into /intake
    sql
      .prepare("INSERT INTO Links (id, profile_url, topic_name) VALUES (?, ?, ?)")
      .run("existing-1", "https://www.tiktok.com/@already_saved", "Education and languages");

    const claimed = await recApi(env, "/claim", { lease_seconds: 300 });
    assert.equal(claimed.status, 200);
    assert.equal(claimed.data.request_id, req.request_id);
    assert.ok(claimed.data.claim_token);
    assert.ok(
      claimed.data.exclusions.profile_urls.includes("https://www.tiktok.com/@already_saved"),
    );

    // Second claim while leased returns null
    const secondClaim = await recApi(env, "/claim", {});
    assert.equal(secondClaim.data, null);

    // Heartbeat rejects bad token and accepts valid token
    const badHb = await recApi(env, `/${req.request_id}/heartbeat`, { claim_token: "wrong" });
    assert.equal(badHb.status, 409);
    const okHb = await recApi(env, `/${req.request_id}/heartbeat`, {
      claim_token: claimed.data.claim_token,
    });
    assert.equal(okHb.status, 200);

    // Finish saves candidates and notifies Telegram with rec:in:<candidate_id> button
    const candId = randomUUID();
    const finishRes = await recApi(env, `/${req.request_id}/finish`, {
      claim_token: claimed.data.claim_token,
      status: "completed",
      taste_profile_version: 1,
      result_summary: { scanned_candidates: 12, excluded_existing: 2, failed_hard_constraints: 4 },
      candidates: [
        {
          candidate_id: candId,
          platform: "tiktok",
          profile_url: "https://www.tiktok.com/@brand_new_teacher",
          account_key: "tiktok:888",
          matched_post_id: "777",
          matched_post_url: "https://www.tiktok.com/@brand_new_teacher/video/777",
          rank_order: 1,
          verification_status: "verified",
          unverified_fields: [],
          fit_summary: "Nói tiếng Đức dạy tiếng Anh rõ ràng, video nói chuyện.",
          evidence: { spoken_languages: ["de"] },
          display_name: "New German Teacher",
          handle: "brand_new_teacher",
        },
      ],
    });
    assert.equal(finishRes.status, 200);
    assert.equal(finishRes.data.saved_candidates, 1);
    assert.equal(finishRes.data.telegram_notified, true);

    // Tap rec:in:<candId> to enqueue into manual /intake flow
    await webhook(env, {
      callback_query: {
        id: "cb-intake",
        from: { id: 1 },
        data: `rec:in:${candId}`,
        message: { message_id: 5, chat: { id: 1, type: "private" } },
      },
    });
    const intakeJob = sql
      .prepare(
        "SELECT source_url, source, policy_id, status FROM Intake_Jobs WHERE source='shared'",
      )
      .get();
    assert.equal(intakeJob.source_url, "https://www.tiktok.com/@brand_new_teacher/video/777");
    assert.equal(intakeJob.policy_id, "rec_auto_approve");
    assert.equal(intakeJob.status, "queued");
  } finally {
    tg.restore();
  }
});

test("dismissing a recommendation candidate hides it from card, increments taste revision, excludes it from future claims, and exposes gentle negative signals", async () => {
  const { env, sql } = setup();
  const tg = mockTelegram();
  try {
    // Create and confirm a request
    await webhook(env, {
      message: {
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/find_new Dạy tiếng Anh bằng tiếng Đức, video",
      },
    });
    const req1 = sql.prepare("SELECT * FROM Recommendation_Requests").get();
    await webhook(env, {
      callback_query: {
        id: "cb-go-req1",
        from: { id: 1 },
        data: `rec:go:${req1.request_id}:1`,
        message: { message_id: 1, chat: { id: 1, type: "private" } },
      },
    });

    const claimed1 = await recApi(env, "/claim", { lease_seconds: 300 });
    assert.equal(claimed1.status, 200);

    const candKeepId = randomUUID();
    const candDropId = randomUUID();
    const finishRes = await recApi(env, `/${req1.request_id}/finish`, {
      claim_token: claimed1.data.claim_token,
      status: "completed",
      taste_profile_version: 1,
      result_summary: { scanned_candidates: 10 },
      candidates: [
        {
          candidate_id: candKeepId,
          platform: "tiktok",
          profile_url: "https://www.tiktok.com/@good_teacher",
          account_key: "tiktok:101",
          matched_post_id: "p101",
          matched_post_url: "https://www.tiktok.com/@good_teacher/video/p101",
          rank_order: 1,
          verification_status: "verified",
          unverified_fields: [],
          fit_summary: "Structured German-English talking head lessons.",
          evidence: {
            topics: ["education-english-learning"],
            creator_type: "individual",
            style_summary: "Clear whiteboard grammar lessons",
          },
          display_name: "Good Teacher",
          handle: "good_teacher",
        },
        {
          candidate_id: candDropId,
          platform: "tiktok",
          profile_url: "https://www.tiktok.com/@cat_storyteller",
          account_key: "tiktok:202",
          matched_post_id: "p202",
          matched_post_url: "https://www.tiktok.com/@cat_storyteller/video/p202",
          rank_order: 2,
          verification_status: "verified",
          unverified_fields: [],
          fit_summary: "Personal storytelling on rescue cats.",
          evidence: {
            topics: ["pets-animals"],
            creator_type: "lifestyle_vlogger",
            observed_spoken_languages: ["en"],
            style_summary: "Rescue cat personal diary clips",
          },
          display_name: "Cat Storyteller",
          handle: "cat_storyteller",
        },
      ],
    });
    assert.equal(finishRes.status, 200);

    // Initial message has both approve and dismiss buttons per row
    const initialSend = tg.calls.filter((c) => c.method === "sendMessage").at(-1);
    const initialKeyboard = initialSend.payload.reply_markup.inline_keyboard;
    assert.equal(initialKeyboard.length, 2);
    assert.deepEqual(
      initialKeyboard[0].map((b) => b.callback_data),
      [`rec:in:${candKeepId}`, `rec:rm:${candKeepId}`],
    );
    assert.deepEqual(
      initialKeyboard[1].map((b) => b.callback_data),
      [`rec:in:${candDropId}`, `rec:rm:${candDropId}`],
    );

    const revBefore = sql
      .prepare("SELECT source_revision FROM User_Taste_Profiles WHERE user_id='default'")
      .get().source_revision;

    // Dismiss #2
    await webhook(env, {
      callback_query: {
        id: "cb-rm-2",
        from: { id: 1 },
        data: `rec:rm:${candDropId}`,
        message: { message_id: 99, chat: { id: 1, type: "private" } },
      },
    });

    const dismissedRow = sql
      .prepare("SELECT user_action, action_at FROM Recommendation_Candidates WHERE candidate_id=?")
      .get(candDropId);
    assert.equal(dismissedRow.user_action, "dismissed");
    assert.ok(dismissedRow.action_at);

    // Trigger incremented source_revision for taste rebuild
    const revAfter = sql
      .prepare("SELECT source_revision FROM User_Taste_Profiles WHERE user_id='default'")
      .get().source_revision;
    assert.ok(revAfter > revBefore);

    // Message was edited to hide #2 and keep only #1 buttons
    const editAfterDismiss = tg.calls.filter((c) => c.method === "editMessageText").at(-1);
    assert.ok(editAfterDismiss.payload.text.includes("Good Teacher"));
    assert.ok(!editAfterDismiss.payload.text.includes("Cat Storyteller"));
    assert.ok(editAfterDismiss.payload.text.includes("Đã bỏ qua 1 kênh"));
    assert.equal(editAfterDismiss.payload.reply_markup.inline_keyboard.length, 1);
    assert.deepEqual(
      editAfterDismiss.payload.reply_markup.inline_keyboard[0].map((b) => b.callback_data),
      [`rec:in:${candKeepId}`, `rec:rm:${candKeepId}`],
    );

    // Trying to enqueue a dismissed candidate is rejected
    await webhook(env, {
      callback_query: {
        id: "cb-in-dismissed",
        from: { id: 1 },
        data: `rec:in:${candDropId}`,
        message: { message_id: 99, chat: { id: 1, type: "private" } },
      },
    });
    assert.equal(sql.prepare("SELECT COUNT(*) n FROM Intake_Jobs").get().n, 0);

    // Enqueue #1 -> marks enqueued and clears remaining buttons
    await webhook(env, {
      callback_query: {
        id: "cb-in-1",
        from: { id: 1 },
        data: `rec:in:${candKeepId}`,
        message: { message_id: 99, chat: { id: 1, type: "private" } },
      },
    });
    const enqueuedRow = sql
      .prepare("SELECT user_action FROM Recommendation_Candidates WHERE candidate_id=?")
      .get(candKeepId);
    assert.equal(enqueuedRow.user_action, "enqueued");
    const editAfterEnqueue = tg.calls.filter((c) => c.method === "editMessageText").at(-1);
    assert.ok(editAfterEnqueue.payload.text.includes("Đã duyệt & thêm vào danh sách theo dõi"));
    assert.equal(editAfterEnqueue.payload.reply_markup.inline_keyboard.length, 0);

    // Taste profile status exposes dismissed_candidates with parsed negative evidence
    const statusRes = await recApi(env, "/taste-profile/status");
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.data.dismissed_candidates.length, 1);
    assert.equal(
      statusRes.data.dismissed_candidates[0].profile_url,
      "https://www.tiktok.com/@cat_storyteller",
    );
    assert.deepEqual(statusRes.data.dismissed_candidates[0].topics, ["pets-animals"]);
    assert.equal(statusRes.data.dismissed_candidates[0].creator_type, "lifestyle_vlogger");
    assert.equal(
      statusRes.data.dismissed_candidates[0].style_summary,
      "Rescue cat personal diary clips",
    );

    // Next /find_new claim strictly excludes the dismissed channel
    await webhook(env, {
      message: {
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/find_new Dạy tiếng Anh bằng tiếng Đức, video",
      },
    });
    const req2 = sql
      .prepare("SELECT * FROM Recommendation_Requests WHERE request_id != ?")
      .get(req1.request_id);
    await webhook(env, {
      callback_query: {
        id: "cb-go-req2",
        from: { id: 1 },
        data: `rec:go:${req2.request_id}:1`,
        message: { message_id: 2, chat: { id: 1, type: "private" } },
      },
    });
    const claimed2 = await recApi(env, "/claim", { lease_seconds: 300 });
    assert.equal(claimed2.status, 200);
    assert.ok(
      claimed2.data.exclusions.profile_urls.includes("https://www.tiktok.com/@cat_storyteller"),
    );
    assert.ok(claimed2.data.exclusions.account_keys.includes("tiktok:202"));
    assert.ok(
      claimed2.data.exclusions.handles.some(
        (h) => h.platform === "tiktok" && h.handle === "cat_storyteller",
      ),
    );

    // Dismissing ALL candidates in a batch renders clean all-dismissed message
    const candOnlyId = randomUUID();
    await recApi(env, `/${req2.request_id}/finish`, {
      claim_token: claimed2.data.claim_token,
      status: "completed",
      taste_profile_version: 2,
      result_summary: { scanned_candidates: 4 },
      candidates: [
        {
          candidate_id: candOnlyId,
          platform: "tiktok",
          profile_url: "https://www.tiktok.com/@only_one",
          account_key: "tiktok:303",
          rank_order: 1,
          verification_status: "verified",
          unverified_fields: [],
          fit_summary: "Sample",
          evidence: {},
          display_name: "Only One",
          handle: "only_one",
        },
      ],
    });
    await webhook(env, {
      callback_query: {
        id: "cb-rm-all",
        from: { id: 1 },
        data: `rec:rm:${candOnlyId}`,
        message: { message_id: 100, chat: { id: 1, type: "private" } },
      },
    });
    const editAllDismissed = tg.calls.filter((c) => c.method === "editMessageText").at(-1);
    assert.ok(editAllDismissed.payload.text.includes("Đã bỏ qua toàn bộ 1 gợi ý"));
    assert.equal(editAllDismissed.payload.reply_markup.inline_keyboard.length, 0);
  } finally {
    tg.restore();
  }
});

test("approving a recommendation candidate auto-approves instantly from saved Level 2 assessment or via silent rec_auto_approve backend job", async () => {
  const { env, sql } = setup();
  const tg = mockTelegram();
  try {
    const observed = new Date().toISOString();
    // Create & run a recommendation request with 2 candidates:
    // #1 has full assessment_payload (instant approve), #2 has legacy evidence without payload (silent backend fill-in).
    await webhook(env, {
      message: {
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/find_new AI và khoa học bằng tiếng Đức, video",
      },
    });
    const req = sql.prepare("SELECT * FROM Recommendation_Requests").get();
    await webhook(env, {
      callback_query: {
        id: "cb-go-auto",
        from: { id: 1 },
        data: `rec:go:${req.request_id}:1`,
        message: { message_id: 1, chat: { id: 1, type: "private" } },
      },
    });
    const claimed = await recApi(env, "/claim", { lease_seconds: 300 });
    const candInstantId = randomUUID();
    const candLegacyId = randomUUID();
    const instantAssessmentReqId = randomUUID();

    await recApi(env, `/${req.request_id}/finish`, {
      claim_token: claimed.data.claim_token,
      status: "completed",
      taste_profile_version: 1,
      result_summary: { scanned_candidates: 6 },
      candidates: [
        {
          candidate_id: candInstantId,
          platform: "youtube",
          profile_url: "https://www.youtube.com/channel/UCInstantSci",
          account_key: "youtube:UCInstantSci",
          matched_post_id: "vidSci1",
          matched_post_url: "https://www.youtube.com/watch?v=vidSci1",
          rank_order: 1,
          verification_status: "verified",
          unverified_fields: [],
          fit_summary: "Giải thích khoa học tiếng Đức chất lượng cao.",
          display_name: "Terra Sci DE",
          handle: "terrascide",
          evidence: {
            topics: ["education-english-learning"],
            creator_type: "individual",
            assessment_payload: {
              request_id: instantAssessmentReqId,
              platform: "youtube",
              account_id: "UCInstantSci",
              profile_url: "https://www.youtube.com/channel/UCInstantSci",
              handle: "terrascide",
              display_name: "Terra Sci DE",
              language: ["de"],
              topics: ["education-english-learning"],
              consistency_score: 92,
              observed_at: observed,
              latest_post_at: observed,
              followers: 420000,
              total_likes: 100000,
              evidence_summary: "High quality German science channel",
              method_version: "manual.v1",
              coverage: "sample",
              posts: [
                {
                  post_id: "vidSci1",
                  post_url: "https://www.youtube.com/watch?v=vidSci1",
                  published_at: observed,
                  caption: "Wissenschaft erklärt",
                  views: 90000,
                  likes: 5000,
                  shares: 100,
                  comments: 200,
                  topic_id: "education-english-learning",
                  language: "de",
                },
              ],
            },
          },
        },
        {
          candidate_id: candLegacyId,
          platform: "tiktok",
          profile_url: "https://www.tiktok.com/@legacy_sci",
          account_key: "tiktok:legacy99",
          matched_post_id: "pLeg1",
          matched_post_url: "https://www.tiktok.com/@legacy_sci/video/pLeg1",
          rank_order: 2,
          verification_status: "verified",
          unverified_fields: [],
          fit_summary: "Legacy card without assessment_payload.",
          display_name: "Legacy Sci",
          handle: "legacy_sci",
          evidence: { topics: ["education-english-learning"] },
        },
      ],
    });

    // 1. Tap Duyệt #1 -> instant approve directly into Accounts, Account_Reviews (approved), Links, User_Taste_Sources without creating an Intake_Job!
    await webhook(env, {
      callback_query: {
        id: "cb-approve-instant",
        from: { id: 1 },
        data: `rec:in:${candInstantId}`,
        message: { message_id: 50, chat: { id: 1, type: "private" } },
      },
    });
    assert.equal(sql.prepare("SELECT COUNT(*) n FROM Intake_Jobs").get().n, 0);
    const instantReview = sql
      .prepare("SELECT status FROM Account_Reviews WHERE review_id=?")
      .get(instantAssessmentReqId);
    assert.equal(instantReview.status, "approved");
    const instantLink = sql
      .prepare("SELECT profile_url, topic_name FROM Links WHERE profile_url=?")
      .get("https://www.youtube.com/channel/UCInstantSci");
    assert.equal(instantLink.topic_name, "Education and languages");

    // 2. Tap Duyệt #2 (legacy without assessment_payload) -> queues silent rec_auto_approve job -> finish auto-approves!
    await webhook(env, {
      callback_query: {
        id: "cb-approve-legacy",
        from: { id: 1 },
        data: `rec:in:${candLegacyId}`,
        message: { message_id: 50, chat: { id: 1, type: "private" } },
      },
    });
    const job = sql.prepare("SELECT * FROM Intake_Jobs").get();
    assert.equal(job.policy_id, "rec_auto_approve");
    assert.equal(job.status, "queued");

    // Simulate runner claiming, importing assessment, and finishing the rec_auto_approve job
    const claimJobRes = await app.request(
      "https://local/api/catalog/jobs/claim",
      {
        method: "POST",
        headers: { "x-api-secret": "test-secret", "content-type": "application/json" },
        body: "{}",
      },
      env,
    );
    const claimedJob = await claimJobRes.json();
    assert.equal(claimedJob.job_id, job.job_id);
    assert.equal(claimedJob.policy_id, "rec_auto_approve");

    const legacyRevId = randomUUID();
    await importAssessment(env, {
      request_id: legacyRevId,
      platform: "tiktok",
      account_id: "legacy99",
      profile_url: "https://www.tiktok.com/@legacy_sci",
      handle: "legacy_sci",
      display_name: "Legacy Sci",
      language: ["de"],
      topics: ["education-english-learning"],
      consistency_score: 88,
      observed_at: observed,
      latest_post_at: observed,
      followers: 50000,
      total_likes: 200000,
      evidence_summary: "German science creator",
      method_version: "manual.v1",
      coverage: "sample",
      posts: [
        {
          post_id: "pLeg1",
          post_url: "https://www.tiktok.com/@legacy_sci/video/pLeg1",
          published_at: observed,
          caption: "Wissenschaft",
          views: 25000,
          likes: 1000,
          shares: 50,
          comments: 30,
          topic_id: "education-english-learning",
          language: "de",
        },
      ],
    });

    const finishJobRes = await app.request(
      `https://local/api/catalog/jobs/${claimedJob.job_id}/finish`,
      {
        method: "POST",
        headers: { "x-api-secret": "test-secret", "content-type": "application/json" },
        body: JSON.stringify({
          claim_token: claimedJob.claim_token,
          status: "completed",
          review_id: legacyRevId,
        }),
      },
      env,
    );
    const finishJobData = await finishJobRes.json();
    assert.equal(finishJobData.ok, true);
    assert.equal(finishJobData.auto_approved, true);
    const legacyReview = sql
      .prepare("SELECT status FROM Account_Reviews WHERE review_id=?")
      .get(legacyRevId);
    assert.equal(legacyReview.status, "approved");
    const legacyLink = sql
      .prepare("SELECT topic_name FROM Links WHERE profile_url=?")
      .get("https://www.tiktok.com/@legacy_sci");
    assert.equal(legacyLink.topic_name, "Education and languages");
  } finally {
    tg.restore();
  }
});

test("/discovery controls daily limit, prompt, interval, platforms, and auto-enqueues on claim when due", async () => {
  const { sql, env } = setup();
  const tg = mockTelegram();
  try {
    // 1. Open /discovery panel -> enabled by default with 3 accounts / 24h
    await webhook(env, {
      message: {
        message_id: 201,
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/discovery",
      },
    });
    const openCall = tg.calls.filter((c) => c.method === "sendMessage").at(-1);
    assert.ok(openCall.payload.text.includes("🟢 ĐANG BẬT"));
    assert.ok(openCall.payload.text.includes("3 tài khoản"));
    assert.ok(openCall.payload.text.includes("24h / lần"));
    const limitRow = openCall.payload.reply_markup.inline_keyboard[2];
    assert.deepEqual(
      limitRow.map((b) => b.callback_data),
      ["disc:lim:3", "disc:lim:5", "disc:lim:10", "disc:lim:20", "disc:lim_custom"],
    );

    // 2. Non-admin callback rejected
    await webhook(env, {
      callback_query: {
        id: "cb-disc-unauth",
        from: { id: 999 },
        message: { message_id: 201, chat: { id: 1, type: "private" } },
        data: "disc:toggle",
      },
    });
    assert.equal(
      sql.prepare("SELECT enabled FROM Discovery_Schedules WHERE user_id='default'").get().enabled,
      1,
    );

    // 3. Configure limit=5, interval=48h, disable Douyin via inline buttons
    await webhook(env, {
      callback_query: {
        id: "cb-disc-lim",
        from: { id: 1 },
        message: { message_id: 201, chat: { id: 1, type: "private" } },
        data: "disc:lim:5",
      },
    });
    await webhook(env, {
      callback_query: {
        id: "cb-disc-int",
        from: { id: 1 },
        message: { message_id: 201, chat: { id: 1, type: "private" } },
        data: "disc:int:48",
      },
    });
    await webhook(env, {
      callback_query: {
        id: "cb-disc-plat",
        from: { id: 1 },
        message: { message_id: 201, chat: { id: 1, type: "private" } },
        data: "disc:plat:dy",
      },
    });

    // 4. Edit prompt via button + text reply (preserves toggled platforms when prompt omits platform names)
    await webhook(env, {
      callback_query: {
        id: "cb-disc-prompt",
        from: { id: 1 },
        message: { message_id: 201, chat: { id: 1, type: "private" } },
        data: "disc:prompt",
      },
    });
    await webhook(env, {
      message: {
        message_id: 202,
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "Kênh AI và khoa học nói tiếng Anh, giải thích dễ hiểu, không slideshow",
      },
    });

    const sched = sql.prepare("SELECT * FROM Discovery_Schedules WHERE user_id='default'").get();
    assert.equal(sched.enabled, 1);
    assert.equal(sched.daily_limit, 5);
    assert.equal(sched.interval_hours, 48);
    assert.ok(sched.prompt_text.includes("Kênh AI và khoa học"));
    assert.deepEqual(JSON.parse(sched.selected_platforms_json), ["tiktok", "youtube", "bilibili"]);

    // 5. Claim automatically enqueues due discovery run with max_results=5 and sets next_run_at (+48h)
    const claimed = await recApi(env, "/claim", { lease_seconds: 300 });
    assert.equal(claimed.status, 200);
    assert.ok(claimed.data);
    assert.equal(claimed.data.request_source, "discovery");
    assert.equal(claimed.data.max_results, 5);
    assert.equal(claimed.data.mode, "query_with_taste");
    assert.deepEqual(claimed.data.selected_platforms, ["tiktok", "youtube", "bilibili"]);

    const schedAfter = sql
      .prepare(
        "SELECT last_run_at, next_run_at, last_request_id FROM Discovery_Schedules WHERE user_id='default'",
      )
      .get();
    assert.equal(schedAfter.last_request_id, claimed.data.request_id);
    assert.ok(schedAfter.last_run_at);
    assert.ok(schedAfter.next_run_at);
    const deltaHours =
      (Date.parse(schedAfter.next_run_at) - Date.parse(schedAfter.last_run_at)) / 3600000;
    assert.equal(Math.round(deltaHours), 48);

    // 6. Finish discovery run -> Telegram card shows Discovery header + approve/dismiss buttons
    const candId = randomUUID();
    const finishRes = await recApi(env, `/${claimed.data.request_id}/finish`, {
      claim_token: claimed.data.claim_token,
      status: "completed",
      taste_profile_version: 2,
      result_summary: { scanned_candidates: 20, excluded_existing: 3, failed_hard_constraints: 2 },
      candidates: [
        {
          candidate_id: candId,
          platform: "youtube",
          profile_url: "https://www.youtube.com/@steady_ai_lab",
          account_key: "youtube:steady1",
          rank_order: 1,
          verification_status: "verified",
          unverified_fields: [],
          fit_summary:
            "Giải thích AI dễ hiểu; Quy mô: 320K follow, ~90K view/bài đều, ~6.5K like/bài đều",
          display_name: "Steady AI Lab",
          handle: "steady_ai_lab",
          evidence: { followers: 320000, median_post_views: 90000, median_post_likes: 6500 },
        },
      ],
    });
    assert.equal(finishRes.status, 200);
    const notifyCall = tg.calls.filter((c) => c.method === "sendMessage").at(-1);
    assert.ok(notifyCall.payload.text.includes("🤖 [Discovery tự động]"));
    assert.ok(notifyCall.payload.text.includes("/discovery"));
    assert.equal(
      notifyCall.payload.reply_markup.inline_keyboard[0][0].callback_data,
      `rec:in:${candId}`,
    );

    // 7. Immediate next claim returns null (next_run_at is 48h in the future)
    const idleClaim = await recApi(env, "/claim", {});
    assert.equal(idleClaim.status, 200);
    assert.equal(idleClaim.data, null);

    // 8. Custom numeric input via button (disc:lim_custom -> "12") + quick CLI args (min clamp to 3, max 20)
    await webhook(env, {
      callback_query: {
        id: "cb-disc-lim-custom",
        from: { id: 1 },
        message: { message_id: 201, chat: { id: 1, type: "private" } },
        data: "disc:lim_custom",
      },
    });
    await webhook(env, {
      message: {
        message_id: 2025,
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "12",
      },
    });
    assert.equal(
      sql.prepare("SELECT daily_limit FROM Discovery_Schedules WHERE user_id='default'").get()
        .daily_limit,
      12,
    );

    await webhook(env, {
      message: {
        message_id: 203,
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/discovery limit 2",
      },
    });
    await webhook(env, {
      message: {
        message_id: 204,
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/discovery every 3d",
      },
    });
    const updatedSched = sql
      .prepare(
        "SELECT daily_limit, interval_hours FROM Discovery_Schedules WHERE user_id='default'",
      )
      .get();
    // Min limit clamped to 3
    assert.equal(updatedSched.daily_limit, 3);
    assert.equal(updatedSched.interval_hours, 72);

    // Preset 20 works end-to-end and chunks >5 results into pages of 5
    await webhook(env, {
      callback_query: {
        id: "cb-disc-lim-20",
        from: { id: 1 },
        message: { message_id: 201, chat: { id: 1, type: "private" } },
        data: "disc:lim:20",
      },
    });
    assert.equal(
      sql.prepare("SELECT daily_limit FROM Discovery_Schedules WHERE user_id='default'").get()
        .daily_limit,
      20,
    );

    // Force-run discovery via button, then also queue a manual /find_new -> manual claims first!
    await webhook(env, {
      callback_query: {
        id: "cb-disc-run",
        from: { id: 1 },
        message: { message_id: 201, chat: { id: 1, type: "private" } },
        data: "disc:run",
      },
    });
    const manualId = randomUUID();
    sql
      .prepare(
        `INSERT INTO Recommendation_Requests (
          request_id, user_id, chat_id, status, draft_version, mode, raw_query,
          parsed_constraints_json, unresolved_fields_json, selected_platforms_json,
          max_results, request_source
        ) VALUES (?, 'default', '1', 'queued', 1, 'similar_only', 'manual priority test', '{}', '[]', '["tiktok"]', 5, 'manual')`,
      )
      .run(manualId);

    const priorityClaim = await recApi(env, "/claim", { lease_seconds: 300 });
    assert.equal(priorityClaim.data.request_id, manualId);
    assert.equal(priorityClaim.data.request_source, "manual");
    await recApi(env, `/${manualId}/finish`, {
      claim_token: priorityClaim.data.claim_token,
      status: "completed",
      result_summary: {},
      candidates: [],
    });

    // Now claim the forced discovery run (max_results=20) and finish with 7 candidates -> 2 Telegram pages
    const discClaim = await recApi(env, "/claim", { lease_seconds: 300 });
    assert.equal(discClaim.data.request_source, "discovery");
    assert.equal(discClaim.data.max_results, 20);
    const msgCountBefore = tg.calls.filter((c) => c.method === "sendMessage").length;
    const sevenCands = Array.from({ length: 7 }, (_, idx) => ({
      candidate_id: randomUUID(),
      platform: "youtube",
      profile_url: `https://www.youtube.com/@chan_${idx + 1}`,
      account_key: `youtube:c${idx + 1}`,
      rank_order: idx + 1,
      verification_status: "verified",
      unverified_fields: [],
      fit_summary: `Kênh #${idx + 1}`,
      display_name: `Channel ${idx + 1}`,
      handle: `chan_${idx + 1}`,
      evidence: {},
    }));
    const finish7 = await recApi(env, `/${discClaim.data.request_id}/finish`, {
      claim_token: discClaim.data.claim_token,
      status: "completed",
      result_summary: { scanned_candidates: 30 },
      candidates: sevenCands,
    });
    assert.equal(finish7.status, 200);
    assert.equal(finish7.data.saved_candidates, 7);
    const pageMsgs = tg.calls.filter((c) => c.method === "sendMessage").slice(msgCountBefore);
    assert.equal(pageMsgs.length, 2);
    assert.ok(pageMsgs[0].payload.text.includes("[Trang 1/2]"));
    assert.ok(pageMsgs[1].payload.text.includes("[Trang 2/2]"));
    assert.ok(pageMsgs[1].payload.text.includes("#7"));

    // Dismiss candidate #7 on page 2 -> edits only page 2
    await webhook(env, {
      callback_query: {
        id: "cb-rm-p2",
        from: { id: 1 },
        message: { message_id: 999, chat: { id: 1, type: "private" } },
        data: `rec:rm:${sevenCands[6].candidate_id}`,
      },
    });
    const lastEdit = tg.calls.filter((c) => c.method === "editMessageText").at(-1);
    assert.ok(lastEdit.payload.text.includes("[Trang 2/2]"));
    assert.ok(lastEdit.payload.text.includes("#6"));
    assert.ok(!lastEdit.payload.text.includes("#7"));
  } finally {
    tg.restore();
  }
});

test("/api/recommendations/claim with include_scheduled=false skips auto-enqueue but claims already-queued discovery runs", async () => {
  const { sql, env } = setup();
  const tg = mockTelegram();
  try {
    // Open /discovery so Discovery_Schedules row is enabled and immediately due (next_run_at IS NULL).
    await webhook(env, {
      message: {
        message_id: 301,
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/discovery",
      },
    });

    // Instant 30s poller sends include_scheduled=false -> does NOT auto-enqueue due scheduled discovery.
    const skipped = await recApi(env, "/claim", {
      lease_seconds: 300,
      include_scheduled: false,
    });
    assert.equal(skipped.status, 200);
    assert.equal(skipped.data, null);

    // User triggers "/discovery run" ("Chạy ngay") -> instant 30s poller MUST claim the queued run immediately.
    await webhook(env, {
      message: {
        message_id: 302,
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/discovery run",
      },
    });
    const instantQueued = await recApi(env, "/claim", {
      lease_seconds: 300,
      include_scheduled: false,
    });
    assert.equal(instantQueued.status, 200);
    assert.ok(instantQueued.data);
    assert.equal(instantQueued.data.request_source, "discovery");
    await recApi(env, `/${instantQueued.data.request_id}/finish`, {
      claim_token: instantQueued.data.claim_token,
      status: "completed",
      result_summary: {},
      candidates: [],
    });

    // Morning jitter grace: if next_run_at is within 4h (e.g., yesterday's crawl finished later),
    // morning batch (include_scheduled=true) still enqueues today's daily discovery instead of skipping a day.
    const soonIso = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    sql
      .prepare("UPDATE Discovery_Schedules SET next_run_at = ? WHERE user_id = 'default'")
      .run(soonIso);

    const instantStillSkips = await recApi(env, "/claim", {
      lease_seconds: 300,
      include_scheduled: false,
    });
    assert.equal(instantStillSkips.status, 200);
    assert.equal(instantStillSkips.data, null);

    const morning = await recApi(env, "/claim", {
      lease_seconds: 300,
      include_scheduled: true,
    });
    assert.equal(morning.status, 200);
    assert.ok(morning.data);
    assert.equal(morning.data.request_source, "discovery");
  } finally {
    tg.restore();
  }
});

test("BOT_COMMANDS omits /label and exposes /profile in the Telegram menu", () => {
  const names = BOT_COMMANDS.map((cmd) => cmd.command);
  assert.ok(!names.includes("label"), "BOT_COMMANDS should not include label");
  assert.ok(names.includes("profile"), "BOT_COMMANDS should include profile");
  const discIdx = names.indexOf("discovery");
  const profIdx = names.indexOf("profile");
  assert.equal(profIdx, discIdx + 1);
});

test("/profile renders unbuilt state, full video taste profile overview/details/sources, rebuild trigger, and rejects unauthorized callbacks", async () => {
  const { env, sql } = setup({
    before0008(db) {
      db.prepare("INSERT INTO Links (profile_url, topic_name) VALUES (?, ?)").run(
        "https://www.tiktok.com/@englishwithlinh",
        "Education and languages",
      );
    },
  });
  const tg = mockTelegram();
  try {
    // 1. Before Runner builds taste profile -> /profile shows unbuilt state with live source count.
    await webhook(env, {
      message: {
        message_id: 401,
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/profile",
      },
    });
    const firstMsg = tg.calls.filter((c) => c.method === "sendMessage").at(-1);
    assert.ok(firstMsg.payload.text.includes("Hồ sơ sở thích của bạn (chưa dựng)"));
    assert.ok(firstMsg.payload.text.includes("1 kênh đã lưu/duyệt"));

    // 2. Commit a built taste profile from local warehouse videos.
    const statusRes = await recApi(env, "/taste-profile/status");
    const rev = statusRes.data.source_revision;
    const commitRes = await recApi(env, "/taste-profile/commit", {
      user_id: "default",
      captured_source_revision: rev,
      warehouse_fingerprint: "abcdef1234567890fedcba",
      source_account_count: 1,
      deterministic_stats_json: {
        source_account_count: 1,
        warehouse_video_count: 42,
        topics: { "education-english-learning": 0.7, "tech-ai": 0.3 },
        spoken_languages: { vi: 0.8, en: 0.2 },
        target_languages: { en: 1.0 },
        content_formats: { talking_head: 0.75, tutorial: 0.25 },
        audio_types: { speech: 0.9, mixed: 0.1 },
        duration_buckets: { "30-90s": 0.65, "<30s": 0.35 },
        quality_grades: { A: 0.6, B: 0.4 },
        platforms: { tiktok: 1.0 },
        creator_types: { individual: 1.0 },
        style_summaries: ["Clear spoken explanations with on-screen examples"],
        negative_signals: {
          dismissed_account_count: 2,
          topics: { "lifestyle-prank": 1.5 },
          creator_types: { aggregator: 2.0 },
          style_summaries: [],
        },
      },
      profile_summary_json: {
        method: "llm_summary",
        preferred_topics: ["education-english-learning", "tech-ai"],
        style_keywords: ["practical", "clear-speech", "structured"],
        soft_avoid_topics: ["lifestyle-prank"],
        soft_avoid_creator_types: ["aggregator"],
        soft_avoid_keywords: ["clickbait"],
        summary_text:
          "Prefers concise Vietnamese-led English and AI tutorials by individual creators.",
      },
      profile_text:
        "Prefers concise Vietnamese-led English and AI tutorials by individual creators.",
    });
    assert.equal(commitRes.status, 200);
    assert.equal(commitRes.data.synced, true);

    // 3. Call /profile again -> overview shows summary, video count, topics, languages, formats, style keywords, soft avoid.
    await webhook(env, {
      message: {
        message_id: 402,
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/profile",
      },
    });
    const builtMsg = tg.calls.filter((c) => c.method === "sendMessage").at(-1);
    assert.ok(builtMsg.payload.text.includes(`Hồ sơ sở thích của bạn (v${rev})`));
    assert.ok(builtMsg.payload.text.includes("42 video đã lưu & phân tích"));
    assert.ok(builtMsg.payload.text.includes("education-english-learning (70%)"));
    assert.ok(builtMsg.payload.text.includes("Tiếng Việt (vi) (80%)"));
    assert.ok(builtMsg.payload.text.includes("practical, clear-speech, structured"));
    assert.ok(builtMsg.payload.text.includes("lifestyle-prank"));

    // 4. Tap "Chi tiết video" -> details view shows quality grades, duration buckets, fingerprint, style highlights.
    await webhook(env, {
      callback_query: {
        id: "cb-prof-details",
        from: { id: 1 },
        message: { message_id: 500, chat: { id: 1, type: "private" } },
        data: "prof:details",
      },
    });
    const detailsEdit = tg.calls.filter((c) => c.method === "editMessageText").at(-1);
    assert.ok(detailsEdit.payload.text.includes("Chi tiết thống kê từ kho video"));
    assert.ok(detailsEdit.payload.text.includes("abcdef123456"));
    assert.ok(detailsEdit.payload.text.includes("A (60%)"));
    assert.ok(detailsEdit.payload.text.includes("30-90s (65%)"));

    // 5. Tap "Kênh nguồn" -> sources view lists durable sources & platform counts.
    await webhook(env, {
      callback_query: {
        id: "cb-prof-sources",
        from: { id: 1 },
        message: { message_id: 500, chat: { id: 1, type: "private" } },
        data: "prof:sources",
      },
    });
    const sourcesEdit = tg.calls.filter((c) => c.method === "editMessageText").at(-1);
    assert.ok(sourcesEdit.payload.text.includes("Kênh nguồn đang xây hồ sơ (1 kênh)"));
    assert.ok(sourcesEdit.payload.text.includes("TikTok (1)"));
    assert.ok(sourcesEdit.payload.text.includes("https://www.tiktok.com/@englishwithlinh"));

    // 6. Tap "Cập nhật từ kho video" -> bumps source_revision once, second tap does not over-bump.
    await webhook(env, {
      callback_query: {
        id: "cb-prof-rebuild-1",
        from: { id: 1 },
        message: { message_id: 500, chat: { id: 1, type: "private" } },
        data: "prof:rebuild",
      },
    });
    const rowAfterRebuild1 = sql
      .prepare(
        "SELECT source_revision, built_revision FROM User_Taste_Profiles WHERE user_id = 'default'",
      )
      .get();
    assert.equal(rowAfterRebuild1.source_revision, rev + 1);
    assert.equal(rowAfterRebuild1.built_revision, rev);
    const rebuildEdit = tg.calls.filter((c) => c.method === "editMessageText").at(-1);
    assert.ok(rebuildEdit.payload.text.includes(`đã dựng v${rev} / nguồn v${rev + 1}`));

    await webhook(env, {
      callback_query: {
        id: "cb-prof-rebuild-2",
        from: { id: 1 },
        message: { message_id: 500, chat: { id: 1, type: "private" } },
        data: "prof:rebuild",
      },
    });
    const rowAfterRebuild2 = sql
      .prepare("SELECT source_revision FROM User_Taste_Profiles WHERE user_id = 'default'")
      .get();
    assert.equal(rowAfterRebuild2.source_revision, rev + 1);

    // 7. Non-admin callback is ignored; non-private group callback is rejected with Unauthorized toast.
    const editsBeforeUnauth = tg.calls.filter((c) => c.method === "editMessageText").length;
    await webhook(env, {
      callback_query: {
        id: "cb-prof-unauth",
        from: { id: 999 },
        message: { message_id: 500, chat: { id: 1, type: "private" } },
        data: "prof:overview",
      },
    });
    assert.equal(tg.calls.filter((c) => c.method === "editMessageText").length, editsBeforeUnauth);

    await webhook(env, {
      callback_query: {
        id: "cb-prof-group",
        from: { id: 1 },
        message: { message_id: 500, chat: { id: -1001, type: "supergroup" } },
        data: "prof:overview",
      },
    });
    const groupAck = tg.calls.filter((c) => c.method === "answerCallbackQuery").at(-1);
    assert.equal(groupAck.payload.callback_query_id, "cb-prof-group");
    assert.equal(groupAck.payload.text, "Unauthorized.");
    assert.equal(tg.calls.filter((c) => c.method === "editMessageText").length, editsBeforeUnauth);
  } finally {
    tg.restore();
  }
});

test("parser recognizes knowledge-only, no_entertainment, min_peak_likes, min_followers, and min_p2_consistency while /discovery enforces high-quality defaults", async () => {
  const parsed = parseRecommendationQuery(
    "chỉ tìm kênh kiến thức đạo đức, tâm lý học, phật giáo, hạn chế tối đa giải trí và nhảy hay hát, có video trên 100k tim, follower 80k, đồng đều trên 85/100",
  );
  assert.equal(parsed.constraints.knowledge_only, true);
  assert.ok(parsed.constraints.exclude_traits.includes("no_entertainment"));
  assert.equal(parsed.constraints.min_peak_likes, 100_000);
  assert.equal(parsed.constraints.min_followers, 80_000);
  assert.equal(parsed.constraints.min_p2_consistency, 85);
  assert.deepEqual(parsed.unresolved_fields, []);
  assert.ok(BOT_COMMANDS.some((cmd) => cmd.command === "weak_accounts"));

  const parsedLabel = parseRecommendationQuery(
    "Chủ đề: thí nghiệm hóa học, giải thích cơ chế\nLoại trừ: giải trí, nhảy hay hát",
  );
  assert.deepEqual(parsedLabel.constraints.exclude_traits, ["no_entertainment"]);
  assert.deepEqual(parsedLabel.unresolved_fields, []);

  const { env } = setup();
  const tg = mockTelegram();
  try {
    await webhook(env, {
      message: {
        message_id: 601,
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/discovery",
      },
    });
    const cardMsg = tg.calls.filter((c) => c.method === "sendMessage").at(-1);
    assert.ok(cardMsg.payload.text.includes("Chỉ kênh kiến thức"));
    assert.ok(cardMsg.payload.text.includes("≥100K tim"));
    assert.ok(cardMsg.payload.text.includes("≥100K follow (TikTok/Douyin)"));
    assert.ok(cardMsg.payload.text.includes("≥50K (YouTube/Bilibili)"));
    assert.ok(cardMsg.payload.text.includes("điểm đồng đều P2 >85/100"));

    // Auto-enqueued discovery with empty prompt enforces knowledge_only, no_entertainment, 100K peak likes, platform followers, and P2 > 85
    const claimed = await recApi(env, "/claim", { lease_seconds: 300 });
    assert.equal(claimed.status, 200);
    assert.equal(claimed.data.request_source, "discovery");
    assert.equal(claimed.data.mode, "query_with_taste");
    assert.equal(claimed.data.parsed_constraints.knowledge_only, true);
    assert.ok(claimed.data.parsed_constraints.exclude_traits.includes("no_entertainment"));
    assert.equal(claimed.data.parsed_constraints.min_peak_likes, 100_000);
    assert.equal(claimed.data.parsed_constraints.min_p2_consistency, 85);
    assert.deepEqual(claimed.data.parsed_constraints.min_followers_by_platform, {
      tiktok: 100_000,
      douyin: 100_000,
      youtube: 50_000,
      bilibili: 50_000,
    });

    // Empty discovery result includes diagnostic failure breakdown
    const finishEmpty = await recApi(env, `/${claimed.data.request_id}/finish`, {
      claim_token: claimed.data.claim_token,
      status: "completed",
      result_summary: {
        scanned_candidates: 25,
        excluded_existing: 4,
        failed_hard_constraints: 8,
        failed_entertainment_or_topic: 3,
        failed_peak_likes: 2,
        failed_followers: 1,
        failed_p2_consistency: 2,
      },
      candidates: [],
    });
    assert.equal(finishEmpty.status, 200);
    const emptyMsg = tg.calls.filter((c) => c.method === "sendMessage").at(-1);
    assert.ok(emptyMsg.payload.text.includes("3 giải trí/lệch kiến thức"));
    assert.ok(emptyMsg.payload.text.includes("2 chưa đủ đỉnh tim"));
    assert.ok(emptyMsg.payload.text.includes("1 chưa đủ follower"));
    assert.ok(emptyMsg.payload.text.includes("2 chưa đạt đồng đều P2 >85/100"));
  } finally {
    tg.restore();
  }
});

test("parser extracts multiple spoken_languages (zh, en, de, ko, ja, es, vi), selects all 4 platforms when zh+non-zh are combined, and /discovery defaults to multilingual education", async () => {
  const multiFree = parseRecommendationQuery(
    "Tìm kênh giáo dục nói tiếng Trung, tiếng Anh, tiếng Đức, tiếng Hàn, tiếng Nhật, tiếng Tây Ban Nha và tiếng Việt",
  );
  assert.equal(multiFree.constraints.spoken_language, null);
  assert.deepEqual(multiFree.constraints.spoken_languages, [
    "zh",
    "en",
    "de",
    "ko",
    "ja",
    "es",
    "vi",
  ]);
  assert.deepEqual(multiFree.selected_platforms, ["tiktok", "youtube", "douyin", "bilibili"]);
  assert.deepEqual(multiFree.unresolved_fields, []);

  const multiLabel = parseRecommendationQuery(
    "Chủ đề: khoa học\nNgôn ngữ nói: tiếng Đức hoặc tiếng Hàn hoặc tiếng Nhật\nĐịnh dạng: video",
  );
  assert.equal(multiLabel.constraints.spoken_language, null);
  assert.deepEqual(multiLabel.constraints.spoken_languages, ["de", "ko", "ja"]);
  assert.deepEqual(multiLabel.selected_platforms, ["tiktok", "youtube"]);

  const { env } = setup();
  const tg = mockTelegram();
  try {
    await webhook(env, {
      message: {
        message_id: 701,
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/discovery",
      },
    });
    const claimed = await recApi(env, "/claim", { lease_seconds: 300 });
    assert.equal(claimed.status, 200);
    assert.deepEqual(claimed.data.parsed_constraints.spoken_languages, [
      "zh",
      "en",
      "de",
      "ko",
      "ja",
      "es",
      "vi",
    ]);
    assert.deepEqual(claimed.data.parsed_constraints.low_weight_languages, ["vi"]);
  } finally {
    tg.restore();
  }
});
