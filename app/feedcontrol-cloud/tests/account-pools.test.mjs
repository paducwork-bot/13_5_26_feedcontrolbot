import assert from "node:assert/strict";
import { test, after } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { randomUUID } from "node:crypto";
const dir = mkdtempSync(join(tmpdir(), "feedcontrol-tests-"));
await build({
  stdin: {
    contents:
      'export {default as app} from "./src/index.ts"; export * from "./src/account-pools.ts";',
    resolveDir: process.cwd(),
  },
  outfile: join(dir, "app.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
});
const { app, importAssessment, decide, level, sourceUrl, enqueue, handlePoolCallback } =
  await import(pathToFileURL(join(dir, "app.mjs")));
after(() => rmSync(dir, { recursive: true, force: true }));
function setup() {
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys=ON;");
  for (const file of readdirSync("migrations")
    .filter((name) => name.endsWith(".sql"))
    .sort())
    sql.exec(readFileSync("migrations/" + file, "utf8"));
  sql.prepare("INSERT INTO Topics VALUES(?,?)").run("Education and languages", 711);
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
      const statement = {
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
      return statement;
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
    env: { DB, ADMIN_USER_ID: "1", BOT_TOKEN: "test", INTERNAL_API_SECRET: "test-secret" },
    sql,
  };
}
function proposal(user = "123") {
  const observed = new Date().toISOString();
  return {
    request_id: randomUUID(),
    platform: "tiktok",
    account_id: user,
    profile_url: `https://www.tiktok.com/@user${user}`,
    handle: "user" + user,
    display_name: "Sample",
    language: ["vi", "en"],
    topics: ["education-english-learning"],
    consistency_score: 90,
    observed_at: observed,
    latest_post_at: observed,
    followers: 10,
    total_likes: null,
    evidence_summary: "English learning in repeated captions",
    method_version: "manual.v1",
    coverage: "sample",
    posts: [
      {
        post_id: "post" + user,
        post_url: `https://www.tiktok.com/@user${user}/video/123`,
        published_at: observed,
        caption: "English lesson",
        views: 10,
        likes: 1,
        shares: null,
        comments: 0,
        topic_id: "education-english-learning",
        language: "en",
      },
    ],
  };
}
async function request(env, path, payload, secret = "test-secret") {
  const response = await app.request(
    "https://local/api/catalog" + path,
    {
      method: payload === undefined ? "GET" : "POST",
      headers: { "x-api-secret": secret, "content-type": "application/json" },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    },
    env,
  );
  return { status: response.status, data: await response.json() };
}
test("validation rejects unknown identity, taxonomy, overlarge labels and negative metrics", async () => {
  const { env, sql } = setup();
  for (const change of [
    { account_id: "" },
    { platform: "facebook" },
    { profile_url: "https://evil.example/path" },
    { topics: ["nonexistent"] },
    { language: ["en", "vi", "zh"] },
    { followers: -1 },
    { consistency_score: 101 },
  ])
    await assert.rejects(importAssessment(env, { ...proposal(), ...change }));
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Accounts").get().n, 0);
  assert.equal(level(null), "unknown");
  assert.equal(level(79), "medium");
  assert.equal(level(80), "high");
  assert.equal(sourceUrl("https://youtu.be/abc?si=tracking").url, "https://youtu.be/abc");
  assert.equal(
    sourceUrl("https://m.tiktok.com/@mobileuser?is_from_webapp=1").url,
    "https://m.tiktok.com/@mobileuser",
  );
});
test("idempotent import preserves snapshot, rejects request-ID reuse with different evidence", async () => {
  const { env, sql } = setup();
  const p = proposal();
  await importAssessment(env, p);
  await importAssessment(env, p);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Account_Snapshots").get().n, 1);
  await assert.rejects(importAssessment(env, { ...p, followers: 15 }));
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Links").get().n, 0);
});
test("approve is atomic and repeated/conflicting decisions cannot overwrite", async () => {
  const { env, sql } = setup();
  const p = proposal();
  await importAssessment(env, p);
  const decisions = await Promise.all([
    decide(env, p.request_id, "approved", "1"),
    decide(env, p.request_id, "rejected", "1"),
  ]);
  assert.equal(decisions[0], decisions[1]);
  const won = decisions[0] === "approved";
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Pool_Memberships").get().n, won ? 1 : 0);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Links").get().n, won ? 1 : 0);
  assert.equal(await decide(env, p.request_id, "approved", "1"), decisions[0]);
});
test("pool membership follows small topics, not language combinations", async () => {
  const { env, sql } = setup();
  const p = {
    ...proposal(),
    language: ["vi", "en"],
    topics: ["education-english-learning", "education-exam-preparation", "education-pronunciation"],
  };
  await importAssessment(env, p);
  assert.equal(await decide(env, p.request_id, "approved", "1"), "approved");
  assert.deepEqual(
    sql
      .prepare("SELECT pool_id FROM Pool_Memberships ORDER BY pool_id")
      .all()
      .map((row) => row.pool_id),
    ["education-english-learning", "education-exam-preparation", "education-pronunciation"],
  );
});
test("old assessment superseded; new approval replaces old pool memberships", async () => {
  const { env, sql } = setup();
  const p = proposal();
  await importAssessment(env, p);
  await decide(env, p.request_id, "approved", "1");
  const updated = { ...p, request_id: randomUUID(), topics: ["education-exam-preparation"] };
  await importAssessment(env, updated);
  await decide(env, updated.request_id, "approved", "1");
  assert.equal(
    sql
      .prepare("SELECT COUNT(*) n FROM Pool_Memberships WHERE pool_id LIKE '%english-learning'")
      .get().n,
    0,
  );
  const newer = { ...updated, request_id: randomUUID() };
  await importAssessment(env, newer);
  const newest = { ...updated, request_id: randomUUID() };
  await importAssessment(env, newest);
  assert.equal(await decide(env, newer.request_id, "approved", "1"), "superseded");
});
test("51st approval is blocked without overfilling a pool or activating an unroutable account", async () => {
  const { env, sql } = setup();
  for (let i = 1; i <= 51; i++) {
    const p = { ...proposal(String(i)), language: ["en"] };
    await importAssessment(env, p);
    if (i <= 50) await decide(env, p.request_id, "approved", "1");
    else await assert.rejects(decide(env, p.request_id, "approved", "1"), /pool_capacity/);
  }
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Pool_Memberships").get().n, 50);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Links").get().n, 50);
  assert.equal(
    sql.prepare("SELECT monitoring_status FROM Accounts WHERE account_key='tiktok:51'").get()
      .monitoring_status,
    "candidate",
  );
  const blockedReview = sql
    .prepare("SELECT assessment_id FROM Account_Assessments WHERE account_key='tiktok:51'")
    .get().assessment_id;
  assert.equal(
    sql.prepare("SELECT status FROM Account_Reviews WHERE review_id=?").get(blockedReview).status,
    "pending_review",
  );
});
test("cross-account post attribution rolls back import", async () => {
  const { env, sql } = setup();
  const a = proposal("1");
  await importAssessment(env, a);
  const b = proposal("2");
  b.posts = a.posts;
  await assert.rejects(importAssessment(env, b));
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Accounts").get().n, 1);
});
test("API auth and atomic job leasing", async () => {
  const { env, sql } = setup();
  assert.equal((await request(env, "/accounts", undefined, "bad")).status, 401);
  await enqueue(env, "https://vt.tiktok.com/demo");
  await enqueue(env, "https://vt.tiktok.com/demo");
  const a = await request(env, "/jobs/claim", {});
  const b = await request(env, "/jobs/claim", {});
  assert.ok(a.data.claim_token);
  assert.equal(b.data, null);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Intake_Jobs").get().n, 1);
  assert.equal(
    (
      await request(env, `/jobs/${a.data.job_id}/finish`, {
        status: "completed",
        claim_token: "wrong",
      })
    ).data.ok,
    false,
  );
});
test("access error never removes a link; separated explicit not-found checks do", async () => {
  const { env, sql } = setup();
  const url = "https://www.tiktok.com/@demo";
  sql.prepare("INSERT INTO Links VALUES(?,?,?)").run("l", url, "Education and languages");
  sql
    .prepare(
      "INSERT INTO Accounts(account_key,platform,platform_account_id,profile_url) VALUES(?,?,?,?)",
    )
    .run("tiktok:demo", "tiktok", "demo", url);
  sql.prepare("INSERT INTO Catalog_Routes VALUES(?,?,?)").run("tiktok:demo", "l", url);
  const old = new Date(Date.now() - 2 * 86400000).toISOString();
  sql
    .prepare("INSERT INTO Account_Checks VALUES(?,?,?,'not_found',NULL,0,'platform page')")
    .run("old", url, old);
  const bad = await request(env, "/checks", {
    check_id: "failure",
    profile_url: url,
    observed_at: new Date().toISOString(),
    access_status: "access_error",
    evidence: "captcha",
  });
  assert.equal(bad.data.action, "none");
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Links").get().n, 1);
  const absent = await request(env, "/checks", {
    check_id: "second",
    profile_url: url,
    observed_at: new Date().toISOString(),
    access_status: "not_found",
    evidence: "account-not-found page",
  });
  assert.equal(absent.data.action, "removed_not_found");
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Links").get().n, 0);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Catalog_Routes").get().n, 0);
});
test("approval rejects missing labels and foreign Telegram users cannot decide", async () => {
  const { env, sql } = setup();
  const p = { ...proposal(), language: [] };
  await importAssessment(env, p);
  await assert.rejects(decide(env, p.request_id, "approved", "1"));
  const response = await app.request(
    "https://local/webhook",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        callback_query: {
          id: "q",
          from: { id: 99 },
          data: `review:a:${p.request_id}`,
          message: { chat: { id: 99, type: "private" }, message_id: 1 },
        },
      }),
    },
    env,
  );
  assert.equal(response.status, 200);
  assert.equal(sql.prepare("SELECT status FROM Account_Reviews").get().status, "pending_review");
});
test("intervening accessible check resets not-found removal streak", async () => {
  const { env, sql } = setup();
  const url = "https://www.tiktok.com/@recovered";
  sql.prepare("INSERT INTO Links VALUES(?,?,?)").run("l2", url, "Education and languages");
  const threeDaysAgo = new Date(Date.now() - 3 * 86400000).toISOString();
  const oneDayAgo = new Date(Date.now() - 86400000).toISOString();
  sql
    .prepare("INSERT INTO Account_Checks VALUES(?,?,?,'not_found',NULL,0,'old not-found')")
    .run("nf1", url, threeDaysAgo);
  sql
    .prepare("INSERT INTO Account_Checks VALUES(?,?,?,'accessible',NULL,1,'recovered')")
    .run("ok1", url, oneDayAgo);
  const res = await request(env, "/checks", {
    check_id: "nf2",
    profile_url: url,
    observed_at: new Date().toISOString(),
    access_status: "not_found",
    evidence: "transient not-found",
  });
  assert.equal(res.data.action, "none");
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Links WHERE profile_url=?").get(url).n, 1);
});
test("webhook enforces X-Telegram-Bot-Api-Secret-Token when WEBHOOK_SECRET is configured", async () => {
  const { env } = setup();
  const securedEnv = { ...env, WEBHOOK_SECRET: "hook-secret-123" };
  const missing = await app.request(
    "https://local/webhook",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    },
    securedEnv,
  );
  assert.equal(missing.status, 401);
  const wrong = await app.request(
    "https://local/webhook",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": "wrong-secret",
      },
      body: JSON.stringify({}),
    },
    securedEnv,
  );
  assert.equal(wrong.status, 401);
  const valid = await app.request(
    "https://local/webhook",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": "hook-secret-123",
      },
      body: JSON.stringify({}),
    },
    securedEnv,
  );
  assert.equal(valid.status, 200);
});
test("discovery is paused by default and can be re-enabled explicitly with ENABLE_ACCOUNT_DISCOVERY=1", async () => {
  const { env, sql } = setup();
  sql
    .prepare(
      "INSERT INTO Discovery_Policies(policy_id,platform,language_code,topic_id,keywords,enabled) VALUES(?,?,?,?,?,1)",
    )
    .run(
      "tiktok:vi:education-english-learning",
      "tiktok",
      "vi",
      "education-english-learning",
      "english",
    );

  // Default (flag unset): GET returns empty list, POST is rejected (403), /discover notifies paused without writing.
  const disabledGet = await request(env, "/discovery");
  assert.equal(disabledGet.status, 200);
  assert.deepEqual(disabledGet.data, []);
  const disabledPost = await request(env, "/discovery/tiktok:vi:education-english-learning", {
    urls: ["https://www.tiktok.com/@fresh1"],
  });
  assert.equal(disabledPost.status, 403);
  assert.equal(disabledPost.data.error, "discovery_disabled");

  const pausedReply = await sendPrivateText(
    env,
    "/discover tiktok vi education-english-learning english",
    42,
  );
  assert.match(pausedReply[0], /currently paused/i);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Discovery_Policies").get().n, 1);

  // Explicitly re-enabled: GET returns policy, POST queues fresh candidates, /discover --auto still rejected.
  const enabledEnv = { ...env, ENABLE_ACCOUNT_DISCOVERY: "1" };
  const enabledGet = await request(enabledEnv, "/discovery");
  assert.equal(enabledGet.status, 200);
  assert.equal(enabledGet.data.length, 1);
  const queued = await request(enabledEnv, "/discovery/tiktok:vi:education-english-learning", {
    urls: ["https://www.tiktok.com/@fresh1", "https://m.tiktok.com/@fresh2"],
  });
  assert.equal(queued.status, 200);
  assert.equal(queued.data.queued, 2);

  const autoRejected = await sendPrivateText(
    enabledEnv,
    "/discover tiktok vi education-english-learning english --auto",
    43,
  );
  assert.match(autoRejected[0], /Auto-approve is disabled/);
});
test("shared jobs notify private chat without auto topics and ignore legacy discovery rows while paused", async () => {
  const { env, sql } = setup();
  env.GROUP_CHAT_ID = "-100999";
  // Historical queued discovery job and pending discovery review remain ignored while paused.
  sql
    .prepare(
      "INSERT INTO Intake_Jobs(job_id,source_url,platform,source,policy_id,status) VALUES(?,?,?,?,?,?)",
    )
    .run(
      "disc-job",
      "https://www.tiktok.com/@disc1",
      "tiktok",
      "discovery",
      "tiktok:vi:edu",
      "queued",
    );
  const legacyDiscProposal = proposal("legacy-disc");
  const legacyDiscReview = await importAssessment(env, legacyDiscProposal);
  sql
    .prepare(
      "INSERT INTO Intake_Jobs(job_id,source_url,platform,source,status,result_ref) VALUES(?,?,?,?,?,?)",
    )
    .run(
      "disc-done",
      legacyDiscProposal.profile_url,
      "tiktok",
      "discovery",
      "completed",
      legacyDiscReview,
    );

  const reviewCheck = await sendPrivateText(env, "/review_accounts", 900);
  assert.equal(reviewCheck[0], "No pending account reviews.");

  await enqueue(env, "https://vt.tiktok.com/shared1", "shared", null, "shared-job");
  const firstClaim = await request(env, "/jobs/claim", {});
  assert.equal(firstClaim.data.job_id, "shared-job");
  // Claiming again ignores the legacy queued discovery job.
  assert.equal((await request(env, "/jobs/claim", {})).data, null);

  const emptyTopicProposal = { ...proposal("777"), topics: [], language: ["vi"] };
  const imported = await request(env, "/assessments", emptyTopicProposal);
  assert.equal(imported.status, 200);
  assert.equal(imported.data.review_chat_id, env.ADMIN_USER_ID);
  await request(env, `/jobs/${firstClaim.data.job_id}/finish`, {
    status: "completed",
    claim_token: firstClaim.data.claim_token,
    review_id: imported.data.review_id,
  });

  const sentPayloads = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    sentPayloads.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const notified = await request(env, "/notify", {});
    assert.equal(notified.data.processed, 1);
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].chat_id, "1");
    assert.match(sentPayloads[0].text, /unknown \(needs \/label\)/);
    assert.match(sentPayloads[0].text, /\/label /);
    assert.deepEqual(
      sentPayloads[0].reply_markup.inline_keyboard[0].map((button) => button.text),
      ["Approve", "Reject"],
    );
    assert.equal(
      sql
        .prepare("SELECT status, notification_status FROM Account_Reviews WHERE review_id=?")
        .get(imported.data.review_id).status,
      "pending_review",
    );
    assert.equal(
      sql
        .prepare("SELECT COUNT(*) n FROM Account_Review_Messages WHERE review_id=?")
        .get(imported.data.review_id).n,
      1,
    );

    // Failed shared job notifies admin private chat with error code.
    await enqueue(env, "https://vt.tiktok.com/broken1", "shared", null, "broken-job");
    const brokenClaim = await request(env, "/jobs/claim", {});
    assert.equal(brokenClaim.data.job_id, "broken-job");
    const finishRes = await request(env, `/jobs/${brokenClaim.data.job_id}/finish`, {
      status: "failed",
      claim_token: brokenClaim.data.claim_token,
      error_code: "not_found",
    });
    assert.equal(finishRes.data.ok, true);
    assert.equal(sentPayloads.length, 2);
    assert.equal(sentPayloads[1].chat_id, "1");
    assert.match(sentPayloads[1].text, /Could not evaluate https:\/\/vt\.tiktok\.com\/broken1/);
    assert.match(sentPayloads[1].text, /Error: not_found/);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Manually sharing a URL that previously had a legacy queued or pending discovery row queues cleanly.
  const resendDiscQueued = await sendPrivateText(env, "https://www.tiktok.com/@disc1", 901);
  assert.match(resendDiscQueued[0], /^Queued 1 link\(s\)\./);
  assert.equal(
    sql.prepare("SELECT status, error_code FROM Intake_Jobs WHERE job_id='disc-job'").get().status,
    "failed",
  );
  const resendDiscPending = await sendPrivateText(env, legacyDiscProposal.profile_url, 902);
  assert.match(resendDiscPending[0], /^Queued 1 link\(s\)\./);
});
test("Level 2 deep profile, creator, audience, and style metadata persist, render on review card, and survive /label", async () => {
  const { env, sql } = setup();
  const base = proposal("deep2");
  const deepPayload = {
    ...base,
    bio: "Tiếng Anh thực chiến cho người đi làm 22-35 tuổi",
    bio_link: "https://example.com/english",
    verified: true,
    content_count: 85,
    following_count: 12,
    region: "VN",
    is_commercial: false,
    profile_stats: {
      post_count: 20,
      median_duration_sec: 72,
      collect_per_view_pct: 2.4,
      posts_per_week: 3.5,
    },
    evidence_depth: "deep_video_sample",
    inspected_video_count: 3,
    creator_type: "individual",
    creator_gender: "female",
    creator_age_group: "young_adult",
    commercial_intent: "pure_content",
    audience_gender: "all",
    audience_age_groups: ["young_adult", "adult"],
    audience_confidence: "high",
    style_summary: "Giọng thực chiến, giải thích rõ ràng có ví dụ đời sống.",
    audience_summary: "Chủ kênh nữ trẻ dạy tiếng Anh cho cả nam nữ đi làm 20-35 tuổi.",
    posts: [
      {
        ...base.posts[0],
        kind: "video",
        duration_ms: 72000,
        collects: 890,
        tags: ["hoctienganh", "english"],
        music_title: "Original Sound - Sample",
        is_original_sound: true,
        transcript_excerpt: "Hôm nay mình học 5 mẫu câu họp với sếp bằng tiếng Anh.",
        transcript_source: "mlx_whisper",
        ocr_excerpt: "5 câu tiếng Anh công sở",
      },
    ],
  };

  const reviewId = await importAssessment(env, deepPayload);
  const snap = sql.prepare("SELECT * FROM Account_Snapshots WHERE snapshot_id=?").get(reviewId);
  assert.equal(snap.bio, deepPayload.bio);
  assert.equal(snap.verified, 1);
  assert.equal(snap.content_count, 85);
  assert.equal(snap.region, "VN");

  const assess = sql
    .prepare("SELECT * FROM Account_Assessments WHERE assessment_id=?")
    .get(reviewId);
  assert.equal(assess.evidence_depth, "deep_video_sample");
  assert.equal(assess.inspected_video_count, 3);
  assert.equal(assess.creator_type, "individual");
  assert.equal(assess.creator_gender, "female");
  assert.equal(assess.commercial_intent, "pure_content");
  assert.equal(assess.audience_gender, "all");
  assert.deepEqual(JSON.parse(assess.audience_age_groups), ["young_adult", "adult"]);
  assert.equal(assess.audience_confidence, "high");

  const obs = sql.prepare("SELECT * FROM Post_Observations WHERE assessment_id=?").get(reviewId);
  assert.equal(obs.collects, 890);
  assert.equal(obs.duration_ms, 72000);
  assert.equal(obs.transcript_source, "mlx_whisper");
  assert.match(obs.transcript_excerpt, /họp với sếp/);
  assert.equal(obs.ocr_excerpt, "5 câu tiếng Anh công sở");

  // Review card includes bio, evidence depth, creator, audience, style, and saves.
  const sent = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }));
  };
  try {
    await request(env, "/notify", {});
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /\[verified\]/);
  assert.match(sent[0].text, /Bio: Tiếng Anh thực chiến/);
  assert.match(sent[0].text, /Evidence: deep_video_sample \(3 videos\)/);
  assert.match(
    sent[0].text,
    /Creator: individual \| gender: female \| age: young_adult \| intent: pure_content/,
  );
  assert.match(sent[0].text, /Audience: gender: all \| age: young_adult, adult \(conf: high\)/);
  assert.match(sent[0].text, /Style: Giọng thực chiến/);
  assert.match(sent[0].text, /save rate: 2\.4%/);

  // /label preserves Level 2 snapshot, creator, audience, and style metadata.
  const relabelReplies = await sendPrivateText(
    env,
    `/label ${reviewId} vi,en education-english-learning,education-vocabulary`,
    502,
  );
  assert.match(relabelReplies[0], /Bio: Tiếng Anh thực chiến/);
  assert.match(relabelReplies[0], /Creator: individual \| gender: female/);
  assert.match(relabelReplies[0], /Audience: gender: all \| age: young_adult, adult/);

  // Validation rejects invalid enum values cleanly.
  await assert.rejects(
    importAssessment(env, { ...proposal("bad-enum"), creator_gender: "alien" }),
    /Invalid creator_gender/,
  );
  await assert.rejects(
    importAssessment(env, { ...proposal("bad-age"), audience_age_groups: ["centenarian"] }),
    /Unknown array enum value/,
  );
});
test("review decision edits every recorded Telegram copy", async () => {
  const { env, sql } = setup();
  const p = proposal("multi-message");
  const imported = await importAssessment(env, p);
  sql
    .prepare("INSERT INTO Account_Review_Messages(review_id,chat_id,message_id) VALUES(?,?,?)")
    .run(imported, "-100999", 77);
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 88 } }));
  };
  try {
    await handlePoolCallback(env, {
      id: "callback-multi",
      from: { id: 1 },
      data: `review:a:${imported}`,
      message: { chat: { id: 1, type: "private" }, message_id: 88 },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  const edits = calls.filter((body) => body.message_id === 77 || body.message_id === 88);
  assert.deepEqual(
    edits.map((body) => [body.chat_id, body.message_id]),
    [
      ["1", 88],
      ["-100999", 77],
    ],
  );
  assert.equal(
    sql.prepare("SELECT status FROM Account_Reviews WHERE review_id=?").get(imported).status,
    "approved",
  );
});
test("blocked approval preserves shared review actions and can still be rejected", async () => {
  const { env, sql } = setup();
  const p = { ...proposal("shared-unlabeled"), topics: [], language: [] };
  await importAssessment(env, p);
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ method: String(url).split("/").at(-1), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: true }));
  };
  try {
    const callback = {
      id: "callback-test",
      from: { id: 1 },
      data: `review:a:${p.request_id}`,
      message: { chat: { id: 1, type: "private" }, message_id: 1 },
    };
    await handlePoolCallback(env, callback);
    assert.equal(sql.prepare("SELECT status FROM Account_Reviews").get().status, "pending_review");
    assert.deepEqual(
      requests.map((r) => r.method),
      ["answerCallbackQuery"],
    );
    assert.equal(requests[0].body.show_alert, true);
    assert.match(requests[0].body.text, /Labels/);
    await handlePoolCallback(env, { ...callback, data: `review:r:${p.request_id}` });
    assert.equal(sql.prepare("SELECT status FROM Account_Reviews").get().status, "rejected");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

async function sendPrivateText(env, text, messageId = 100) {
  const payloads = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    payloads.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true, result: { message_id: messageId + 1 } }), {
      headers: { "content-type": "application/json" },
    });
  };
  try {
    await app.request(
      "https://local/webhook",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: {
            chat: { type: "private", id: 1 },
            from: { id: 1 },
            message_id: messageId,
            text,
          },
        }),
      },
      env,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  return payloads.map((p) => p.text).filter(Boolean);
}

