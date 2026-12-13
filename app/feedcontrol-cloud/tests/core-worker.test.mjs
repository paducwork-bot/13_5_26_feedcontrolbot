import assert from "node:assert/strict";
import { test, after } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { parseRequireWebhookSecret, validateWebhookState } from "../scripts/webhook.mjs";

const dir = mkdtempSync(join(tmpdir(), "feedcontrol-core-tests-"));
await build({
  stdin: {
    contents:
      'export { default as app } from "./src/index.ts"; export * from "./src/urls.ts"; export * from "./src/auth.ts";',
    resolveDir: process.cwd(),
  },
  outfile: join(dir, "core.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
});
const { app, normalizeUrl, detectSocialPlatform } = await import(
  pathToFileURL(join(dir, "core.mjs"))
);
after(() => rmSync(dir, { recursive: true, force: true }));

function setup() {
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys=ON;");
  for (const file of readdirSync("migrations")
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    sql.exec(readFileSync("migrations/" + file, "utf8"));
  }
  const batchSizes = [];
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
      batchSizes.push(stmts.length);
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
      ADMIN_USER_ID: "42",
      GROUP_CHAT_ID: "-100999",
      BOT_TOKEN: "test-bot-token",
      INTERNAL_API_SECRET: "secret-abc",
    },
    sql,
    batchSizes,
  };
}

test("core /api/targets requires auth and returns only active 4 platforms", async () => {
  const { env, sql } = setup();
  sql.prepare("INSERT INTO Topics VALUES (?, ?)").run("Tech", 711);
  sql
    .prepare("INSERT INTO Links (id, profile_url, topic_name) VALUES (?, ?, ?)")
    .run("1", "https://www.tiktok.com/@ok", "Tech");
  sql
    .prepare("INSERT INTO Links (id, profile_url, topic_name) VALUES (?, ?, ?)")
    .run("2", "https://www.facebook.com/inactive", "Tech");
  sql
    .prepare("INSERT INTO Links (id, profile_url, topic_name) VALUES (?, ?, ?)")
    .run("3", "https://www.youtube.com/@ytok", "Tech");

  const unauth = await app.fetch(new Request("http://worker/api/targets"), env);
  assert.equal(unauth.status, 401);

  const viaHeader = await app.fetch(
    new Request("http://worker/api/targets", { headers: { "x-api-secret": "secret-abc" } }),
    env,
  );
  assert.equal(viaHeader.status, 200);
  const items = await viaHeader.json();
  assert.equal(items.length, 2);
  assert.deepEqual(
    items.map((x) => x.platform),
    ["tiktok", "youtube"],
  );

  const viaBearer = await app.fetch(
    new Request("http://worker/api/targets", {
      headers: { authorization: "Bearer secret-abc" },
    }),
    env,
  );
  assert.equal(viaBearer.status, 200);
});

test("core /api/history supports full list, limit/offset pagination, and since filter", async () => {
  const { env, sql } = setup();
  sql
    .prepare("INSERT INTO Sent_History (video_id, profile_url, timestamp) VALUES (?, ?, ?)")
    .run("tiktok:old", "https://www.tiktok.com/@a", "2026-11-01 00:00:00");
  sql
    .prepare("INSERT INTO Sent_History (video_id, profile_url, timestamp) VALUES (?, ?, ?)")
    .run("tiktok:mid", "https://www.tiktok.com/@a", "2026-12-01 00:00:00");
  sql
    .prepare("INSERT INTO Sent_History (video_id, profile_url, timestamp) VALUES (?, ?, ?)")
    .run("tiktok:new", "https://www.tiktok.com/@a", "2026-12-05 00:00:00");

  const allRes = await app.fetch(
    new Request("http://worker/api/history", { headers: { "x-api-secret": "secret-abc" } }),
    env,
  );
  assert.deepEqual(await allRes.json(), ["tiktok:new", "tiktok:mid", "tiktok:old"]);

  const pagedRes = await app.fetch(
    new Request("http://worker/api/history?limit=1&offset=1", {
      headers: { "x-api-secret": "secret-abc" },
    }),
    env,
  );
  assert.deepEqual(await pagedRes.json(), ["tiktok:mid"]);

  const sinceRes = await app.fetch(
    new Request("http://worker/api/history?since=2026-12-01%2000:00:00", {
      headers: { "x-api-secret": "secret-abc" },
    }),
    env,
  );
  assert.deepEqual(await sinceRes.json(), ["tiktok:new", "tiktok:mid"]);

  const badLimit = await app.fetch(
    new Request("http://worker/api/history?limit=0", {
      headers: { "x-api-secret": "secret-abc" },
    }),
    env,
  );
  assert.equal(badLimit.status, 400);
});

