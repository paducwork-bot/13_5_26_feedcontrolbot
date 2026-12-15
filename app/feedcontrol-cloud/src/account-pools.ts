import { Hono } from "hono";
import { internalApiAuthMiddleware } from "./auth";
import { callTelegramApi } from "./telegram";
import taxonomy from "./taxonomy.json";

export type PoolEnv = {
  DB: D1Database;
  BOT_TOKEN: string;
  ADMIN_USER_ID: string;
  GROUP_CHAT_ID: string;
  GENERAL_THREAD_ID?: string;
  INTERNAL_API_SECRET: string;
  ENABLE_ACCOUNT_DISCOVERY?: string;
  SHARED_INTAKE_AUTO_APPROVE?: string;
};
type TaxonomyEntry = { big_topic: string; label?: string };
type TopicOption = {
  id: string;
  bigTopic: string;
  label: string;
  searchKey: string;
};
const topics: Record<string, TaxonomyEntry> = taxonomy.topics;
const platforms = ["tiktok", "youtube", "douyin", "bilibili"];
const RECHECKABLE_DUPLICATE_STATUSES = new Set<IntakeDuplicateStatus>([
  "already_monitored",
  "previously_rejected",
  "archived",
  "already_in_catalog",
]);
const COMMON_LANGUAGES: Array<{ code: string; label: string }> = [
  { code: "vi", label: "vi · Vietnamese" },
  { code: "en", label: "en · English" },
  { code: "zh", label: "zh · Chinese" },
  { code: "ja", label: "ja · Japanese" },
  { code: "ko", label: "ko · Korean" },
  { code: "th", label: "th · Thai" },
  { code: "id", label: "id · Indonesian" },
  { code: "es", label: "es · Spanish" },
  { code: "fr", label: "fr · French" },
];
const LABEL_PAGE_SIZE = 8;
function foldText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .trim();
}
const TOPIC_OPTIONS: TopicOption[] = Object.entries(topics).map(([id, meta]) => {
  const label = meta.label || id;
  return {
    id,
    bigTopic: meta.big_topic,
    label,
    searchKey: foldText(`${id} ${label} ${meta.big_topic}`),
  };
});
const BIG_TOPICS: string[] = Array.from(new Set(TOPIC_OPTIONS.map((item) => item.bigTopic)));
const SORTED_TOPIC_OPTIONS: TopicOption[] = [...TOPIC_OPTIONS].sort((a, b) =>
  a.id.localeCompare(b.id),
);
const POOLS_PAGE_SIZE = 15;
const TOPIC_INDEX_BY_ID = new Map<string, number>(
  TOPIC_OPTIONS.map((item, index) => [item.id, index]),
);
function topicLabelText(topicId: string): string {
  const idx = TOPIC_INDEX_BY_ID.get(topicId);
  if (idx === undefined) return topicId;
  const option = TOPIC_OPTIONS[idx];
  return `${option.label} (${option.id})`;
}
function topicButtonText(option: TopicOption, selected: boolean): string {
  const prefix = selected ? "✅ " : "";
  const combined = option.label;
  const maxLen = 48 - prefix.length;
  const trimmed = combined.length > maxLen ? `${combined.slice(0, maxLen - 1)}…` : combined;
  return `${prefix}${trimmed}`;
}
function searchTopicOptions(query: string): TopicOption[] {
  const tokens = foldText(query).split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  return TOPIC_OPTIONS.filter((option) => tokens.every((tok) => option.searchKey.includes(tok)));
}
const EVIDENCE_DEPTHS = new Set(["metadata_only", "subtitles_sample", "deep_video_sample"]);
const CREATOR_TYPES = new Set(["individual", "brand_or_org", "aggregator_or_faceless", "unknown"]);
const CREATOR_GENDERS = new Set(["male", "female", "mixed", "n_a", "unknown"]);
const CREATOR_AGE_GROUPS = new Set(["teen", "young_adult", "adult", "mature", "n_a", "unknown"]);
const COMMERCIAL_INTENTS = new Set(["pure_content", "mixed_monetized", "hard_sell", "unknown"]);
const AUDIENCE_GENDERS = new Set(["all", "female", "male", "unknown"]);
const AUDIENCE_AGE_GROUPS = new Set([
  "kids",
  "teen",
  "young_adult",
  "adult",
  "mature",
  "general",
  "unknown",
]);
const CONFIDENCE_LEVELS = new Set(["high", "medium", "low"]);
const POST_KINDS = new Set(["video", "image_album", "unknown"]);
const TRANSCRIPT_SOURCES = new Set(["platform_subtitle", "mlx_whisper", "none"]);
const PUBLIC_GENDERS = new Set(["male", "female"]);
const uid = () => crypto.randomUUID();
const iso = () => new Date().toISOString();
export function discoveryEnabled(env: PoolEnv): boolean {
  return ["1", "true", "yes", "on"].includes(
    String(env.ENABLE_ACCOUNT_DISCOVERY || "")
      .trim()
      .toLowerCase(),
  );
}
export function sharedAutoApproveEnabled(env: PoolEnv): boolean {
  const raw = String(env.SHARED_INTAKE_AUTO_APPROVE ?? "")
    .trim()
    .toLowerCase();
  if (!raw) return true;
  return !["0", "false", "no", "off"].includes(raw);
}
export function level(score: number | null) {
  return score === null ? "unknown" : score < 50 ? "low" : score < 80 ? "medium" : "high";
}
function text(value: unknown, max = 2000): string {
  if (typeof value !== "string" || value.length > max) throw new Error("Invalid text field");
  return value;
}
function optionalText(value: unknown, max = 2000): string | null {
  if (value == null || value === "") return null;
  return text(value, max);
}
function optionalBoolInt(value: unknown): number | null {
  if (value == null) return null;
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  throw new Error("Invalid boolean field");
}
function optionalEnum(value: unknown, allowed: Set<string>, field: string): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !allowed.has(value)) throw new Error(`Invalid ${field}`);
  return value;
}
function optionalUrl(value: unknown, max = 500): string | null {
  if (value == null || value === "") return null;
  const raw = text(value, max).trim();
  if (!raw) return null;
  const parsed = new URL(raw);
  if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password)
    throw new Error("Invalid optional URL");
  return raw;
}
function optionalStringArray(
  value: unknown,
  maxItems: number,
  maxItemLen: number,
  allowed?: Set<string>,
): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > maxItems) throw new Error("Invalid string array");
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length > maxItemLen)
      throw new Error("Invalid string array item");
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (allowed && !allowed.has(trimmed)) throw new Error("Unknown array enum value");
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}
function optionalProfileStats(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid profile_stats object");
  const clean: Record<string, number | null> = {};
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 25) throw new Error("Too many profile_stats keys");
  for (const [k, v] of entries) {
    if (!/^[a-z0-9_]{1,40}$/.test(k)) throw new Error("Invalid profile_stats key");
    if (v == null) {
      clean[k] = null;
    } else if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      clean[k] = Math.round(v * 1000) / 1000;
    } else {
      throw new Error("Invalid profile_stats value");
    }
  }
  const encoded = JSON.stringify(clean);
  if (encoded.length > 2000) throw new Error("profile_stats too large");
  return encoded;
}
function formatCompact(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "unknown";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(Math.round(value));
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
  return callTelegramApi(env, method, payload, "telegram_request_failed");
}
async function say(env: PoolEnv, chatId: number | string, message: string, keyboard?: object) {
  return telegram(env, "sendMessage", {
    chat_id: chatId,
    text: message.slice(0, 3900),
    disable_web_page_preview: true,
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
}
async function editMessage(
  env: PoolEnv,
  chatId: number | string,
  messageId: number,
  message: string,
  keyboard?: object,
) {
  return telegram(env, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: message.slice(0, 3900),
    disable_web_page_preview: true,
    reply_markup: keyboard ?? { inline_keyboard: [] },
  });
}
async function answerPoolCallback(
  env: PoolEnv,
  callbackQueryId: string,
  text?: string,
  showAlert = false,
) {
  return telegram(env, "answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text: text.slice(0, 180) } : {}),
    ...(showAlert ? { show_alert: true } : {}),
  }).catch(() => undefined);
}
async function setPoolAdminState(
  env: PoolEnv,
  userId: string,
  action: string,
  payload: Record<string, unknown> = {},
) {
  await env.DB.prepare(
    "INSERT INTO Admin_State (user_id, action, payload, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(user_id) DO UPDATE SET action = excluded.action, payload = excluded.payload, updated_at = CURRENT_TIMESTAMP",
  )
    .bind(userId, action, JSON.stringify(payload))
    .run();
}
async function getPoolAdminState(
  env: PoolEnv,
  userId: string,
): Promise<{ action: string; payload: Record<string, unknown> } | null> {
  const row = await env.DB.prepare("SELECT action, payload FROM Admin_State WHERE user_id = ?")
    .bind(userId)
    .first<{ action: string; payload: string }>();
  if (!row) return null;
  return {
    action: row.action,
    payload: JSON.parse(row.payload || "{}") as Record<string, unknown>,
  };
}
async function clearPoolAdminState(env: PoolEnv, userId: string) {
  await env.DB.prepare("DELETE FROM Admin_State WHERE user_id = ?").bind(userId).run();
}
async function createPoolCallbackToken(
  env: PoolEnv,
  prefix: "intake:" | "label:",
  action: string,
  payload: Record<string, unknown> = {},
) {
  const token = crypto.randomUUID().replace(/-/g, "");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM Callback_Tokens WHERE created_at < datetime('now', '-7 days')"),
    env.DB.prepare(
      "INSERT INTO Callback_Tokens (token, action, payload, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)",
    ).bind(token, action, JSON.stringify(payload)),
  ]);
  return `${prefix}tok:${token}`;
}
async function consumePoolCallbackToken(env: PoolEnv, token: string) {
  const row = await env.DB.prepare(
    "DELETE FROM Callback_Tokens WHERE token = ? AND created_at >= datetime('now', '-7 days') RETURNING action, payload",
  )
    .bind(token)
    .first<{ action: string; payload: string }>();
  if (!row) throw new Error("This button has expired. Please run the command again.");
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return {
    action: row.action,
    payload,
  };
}
type ProfileIdentity = {
  canonicalProfileUrl: string | null;
  handle: string | null;
  accountId: string | null;
};

export type IntakeDuplicateStatus =
  | "already_queued"
  | "already_running"
  | "pending_review"
  | "already_monitored"
  | "previously_rejected"
  | "archived"
  | "already_in_catalog";

export type IntakeDuplicate = {
  status: IntakeDuplicateStatus;
  profile_url: string;
  job_id?: string;
  review_id?: string;
  topic_name?: string;
  pools?: string[];
  monitoring_status?: string;
};

export function extractProfileIdentity(parsed: { url: string; platform: string }): ProfileIdentity {
  const u = new URL(parsed.url);
  const path = u.pathname.replace(/\/+$/, "");
  if (
    parsed.platform === "tiktok" &&
    ["www.tiktok.com", "tiktok.com", "m.tiktok.com"].includes(u.hostname)
  ) {
    const m = /^\/@([^/]+)(?:\/(?:video|photo)\/\d+)?$/i.exec(path);
    if (m) {
      return {
        canonicalProfileUrl: `https://www.tiktok.com/@${m[1]}`,
        handle: m[1],
        accountId: null,
      };
    }
  }
  if (
    parsed.platform === "youtube" &&
    ["www.youtube.com", "youtube.com", "m.youtube.com"].includes(u.hostname)
  ) {
    const handleMatch =
      /^\/@([^/]+)(?:\/(?:videos|shorts|streams|featured|about|playlists))?$/i.exec(path);
    if (handleMatch) {
      return {
        canonicalProfileUrl: `https://www.youtube.com/@${handleMatch[1]}`,
        handle: handleMatch[1],
        accountId: null,
      };
    }
    const channelMatch = /^\/channel\/([A-Za-z0-9_-]+)(?:\/.*)?$/.exec(path);
    if (channelMatch) {
      return {
        canonicalProfileUrl: `https://www.youtube.com/channel/${channelMatch[1]}`,
        handle: null,
        accountId: channelMatch[1],
      };
    }
  }
  if (
    parsed.platform === "douyin" &&
    ["www.douyin.com", "douyin.com", "www.iesdouyin.com"].includes(u.hostname)
  ) {
    const m = /^\/user\/([A-Za-z0-9_-]+)$/.exec(path);
    if (m) {
      return {
        canonicalProfileUrl: `https://www.douyin.com/user/${m[1]}`,
        handle: null,
        accountId: m[1],
      };
    }
  }
  if (parsed.platform === "bilibili" && u.hostname === "space.bilibili.com") {
    const m = /^\/(\d+)(?:\/.*)?$/.exec(path);
    if (m) {
      return {
        canonicalProfileUrl: `https://space.bilibili.com/${m[1]}`,
        handle: null,
        accountId: m[1],
      };
    }
  }
  return { canonicalProfileUrl: null, handle: null, accountId: null };
}

function urlLookupVariants(parsed: { url: string; platform: string }, identity: ProfileIdentity) {
  const candidates = new Set<string>([parsed.url.toLowerCase()]);
  if (identity.canonicalProfileUrl) {
    candidates.add(identity.canonicalProfileUrl.toLowerCase());
  }
  if (parsed.platform === "tiktok" && identity.handle) {
    const h = identity.handle.toLowerCase();
    candidates.add(`https://www.tiktok.com/@${h}`);
    candidates.add(`https://tiktok.com/@${h}`);
    candidates.add(`https://m.tiktok.com/@${h}`);
  }
  if (parsed.platform === "youtube" && identity.handle) {
    const h = identity.handle.toLowerCase();
    candidates.add(`https://www.youtube.com/@${h}`);
    candidates.add(`https://youtube.com/@${h}`);
    candidates.add(`https://m.youtube.com/@${h}`);
  }
  if (parsed.platform === "youtube" && identity.accountId) {
    const id = identity.accountId.toLowerCase();
    candidates.add(`https://www.youtube.com/channel/${id}`);
    candidates.add(`https://youtube.com/channel/${id}`);
    candidates.add(`https://m.youtube.com/channel/${id}`);
  }
  if (parsed.platform === "douyin" && identity.accountId) {
    const id = identity.accountId.toLowerCase();
    candidates.add(`https://www.douyin.com/user/${id}`);
    candidates.add(`https://douyin.com/user/${id}`);
    candidates.add(`https://www.iesdouyin.com/user/${id}`);
  }
  return [...candidates];
}

