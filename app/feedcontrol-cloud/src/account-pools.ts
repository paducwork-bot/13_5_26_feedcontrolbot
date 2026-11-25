import { Hono } from "hono";
import taxonomy from "./taxonomy.json";

export type PoolEnv = {
  DB: D1Database;
  BOT_TOKEN: string;
  ADMIN_USER_ID: string;
  GROUP_CHAT_ID: string;
  GENERAL_THREAD_ID?: string;
  INTERNAL_API_SECRET: string;
};
const topics: Record<string, { big_topic: string }> = taxonomy.topics;
const platforms = ["tiktok", "youtube", "douyin", "bilibili"];
const uid = () => crypto.randomUUID();
const iso = () => new Date().toISOString();
export function level(score: number | null) {
  return score === null ? "unknown" : score < 50 ? "low" : score < 80 ? "medium" : "high";
}
function text(value: unknown, max = 2000): string {
  if (typeof value !== "string" || value.length > max) throw new Error("Invalid text field");
  return value;
}
function count(value: unknown) {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error("Invalid count");
  return value;
}
function timestamp(value: unknown): string | null {
  if (value == null) return null;
  if (
    typeof value !== "string" ||
    !/(Z|[+-]\d\d:\d\d)$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    Date.parse(value) > Date.now() + 300000
  )
    throw new Error("Invalid timestamp");
  return new Date(value).toISOString();
}
function lang(value: string) {
  if (!/^[a-z]{2}$/.test(value)) throw new Error("Invalid language code");
  return value;
}
export function sourceUrl(value: unknown) {
  const u = new URL(text(value, 1500));
  if (u.protocol !== "https:" || u.username || u.password || u.port)
    throw new Error("HTTPS social URL required");
  const domains: Record<string, string[]> = {
    tiktok: ["www.tiktok.com", "tiktok.com", "m.tiktok.com", "vt.tiktok.com", "vm.tiktok.com"],
    youtube: ["www.youtube.com", "youtube.com", "m.youtube.com", "youtu.be"],
    douyin: ["www.douyin.com", "douyin.com", "v.douyin.com", "www.iesdouyin.com"],
    bilibili: ["www.bilibili.com", "bilibili.com", "space.bilibili.com", "b23.tv"],
  };
  const platform = platforms.find((p) => domains[p].includes(u.hostname));
  if (!platform) throw new Error("Unsupported social host");
  u.hash = "";
  for (const key of [...u.searchParams.keys()])
    if (key !== "v" && key !== "modal_id" && key !== "p") u.searchParams.delete(key);
  u.pathname = u.pathname.replace(/\/$/, "");
  return { url: u.toString(), platform };
}
async function telegram(env: PoolEnv, method: string, payload: object) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const d = await r.json<any>();
  if (!d.ok) throw new Error("telegram_request_failed");
  return d.result;
}
async function say(env: PoolEnv, chatId: number | string, message: string, keyboard?: object) {
  return telegram(env, "sendMessage", {
    chat_id: chatId,
    text: message.slice(0, 3900),
    disable_web_page_preview: true,
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
}
export async function enqueue(
  env: PoolEnv,
  url: string,
  source = "shared",
  policyId: string | null = null,
  jobId: string = uid(),
) {
  const parsed = sourceUrl(url);
  await env.DB.prepare(
    "INSERT OR IGNORE INTO Intake_Jobs(job_id,source_url,platform,source,policy_id) VALUES(?,?,?,?,?)",
  )
    .bind(jobId, parsed.url, parsed.platform, source, policyId)
    .run();
  return env.DB.prepare(
    "SELECT job_id,status FROM Intake_Jobs WHERE job_id=? OR (source_url=? AND status IN ('queued','running')) ORDER BY created_at DESC LIMIT 1",
  )
    .bind(jobId, parsed.url)
    .first();
}
function validate(p: any) {
  if (!p || typeof p !== "object") throw new Error("Object required");
  const id = text(p.request_id, 36);
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("UUID request_id required");
  if (!platforms.includes(p.platform)) throw new Error("Unsupported platform");
  const accountId = text(p.account_id, 100);
  if (!/^[A-Za-z0-9_-]+$/.test(accountId)) throw new Error("Verified platform account ID required");
  const profile = sourceUrl(p.profile_url);
  if (profile.platform !== p.platform) throw new Error("Platform mismatch");
  if (
    (p.platform === "tiktok" && !/^https:\/\/www\.tiktok\.com\/@[^/]+$/.test(profile.url)) ||
    (p.platform === "youtube" &&
      !/^https:\/\/www\.youtube\.com\/(channel\/[A-Za-z0-9_-]+|@[^/]+)$/.test(profile.url)) ||
    (p.platform === "douyin" &&
      !/^https:\/\/www\.douyin\.com\/user\/[A-Za-z0-9_-]+$/.test(profile.url)) ||
    (p.platform === "bilibili" && profile.url !== `https://space.bilibili.com/${accountId}`)
  )
    throw new Error("Canonical profile URL required");
  const languages: string[] = p.language;
  const tags: string[] = p.topics;
  if (
    !Array.isArray(languages) ||
    languages.length > 2 ||
    new Set(languages).size !== languages.length
  )
    throw new Error("At most two distinct languages");
  languages.forEach(lang);
  if (
    !Array.isArray(tags) ||
    tags.length > 3 ||
    new Set(tags).size !== tags.length ||
    tags.some((t) => typeof t !== "string" || !topics[t])
  )
    throw new Error("At most three known topics");
  const score = count(p.consistency_score);
  if (score !== null && score > 100) throw new Error("Invalid consistency score");
  const observed = timestamp(p.observed_at);
  if (!observed) throw new Error("Observation time required");
  const latestPost = timestamp(p.latest_post_at);
  const followers = count(p.followers);
  const likes = count(p.total_likes);
  const summary = text(p.evidence_summary);
  const method = text(p.method_version, 100);
  if (!Array.isArray(p.posts) || p.posts.length > 30)
    throw new Error("Bounded post evidence required");
  const posts = p.posts.map((post: any) => {
    const postId = text(post.post_id, 100);
    if (!/^[A-Za-z0-9_-]+$/.test(postId)) throw new Error("Invalid post ID");
    const ref = sourceUrl(post.post_url);
    if (ref.platform !== p.platform) throw new Error("Post platform mismatch");
    const topic = post.topic_id ?? null;
    if (topic !== null && !topics[topic]) throw new Error("Unknown evidence topic");
    const language = post.language ?? null;
    if (language !== null) lang(language);
    return {
      post_id: postId,
      post_url: ref.url,
      published_at: timestamp(post.published_at),
      caption: text(post.caption, 6000),
      topic_id: topic,
      language,
      views: count(post.views),
      likes: count(post.likes),
      shares: count(post.shares),
      comments: count(post.comments),
    };
  });
  if (new Set(posts.map((p: any) => p.post_id)).size !== posts.length)
    throw new Error("Duplicate posts");
  const latest = timestamp(p.latest_post_at);
  const status = latest
    ? (Date.parse(observed) - Date.parse(latest)) / 86400000 <= 30
      ? "active"
      : "needs_activity_review"
    : "unknown";
  return {
    id,
    account_key: `${p.platform}:${accountId}`,
    account_id: accountId,
    profile: profile.url,
    platform: p.platform,
    handle: text(p.handle || "", 200),
    display_name: text(p.display_name || "", 200),
    languages,
    tags,
    score,
    observed,
    latest,
    followers,
    likes,
    summary,
    method,
    posts,
    status,
    coverage: text(p.coverage, 300),
  };
}
export async function importAssessment(env: PoolEnv, payload: unknown) {
  const p = validate(payload);
  const hash = [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(p))),
    ),
  ]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const existing = await env.DB.prepare(
    "SELECT payload_hash FROM Account_Assessments WHERE assessment_id=?",
  )
    .bind(p.id)
    .first<{ payload_hash: string }>();
  if (existing) {
    if (existing.payload_hash !== hash) throw new Error("request_id_conflict");
    return p.id;
  }
  const statements = [
    env.DB.prepare(
      "INSERT INTO Accounts(account_key,platform,platform_account_id,handle,display_name,profile_url) VALUES(?,?,?,?,?,?) ON CONFLICT(account_key) DO UPDATE SET handle=excluded.handle,display_name=excluded.display_name,profile_url=excluded.profile_url,updated_at=CURRENT_TIMESTAMP",
    ).bind(p.account_key, p.platform, p.account_id, p.handle, p.display_name, p.profile),
    env.DB.prepare(
      "INSERT INTO Account_Snapshots(snapshot_id,account_key,observed_at,followers,total_likes,latest_post_at,access_status,coverage,source_ref) VALUES(?,?,?,?,?,?,'accessible',?,?)",
    ).bind(p.id, p.account_key, p.observed, p.followers, p.likes, p.latest, p.coverage, p.profile),
    env.DB.prepare(
      "INSERT INTO Account_Assessments(assessment_id,payload_hash,account_key,snapshot_id,version,language_codes,topic_ids,primary_big_topic,consistency_score,activity_status,evidence_summary,method_version,taxonomy_version) VALUES(?,?,?,?,COALESCE((SELECT MAX(version)+1 FROM Account_Assessments WHERE account_key=?),1),?,?,?,?,?,?,?,?)",
    ).bind(
      p.id,
      hash,
      p.account_key,
      p.id,
      p.account_key,
      JSON.stringify(p.languages),
      JSON.stringify(p.tags),
      p.tags.length ? topics[p.tags[0]].big_topic : null,
      p.score,
      p.status,
      p.summary,
      p.method,
      taxonomy.version,
    ),
    env.DB.prepare(
      "UPDATE Account_Reviews SET status='superseded' WHERE status='pending_review' AND review_id IN (SELECT assessment_id FROM Account_Assessments WHERE account_key=?)",
    ).bind(p.account_key),
    env.DB.prepare("INSERT INTO Account_Reviews(review_id) VALUES(?)").bind(p.id),
  ];
  for (const [i, post] of p.posts.entries()) {
    const key = `${p.platform}:${post.post_id}`;
    statements.push(
      env.DB.prepare(
        "INSERT INTO Posts(post_key,account_key,platform_post_id,post_url,published_at) VALUES(?,?,?,?,?) ON CONFLICT(post_key) DO NOTHING",
      ).bind(key, p.account_key, post.post_id, post.post_url, post.published_at),
    );
    statements.push(
      env.DB.prepare(
        "INSERT INTO Post_Observations(observation_id,post_key,assessment_id,observed_at,caption,views,likes,shares,comments) VALUES(?,?,?,?,?,?,?,?,?)",
      ).bind(
        `${p.id}:${i}`,
        key,
        p.id,
        p.observed,
        post.caption,
        post.views,
        post.likes,
        post.shares,
        post.comments,
      ),
    );
    statements.push(
      env.DB.prepare(
        "INSERT INTO Account_Evidence(evidence_id,assessment_id,source_ref,excerpt,topic_id,language_code) VALUES(?,?,?,?,?,?)",
      ).bind(
        `${p.id}:${i}`,
        p.id,
        post.post_url,
        post.caption.slice(0, 2000),
        post.topic_id,
        post.language,
      ),
    );
  }
  try {
    await env.DB.batch(statements);
  } catch (error) {
    const duplicate = await env.DB.prepare(
      "SELECT payload_hash FROM Account_Assessments WHERE assessment_id=?",
    )
      .bind(p.id)
      .first<{ payload_hash: string }>();
    if (duplicate?.payload_hash !== hash) throw error;
  }
  return p.id;
}
async function getReview(env: PoolEnv, id: string) {
  return env.DB.prepare(
    "SELECT r.*, s.*, a.platform,a.platform_account_id,a.handle,a.display_name,a.profile_url,a.monitoring_status,n.followers,n.total_likes,n.latest_post_at,n.observed_at FROM Account_Reviews r JOIN Account_Assessments s ON s.assessment_id=r.review_id JOIN Accounts a ON a.account_key=s.account_key JOIN Account_Snapshots n ON n.snapshot_id=s.snapshot_id WHERE r.review_id=?",
  )
    .bind(id)
    .first<any>();
}
export async function decide(
  env: PoolEnv,
  id: string,
  status: "approved" | "rejected",
  reviewer: string,
) {
  const r = await getReview(env, id);
  if (!r) throw new Error("review_not_found");
  if (r.status !== "pending_review") return r.status;
  if (status === "approved") {
    if (
      !JSON.parse(r.language_codes).length ||
      !JSON.parse(r.topic_ids).length ||
      !(await env.DB.prepare("SELECT 1 FROM Topics WHERE topic_name=?")
        .bind(r.primary_big_topic)
        .first())
    )
      throw new Error("Labels and a Telegram destination are required before approval");
    if (
      !(await env.DB.prepare("SELECT 1 FROM Account_Evidence WHERE assessment_id=? LIMIT 1")
        .bind(id)
        .first())
    )
      throw new Error("Evidence required");
  }
  await env.DB.prepare(
    "UPDATE Account_Reviews SET status=?,reviewer_id=?,decision_at=? WHERE review_id=? AND status='pending_review' AND review_id=(SELECT assessment_id FROM Account_Assessments WHERE account_key=? ORDER BY version DESC LIMIT 1)",
  )
    .bind(status, reviewer, iso(), id, r.account_key)
    .run();
  return (await getReview(env, id)).status;
}
async function sendReview(env: PoolEnv, id: string, chatId: number | string, threadId?: number) {
  const r = await getReview(env, id);
  if (!r || r.status !== "pending_review") return;
  const stats = await env.DB.prepare(
    "SELECT views,likes,shares FROM Post_Observations WHERE assessment_id=? ORDER BY (SELECT published_at FROM Posts WHERE Posts.post_key=Post_Observations.post_key) DESC LIMIT 5",
  )
    .bind(id)
    .all<{ views: number | null; likes: number | null; shares: number | null }>();
  const med = (key: "views" | "likes" | "shares") => {
    const v = stats.results
      .map((x) => x[key])
      .filter((x): x is number => x !== null)
      .sort((a, b) => a - b);
    return v.length
      ? (v[Math.floor((v.length - 1) / 2)] + v[Math.floor(v.length / 2)]) / 2
      : "unknown";
  };
  const message = [
    `Account review: ${r.display_name || r.handle}`,
    r.profile_url,
    `Language: ${JSON.parse(r.language_codes).join(", ") || "unknown"}`,
    `Topics: ${JSON.parse(r.topic_ids).join(", ") || "unknown"}`,
    `Consistency: ${r.consistency_score ?? "unknown"}/100 (${level(r.consistency_score)})`,
    `Activity: ${r.activity_status}`,
    `Followers: ${r.followers ?? "unknown"}; total likes: ${r.total_likes ?? "unknown"}`,
    `Recent median views/likes/shares: ${med("views")}/${med("likes")}/${med("shares")}`,
    `Latest observed: ${r.latest_post_at || "unknown"}`,
    `Evidence: ${r.evidence_summary}`,
    `Review: ${id}`,
  ].join("\n");
  const keyboard = {
    inline_keyboard: [
      [
        { text: "Approve", callback_data: `review:a:${id}` },
        { text: "Reject", callback_data: `review:r:${id}` },
      ],
      [{ text: "Open profile", url: r.profile_url }],
    ],
  };
  await telegram(env, "sendMessage", {
    chat_id: chatId,
    text: message.slice(0, 3900),
    disable_web_page_preview: true,
    ...(threadId ? { message_thread_id: threadId } : {}),
    reply_markup: keyboard,
  });
  await env.DB.prepare("UPDATE Account_Reviews SET notification_status='sent' WHERE review_id=?")
    .bind(id)
    .run();
}
export async function handlePoolCallback(env: PoolEnv, q: any) {
  const chat = q.message?.chat;
  const isPrivate = chat?.type === "private";
  const isReviewGroup =
    String(chat?.id || "") === String(env.GROUP_CHAT_ID || "") &&
    ["group", "supergroup"].includes(chat?.type);
  if ((!isPrivate && !isReviewGroup) || String(q.from?.id) !== env.ADMIN_USER_ID) return;
  const match = /^review:([ar]):([a-f0-9-]{36})$/.exec(q.data || "");
  if (!match) return;
  const status = await decide(
    env,
    match[2],
    match[1] === "a" ? "approved" : "rejected",
    String(q.from.id),
  );
  try {
    await telegram(env, "answerCallbackQuery", {
      callback_query_id: q.id,
      text: `Review ${status}`,
    });
  } catch {
    /* The decision persists even if Telegram acknowledgement expires. */
  }
  await telegram(env, "editMessageText", {
    chat_id: q.message.chat.id,
    message_id: q.message.message_id,
    text: `Review ${status}.\nUse /review_accounts for the next account.`,
    reply_markup: { inline_keyboard: [] },
  });
}
export async function handlePoolMessage(env: PoolEnv, m: any) {
  if (m.chat?.type !== "private" || String(m.from?.id) !== env.ADMIN_USER_ID) return;
  const value = (m.text || m.caption || "").trim();
  const [command, ...args] = value.split(/\s+/);
  if (command === "/review_accounts") {
    const r = await env.DB.prepare(
      "SELECT review_id FROM Account_Reviews WHERE status='pending_review' ORDER BY created_at LIMIT 1",
    ).first<{ review_id: string }>();
    return r
      ? sendReview(env, r.review_id, m.chat.id)
      : say(env, m.chat.id, "No pending account reviews.");
  }
  if (command === "/pool_status") {
    const rows = (
      await env.DB.prepare("SELECT status,COUNT(*) AS n FROM Intake_Jobs GROUP BY status").all()
    ).results;
    const failed = (
      await env.DB.prepare(
        "SELECT source_url,error_code FROM Intake_Jobs WHERE status='failed' ORDER BY created_at DESC LIMIT 5",
      ).all()
    ).results;
    return say(env, m.chat.id, JSON.stringify({ queue: rows, recent_failures: failed }, null, 2));
  }
  if (command === "/label") {
    const [reviewId, languageText, topicText] = args;
    if (!reviewId || !languageText || !topicText)
      return say(env, m.chat.id, "Usage: /label review_id vi,en topic-id,topic-id");
    const r = await getReview(env, reviewId);
    if (!r || r.status !== "pending_review")
      return say(env, m.chat.id, "Only pending reviews can be relabeled.");
    const observed = (
      await env.DB.prepare(
        "SELECT p.platform_post_id AS post_id,p.post_url,p.published_at,o.caption,o.views,o.likes,o.shares,o.comments FROM Post_Observations o JOIN Posts p ON p.post_key=o.post_key WHERE o.assessment_id=?",
      )
        .bind(reviewId)
        .all()
    ).results;
    const id = await importAssessment(env, {
      request_id: uid(),
      platform: r.platform,
      account_id: r.platform_account_id,
      profile_url: r.profile_url,
      handle: r.handle,
      display_name: r.display_name,
      language: languageText.split(","),
      topics: topicText.split(","),
      consistency_score: r.consistency_score,
      observed_at: r.observed_at,
      latest_post_at: r.latest_post_at,
      followers: r.followers,
      total_likes: r.total_likes,
      evidence_summary: "Operator corrected labels for assessment " + reviewId,
      method_version: "manual-label.v1",
      coverage: "inherited_bounded_sample",
      posts: observed,
    });
    return sendReview(env, id, m.chat.id);
  }
  if (command === "/pools") {
    const rows = await poolCounts(env);
    return say(
      env,
      m.chat.id,
      rows
        .map((p: any) => `${p.pool_id}: ${p.member_count}/${p.target_min}-${p.target_max}`)
        .join("\n") || "No approved pools yet.",
    );
  }
  if (command === "/discover") {
    const [platform, language, topic, ...keywords] = args;
    const auto = false;
    const queryWords = keywords.filter((k: string) => k !== "--auto" && k !== "--review");
    if (!platforms.includes(platform) || !topics[topic] || !queryWords.length)
      return say(env, m.chat.id, "Usage: /discover platform language topic_id keywords");
    lang(language);
    const id = `${platform}:${language}:${topic}`;
    await env.DB.prepare(
      "INSERT INTO Discovery_Policies(policy_id,platform,language_code,topic_id,keywords,auto_approve) VALUES(?,?,?,?,?,?) ON CONFLICT(policy_id) DO UPDATE SET keywords=excluded.keywords,auto_approve=excluded.auto_approve,enabled=1",
    )
      .bind(id, platform, language, topic, queryWords.join(" "), auto ? 1 : 0)
      .run();
    return say(
      env,
      m.chat.id,
      `Discovery saved: ${id}. ${auto ? "Automatic admission requires all quality gates; uncertain candidates require review." : "Candidates require review."}`,
    );
  }
  const urls = (command === "/intake" ? args.join(" ") : value).match(/https:\/\/[^\s<>]+/g) || [];
  if (!urls.length) return;
  let queued = 0;
  let skipped = 0;
  for (const [index, url] of urls.slice(0, 5).entries()) {
    try {
      await enqueue(env, url, "shared", null, `telegram:${m.chat.id}:${m.message_id}:${index}`);
      queued += 1;
    } catch {
      skipped += 1;
    }
  }
  if (!queued) return say(env, m.chat.id, "No supported social URLs found to queue.");
  return say(
    env,
    m.chat.id,
    `Queued ${queued} link(s)${skipped ? ` (skipped ${skipped} unsupported)` : ""}. The runner will send account reviews after evaluation.`,
  );
}
async function poolCounts(env: PoolEnv) {
  return (
    await env.DB.prepare(
      "SELECT p.*,COUNT(m.account_key) AS member_count FROM Pools p LEFT JOIN Pool_Memberships m ON m.pool_id=p.pool_id GROUP BY p.pool_id ORDER BY p.pool_id",
    ).all()
  ).results;
}
function constantTimeEqual(left: string, right: string) {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return maxLen > 0 && diff === 0;
}
export const poolApi = new Hono<{ Bindings: PoolEnv }>();
poolApi.use("*", async (c, next) => {
  const expected = c.env.INTERNAL_API_SECRET || "";
  const supplied =
    c.req.header("x-api-secret") || c.req.header("authorization")?.replace(/^Bearer /i, "") || "";
  if (!expected || !constantTimeEqual(supplied, expected))
    return c.json({ error: "unauthorized" }, 401);
  await next();
});
poolApi.onError((err, c) =>
  c.json({ error: err.message.startsWith("D1_") ? "catalog_database_error" : err.message }, 400),
);
poolApi.get("/taxonomy", (c) => c.json(taxonomy));
poolApi.get("/pools", async (c) => c.json(await poolCounts(c.env)));
poolApi.get("/accounts", async (c) =>
  c.json((await c.env.DB.prepare("SELECT * FROM Accounts ORDER BY account_key").all()).results),
);
poolApi.get("/reviews", async (c) =>
  c.json(
    (
      await c.env.DB.prepare(
        "SELECT r.review_id,r.status,a.profile_url,s.topic_ids,s.language_codes,s.consistency_score FROM Account_Reviews r JOIN Account_Assessments s ON s.assessment_id=r.review_id JOIN Accounts a ON a.account_key=s.account_key ORDER BY r.created_at DESC LIMIT 100",
      ).all()
    ).results,
  ),
);
poolApi.post("/assessments", async (c) => {
  const body = await c.req.json();
  const id = await importAssessment(c.env, body);
  return c.json({ review_id: id });
});
poolApi.post("/notify", async (c) => {
  const rows = await c.env.DB.prepare(
    "SELECT review_id FROM Account_Reviews WHERE status='pending_review' AND notification_status!='sent' ORDER BY created_at LIMIT 5",
  ).all<{ review_id: string }>();
  for (const row of rows.results) {
    try {
      // Telegram's implicit General topic has no usable thread ID; only target
      // an explicit forum topic when a real ID (> 1) is configured.
      const configuredThread = Number(c.env.GENERAL_THREAD_ID || 0);
      const threadId =
        Number.isSafeInteger(configuredThread) && configuredThread > 1
          ? configuredThread
          : undefined;
      await sendReview(c.env, row.review_id, c.env.GROUP_CHAT_ID, threadId);
    } catch {
      await c.env.DB.prepare(
        "UPDATE Account_Reviews SET notification_status='failed' WHERE review_id=?",
      )
        .bind(row.review_id)
        .run();
    }
  }
  return c.json({ processed: rows.results.length });
});
poolApi.post("/intake", async (c) => {
  const p = await c.req.json();
  return c.json(await enqueue(c.env, p.url));
});
poolApi.post("/jobs/claim", async (c) => {
  await c.env.DB.prepare(
    "UPDATE Intake_Jobs SET status='failed',error_code='lease_expired' WHERE status='running' AND attempts>=3 AND lease_until<?",
  )
    .bind(iso())
    .run();
  const token = uid();
  const until = new Date(Date.now() + 15 * 60000).toISOString();
  const row = await c.env.DB.prepare(
    "UPDATE Intake_Jobs SET status='running',claim_token=?,lease_until=?,attempts=attempts+1 WHERE job_id=(SELECT job_id FROM Intake_Jobs WHERE attempts<3 AND (status='queued' OR (status='running' AND lease_until<?)) ORDER BY created_at LIMIT 1) RETURNING *",
  )
    .bind(token, until, iso())
    .first();
  return c.json(row);
});
poolApi.post("/jobs/:id/finish", async (c) => {
  const p = await c.req.json();
  if (!["completed", "failed"].includes(p.status)) throw new Error("Invalid job status");
  const result = await c.env.DB.prepare(
    "UPDATE Intake_Jobs SET status=?,result_ref=?,error_code=?,lease_until=NULL WHERE job_id=? AND claim_token=? AND status='running' AND lease_until>?",
  )
    .bind(
      p.status,
      p.review_id || null,
      p.error_code ? text(p.error_code, 100) : null,
      c.req.param("id"),
      text(p.claim_token, 100),
      iso(),
    )
    .run();
  return c.json({ ok: result.meta.changes === 1 });
});
poolApi.get("/discovery", async (c) =>
  c.json(
    (
      await c.env.DB.prepare(
        "SELECT * FROM Discovery_Policies WHERE enabled=1 ORDER BY policy_id",
      ).all()
    ).results,
  ),
);
poolApi.post("/discovery/:id", async (c) => {
  const p = await c.req.json();
  const policy = await c.env.DB.prepare(
    "SELECT * FROM Discovery_Policies WHERE policy_id=? AND enabled=1",
  )
    .bind(c.req.param("id"))
    .first<any>();
  if (!policy) throw new Error("Policy not found");
  if (!Array.isArray(p.urls) || p.urls.length > 20)
    throw new Error("At most 20 candidates per pass");
  const pool = await c.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM Pool_Memberships m JOIN Pools p ON p.pool_id=m.pool_id WHERE p.topic_id=?",
  )
    .bind(policy.topic_id)
    .first<{ n: number }>();
  const currentCount = Number(pool?.n || 0);
  let queued = 0;
  if (currentCount < 30)
    for (const url of p.urls) {
      const normalized = sourceUrl(url);
      if (normalized.platform !== policy.platform) throw new Error("Policy platform mismatch");
      if (
        !(await c.env.DB.prepare("SELECT 1 FROM Accounts WHERE profile_url=?")
          .bind(normalized.url)
          .first())
      ) {
        const jobId = uid();
        const row = await enqueue(c.env, normalized.url, "discovery", policy.policy_id, jobId);
        if (row?.job_id === jobId) queued += 1;
      }
    }
  await c.env.DB.prepare(
    "UPDATE Discovery_Policies SET last_run_at=?,last_error=? WHERE policy_id=?",
  )
    .bind(iso(), p.error_code ? text(p.error_code, 100) : null, policy.policy_id)
    .run();
  return c.json({
    ok: true,
    topic_id: policy.topic_id,
    current_count: currentCount,
    target_min: 30,
    queued,
  });
});