test("core /api/sync chunks large D1 batches and keeps failed sends out of Sent_History", async () => {
  const { env, sql, batchSizes } = setup();
  const sent = Array.from({ length: 65 }, (_, idx) => ({
    video_id: `tiktok:v${idx}`,
    profile_url: "https://www.tiktok.com/@demo",
    topic_name: "Tech",
    thread_id: 711,
    platform: "tiktok",
    post_url: `https://www.tiktok.com/@demo/video/v${idx}`,
    telegram_message_ids: [1000 + idx],
  }));
  const failed = [
    {
      video_id: "tiktok:failed1",
      profile_url: "https://www.tiktok.com/@demo",
      topic_name: "Tech",
      thread_id: 711,
      platform: "tiktok",
      post_url: "https://www.tiktok.com/@demo/video/failed1",
      error: "upload_timeout",
    },
  ];

  const res = await app.fetch(
    new Request("http://worker/api/sync", {
      method: "POST",
      headers: { "x-api-secret": "secret-abc", "content-type": "application/json" },
      body: JSON.stringify({ sent, failed }),
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.sent_synced, 65);
  assert.equal(body.failed_synced, 1);

  // 65*2 + 1 = 131 statements -> chunked into 50, 50, 31
  assert.deepEqual(batchSizes, [50, 50, 31]);

  const historyCount = sql.prepare("SELECT COUNT(*) AS cnt FROM Sent_History").get().cnt;
  const deliveryCount = sql.prepare("SELECT COUNT(*) AS cnt FROM Delivery_Status").get().cnt;
  assert.equal(historyCount, 65);
  assert.equal(deliveryCount, 66);
});

test("core /webhook enforces REQUIRE_WEBHOOK_SECRET fail-closed and handles /list_links and /del_link", async () => {
  const { env, sql } = setup();
  const strictEnv = { ...env, REQUIRE_WEBHOOK_SECRET: "1" };

  const blocked = await app.fetch(
    new Request("http://worker/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: { chat: { id: 42, type: "private" }, from: { id: 42 } } }),
    }),
    strictEnv,
  );
  assert.equal(blocked.status, 401);

  sql.prepare("INSERT INTO Topics VALUES (?, ?)").run("Tech", 711);
  sql
    .prepare("INSERT INTO Links (id, profile_url, topic_name) VALUES (?, ?, ?)")
    .run("1", "https://www.tiktok.com/@keep", "Tech");

  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body || "{}")) });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const securedEnv = { ...strictEnv, WEBHOOK_SECRET: "wh-sec-99" };
    const listRes = await app.fetch(
      new Request("http://worker/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "wh-sec-99",
        },
        body: JSON.stringify({
          message: {
            chat: { id: 42, type: "private" },
            from: { id: 42 },
            text: "/list_links",
          },
        }),
      }),
      securedEnv,
    );
    assert.equal(listRes.status, 200);
    assert.ok(
      calls.some(
        (c) =>
          c.url.endsWith("/sendMessage") &&
          String(c.body.text || "").includes("https://www.tiktok.com/@keep"),
      ),
    );

    const delRes = await app.fetch(
      new Request("http://worker/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "wh-sec-99",
        },
        body: JSON.stringify({
          message: {
            chat: { id: 42, type: "private" },
            from: { id: 42 },
            text: "/del_link https://www.tiktok.com/@keep?utm_source=test",
          },
        }),
      }),
      securedEnv,
    );
    assert.equal(delRes.status, 200);
    assert.equal(sql.prepare("SELECT COUNT(*) AS cnt FROM Links").get().cnt, 0);
  } finally {
    globalThis.fetch = origFetch;
  }

  // URL helper smoke assertions
  assert.equal(
    normalizeUrl("https://www.tiktok.com/@Demo/?utm_source=x&_r=1"),
    "https://www.tiktok.com/@Demo",
  );
  assert.equal(detectSocialPlatform("https://www.facebook.com/page"), "facebook");
});