test("shared intake detects queued, running, pending review, monitored, rejected, and archived duplicates", async () => {
  const { env, sql } = setup();

  // 1. Fresh link queues once; repeated link (and host/case variant) reports Already queued / Already running.
  const firstReply = await sendPrivateText(env, "https://www.tiktok.com/@median.lab", 101);
  assert.match(firstReply[0], /^Queued 1 link\(s\)\./);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Intake_Jobs").get().n, 1);

  const queuedDup = await sendPrivateText(env, "https://tiktok.com/@Median.Lab", 102);
  assert.match(queuedDup[0], /No new links queued\./);
  assert.match(queuedDup[0], /Already queued: https:\/\/www\.tiktok\.com\/@Median\.Lab/i);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Intake_Jobs").get().n, 1);

  const claim = await request(env, "/jobs/claim", {});
  const runningDup = await sendPrivateText(env, "https://www.tiktok.com/@median.lab", 103);
  assert.match(runningDup[0], /Already running: https:\/\/www\.tiktok\.com\/@median\.lab/);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Intake_Jobs").get().n, 1);

  // 2. When SHARED_INTAKE_AUTO_APPROVE is off, a finished job stays pending_review.
  const manualEnv = { ...env, SHARED_INTAKE_AUTO_APPROVE: "0" };
  const p = {
    ...proposal("median"),
    profile_url: "https://www.tiktok.com/@median.lab",
    handle: "median.lab",
  };
  const reviewId = await importAssessment(manualEnv, p);
  await request(manualEnv, `/jobs/${claim.data.job_id}/finish`, {
    status: "completed",
    claim_token: claim.data.claim_token,
    review_id: reviewId,
  });
  const pendingDup = await sendPrivateText(manualEnv, "https://www.tiktok.com/@median.lab", 104);
  assert.match(pendingDup[0], /Pending review: https:\/\/www\.tiktok\.com\/@median\.lab/);
  assert.match(pendingDup[0], new RegExp(reviewId));
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Intake_Jobs").get().n, 1);

  // 3. After approval, resending profile or video URL reports Already monitored with topic and pool.
  await decide(env, reviewId, "approved", "1");
  const monitoredDup = await sendPrivateText(
    env,
    "https://www.tiktok.com/@median.lab/video/7400000000000",
    105,
  );
  assert.match(monitoredDup[0], /Already monitored: https:\/\/www\.tiktok\.com\/@median\.lab/);
  assert.match(monitoredDup[0], /topic: Education and languages/);
  assert.match(monitoredDup[0], /pools: education-english-learning/);
  assert.match(monitoredDup[0], /\/intake --recheck/);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Intake_Jobs").get().n, 1);

  // 4. Explicit /intake --recheck forces re-evaluation while still preventing concurrent duplicates.
  const forced = await sendPrivateText(
    env,
    "/intake --recheck https://www.tiktok.com/@median.lab",
    106,
  );
  assert.match(forced[0], /Queued 1 link\(s\) for re-evaluation\./);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Intake_Jobs").get().n, 2);

  const forcedAgain = await sendPrivateText(
    env,
    "/intake --recheck https://www.tiktok.com/@median.lab",
    107,
  );
  assert.match(forcedAgain[0], /Already queued:/);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Intake_Jobs").get().n, 2);

  // 5. Legacy link present only in Links table is detected as Already monitored.
  sql
    .prepare("INSERT INTO Links VALUES(?,?,?)")
    .run("legacy-1", "https://www.tiktok.com/@legacy.only", "Education and languages");
  const legacyDup = await sendPrivateText(env, "https://www.tiktok.com/@legacy.only", 108);
  assert.match(legacyDup[0], /Already monitored: https:\/\/www\.tiktok\.com\/@legacy\.only/);
  assert.match(legacyDup[0], /topic: Education and languages/);

  // 6. Previously rejected account is detected and not queued by default.
  const rej = {
    ...proposal("rej"),
    profile_url: "https://www.tiktok.com/@rejected.acc",
    handle: "rejected.acc",
  };
  await importAssessment(env, rej);
  await decide(env, rej.request_id, "rejected", "1");
  const rejectedDup = await sendPrivateText(env, "https://www.tiktok.com/@rejected.acc", 109);
  assert.match(rejectedDup[0], /Previously rejected: https:\/\/www\.tiktok\.com\/@rejected\.acc/);
  assert.match(rejectedDup[0], /\/intake --recheck/);

  // 7. Archived account is detected and not queued by default.
  sql
    .prepare(
      "INSERT INTO Accounts(account_key,platform,platform_account_id,handle,profile_url,monitoring_status) VALUES(?,?,?,?,?,?)",
    )
    .run(
      "tiktok:arch",
      "tiktok",
      "arch",
      "archived.acc",
      "https://www.tiktok.com/@archived.acc",
      "archived",
    );
  const archivedDup = await sendPrivateText(env, "https://www.tiktok.com/@archived.acc", 110);
  assert.match(archivedDup[0], /Archived account: https:\/\/www\.tiktok\.com\/@archived\.acc/);
});

