import { Hono } from "hono";
import { assertInternalAuth, assertWebhookAuth, isConfiguredAdminId } from "./auth";
import { callTelegramApi } from "./telegram";
import {
  type ParsedLink,
  detectSocialPlatform,
  isActiveSocialPlatform,
  normalizeSupportedSocialUrl,
  normalizeUrl,
} from "./urls";
import {
  poolApi,
  handlePoolMessage,
  handlePoolStateMessage,
  handlePoolCallback,
} from "./account-pools";
import {
  recommendationApi,
  handleFindNewCommand,
  handleDiscoveryCommand,
  handleDiscoveryCallback,
  handleProfileCommand,
  handleProfileCallback,
  handleRecommendationStateMessage,
  handleRecommendationCallback,
} from "./recommendations";
import {
  weakAccountsApi,
  handleWeakAccountsCommand,
  handleWeakAccountCallback,
} from "./weak-accounts";

type Bindings = {
  DB: D1Database;
  BOT_TOKEN: string;
  ADMIN_USER_ID: string;
  GROUP_CHAT_ID: string;
  GENERAL_THREAD_ID?: string;
  INTERNAL_API_SECRET: string;
  WEBHOOK_SECRET?: string;
  REQUIRE_WEBHOOK_SECRET?: string;
  ENABLE_ACCOUNT_DISCOVERY?: string;
  SHARED_INTAKE_AUTO_APPROVE?: string;
};

type TelegramMessage = {
  message_id?: number;
  message_thread_id?: number;
  text?: string;
  caption?: string;
  chat?: { id?: number | string; type?: string };
  from?: { id?: number | string };
};

type TelegramCallbackQuery = {
  id: string;
  data?: string;
  from?: { id?: number | string };
  message?: TelegramMessage;
};

type TelegramInlineButton = {
  text: string;
  callback_data?: string;
  url?: string;
};

type TelegramReplyMarkup = {
  inline_keyboard: TelegramInlineButton[][];
};

type TelegramBotCommand = {
  command: string;
  description: string;
};

type TopicRow = {
  topic_name: string;
  thread_id: number;
};

type LinkRow = {
  profile_url: string;
  topic_name: string;
};

type AdminState = {
  action: string;
  payload: Record<string, unknown>;
};

type CallbackTokenRow = {
  action: string;
  payload: string;
};

type SyncItem = {
  video_id?: string;
  profile_url?: string;
  topic_name?: string;
  thread_id?: number;
  platform?: string;
  post_url?: string;
  telegram_message_ids?: unknown;
  error?: string;
};

const app = new Hono<{ Bindings: Bindings }>();
const CALLBACK_PREFIX = "tok:";
const FLOW_CANCEL_CALLBACK = "flow:cancel";
const DELETE_LINK_PAGE_PREFIX = "page:del_link:";
const DELETE_TOPIC_PAGE_PREFIX = "page:del_topic:";
const DELETE_PAGE_SIZE = 5;
const D1_BATCH_CHUNK_SIZE = 50;
const HISTORY_MAX_LIMIT = 50_000;
export const BOT_COMMANDS: TelegramBotCommand[] = [
  { command: "list_links", description: "List saved links" },
  { command: "find_new", description: "Find new accounts by need & taste" },
  { command: "discovery", description: "Configure daily auto account discovery" },
  { command: "profile", description: "View your taste profile from saved videos" },
  { command: "review_accounts", description: "Review pending accounts" },
  { command: "weak_accounts", description: "Review weak accounts to archive" },
  { command: "pools", description: "Show account pools" },
  { command: "intake", description: "Queue or recheck account links" },
  { command: "pool_status", description: "Show intake queue status" },
  { command: "cancel", description: "Cancel the current flow" },
];