async function findOpenIntakeJob(
  env: PoolEnv,
  parsed: { url: string; platform: string },
  identity: ProfileIdentity,
): Promise<IntakeDuplicate | null> {
  const variants = urlLookupVariants(parsed, identity);
  const placeholders = variants.map(() => "?").join(",");
  const sourceFilter = discoveryEnabled(env) ? "" : "source='shared' AND ";
  const openJob = await env.DB.prepare(
    `SELECT job_id, status, source_url FROM Intake_Jobs WHERE ${sourceFilter}status IN ('queued','running') AND LOWER(source_url) IN (${placeholders}) ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(...variants)
    .first<{ job_id: string; status: string; source_url: string }>();
  if (!openJob) return null;
  return {
    status: openJob.status === "running" ? "already_running" : "already_queued",
    profile_url: identity.canonicalProfileUrl || openJob.source_url,
    job_id: openJob.job_id,
  };
}

async function findExistingAccountOrLink(
  env: PoolEnv,
  parsed: { url: string; platform: string },
  identity: ProfileIdentity,
): Promise<IntakeDuplicate | null> {
  const variants = urlLookupVariants(parsed, identity);
  const placeholders = variants.map(() => "?").join(",");
  type AccountRow = { account_key: string; profile_url: string; monitoring_status: string };
  let account = await env.DB.prepare(
    `SELECT account_key, profile_url, monitoring_status FROM Accounts WHERE LOWER(profile_url) IN (${placeholders}) LIMIT 1`,
  )
    .bind(...variants)
    .first<AccountRow>();
  if (!account && identity.accountId) {
    account = await env.DB.prepare(
      "SELECT account_key, profile_url, monitoring_status FROM Accounts WHERE platform=? AND platform_account_id=? LIMIT 1",
    )
      .bind(parsed.platform, identity.accountId)
      .first<AccountRow>();
  }
  if (!account && identity.handle) {
    account = await env.DB.prepare(
      "SELECT account_key, profile_url, monitoring_status FROM Accounts WHERE platform=? AND LTRIM(LOWER(COALESCE(handle,'')), '@')=LOWER(?) LIMIT 1",
    )
      .bind(parsed.platform, identity.handle)
      .first<AccountRow>();
  }
  if (!account) {
    account = await env.DB.prepare(
      `SELECT a.account_key, a.profile_url, a.monitoring_status FROM Intake_Jobs j JOIN Account_Assessments s ON s.assessment_id=j.result_ref JOIN Accounts a ON a.account_key=s.account_key WHERE LOWER(j.source_url) IN (${placeholders}) AND j.status='completed' AND j.result_ref IS NOT NULL ORDER BY j.created_at DESC LIMIT 1`,
    )
      .bind(...variants)
      .first<AccountRow>();
  }

  const linkVariants = new Set<string>(variants);
  if (account?.profile_url) linkVariants.add(account.profile_url.toLowerCase());
  const linkList = [...linkVariants];
  const linkPlaceholders = linkList.map(() => "?").join(",");
  const link = await env.DB.prepare(
    `SELECT profile_url, topic_name FROM Links WHERE LOWER(profile_url) IN (${linkPlaceholders}) LIMIT 1`,
  )
    .bind(...linkList)
    .first<{ profile_url: string; topic_name: string }>();

  if (!account && !link) return null;

  let latestReview: {
    review_id: string;
    status: string;
    primary_big_topic: string | null;
    is_discovery: number;
  } | null = null;
  let pools: string[] = [];
  if (account) {
    latestReview = await env.DB.prepare(
      "SELECT r.review_id, r.status, s.primary_big_topic, EXISTS(SELECT 1 FROM Intake_Jobs j WHERE j.result_ref=r.review_id AND j.source='discovery') AS is_discovery FROM Account_Assessments s JOIN Account_Reviews r ON r.review_id=s.assessment_id WHERE s.account_key=? ORDER BY s.version DESC LIMIT 1",
    )
      .bind(account.account_key)
      .first<{
        review_id: string;
        status: string;
        primary_big_topic: string | null;
        is_discovery: number;
      }>();
    const poolRows = await env.DB.prepare(
      "SELECT pool_id FROM Pool_Memberships WHERE account_key=? ORDER BY pool_id",
    )
      .bind(account.account_key)
      .all<{ pool_id: string }>();
    pools = poolRows.results.map((row) => row.pool_id);
  }

  const displayUrl =
    link?.profile_url || account?.profile_url || identity.canonicalProfileUrl || parsed.url;
  if (latestReview?.status === "pending_review") {
    if (!latestReview.is_discovery || discoveryEnabled(env)) {
      return {
        status: "pending_review",
        profile_url: displayUrl,
        review_id: latestReview.review_id,
        topic_name: link?.topic_name,
        pools,
        monitoring_status: account?.monitoring_status,
      };
    }
    if (!link && account?.monitoring_status === "candidate") {
      return null;
    }
  }
  if (!link && account?.monitoring_status === "archived") {
    return {
      status: "archived",
      profile_url: displayUrl,
      monitoring_status: account.monitoring_status,
    };
  }
  if (link || account?.monitoring_status === "active" || latestReview?.status === "approved") {
    return {
      status: "already_monitored",
      profile_url: displayUrl,
      topic_name: link?.topic_name || latestReview?.primary_big_topic || undefined,
      pools,
      monitoring_status: account?.monitoring_status,
    };
  }
  if (latestReview?.status === "rejected") {
    return {
      status: "previously_rejected",
      profile_url: displayUrl,
      review_id: latestReview.review_id,
      monitoring_status: account?.monitoring_status,
    };
  }
  return {
    status: "already_in_catalog",
    profile_url: displayUrl,
    monitoring_status: account?.monitoring_status,
  };
}

export async function inspectIntakeDuplicate(
  env: PoolEnv,
  parsed: { url: string; platform: string },
  options: { force?: boolean } = {},
): Promise<IntakeDuplicate | null> {
  const identity = extractProfileIdentity(parsed);
  const openJob = await findOpenIntakeJob(env, parsed, identity);
  if (openJob) return openJob;
  if (options.force) return null;
  return findExistingAccountOrLink(env, parsed, identity);
}

function formatDuplicateLine(dup: IntakeDuplicate): string {
  switch (dup.status) {
    case "already_queued":
      return `- Already queued: ${dup.profile_url}`;
    case "already_running":
      return `- Already running: ${dup.profile_url}`;
    case "pending_review": {
      const extra = dup.topic_name ? `; monitored in ${dup.topic_name}` : "";
      return `- Pending review: ${dup.profile_url} (review: ${dup.review_id}${extra}). Use /review_accounts.`;
    }
    case "already_monitored": {
      const details: string[] = [];
      if (dup.topic_name) details.push(`topic: ${dup.topic_name}`);
      if (dup.pools?.length) details.push(`pools: ${dup.pools.join(", ")}`);
      if (dup.monitoring_status === "paused") details.push("status: paused");
      return `- Already monitored: ${dup.profile_url}${details.length ? ` (${details.join("; ")})` : ""}`;
    }
    case "previously_rejected":
      return `- Previously rejected: ${dup.profile_url}`;
    case "archived":
      return `- Archived account: ${dup.profile_url}`;
    case "already_in_catalog":
      return `- Already in catalog: ${dup.profile_url}${dup.monitoring_status ? ` (${dup.monitoring_status})` : ""}`;
  }
}

export async function enqueue(
  env: PoolEnv,
  url: string,
  source: "shared" | "discovery" = "shared",
  policyId: string | null = null,
  jobId: string = uid(),
) {
  if (source === "discovery" && !discoveryEnabled(env)) {
    throw new Error("discovery_disabled");
  }
  const parsed = sourceUrl(url);
  if (source === "shared" && !discoveryEnabled(env)) {
    await env.DB.prepare(
      "UPDATE Intake_Jobs SET status='failed',error_code='discovery_paused',lease_until=NULL WHERE source='discovery' AND source_url=? AND status IN ('queued','running')",
    )
      .bind(parsed.url)
      .run();
  }
  await env.DB.prepare(
    "INSERT OR IGNORE INTO Intake_Jobs(job_id,source_url,platform,source,policy_id) VALUES(?,?,?,?,?)",
  )
    .bind(jobId, parsed.url, parsed.platform, source, policyId)
    .run();
  const sourceFilter = discoveryEnabled(env) ? "" : "source='shared' AND ";
  return env.DB.prepare(
    `SELECT job_id,status FROM Intake_Jobs WHERE job_id=? OR (${sourceFilter}source_url=? AND status IN ('queued','running')) ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(jobId, parsed.url)
    .first<{ job_id: string; status: string }>();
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
  const bio = optionalText(p.bio, 2000);
  const bioLink = optionalUrl(p.bio_link, 500);
  const verified = optionalBoolInt(p.verified);
  const verifyReason = optionalText(p.verify_reason, 300);
  const contentCount = count(p.content_count);
  const followingCount = count(p.following_count);
  const region = optionalText(p.region, 120);
  const isCommercial = optionalBoolInt(p.is_commercial);
  const publicGender = optionalEnum(p.public_gender, PUBLIC_GENDERS, "public_gender");
  const publicAge = count(p.public_age);
  if (publicAge !== null && publicAge > 120) throw new Error("Invalid public_age");
  const avatarUrl = optionalUrl(p.avatar_url, 1000);
  const profileStatsJson = optionalProfileStats(p.profile_stats);
  const evidenceDepth = optionalEnum(p.evidence_depth, EVIDENCE_DEPTHS, "evidence_depth");
  const inspectedVideoCount = count(p.inspected_video_count);
  if (inspectedVideoCount !== null && inspectedVideoCount > 10)
    throw new Error("Invalid inspected_video_count");
  const creatorType = optionalEnum(p.creator_type, CREATOR_TYPES, "creator_type");
  const creatorGender = optionalEnum(p.creator_gender, CREATOR_GENDERS, "creator_gender");
  const creatorAgeGroup = optionalEnum(
    p.creator_age_group,
    CREATOR_AGE_GROUPS,
    "creator_age_group",
  );
  const commercialIntent = optionalEnum(
    p.commercial_intent,
    COMMERCIAL_INTENTS,
    "commercial_intent",
  );
  const audienceGender = optionalEnum(p.audience_gender, AUDIENCE_GENDERS, "audience_gender");
  const audienceAgeGroups = optionalStringArray(p.audience_age_groups, 2, 30, AUDIENCE_AGE_GROUPS);
  const audienceConfidence = optionalEnum(
    p.audience_confidence,
    CONFIDENCE_LEVELS,
    "audience_confidence",
  );
  const styleSummary = optionalText(p.style_summary, 600);
  const audienceSummary = optionalText(p.audience_summary, 600);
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
    const postTags = optionalStringArray(post.tags, 30, 100);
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
      kind: optionalEnum(post.kind, POST_KINDS, "post kind"),
      duration_ms: count(post.duration_ms),
      collects: count(post.collects),
      tags_json: postTags.length ? JSON.stringify(postTags) : null,
      music_title: optionalText(post.music_title, 300),
      is_original_sound: optionalBoolInt(post.is_original_sound),
      location: optionalText(post.location, 200),
      transcript_excerpt: optionalText(post.transcript_excerpt, 2500),
      transcript_source: optionalEnum(
        post.transcript_source,
        TRANSCRIPT_SOURCES,
        "transcript_source",
      ),
      ocr_excerpt: optionalText(post.ocr_excerpt, 1500),
    };
  });
  if (new Set(posts.map((p: any) => p.post_id)).size !== posts.length)
    throw new Error("Duplicate posts");
  const latest = latestPost;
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
    bio,
    bioLink,
    verified,
    verifyReason,
    contentCount,
    followingCount,
    region,
    isCommercial,
    publicGender,
    publicAge,
    avatarUrl,
    profileStatsJson,
    evidenceDepth,
    inspectedVideoCount,
    creatorType,
    creatorGender,
    creatorAgeGroup,
    commercialIntent,
    audienceGender,
    audienceAgeGroups,
    audienceConfidence,
    styleSummary,
    audienceSummary,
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
      "INSERT INTO Account_Snapshots(snapshot_id,account_key,observed_at,followers,total_likes,latest_post_at,access_status,coverage,source_ref,bio,bio_link,verified,verify_reason,content_count,following_count,region,is_commercial,public_gender,public_age,avatar_url,profile_stats_json) VALUES(?,?,?,?,?,?,'accessible',?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).bind(
      p.id,
      p.account_key,
      p.observed,
      p.followers,
      p.likes,
      p.latest,
      p.coverage,
      p.profile,
      p.bio,
      p.bioLink,
      p.verified,
      p.verifyReason,
      p.contentCount,
      p.followingCount,
      p.region,
      p.isCommercial,
      p.publicGender,
      p.publicAge,
      p.avatarUrl,
      p.profileStatsJson,
    ),
    env.DB.prepare(
      "INSERT INTO Account_Assessments(assessment_id,payload_hash,account_key,snapshot_id,version,language_codes,topic_ids,primary_big_topic,consistency_score,activity_status,evidence_summary,method_version,taxonomy_version,evidence_depth,inspected_video_count,creator_type,creator_gender,creator_age_group,commercial_intent,audience_gender,audience_age_groups,audience_confidence,style_summary,audience_summary) VALUES(?,?,?,?,COALESCE((SELECT MAX(version)+1 FROM Account_Assessments WHERE account_key=?),1),?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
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
      p.evidenceDepth,
      p.inspectedVideoCount,
      p.creatorType,
      p.creatorGender,
      p.creatorAgeGroup,
      p.commercialIntent,
      p.audienceGender,
      p.audienceAgeGroups.length ? JSON.stringify(p.audienceAgeGroups) : null,
      p.audienceConfidence,
      p.styleSummary,
      p.audienceSummary,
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
        "INSERT INTO Post_Observations(observation_id,post_key,assessment_id,observed_at,caption,views,likes,shares,comments,kind,duration_ms,collects,tags_json,music_title,is_original_sound,location,transcript_excerpt,transcript_source,ocr_excerpt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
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
        post.kind,
        post.duration_ms,
        post.collects,
        post.tags_json,
        post.music_title,
        post.is_original_sound,
        post.location,
        post.transcript_excerpt,
        post.transcript_source,
        post.ocr_excerpt,
      ),
    );
    statements.push(
      env.DB.prepare(
        "INSERT INTO Account_Evidence(evidence_id,assessment_id,source_ref,excerpt,topic_id,language_code) VALUES(?,?,?,?,?,?)",
      ).bind(
        `${p.id}:${i}`,
        p.id,
        post.post_url,
        (post.transcript_excerpt || post.caption).slice(0, 2000),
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
    "SELECT r.*, s.*, a.platform,a.platform_account_id,a.handle,a.display_name,a.profile_url,a.monitoring_status,n.followers,n.total_likes,n.latest_post_at,n.observed_at,n.bio,n.bio_link,n.verified,n.verify_reason,n.content_count,n.following_count,n.region,n.is_commercial,n.public_gender,n.public_age,n.avatar_url,n.profile_stats_json FROM Account_Reviews r JOIN Account_Assessments s ON s.assessment_id=r.review_id JOIN Accounts a ON a.account_key=s.account_key JOIN Account_Snapshots n ON n.snapshot_id=s.snapshot_id WHERE r.review_id=?",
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
export async function sendReview(
  env: PoolEnv,
  id: string,
  chatId: number | string,
  threadId?: number,
) {
  const r = await getReview(env, id);
  if (!r || r.status !== "pending_review") return;
  const topicIds = JSON.parse(r.topic_ids) as string[];
  const languageCodes = JSON.parse(r.language_codes) as string[];
  const audienceAgeGroups: string[] = r.audience_age_groups
    ? JSON.parse(r.audience_age_groups)
    : [];
  const profileStats: Record<string, number | null> = r.profile_stats_json
    ? JSON.parse(r.profile_stats_json)
    : {};
  const stats = await env.DB.prepare(
    "SELECT views,likes,collects,shares FROM Post_Observations WHERE assessment_id=? ORDER BY (SELECT published_at FROM Posts WHERE Posts.post_key=Post_Observations.post_key) DESC LIMIT 5",
  )
    .bind(id)
    .all<{
      views: number | null;
      likes: number | null;
      collects: number | null;
      shares: number | null;
    }>();
  const medNum = (key: "views" | "likes" | "collects" | "shares") => {
    const v = stats.results
      .map((x) => x[key])
      .filter((x): x is number => x !== null)
      .sort((a, b) => a - b);
    return v.length ? (v[Math.floor((v.length - 1) / 2)] + v[Math.floor(v.length / 2)]) / 2 : null;
  };
  const needsLabels = !topicIds.length || !languageCodes.length;
  const titleParts = [r.display_name || r.handle];
  if (r.display_name && r.handle && r.display_name !== r.handle) {
    titleParts.push(`(@${r.handle.replace(/^@/, "")})`);
  }
  if (r.verified === 1) titleParts.push("[verified]");
  if (r.is_commercial === 1) titleParts.push("[commercial]");
  const lines = [`Account review: ${titleParts.join(" ")}`, r.profile_url];
  if (r.bio) {
    const cleanBio = String(r.bio).replace(/\s+/g, " ").trim().slice(0, 220);
    lines.push(`Bio: ${cleanBio}${r.bio_link ? ` | link: ${r.bio_link}` : ""}`);
  }
  const evidenceTag = r.evidence_depth
    ? ` | Evidence: ${r.evidence_depth}${r.inspected_video_count ? ` (${r.inspected_video_count} videos)` : ""}`
    : "";
  lines.push(`Language: ${languageCodes.join(", ") || "unknown"}${evidenceTag}`);
  lines.push(`Topics: ${topicIds.length ? topicIds.join(", ") : "unknown (needs /label)"}`);
  lines.push(
    `Consistency: ${r.consistency_score ?? "unknown"}/100 (${level(r.consistency_score)}) | Activity: ${r.activity_status}`,
  );
  if (r.creator_type || r.creator_gender || r.creator_age_group || r.commercial_intent) {
    const creatorParts = [
      r.creator_type || "unknown",
      `gender: ${r.creator_gender || "unknown"}`,
      `age: ${r.creator_age_group || "unknown"}`,
      `intent: ${r.commercial_intent || "unknown"}`,
    ];
    lines.push(`Creator: ${creatorParts.join(" | ")}`);
  }
  if (r.audience_gender || audienceAgeGroups.length || r.audience_confidence) {
    const ageText = audienceAgeGroups.length ? audienceAgeGroups.join(", ") : "unknown";
    const confText = r.audience_confidence ? ` (conf: ${r.audience_confidence})` : "";
    lines.push(`Audience: gender: ${r.audience_gender || "unknown"} | age: ${ageText}${confText}`);
  }
  if (r.style_summary) {
    lines.push(`Style: ${r.style_summary}`);
  }
  if (r.audience_summary) {
    lines.push(`Audience note: ${r.audience_summary}`);
  }
  const statBits = [
    `Followers: ${formatCompact(r.followers)}`,
    `likes: ${formatCompact(r.total_likes)}`,
  ];
  if (r.content_count != null) statBits.push(`posts: ${formatCompact(r.content_count)}`);
  if (profileStats.posts_per_week != null) statBits.push(`~${profileStats.posts_per_week}/wk`);
  if (profileStats.median_duration_sec != null)
    statBits.push(`med dur: ${Math.round(profileStats.median_duration_sec)}s`);
  if (r.region) statBits.push(`region: ${r.region}`);
  lines.push(statBits.join(" | "));
  const medViews = medNum("views");
  const medLikes = medNum("likes");
  const medCollects = medNum("collects");
  const medShares = medNum("shares");
  const saveRate =
    profileStats.collect_per_view_pct != null
      ? ` (save rate: ${profileStats.collect_per_view_pct}%)`
      : "";
  lines.push(
    `Recent median views/likes/saves/shares: ${formatCompact(medViews)}/${formatCompact(medLikes)}/${formatCompact(medCollects)}/${formatCompact(medShares)}${saveRate}`,
  );
  lines.push(`Latest observed: ${r.latest_post_at || "unknown"}`);
  lines.push(`Evidence: ${r.evidence_summary}`);
  lines.push(`Review: ${id}`);
  if (needsLabels) {
    lines.push(
      `Set labels before approval: tap Label below (or /label ${id} ${languageCodes.join(",") || "vi"} <topic_id>)`,
    );
  }
  const message = lines.join("\n");
  const keyboard = {
    inline_keyboard: [
      [
        { text: "Approve", callback_data: `review:a:${id}` },
        { text: "Reject", callback_data: `review:r:${id}` },
      ],
      [
        { text: "Label", callback_data: `review:l:${id}` },
        { text: "Open profile", url: r.profile_url },
      ],
    ],
  };
  const sent = await telegram(env, "sendMessage", {
    chat_id: chatId,
    text: message.slice(0, 3900),
    disable_web_page_preview: true,
    ...(threadId ? { message_thread_id: threadId } : {}),
    reply_markup: keyboard,
  });
  if (sent?.message_id != null) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO Account_Review_Messages(review_id,chat_id,message_id) VALUES(?,?,?)",
    )
      .bind(id, String(chatId), Number(sent.message_id))
      .run();
  }
  await env.DB.prepare("UPDATE Account_Reviews SET notification_status='sent' WHERE review_id=?")
    .bind(id)
    .run();
}