test("short link dedupe via completed job, failed link retry, and /api/catalog/intake status", async () => {
  const { env, sql } = setup();

  // Completed short link resolves to approved account on resend.
  await enqueue(env, "https://vt.tiktok.com/shortok", "shared", null, "short-job");
  const claim = await request(env, "/jobs/claim", {});
  const p = {
    ...proposal("short"),
    profile_url: "https://www.tiktok.com/@short.owner",
    handle: "short.owner",
  };
  const reviewId = await importAssessment(env, p);
  await decide(env, reviewId, "approved", "1");
  await request(env, `/jobs/${claim.data.job_id}/finish`, {
    status: "completed",
    claim_token: claim.data.claim_token,
    review_id: reviewId,
  });

  const shortResend = await sendPrivateText(env, "https://vt.tiktok.com/shortok", 201);
  assert.match(shortResend[0], /Already monitored: https:\/\/www\.tiktok\.com\/@short\.owner/);

  const apiDup = await request(env, "/intake", { url: "https://vt.tiktok.com/shortok" });
  assert.equal(apiDup.status, 200);
  assert.equal(apiDup.data.duplicate, true);
  assert.equal(apiDup.data.status, "already_monitored");

  // Failed link can be retried cleanly.
  await enqueue(env, "https://www.tiktok.com/@retry.me", "shared", null, "failed-job");
  const failClaim = await request(env, "/jobs/claim", {});
  await request(env, `/jobs/${failClaim.data.job_id}/finish`, {
    status: "failed",
    claim_token: failClaim.data.claim_token,
    error_code: "tiktok_profile_requires_login_or_verification",
  });
  const retryReply = await sendPrivateText(env, "https://www.tiktok.com/@retry.me", 202);
  assert.match(retryReply[0], /^Queued 1 link\(s\)\./);

  // Mixed message with fresh link, duplicate in message, monitored link, and unsupported link.
  const mixedReply = await sendPrivateText(
    env,
    [
      "https://www.tiktok.com/@brand.new",
      "https://tiktok.com/@brand.new",
      "https://www.tiktok.com/@short.owner",
      "https://example.com/nope",
    ].join("\n"),
    203,
  );
  assert.match(mixedReply[0], /Queued 1 link\(s\) \(skipped 1 unsupported\)\./);
  assert.match(mixedReply[0], /Skipped 2 duplicate link\(s\):/);
  assert.match(mixedReply[0], /Duplicate in message: https:\/\/www\.tiktok\.com\/@brand\.new/);
  assert.match(mixedReply[0], /Already monitored: https:\/\/www\.tiktok\.com\/@short\.owner/);
  assert.equal(
    sql
      .prepare("SELECT COUNT(*) n FROM Intake_Jobs WHERE source_url=?")
      .get("https://www.tiktok.com/@brand.new").n,
    1,
  );
});