// Checks retain evidence after a monitored URL is removed; history is untouched.
poolApi.get("/checks/due", async (c) =>
  c.json(
    (
      await c.env.DB.prepare(
        "SELECT l.profile_url FROM Links l WHERE NOT EXISTS(SELECT 1 FROM Account_Checks k WHERE k.profile_url=l.profile_url AND julianday(k.observed_at)>julianday('now','-1 day')) ORDER BY l.profile_url LIMIT 30",
      ).all()
    ).results,
  ),
);
poolApi.post("/checks", async (c) => {
  const p = await c.req.json();
  const url = sourceUrl(p.profile_url).url;
  if (!["accessible", "not_found", "access_error"].includes(p.access_status))
    throw new Error("Invalid access status");
  const observed = timestamp(p.observed_at);
  if (!observed || Math.abs(Date.now() - Date.parse(observed)) > 86400000)
    throw new Error("Fresh observation required");
  const latestPost = timestamp(p.latest_post_at);
  const evidence = text(p.evidence, 2000);
  if (!evidence) throw new Error("Source evidence required");
  await c.env.DB.prepare(
    "INSERT OR IGNORE INTO Account_Checks(check_id,profile_url,observed_at,access_status,latest_post_at,complete,evidence) VALUES(?,?,?,?,?,?,?)",
  )
    .bind(
      text(p.check_id, 100),
      url,
      observed,
      p.access_status,
      latestPost,
      p.complete === true ? 1 : 0,
      evidence,
    )
    .run();
  const checks = (
    await c.env.DB.prepare(
      "SELECT * FROM Account_Checks WHERE profile_url=? ORDER BY observed_at DESC,check_id DESC LIMIT 30",
    )
      .bind(url)
      .all<any>()
  ).results;
  let action = "none";
  const [latestCheck] = checks;
  const recentNotFound: any[] = [];
  for (const check of checks) {
    if (check.access_status === "not_found") recentNotFound.push(check);
    else if (check.access_status === "accessible") break;
  }
  const accessible = checks.filter(
    (check: any) => check.access_status === "accessible" && check.complete,
  );
  if (latestCheck?.access_status === "not_found" && recentNotFound.length >= 2) {
    const newest = recentNotFound[0];
    const oldest = recentNotFound[recentNotFound.length - 1];
    if (Date.parse(newest.observed_at) - Date.parse(oldest.observed_at) >= 86400000)
      action = "removed_not_found";
  } else if (latestCheck?.access_status === "accessible" && accessible.length >= 2) {
    const [a, b] = accessible;
    if (
      a.latest_post_at &&
      b.latest_post_at &&
      Date.parse(a.observed_at) - Date.parse(b.observed_at) >= 7 * 86400000 &&
      Date.parse(a.latest_post_at) < Date.now() - 180 * 86400000 &&
      Date.parse(b.latest_post_at) < Date.now() - 180 * 86400000
    )
      action = "archived_inactive";
  }
  if (action !== "none") {
    await c.env.DB.batch([
      c.env.DB.prepare(
        "INSERT INTO Account_Lifecycle_Events(event_id,profile_url,action,evidence) VALUES(?,?,?,?)",
      ).bind(uid(), url, action, JSON.stringify(checks)),
      c.env.DB.prepare("DELETE FROM Links WHERE profile_url=?").bind(url),
      c.env.DB.prepare("DELETE FROM Catalog_Routes WHERE profile_url=?").bind(url),
      c.env.DB.prepare(
        "DELETE FROM Pool_Memberships WHERE account_key IN (SELECT account_key FROM Accounts WHERE profile_url=?)",
      ).bind(url),
      c.env.DB.prepare(
        "UPDATE Accounts SET monitoring_status='archived',updated_at=CURRENT_TIMESTAMP WHERE profile_url=?",
      ).bind(url),
    ]);
  }
  return c.json({ action });
});
poolApi.post("/discovery/:id/auto-approve", async (c) => {
  // Content quality still requires complete human review; keep this endpoint as a future seam.
  await c.req.json();
  return c.json({ approved: false, reason: "human_review_required" });
});