async function relabelReview(
  env: PoolEnv,
  reviewId: string,
  languages: string[],
  topicIds: string[],
) {
  const r = await getReview(env, reviewId);
  if (!r || r.status !== "pending_review") {
    throw new Error("Only pending reviews can be relabeled.");
  }
  const observed = (
    await env.DB.prepare(
      "SELECT p.platform_post_id AS post_id,p.post_url,p.published_at,o.caption,o.views,o.likes,o.shares,o.comments,o.kind,o.duration_ms,o.collects,o.tags_json,o.music_title,o.is_original_sound,o.location,o.transcript_excerpt,o.transcript_source,o.ocr_excerpt FROM Post_Observations o JOIN Posts p ON p.post_key=o.post_key WHERE o.assessment_id=?",
    )
      .bind(reviewId)
      .all()
  ).results.map((post: any) => ({
    ...post,
    tags: post.tags_json ? JSON.parse(post.tags_json) : [],
  }));
  const id = await importAssessment(env, {
    request_id: uid(),
    platform: r.platform,
    account_id: r.platform_account_id,
    profile_url: r.profile_url,
    handle: r.handle,
    display_name: r.display_name,
    language: languages,
    topics: topicIds,
    consistency_score: r.consistency_score,
    observed_at: r.observed_at,
    latest_post_at: r.latest_post_at,
    followers: r.followers,
    total_likes: r.total_likes,
    bio: r.bio,
    bio_link: r.bio_link,
    verified: r.verified,
    verify_reason: r.verify_reason,
    content_count: r.content_count,
    following_count: r.following_count,
    region: r.region,
    is_commercial: r.is_commercial,
    public_gender: r.public_gender,
    public_age: r.public_age,
    avatar_url: r.avatar_url,
    profile_stats: r.profile_stats_json ? JSON.parse(r.profile_stats_json) : null,
    evidence_depth: r.evidence_depth,
    inspected_video_count: r.inspected_video_count,
    creator_type: r.creator_type,
    creator_gender: r.creator_gender,
    creator_age_group: r.creator_age_group,
    commercial_intent: r.commercial_intent,
    audience_gender: r.audience_gender,
    audience_age_groups: r.audience_age_groups ? JSON.parse(r.audience_age_groups) : [],
    audience_confidence: r.audience_confidence,
    style_summary: r.style_summary,
    audience_summary: r.audience_summary,
    evidence_summary: "Operator corrected labels for assessment " + reviewId,
    method_version: "manual-label.v1",
    coverage: "inherited_bounded_sample",
    posts: observed,
  });
  return { id, review: r };
}

type LabelWizardStep = "lang" | "big" | "small" | "search" | "confirm";
type LabelWizardState = {
  reviewId: string;
  languages: string[];
  topics: string[];
  step: LabelWizardStep;
  bigIndex?: number;
  page?: number;
  searchQuery?: string;
  messageId?: number;
};

function parseLabelWizardState(payload: Record<string, unknown>): LabelWizardState | null {
  const reviewId = typeof payload.reviewId === "string" ? payload.reviewId : "";
  if (!reviewId) return null;
  const languages = Array.isArray(payload.languages)
    ? payload.languages.filter((x): x is string => typeof x === "string" && /^[a-z]{2}$/.test(x))
    : [];
  const topicIds = Array.isArray(payload.topics)
    ? payload.topics.filter((x): x is string => typeof x === "string" && Boolean(topics[x]))
    : [];
  const rawStep = typeof payload.step === "string" ? payload.step : "lang";
  const step: LabelWizardStep = ["lang", "big", "small", "search", "confirm"].includes(rawStep)
    ? (rawStep as LabelWizardStep)
    : "lang";
  return {
    reviewId,
    languages: Array.from(new Set(languages)).slice(0, 2),
    topics: Array.from(new Set(topicIds)).slice(0, 3),
    step,
    bigIndex: typeof payload.bigIndex === "number" ? payload.bigIndex : undefined,
    page: typeof payload.page === "number" && payload.page >= 0 ? payload.page : 0,
    searchQuery: typeof payload.searchQuery === "string" ? payload.searchQuery : undefined,
    messageId: typeof payload.messageId === "number" ? payload.messageId : undefined,
  };
}

function accountDisplayTitle(r: any): string {
  const name = r.display_name || r.handle || r.platform_account_id;
  if (r.display_name && r.handle && r.display_name !== r.handle) {
    return `${r.display_name} (@${String(r.handle).replace(/^@/, "")})`;
  }
  return String(name);
}

function paginateList<T>(items: T[], page: number, pageSize = LABEL_PAGE_SIZE) {
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const currentPage = Math.max(0, Math.min(page, pageCount - 1));
  const slice = items.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  return { slice, currentPage, pageCount };
}