async function sendWebhook(env, update) {
  const calls = [];
  const originalFetch = globalThis.fetch;
  let nextMsgId = 500;
  globalThis.fetch = async (url, init) => {
    const method = String(url).split("/").at(-1);
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    const result = method === "sendMessage" ? { message_id: nextMsgId++ } : true;
    return new Response(JSON.stringify({ ok: true, result }), {
      headers: { "content-type": "application/json" },
    });
  };
  try {
    await app.request(
      "https://local/webhook",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(update),
      },
      env,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  return calls;
}

function privateMessageUpdate(text, messageId = 300, userId = 1) {
  return {
    message: {
      chat: { type: "private", id: userId },
      from: { id: userId },
      message_id: messageId,
      text,
    },
  };
}

function privateCallbackUpdate(data, messageId = 500, userId = 1) {
  return {
    callback_query: {
      id: `cb-${messageId}-${data.slice(0, 16)}`,
      from: { id: userId },
      data,
      message: { chat: { type: "private", id: userId }, message_id: messageId },
    },
  };
}

test("interactive /intake flow prompts for links, previews duplicates, confirms/rechecks, and supports quick recheck button", async () => {
  const { env, sql } = setup();
  // Seed one already-monitored account.
  sql
    .prepare("INSERT INTO Links VALUES(?,?,?)")
    .run("l-exist", "https://www.tiktok.com/@existing.creator", "Education and languages");

  // Step 1: /intake with no args opens interactive wait_links prompt.
  const step1 = await sendWebhook(env, privateMessageUpdate("/intake", 301));
  const promptMsg = step1.find((c) => c.method === "sendMessage");
  assert.match(promptMsg.body.text, /Send account or video links to evaluate/);
  assert.equal(
    sql.prepare("SELECT action FROM Admin_State WHERE user_id='1'").get().action,
    "intake_wait_links",
  );

  // Step 2: send a mix of 1 new link + 1 existing monitored link in follow-up message.
  const step2 = await sendWebhook(
    env,
    privateMessageUpdate(
      "https://www.tiktok.com/@fresh.creator\nhttps://www.tiktok.com/@existing.creator",
      302,
    ),
  );
  const confirmMsg = step2.find((c) => c.method === "sendMessage");
  assert.match(confirmMsg.body.text, /Ready to evaluate \(1\):/);
  assert.match(confirmMsg.body.text, /Already in system — can recheck \(1\):/);
  const buttons = confirmMsg.body.reply_markup.inline_keyboard.flat();
  const confirmAllBtn = buttons.find((b) => b.text.includes("Confirm all + Recheck (2)"));
  const queueNewBtn = buttons.find((b) => b.text.includes("Queue new only (1)"));
  assert.ok(confirmAllBtn && queueNewBtn);
  assert.equal(
    sql.prepare("SELECT action FROM Admin_State WHERE user_id='1'").get().action,
    "intake_confirm",
  );

  // Step 3: tap Confirm all + Recheck -> queues both links and clears Admin_State.
  const step3 = await sendWebhook(env, privateCallbackUpdate(confirmAllBtn.callback_data, 501));
  const editMsg = step3.find((c) => c.method === "editMessageText");
  assert.match(editMsg.body.text, /Queued 2 link\(s\) for re-evaluation\./);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Intake_Jobs").get().n, 2);
  assert.equal(sql.prepare("SELECT action FROM Admin_State WHERE user_id='1'").get(), undefined);

  // Reusing the same confirm token is rejected cleanly.
  const reuse = await sendWebhook(env, privateCallbackUpdate(confirmAllBtn.callback_data, 501));
  const reuseAlert = reuse.find((c) => c.method === "answerCallbackQuery");
  assert.equal(reuseAlert.body.show_alert, true);
  assert.match(reuseAlert.body.text, /expired/i);

  // Direct paste of an already-monitored link attaches a one-tap Recheck button.
  sql
    .prepare("INSERT INTO Links VALUES(?,?,?)")
    .run("l-quick", "https://www.tiktok.com/@quick.recheck", "Education and languages");
  const directDup = await sendWebhook(
    env,
    privateMessageUpdate("https://www.tiktok.com/@quick.recheck", 303),
  );
  const dupMsg = directDup.find((c) => c.method === "sendMessage");
  const quickBtn = dupMsg.body.reply_markup.inline_keyboard.flat()[0];
  assert.equal(quickBtn.text, "Recheck (1)");
  const quickRes = await sendWebhook(env, privateCallbackUpdate(quickBtn.callback_data, 502));
  const quickEdit = quickRes.find((c) => c.method === "editMessageText");
  assert.match(quickEdit.body.text, /Queued 1 link\(s\) for re-evaluation\./);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Intake_Jobs").get().n, 3);
});

test("interactive /label wizard supports review card Label button, language toggle, keyword search, confirm, and preserves Level 2 data", async () => {
  const { env, sql } = setup();
  const p = {
    ...proposal("wiz-1"),
    language: [],
    topics: [],
    bio: "Chia sẻ học tiếng Anh thực chiến",
    evidence_depth: "deep_video_sample",
    inspected_video_count: 2,
    creator_type: "individual",
    creator_gender: "female",
    style_summary: "Giải thích rõ ràng, gần gũi.",
  };
  const oldReviewId = await importAssessment(env, p);

  // Notify card has Label button on row 1 alongside Open profile.
  const notified = await sendWebhook(env, privateMessageUpdate("/review_accounts", 401));
  const card = notified.find((c) => c.method === "sendMessage");
  const row1 = card.body.reply_markup.inline_keyboard[1];
  assert.equal(row1[0].text, "Label");
  assert.equal(row1[0].callback_data, `review:l:${oldReviewId}`);

  // Clicking Label opens the wizard on step 1 (languages).
  const openRes = await sendWebhook(env, privateCallbackUpdate(`review:l:${oldReviewId}`, 500));
  const wizMsg = openRes.find((c) => c.method === "sendMessage");
  assert.match(wizMsg.body.text, /Label account:/);
  assert.match(wizMsg.body.text, /Step 1\/2: Tap languages/);

  // Toggle vi and en languages.
  await sendWebhook(env, privateCallbackUpdate("label:lang:vi", 500));
  const lang2 = await sendWebhook(env, privateCallbackUpdate("label:lang:en", 500));
  const langEdit = lang2.find((c) => c.method === "editMessageText");
  assert.match(langEdit.body.text, /Languages \(2\/2\): vi, en/);

  // Trying to select a 3rd language shows max-2 alert.
  const lang3 = await sendWebhook(env, privateCallbackUpdate("label:lang:zh", 500));
  const langAlert = lang3.find((c) => c.method === "answerCallbackQuery");
  assert.equal(langAlert.body.show_alert, true);
  assert.match(langAlert.body.text, /Max 2 languages/);

  // Type English keyword ("english") to search topics directly.
  const searchRes = await sendWebhook(env, privateMessageUpdate("english", 402));
  const searchMsg = searchRes.find((c) => c.method === "sendMessage");
  assert.match(searchMsg.body.text, /Search "english":/);
  const topicBtn = searchMsg.body.reply_markup.inline_keyboard
    .flat()
    .find((b) => b.text.includes("English learning"));
  assert.ok(topicBtn);

  // Toggle the matched topic.
  const toggled = await sendWebhook(env, privateCallbackUpdate(topicBtn.callback_data, 501));
  const toggleEdit = toggled.find((c) => c.method === "editMessageText");
  assert.match(toggleEdit.body.text, /education-english-learning/);

  // Go to Confirm screen and save.
  const confirmRes = await sendWebhook(env, privateCallbackUpdate("label:confirm", 501));
  const confirmEdit = confirmRes.find((c) => c.method === "editMessageText");
  assert.match(confirmEdit.body.text, /Confirm labels for:/);

  const saveRes = await sendWebhook(env, privateCallbackUpdate("label:save", 501));
  const newCard = saveRes.find((c) => c.method === "sendMessage");
  assert.match(newCard.body.text, /Language: vi, en/);
  assert.match(newCard.body.text, /Topics: education-english-learning/);
  assert.match(newCard.body.text, /Bio: Chia sẻ học tiếng Anh thực chiến/);
  assert.match(newCard.body.text, /Style: Giải thích rõ ràng, gần gũi\./);

  // Old review is superseded, new review is pending_review, and Admin_State is cleared.
  assert.equal(
    sql.prepare("SELECT status FROM Account_Reviews WHERE review_id=?").get(oldReviewId).status,
    "superseded",
  );
  assert.equal(
    sql.prepare("SELECT COUNT(*) n FROM Account_Reviews WHERE status='pending_review'").get().n,
    1,
  );
  assert.equal(sql.prepare("SELECT action FROM Admin_State WHERE user_id='1'").get(), undefined);
});

test("/label with multiple pending reviews lists accounts to pick and /label cancel clears state", async () => {
  const { env, sql } = setup();
  const id1 = await importAssessment(env, { ...proposal("multi-a"), display_name: "Alpha" });
  const id2 = await importAssessment(env, { ...proposal("multi-b"), display_name: "Beta" });

  const listRes = await sendWebhook(env, privateMessageUpdate("/label", 410));
  const listMsg = listRes.find((c) => c.method === "sendMessage");
  assert.match(listMsg.body.text, /Choose a pending account to label:/);
  const pickButtons = listMsg.body.reply_markup.inline_keyboard.flat();
  assert.ok(pickButtons.some((b) => b.callback_data === `label:pick:${id1}`));
  assert.ok(pickButtons.some((b) => b.callback_data === `label:pick:${id2}`));

  // Pick one -> opens wizard directly on Big Topics (since languages already exist).
  const pickRes = await sendWebhook(env, privateCallbackUpdate(`label:pick:${id1}`, 500));
  const pickEdit = pickRes.find((c) => c.method === "editMessageText");
  assert.match(pickEdit.body.text, /Label account: Alpha/);
  assert.match(pickEdit.body.text, /Pick a Big Topic/);

  // Cancel clears state.
  const cancelRes = await sendWebhook(env, privateCallbackUpdate("label:cancel", 500));
  assert.match(cancelRes.find((c) => c.method === "editMessageText").body.text, /Canceled\./);
  assert.equal(sql.prepare("SELECT action FROM Admin_State WHERE user_id='1'").get(), undefined);
});

test("/pools paginates active pools and switches between All 315 pools and Big Topics", async () => {
  const { env, sql } = setup();
  // Seed 18 active pools so active view spans 2 pages (15 + 3).
  const seededTopics = [
    "business-freelancing",
    "career-goals",
    "education-chinese-learning",
    "education-english-learning",
    "education-exam-preparation",
    "education-grammar",
    "education-japanese-learning",
    "education-korean-learning",
    "education-pronunciation",
    "education-science-education",
    "education-study-methods",
    "education-vocabulary",
    "entertainment-comedy",
    "finance-macro-economy",
    "finance-stocks",
    "technology-ai-news",
    "technology-ai-tools",
    "technology-programming",
  ];
  for (const tid of seededTopics) {
    sql.prepare("INSERT INTO Pools(pool_id, topic_id) VALUES(?, ?)").run(tid, tid);
  }

  // Page 1 of active pools.
  const p1 = await sendWebhook(env, privateMessageUpdate("/pools", 420));
  const m1 = p1.find((c) => c.method === "sendMessage");
  assert.match(m1.body.text, /Active pools: 18\/315 \(page 1\/2\)/);
  const b1 = m1.body.reply_markup.inline_keyboard.flat();
  assert.ok(b1.some((b) => b.callback_data === "pools:active:1"));
  assert.ok(b1.some((b) => b.callback_data === "pools:all:0"));
  assert.ok(b1.some((b) => b.callback_data === "pools:bigs:0"));

  // Page 2 of active pools.
  const p2 = await sendWebhook(env, privateCallbackUpdate("pools:active:1", 500));
  const m2 = p2.find((c) => c.method === "editMessageText");
  assert.match(m2.body.text, /Active pools: 18\/315 \(page 2\/2\)/);
  assert.match(m2.body.text, /technology-ai-news: 0\/30-50/);
  assert.ok(
    m2.body.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === "pools:active:0"),
  );

  // Switch to All 315 pools.
  const all0 = await sendWebhook(env, privateCallbackUpdate("pools:all:0", 500));
  const mAll = all0.find((c) => c.method === "editMessageText");
  assert.match(mAll.body.text, /All pools: 315 total · 18 active \(page 1\/21\)/);
  assert.ok(
    mAll.body.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === "pools:all:5"),
  );

  // Switch to By Big Topic and drill into Education and languages (index 0).
  const bigs0 = await sendWebhook(env, privateCallbackUpdate("pools:bigs:0", 500));
  const mBigs = bigs0.find((c) => c.method === "editMessageText");
  assert.match(mBigs.body.text, /Pools by Big Topic \(page 1\/4\)/);
  const eduBtn = mBigs.body.reply_markup.inline_keyboard
    .flat()
    .find((b) => b.text.includes("Education"));
  assert.ok(eduBtn);

  const eduDetail = await sendWebhook(env, privateCallbackUpdate(eduBtn.callback_data, 500));
  const mEdu = eduDetail.find((c) => c.method === "editMessageText");
  assert.match(mEdu.body.text, /Big Topic: Education and languages/);
  assert.match(mEdu.body.text, /education-english-learning: 0\/30-50 · English learning/);
});