function jsonError(message: string, status = 400) {
  return new Response(JSON.stringify({ ok: false, error: message }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function normalizeTopicName(value: string) {
  return value.trim().replace(/\s+/g, " ");
}

function uuid() {
  return crypto.randomUUID();
}

function parseCommand(text = "") {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return { command: "", args: "" };
  const [head, ...rest] = trimmed.split(/\s+/);
  return {
    command: head.split("@", 1)[0].toLowerCase(),
    args: rest.join(" ").trim(),
  };
}

function splitNonEmptyLines(value = "") {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseTopicLines(value = "") {
  const seen = new Set<string>();
  const topics: string[] = [];
  for (const line of splitNonEmptyLines(value)) {
    const topic = normalizeTopicName(line);
    if (!topic || seen.has(topic)) continue;
    seen.add(topic);
    topics.push(topic);
  }
  return topics;
}

function parseSupportedLinkLines(value = "") {
  const links: ParsedLink[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();

  for (const line of splitNonEmptyLines(value)) {
    try {
      const link = normalizeSupportedSocialUrl(line);
      if (seen.has(link.profileUrl)) continue;
      seen.add(link.profileUrl);
      links.push(link);
    } catch (error) {
      invalid.push(`${line}: ${error instanceof Error ? error.message : "Invalid link."}`);
    }
  }

  return { links, invalid };
}

function stringArrayFromPayload(payload: Record<string, unknown>, key: string) {
  const value = payload[key];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function sameStringArray(left: string[], right: string[]) {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function truncateLines(lines: string[], limit = 3900) {
  const output: string[] = [];
  let length = 0;
  for (const line of lines) {
    const nextLength = length + line.length + 1;
    if (nextLength > limit) {
      output.push("...");
      break;
    }
    output.push(line);
    length = nextLength;
  }
  return output.join("\n");
}

function isAdminPrivate(message: TelegramMessage, env: Bindings) {
  return (
    message.chat?.type === "private" && isConfiguredAdminId(message.from?.id, env.ADMIN_USER_ID)
  );
}

function isAdminAuthorizedCallback(query: TelegramCallbackQuery, env: Bindings) {
  if (!isConfiguredAdminId(query.from?.id, env.ADMIN_USER_ID)) return false;
  const chat = query.message?.chat;
  const isPrivate = chat?.type === "private";
  const isReviewGroup =
    isConfiguredAdminId(chat?.id, env.GROUP_CHAT_ID) &&
    ["group", "supergroup"].includes(chat?.type || "");
  return isPrivate || isReviewGroup;
}

function adminUserId(message: TelegramMessage | TelegramCallbackQuery, env: Bindings) {
  return String(message.from?.id || env.ADMIN_USER_ID || "");
}

async function telegram(env: Bindings, method: string, payload: Record<string, unknown>) {
  return callTelegramApi(env, method, payload);
}

async function sendText(
  env: Bindings,
  chatId: number | string,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
) {
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text: text.slice(0, 3900),
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  await telegram(env, "sendMessage", payload);
}

async function editText(
  env: Bindings,
  chatId: number | string,
  messageId: number,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
) {
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    message_id: messageId,
    text: text.slice(0, 3900),
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  await telegram(env, "editMessageText", payload);
}

async function answerCallback(env: Bindings, callbackQueryId: string, text?: string) {
  const payload: Record<string, unknown> = { callback_query_id: callbackQueryId };
  if (text) payload.text = text;
  try {
    await telegram(env, "answerCallbackQuery", payload);
  } catch (_error) {
    // Callback acknowledgements are best-effort; the actual action result is sent separately.
  }
}

let botCommandsSynced = false;
let botCommandsSyncInFlight: Promise<void> | null = null;

async function syncBotCommandMenu(env: Bindings) {
  if (botCommandsSynced) return;
  if (botCommandsSyncInFlight) return botCommandsSyncInFlight;
  botCommandsSyncInFlight = (async () => {
    try {
      await telegram(env, "setMyCommands", {
        commands: BOT_COMMANDS,
        scope: { type: "default" },
      });
      await telegram(env, "setMyCommands", {
        commands: BOT_COMMANDS,
        scope: { type: "all_private_chats" },
      });
      if (env.ADMIN_USER_ID) {
        const adminChatId = /^\d+$/.test(env.ADMIN_USER_ID)
          ? Number(env.ADMIN_USER_ID)
          : env.ADMIN_USER_ID;
        await telegram(env, "deleteMyCommands", {
          scope: { type: "chat", chat_id: adminChatId },
        });
      }
      botCommandsSynced = true;
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "sync_bot_commands_failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      botCommandsSyncInFlight = null;
    }
  })();
  return botCommandsSyncInFlight;
}

function parseJsonObjectSafe(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function setAdminState(
  env: Bindings,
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

async function getAdminState(env: Bindings, userId: string): Promise<AdminState | null> {
  const row = await env.DB.prepare(
    "SELECT action, payload FROM Admin_State WHERE user_id = ? AND updated_at >= datetime('now', '-24 hours')",
  )
    .bind(userId)
    .first<{ action: string; payload: string }>();
  if (!row) return null;
  return {
    action: row.action,
    payload: parseJsonObjectSafe(row.payload),
  };
}

async function clearAdminState(env: Bindings, userId: string) {
  await env.DB.prepare("DELETE FROM Admin_State WHERE user_id = ?").bind(userId).run();
}

async function createCallbackTokensBatch(
  env: Bindings,
  items: Array<{ action: string; payload?: Record<string, unknown> }>,
): Promise<string[]> {
  if (!items.length) return [];
  const tokens = items.map(() => crypto.randomUUID().replace(/-/g, ""));
  const statements: D1PreparedStatement[] = [
    env.DB.prepare("DELETE FROM Callback_Tokens WHERE created_at < datetime('now', '-7 days')"),
    ...items.map((item, idx) =>
      env.DB.prepare(
        "INSERT INTO Callback_Tokens (token, action, payload, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)",
      ).bind(tokens[idx], item.action, JSON.stringify(item.payload || {})),
    ),
  ];
  await runChunkedBatch(env.DB, statements);
  return tokens.map((token) => `${CALLBACK_PREFIX}${token}`);
}

async function createCallbackToken(
  env: Bindings,
  action: string,
  payload: Record<string, unknown> = {},
) {
  const [callbackData] = await createCallbackTokensBatch(env, [{ action, payload }]);
  return callbackData;
}

async function consumeCallbackToken(env: Bindings, callbackData: string) {
  const token = callbackData.slice(CALLBACK_PREFIX.length);
  const row = await env.DB.prepare(
    "DELETE FROM Callback_Tokens WHERE token = ? AND created_at >= datetime('now', '-7 days') RETURNING action, payload",
  )
    .bind(token)
    .first<CallbackTokenRow>();
  if (!row) throw new Error("This button has expired. Please run the command again.");
  return {
    action: row.action,
    payload: parseJsonObjectSafe(row.payload),
  };
}

async function listTopics(env: Bindings) {
  const { results } = await env.DB.prepare(
    "SELECT topic_name, thread_id FROM Topics ORDER BY topic_name",
  ).all<TopicRow>();
  return results;
}

async function listLinks(env: Bindings) {
  const { results } = await env.DB.prepare(
    "SELECT profile_url, topic_name FROM Links ORDER BY topic_name, profile_url",
  ).all<LinkRow>();
  return results;
}

function normalizedStoredUrlKey(value: string) {
  try {
    return normalizeUrl(value);
  } catch (_error) {
    return value.trim();
  }
}

async function existingLinksByNormalizedUrl(env: Bindings) {
  const rows = await listLinks(env);
  const byUrl = new Map<string, LinkRow[]>();
  for (const row of rows) {
    const key = normalizedStoredUrlKey(row.profile_url);
    const group = byUrl.get(key) || [];
    group.push(row);
    byUrl.set(key, group);
  }
  return byUrl;
}

async function buildTopicSelectionKeyboard(env: Bindings, topics: TopicRow[]) {
  const callbackTokens = await createCallbackTokensBatch(
    env,
    topics.map((topic) => ({
      action: "add_link_select_topic",
      payload: { topicName: topic.topic_name },
    })),
  );
  const rows: TelegramInlineButton[][] = [];
  for (let index = 0; index < topics.length; index += 2) {
    const row: TelegramInlineButton[] = [];
    for (let offset = 0; offset < 2 && index + offset < topics.length; offset++) {
      const topic = topics[index + offset];
      row.push({
        text: topic.topic_name,
        callback_data: callbackTokens[index + offset],
      });
    }
    rows.push(row);
  }
  rows.push([{ text: "Cancel", callback_data: FLOW_CANCEL_CALLBACK }]);
  return { inline_keyboard: rows };
}

async function buildConfirmKeyboard(
  env: Bindings,
  action: string,
  payload: Record<string, unknown>,
) {
  return {
    inline_keyboard: [
      [{ text: "Confirm", callback_data: await createCallbackToken(env, action, payload) }],
      [{ text: "Cancel", callback_data: FLOW_CANCEL_CALLBACK }],
    ],
  };
}

function paginate<T>(items: T[], page: number, pageSize: number) {
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const currentPage = Math.min(Math.max(page, 0), pageCount - 1);
  const start = currentPage * pageSize;
  return {
    currentPage,
    pageCount,
    items: items.slice(start, start + pageSize),
  };
}

async function buildDeleteLinksKeyboard(env: Bindings, links: LinkRow[], page: number) {
  const pageData = paginate(links, page, DELETE_PAGE_SIZE);
  const callbackTokens = await createCallbackTokensBatch(
    env,
    pageData.items.map((link) => ({
      action: "delete_link_item",
      payload: { profileUrl: link.profile_url },
    })),
  );
  const rows: TelegramInlineButton[][] = pageData.items.map((link, idx) => [
    {
      text: link.profile_url,
      callback_data: callbackTokens[idx],
    },
  ]);

  const previousPage = Math.max(0, pageData.currentPage - 1);
  const nextPage = Math.min(pageData.pageCount - 1, pageData.currentPage + 1);
  rows.push([
    { text: "Previous", callback_data: `${DELETE_LINK_PAGE_PREFIX}${previousPage}` },
    { text: "Cancel", callback_data: FLOW_CANCEL_CALLBACK },
    { text: "Next", callback_data: `${DELETE_LINK_PAGE_PREFIX}${nextPage}` },
  ]);

  return {
    pageData,
    replyMarkup: { inline_keyboard: rows },
  };
}

async function buildDeleteTopicsKeyboard(env: Bindings, topics: TopicRow[], page: number) {
  const pageData = paginate(topics, page, DELETE_PAGE_SIZE);
  const callbackTokens = await createCallbackTokensBatch(
    env,
    pageData.items.map((topic) => ({
      action: "delete_topic_item",
      payload: { topicName: topic.topic_name },
    })),
  );
  const rows: TelegramInlineButton[][] = pageData.items.map((topic, idx) => [
    {
      text: topic.topic_name,
      callback_data: callbackTokens[idx],
    },
  ]);

  const previousPage = Math.max(0, pageData.currentPage - 1);
  const nextPage = Math.min(pageData.pageCount - 1, pageData.currentPage + 1);
  rows.push([
    { text: "Previous", callback_data: `${DELETE_TOPIC_PAGE_PREFIX}${previousPage}` },
    { text: "Cancel", callback_data: FLOW_CANCEL_CALLBACK },
    { text: "Next", callback_data: `${DELETE_TOPIC_PAGE_PREFIX}${nextPage}` },
  ]);

  return {
    pageData,
    replyMarkup: { inline_keyboard: rows },
  };
}

async function sendOrEdit(
  env: Bindings,
  chatId: number | string,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
  messageId?: number,
) {
  if (messageId) {
    await editText(env, chatId, messageId, text, replyMarkup);
    return;
  }
  await sendText(env, chatId, text, replyMarkup);
}

async function promptAddLinkTopic(env: Bindings, chatId: number | string, userId: string) {
  const topics = await listTopics(env);
  if (!topics.length) {
    await clearAdminState(env, userId);
    return sendText(env, chatId, "No topics found. Use /add_topic first.");
  }

  await setAdminState(env, userId, "add_link_select_topic");
  return sendText(
    env,
    chatId,
    "Choose a topic for the links:",
    await buildTopicSelectionKeyboard(env, topics),
  );
}

async function promptAddTopicNames(env: Bindings, chatId: number | string, userId: string) {
  await setAdminState(env, userId, "add_topic_wait_names");
  return sendText(env, chatId, "Send the topic names to create, one topic per line.");
}

async function showAddTopicConfirmation(
  env: Bindings,
  chatId: number | string,
  userId: string,
  value: string,
) {
  const topicNames = parseTopicLines(value);
  if (!topicNames.length) {
    return sendText(env, chatId, "No valid topic names found. Send one topic name per line.");
  }

  const existing = new Set((await listTopics(env)).map((topic) => topic.topic_name));
  const lines = [`Confirm creating ${topicNames.length} topic(s):`];
  for (const topicName of topicNames) {
    lines.push(`- ${topicName}${existing.has(topicName) ? " (already exists, will skip)" : ""}`);
  }

  const payload = { topicNames };
  await setAdminState(env, userId, "add_topic_confirm", payload);
  return sendText(
    env,
    chatId,
    truncateLines(lines),
    await buildConfirmKeyboard(env, "add_topic_confirm", payload),
  );
}

async function createTopics(env: Bindings, topicNames: string[]) {
  const existing = new Set((await listTopics(env)).map((topic) => topic.topic_name));
  const created: string[] = [];
  const skipped: string[] = [];

  for (const topicName of topicNames) {
    if (existing.has(topicName)) {
      skipped.push(topicName);
      continue;
    }

    const result = await telegram(env, "createForumTopic", {
      chat_id: env.GROUP_CHAT_ID,
      name: topicName,
    });
    const threadId = Number(result.message_thread_id);
    await env.DB.prepare(
      "INSERT INTO Topics (topic_name, thread_id) VALUES (?, ?) ON CONFLICT(topic_name) DO UPDATE SET thread_id = excluded.thread_id",
    )
      .bind(topicName, threadId)
      .run();
    existing.add(topicName);
    created.push(`${topicName} (thread_id=${threadId})`);
  }

  return { created, skipped };
}

async function showAddLinkConfirmation(
  env: Bindings,
  chatId: number | string,
  userId: string,
  topicName: string,
  value: string,
) {
  const { links, invalid } = parseSupportedLinkLines(value);
  if (invalid.length) {
    return sendText(env, chatId, truncateLines(["Some links are invalid:", ...invalid]));
  }
  if (!links.length) {
    return sendText(env, chatId, "No valid links found. Send one link per line.");
  }

  const existingByUrl = await existingLinksByNormalizedUrl(env);
  const moveWarnings: string[] = [];
  const sameTopic: string[] = [];
  for (const link of links) {
    const existingRows = existingByUrl.get(link.profileUrl) || [];
    if (!existingRows.length) continue;
    const oldTopics = Array.from(new Set(existingRows.map((row) => row.topic_name)));
    if (oldTopics.every((oldTopic) => oldTopic === topicName)) {
      sameTopic.push(link.profileUrl);
      continue;
    }
    moveWarnings.push(`${link.profileUrl}: ${oldTopics.join(", ")} -> ${topicName}`);
  }

  const lines = [`Confirm saving ${links.length} link(s) to topic '${topicName}':`];
  for (const link of links) lines.push(`- ${link.profileUrl}`);
  if (moveWarnings.length) {
    lines.push("", "Warning: these links already belong to another topic and will be moved:");
    for (const warning of moveWarnings) lines.push(`- ${warning}`);
  }
  if (sameTopic.length) {
    lines.push("", "Already in this topic:");
    for (const profileUrl of sameTopic) lines.push(`- ${profileUrl}`);
  }

  const payload = {
    topicName,
    profileUrls: links.map((link) => link.profileUrl),
  };
  await setAdminState(env, userId, "add_link_confirm", payload);
  return sendText(
    env,
    chatId,
    truncateLines(lines),
    await buildConfirmKeyboard(env, "add_link_confirm", payload),
  );
}

async function upsertLinksToTopic(env: Bindings, topicName: string, profileUrls: string[]) {
  const existingByUrl = await existingLinksByNormalizedUrl(env);
  const statements: D1PreparedStatement[] = [];

  for (const rawProfileUrl of profileUrls) {
    const { profileUrl } = normalizeSupportedSocialUrl(rawProfileUrl);
    const existingRows = existingByUrl.get(profileUrl) || [];
    for (const existing of existingRows) {
      if (existing.profile_url !== profileUrl) {
        statements.push(
          env.DB.prepare("DELETE FROM Links WHERE profile_url = ?").bind(existing.profile_url),
        );
      }
    }
    statements.push(
      env.DB.prepare(
        "INSERT INTO Links (id, profile_url, topic_name) VALUES (?, ?, ?) ON CONFLICT(profile_url) DO UPDATE SET topic_name = excluded.topic_name",
      ).bind(uuid(), profileUrl, topicName),
    );
  }

  if (statements.length) await env.DB.batch(statements);
}

async function deleteLinkByValue(env: Bindings, value: string) {
  const profileUrl = normalizeUrl(value);
  const result = await env.DB.prepare("DELETE FROM Links WHERE profile_url = ?")
    .bind(profileUrl)
    .run();
  if (result.meta.changes) return { deleted: true, profileUrl };

  const matches = (await listLinks(env)).filter(
    (row) => normalizedStoredUrlKey(row.profile_url) === profileUrl,
  );
  if (!matches.length) return { deleted: false, profileUrl };

  const statements = matches.map((row) =>
    env.DB.prepare("DELETE FROM Links WHERE profile_url = ?").bind(row.profile_url),
  );
  await env.DB.batch(statements);
  return { deleted: true, profileUrl };
}

async function deleteTopicByName(env: Bindings, topicName: string) {
  const topic = normalizeTopicName(topicName);
  const row = await env.DB.prepare("SELECT thread_id FROM Topics WHERE topic_name = ?")
    .bind(topic)
    .first<{ thread_id: number }>();
  if (!row) return { deleted: false, topicName: topic };

  try {
    await telegram(env, "deleteForumTopic", {
      chat_id: env.GROUP_CHAT_ID,
      message_thread_id: row.thread_id,
    });
  } catch (_error) {
    await telegram(env, "closeForumTopic", {
      chat_id: env.GROUP_CHAT_ID,
      message_thread_id: row.thread_id,
    });
  }

  await env.DB.prepare("DELETE FROM Links WHERE topic_name = ?").bind(topic).run();
  await env.DB.prepare("DELETE FROM Topics WHERE topic_name = ?").bind(topic).run();
  return { deleted: true, topicName: topic };
}

async function showDeleteLinksPage(
  env: Bindings,
  chatId: number | string,
  userId: string,
  page: number,
  messageId?: number,
) {
  const links = await listLinks(env);
  if (!links.length) {
    await clearAdminState(env, userId);
    return sendOrEdit(env, chatId, "No links found.", undefined, messageId);
  }

  await setAdminState(env, userId, "del_link_wait_text");
  const { pageData, replyMarkup } = await buildDeleteLinksKeyboard(env, links, page);
  const text = `Choose a link to delete (page ${pageData.currentPage + 1}/${pageData.pageCount}) or send the link in chat.`;
  return sendOrEdit(env, chatId, text, replyMarkup, messageId);
}

async function showDeleteTopicsPage(
  env: Bindings,
  chatId: number | string,
  userId: string,
  page: number,
  messageId?: number,
) {
  const topics = await listTopics(env);
  if (!topics.length) {
    await clearAdminState(env, userId);
    return sendOrEdit(env, chatId, "No topics found.", undefined, messageId);
  }

  await setAdminState(env, userId, "del_topic_wait_text");
  const { pageData, replyMarkup } = await buildDeleteTopicsKeyboard(env, topics, page);
  const text = `Choose a topic to delete (page ${pageData.currentPage + 1}/${pageData.pageCount}) or send the topic name in chat.`;
  return sendOrEdit(env, chatId, text, replyMarkup, messageId);
}

async function deleteLinksFromText(
  env: Bindings,
  chatId: number | string,
  userId: string,
  text: string,
) {
  const values = splitNonEmptyLines(text);
  if (!values.length) return sendText(env, chatId, "Send the link to delete.");

  const deleted: string[] = [];
  const missing: string[] = [];
  for (const value of values) {
    const result = await deleteLinkByValue(env, value);
    if (result.deleted) deleted.push(result.profileUrl);
    else missing.push(result.profileUrl);
  }

  await clearAdminState(env, userId);
  const lines = [`Deleted ${deleted.length} link(s).`];
  if (deleted.length) lines.push(...deleted.map((item) => `- ${item}`));
  if (missing.length) lines.push("", "Not found:", ...missing.map((item) => `- ${item}`));
  return sendText(env, chatId, truncateLines(lines));
}

async function deleteTopicsFromText(
  env: Bindings,
  chatId: number | string,
  userId: string,
  text: string,
) {
  const values = parseTopicLines(text);
  if (!values.length) return sendText(env, chatId, "Send the topic name to delete.");

  const deleted: string[] = [];
  const missing: string[] = [];
  for (const value of values) {
    const result = await deleteTopicByName(env, value);
    if (result.deleted) deleted.push(result.topicName);
    else missing.push(result.topicName);
  }

  await clearAdminState(env, userId);
  const lines = [`Deleted/closed ${deleted.length} topic(s).`];
  if (deleted.length) lines.push(...deleted.map((item) => `- ${item}`));
  if (missing.length) lines.push("", "Not found:", ...missing.map((item) => `- ${item}`));
  return sendText(env, chatId, truncateLines(lines));
}

async function runChunkedBatch(db: D1Database, statements: D1PreparedStatement[]) {
  for (let i = 0; i < statements.length; i += D1_BATCH_CHUNK_SIZE) {
    await db.batch(statements.slice(i, i + D1_BATCH_CHUNK_SIZE));
  }
}

function syncValue(value: unknown) {
  return typeof value === "string" ? value : "";
}

function syncThreadId(value: unknown) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function syncTelegramMessageIds(value: unknown) {
  if (!Array.isArray(value)) return "[]";
  return JSON.stringify(value.map((item) => Number(item)).filter((item) => Number.isFinite(item)));
}

function deliveryStatusStatement(env: Bindings, item: SyncItem, status: "sent" | "failed") {
  return env.DB.prepare(
    "INSERT INTO Delivery_Status (video_id, profile_url, topic_name, thread_id, platform, post_url, status, telegram_message_ids, error, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(video_id) DO UPDATE SET profile_url = excluded.profile_url, topic_name = excluded.topic_name, thread_id = excluded.thread_id, platform = excluded.platform, post_url = excluded.post_url, status = excluded.status, telegram_message_ids = excluded.telegram_message_ids, error = excluded.error, updated_at = CURRENT_TIMESTAMP WHERE excluded.status = 'sent' OR Delivery_Status.status <> 'sent'",
  ).bind(
    item.video_id || "",
    syncValue(item.profile_url),
    syncValue(item.topic_name),
    syncThreadId(item.thread_id),
    syncValue(item.platform),
    syncValue(item.post_url),
    status,
    syncTelegramMessageIds(item.telegram_message_ids),
    status === "failed" ? syncValue(item.error) : "",
  );
}

async function handleAdminCommand(env: Bindings, message: TelegramMessage) {
  const chatId = message.chat?.id;
  if (!chatId) return;
  const userId = adminUserId(message, env);

  const { command, args } = parseCommand(message.text || message.caption || "");
  try {
    if (!command) {
      const state = await getAdminState(env, userId);
      if (!state) return handlePoolMessage(env, message);

      if (state.action === "add_link_wait_links") {
        const topicName =
          typeof state.payload.topicName === "string" ? state.payload.topicName : "";
        if (!topicName) {
          await clearAdminState(env, userId);
          return sendText(env, chatId, "Invalid add-link session. Please run /add_link again.");
        }
        return showAddLinkConfirmation(env, chatId, userId, topicName, message.text || "");
      }

      if (state.action === "add_topic_wait_names") {
        return showAddTopicConfirmation(env, chatId, userId, message.text || "");
      }

      if (state.action === "del_link_wait_text") {
        return deleteLinksFromText(env, chatId, userId, message.text || "");
      }

      if (state.action === "del_topic_wait_text") {
        return deleteTopicsFromText(env, chatId, userId, message.text || "");
      }

      if (await handleRecommendationStateMessage(env, message, state)) {
        return;
      }

      if (await handlePoolStateMessage(env, message, state)) {
        return;
      }

      return;
    }

    await clearAdminState(env, userId);

    if (command === "/cancel") {
      return sendText(env, chatId, "Canceled.");
    }

    if (command === "/scan_once") {
      return sendText(
        env,
        chatId,
        "/scan_once is a stale menu command and is not handled by this bot. The command menu has been updated; it may take Telegram a moment to refresh.",
      );
    }

    if (command === "/add_topic") {
      if (!args) return promptAddTopicNames(env, chatId, userId);
      return showAddTopicConfirmation(env, chatId, userId, args);
    }

    if (command === "/del_topic") {
      const topicName = normalizeTopicName(args);
      if (!topicName) return showDeleteTopicsPage(env, chatId, userId, 0);
      const result = await deleteTopicByName(env, topicName);
      return sendText(
        env,
        chatId,
        result.deleted
          ? `Deleted/closed topic '${result.topicName}'.`
          : `Topic not found: ${result.topicName}`,
      );
    }

    if (command === "/add_link") {
      return promptAddLinkTopic(env, chatId, userId);
    }

    if (command === "/del_link") {
      if (!args) return showDeleteLinksPage(env, chatId, userId, 0);
      const result = await deleteLinkByValue(env, args);
      return sendText(env, chatId, result.deleted ? "Link deleted." : "Link not found.");
    }

    if (command === "/list_links") {
      const results = await listLinks(env);
      const text = results.length
        ? truncateLines(results.map((row) => `- ${row.profile_url} -> ${row.topic_name}`))
        : "No links found.";
      return sendText(env, chatId, text);
    }

    if (command === "/find_new") {
      return handleFindNewCommand(env, message, args);
    }

    if (command === "/discovery") {
      return handleDiscoveryCommand(env, message, args);
    }

    if (command === "/profile" || command === "/taste_profile") {
      return handleProfileCommand(env, message);
    }

    if (command === "/weak_accounts" || command === "/weak") {
      return handleWeakAccountsCommand(env, message, args);
    }

    if (
      ["/review_accounts", "/pools", "/discover", "/intake", "/label", "/pool_status"].includes(
        command,
      )
    ) {
      return handlePoolMessage(env, message);
    }
  } catch (error) {
    return sendText(
      env,
      chatId,
      `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function handleAdminCallback(env: Bindings, query: TelegramCallbackQuery) {
  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;
  const userId = adminUserId(query, env);
  const data = query.data || "";
  if (!chatId || !messageId || !data) return answerCallback(env, query.id);

  try {
    if (data.startsWith("rec:")) {
      if (
        query.message?.chat?.type !== "private" ||
        String(query.from?.id || "") !== String(env.ADMIN_USER_ID || "")
      ) {
        await answerCallback(env, query.id, "Unauthorized.");
        return;
      }
      return handleRecommendationCallback(env, query);
    }
    if (data.startsWith("disc:")) {
      if (
        query.message?.chat?.type !== "private" ||
        String(query.from?.id || "") !== String(env.ADMIN_USER_ID || "")
      ) {
        await answerCallback(env, query.id, "Unauthorized.");
        return;
      }
      return handleDiscoveryCallback(env, query);
    }
    if (data.startsWith("prof:")) {
      if (
        query.message?.chat?.type !== "private" ||
        String(query.from?.id || "") !== String(env.ADMIN_USER_ID || "")
      ) {
        await answerCallback(env, query.id, "Unauthorized.");
        return;
      }
      return handleProfileCallback(env, query);
    }
    if (data.startsWith("weak:")) {
      if (
        query.message?.chat?.type !== "private" ||
        String(query.from?.id || "") !== String(env.ADMIN_USER_ID || "")
      ) {
        await answerCallback(env, query.id, "Unauthorized.");
        return;
      }
      return handleWeakAccountCallback(env, query);
    }
    if (
      data.startsWith("review:") ||
      data.startsWith("intake:") ||
      data.startsWith("label:") ||
      data.startsWith("pools:") ||
      data.startsWith("pstatus:")
    ) {
      return handlePoolCallback(env, query);
    }
    if (query.message?.chat?.type !== "private") {
      await answerCallback(env, query.id, "Unauthorized.");
      return;
    }

    if (data === FLOW_CANCEL_CALLBACK) {
      await clearAdminState(env, userId);
      await answerCallback(env, query.id, "Canceled.");
      return editText(env, chatId, messageId, "Canceled.");
    }

    if (data.startsWith(DELETE_LINK_PAGE_PREFIX)) {
      const page = Number(data.slice(DELETE_LINK_PAGE_PREFIX.length)) || 0;
      await answerCallback(env, query.id);
      return showDeleteLinksPage(env, chatId, userId, page, messageId);
    }

    if (data.startsWith(DELETE_TOPIC_PAGE_PREFIX)) {
      const page = Number(data.slice(DELETE_TOPIC_PAGE_PREFIX.length)) || 0;
      await answerCallback(env, query.id);
      return showDeleteTopicsPage(env, chatId, userId, page, messageId);
    }

    if (!data.startsWith(CALLBACK_PREFIX)) {
      await answerCallback(env, query.id, "Invalid button.");
      return;
    }

    const token = await consumeCallbackToken(env, data);

    if (token.action === "add_link_select_topic") {
      const state = await getAdminState(env, userId);
      if (state?.action !== "add_link_select_topic") {
        throw new Error("The add-link session has expired. Please run /add_link again.");
      }
      const topicName = typeof token.payload.topicName === "string" ? token.payload.topicName : "";
      if (!topicName) throw new Error("Invalid topic.");
      await setAdminState(env, userId, "add_link_wait_links", { topicName });
      await answerCallback(env, query.id);
      return editText(env, chatId, messageId, `Topic: ${topicName}\nSend links, one per line.`);
    }

    if (token.action === "add_link_confirm") {
      const topicName = typeof token.payload.topicName === "string" ? token.payload.topicName : "";
      const profileUrls = stringArrayFromPayload(token.payload, "profileUrls");
      if (!topicName || !profileUrls.length) throw new Error("Invalid confirmation data.");
      const state = await getAdminState(env, userId);
      const stateTopicName =
        typeof state?.payload.topicName === "string" ? state.payload.topicName : "";
      const stateProfileUrls = state ? stringArrayFromPayload(state.payload, "profileUrls") : [];
      if (
        state?.action !== "add_link_confirm" ||
        stateTopicName !== topicName ||
        !sameStringArray(stateProfileUrls, profileUrls)
      ) {
        throw new Error("The confirmation session has expired. Please run /add_link again.");
      }
      await upsertLinksToTopic(env, topicName, profileUrls);
      await clearAdminState(env, userId);
      await answerCallback(env, query.id, "Saved.");
      return editText(
        env,
        chatId,
        messageId,
        `Saved ${profileUrls.length} link(s) to '${topicName}'.`,
      );
    }

    if (token.action === "add_topic_confirm") {
      const topicNames = stringArrayFromPayload(token.payload, "topicNames");
      if (!topicNames.length) throw new Error("Invalid confirmation data.");
      const state = await getAdminState(env, userId);
      const stateTopicNames = state ? stringArrayFromPayload(state.payload, "topicNames") : [];
      if (state?.action !== "add_topic_confirm" || !sameStringArray(stateTopicNames, topicNames)) {
        throw new Error("The confirmation session has expired. Please run /add_topic again.");
      }
      const result = await createTopics(env, topicNames);
      await clearAdminState(env, userId);
      await answerCallback(env, query.id, "Topics created.");
      const lines = [`Created ${result.created.length} topic(s).`];
      if (result.created.length) lines.push(...result.created.map((item) => `- ${item}`));
      if (result.skipped.length) {
        lines.push("", "Already existed, skipped:", ...result.skipped.map((item) => `- ${item}`));
      }
      return editText(env, chatId, messageId, truncateLines(lines));
    }

    if (token.action === "delete_link_item") {
      const state = await getAdminState(env, userId);
      if (state?.action !== "del_link_wait_text") {
        throw new Error("The delete-link session has expired. Please run /del_link again.");
      }
      const profileUrl =
        typeof token.payload.profileUrl === "string" ? token.payload.profileUrl : "";
      if (!profileUrl) throw new Error("Invalid link.");
      const result = await deleteLinkByValue(env, profileUrl);
      await clearAdminState(env, userId);
      await answerCallback(env, query.id, result.deleted ? "Deleted." : "Not found.");
      return editText(
        env,
        chatId,
        messageId,
        result.deleted ? `Deleted link:\n${result.profileUrl}` : "Link not found.",
      );
    }

    if (token.action === "delete_topic_item") {
      const state = await getAdminState(env, userId);
      if (state?.action !== "del_topic_wait_text") {
        throw new Error("The delete-topic session has expired. Please run /del_topic again.");
      }
      const topicName = typeof token.payload.topicName === "string" ? token.payload.topicName : "";
      if (!topicName) throw new Error("Invalid topic.");
      const result = await deleteTopicByName(env, topicName);
      await clearAdminState(env, userId);
      await answerCallback(env, query.id, result.deleted ? "Deleted." : "Not found.");
      return editText(
        env,
        chatId,
        messageId,
        result.deleted
          ? `Deleted/closed topic '${result.topicName}'.`
          : `Topic not found: ${result.topicName}`,
      );
    }

    await answerCallback(env, query.id, "Invalid button.");
  } catch (error) {
    const message = `Error: ${error instanceof Error ? error.message : String(error)}`;
    await answerCallback(env, query.id, message.slice(0, 180));
    return sendText(env, chatId, message);
  }
}

function scheduleBotCommandSync(c: { env: Bindings; executionCtx?: ExecutionContext }) {
  if (botCommandsSynced || botCommandsSyncInFlight) return;
  try {
    const ctx = c.executionCtx;
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(syncBotCommandMenu(c.env));
      return;
    }
  } catch {
    // No Cloudflare ExecutionContext in unit test runtime; skip floating network sync.
  }
}

app.onError((error, c) => {
  const isDb = error instanceof Error && error.message.startsWith("D1_");
  console.error(
    JSON.stringify({
      event: "worker_unhandled_error",
      path: new URL(c.req.url).pathname,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  return c.json({ error: isDb ? "database_unavailable" : "internal_error" }, isDb ? 503 : 500);
});

app.post("/webhook", async (c) => {
  if (!(await assertWebhookAuth(c.req.raw, c.env))) {
    const reason = !(c.env.WEBHOOK_SECRET || "").trim()
      ? "missing_webhook_secret"
      : c.req.raw.headers.get("x-telegram-bot-api-secret-token")
        ? "invalid_webhook_secret"
        : "missing_telegram_secret_header";
    console.error(JSON.stringify({ event: "webhook_auth_rejected", reason }));
    return jsonError("unauthorized", 401);
  }
  let update: Record<string, unknown>;
  try {
    const parsed = await c.req.json<unknown>();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonError("invalid_json_payload", 400);
    }
    update = parsed as Record<string, unknown>;
  } catch {
    return jsonError("invalid_json_payload", 400);
  }
  try {
    const message = update.message as TelegramMessage | undefined;
    if (message && isAdminPrivate(message, c.env)) {
      scheduleBotCommandSync(c);
      await handleAdminCommand(c.env, message);
    }
    const callbackQuery = update.callback_query as TelegramCallbackQuery | undefined;
    if (callbackQuery && isAdminAuthorizedCallback(callbackQuery, c.env)) {
      scheduleBotCommandSync(c);
      await handleAdminCallback(c.env, callbackQuery);
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "telegram_webhook_error",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  return c.json({ ok: true });
});

app.route("/api/catalog/weak-accounts", weakAccountsApi);
app.route("/api/catalog", poolApi);
app.route("/api/recommendations", recommendationApi);

app.get("/api/targets", async (c) => {
  if (!(await assertInternalAuth(c.req.raw, c.env))) return jsonError("unauthorized", 401);
  const { results } = await c.env.DB.prepare(
    "SELECT Links.profile_url, Links.topic_name, Topics.thread_id FROM Links JOIN Topics ON Topics.topic_name = Links.topic_name ORDER BY Links.profile_url",
  ).all<{ profile_url: string; topic_name: string; thread_id: number }>();
  return c.json(
    results
      .map((row) => ({ ...row, platform: detectSocialPlatform(row.profile_url) }))
      .filter((row) => row.platform && isActiveSocialPlatform(row.platform)),
  );
});

app.get("/api/history/summary", async (c) => {
  if (!(await assertInternalAuth(c.req.raw, c.env))) return jsonError("unauthorized", 401);
  return c.json(
    await c.env.DB.prepare(
      "SELECT COUNT(*) AS count, MAX(timestamp) AS latest FROM Sent_History",
    ).first(),
  );
});

app.get("/api/history", async (c) => {
  if (!(await assertInternalAuth(c.req.raw, c.env))) return jsonError("unauthorized", 401);
  const rawLimit = c.req.query("limit");
  const rawOffset = c.req.query("offset");
  const since = (c.req.query("since") || "").trim();

  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (since) {
    clauses.push("timestamp >= ?");
    const iso = since.replace(" ", "T");
    const match =
      /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/.exec(iso);
    if (!match) return jsonError("invalid_since", 400);
    const day = new Date(match[1] + "T00:00:00Z");
    const date = new Date(
      iso.length === 10 ? day.getTime() : /Z$|[+-]\d{2}:\d{2}$/.test(iso) ? iso : iso + "Z",
    );
    if (!Number.isFinite(date.getTime()) || day.toISOString().slice(0, 10) !== match[1]) {
      return jsonError("invalid_since", 400);
    }
    binds.push(date.toISOString().slice(0, 19).replace("T", " "));
  }

  let sql = "SELECT video_id FROM Sent_History";
  if (clauses.length) sql += ` WHERE ${clauses.join(" AND ")}`;
  sql += " ORDER BY timestamp DESC, video_id ASC";

  if (rawLimit !== undefined && rawLimit !== "") {
    const parsedLimit = Number.parseInt(rawLimit, 10);
    if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
      return jsonError("invalid_limit", 400);
    }
    const clampedLimit = Math.min(HISTORY_MAX_LIMIT, parsedLimit);
    const parsedOffset = rawOffset ? Math.max(0, Number.parseInt(rawOffset, 10) || 0) : 0;
    sql += " LIMIT ? OFFSET ?";
    binds.push(clampedLimit, parsedOffset);
  }

  const stmt = c.env.DB.prepare(sql);
  const { results } = await (binds.length ? stmt.bind(...binds) : stmt).all<{
    video_id: string;
  }>();
  return c.json(results.map((row) => row.video_id));
});

const SYNC_MAX_ITEMS = 1000;

app.post("/api/sync", async (c) => {
  if (!(await assertInternalAuth(c.req.raw, c.env))) return jsonError("unauthorized", 401);
  let payload: { sent?: SyncItem[]; failed?: SyncItem[] };
  try {
    payload = await c.req.json<{ sent?: SyncItem[]; failed?: SyncItem[] }>();
  } catch {
    return jsonError("invalid_json_payload", 400);
  }
  const rawSent = Array.isArray(payload?.sent) ? payload.sent : [];
  const rawFailed = Array.isArray(payload?.failed) ? payload.failed : [];
  if (rawSent.length + rawFailed.length > SYNC_MAX_ITEMS) {
    return jsonError("sync_payload_too_large", 413);
  }
  const sent = rawSent.filter((item) => item && typeof item.video_id === "string" && item.video_id);
  const successful = new Set(sent.map((item) => item.video_id));
  const failed = rawFailed
    .filter((item) => !successful.has(item?.video_id))
    .filter((item) => item && typeof item.video_id === "string" && item.video_id)
    .map((item) => ({
      ...item,
      error: typeof item.error === "string" ? item.error.slice(0, 1000) : item.error,
    }));
  const statements: D1PreparedStatement[] = [];

  for (const item of sent) {
    statements.push(
      c.env.DB.prepare(
        "INSERT INTO Sent_History (video_id, profile_url, timestamp) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(video_id) DO UPDATE SET timestamp = excluded.timestamp",
      ).bind(item.video_id, item.profile_url || ""),
    );
    statements.push(deliveryStatusStatement(c.env, item, "sent"));
  }

  for (const item of failed) {
    statements.push(deliveryStatusStatement(c.env, item, "failed"));
  }

  if (statements.length) await runChunkedBatch(c.env.DB, statements);
  return c.json({
    ok: true,
    sent_synced: sent.length,
    failed_synced: failed.length,
  });
});

export default app;