function renderLabelWizard(r: any, state: LabelWizardState) {
  const title = accountDisplayTitle(r);
  const canSave = state.languages.length >= 1 && state.topics.length >= 1;
  const lines: string[] = [
    state.step === "confirm" ? `Confirm labels for: ${title}` : `Label account: ${title}`,
    r.profile_url,
    `Languages (${state.languages.length}/2): ${state.languages.length ? state.languages.join(", ") : "none"}`,
  ];
  if (state.topics.length) {
    lines.push(`Topics (${state.topics.length}/3):`);
    for (const topicId of state.topics) {
      lines.push(`• ${topicLabelText(topicId)}`);
    }
  } else {
    lines.push("Topics (0/3): none");
  }

  const keyboard: Array<Array<{ text: string; callback_data: string }>> = [];

  if (state.step === "lang") {
    lines.push(
      "",
      "Step 1/2: Tap languages (max 2), or type a 2-letter code (e.g. de) or a topic keyword.",
    );
    for (let i = 0; i < COMMON_LANGUAGES.length; i += 3) {
      keyboard.push(
        COMMON_LANGUAGES.slice(i, i + 3).map((item) => ({
          text: `${state.languages.includes(item.code) ? "✅ " : ""}${item.label}`,
          callback_data: `label:lang:${item.code}`,
        })),
      );
    }
    const navRow: Array<{ text: string; callback_data: string }> = [];
    if (state.languages.length >= 1) {
      navRow.push({ text: "Next: Topics →", callback_data: "label:step:big:0" });
    }
    if (canSave) {
      navRow.push({ text: "Review & Save", callback_data: "label:confirm" });
    }
    if (navRow.length) keyboard.push(navRow);
    keyboard.push([{ text: "Cancel", callback_data: "label:cancel" }]);
  } else if (state.step === "big") {
    const { slice, currentPage, pageCount } = paginateList(BIG_TOPICS, state.page || 0);
    lines.push(
      "",
      `Step 2/2: Pick a Big Topic (page ${currentPage + 1}/${pageCount}), or type a keyword in chat to search topics (e.g. ai, cooking, english).`,
    );
    for (let i = 0; i < slice.length; i += 2) {
      const row: Array<{ text: string; callback_data: string }> = [];
      for (const bigTopic of slice.slice(i, i + 2)) {
        const bigIndex = BIG_TOPICS.indexOf(bigTopic);
        const selectedCount = state.topics.filter(
          (tid) => topics[tid]?.big_topic === bigTopic,
        ).length;
        const suffix = selectedCount ? ` (${selectedCount})` : "";
        const label =
          bigTopic.length > 26 - suffix.length
            ? `${bigTopic.slice(0, 25 - suffix.length)}…${suffix}`
            : `${bigTopic}${suffix}`;
        row.push({ text: label, callback_data: `label:big:${bigIndex}:0` });
      }
      keyboard.push(row);
    }
    if (pageCount > 1) {
      const pager: Array<{ text: string; callback_data: string }> = [];
      if (currentPage > 0) {
        pager.push({ text: "◀ Prev", callback_data: `label:step:big:${currentPage - 1}` });
      }
      if (currentPage < pageCount - 1) {
        pager.push({ text: "Next ▶", callback_data: `label:step:big:${currentPage + 1}` });
      }
      if (pager.length) keyboard.push(pager);
    }
    const navRow: Array<{ text: string; callback_data: string }> = [
      { text: "← Languages", callback_data: "label:step:lang" },
    ];
    if (canSave) {
      navRow.push({
        text: `Review & Save (${state.topics.length})`,
        callback_data: "label:confirm",
      });
    }
    keyboard.push(navRow);
    keyboard.push([{ text: "Cancel", callback_data: "label:cancel" }]);
  } else if (state.step === "small") {
    const bigIndex = state.bigIndex ?? 0;
    const bigTopic = BIG_TOPICS[bigIndex] || BIG_TOPICS[0];
    const items = TOPIC_OPTIONS.filter((opt) => opt.bigTopic === bigTopic);
    const { slice, currentPage, pageCount } = paginateList(items, state.page || 0);
    lines.push(
      "",
      `Big Topic: ${bigTopic} (page ${currentPage + 1}/${pageCount})`,
      "Tap topics to toggle (max 3), or type a keyword in chat to search.",
    );
    for (const opt of slice) {
      const topicIdx = TOPIC_INDEX_BY_ID.get(opt.id)!;
      keyboard.push([
        {
          text: topicButtonText(opt, state.topics.includes(opt.id)),
          callback_data: `label:top:${topicIdx}`,
        },
      ]);
    }
    if (pageCount > 1) {
      const pager: Array<{ text: string; callback_data: string }> = [];
      if (currentPage > 0) {
        pager.push({ text: "◀ Prev", callback_data: `label:big:${bigIndex}:${currentPage - 1}` });
      }
      if (currentPage < pageCount - 1) {
        pager.push({ text: "Next ▶", callback_data: `label:big:${bigIndex}:${currentPage + 1}` });
      }
      if (pager.length) keyboard.push(pager);
    }
    keyboard.push([
      { text: "← Big Topics", callback_data: "label:step:big:0" },
      { text: "← Languages", callback_data: "label:step:lang" },
    ]);
    const actionRow: Array<{ text: string; callback_data: string }> = [];
    if (canSave) {
      actionRow.push({
        text: `Review & Save (${state.topics.length})`,
        callback_data: "label:confirm",
      });
    }
    actionRow.push({ text: "Cancel", callback_data: "label:cancel" });
    keyboard.push(actionRow);
  } else if (state.step === "search") {
    const query = state.searchQuery || "";
    const matches = searchTopicOptions(query);
    const { slice, currentPage, pageCount } = paginateList(matches, state.page || 0);
    if (matches.length) {
      lines.push(
        "",
        `Search "${query}": ${matches.length} topic(s) found (page ${currentPage + 1}/${pageCount}).`,
        "Tap to toggle (max 3), or type another keyword.",
      );
      for (const opt of slice) {
        const topicIdx = TOPIC_INDEX_BY_ID.get(opt.id)!;
        keyboard.push([
          {
            text: topicButtonText(opt, state.topics.includes(opt.id)),
            callback_data: `label:top:${topicIdx}`,
          },
        ]);
      }
      if (pageCount > 1) {
        const pager: Array<{ text: string; callback_data: string }> = [];
        if (currentPage > 0) {
          pager.push({ text: "◀ Prev", callback_data: `label:search:${currentPage - 1}` });
        }
        if (currentPage < pageCount - 1) {
          pager.push({ text: "Next ▶", callback_data: `label:search:${currentPage + 1}` });
        }
        if (pager.length) keyboard.push(pager);
      }
    } else {
      lines.push("", `No topics matched "${query}". Type another keyword or browse Big Topics.`);
    }
    keyboard.push([
      { text: "← Big Topics", callback_data: "label:step:big:0" },
      { text: "← Languages", callback_data: "label:step:lang" },
    ]);
    const actionRow: Array<{ text: string; callback_data: string }> = [];
    if (canSave) {
      actionRow.push({
        text: `Review & Save (${state.topics.length})`,
        callback_data: "label:confirm",
      });
    }
    actionRow.push({ text: "Cancel", callback_data: "label:cancel" });
    keyboard.push(actionRow);
  } else if (state.step === "confirm") {
    lines.push("", "Tap Confirm & Save to update this review and generate the updated card.");
    keyboard.push([{ text: "✅ Confirm & Save", callback_data: "label:save" }]);
    keyboard.push([
      { text: "← Edit Languages", callback_data: "label:step:lang" },
      { text: "← Edit Topics", callback_data: "label:step:big:0" },
    ]);
    keyboard.push([{ text: "Cancel", callback_data: "label:cancel" }]);
  }

  return {
    text: lines.join("\n"),
    reply_markup: { inline_keyboard: keyboard },
  };
}

async function openLabelWizard(
  env: PoolEnv,
  chatId: number | string,
  userId: string,
  reviewId: string,
  messageId?: number,
) {
  const r = await getReview(env, reviewId);
  if (!r || r.status !== "pending_review") {
    await clearPoolAdminState(env, userId);
    const msg = "Only pending reviews can be relabeled.";
    if (messageId) return editMessage(env, chatId, messageId, msg);
    return say(env, chatId, msg);
  }
  const existingLangs = (JSON.parse(r.language_codes || "[]") as string[]).filter((c) =>
    /^[a-z]{2}$/.test(c),
  );
  const existingTopics = (JSON.parse(r.topic_ids || "[]") as string[]).filter((t) =>
    Boolean(topics[t]),
  );
  const state: LabelWizardState = {
    reviewId,
    languages: existingLangs.slice(0, 2),
    topics: existingTopics.slice(0, 3),
    step: existingLangs.length ? "big" : "lang",
    page: 0,
    messageId,
  };
  const view = renderLabelWizard(r, state);
  let activeMessageId = messageId;
  if (messageId) {
    await editMessage(env, chatId, messageId, view.text, view.reply_markup);
  } else {
    const sent = await say(env, chatId, view.text, view.reply_markup);
    if (sent?.message_id != null) activeMessageId = Number(sent.message_id);
  }
  await setPoolAdminState(env, userId, "label_wizard", {
    ...state,
    messageId: activeMessageId,
  });
}

async function openLabelSelector(env: PoolEnv, chatId: number | string, userId: string) {
  const discoveryFilter = discoveryEnabled(env)
    ? ""
    : "AND NOT EXISTS(SELECT 1 FROM Intake_Jobs j WHERE j.result_ref=r.review_id AND j.source='discovery') ";
  const rows = (
    await env.DB.prepare(
      `SELECT r.review_id,a.display_name,a.handle,aa.language_codes,aa.topic_ids FROM Account_Reviews r JOIN Account_Assessments aa ON aa.assessment_id=r.review_id JOIN Accounts a ON a.account_key=aa.account_key WHERE r.status='pending_review' ${discoveryFilter}ORDER BY r.created_at DESC LIMIT 10`,
    ).all<{
      review_id: string;
      display_name: string | null;
      handle: string | null;
      language_codes: string;
      topic_ids: string;
    }>()
  ).results;
  if (!rows.length) {
    await clearPoolAdminState(env, userId);
    return say(env, chatId, "No pending account reviews.");
  }
  if (rows.length === 1) {
    return openLabelWizard(env, chatId, userId, rows[0].review_id);
  }
  await setPoolAdminState(env, userId, "label_select_review", {});
  const keyboard = rows.map((row) => {
    const langs = JSON.parse(row.language_codes || "[]") as string[];
    const tids = JSON.parse(row.topic_ids || "[]") as string[];
    const title = accountDisplayTitle(row);
    const badge = tids.length ? `${langs.join(",") || "?"} · ${tids.length}t` : "needs label";
    const maxTitle = Math.max(10, 44 - badge.length - 3);
    const shortTitle = title.length > maxTitle ? `${title.slice(0, maxTitle - 1)}…` : title;
    return [
      {
        text: `${shortTitle} · ${badge}`,
        callback_data: `label:pick:${row.review_id}`,
      },
    ];
  });
  keyboard.push([{ text: "Cancel", callback_data: "label:cancel" }]);
  return say(env, chatId, "Choose a pending account to label:", { inline_keyboard: keyboard });
}

type IntakeAnalysis = {
  fresh: Array<{ url: string; displayUrl: string }>;
  recheckable: Array<{ url: string; displayUrl: string; duplicate: IntakeDuplicate }>;
  blocked: Array<{ url: string; duplicate: IntakeDuplicate }>;
  inMessageDuplicates: string[];
  unsupported: string[];
};

async function analyzeIntakeUrls(env: PoolEnv, rawUrls: string[]): Promise<IntakeAnalysis> {
  const fresh: IntakeAnalysis["fresh"] = [];
  const recheckable: IntakeAnalysis["recheckable"] = [];
  const blocked: IntakeAnalysis["blocked"] = [];
  const inMessageDuplicates: string[] = [];
  const unsupported: string[] = [];
  const seenInMessage = new Set<string>();

  for (const url of rawUrls.slice(0, 5)) {
    let parsed: { url: string; platform: string };
    try {
      parsed = sourceUrl(url);
    } catch {
      unsupported.push(url);
      continue;
    }
    const identity = extractProfileIdentity(parsed);
    const displayUrl = identity.canonicalProfileUrl || parsed.url;
    const dedupeKey = displayUrl.toLowerCase();
    if (seenInMessage.has(dedupeKey)) {
      inMessageDuplicates.push(displayUrl);
      continue;
    }
    seenInMessage.add(dedupeKey);

    const duplicate = await inspectIntakeDuplicate(env, parsed, { force: false });
    if (!duplicate) {
      fresh.push({ url: parsed.url, displayUrl });
    } else if (RECHECKABLE_DUPLICATE_STATUSES.has(duplicate.status)) {
      recheckable.push({ url: parsed.url, displayUrl, duplicate });
    } else {
      blocked.push({ url: parsed.url, duplicate });
    }
  }
  return { fresh, recheckable, blocked, inMessageDuplicates, unsupported };
}

async function enqueueIntakeUrls(
  env: PoolEnv,
  rawUrls: string[],
  options: { force: boolean; jobIdPrefix: string },
) {
  let queued = 0;
  let unsupported = 0;
  const skippedLines: string[] = [];
  const recheckableUrls: string[] = [];
  const seenInMessage = new Set<string>();

  for (const [index, url] of rawUrls.slice(0, 5).entries()) {
    let parsed: { url: string; platform: string };
    try {
      parsed = sourceUrl(url);
    } catch {
      unsupported += 1;
      continue;
    }
    const identity = extractProfileIdentity(parsed);
    const dedupeKey = (identity.canonicalProfileUrl || parsed.url).toLowerCase();
    if (seenInMessage.has(dedupeKey)) {
      skippedLines.push(`- Duplicate in message: ${identity.canonicalProfileUrl || parsed.url}`);
      continue;
    }
    seenInMessage.add(dedupeKey);

    const duplicate = await inspectIntakeDuplicate(env, parsed, { force: options.force });
    if (duplicate) {
      skippedLines.push(formatDuplicateLine(duplicate));
      if (RECHECKABLE_DUPLICATE_STATUSES.has(duplicate.status)) {
        recheckableUrls.push(parsed.url);
      }
      continue;
    }

    const jobId = `${options.jobIdPrefix}:${index}`;
    const row = await enqueue(env, parsed.url, "shared", null, jobId);
    if (row && row.job_id !== jobId) {
      skippedLines.push(
        formatDuplicateLine({
          status: row.status === "running" ? "already_running" : "already_queued",
          profile_url: identity.canonicalProfileUrl || parsed.url,
          job_id: row.job_id,
        }),
      );
      continue;
    }
    queued += 1;
  }

  return { queued, unsupported, skippedLines, recheckableUrls };
}