test("/pool_status renders readable English summary with Refresh, Review next, and Retry failed buttons", async () => {
  const { env, sql } = setup();
  // Seed 1 pending review + 1 failed shared job.
  await importAssessment(env, proposal("st-1"));
  await enqueue(env, "https://vt.tiktok.com/fail1", "shared", null, "job-fail-1");
  const claim = await request(env, "/jobs/claim", {});
  await request(env, `/jobs/${claim.data.job_id}/finish`, {
    status: "failed",
    claim_token: claim.data.claim_token,
    error_code: "MediaWithheld",
  });

  const statusRes = await sendWebhook(env, privateMessageUpdate("/pool_status", 430));
  const statusMsg = statusRes.find((c) => c.method === "sendMessage");
  assert.match(statusMsg.body.text, /Pool & Intake Status \(Manual only\)/);
  assert.match(statusMsg.body.text, /Queued: 0 \| Running: 0/);
  assert.match(statusMsg.body.text, /Completed: 0 \| Failed: 1/);
  assert.match(statusMsg.body.text, /Pending: 1/);
  assert.match(statusMsg.body.text, /https:\/\/vt\.tiktok\.com\/fail1/);
  assert.match(statusMsg.body.text, /MediaWithheld/);
  const btns = statusMsg.body.reply_markup.inline_keyboard.flat();
  assert.ok(btns.some((b) => b.callback_data === "pstatus:review"));
  assert.ok(btns.some((b) => b.callback_data === "pstatus:retry"));
  assert.ok(btns.some((b) => b.callback_data === "pstatus:refresh"));
  assert.ok(btns.some((b) => b.callback_data === "pools:active:0"));

  // Retry failed button re-queues the failed URL.
  const retryRes = await sendWebhook(env, privateCallbackUpdate("pstatus:retry", 500));
  const retryMsg = retryRes.find((c) => c.method === "sendMessage");
  assert.match(retryMsg.body.text, /Queued 1 link\(s\)\./);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Intake_Jobs WHERE status='queued'").get().n, 1);

  // Review next button sends the pending review card.
  const revRes = await sendWebhook(env, privateCallbackUpdate("pstatus:review", 500));
  const revMsg = revRes.find((c) => c.method === "sendMessage");
  assert.match(revMsg.body.text, /Account review:/);
});

