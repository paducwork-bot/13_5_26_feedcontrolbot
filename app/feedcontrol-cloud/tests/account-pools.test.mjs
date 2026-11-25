import assert from "node:assert/strict";
import { test, after } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
const { app, importAssessment, decide, level, sourceUrl, enqueue } = await import(
  pathToFileURL(join(dir, "app.mjs"))
);
after(() => rmSync(dir, { recursive: true, force: true }));
function setup() {
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys=ON;");
  for (const file of [
    "0001_schema.sql",
    "0002_admin_interactions.sql",
    "0003_delivery_status.sql",
    "0004_account_pool_reviews.sql",
  ])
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
test("51st approval cannot overfill a pool or activate an unroutable account", async () => {
  const { env, sql } = setup();
  for (let i = 1; i <= 51; i++) {
    const p = { ...proposal(String(i)), language: ["en"] };
    await importAssessment(env, p);
    await decide(env, p.request_id, "approved", "1");
  }
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Pool_Memberships").get().n, 50);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM Links").get().n, 50);
  assert.equal(
    sql.prepare("SELECT monitoring_status FROM Accounts WHERE account_key='tiktok:51'").get()
      .monitoring_status,
    "paused",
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
test("discovery endpoint reports exact newly queued count and accepts m.tiktok.com", async () => {
  const { env, sql } = setup();
  assert.equal(
    sourceUrl("https://m.tiktok.com/@mobileuser?is_from_webapp=1").url,
    "https://m.tiktok.com/@mobileuser",
  );
  sql
    .prepare(
      "INSERT INTO Discovery_Policies(policy_id,platform,language_code,topic_id,keywords) VALUES(?,?,?,?,?)",
    )
    .run(
      "tiktok:vi:education-english-learning",
      "tiktok",
      "vi",
      "education-english-learning",
      "english",
    );
  sql
    .prepare(
      "INSERT INTO Accounts(account_key,platform,platform_account_id,profile_url) VALUES(?,?,?,?)",
    )
    .run("tiktok:existing", "tiktok", "existing", "https://www.tiktok.com/@existing");
  const first = await request(env, "/discovery/tiktok:vi:education-english-learning", {
    urls: [
      "https://www.tiktok.com/@existing",
      "https://www.tiktok.com/@fresh1",
      "https://www.tiktok.com/@fresh1",
      "https://m.tiktok.com/@fresh2",
    ],
  });
  assert.equal(first.status, 200);
  assert.equal(first.data.queued, 2);
});