function formatIntakeResultLines(
  result: {
    queued: number;
    unsupported: number;
    skippedLines: string[];
    recheckableUrls: string[];
  },
  forceRecheck: boolean,
  autoApprove = true,
): string[] {
  const lines: string[] = [];
  if (result.queued) {
    const modeNote = autoApprove
      ? "Scheduled for the 06:00 morning batch (auto-approve enabled; no review card will be sent unless action is needed)."
      : "Scheduled for the 06:00 morning batch (reviews will be sent after evaluation).";
    lines.push(
      `Queued ${result.queued} link(s)${forceRecheck ? " for re-evaluation" : ""}${result.unsupported ? ` (skipped ${result.unsupported} unsupported)` : ""}. ${modeNote}`,
    );
  } else {
    lines.push(
      `No new links queued.${result.unsupported ? ` (skipped ${result.unsupported} unsupported)` : ""}`,
    );
  }
  if (result.skippedLines.length) {
    if (result.queued) lines.push(`Skipped ${result.skippedLines.length} duplicate link(s):`);
    lines.push(...result.skippedLines);
  }
  if (result.recheckableUrls.length && !forceRecheck) {
    lines.push("Use /intake --recheck <url> to force re-evaluation.");
  }
  return lines;
}

async function promptIntakeLinks(
  env: PoolEnv,
  chatId: number | string,
  userId: string,
  forceDefault: boolean,
) {
  await setPoolAdminState(env, userId, "intake_wait_links", { force: forceDefault });
  const text = forceDefault
    ? "Force recheck mode.\nSend links to re-evaluate (TikTok, Douyin, YouTube, Bilibili), one per line (up to 5)."
    : "Send account or video links to evaluate (TikTok, Douyin, YouTube, Bilibili), one per line (up to 5).";
  return say(env, chatId, text, {
    inline_keyboard: [[{ text: "Cancel", callback_data: "intake:cancel" }]],
  });
}

async function showIntakeConfirmation(
  env: PoolEnv,
  chatId: number | string,
  userId: string,
  rawText: string,
  forceDefault: boolean,
) {
  const urls = rawText.match(/https:\/\/[^\s<>]+/g) || [];
  if (!urls.length) {
    return say(
      env,
      chatId,
      "No valid HTTPS links found. Send one link per line (TikTok, Douyin, YouTube, Bilibili), or tap Cancel.",
      { inline_keyboard: [[{ text: "Cancel", callback_data: "intake:cancel" }]] },
    );
  }
  const analysis = await analyzeIntakeUrls(env, urls);
  const lines: string[] = [];
  if (analysis.fresh.length) {
    lines.push(`Ready to evaluate (${analysis.fresh.length}):`);
    for (const item of analysis.fresh) lines.push(`- ${item.displayUrl}`);
  }
  if (analysis.recheckable.length) {
    if (lines.length) lines.push("");
    lines.push(`Already in system — can recheck (${analysis.recheckable.length}):`);
    for (const item of analysis.recheckable) lines.push(formatDuplicateLine(item.duplicate));
  }
  if (analysis.blocked.length) {
    if (lines.length) lines.push("");
    lines.push(`Cannot queue now (${analysis.blocked.length}):`);
    for (const item of analysis.blocked) lines.push(formatDuplicateLine(item.duplicate));
  }
  if (analysis.inMessageDuplicates.length) {
    if (lines.length) lines.push("");
    lines.push("Duplicates in message (ignored):");
    for (const dup of analysis.inMessageDuplicates) lines.push(`- ${dup}`);
  }
  if (analysis.unsupported.length) {
    if (lines.length) lines.push("");
    lines.push(`Unsupported URLs (${analysis.unsupported.length}):`);
    for (const bad of analysis.unsupported) lines.push(`- ${bad}`);
  }

  const freshUrls = analysis.fresh.map((item) => item.url);
  const recheckUrls = analysis.recheckable.map((item) => item.url);
  if (!freshUrls.length && !recheckUrls.length) {
    if (analysis.blocked.length) {
      await clearPoolAdminState(env, userId);
      return say(env, chatId, lines.join("\n"));
    }
    lines.push("", "Send supported links (TikTok, Douyin, YouTube, Bilibili), or tap Cancel.");
    return say(env, chatId, lines.join("\n"), {
      inline_keyboard: [[{ text: "Cancel", callback_data: "intake:cancel" }]],
    });
  }

  const allUrls = [...freshUrls, ...recheckUrls];
  await setPoolAdminState(env, userId, "intake_confirm", { freshUrls, recheckUrls });
  const keyboard: Array<Array<{ text: string; callback_data: string }>> = [];
  if (freshUrls.length && !recheckUrls.length) {
    keyboard.push([
      {
        text: `Confirm (${freshUrls.length})`,
        callback_data: await createPoolCallbackToken(env, "intake:", "intake_confirm", {
          urls: freshUrls,
          force: false,
        }),
      },
    ]);
  } else if (!freshUrls.length && recheckUrls.length) {
    keyboard.push([
      {
        text: `Confirm & Recheck (${recheckUrls.length})`,
        callback_data: await createPoolCallbackToken(env, "intake:", "intake_confirm", {
          urls: recheckUrls,
          force: true,
        }),
      },
    ]);
  } else {
    const confirmAllBtn = {
      text: `Confirm all + Recheck (${allUrls.length})`,
      callback_data: await createPoolCallbackToken(env, "intake:", "intake_confirm", {
        urls: allUrls,
        force: true,
      }),
    };
    const confirmNewBtn = {
      text: `Queue new only (${freshUrls.length})`,
      callback_data: await createPoolCallbackToken(env, "intake:", "intake_confirm", {
        urls: freshUrls,
        force: false,
      }),
    };
    if (forceDefault) {
      keyboard.push([confirmAllBtn]);
      keyboard.push([confirmNewBtn]);
    } else {
      keyboard.push([confirmNewBtn]);
      keyboard.push([confirmAllBtn]);
    }
  }
  keyboard.push([{ text: "Cancel", callback_data: "intake:cancel" }]);
  return say(env, chatId, lines.join("\n"), { inline_keyboard: keyboard });
}

async function handleIntakeCallback(env: PoolEnv, q: any, userId: string) {
  const chatId = q.message?.chat?.id;
  const messageId = Number(q.message?.message_id);
  const data = String(q.data || "");
  if (data === "intake:cancel") {
    await clearPoolAdminState(env, userId);
    await answerPoolCallback(env, q.id, "Canceled.");
    return editMessage(env, chatId, messageId, "Canceled.");
  }
  if (!data.startsWith("intake:tok:")) {
    await answerPoolCallback(env, q.id, "Invalid button.");
    return;
  }
  let token: { action: string; payload: Record<string, unknown> };
  try {
    token = await consumePoolCallbackToken(env, data.slice("intake:tok:".length));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await answerPoolCallback(env, q.id, msg, true);
    return;
  }

  const urls = Array.isArray(token.payload.urls)
    ? token.payload.urls.filter((x): x is string => typeof x === "string")
    : [];
  const force = Boolean(token.payload.force);
  if (!urls.length) {
    await answerPoolCallback(env, q.id, "Invalid intake data.", true);
    return;
  }

  if (token.action === "intake_confirm") {
    const state = await getPoolAdminState(env, userId);
    if (state?.action !== "intake_confirm") {
      await answerPoolCallback(
        env,
        q.id,
        "The intake session has expired. Please run /intake again.",
        true,
      );
      return;
    }
    const result = await enqueueIntakeUrls(env, urls, {
      force,
      jobIdPrefix: `telegram:${chatId}:${messageId}:${uid().slice(0, 8)}`,
    });
    await clearPoolAdminState(env, userId);
    await answerPoolCallback(env, q.id, result.queued ? `Queued ${result.queued}.` : "Done.");
    const lines = formatIntakeResultLines(result, force, sharedAutoApproveEnabled(env));
    return editMessage(env, chatId, messageId, lines.join("\n"));
  }

  if (token.action === "intake_quick_recheck") {
    const result = await enqueueIntakeUrls(env, urls, {
      force: true,
      jobIdPrefix: `telegram:${chatId}:${messageId}:${uid().slice(0, 8)}`,
    });
    await answerPoolCallback(env, q.id, result.queued ? `Queued ${result.queued}.` : "Done.");
    const lines = formatIntakeResultLines(result, true, sharedAutoApproveEnabled(env));
    return editMessage(env, chatId, messageId, lines.join("\n"));
  }

  await answerPoolCallback(env, q.id, "Invalid button.");
}

async function handleLabelCallback(env: PoolEnv, q: any, userId: string) {
  const chatId = q.message?.chat?.id;
  const messageId = Number(q.message?.message_id);
  const data = String(q.data || "");

  if (data === "label:cancel") {
    await clearPoolAdminState(env, userId);
    await answerPoolCallback(env, q.id, "Canceled.");
    return editMessage(env, chatId, messageId, "Canceled.");
  }

  const pickMatch = /^label:pick:([a-f0-9-]{36})$/.exec(data);
  if (pickMatch) {
    await answerPoolCallback(env, q.id);
    return openLabelWizard(env, chatId, userId, pickMatch[1], messageId);
  }

  const rawState = await getPoolAdminState(env, userId);
  const state =
    rawState?.action === "label_wizard" ? parseLabelWizardState(rawState.payload) : null;
  if (!state) {
    await answerPoolCallback(
      env,
      q.id,
      "The label session has expired. Run /label or tap Label on a review card.",
      true,
    );
    return;
  }

  const r = await getReview(env, state.reviewId);
  if (!r || r.status !== "pending_review") {
    await clearPoolAdminState(env, userId);
    await answerPoolCallback(env, q.id, "Review is no longer pending.", true);
    return editMessage(env, chatId, messageId, "Review is no longer pending.");
  }

  state.messageId = messageId;

  const langMatch = /^label:lang:([a-z]{2})$/.exec(data);
  if (langMatch) {
    const code = langMatch[1];
    if (state.languages.includes(code)) {
      state.languages = state.languages.filter((x) => x !== code);
    } else if (state.languages.length >= 2) {
      await answerPoolCallback(env, q.id, "Max 2 languages. Tap one to deselect first.", true);
      return;
    } else {
      state.languages = [...state.languages, code];
    }
    await setPoolAdminState(env, userId, "label_wizard", state);
    await answerPoolCallback(env, q.id);
    const view = renderLabelWizard(r, state);
    return editMessage(env, chatId, messageId, view.text, view.reply_markup);
  }

  if (data === "label:step:lang") {
    state.step = "lang";
    await setPoolAdminState(env, userId, "label_wizard", state);
    await answerPoolCallback(env, q.id);
    const view = renderLabelWizard(r, state);
    return editMessage(env, chatId, messageId, view.text, view.reply_markup);
  }

  const bigPageMatch = /^label:step:big:(\d+)$/.exec(data);
  if (bigPageMatch) {
    if (!state.languages.length) {
      await answerPoolCallback(env, q.id, "Select at least 1 language first.", true);
      return;
    }
    state.step = "big";
    state.page = Number(bigPageMatch[1]) || 0;
    await setPoolAdminState(env, userId, "label_wizard", state);
    await answerPoolCallback(env, q.id);
    const view = renderLabelWizard(r, state);
    return editMessage(env, chatId, messageId, view.text, view.reply_markup);
  }

  const smallMatch = /^label:big:(\d+):(\d+)$/.exec(data);
  if (smallMatch) {
    const bigIndex = Number(smallMatch[1]);
    if (bigIndex < 0 || bigIndex >= BIG_TOPICS.length) {
      await answerPoolCallback(env, q.id, "Invalid Big Topic.", true);
      return;
    }
    state.step = "small";
    state.bigIndex = bigIndex;
    state.page = Number(smallMatch[2]) || 0;
    await setPoolAdminState(env, userId, "label_wizard", state);
    await answerPoolCallback(env, q.id);
    const view = renderLabelWizard(r, state);
    return editMessage(env, chatId, messageId, view.text, view.reply_markup);
  }

  const searchPageMatch = /^label:search:(\d+)$/.exec(data);
  if (searchPageMatch) {
    state.step = "search";
    state.page = Number(searchPageMatch[1]) || 0;
    await setPoolAdminState(env, userId, "label_wizard", state);
    await answerPoolCallback(env, q.id);
    const view = renderLabelWizard(r, state);
    return editMessage(env, chatId, messageId, view.text, view.reply_markup);
  }

  const topicMatch = /^label:top:(\d+)$/.exec(data);
  if (topicMatch) {
    const idx = Number(topicMatch[1]);
    const option = TOPIC_OPTIONS[idx];
    if (!option) {
      await answerPoolCallback(env, q.id, "Invalid topic.", true);
      return;
    }
    if (state.topics.includes(option.id)) {
      state.topics = state.topics.filter((x) => x !== option.id);
    } else if (state.topics.length >= 3) {
      await answerPoolCallback(env, q.id, "Max 3 topics. Tap one to deselect first.", true);
      return;
    } else {
      state.topics = [...state.topics, option.id];
    }
    await setPoolAdminState(env, userId, "label_wizard", state);
    await answerPoolCallback(env, q.id);
    const view = renderLabelWizard(r, state);
    return editMessage(env, chatId, messageId, view.text, view.reply_markup);
  }

  if (data === "label:confirm") {
    if (!state.languages.length || !state.topics.length) {
      await answerPoolCallback(env, q.id, "Select at least 1 language and 1 topic.", true);
      return;
    }
    state.step = "confirm";
    await setPoolAdminState(env, userId, "label_wizard", state);
    await answerPoolCallback(env, q.id);
    const view = renderLabelWizard(r, state);
    return editMessage(env, chatId, messageId, view.text, view.reply_markup);
  }

  if (data === "label:save") {
    if (!state.languages.length || !state.topics.length) {
      await answerPoolCallback(env, q.id, "Select at least 1 language and 1 topic.", true);
      return;
    }
    const { id: newId } = await relabelReview(env, state.reviewId, state.languages, state.topics);
    await clearPoolAdminState(env, userId);
    await answerPoolCallback(env, q.id, "Labels saved.");
    await editMessage(
      env,
      chatId,
      messageId,
      `Labels saved (${state.languages.join(", ")} | ${state.topics.join(", ")}).`,
    );
    await sendReview(env, newId, chatId);
    const oldRefs = await env.DB.prepare(
      "SELECT chat_id,message_id FROM Account_Review_Messages WHERE review_id=?",
    )
      .bind(state.reviewId)
      .all<{ chat_id: string; message_id: number }>();
    for (const ref of oldRefs.results) {
      await telegram(env, "editMessageText", {
        chat_id: ref.chat_id,
        message_id: ref.message_id,
        text: "Review superseded by updated labels. See the new review card below.",
        reply_markup: { inline_keyboard: [] },
      }).catch(() => undefined);
    }
    return;
  }

  await answerPoolCallback(env, q.id, "Invalid button.");
}