test("migration 0012 eliminates full-table scans on polled Intake_Jobs and Recommendation_Requests queries and supports light taste-profile status", async () => {
  const { env, sql } = setup();

  const intakePlan = sql
    .prepare(
      `EXPLAIN QUERY PLAN
       SELECT job_id FROM Intake_Jobs
       WHERE status IN ('queued','running')
         AND source='shared'
         AND policy_id='rec_auto_approve'
         AND attempts<3
         AND (status='queued' OR lease_until<'2026-12-07T00:00:00Z')
       ORDER BY CASE WHEN source='shared' THEN 0 ELSE 1 END, created_at
       LIMIT 1`,
    )
    .all()
    .map((r) => String(r.detail))
    .join(" | ");
  assert.ok(
    intakePlan.includes("idx_intake_jobs_active_queue"),
    `Expected partial index idx_intake_jobs_active_queue, got: ${intakePlan}`,
  );
  assert.ok(!intakePlan.includes("SCAN Intake_Jobs"), `Unexpected full scan: ${intakePlan}`);

  const expirePlan = sql
    .prepare(
      `EXPLAIN QUERY PLAN
       UPDATE Intake_Jobs SET status='failed', error_code='lease_expired'
       WHERE status='running' AND source='shared' AND attempts>=3 AND lease_until<'2026-12-07'`,
    )
    .all()
    .map((r) => String(r.detail))
    .join(" | ");
  assert.ok(
    expirePlan.includes("USING INDEX idx_intake_jobs_") && !expirePlan.includes("SCAN Intake_Jobs"),
    `Expected indexed lookup for expire query, got: ${expirePlan}`,
  );

  const recPlan = sql
    .prepare(
      `EXPLAIN QUERY PLAN
       SELECT * FROM Recommendation_Requests
       WHERE status IN ('queued', 'running')
         AND (status = 'queued' OR (lease_until IS NOT NULL AND lease_until < '2026-12-07'))
       ORDER BY CASE WHEN request_source = 'manual' THEN 0 ELSE 1 END ASC, created_at ASC
       LIMIT 1`,
    )
    .all()
    .map((r) => String(r.detail))
    .join(" | ");
  assert.ok(
    recPlan.includes("idx_recommendation_requests_active"),
    `Expected partial index idx_recommendation_requests_active*, got: ${recPlan}`,
  );
  assert.ok(!recPlan.includes("SCAN Recommendation_Requests"), `Unexpected full scan: ${recPlan}`);

  const historyPlan = sql
    .prepare(
      `EXPLAIN QUERY PLAN
       SELECT video_id FROM Sent_History WHERE timestamp >= '2026-12-01' ORDER BY timestamp DESC LIMIT 100`,
    )
    .all()
    .map((r) => String(r.detail))
    .join(" | ");
  assert.ok(
    historyPlan.includes("idx_sent_history_ts_vid") && !historyPlan.includes("SCAN Sent_History"),
    `Expected indexed Sent_History scan, got: ${historyPlan}`,
  );

  const evidencePlan = sql
    .prepare("EXPLAIN QUERY PLAN SELECT * FROM Account_Evidence WHERE assessment_id = 'a1'")
    .all()
    .map((r) => String(r.detail))
    .join(" | ");
  assert.ok(
    evidencePlan.includes("idx_account_evidence_assessment"),
    `Expected indexed Account_Evidence lookup, got: ${evidencePlan}`,
  );

  const lightRes = await app.fetch(
    new Request("http://worker/api/recommendations/taste-profile/status?user_id=default&light=1", {
      headers: { "x-api-secret": "secret-abc" },
    }),
    env,
  );
  assert.equal(lightRes.status, 200);
  const lightBody = await lightRes.json();
  assert.equal(lightBody.light, true);
  assert.equal(lightBody.user_id, "default");
  assert.equal("sources" in lightBody, false);
  assert.equal("dismissed_candidates" in lightBody, false);
});