test("/api/catalog/reviews/statuses resolves pending, rejected, missing, and superseded-then-approved reviews", async () => {
  const { env } = setup();
  const idApproved = await importAssessment(env, proposal("stat-1"));
  const idRejected = await importAssessment(env, proposal("stat-2"));
  const idRelabeledOld = await importAssessment(env, proposal("stat-3"));
  const idMissing = randomUUID();

  await decide(env, idApproved, "approved", "1");
  await decide(env, idRejected, "rejected", "1");

  // Simulate /label superseding idRelabeledOld with a new version for the same account.
  const idRelabeledNew = await importAssessment(env, {
    ...proposal("stat-3"),
    topics: ["education-english-learning"],
  });

  const beforeApprove = await request(env, "/reviews/statuses", {
    review_ids: [idApproved, idRejected, idRelabeledOld, idMissing],
  });
  assert.equal(beforeApprove.status, 200);
  assert.equal(beforeApprove.data.statuses[idApproved].effective_status, "approved");
  assert.equal(beforeApprove.data.statuses[idRejected].effective_status, "rejected");
  assert.equal(beforeApprove.data.statuses[idRelabeledOld].status, "superseded");
  assert.equal(beforeApprove.data.statuses[idRelabeledOld].effective_status, "pending_review");
  assert.equal(beforeApprove.data.statuses[idMissing].effective_status, "missing");

  await decide(env, idRelabeledNew, "approved", "1");
  const afterApprove = await request(env, "/reviews/statuses", {
    review_ids: [idRelabeledOld],
  });
  assert.equal(afterApprove.status, 200);
  assert.equal(afterApprove.data.statuses[idRelabeledOld].status, "superseded");
  assert.equal(afterApprove.data.statuses[idRelabeledOld].effective_status, "approved");
});