async function handleLabelWizardText(
  env: PoolEnv,
  m: any,
  userId: string,
  rawPayload: Record<string, unknown>,
) {
  const state = parseLabelWizardState(rawPayload);
  if (!state) {
    await clearPoolAdminState(env, userId);
    return say(env, m.chat.id, "Label session expired. Please run /label again.");
  }
  const r = await getReview(env, state.reviewId);
  if (!r || r.status !== "pending_review") {
    await clearPoolAdminState(env, userId);
    return say(env, m.chat.id, "Review is no longer pending.");
  }
  const raw = String(m.text || m.caption || "").trim();
  if (!raw) return;

  if (state.step === "confirm") {
    return say(env, m.chat.id, "Tap Confirm & Save or Cancel above, or send /cancel.");
  }

  const prevMessageId = state.messageId;
  if (state.step === "lang") {
    const langTokens = raw
      .toLowerCase()
      .split(/[\s,]+/)
      .filter(Boolean);
    if (
      langTokens.length >= 1 &&
      langTokens.length <= 2 &&
      langTokens.every((t) => /^[a-z]{2}$/.test(t))
    ) {
      if (langTokens.length === 2) {
        state.languages = Array.from(new Set(langTokens)).slice(0, 2);
      } else {
        const code = langTokens[0];
        if (state.languages.includes(code)) {
          state.languages = state.languages.filter((x) => x !== code);
        } else if (state.languages.length >= 2) {
          return say(env, m.chat.id, "Max 2 languages. Tap one above to deselect first.");
        } else {
          state.languages = [...state.languages, code];
        }
      }
    } else {
      state.step = "search";
      state.searchQuery = raw;
      state.page = 0;
    }
  } else {
    state.step = "search";
    state.searchQuery = raw;
    state.page = 0;
  }

  const view = renderLabelWizard(r, state);
  const sent = await say(env, m.chat.id, view.text, view.reply_markup);
  if (prevMessageId && prevMessageId !== sent?.message_id) {
    await telegram(env, "editMessageReplyMarkup", {
      chat_id: m.chat.id,
      message_id: prevMessageId,
      reply_markup: { inline_keyboard: [] },
    }).catch(() => undefined);
  }
  await setPoolAdminState(env, userId, "label_wizard", {
    ...state,
    messageId: sent?.message_id != null ? Number(sent.message_id) : prevMessageId,
  });
}

export async function handlePoolStateMessage(
  env: PoolEnv,
  m: any,
  state: { action: string; payload: Record<string, unknown> },
): Promise<boolean> {
  if (m.chat?.type !== "private" || String(m.from?.id) !== env.ADMIN_USER_ID) return false;
  const userId = String(m.from?.id || env.ADMIN_USER_ID);
  if (state.action === "intake_wait_links") {
    await showIntakeConfirmation(
      env,
      m.chat.id,
      userId,
      m.text || m.caption || "",
      Boolean(state.payload.force),
    );
    return true;
  }
  if (state.action === "intake_confirm") {
    await say(env, m.chat.id, "Tap Confirm or Cancel above, or send /cancel to start over.");
    return true;
  }
  if (state.action === "label_select_review") {
    await say(env, m.chat.id, "Tap an account button above, or send /cancel.");
    return true;
  }
  if (state.action === "label_wizard") {
    await handleLabelWizardText(env, m, userId, state.payload);
    return true;
  }
  return false;
}

export async function handlePoolCallback(env: PoolEnv, q: any) {
  const chat = q.message?.chat;
  const isPrivate = chat?.type === "private";
  const isReviewGroup =
    String(chat?.id || "") === String(env.GROUP_CHAT_ID || "") &&
    ["group", "supergroup"].includes(chat?.type);
  if (
    (!isPrivate && !isReviewGroup) ||
    String(q.from?.id || "") !== String(env.ADMIN_USER_ID || "")
  )
    return;
  const data = String(q.data || "");
  const userId = String(q.from?.id || env.ADMIN_USER_ID);

  if (data.startsWith("intake:")) {
    if (!isPrivate) return;
    return handleIntakeCallback(env, q, userId);
  }

  if (data.startsWith("label:")) {
    if (!isPrivate) return;
    return handleLabelCallback(env, q, userId);
  }

  if (data.startsWith("pools:")) {
    if (!isPrivate) return;
    return handlePoolsCallback(env, q);
  }

  if (data.startsWith("pstatus:")) {
    if (!isPrivate) return;
    return handlePoolStatusCallback(env, q);
  }

  const labelButtonMatch = /^review:l:([a-f0-9-]{36})$/.exec(data);
  if (labelButtonMatch) {
    const targetChatId = isPrivate ? chat.id : env.ADMIN_USER_ID;
    await answerPoolCallback(
      env,
      q.id,
      isPrivate ? undefined : "Opened label picker in private chat.",
    );
    return openLabelWizard(env, targetChatId, userId, labelButtonMatch[1]);
  }

  const match = /^review:([ar]):([a-f0-9-]{36})$/.exec(data);
  if (!match) return;
  let status: string;
  try {
    status = await decide(
      env,
      match[2],
      match[1] === "a" ? "approved" : "rejected",
      String(q.from.id),
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await telegram(env, "answerCallbackQuery", {
      callback_query_id: q.id,
      text: reason.slice(0, 180),
      show_alert: true,
    }).catch(() => undefined);
    // A blocked approval is still pending; keep its evidence and Reject action.
    return;
  }
  try {
    await telegram(env, "answerCallbackQuery", {
      callback_query_id: q.id,
      text: `Review ${status}`,
    });
  } catch {
    /* The decision persists even if Telegram acknowledgement expires. */
  }
  const refs = await env.DB.prepare(
    "SELECT chat_id,message_id FROM Account_Review_Messages WHERE review_id=?",
  )
    .bind(match[2])
    .all<{ chat_id: string; message_id: number }>();
  const current = {
    chat_id: String(q.message.chat.id),
    message_id: Number(q.message.message_id),
  };
  const allRefs = [current, ...refs.results].filter(
    (ref, index, rows) =>
      rows.findIndex(
        (item) => item.chat_id === ref.chat_id && item.message_id === ref.message_id,
      ) === index,
  );
  for (const ref of allRefs) {
    await telegram(env, "editMessageText", {
      chat_id: ref.chat_id,
      message_id: ref.message_id,
      text: `Review ${status}.\nUse /review_accounts for the next account.`,
      reply_markup: { inline_keyboard: [] },
    }).catch(() => undefined);
  }
}
export async function handlePoolMessage(env: PoolEnv, m: any) {
  if (m.chat?.type !== "private" || String(m.from?.id) !== env.ADMIN_USER_ID) return;
  const userId = String(m.from?.id || env.ADMIN_USER_ID);
  const value = (m.text || m.caption || "").trim();
  const [command, ...args] = value.split(/\s+/);
  if (command === "/review_accounts") {
    const discoveryFilter = discoveryEnabled(env)
      ? ""
      : "AND NOT EXISTS(SELECT 1 FROM Intake_Jobs j WHERE j.result_ref=r.review_id AND j.source='discovery') ";
    const r = await env.DB.prepare(
      `SELECT r.review_id FROM Account_Reviews r WHERE r.status='pending_review' ${discoveryFilter}ORDER BY r.created_at LIMIT 1`,
    ).first<{ review_id: string }>();
    return r
      ? sendReview(env, r.review_id, m.chat.id)
      : say(env, m.chat.id, "No pending account reviews.");
  }
  if (command === "/pool_status") {
    const view = await renderPoolStatusView(env);
    return say(env, m.chat.id, view.text, view.reply_markup);
  }
  if (command === "/label") {
    if (!args.length) {
      return openLabelSelector(env, m.chat.id, userId);
    }
    if (args.length === 1) {
      return openLabelWizard(env, m.chat.id, userId, args[0]);
    }
    const [reviewId, languageText, topicText] = args;
    if (!reviewId || !languageText || !topicText)
      return say(env, m.chat.id, "Usage: /label (interactive) or /label review_id vi,en topic-id");
    try {
      const { id } = await relabelReview(
        env,
        reviewId,
        languageText.split(","),
        topicText.split(","),
      );
      return sendReview(env, id, m.chat.id);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return say(env, m.chat.id, msg);
    }
  }
  if (command === "/pools") {
    const rows = await poolCounts(env);
    const view = renderPoolsView(rows, "active", 0);
    return say(env, m.chat.id, view.text, view.reply_markup);
  }
  if (command === "/discover") {
    if (!discoveryEnabled(env)) {
      return say(
        env,
        m.chat.id,
        "Autonomous account discovery is currently paused (manual intake only). Set ENABLE_ACCOUNT_DISCOVERY=1 when ready to re-enable.",
      );
    }
    const [platform, language, topic, ...keywords] = args;
    const requestedAuto = keywords.includes("--auto");
    const queryWords = keywords.filter((k: string) => k !== "--auto" && k !== "--review");
    if (requestedAuto)
      return say(
        env,
        m.chat.id,
        "Auto-approve is disabled. Every discovery candidate requires human review.",
      );
    if (!platforms.includes(platform) || !topics[topic] || !queryWords.length)
      return say(env, m.chat.id, "Usage: /discover platform language topic_id keywords");
    lang(language);
    const id = `${platform}:${language}:${topic}`;
    await env.DB.prepare(
      "INSERT INTO Discovery_Policies(policy_id,platform,language_code,topic_id,keywords,auto_approve) VALUES(?,?,?,?,?,?) ON CONFLICT(policy_id) DO UPDATE SET keywords=excluded.keywords,auto_approve=excluded.auto_approve,enabled=1",
    )
      .bind(id, platform, language, topic, queryWords.join(" "), 0)
      .run();
    return say(
      env,
      m.chat.id,
      `Discovery saved: ${id}. Every candidate requires human review before pool admission.`,
    );
  }
  const forceRecheck =
    command === "/intake" && args.some((arg: string) => arg === "--recheck" || arg === "--force");
  const intakeText =
    command === "/intake"
      ? args.filter((arg: string) => arg !== "--recheck" && arg !== "--force").join(" ")
      : value;
  const urls = intakeText.match(/https:\/\/[^\s<>]+/g) || [];
  if (!urls.length) {
    if (command === "/intake") {
      return promptIntakeLinks(env, m.chat.id, userId, forceRecheck);
    }
    return;
  }
  const result = await enqueueIntakeUrls(env, urls, {
    force: forceRecheck,
    jobIdPrefix: `telegram:${m.chat.id}:${m.message_id}`,
  });
  if (!result.queued && !result.skippedLines.length) {
    return say(env, m.chat.id, "No supported social URLs found to queue.");
  }
  const lines = formatIntakeResultLines(result, forceRecheck, sharedAutoApproveEnabled(env));
  let keyboard: object | undefined;
  if (result.recheckableUrls.length && !forceRecheck) {
    const token = await createPoolCallbackToken(env, "intake:", "intake_quick_recheck", {
      urls: result.recheckableUrls,
      force: true,
    });
    keyboard = {
      inline_keyboard: [
        [
          {
            text: `Recheck (${result.recheckableUrls.length})`,
            callback_data: token,
          },
        ],
      ],
    };
  }
  return say(env, m.chat.id, lines.join("\n"), keyboard);
}
type PoolCountRow = {
  pool_id: string;
  topic_id: string;
  target_min: number;
  target_max: number;
  member_count: number;
};
async function poolCounts(env: PoolEnv): Promise<PoolCountRow[]> {
  return (
    await env.DB.prepare(
      "SELECT p.*,COUNT(m.account_key) AS member_count FROM Pools p LEFT JOIN Pool_Memberships m ON m.pool_id=p.pool_id GROUP BY p.pool_id ORDER BY p.pool_id",
    ).all<PoolCountRow>()
  ).results;
}
function renderPoolsView(
  rows: PoolCountRow[],
  mode: "active" | "all" | "bigs" | "big",
  page: number,
  bigIndex = 0,
) {
  const byPoolId = new Map<string, PoolCountRow>(rows.map((row) => [row.pool_id, row]));
  const totalTaxonomy = SORTED_TOPIC_OPTIONS.length;
  const activeTotal = rows.length;
  const keyboard: Array<Array<{ text: string; callback_data: string }>> = [];

  if (mode === "active") {
    const { slice, currentPage, pageCount } = paginateList(rows, page, POOLS_PAGE_SIZE);
    const lines = rows.length
      ? [
          `Active pools: ${activeTotal}/${totalTaxonomy} (page ${currentPage + 1}/${pageCount})`,
          "",
          ...slice.map((p) => `${p.pool_id}: ${p.member_count}/${p.target_min}-${p.target_max}`),
        ]
      : [`No approved pools yet (0/${totalTaxonomy}).`];
    if (pageCount > 1) {
      const pager: Array<{ text: string; callback_data: string }> = [];
      if (currentPage > 0) {
        pager.push({ text: "◀ Prev", callback_data: `pools:active:${currentPage - 1}` });
      }
      if (currentPage < pageCount - 1) {
        pager.push({ text: "Next ▶", callback_data: `pools:active:${currentPage + 1}` });
      }
      if (pager.length) keyboard.push(pager);
    }
    keyboard.push([
      { text: `All ${totalTaxonomy} pools`, callback_data: "pools:all:0" },
      { text: `By Big Topic (${BIG_TOPICS.length})`, callback_data: "pools:bigs:0" },
    ]);
    return { text: lines.join("\n"), reply_markup: { inline_keyboard: keyboard } };
  }

  if (mode === "all") {
    const { slice, currentPage, pageCount } = paginateList(
      SORTED_TOPIC_OPTIONS,
      page,
      POOLS_PAGE_SIZE,
    );
    const lines = [
      `All pools: ${totalTaxonomy} total · ${activeTotal} active (page ${currentPage + 1}/${pageCount})`,
      "",
      ...slice.map((opt) => {
        const row = byPoolId.get(opt.id);
        const count = row ? Number(row.member_count) : 0;
        const min = row ? row.target_min : 30;
        const max = row ? row.target_max : 50;
        return `${opt.id}: ${count}/${min}-${max}`;
      }),
    ];
    if (pageCount > 1) {
      const pager: Array<{ text: string; callback_data: string }> = [];
      if (pageCount > 6 && currentPage >= 5) {
        pager.push({ text: "« -5", callback_data: `pools:all:${currentPage - 5}` });
      }
      if (currentPage > 0) {
        pager.push({ text: "◀ Prev", callback_data: `pools:all:${currentPage - 1}` });
      }
      if (currentPage < pageCount - 1) {
        pager.push({ text: "Next ▶", callback_data: `pools:all:${currentPage + 1}` });
      }
      if (pageCount > 6 && currentPage + 5 < pageCount) {
        pager.push({ text: "+5 »", callback_data: `pools:all:${currentPage + 5}` });
      }
      if (pager.length) keyboard.push(pager);
    }
    keyboard.push([
      { text: `Active (${activeTotal})`, callback_data: "pools:active:0" },
      { text: `By Big Topic (${BIG_TOPICS.length})`, callback_data: "pools:bigs:0" },
    ]);
    return { text: lines.join("\n"), reply_markup: { inline_keyboard: keyboard } };
  }

  if (mode === "bigs") {
    const { slice, currentPage, pageCount } = paginateList(BIG_TOPICS, page, LABEL_PAGE_SIZE);
    const lines = [
      `Pools by Big Topic (page ${currentPage + 1}/${pageCount}) — ${activeTotal}/${totalTaxonomy} active`,
      "Tap a Big Topic to view all pools inside it:",
    ];
    for (let i = 0; i < slice.length; i += 2) {
      const row: Array<{ text: string; callback_data: string }> = [];
      for (const bigTopic of slice.slice(i, i + 2)) {
        const idx = BIG_TOPICS.indexOf(bigTopic);
        const inBig = SORTED_TOPIC_OPTIONS.filter((opt) => opt.bigTopic === bigTopic);
        const activeInBig = inBig.filter((opt) => byPoolId.has(opt.id)).length;
        const suffix = ` (${activeInBig}/${inBig.length})`;
        const label =
          bigTopic.length > 28 - suffix.length
            ? `${bigTopic.slice(0, 27 - suffix.length)}…${suffix}`
            : `${bigTopic}${suffix}`;
        row.push({ text: label, callback_data: `pools:big:${idx}:0` });
      }
      keyboard.push(row);
    }
    if (pageCount > 1) {
      const pager: Array<{ text: string; callback_data: string }> = [];
      if (currentPage > 0) {
        pager.push({ text: "◀ Prev", callback_data: `pools:bigs:${currentPage - 1}` });
      }
      if (currentPage < pageCount - 1) {
        pager.push({ text: "Next ▶", callback_data: `pools:bigs:${currentPage + 1}` });
      }
      if (pager.length) keyboard.push(pager);
    }
    keyboard.push([
      { text: `Active (${activeTotal})`, callback_data: "pools:active:0" },
      { text: `All ${totalTaxonomy} pools`, callback_data: "pools:all:0" },
    ]);
    return { text: lines.join("\n"), reply_markup: { inline_keyboard: keyboard } };
  }

  const safeIdx = Math.max(0, Math.min(bigIndex, BIG_TOPICS.length - 1));
  const bigTopic = BIG_TOPICS[safeIdx];
  const inBig = SORTED_TOPIC_OPTIONS.filter((opt) => opt.bigTopic === bigTopic);
  const activeInBig = inBig.filter((opt) => byPoolId.has(opt.id)).length;
  const { slice, currentPage, pageCount } = paginateList(inBig, page, POOLS_PAGE_SIZE);
  const lines = [
    `Big Topic: ${bigTopic} (${activeInBig}/${inBig.length} active · page ${currentPage + 1}/${pageCount})`,
    "",
    ...slice.map((opt) => {
      const row = byPoolId.get(opt.id);
      const count = row ? Number(row.member_count) : 0;
      const min = row ? row.target_min : 30;
      const max = row ? row.target_max : 50;
      return `${opt.id}: ${count}/${min}-${max} · ${opt.label}`;
    }),
  ];
  if (pageCount > 1) {
    const pager: Array<{ text: string; callback_data: string }> = [];
    if (currentPage > 0) {
      pager.push({ text: "◀ Prev", callback_data: `pools:big:${safeIdx}:${currentPage - 1}` });
    }
    if (currentPage < pageCount - 1) {
      pager.push({ text: "Next ▶", callback_data: `pools:big:${safeIdx}:${currentPage + 1}` });
    }
    if (pager.length) keyboard.push(pager);
  }
  keyboard.push([
    { text: "← Big Topics", callback_data: "pools:bigs:0" },
    { text: `Active (${activeTotal})`, callback_data: "pools:active:0" },
  ]);
  return { text: lines.join("\n"), reply_markup: { inline_keyboard: keyboard } };
}
async function handlePoolsCallback(env: PoolEnv, q: any) {
  const chatId = q.message?.chat?.id;
  const messageId = Number(q.message?.message_id);
  const data = String(q.data || "");
  const rows = await poolCounts(env);

  const simpleMatch = /^pools:(active|all|bigs):(\d+)$/.exec(data);
  if (simpleMatch) {
    const mode = simpleMatch[1] as "active" | "all" | "bigs";
    const page = Number(simpleMatch[2]) || 0;
    const view = renderPoolsView(rows, mode, page);
    await answerPoolCallback(env, q.id);
    return editMessage(env, chatId, messageId, view.text, view.reply_markup);
  }

  const bigMatch = /^pools:big:(\d+):(\d+)$/.exec(data);
  if (bigMatch) {
    const bigIdx = Number(bigMatch[1]);
    const page = Number(bigMatch[2]) || 0;
    if (bigIdx < 0 || bigIdx >= BIG_TOPICS.length) {
      await answerPoolCallback(env, q.id, "Invalid Big Topic.", true);
      return;
    }
    const view = renderPoolsView(rows, "big", page, bigIdx);
    await answerPoolCallback(env, q.id);
    return editMessage(env, chatId, messageId, view.text, view.reply_markup);
  }

  await answerPoolCallback(env, q.id, "Invalid button.");
}

async function fetchRecentUnresolvedFailures(env: PoolEnv) {
  const failSourceFilter = discoveryEnabled(env) ? "" : "j.source='shared' AND ";
  const rows = (
    await env.DB.prepare(
      `SELECT j.source_url, j.error_code, j.created_at FROM Intake_Jobs j WHERE ${failSourceFilter}j.status='failed' ORDER BY j.created_at DESC LIMIT 15`,
    ).all<{ source_url: string; error_code: string | null; created_at: string }>()
  ).results;
  const seen = new Set<string>();
  const unique: Array<{ source_url: string; error_code: string }> = [];
  for (const row of rows) {
    const key = row.source_url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ source_url: row.source_url, error_code: row.error_code || "unknown_error" });
    if (unique.length >= 5) break;
  }
  return unique;
}

