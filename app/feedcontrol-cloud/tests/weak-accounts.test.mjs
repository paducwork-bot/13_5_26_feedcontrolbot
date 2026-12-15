import assert from "node:assert/strict";
import { test, after } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { randomUUID } from "node:crypto";

const dir = mkdtempSync(join(tmpdir(), "feedcontrol-weak-tests-"));
await build({
  stdin: {
    contents:
      'export { default as app } from "./src/index.ts"; export * from "./src/account-pools.ts"; export * from "./src/weak-accounts.ts";',
    resolveDir: process.cwd(),
  },
  outfile: join(dir, "app.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
});

const {
  app,
  importAssessment,
  decide,
  inspectIntakeDuplicate,
  sourceUrl,
  archiveWeakAccountReview,
  keepWeakAccountReview,
} = await import(pathToFileURL(join(dir, "app.mjs")));

after(() => rmSync(dir, { recursive: true, force: true }));

function setup() {
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys=ON;");
  for (const file of readdirSync("migrations")
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    sql.exec(readFileSync("migrations/" + file, "utf8"));
  }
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
      BOT_TOKEN: "test-token",
      INTERNAL_API_SECRET: "test-secret",
    },
    sql,
  };
}

function mockTelegram() {
  const originalFetch = globalThis.fetch;
  const calls = [];
  let nextMessageId = 900;
  globalThis.fetch = async (url, init = {}) => {
    const method = String(url).split("/").pop();
    const payload = init.body ? JSON.parse(String(init.body)) : {};
    const msgId = method === "sendMessage" ? ++nextMessageId : payload.message_id || nextMessageId;
    calls.push({ method, payload, message_id: msgId });
    return new Response(
      JSON.stringify({ ok: true, result: { message_id: msgId, chat: { id: payload.chat_id } } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

async function apiReq(env, method, path, body, secret = "test-secret") {
  const headers = {};
  if (secret) headers["x-api-secret"] = secret;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
  );
  const data = await res.json();
  return { status: res.status, data };
}

async function webhook(env, update) {
  return app.fetch(
    new Request("http://localhost/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(update),
    }),
    env,
  );
}

async function seedApprovedAccount(env, handle, accountId) {
  const observed = new Date().toISOString();
  const reviewId = await importAssessment(env, {
    request_id: randomUUID(),
    platform: "tiktok",
    account_id: accountId,
    profile_url: `https://www.tiktok.com/@${handle}`,
    handle,
    display_name: `Channel ${handle}`,
    language: ["vi"],
    topics: ["education-english-learning"],
    consistency_score: 70,
    observed_at: observed,
    latest_post_at: observed,
    followers: 120000,
    total_likes: 500000,
    activity_status: "active",
    evidence_summary: "Sample",
    method_version: "test",
    coverage: "complete_visible_profile",
    posts: [
      {
        post_id: `p_${accountId}`,
        post_url: `https://www.tiktok.com/@${handle}/video/1`,
        published_at: observed,
        caption: "English lesson",
        views: 1000,
        likes: 20,
        shares: 1,
        comments: 0,
      },
    ],
  });
  await decide(env, reviewId, "approved", "1");
}

test("weak-accounts sync requires auth, matches active links only, batches 5 to Telegram, and enforces cooldown", async () => {
  const { env, sql } = setup();
  const tg = mockTelegram();
  try {
    // 1. Auth required
    const unauth = await apiReq(
      env,
      "POST",
      "/api/catalog/weak-accounts/sync",
      { candidates: [] },
      "",
    );
    assert.equal(unauth.status, 401);

    // Seed 6 active monitored links (1 approved catalog account + 5 legacy Links)
    await seedApprovedAccount(env, "weak_one", "acc1");
    for (let i = 2; i <= 6; i++) {
      sql
        .prepare("INSERT INTO Links(id, profile_url, topic_name) VALUES(?,?,?)")
        .run(`lnk_${i}`, `https://www.tiktok.com/@weak_${i}`, "Education and languages");
    }

    const candidates = [
      {
        profile_url: "https://www.tiktok.com/@weak_one/", // trailing slash normalization test
        platform: "tiktok",
        handle: "weak_one",
        display_name: "Weak One",
        aqs_score: 34.7,
        tier: "D",
        confidence: "high",
        warehouse_videos: 16,
        followers: 120000,
        med_likes: 450,
        p2_consistency: 22.4,
        flags: ["poor_content_quality", "weak_edit_production", "excessive_flops"],
        evidence: {
          mean_content_score: 38.6,
          ab_rate: 0.0,
          mean_edit_score: 37.2,
          dom_macro_share: 0.42,
          dom_format_share: 0.45,
          flop_ratio: 0.75,
          flop_count: 15,
          sample_posts_count: 20,
          snap_med_likes: 450,
        },
      },
      ...Array.from({ length: 5 }, (_, idx) => ({
        profile_url: `https://www.tiktok.com/@weak_${idx + 2}`,
        platform: "tiktok",
        handle: `weak_${idx + 2}`,
        display_name: `Weak ${idx + 2}`,
        aqs_score: 42.0 + idx * 2,
        tier: idx < 3 ? "D" : "C",
        confidence: "medium",
        warehouse_videos: 8 + idx,
        followers: 50000,
        med_likes: 300,
        p2_consistency: 35.0,
        flags: ["off_tone_topics", "erratic_edit_style"],
      })),
      {
        // Not in Links (already archived/inactive) -> must be ignored!
        profile_url: "https://www.tiktok.com/@already_gone",
        platform: "tiktok",
        handle: "already_gone",
        display_name: "Already Gone",
        aqs_score: 25.0,
        tier: "D",
        confidence: "high",
        warehouse_videos: 10,
        flags: ["zombie_follower"],
      },
    ];

    const syncRes = await apiReq(env, "POST", "/api/catalog/weak-accounts/sync", {
      candidates,
      notify: true,
      batch_size: 5,
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.data.matched_active, 6);
    assert.equal(syncRes.data.queued, 6);
    assert.equal(syncRes.data.unmatched_inactive, 1);
    assert.equal(syncRes.data.notified_count, 5);
    assert.equal(syncRes.data.counts.pending, 6);
    assert.equal(syncRes.data.counts.unnotified, 1);

    const sentMsg = tg.calls.find((c) => c.method === "sendMessage");
    assert.ok(sentMsg);
    assert.ok(sentMsg.payload.text.includes("Weak One"));
    assert.ok(sentMsg.payload.text.includes("Chất lượng nội dung kém hẳn"));
    assert.ok(sentMsg.payload.text.includes("ND 38.6/100 (0% A/B) | Edit 37/100"));
    assert.ok(
      sentMsg.payload.text.includes(
        "Chủ đề 42% | Format edit 45% | Flop 75% (15/20 bài), ~450 like",
      ),
    );
    assert.ok(sentMsg.payload.text.includes("xóa video đã tải trong kho"));
    assert.equal(sentMsg.payload.text.includes("P2 đồng đều"), false);
    const kb = sentMsg.payload.reply_markup.inline_keyboard;
    // 5 item rows + 1 footer row ("Đợt tiếp (còn 1)")
    assert.equal(kb.length, 6);
    assert.ok(kb[0][0].callback_data.startsWith("weak:arc:"));
    assert.ok(kb[0][1].callback_data.startsWith("weak:keep:"));
    assert.equal(kb[5][0].callback_data, "weak:next");

    // 2. Repeated sync within 20h respects cooldown and does not re-notify
    const syncAgain = await apiReq(env, "POST", "/api/catalog/weak-accounts/sync", {
      candidates,
      notify: true,
      batch_size: 5,
    });
    assert.equal(syncAgain.status, 200);
    assert.equal(syncAgain.data.notified_count, 0);
    assert.equal(syncAgain.data.notify_skipped_reason, "notify_cooldown");
    assert.equal(tg.calls.filter((c) => c.method === "sendMessage").length, 1);
  } finally {
    tg.restore();
  }
});

test("archiving a weak account stops crawl & checks, preserves history/taste, blocks discovery, and updates duplicate status", async () => {
  const { env, sql } = setup();
  const tg = mockTelegram();
  try {
    await seedApprovedAccount(env, "weak_arch", "acc_arch");
    await seedApprovedAccount(env, "weak_keep", "acc_keep");
    sql
      .prepare("INSERT INTO Sent_History(video_id, profile_url) VALUES(?,?)")
      .run("tiktok:vid_keep_history", "https://www.tiktok.com/@weak_arch");

    const syncRes = await apiReq(env, "POST", "/api/catalog/weak-accounts/sync", {
      candidates: [
        {
          profile_url: "https://www.tiktok.com/@weak_arch",
          platform: "tiktok",
          handle: "weak_arch",
          display_name: "Weak Arch",
          aqs_score: 34.2,
          tier: "D",
          confidence: "high",
          warehouse_videos: 12,
          flags: ["zombie_follower", "dead_comments"],
        },
        {
          profile_url: "https://www.tiktok.com/@weak_keep",
          platform: "tiktok",
          handle: "weak_keep",
          display_name: "Weak Keep",
          aqs_score: 48.5,
          tier: "C",
          confidence: "high",
          warehouse_videos: 9,
          flags: ["1hit_spike"],
        },
      ],
      notify: true,
    });
    assert.equal(syncRes.data.notified_count, 2);

    const sentMsg = tg.calls.find((c) => c.method === "sendMessage");
    const kb = sentMsg.payload.reply_markup.inline_keyboard;
    const archCallback = kb[0][0].callback_data;
    const keepCallback = kb[1][1].callback_data;

    // Non-admin and group callbacks must be rejected
    await webhook(env, {
      callback_query: {
        id: "cb_unauth_user",
        data: archCallback,
        from: { id: 999 },
        message: { message_id: sentMsg.message_id, chat: { id: 1, type: "private" } },
      },
    });
    await webhook(env, {
      callback_query: {
        id: "cb_unauth_group",
        data: archCallback,
        from: { id: 1 },
        message: { message_id: sentMsg.message_id, chat: { id: -1001, type: "supergroup" } },
      },
    });
    assert.equal(
      sql
        .prepare("SELECT COUNT(*) AS n FROM Links WHERE profile_url=?")
        .get("https://www.tiktok.com/@weak_arch").n,
      1,
    );

    // Admin taps "Lưu trữ #1" in private chat -> atomic archive!
    await webhook(env, {
      callback_query: {
        id: "cb_arch",
        data: archCallback,
        from: { id: 1 },
        message: { message_id: sentMsg.message_id, chat: { id: 1, type: "private" } },
      },
    });

    // Verify removed from Links, Catalog_Routes, Pool_Memberships, and marked archived in Accounts
    assert.equal(
      sql
        .prepare("SELECT COUNT(*) AS n FROM Links WHERE profile_url=?")
        .get("https://www.tiktok.com/@weak_arch").n,
      0,
    );
    assert.equal(
      sql
        .prepare("SELECT COUNT(*) AS n FROM Catalog_Routes WHERE profile_url=?")
        .get("https://www.tiktok.com/@weak_arch").n,
      0,
    );
    assert.equal(
      sql
        .prepare("SELECT COUNT(*) AS n FROM Pool_Memberships WHERE account_key=?")
        .get("tiktok:acc_arch").n,
      0,
    );
    assert.equal(
      sql
        .prepare("SELECT monitoring_status FROM Accounts WHERE account_key=?")
        .get("tiktok:acc_arch").monitoring_status,
      "archived",
    );

    // Sent_History and Account_Lifecycle_Events preserved/recorded
    assert.equal(
      sql
        .prepare("SELECT COUNT(*) AS n FROM Sent_History WHERE video_id=?")
        .get("tiktok:vid_keep_history").n,
      1,
    );
    assert.equal(
      sql
        .prepare(
          "SELECT action FROM Account_Lifecycle_Events WHERE profile_url=? ORDER BY created_at DESC LIMIT 1",
        )
        .get("https://www.tiktok.com/@weak_arch").action,
      "archived_weak",
    );

    // Archiving queues local warehouse video purge and runner completes it
    const pendingCleanup = await apiReq(env, "GET", "/api/catalog/weak-accounts/cleanup/pending");
    assert.equal(pendingCleanup.status, 200);
    assert.equal(pendingCleanup.data.items.length, 1);
    assert.equal(pendingCleanup.data.items[0].profile_url, "https://www.tiktok.com/@weak_arch");
    assert.equal(pendingCleanup.data.items[0].warehouse_cleanup_status, "pending");

    const doneCleanup = await apiReq(env, "POST", "/api/catalog/weak-accounts/cleanup/complete", {
      review_id: pendingCleanup.data.items[0].review_id,
      status: "done",
      deleted_videos: 12,
      freed_bytes: 52_000_000,
    });
    assert.equal(doneCleanup.status, 200);
    assert.equal(doneCleanup.data.warehouse_cleanup_status, "done");
    assert.equal(doneCleanup.data.deleted_videos_count, 12);

    for (const status of ["done", "failed"]) {
      const retry = await apiReq(env, "POST", "/api/catalog/weak-accounts/cleanup/complete", {
        review_id: pendingCleanup.data.items[0].review_id,
        status,
        deleted_videos: 0,
      });
      assert.equal(retry.data.warehouse_cleanup_status, "done");
      assert.equal(retry.data.deleted_videos_count, 12);
    }

    const pendingAfterCleanup = await apiReq(
      env,
      "GET",
      "/api/catalog/weak-accounts/cleanup/pending",
    );
    assert.equal(pendingAfterCleanup.data.items.length, 0);
    assert.equal(
      sql
        .prepare(
          "SELECT COUNT(*) AS n FROM Account_Lifecycle_Events WHERE profile_url=? AND action='archived_weak_videos_purged'",
        )
        .get("https://www.tiktok.com/@weak_arch").n,
      1,
    );

    // Disappears from /api/targets and /api/catalog/checks/due
    const targetsRes = await apiReq(env, "GET", "/api/targets");
    assert.equal(
      targetsRes.data.some((t) => t.profile_url === "https://www.tiktok.com/@weak_arch"),
      false,
    );
    assert.equal(
      targetsRes.data.some((t) => t.profile_url === "https://www.tiktok.com/@weak_keep"),
      true,
    );
    const dueRes = await apiReq(env, "GET", "/api/catalog/checks/due");
    assert.equal(
      dueRes.data.some((t) => t.profile_url === "https://www.tiktok.com/@weak_arch"),
      false,
    );

    // inspectIntakeDuplicate accurately reports archived (not already_monitored!)
    const dup = await inspectIntakeDuplicate(env, sourceUrl("https://www.tiktok.com/@weak_arch"));
    assert.equal(dup?.status, "archived");

    // Excluded from /api/recommendations/claim
    const claimRes = await apiReq(env, "POST", "/api/recommendations/claim", {
      lease_seconds: 300,
    });
    assert.equal(claimRes.status, 200);
    assert.ok(claimRes.data.exclusions.profile_urls.includes("https://www.tiktok.com/@weak_arch"));

    // Admin taps "Giữ #2" -> kept with 30-day snooze, stays active in Links
    await webhook(env, {
      callback_query: {
        id: "cb_keep",
        data: keepCallback,
        from: { id: 1 },
        message: { message_id: sentMsg.message_id, chat: { id: 1, type: "private" } },
      },
    });
    const keptRow = sql
      .prepare("SELECT status, snooze_until FROM Weak_Account_Reviews WHERE profile_url=?")
      .get("https://www.tiktok.com/@weak_keep");
    assert.equal(keptRow.status, "kept");
    assert.ok(Date.parse(keptRow.snooze_until) > Date.now() + 25 * 86_400_000);
    assert.equal(
      sql
        .prepare("SELECT COUNT(*) AS n FROM Links WHERE profile_url=?")
        .get("https://www.tiktok.com/@weak_keep").n,
      1,
    );

    // Syncing again while snoozed keeps status='kept' and does NOT re-open
    const syncWhileSnoozed = await apiReq(env, "POST", "/api/catalog/weak-accounts/sync", {
      candidates: [
        {
          profile_url: "https://www.tiktok.com/@weak_keep",
          platform: "tiktok",
          handle: "weak_keep",
          aqs_score: 47.0,
          tier: "C",
          confidence: "high",
          warehouse_videos: 10,
          flags: ["1hit_spike"],
        },
      ],
      notify: true,
      force_notify: true,
    });
    assert.equal(syncWhileSnoozed.data.snoozed, 1);
    assert.equal(syncWhileSnoozed.data.queued, 0);
    assert.equal(syncWhileSnoozed.data.notified_count, 0);

    // Expire snooze -> next sync re-opens to pending!
    sql
      .prepare("UPDATE Weak_Account_Reviews SET snooze_until=? WHERE profile_url=?")
      .run(new Date(Date.now() - 3600_000).toISOString(), "https://www.tiktok.com/@weak_keep");
    const syncAfterExpiry = await apiReq(env, "POST", "/api/catalog/weak-accounts/sync", {
      candidates: [
        {
          profile_url: "https://www.tiktok.com/@weak_keep",
          platform: "tiktok",
          handle: "weak_keep",
          aqs_score: 46.0,
          tier: "C",
          confidence: "high",
          warehouse_videos: 11,
          flags: ["1hit_spike"],
        },
      ],
      notify: true,
      force_notify: true,
    });
    assert.equal(syncAfterExpiry.data.queued, 1);
    assert.equal(syncAfterExpiry.data.notified_count, 1);

    // If channel improves (removed from candidates), stale pending row is cleaned up
    const syncImproved = await apiReq(env, "POST", "/api/catalog/weak-accounts/sync", {
      candidates: [],
      notify: false,
    });
    assert.equal(syncImproved.data.resolved_stale, 1);
    assert.equal(syncImproved.data.counts.pending, 0);
    assert.equal(syncImproved.data.counts.archived, 1);

    // /weak_accounts & /weak_accounts archived render cleanly
    await webhook(env, {
      message: {
        message_id: 701,
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/weak_accounts",
      },
    });
    const emptyPendingMsg = tg.calls.filter((c) => c.method === "sendMessage").at(-1);
    assert.ok(emptyPendingMsg.payload.text.includes("không có tài khoản yếu"));
    assert.ok(emptyPendingMsg.payload.text.includes("Đã lưu trữ: 1"));

    await webhook(env, {
      message: {
        message_id: 702,
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/weak_accounts archived",
      },
    });
    const archListMsg = tg.calls.filter((c) => c.method === "sendMessage").at(-1);
    assert.ok(archListMsg.payload.text.includes("@weak_arch"));
    assert.ok(archListMsg.payload.text.includes("đã xóa 12 video"));
  } finally {
    tg.restore();
  }
});

test("archiveWeakAccountReview CAS race does not delete kept account links", async () => {
  const { env, sql } = setup();
  const profileUrl = "https://www.tiktok.com/@keep_race_safe";
  sql
    .prepare("INSERT INTO Links (id, profile_url, topic_name) VALUES (?, ?, ?)")
    .run("lnk-race-1", profileUrl, "Education and languages");

  const syncRes = await apiReq(env, "POST", "/api/catalog/weak-accounts/sync", {
    candidates: [
      {
        platform: "tiktok",
        handle: "keep_race_safe",
        profile_url: profileUrl,
        aqs_score: 38.0,
        tier: "D",
        confidence: "high",
        warehouse_videos: 10,
        flags: ["low_content"],
      },
    ],
    notify: false,
  });
  assert.equal(syncRes.data.queued, 1);
  const reviewRow = sql
    .prepare("SELECT review_id FROM Weak_Account_Reviews WHERE profile_url = ?")
    .get(profileUrl);

  // Keep wins first; racing archive call must fail CAS and preserve Links row.
  const keepResult = await keepWeakAccountReview(env, reviewRow.review_id, "1", 30);
  assert.equal(keepResult.ok, true);
  assert.equal(keepResult.status, "kept");

  const archiveResult = await archiveWeakAccountReview(env, reviewRow.review_id, "1");
  assert.equal(archiveResult.ok, false);
  assert.equal(archiveResult.status, "kept");

  const remainingLink = sql.prepare("SELECT id FROM Links WHERE profile_url = ?").get(profileUrl);
  assert.ok(remainingLink, "Kept account link must not be deleted by losing archive race");
});

test("archive rolls back the decision and never exposes cleanup on projection failure", async () => {
  const { env, sql } = setup();
  const url = "https://www.tiktok.com/@rollback";
  sql.prepare("INSERT INTO Links VALUES (?, ?, ?)").run("link1", url, "Education and languages");
  sql
    .prepare(
      `INSERT INTO Weak_Account_Reviews
    (review_id,profile_url,platform,aqs_score,tier,confidence)
    VALUES ('r1',?,'tiktok',30,'D','high')`,
    )
    .run(url);
  sql.exec(`CREATE TRIGGER abort_delete BEFORE DELETE ON Links
    BEGIN SELECT RAISE(ABORT,'simulated outage'); END;`);
  await assert.rejects(archiveWeakAccountReview(env, "r1", "1"), /simulated outage/);
  assert.equal(sql.prepare("SELECT status FROM Weak_Account_Reviews").get().status, "pending");
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM Account_Lifecycle_Events").get().n, 0);
  assert.equal(
    (await apiReq(env, "GET", "/api/catalog/weak-accounts/cleanup/pending")).data.items.length,
    0,
  );
  sql.exec("DROP TRIGGER abort_delete");
  assert.equal((await archiveWeakAccountReview(env, "r1", "1")).ok, true);
  sql
    .prepare("INSERT INTO Links VALUES (?, ?, ?)")
    .run("link2", url.toUpperCase() + "/", "Education and languages");
  assert.equal(
    (await apiReq(env, "GET", "/api/catalog/weak-accounts/cleanup/pending")).data.items.length,
    0,
  );
});

test("history handles time zones and conflicting delivery outcomes", async () => {
  const { env, sql } = setup();
  const sent = { video_id: "youtube:fixed", telegram_message_ids: [77] };
  const failed = { video_id: sent.video_id, error: "late failure" };
  await apiReq(env, "POST", "/api/sync", { sent: [sent], failed: [failed] });
  await apiReq(env, "POST", "/api/sync", { failed: [failed] });
  const status = sql.prepare("SELECT * FROM Delivery_Status").get();
  assert.equal(status.status, "sent");
  assert.equal(status.telegram_message_ids, "[77]");
  sql.exec("UPDATE Sent_History SET timestamp='2026-12-14 06:00:00'");
  const res = await apiReq(env, "GET", "/api/history?since=2026-12-14T13:00:00%2B07:00");
  assert.deepEqual(res.data, [sent.video_id]);
  assert.equal((await apiReq(env, "GET", "/api/history/summary")).data.count, 1);
  assert.equal((await apiReq(env, "GET", "/api/history?since=2026-02-30")).status, 400);
});

test("review preserves case-sensitive IDs and rejects handle-only or ambiguous matches", async () => {
  const { env, sql } = setup();
  const link = sql.prepare("INSERT INTO Links VALUES (?, ?, ?)");
  const url = "https://www.youtube.com/channel/UCabc";
  link.run("youtube", url, "Education and languages");
  link.run("other", "https://www.tiktok.com/@ocean", "Education and languages");
  const candidate = { platform: "youtube", handle: "ocean", aqs_score: 30, tier: "D" };
  const sync = async (candidates) =>
    (await apiReq(env, "POST", "/api/catalog/weak-accounts/sync", { candidates, notify: false }))
      .data;
  assert.equal(
    (
      await sync([
        { ...candidate, profile_url: url.toLowerCase() },
        { ...candidate, platform: "tiktok" },
      ])
    ).matched_active,
    0,
  );
  assert.equal((await sync([{ ...candidate, profile_url: url }])).matched_active, 1);
  link.run("alias", url + "/", "Education and languages");
  assert.equal((await sync([{ ...candidate, profile_url: url }])).matched_active, 0);
});

test("archiving an inactive-only good channel stops crawl/check while preserving warehouse videos", async () => {
  const { env, sql } = setup();
  const tg = mockTelegram();
  try {
    await seedApprovedAccount(env, "weak_bad", "acc_weak_bad");
    await seedApprovedAccount(env, "good_dormant", "acc_good_dormant");

    const syncRes = await apiReq(env, "POST", "/api/catalog/weak-accounts/sync", {
      candidates: [
        {
          profile_url: "https://www.tiktok.com/@good_dormant",
          platform: "tiktok",
          handle: "good_dormant",
          display_name: "Good Dormant",
          aqs_score: 74.8,
          tier: "A",
          confidence: "high",
          warehouse_videos: 5,
          followers: 120000,
          med_likes: 21000,
          flags: ["inactive_channel"],
          evidence: {
            audit_version: "weak_audit.v3",
            preserve_warehouse_videos: true,
            mean_content_score: 75.4,
            ab_rate: 0.8,
            mean_edit_score: 74.0,
            latest_post_at: "2026-09-10T00:00:00Z",
            days_since_last_post: 96,
            inactivity_source: "baseline_scan",
          },
        },
        {
          profile_url: "https://www.tiktok.com/@weak_bad",
          platform: "tiktok",
          handle: "weak_bad",
          display_name: "Weak Bad",
          aqs_score: 38.0,
          tier: "D",
          confidence: "high",
          warehouse_videos: 4,
          flags: ["poor_content_quality", "weak_edit_production"],
          evidence: {
            audit_version: "weak_audit.v3",
            preserve_warehouse_videos: false,
            mean_content_score: 40.0,
            ab_rate: 0.0,
            mean_edit_score: 39.0,
          },
        },
      ],
      notify: true,
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.data.notified_count, 2);

    // Weak-quality channel sorts #1, inactive-only good channel sorts #2 with distinct UI copy
    const sentMsg = tg.calls.find((c) => c.method === "sendMessage");
    assert.ok(sentMsg);
    assert.ok(
      sentMsg.payload.text.indexOf("Weak Bad") < sentMsg.payload.text.indexOf("Good Dormant"),
    );
    assert.ok(sentMsg.payload.text.includes("Ngừng hoạt động (96 ngày)"));
    assert.ok(sentMsg.payload.text.includes("Lâu không đăng bài mới"));
    assert.ok(sentMsg.payload.text.includes("giữ nguyên 5 video trong kho"));
    const kb = sentMsg.payload.reply_markup.inline_keyboard;
    assert.ok(kb[0][0].text.includes("Lưu trữ #1"));
    assert.ok(kb[1][0].text.includes("Dừng theo dõi #2"));

    // Admin archives inactive-only channel #2
    await webhook(env, {
      callback_query: {
        id: "cb_arc_dormant",
        data: kb[1][0].callback_data,
        from: { id: 1 },
        message: { message_id: sentMsg.message_id, chat: { id: 1, type: "private" } },
      },
    });

    // Stopped from crawling/checking, marked archived, lifecycle event='archived_inactive'
    assert.equal(
      sql
        .prepare("SELECT COUNT(*) AS n FROM Links WHERE profile_url=?")
        .get("https://www.tiktok.com/@good_dormant").n,
      0,
    );
    assert.equal(
      sql
        .prepare("SELECT monitoring_status FROM Accounts WHERE account_key=?")
        .get("tiktok:acc_good_dormant").monitoring_status,
      "archived",
    );
    assert.equal(
      sql
        .prepare(
          "SELECT action FROM Account_Lifecycle_Events WHERE profile_url=? ORDER BY created_at DESC LIMIT 1",
        )
        .get("https://www.tiktok.com/@good_dormant").action,
      "archived_inactive",
    );

    // Warehouse videos MUST be preserved: warehouse_cleanup_status='none', NOT in /cleanup/pending
    const revRow = sql
      .prepare(
        "SELECT status, warehouse_cleanup_status FROM Weak_Account_Reviews WHERE profile_url=?",
      )
      .get("https://www.tiktok.com/@good_dormant");
    assert.equal(revRow.status, "archived");
    assert.equal(revRow.warehouse_cleanup_status, "none");

    const pendingCleanup = await apiReq(env, "GET", "/api/catalog/weak-accounts/cleanup/pending");
    assert.equal(pendingCleanup.status, 200);
    assert.equal(pendingCleanup.data.items.length, 0);

    // Archived history view shows "giữ video kho"
    await webhook(env, {
      message: {
        message_id: 901,
        chat: { id: 1, type: "private" },
        from: { id: 1 },
        text: "/weak_accounts archived",
      },
    });
    const archListMsg = tg.calls.filter((c) => c.method === "sendMessage").at(-1);
    assert.ok(archListMsg.payload.text.includes("@good_dormant"));
    assert.ok(archListMsg.payload.text.includes("giữ video kho"));
  } finally {
    tg.restore();
  }
});