test("/api/catalog/jobs/claim supports optional policy_id filter without claiming manual intake jobs", async () => {
  const { env, sql } = setup();
  // Enqueue one normal manual shared link (policy_id=NULL) and one rec_auto_approve job.
  await request(env, "/intake", { url: "https://www.tiktok.com/@manual_morning" });
  sql
    .prepare(
      "INSERT INTO Intake_Jobs(job_id,platform,source,source_url,policy_id,status,attempts,created_at) VALUES(?,?,?,?,?,'queued',0,?)",
    )
    .run(
      "rec-job-1",
      "tiktok",
      "shared",
      "https://www.tiktok.com/@instant_rec",
      "rec_auto_approve",
      new Date().toISOString(),
    );

  // Instant poller requesting only rec_auto_approve claims ONLY the rec_auto_approve job.
  const recClaim = await request(env, "/jobs/claim", { policy_id: "rec_auto_approve" });
  assert.equal(recClaim.status, 200);
  assert.equal(recClaim.data.job_id, "rec-job-1");
  assert.equal(recClaim.data.policy_id, "rec_auto_approve");

  // Second instant poll returns null even though manual_morning is still queued.
  const recEmpty = await request(env, "/jobs/claim", { policy_id: "rec_auto_approve" });
  assert.equal(recEmpty.status, 200);
  assert.equal(recEmpty.data, null);

  // Morning batch calling with empty body claims the manual shared link.
  const morningClaim = await request(env, "/jobs/claim", {});
  assert.equal(morningClaim.status, 200);
  assert.equal(morningClaim.data.source_url, "https://www.tiktok.com/@manual_morning");
  assert.equal(morningClaim.data.policy_id, null);
});