async function renderPoolStatusView(env: PoolEnv) {
  const isDiscoveryOn = discoveryEnabled(env);
  const jobSourceFilter = isDiscoveryOn ? "" : "WHERE source='shared' ";
  const openSourceFilter = isDiscoveryOn ? "" : "source='shared' AND ";
  const reviewDiscoveryFilter = isDiscoveryOn
    ? ""
    : "WHERE NOT EXISTS(SELECT 1 FROM Intake_Jobs j WHERE j.result_ref=r.review_id AND j.source='discovery') ";

  const [jobRows, openJobs, reviewRows, poolCountRow, linkCountRow, failures] = await Promise.all([
    env.DB.prepare(`SELECT status,COUNT(*) AS n FROM Intake_Jobs ${jobSourceFilter}GROUP BY status`)
      .all<{ status: string; n: number }>()
      .then((r) => r.results),
    env.DB.prepare(
      `SELECT source_url, status FROM Intake_Jobs WHERE ${openSourceFilter}status IN ('queued','running') ORDER BY created_at ASC LIMIT 5`,
    )
      .all<{ source_url: string; status: string }>()
      .then((r) => r.results),
    env.DB.prepare(
      `SELECT r.status, COUNT(*) AS n FROM Account_Reviews r ${reviewDiscoveryFilter}GROUP BY r.status`,
    )
      .all<{ status: string; n: number }>()
      .then((r) => r.results),
    env.DB.prepare("SELECT COUNT(*) AS n FROM Pools").first<{ n: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM Links").first<{ n: number }>(),
    fetchRecentUnresolvedFailures(env),
  ]);

  const jobMap = new Map(jobRows.map((r) => [r.status, Number(r.n)]));
  const queuedCount = jobMap.get("queued") || 0;
  const runningCount = jobMap.get("running") || 0;
  const completedCount = jobMap.get("completed") || 0;
  const failedCount = jobMap.get("failed") || 0;

  const reviewMap = new Map(reviewRows.map((r) => [r.status, Number(r.n)]));
  const pendingReviews = reviewMap.get("pending_review") || 0;
  const approvedReviews = reviewMap.get("approved") || 0;
  const rejectedReviews = reviewMap.get("rejected") || 0;
  const activePools = Number(poolCountRow?.n || 0);
  const monitoredLinks = Number(linkCountRow?.n || 0);

  const lines: string[] = [
    `📊 Pool & Intake Status (${isDiscoveryOn ? "Discovery ON" : "Manual only"})`,
    "",
    "Intake Queue:",
    `• Queued: ${queuedCount} | Running: ${runningCount}`,
    `• Completed: ${completedCount} | Failed: ${failedCount}`,
  ];

  if (openJobs.length) {
    lines.push("", "In Progress:");
    for (const job of openJobs) {
      lines.push(`• [${job.status}] ${job.source_url}`);
    }
  }

  lines.push(
    "",
    "Reviews & Pools:",
    `• Pending: ${pendingReviews} | Approved: ${approvedReviews} | Rejected: ${rejectedReviews}`,
    `• Active pools: ${activePools}/${SORTED_TOPIC_OPTIONS.length} | Monitored links: ${monitoredLinks}`,
  );

  if (failures.length) {
    lines.push("", `Recent Failures (${failures.length}):`);
    failures.forEach((item, index) => {
      lines.push(`${index + 1}. ${item.source_url}`);
      lines.push(`   ↳ ${item.error_code}`);
    });
  } else {
    lines.push("", "Recent Failures: none.");
  }

  const keyboard: Array<Array<{ text: string; callback_data: string }>> = [];
  if (pendingReviews > 0) {
    keyboard.push([
      { text: `👀 Review next (${pendingReviews})`, callback_data: "pstatus:review" },
    ]);
  }
  if (failures.length > 0) {
    keyboard.push([
      { text: `🔁 Retry failed (${failures.length})`, callback_data: "pstatus:retry" },
    ]);
  }
  keyboard.push([
    { text: "🔄 Refresh", callback_data: "pstatus:refresh" },
    { text: "📊 View pools", callback_data: "pools:active:0" },
  ]);

  return {
    text: lines.join("\n"),
    reply_markup: { inline_keyboard: keyboard },
  };
}

async function handlePoolStatusCallback(env: PoolEnv, q: any) {
  const chatId = q.message?.chat?.id;
  const messageId = Number(q.message?.message_id);
  const data = String(q.data || "");

  if (data === "pstatus:refresh") {
    const view = await renderPoolStatusView(env);
    await answerPoolCallback(env, q.id, "Updated.");
    return editMessage(env, chatId, messageId, view.text, view.reply_markup).catch(() => undefined);
  }

  if (data === "pstatus:review") {
    const discoveryFilter = discoveryEnabled(env)
      ? ""
      : "AND NOT EXISTS(SELECT 1 FROM Intake_Jobs j WHERE j.result_ref=r.review_id AND j.source='discovery') ";
    const r = await env.DB.prepare(
      `SELECT r.review_id FROM Account_Reviews r WHERE r.status='pending_review' ${discoveryFilter}ORDER BY r.created_at LIMIT 1`,
    ).first<{ review_id: string }>();
    if (!r) {
      await answerPoolCallback(env, q.id, "No pending account reviews.", true);
      return;
    }
    await answerPoolCallback(env, q.id);
    return sendReview(env, r.review_id, chatId);
  }

  if (data === "pstatus:retry") {
    const failures = await fetchRecentUnresolvedFailures(env);
    if (!failures.length) {
      await answerPoolCallback(env, q.id, "No failed links to retry.", true);
      return;
    }
    const result = await enqueueIntakeUrls(
      env,
      failures.map((item) => item.source_url),
      {
        force: false,
        jobIdPrefix: `telegram:${chatId}:${messageId}:${uid().slice(0, 8)}`,
      },
    );
    await answerPoolCallback(
      env,
      q.id,
      result.queued ? `Re-queued ${result.queued} link(s).` : "Nothing new queued.",
    );
    const view = await renderPoolStatusView(env);
    await editMessage(env, chatId, messageId, view.text, view.reply_markup).catch(() => undefined);
    const summaryLines = formatIntakeResultLines(result, false, sharedAutoApproveEnabled(env));
    return say(env, chatId, summaryLines.join("\n"));
  }

  await answerPoolCallback(env, q.id, "Invalid button.");
}
export const poolApi = new Hono<{ Bindings: PoolEnv }>();
poolApi.use("*", internalApiAuthMiddleware);
poolApi.onError((err, c) => {
  const isDb = err.message.startsWith("D1_");
  console.error(JSON.stringify({ event: "pool_api_error", error: err.message }));
  return c.json({ error: isDb ? "catalog_database_error" : err.message }, isDb ? 503 : 400);
});
poolApi.get("/taxonomy", (c) => c.json(taxonomy));
poolApi.get("/pools", async (c) => c.json(await poolCounts(c.env)));
poolApi.get("/accounts", async (c) =>
  c.json((await c.env.DB.prepare("SELECT * FROM Accounts ORDER BY account_key").all()).results),
);
poolApi.get("/reviews", async (c) =>
  c.json(
    (
      await c.env.DB.prepare(
        "SELECT r.review_id,r.status,a.profile_url,s.topic_ids,s.language_codes,s.consistency_score,s.evidence_depth,s.inspected_video_count,s.creator_type,s.creator_gender,s.creator_age_group,s.commercial_intent,s.audience_gender,s.audience_age_groups,s.audience_confidence,s.style_summary FROM Account_Reviews r JOIN Account_Assessments s ON s.assessment_id=r.review_id JOIN Accounts a ON a.account_key=s.account_key ORDER BY r.created_at DESC LIMIT 100",
      ).all()
    ).results,
  ),
);
poolApi.post("/assessments", async (c) => {
  const body = await c.req.json();
  const id = await importAssessment(c.env, body);
  return c.json({
    review_id: id,
    review_chat_id: c.env.ADMIN_USER_ID || null,
    shared_auto_approve: sharedAutoApproveEnabled(c.env),
  });
});
poolApi.post("/reviews/statuses", async (c) => {
  const body = await c.req.json<Record<string, any>>().catch(() => ({} as Record<string, any>));
  const rawIds: unknown[] = Array.isArray(body?.review_ids) ? body.review_ids : [];
  const reviewIds: string[] = Array.from(
    new Set(
      rawIds
        .filter((x): x is string => typeof x === "string" && /^[a-f0-9-]{36}$/.test(x))
        .slice(0, 50),
    ),
  );
  const statuses: Record<
    string,
    { status: string; effective_status: string; account_key: string | null }
  > = {};
  if (reviewIds.length) {
    const placeholders = reviewIds.map(() => "?").join(",");
    const baseRows = (
      await c.env.DB.prepare(
        `SELECT r.review_id, r.status, s.account_key FROM Account_Reviews r JOIN Account_Assessments s ON s.assessment_id = r.review_id WHERE r.review_id IN (${placeholders})`,
      )
        .bind(...reviewIds)
        .all<{ review_id: string; status: string; account_key: string }>()
    ).results;
    const byId = new Map(baseRows.map((r) => [r.review_id, r]));
    const supersededKeys = Array.from(
      new Set(baseRows.filter((r) => r.status === "superseded").map((r) => r.account_key)),
    );
    const latestByAccount = new Map<string, string>();
    if (supersededKeys.length) {
      const kPlaceholders = supersededKeys.map(() => "?").join(",");
      const latestRows = (
        await c.env.DB.prepare(
          `SELECT s.account_key, r.status, s.version FROM Account_Assessments s JOIN Account_Reviews r ON r.review_id = s.assessment_id WHERE s.account_key IN (${kPlaceholders}) ORDER BY s.account_key, s.version DESC`,
        )
          .bind(...supersededKeys)
          .all<{ account_key: string; status: string; version: number }>()
      ).results;
      for (const lr of latestRows) {
        if (!latestByAccount.has(lr.account_key)) {
          latestByAccount.set(lr.account_key, lr.status);
        }
      }
    }
    for (const reviewId of reviewIds) {
      const row = byId.get(reviewId);
      if (!row) {
        statuses[reviewId] = { status: "missing", effective_status: "missing", account_key: null };
        continue;
      }
      const effective =
        row.status === "superseded"
          ? latestByAccount.get(row.account_key) || row.status
          : row.status;
      statuses[reviewId] = {
        status: row.status,
        effective_status: effective,
        account_key: row.account_key,
      };
    }
  }
  return c.json({ statuses });
});
poolApi.post("/notify", async (c) => {
  const allowDiscovery = discoveryEnabled(c.env);
  const discoveryFilter = allowDiscovery
    ? ""
    : "AND NOT EXISTS(SELECT 1 FROM Intake_Jobs j WHERE j.result_ref=r.review_id AND j.source='discovery') ";
  const rows = await c.env.DB.prepare(
    `SELECT r.review_id, EXISTS(SELECT 1 FROM Intake_Jobs j WHERE j.result_ref=r.review_id AND j.source='discovery') AS is_discovery FROM Account_Reviews r WHERE r.status='pending_review' AND r.notification_status!='sent' ${discoveryFilter}ORDER BY is_discovery ASC, r.created_at LIMIT 5`,
  ).all<{ review_id: string; is_discovery: number }>();
  for (const row of rows.results) {
    try {
      if (allowDiscovery && row.is_discovery) {
        const configuredThread = Number(c.env.GENERAL_THREAD_ID || 0);
        const threadId =
          Number.isSafeInteger(configuredThread) && configuredThread > 1
            ? configuredThread
            : undefined;
        await sendReview(c.env, row.review_id, c.env.GROUP_CHAT_ID, threadId);
      } else {
        await sendReview(c.env, row.review_id, c.env.ADMIN_USER_ID);
      }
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
  const p = await c.req.json<Record<string, any>>();
  const parsed = sourceUrl(p.url);
  const duplicate = await inspectIntakeDuplicate(c.env, parsed, { force: Boolean(p.force) });
  if (duplicate) return c.json({ duplicate: true, ...duplicate });
  const jobId = uid();
  const row = await enqueue(c.env, parsed.url, "shared", null, jobId);
  if (row && row.job_id !== jobId) {
    return c.json({
      duplicate: true,
      status: row.status === "running" ? "already_running" : "already_queued",
      profile_url: parsed.url,
      job_id: row.job_id,
    });
  }
  return c.json({ ...row, duplicate: false });
});
poolApi.post("/jobs/claim", async (c) => {
  const body = await c.req.json<any>().catch(() => ({}));
  const policyId =
    typeof body?.policy_id === "string" && body.policy_id.trim() ? text(body.policy_id, 100) : null;
  const excludePlatforms = Array.isArray(body?.exclude_platforms)
    ? Array.from(
        new Set(
          body.exclude_platforms
            .map((p: unknown) => (typeof p === "string" ? p.trim().toLowerCase() : ""))
            .filter((p: string) => /^[a-z0-9_-]{1,32}$/.test(p)),
        ),
      ).slice(0, 20)
    : [];
  const sourceFilter = discoveryEnabled(c.env) ? "" : "source='shared' AND ";
  const policyFilter = policyId ? "policy_id=? AND " : "";
  const excludeFilter = excludePlatforms.length
    ? `platform NOT IN (${excludePlatforms.map(() => "?").join(",")}) AND `
    : "";
  const filterParams: unknown[] = [];
  if (policyId) filterParams.push(policyId);
  filterParams.push(...excludePlatforms);
  const nowIso = iso();
  await c.env.DB.prepare(
    `UPDATE Intake_Jobs SET status='failed',error_code='lease_expired' WHERE status='running' AND ${sourceFilter}${policyFilter}${excludeFilter}attempts>=3 AND lease_until<?`,
  )
    .bind(...filterParams, nowIso)
    .run();
  const token = uid();
  const until = new Date(Date.now() + 15 * 60000).toISOString();
  const row = await c.env.DB.prepare(
    `UPDATE Intake_Jobs SET status='running',claim_token=?,lease_until=?,attempts=attempts+1 WHERE job_id=(SELECT job_id FROM Intake_Jobs WHERE status IN ('queued','running') AND ${sourceFilter}${policyFilter}${excludeFilter}attempts<3 AND (status='queued' OR lease_until<?) ORDER BY CASE WHEN source='shared' THEN 0 ELSE 1 END, created_at LIMIT 1) RETURNING *`,
  )
    .bind(token, until, ...filterParams, nowIso)
    .first();
  return c.json(row);
});
poolApi.post("/jobs/:id/finish", async (c) => {
  const p = await c.req.json<Record<string, any>>();
  if (!["completed", "failed"].includes(p.status)) throw new Error("Invalid job status");
  const errorCode = p.error_code ? text(p.error_code, 100) : null;
  const row = await c.env.DB.prepare(
    "UPDATE Intake_Jobs SET status=?,result_ref=?,error_code=?,lease_until=NULL WHERE job_id=? AND claim_token=? AND status='running' AND lease_until>? RETURNING source,source_url,policy_id",
  )
    .bind(
      p.status,
      p.review_id || null,
      errorCode,
      c.req.param("id"),
      text(p.claim_token, 100),
      iso(),
    )
    .first<{ source: string; source_url: string; policy_id: string | null }>();
  const isRecAutoApprove = row?.policy_id === "rec_auto_approve";
  const isSharedAutoApprove =
    !isRecAutoApprove && row?.source === "shared" && sharedAutoApproveEnabled(c.env);
  if (row && p.status === "completed" && (isRecAutoApprove || isSharedAutoApprove) && p.review_id) {
    const reviewId = String(p.review_id);
    const reviewer = String(c.env.ADMIN_USER_ID || "admin");
    try {
      const finalStatus = await decide(c.env, reviewId, "approved", reviewer);
      if (
        isRecAutoApprove &&
        finalStatus === "approved" &&
        c.env.BOT_TOKEN &&
        c.env.ADMIN_USER_ID
      ) {
        const rev = await getReview(c.env, reviewId);
        const topicList = rev?.topic_ids ? (JSON.parse(rev.topic_ids) as string[]) : [];
        const langList = rev?.language_codes ? (JSON.parse(rev.language_codes) as string[]) : [];
        const label = rev?.display_name || rev?.handle || row.source_url;
        await say(
          c.env,
          c.env.ADMIN_USER_ID,
          [
            `✅ Đã hoàn thiện hồ sơ & tự động duyệt: ${label}`,
            `• Kênh: ${rev?.profile_url || row.source_url}`,
            `• Chủ đề: ${rev?.primary_big_topic || "N/A"}${topicList.length ? ` (${topicList.join(", ")})` : ""}`,
            `• Ngôn ngữ: ${langList.join(", ") || "N/A"}`,
          ].join("\n"),
        ).catch(() => undefined);
      }
      return c.json({
        ok: true,
        auto_approved: finalStatus === "approved",
        status: finalStatus,
        silent: isSharedAutoApprove,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (c.env.BOT_TOKEN && c.env.ADMIN_USER_ID) {
        await say(
          c.env,
          c.env.ADMIN_USER_ID,
          `⚠️ Backend đã hoàn thiện hồ sơ ${row.source_url} nhưng chưa thể tự approve (${reason}). Anh dùng thẻ duyệt bên dưới để chọn nhãn/xử lý nhé.`,
        ).catch(() => undefined);
        await sendReview(c.env, reviewId, c.env.ADMIN_USER_ID).catch(() => undefined);
      }
      return c.json({ ok: true, auto_approved: false, error: reason });
    }
  }
  if (
    row &&
    p.status === "failed" &&
    row.source === "shared" &&
    c.env.BOT_TOKEN &&
    c.env.ADMIN_USER_ID
  ) {
    await say(
      c.env,
      c.env.ADMIN_USER_ID,
      `Could not evaluate ${row.source_url}\nError: ${errorCode || "unknown"}`,
    ).catch(() => undefined);
  }
  return c.json({ ok: Boolean(row) });
});
// Dormant keyword discovery endpoints — closed by default unless ENABLE_ACCOUNT_DISCOVERY=1.
poolApi.get("/discovery", async (c) => {
  if (!discoveryEnabled(c.env)) return c.json([]);
  return c.json(
    (
      await c.env.DB.prepare(
        "SELECT * FROM Discovery_Policies WHERE enabled=1 ORDER BY policy_id",
      ).all()
    ).results,
  );
});
poolApi.post("/discovery/:id", async (c) => {
  if (!discoveryEnabled(c.env)) return c.json({ error: "discovery_disabled" }, 403);
  const p = await c.req.json<Record<string, any>>();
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
      const duplicate = await inspectIntakeDuplicate(c.env, normalized);
      if (!duplicate) {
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
// Healthy accessible accounts are re-checked every 14 days (matching 2-week crawl
// rotation), while not_found / access_error accounts stay due after 1 day.
poolApi.get("/checks/due", async (c) =>
  c.json(
    (
      await c.env.DB.prepare(
        `SELECT l.profile_url FROM Links l
         WHERE NOT EXISTS (
           SELECT 1 FROM Account_Checks k
           WHERE k.profile_url = l.profile_url
             AND k.observed_at = (
               SELECT MAX(k2.observed_at) FROM Account_Checks k2 WHERE k2.profile_url = l.profile_url
             )
             AND julianday(k.observed_at) > CASE
               WHEN k.access_status = 'accessible' THEN julianday('now', '-14 day')
               ELSE julianday('now', '-1 day')
             END
         )
         ORDER BY l.profile_url LIMIT 30`,
      ).all()
    ).results,
  ),
);
poolApi.post("/checks", async (c) => {
  const p = await c.req.json<Record<string, any>>();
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