test("webhook rejects malformed JSON with 400 and ignores updates when ADMIN_USER_ID is empty", async () => {
  const { env } = setup();
  const badJsonRes = await app.fetch(
    new Request("http://worker/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    }),
    env,
  );
  assert.equal(badJsonRes.status, 400);

  const emptyAdminEnv = { ...env, ADMIN_USER_ID: "" };
  let fetchCalled = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return new Response(JSON.stringify({ ok: true, result: {} }));
  };
  try {
    const emptyRes = await app.fetch(
      new Request("http://worker/webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: { chat: { id: 99, type: "private" }, text: "/list_links" },
        }),
      }),
      emptyAdminEnv,
    );
    assert.equal(emptyRes.status, 200);
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("webhook auth rejection logs exact reason without leaking secrets and deploy guard catches missing secret", async () => {
  const { env } = setup();
  const logged = [];
  const origError = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    const r1 = await app.fetch(
      new Request("http://worker/webhook", { method: "POST", body: "{}" }),
      { ...env, REQUIRE_WEBHOOK_SECRET: "1" },
    );
    assert.equal(r1.status, 401);

    const r2 = await app.fetch(
      new Request("http://worker/webhook", { method: "POST", body: "{}" }),
      { ...env, REQUIRE_WEBHOOK_SECRET: "1", WEBHOOK_SECRET: "top-secret-xyz" },
    );
    assert.equal(r2.status, 401);

    const r3 = await app.fetch(
      new Request("http://worker/webhook", {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": "wrong-secret" },
        body: "{}",
      }),
      { ...env, REQUIRE_WEBHOOK_SECRET: "1", WEBHOOK_SECRET: "top-secret-xyz" },
    );
    assert.equal(r3.status, 401);
  } finally {
    console.error = origError;
  }

  const reasons = logged.map((line) => JSON.parse(line).reason);
  assert.deepEqual(reasons, [
    "missing_webhook_secret",
    "missing_telegram_secret_header",
    "invalid_webhook_secret",
  ]);
  assert.ok(
    logged.every((line) => !line.includes("top-secret-xyz") && !line.includes("wrong-secret")),
  );

  assert.equal(
    parseRequireWebhookSecret('[vars]\nREQUIRE_WEBHOOK_SECRET = "1" # fail closed\n'),
    true,
  );
  assert.equal(parseRequireWebhookSecret('[other]\nREQUIRE_WEBHOOK_SECRET = "1"\n'), false);

  const missingSecret = validateWebhookState({
    requireSecret: true,
    secretNames: ["BOT_TOKEN", "INTERNAL_API_SECRET"],
  });
  assert.equal(missingSecret.ok, false);
  assert.ok(missingSecret.errors[0].includes("WEBHOOK_SECRET"));

  const tgError = validateWebhookState({
    requireSecret: true,
    secretNames: ["WEBHOOK_SECRET"],
    telegramInfo: {
      url: "https://example.workers.dev/webhook",
      last_error_message: "Wrong response from the webhook: 401 Unauthorized",
      pending_update_count: 6,
    },
  });
  assert.equal(tgError.ok, false);
  assert.ok(tgError.errors[0].includes("401 Unauthorized"));

  const ok = validateWebhookState({
    requireSecret: true,
    secretNames: ["WEBHOOK_SECRET"],
    telegramInfo: { url: "https://example.workers.dev/webhook", pending_update_count: 0 },
  });
  assert.equal(ok.ok, true);
});