test("/api/catalog/jobs/claim supports exclude_platforms and /checks/due uses 14d accessible vs 1d not_found cadence", async () => {
  const { env, sql } = setup();
  await request(env, "/intake", { url: "https://www.tiktok.com/@skip_tt" });
  await request(env, "/intake", { url: "https://www.youtube.com/@keep_yt" });

  // Excluding tiktok skips @skip_tt cleanly (zero attempts burned) and claims @keep_yt.
  const ytClaim = await request(env, "/jobs/claim", { exclude_platforms: ["tiktok"] });
  assert.equal(ytClaim.status, 200);
  assert.equal(ytClaim.data.source_url, "https://www.youtube.com/@keep_yt");
  const ttRow = sql
    .prepare("SELECT status, attempts FROM Intake_Jobs WHERE source_url=?")
    .get("https://www.tiktok.com/@skip_tt");
  assert.equal(ttRow.status, "queued");
  assert.equal(ttRow.attempts, 0);

  // Seed Links + Account_Checks to verify 14-day accessible vs 1-day not_found window.
  const nowMs = Date.now();
  const daysAgo = (d) => new Date(nowMs - d * 86400000).toISOString();
  const addLink = (url) =>
    sql
      .prepare("INSERT INTO Links(profile_url,topic_name) VALUES(?,?)")
      .run(url, "Education and languages");
  addLink("https://www.tiktok.com/@healthy_8d");
  addLink("https://www.tiktok.com/@healthy_15d");
  addLink("https://www.tiktok.com/@missing_2d");
  sql
    .prepare(
      "INSERT INTO Account_Checks(check_id,profile_url,observed_at,access_status,complete,evidence) VALUES(?,?,?,?,0,'ok')",
    )
    .run("c1", "https://www.tiktok.com/@healthy_8d", daysAgo(8), "accessible");
  sql
    .prepare(
      "INSERT INTO Account_Checks(check_id,profile_url,observed_at,access_status,complete,evidence) VALUES(?,?,?,?,0,'ok')",
    )
    .run("c2", "https://www.tiktok.com/@healthy_15d", daysAgo(15), "accessible");
  sql
    .prepare(
      "INSERT INTO Account_Checks(check_id,profile_url,observed_at,access_status,complete,evidence) VALUES(?,?,?,?,0,'ok')",
    )
    .run("c3", "https://www.tiktok.com/@missing_2d", daysAgo(4), "accessible");
  sql
    .prepare(
      "INSERT INTO Account_Checks(check_id,profile_url,observed_at,access_status,complete,evidence) VALUES(?,?,?,?,0,'gone')",
    )
    .run("c4", "https://www.tiktok.com/@missing_2d", daysAgo(2), "not_found");

  const due = await request(env, "/checks/due");
  assert.equal(due.status, 200);
  const dueUrls = due.data.map((r) => r.profile_url);
  assert.ok(!dueUrls.includes("https://www.tiktok.com/@healthy_8d"));
  assert.ok(dueUrls.includes("https://www.tiktok.com/@healthy_15d"));
  assert.ok(dueUrls.includes("https://www.tiktok.com/@missing_2d"));
});

test("manual shared intake auto-approves silently by default and only alerts Telegram when blocked", async () => {
  const { env, sql } = setup();
  const sentMessages = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    sentMessages.push({ url: String(url), body });
    return new Response(JSON.stringify({ ok: true, result: { message_id: sentMessages.length } }), {
      headers: { "content-type": "application/json" },
    });
  };
  try {
    // 1. Happy path: raw manual link completes -> auto-approved silently (zero Telegram messages).
    const queuedReply = await sendPrivateText(env, "https://www.tiktok.com/@silent.ok", 601);
    assert.match(queuedReply[0], /auto-approve enabled/i);
    sentMessages.length = 0;

    const claim = await request(env, "/jobs/claim", {});
    assert.equal(claim.data.source, "shared");
    assert.equal(claim.data.policy_id, null);

    const payload = {
      ...proposal("silentok"),
      profile_url: "https://www.tiktok.com/@silent.ok",
      handle: "silent.ok",
    };
    const assess = await request(env, "/assessments", payload);
    assert.equal(assess.status, 200);
    assert.equal(assess.data.shared_auto_approve, true);

    const finished = await request(env, `/jobs/${claim.data.job_id}/finish`, {
      status: "completed",
      claim_token: claim.data.claim_token,
      review_id: assess.data.review_id,
    });
    assert.equal(finished.status, 200);
    assert.equal(finished.data.auto_approved, true);
    assert.equal(finished.data.status, "approved");
    assert.equal(finished.data.silent, true);
    assert.equal(sentMessages.length, 0);

    // Notify should also find 0 pending reviews and send nothing.
    const notify = await request(env, "/notify", {});
    assert.equal(notify.data.processed, 0);
    assert.equal(sentMessages.length, 0);

    // Account is active, linked, and placed in its pool.
    assert.equal(
      sql
        .prepare("SELECT monitoring_status FROM Accounts WHERE profile_url=?")
        .get("https://www.tiktok.com/@silent.ok").monitoring_status,
      "active",
    );
    assert.ok(
      sql
        .prepare("SELECT topic_name FROM Links WHERE profile_url=?")
        .get("https://www.tiktok.com/@silent.ok"),
    );

    // 2. Blocked path (missing labels): alerts Telegram and sends fallback review card.
    await request(env, "/intake", { url: "https://www.tiktok.com/@blocked.nolabel" });
    const claim2 = await request(env, "/jobs/claim", {});
    const unlabeled = {
      ...proposal("nolabel"),
      profile_url: "https://www.tiktok.com/@blocked.nolabel",
      handle: "blocked.nolabel",
      topics: [],
    };
    const assess2 = await request(env, "/assessments", unlabeled);
    const finished2 = await request(env, `/jobs/${claim2.data.job_id}/finish`, {
      status: "completed",
      claim_token: claim2.data.claim_token,
      review_id: assess2.data.review_id,
    });
    assert.equal(finished2.status, 200);
    assert.equal(finished2.data.auto_approved, false);
    assert.equal(sentMessages.length, 2);
    assert.match(sentMessages[0].body.text, /chưa thể tự approve/i);
    assert.match(sentMessages[1].body.text, /Account review:/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
