import { Hono } from "hono";
import { internalApiAuthMiddleware } from "./auth";
import { callTelegramApi } from "./telegram";
import { detectSocialPlatform } from "./urls";

export type WeakAccountEnv = {
  DB: D1Database;
  BOT_TOKEN: string;
  ADMIN_USER_ID: string;
  INTERNAL_API_SECRET: string;
};

export type WeakAccountStatus = "pending" | "archived" | "kept";
export type WeakAccountPlatform = "tiktok" | "youtube" | "douyin" | "bilibili";
export type WarehouseCleanupStatus = "none" | "pending" | "done" | "failed";

export type WeakAccountReviewRow = {
  review_id: string;
  profile_url: string;
  account_key: string | null;
  platform: WeakAccountPlatform;
  handle: string | null;
  display_name: string | null;
  status: WeakAccountStatus;
  aqs_score: number;
  tier: string;
  confidence: string;
  warehouse_videos: number;
  followers: number | null;
  med_likes: number | null;
  p2_consistency: number | null;
  pillars_json: string;
  flags_json: string;
  reason_summary: string;
  evidence_json: string;
  notification_status: "pending" | "sent" | "failed";
  telegram_chat_id: string | null;
  telegram_message_id: number | null;
  notified_at: string | null;
  reviewer_id: string | null;
  decision_at: string | null;
  snooze_until: string | null;
  warehouse_cleanup_status?: WarehouseCleanupStatus;
  deleted_videos_count?: number;
  cleanup_completed_at?: string | null;
  created_at: string;
  updated_at: string;
};

type TelegramInlineButton = {
  text: string;
  callback_data?: string;
  url?: string;
};

type TelegramReplyMarkup = {
  inline_keyboard: TelegramInlineButton[][];
};

type ActiveLinkRecord = {
  link_url: string;
  topic_name: string;
  account_key: string | null;
  account_platform: string | null;
  account_handle: string | null;
  account_display_name: string | null;
  monitoring_status: string | null;
};

type WeakCounts = {
  pending: number;
  archived: number;
  kept: number;
  unnotified: number;
};

export const WEAK_ACCOUNT_BATCH_SIZE = 5;
export const WEAK_ACCOUNT_SNOOZE_DAYS = 30;
export const WEAK_ACCOUNT_AUTO_NOTIFY_COOLDOWN_MS = 20 * 3600 * 1000;
const ALLOWED_PLATFORMS = new Set<WeakAccountPlatform>(["tiktok", "youtube", "douyin", "bilibili"]);
const ALLOWED_TIERS = new Set(["S", "A", "B", "C", "D", "P"]);
const PLATFORM_LABELS: Record<WeakAccountPlatform, string> = {
  tiktok: "TikTok",
  youtube: "YouTube",
  douyin: "Douyin",
  bilibili: "Bilibili",
};
const FLAG_LABELS_VI: Record<string, string> = {
  poor_content_quality: "Chất lượng nội dung kém hẳn",
  off_tone_topics: "Topic video lệch tông",
  erratic_edit_style: "Cách edit/format lệch tông",
  weak_edit_production: "Chất lượng edit/hình ảnh yếu",
  excessive_flops: "Lượng video flop quá nhiều",
  zombie_and_dead_comments: "Follow ảo & comment chết",
  zombie_follower: "Follow ảo/chết",
  dead_comments: "Comment chết",
  suspected_paid_boost: "Nghi chạy ads/buff",
  hard_sell: "Bán hàng dày",
  scattered_topics: "Loãng chủ đề",
  low_depth_scroll: "Ít tương tác sâu",
  inactive_channel: "Lâu không đăng bài mới",
};

const shortId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 16);
const nowIso = () => new Date().toISOString();

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeUrlKey(raw: string | null | undefined): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    const host = u.hostname
      .toLowerCase()
      .replace(/^www\./, "")
      .replace(/^m\./, "");
    const path = u.pathname.replace(/\/+$/, "");
    // Only @handles are case-insensitive. Channel IDs and Douyin IDs are opaque.
    const foldHandle = (host === "youtube.com" || host === "tiktok.com") && path.startsWith("/@");
    return host + (foldHandle ? path.toLowerCase() : path);
  } catch {
    return "";
  }
}

function inferPlatformFromUrl(raw: string | null | undefined): WeakAccountPlatform | null {
  const detected = detectSocialPlatform(String(raw || ""));
  return detected && ALLOWED_PLATFORMS.has(detected as WeakAccountPlatform)
    ? (detected as WeakAccountPlatform)
    : null;
}

function formatCompact(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "-";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(Math.round(value));
}

function formatUtcPlus7(iso: string | null | undefined): string {
  if (!iso) return "-";
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(iso.trim())
    ? `${iso.trim().replace(" ", "T")}Z`
    : iso;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return iso;
  const shifted = new Date(ms + 7 * 3600 * 1000);
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mi = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${dd}/${mm} ${hh}:${mi}`;
}

function formatDateVi(iso: string | null | undefined): string {
  if (!iso) return "-";
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(iso.trim())
    ? `${iso.trim().replace(" ", "T")}Z`
    : iso;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return iso;
  const shifted = new Date(ms + 7 * 3600 * 1000);
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const yyyy = shifted.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

export function shouldPreserveWarehouseVideos(
  row: Pick<WeakAccountReviewRow, "flags_json" | "evidence_json">,
): boolean {
  const flags = parseJsonSafe<string[]>(row.flags_json, []);
  const hasOnlyInactiveFlag = flags.length > 0 && flags.every((fl) => fl === "inactive_channel");
  if (hasOnlyInactiveFlag) return true;
  const ev = parseJsonSafe<Record<string, any>>(row.evidence_json, {});
  return ev.preserve_warehouse_videos === true && !flags.some((fl) => fl !== "inactive_channel");
}

function formatFlagsVi(flags: string[]): string {
  if (!flags.length) return "Chất lượng kênh yếu";
  return flags.map((fl) => FLAG_LABELS_VI[fl] || fl).join(", ");
}

function formatPct(val: unknown): string | null {
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  return `${Math.round(val * 100)}%`;
}

function optionalFiniteNumber(val: unknown): number | null {
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  return val;
}

function optionalNonNegInt(val: unknown): number | null {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) return null;
  return Math.round(val);
}

async function sendTelegramMessage(
  env: WeakAccountEnv,
  chatId: number | string,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
): Promise<{ message_id?: number } | null> {
  return callTelegramApi(env, "sendMessage", {
    chat_id: chatId,
    text: text.slice(0, 3900),
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  }) as Promise<{ message_id?: number } | null>;
}

async function editTelegramMessage(
  env: WeakAccountEnv,
  chatId: number | string,
  messageId: number,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
): Promise<void> {
  try {
    await callTelegramApi(env, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: text.slice(0, 3900),
      disable_web_page_preview: true,
      reply_markup: replyMarkup ?? { inline_keyboard: [] },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.toLowerCase().includes("message is not modified")) {
      throw err;
    }
  }
}

async function answerCallback(env: WeakAccountEnv, callbackQueryId: string, text?: string) {
  try {
    await callTelegramApi(env, "answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text ? { text: text.slice(0, 180) } : {}),
    });
  } catch {
    // Best-effort acknowledgement.
  }
}

async function loadWeakCounts(env: WeakAccountEnv): Promise<WeakCounts> {
  const now = nowIso();
  const row = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_cnt,
       COALESCE(SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END), 0) AS archived_cnt,
       COALESCE(SUM(CASE WHEN status = 'kept' AND (snooze_until IS NULL OR snooze_until > ?) THEN 1 ELSE 0 END), 0) AS kept_cnt,
       COALESCE(SUM(CASE WHEN status = 'pending' AND notification_status != 'sent' THEN 1 ELSE 0 END), 0) AS unnotified_cnt
     FROM Weak_Account_Reviews`,
  )
    .bind(now)
    .first<{
      pending_cnt: number;
      archived_cnt: number;
      kept_cnt: number;
      unnotified_cnt: number;
    }>();
  return {
    pending: Number(row?.pending_cnt || 0),
    archived: Number(row?.archived_cnt || 0),
    kept: Number(row?.kept_cnt || 0),
    unnotified: Number(row?.unnotified_cnt || 0),
  };
}

export function renderWeakAccountBatchCard(
  items: WeakAccountReviewRow[],
  counts: WeakCounts,
  options: { headingPrefix?: string } = {},
): { text: string; replyMarkup: TelegramReplyMarkup } {
  const prefix = options.headingPrefix || "";
  const pendingInBatch = items.filter((item) => item.status === "pending").length;
  const remainingOutsideBatch = Math.max(0, counts.pending - pendingInBatch);

  if (!items.length) {
    const lines = [
      `${prefix}✅ Hiện không có tài khoản yếu hoặc lâu không hoạt động nào đang chờ xét duyệt.`,
      `• Đã lưu trữ: ${counts.archived} kênh | Đang giữ (snooze ${WEAK_ACCOUNT_SNOOZE_DAYS} ngày): ${counts.kept} kênh`,
      "• Tiêu chí quét: tài khoản yếu (Điểm rà soát < 50/100, nội dung/edit kém hẳn hoặc flop nặng) hoặc lâu không đăng bài mới (>= 60 ngày).",
    ];
    const buttons: TelegramInlineButton[][] = [];
    const navRow: TelegramInlineButton[] = [];
    if (counts.archived > 0) {
      navRow.push({
        text: `🗄️ Đã lưu trữ (${counts.archived})`,
        callback_data: "weak:view:archived",
      });
    }
    if (counts.kept > 0) {
      navRow.push({
        text: `🛡️ Đang giữ (${counts.kept})`,
        callback_data: "weak:view:kept",
      });
    }
    if (navRow.length) buttons.push(navRow);
    return { text: lines.join("\n"), replyMarkup: { inline_keyboard: buttons } };
  }

  const lines: string[] = [
    `${prefix}⚠️ Rà soát tài khoản yếu / lâu không hoạt động → Lưu trữ (${items.length} kênh)`,
    `• Hàng chờ: ${counts.pending} chờ duyệt | ${counts.archived} đã lưu trữ | ${counts.kept} đang giữ`,
    "• Lưu trữ: dừng crawl & dừng check (kênh yếu → xóa video đã tải trong kho; kênh chỉ lâu không đăng bài → giữ video trong kho).",
    "",
  ];

  const buttons: TelegramInlineButton[][] = [];
  items.forEach((item, idx) => {
    const rank = idx + 1;
    const platLabel = PLATFORM_LABELS[item.platform] || item.platform;
    const nameLabel =
      item.display_name && item.display_name !== item.handle
        ? item.handle
          ? `${item.display_name} (@${item.handle.replace(/^@/, "")})`
          : item.display_name
        : item.handle
          ? `@${item.handle.replace(/^@/, "")}`
          : item.profile_url;
    const flags = parseJsonSafe<string[]>(item.flags_json, []);
    const ev = parseJsonSafe<Record<string, any>>(item.evidence_json, {});
    const preserveVideos = shouldPreserveWarehouseVideos(item);
    const daysInactive =
      typeof ev.days_since_last_post === "number" && Number.isFinite(ev.days_since_last_post)
        ? Math.round(ev.days_since_last_post)
        : null;

    const qualityBits: string[] = [];
    if (typeof ev.mean_content_score === "number" && Number.isFinite(ev.mean_content_score)) {
      const abPct = formatPct(ev.ab_rate);
      qualityBits.push(
        `ND ${ev.mean_content_score.toFixed(1)}/100${abPct ? ` (${abPct} A/B)` : ""}`,
      );
    }
    if (typeof ev.mean_edit_score === "number" && Number.isFinite(ev.mean_edit_score)) {
      qualityBits.push(`Edit ${Math.round(ev.mean_edit_score)}/100`);
    }
    qualityBits.push(`${item.warehouse_videos} video`);
    if (item.followers != null) {
      qualityBits.push(`${formatCompact(item.followers)} follow`);
    }

    const driftBits: string[] = [];
    const topicPct = formatPct(ev.dom_macro_share);
    if (topicPct) driftBits.push(`Chủ đề ${topicPct}`);
    const fmtPct = formatPct(ev.dom_format_share);
    if (fmtPct) driftBits.push(`Format edit ${fmtPct}`);
    const flopPct = formatPct(ev.flop_ratio);
    if (flopPct) {
      const flopDetail =
        typeof ev.flop_count === "number" && typeof ev.sample_posts_count === "number"
          ? ` (${ev.flop_count}/${ev.sample_posts_count} bài)`
          : "";
      const medLikesVal =
        typeof ev.snap_med_likes === "number" ? ev.snap_med_likes : item.med_likes;
      const medPart = medLikesVal != null ? `, ~${formatCompact(medLikesVal)} like` : "";
      driftBits.push(`Flop ${flopPct}${flopDetail}${medPart}`);
    } else if (item.med_likes != null) {
      driftBits.push(`~${formatCompact(item.med_likes)} like/bài`);
    }

    const headingLine = preserveVideos
      ? `#${rank} [${platLabel}] ${nameLabel} — Ngừng hoạt động${daysInactive != null ? ` (${daysInactive} ngày)` : ""} · AQS ${item.aqs_score.toFixed(1)}/100`
      : `#${rank} [${platLabel}] ${nameLabel} — Điểm rà soát: ${item.aqs_score.toFixed(1)}/100`;

    lines.push(headingLine, `• Kênh: ${item.profile_url}`);
    if (daysInactive != null && flags.includes("inactive_channel")) {
      const dateSuffix = ev.latest_post_at ? `${formatDateVi(ev.latest_post_at)} · ` : "";
      lines.push(`• Hoạt động: Bài mới nhất ${dateSuffix}cách đây ${daysInactive} ngày`);
    }
    lines.push(
      `• Nội dung & Edit: ${qualityBits.join(" | ")}`,
      ...(driftBits.length ? [`• Đồng nhất & Flop: ${driftBits.join(" | ")}`] : []),
      `• Vấn đề: ${formatFlagsVi(flags)}`,
    );
    if (preserveVideos && item.status === "pending") {
      lines.push(
        `• Lưu trữ: Chỉ dừng crawl & check, giữ nguyên ${item.warehouse_videos} video trong kho`,
      );
    }

    if (item.status === "archived") {
      if (item.warehouse_cleanup_status === "done") {
        const delCount = Number(item.deleted_videos_count || 0);
        lines.push(
          `• Kết quả: 🗄️ Đã lưu trữ & xóa ${delCount} video trong kho (giữ thông tin kênh)`,
        );
      } else if (item.warehouse_cleanup_status === "none" && preserveVideos) {
        lines.push("• Kết quả: ⏸️ Đã lưu trữ (dừng crawl & check, giữ nguyên video trong kho)");
      } else {
        lines.push(
          "• Kết quả: 🗄️ Đã lưu trữ (dừng check & sẽ tự xóa video trong kho, giữ thông tin kênh)",
        );
      }
    } else if (item.status === "kept") {
      lines.push(
        `• Kết quả: ✅ Đã giữ lại theo dõi (nhắc lại sau ${WEAK_ACCOUNT_SNOOZE_DAYS} ngày)`,
      );
    } else {
      buttons.push([
        {
          text: preserveVideos ? `⏸️ Dừng theo dõi #${rank}` : `🗄️ Lưu trữ #${rank}`,
          callback_data: `weak:arc:${item.review_id}`,
        },
        {
          text: `✅ Giữ #${rank}`,
          callback_data: `weak:keep:${item.review_id}`,
        },
      ]);
    }
    lines.push("");
  });

  const footerRow: TelegramInlineButton[] = [];
  if (remainingOutsideBatch > 0) {
    footerRow.push({
      text: `⏭️ Đợt tiếp (còn ${remainingOutsideBatch})`,
      callback_data: "weak:next",
    });
  }
  if (counts.archived > 0) {
    footerRow.push({
      text: `🗄️ Đã lưu trữ (${counts.archived})`,
      callback_data: "weak:view:archived",
    });
  }
  if (counts.kept > 0 && footerRow.length < 2) {
    footerRow.push({
      text: `🛡️ Đang giữ (${counts.kept})`,
      callback_data: "weak:view:kept",
    });
  }
  if (footerRow.length) {
    buttons.push(footerRow);
  }

  return {
    text: lines.join("\n").trim(),
    replyMarkup: { inline_keyboard: buttons },
  };
}

function renderWeakAccountHistoryView(
  mode: "archived" | "kept",
  rows: WeakAccountReviewRow[],
  counts: WeakCounts,
): { text: string; replyMarkup: TelegramReplyMarkup } {
  const title =
    mode === "archived"
      ? `🗄️ Tài khoản yếu đã cho vào lưu trữ (${counts.archived})`
      : `🛡️ Tài khoản yếu đang giữ lại (${counts.kept})`;
  const lines: string[] = [
    title,
    `• Chờ duyệt: ${counts.pending} | Đã lưu trữ: ${counts.archived} | Đang giữ: ${counts.kept}`,
    "",
  ];
  if (!rows.length) {
    lines.push(
      mode === "archived"
        ? "Chưa có tài khoản yếu nào được cho vào lưu trữ."
        : "Chưa có tài khoản yếu nào đang ở trạng thái tạm giữ.",
    );
  } else {
    rows.forEach((row, idx) => {
      const plat = PLATFORM_LABELS[row.platform] || row.platform;
      const label = row.handle
        ? `@${row.handle.replace(/^@/, "")}`
        : row.display_name || row.profile_url;
      const timeTag =
        mode === "archived"
          ? `lưu trữ ${formatUtcPlus7(row.decision_at)}`
          : `nhắc lại sau ${formatUtcPlus7(row.snooze_until)}`;
      const cleanupTag =
        mode === "archived"
          ? row.warehouse_cleanup_status === "done"
            ? ` · đã xóa ${Number(row.deleted_videos_count || 0)} video`
            : row.warehouse_cleanup_status === "pending"
              ? " · chờ xóa video"
              : row.warehouse_cleanup_status === "none" && shouldPreserveWarehouseVideos(row)
                ? " · giữ video kho"
                : ""
          : "";
      lines.push(
        `${idx + 1}. [${plat}] ${label} (${row.aqs_score.toFixed(1)}/100 · ${timeTag}${cleanupTag})`,
        `   ${row.profile_url}`,
      );
    });
  }
  if (mode === "archived") {
    lines.push("", "💡 Muốn theo dõi lại kênh nào, gửi lại link kèm /intake --recheck <url>.");
  }

  const navRow: TelegramInlineButton[] = [
    { text: `⚠️ Chờ duyệt (${counts.pending})`, callback_data: "weak:view:pending" },
  ];
  if (mode === "archived" && counts.kept > 0) {
    navRow.push({ text: `🛡️ Đang giữ (${counts.kept})`, callback_data: "weak:view:kept" });
  } else if (mode === "kept" && counts.archived > 0) {
    navRow.push({
      text: `🗄️ Đã lưu trữ (${counts.archived})`,
      callback_data: "weak:view:archived",
    });
  }
  return {
    text: lines.join("\n").trim(),
    replyMarkup: { inline_keyboard: [navRow] },
  };
}

async function selectPendingBatch(
  env: WeakAccountEnv,
  limit = WEAK_ACCOUNT_BATCH_SIZE,
  options: { onlyUnnotified?: boolean; excludeReviewIds?: string[] } = {},
): Promise<WeakAccountReviewRow[]> {
  const safeLimit = Math.max(1, Math.min(10, Math.round(limit)));
  const excluded = (options.excludeReviewIds || []).filter(Boolean);
  const clauses = ["status = 'pending'"];
  const binds: unknown[] = [];

  if (options.onlyUnnotified) {
    clauses.push("notification_status != 'sent'");
  }
  if (excluded.length) {
    clauses.push(`review_id NOT IN (${excluded.map(() => "?").join(",")})`);
    binds.push(...excluded);
  }
  binds.push(safeLimit);

  const sql = `SELECT * FROM Weak_Account_Reviews
     WHERE ${clauses.join(" AND ")}
     ORDER BY
       CASE WHEN notification_status != 'sent' THEN 0 ELSE 1 END ASC,
       CASE WHEN flags_json = '["inactive_channel"]' THEN 1 ELSE 0 END ASC,
       aqs_score ASC,
       created_at ASC
     LIMIT ?`;
  const res = await env.DB.prepare(sql)
    .bind(...binds)
    .all<WeakAccountReviewRow>();
  return res.results;
}

async function bindBatchToTelegramMessage(
  env: WeakAccountEnv,
  items: WeakAccountReviewRow[],
  chatId: number | string,
  messageId: number | undefined,
  notifiedIso: string,
): Promise<void> {
  if (!items.length) return;
  const stmts = items.map((item) =>
    env.DB.prepare(
      `UPDATE Weak_Account_Reviews
       SET notification_status = 'sent',
           telegram_chat_id = ?,
           telegram_message_id = ?,
           notified_at = COALESCE(notified_at, ?),
           updated_at = CURRENT_TIMESTAMP
       WHERE review_id = ?`,
    ).bind(String(chatId), messageId ?? null, notifiedIso, item.review_id),
  );
  await env.DB.batch(stmts);
}

export async function sendWeakAccountBatchToTelegram(
  env: WeakAccountEnv,
  chatId: number | string,
  options: {
    limit?: number;
    onlyUnnotified?: boolean;
    excludeReviewIds?: string[];
    headingPrefix?: string;
  } = {},
): Promise<{ sent: boolean; count: number; messageId?: number }> {
  const items = await selectPendingBatch(env, options.limit ?? WEAK_ACCOUNT_BATCH_SIZE, {
    onlyUnnotified: options.onlyUnnotified,
    excludeReviewIds: options.excludeReviewIds,
  });
  const counts = await loadWeakCounts(env);
  if (!items.length && options.onlyUnnotified) {
    return { sent: false, count: 0 };
  }
  const card = renderWeakAccountBatchCard(items, counts, {
    headingPrefix: options.headingPrefix,
  });
  const sentMsg = await sendTelegramMessage(env, chatId, card.text, card.replyMarkup);
  const messageId =
    sentMsg && typeof sentMsg.message_id === "number" ? sentMsg.message_id : undefined;
  if (items.length) {
    await bindBatchToTelegramMessage(env, items, chatId, messageId, nowIso());
  }
  return { sent: true, count: items.length, messageId };
}

export async function archiveWeakAccountReview(
  env: WeakAccountEnv,
  reviewId: string,
  reviewerId: string,
): Promise<{ ok: boolean; status: string; row: WeakAccountReviewRow | null }> {
  const row = await env.DB.prepare("SELECT * FROM Weak_Account_Reviews WHERE review_id = ?")
    .bind(reviewId)
    .first<WeakAccountReviewRow>();
  if (!row) {
    return { ok: false, status: "not_found", row: null };
  }
  if (row.status !== "pending") {
    return { ok: false, status: row.status, row };
  }

  // Platform-native IDs in profile paths can be case sensitive.
  const accountRow = await env.DB.prepare(
    "SELECT account_key FROM Accounts WHERE profile_url = ? LIMIT 1",
  )
    .bind(row.profile_url)
    .first<{ account_key: string }>();
  if (row.account_key && accountRow && row.account_key !== accountRow.account_key) {
    return { ok: false, status: "conflict", row };
  }
  const resolvedAccountKey = row.account_key || accountRow?.account_key || null;

  const decidedAt = nowIso();
  const preserveVideos = shouldPreserveWarehouseVideos(row);
  const lifecycleAction = preserveVideos ? "archived_inactive" : "archived_weak";
  const cleanupStatus: WarehouseCleanupStatus = preserveVideos ? "none" : "pending";
  const evidencePayload = JSON.stringify({
    review_id: row.review_id,
    reviewer_id: reviewerId,
    aqs_score: row.aqs_score,
    tier: row.tier,
    confidence: row.confidence,
    p2_consistency: row.p2_consistency,
    warehouse_videos: row.warehouse_videos,
    preserve_warehouse_videos: preserveVideos,
    flags: parseJsonSafe<string[]>(row.flags_json, []),
    reason_summary: row.reason_summary,
  });

  // D1 batches are transactional. A unique event guards every side effect if a
  // concurrent decision won between the initial read and this batch.
  const eventId = crypto.randomUUID();
  const won = "EXISTS (SELECT 1 FROM Account_Lifecycle_Events WHERE event_id = ?)";
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO Account_Lifecycle_Events(event_id, profile_url, action, evidence)
       SELECT ?, profile_url, ?, ? FROM Weak_Account_Reviews
       WHERE review_id = ? AND status = 'pending' AND profile_url = ?
         AND account_key IS ? AND updated_at = ?
         AND NOT EXISTS (SELECT 1 FROM Accounts a
           WHERE a.account_key = Weak_Account_Reviews.account_key
             AND a.profile_url IS NOT NULL AND a.profile_url <> Weak_Account_Reviews.profile_url)
         AND NOT EXISTS (SELECT 1 FROM Catalog_Routes cr
           WHERE cr.profile_url = Weak_Account_Reviews.profile_url
             AND cr.account_key IS NOT ?)`,
    ).bind(
      eventId,
      lifecycleAction,
      evidencePayload,
      reviewId,
      row.profile_url,
      row.account_key,
      row.updated_at,
      resolvedAccountKey,
    ),
    env.DB.prepare(
      `DELETE FROM Links WHERE (profile_url = ? OR id IN
         (SELECT link_id FROM Catalog_Routes WHERE account_key = ?)) AND ${won}`,
    ).bind(row.profile_url, resolvedAccountKey, eventId),
    env.DB.prepare(
      `DELETE FROM Catalog_Routes WHERE (profile_url = ? OR account_key = ?) AND ${won}`,
    ).bind(row.profile_url, resolvedAccountKey, eventId),
    env.DB.prepare(`DELETE FROM Pool_Memberships WHERE account_key = ? AND ${won}`).bind(
      resolvedAccountKey,
      eventId,
    ),
    env.DB.prepare(
      `UPDATE Accounts SET monitoring_status = 'archived', updated_at = CURRENT_TIMESTAMP
       WHERE account_key = ? AND ${won}`,
    ).bind(resolvedAccountKey, eventId),
    env.DB.prepare(
      `UPDATE Weak_Account_Reviews SET status = 'archived', reviewer_id = ?, decision_at = ?,
         snooze_until = NULL, warehouse_cleanup_status = ?, deleted_videos_count = 0,
         cleanup_completed_at = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE review_id = ? AND status = 'pending' AND ${won}`,
    ).bind(reviewerId, decidedAt, cleanupStatus, reviewId, eventId),
  ]);

  const updated = await env.DB.prepare("SELECT * FROM Weak_Account_Reviews WHERE review_id = ?")
    .bind(reviewId)
    .first<WeakAccountReviewRow>();
  if (!results[0]?.meta?.changes) {
    return { ok: false, status: updated?.status || "conflict", row: updated || row };
  }
  return { ok: true, status: "archived", row: updated || { ...row, status: "archived" } };
}

export async function keepWeakAccountReview(
  env: WeakAccountEnv,
  reviewId: string,
  reviewerId: string,
  snoozeDays = WEAK_ACCOUNT_SNOOZE_DAYS,
): Promise<{ ok: boolean; status: string; row: WeakAccountReviewRow | null }> {
  const row = await env.DB.prepare("SELECT * FROM Weak_Account_Reviews WHERE review_id = ?")
    .bind(reviewId)
    .first<WeakAccountReviewRow>();
  if (!row) {
    return { ok: false, status: "not_found", row: null };
  }
  if (row.status !== "pending") {
    return { ok: false, status: row.status, row };
  }

  const decidedAt = nowIso();
  const snoozeUntil = new Date(Date.now() + snoozeDays * 86_400_000).toISOString();
  const evidencePayload = JSON.stringify({
    review_id: row.review_id,
    reviewer_id: reviewerId,
    aqs_score: row.aqs_score,
    tier: row.tier,
    snooze_until: snoozeUntil,
  });

  const casRes = await env.DB.prepare(
    `UPDATE Weak_Account_Reviews
     SET status = 'kept',
         reviewer_id = ?,
         decision_at = ?,
         snooze_until = ?,
         updated_at = CURRENT_TIMESTAMP
     WHERE review_id = ? AND status = 'pending'`,
  )
    .bind(reviewerId, decidedAt, snoozeUntil, row.review_id)
    .run();

  if (!casRes.meta?.changes) {
    const latest = await env.DB.prepare("SELECT * FROM Weak_Account_Reviews WHERE review_id = ?")
      .bind(reviewId)
      .first<WeakAccountReviewRow>();
    return { ok: false, status: latest?.status || "conflict", row: latest || row };
  }

  await env.DB.prepare(
    "INSERT INTO Account_Lifecycle_Events(event_id, profile_url, action, evidence) VALUES(?, ?, 'kept_weak_review', ?)",
  )
    .bind(crypto.randomUUID(), row.profile_url, evidencePayload)
    .run();

  const updated = await env.DB.prepare("SELECT * FROM Weak_Account_Reviews WHERE review_id = ?")
    .bind(reviewId)
    .first<WeakAccountReviewRow>();
  return { ok: true, status: "kept", row: updated || { ...row, status: "kept" } };
}

export async function handleWeakAccountsCommand(
  env: WeakAccountEnv,
  message: { chat?: { id?: number | string }; from?: { id?: number | string } },
  args = "",
): Promise<void> {
  const chatId = message.chat?.id;
  if (!chatId) return;
  const sub = args.trim().toLowerCase();
  const counts = await loadWeakCounts(env);

  if (sub === "archived" || sub === "luu_tru" || sub === "archive") {
    const rows = (
      await env.DB.prepare(
        "SELECT * FROM Weak_Account_Reviews WHERE status = 'archived' ORDER BY COALESCE(decision_at, updated_at) DESC LIMIT 15",
      ).all<WeakAccountReviewRow>()
    ).results;
    const view = renderWeakAccountHistoryView("archived", rows, counts);
    await sendTelegramMessage(env, chatId, view.text, view.replyMarkup);
    return;
  }

  if (sub === "kept" || sub === "snoozed" || sub === "giu") {
    const rows = (
      await env.DB.prepare(
        "SELECT * FROM Weak_Account_Reviews WHERE status = 'kept' AND (snooze_until IS NULL OR snooze_until > ?) ORDER BY COALESCE(decision_at, updated_at) DESC LIMIT 15",
      )
        .bind(nowIso())
        .all<WeakAccountReviewRow>()
    ).results;
    const view = renderWeakAccountHistoryView("kept", rows, counts);
    await sendTelegramMessage(env, chatId, view.text, view.replyMarkup);
    return;
  }

  await sendWeakAccountBatchToTelegram(env, chatId, {
    limit: WEAK_ACCOUNT_BATCH_SIZE,
    onlyUnnotified: false,
  });
}

async function refreshWeakBatchMessage(
  env: WeakAccountEnv,
  chatId: number | string,
  messageId: number,
): Promise<void> {
  const batchRows = (
    await env.DB.prepare(
      `SELECT * FROM Weak_Account_Reviews
       WHERE telegram_message_id = ?
       ORDER BY
         CASE WHEN flags_json = '["inactive_channel"]' THEN 1 ELSE 0 END ASC,
         aqs_score ASC,
         created_at ASC`,
    )
      .bind(messageId)
      .all<WeakAccountReviewRow>()
  ).results;
  const counts = await loadWeakCounts(env);
  const items = batchRows.length
    ? batchRows
    : await selectPendingBatch(env, WEAK_ACCOUNT_BATCH_SIZE);
  const card = renderWeakAccountBatchCard(items, counts);
  await editTelegramMessage(env, chatId, messageId, card.text, card.replyMarkup);
}

export async function handleWeakAccountCallback(env: WeakAccountEnv, query: any): Promise<void> {
  const chat = query.message?.chat;
  const chatId = chat?.id;
  const messageId = query.message?.message_id;
  const fromId = String(query.from?.id || "");
  const data = String(query.data || "");

  if (
    !chatId ||
    !messageId ||
    chat?.type !== "private" ||
    fromId !== String(env.ADMIN_USER_ID || "")
  ) {
    await answerCallback(env, query.id, "Không có quyền thao tác.");
    return;
  }

  if (data.startsWith("weak:arc:")) {
    const reviewId = data.slice("weak:arc:".length).trim();
    const res = await archiveWeakAccountReview(env, reviewId, fromId);
    if (res.ok) {
      const preserved = res.row ? shouldPreserveWarehouseVideos(res.row) : false;
      await answerCallback(
        env,
        query.id,
        preserved
          ? "Đã lưu trữ (dừng crawl & check, giữ nguyên video trong kho)."
          : "Đã cho vào lưu trữ (dừng check & sẽ tự xóa video trong kho).",
      );
    } else if (res.status === "archived") {
      await answerCallback(env, query.id, "Tài khoản này đã được lưu trữ rồi.");
    } else if (res.status === "kept") {
      await answerCallback(env, query.id, "Tài khoản này đã được chọn giữ lại.");
    } else {
      await answerCallback(env, query.id, "Không tìm thấy mục xét duyệt này.");
    }
    await refreshWeakBatchMessage(env, chatId, messageId).catch(() => undefined);
    return;
  }

  if (data.startsWith("weak:keep:")) {
    const reviewId = data.slice("weak:keep:".length).trim();
    const res = await keepWeakAccountReview(env, reviewId, fromId);
    if (res.ok) {
      await answerCallback(
        env,
        query.id,
        `Đã giữ lại theo dõi (snooze ${WEAK_ACCOUNT_SNOOZE_DAYS} ngày).`,
      );
    } else if (res.status === "kept") {
      await answerCallback(env, query.id, "Tài khoản này đã được giữ lại rồi.");
    } else if (res.status === "archived") {
      await answerCallback(env, query.id, "Tài khoản này đã cho vào lưu trữ trước đó.");
    } else {
      await answerCallback(env, query.id, "Không tìm thấy mục xét duyệt này.");
    }
    await refreshWeakBatchMessage(env, chatId, messageId).catch(() => undefined);
    return;
  }

  if (data === "weak:next") {
    const currentRows = (
      await env.DB.prepare(
        "SELECT review_id FROM Weak_Account_Reviews WHERE telegram_message_id = ?",
      )
        .bind(messageId)
        .all<{ review_id: string }>()
    ).results;
    const excludeIds = currentRows.map((r) => r.review_id);
    let nextBatch = await selectPendingBatch(env, WEAK_ACCOUNT_BATCH_SIZE, {
      excludeReviewIds: excludeIds,
    });
    if (!nextBatch.length) {
      nextBatch = await selectPendingBatch(env, WEAK_ACCOUNT_BATCH_SIZE);
    }
    if (!nextBatch.length) {
      await answerCallback(env, query.id, "Không còn tài khoản yếu nào chờ duyệt.");
      await refreshWeakBatchMessage(env, chatId, messageId).catch(() => undefined);
      return;
    }
    const counts = await loadWeakCounts(env);
    const card = renderWeakAccountBatchCard(nextBatch, counts);
    const sentMsg = await sendTelegramMessage(env, chatId, card.text, card.replyMarkup);
    const nextMessageId =
      sentMsg && typeof sentMsg.message_id === "number" ? sentMsg.message_id : undefined;
    await bindBatchToTelegramMessage(env, nextBatch, chatId, nextMessageId, nowIso());
    await answerCallback(env, query.id, `Đã mở đợt tiếp theo (${nextBatch.length} kênh).`);
    return;
  }

  if (data === "weak:view:archived" || data === "weak:view:kept") {
    const mode = data === "weak:view:archived" ? "archived" : "kept";
    const counts = await loadWeakCounts(env);
    const rows =
      mode === "archived"
        ? (
            await env.DB.prepare(
              "SELECT * FROM Weak_Account_Reviews WHERE status = 'archived' ORDER BY COALESCE(decision_at, updated_at) DESC LIMIT 15",
            ).all<WeakAccountReviewRow>()
          ).results
        : (
            await env.DB.prepare(
              "SELECT * FROM Weak_Account_Reviews WHERE status = 'kept' AND (snooze_until IS NULL OR snooze_until > ?) ORDER BY COALESCE(decision_at, updated_at) DESC LIMIT 15",
            )
              .bind(nowIso())
              .all<WeakAccountReviewRow>()
          ).results;
    const view = renderWeakAccountHistoryView(mode, rows, counts);
    await answerCallback(env, query.id);
    await editTelegramMessage(env, chatId, messageId, view.text, view.replyMarkup);
    return;
  }

  if (data === "weak:view:pending") {
    const items = await selectPendingBatch(env, WEAK_ACCOUNT_BATCH_SIZE);
    const counts = await loadWeakCounts(env);
    const card = renderWeakAccountBatchCard(items, counts);
    await answerCallback(env, query.id);
    await editTelegramMessage(env, chatId, messageId, card.text, card.replyMarkup);
    if (items.length) {
      await bindBatchToTelegramMessage(env, items, chatId, messageId, nowIso());
    }
    return;
  }

  await answerCallback(env, query.id, "Thao tác không hợp lệ.");
}

export const weakAccountsApi = new Hono<{ Bindings: WeakAccountEnv }>();

weakAccountsApi.use("*", internalApiAuthMiddleware);

weakAccountsApi.onError((err, c) => {
  const isDb = err.message.startsWith("D1_");
  console.error(JSON.stringify({ event: "weak_accounts_api_error", error: err.message }));
  return c.json({ error: isDb ? "weak_accounts_database_error" : err.message }, isDb ? 503 : 400);
});

weakAccountsApi.get("/summary", async (c) => {
  const counts = await loadWeakCounts(c.env);
  const pending = await selectPendingBatch(c.env, 20);
  return c.json({ ok: true, counts, pending });
});

weakAccountsApi.get("/cleanup/pending", async (c) => {
  const rawLimit = Number(c.req.query("limit") || 25);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.round(rawLimit))) : 25;
  const rows = (
    await c.env.DB.prepare(
      `SELECT review_id, profile_url, account_key, platform, handle, display_name,
              warehouse_cleanup_status, decision_at
       FROM Weak_Account_Reviews
       WHERE status = 'archived' AND warehouse_cleanup_status IN ('pending', 'failed')
         AND NOT EXISTS (SELECT 1 FROM Links WHERE profile_url = Weak_Account_Reviews.profile_url)
         AND NOT EXISTS (SELECT 1 FROM Catalog_Routes WHERE account_key = Weak_Account_Reviews.account_key)
       ORDER BY COALESCE(decision_at, updated_at) ASC
       LIMIT ?`,
    )
      .bind(limit)
      .all<{
        review_id: string;
        profile_url: string;
        account_key: string | null;
        platform: WeakAccountPlatform;
        handle: string | null;
        display_name: string | null;
        warehouse_cleanup_status: WarehouseCleanupStatus;
        decision_at: string | null;
      }>()
  ).results;
  if (!rows.length) return c.json({ ok: true, items: [] });
  const active = await c.env.DB.prepare("SELECT profile_url FROM Links").all<{
    profile_url: string;
  }>();
  const activeUrls = new Set(active.results.map((link) => normalizeUrlKey(link.profile_url)));
  const items = rows.filter((row) => {
    const key = normalizeUrlKey(row.profile_url);
    return key && !activeUrls.has(key);
  });
  return c.json({ ok: true, items });
});

weakAccountsApi.post("/cleanup/complete", async (c) => {
  const body = await c.req.json<any>().catch(() => ({}));
  const reviewId = String(body?.review_id || "").trim();
  if (!reviewId) throw new Error("review_id is required");
  const nextStatus: WarehouseCleanupStatus = body?.status === "failed" ? "failed" : "done";
  const deletedVideos = optionalNonNegInt(body?.deleted_videos) ?? 0;
  const freedBytes = optionalNonNegInt(body?.freed_bytes) ?? 0;
  const errorText =
    typeof body?.error === "string" && body.error.trim() ? body.error.trim().slice(0, 200) : null;

  const existing = await c.env.DB.prepare(
    "SELECT review_id, profile_url, status FROM Weak_Account_Reviews WHERE review_id = ?",
  )
    .bind(reviewId)
    .first<{ review_id: string; profile_url: string; status: string }>();
  if (!existing) {
    return c.json({ ok: false, error: "not_found" }, 404);
  }
  if (existing.status !== "archived") {
    return c.json({ ok: false, error: "not_archived" }, 409);
  }

  const completedAt = nextStatus === "done" ? nowIso() : null;
  // The client can time out after commit. Never downgrade a completed job or
  // emit a second purge event if it retries with a different count.
  const stmts: D1PreparedStatement[] = [];
  if (nextStatus === "done") {
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO Account_Lifecycle_Events(event_id, profile_url, action, evidence)
         SELECT ?, profile_url, 'archived_weak_videos_purged', ? FROM Weak_Account_Reviews
         WHERE review_id = ? AND status = 'archived'
           AND warehouse_cleanup_status IN ('pending', 'failed')`,
      ).bind(
        crypto.randomUUID(),
        JSON.stringify({
          review_id: reviewId,
          deleted_videos: deletedVideos,
          freed_bytes: freedBytes,
          error: errorText,
        }),
        reviewId,
      ),
    );
  }
  stmts.push(
    c.env.DB.prepare(
      `UPDATE Weak_Account_Reviews
       SET warehouse_cleanup_status = ?,
           deleted_videos_count = CASE WHEN ? = 'done' THEN ? ELSE deleted_videos_count END,
           cleanup_completed_at = COALESCE(?, cleanup_completed_at),
           updated_at = CURRENT_TIMESTAMP
       WHERE review_id = ? AND status = 'archived'
         AND warehouse_cleanup_status IN ('pending', 'failed')`,
    ).bind(nextStatus, nextStatus, deletedVideos, completedAt, reviewId),
  );
  const applied = await c.env.DB.batch(stmts);
  if (!applied[applied.length - 1]?.meta?.changes) {
    const current = await c.env.DB.prepare(
      "SELECT warehouse_cleanup_status, deleted_videos_count FROM Weak_Account_Reviews WHERE review_id = ? AND status = 'archived'",
    )
      .bind(reviewId)
      .first<{ warehouse_cleanup_status: string; deleted_videos_count: number }>();
    if (current?.warehouse_cleanup_status !== "done")
      return c.json({ ok: false, error: "cleanup_conflict" }, 409);
    return c.json({
      ok: true,
      review_id: reviewId,
      warehouse_cleanup_status: "done",
      deleted_videos_count: current.deleted_videos_count,
    });
  }
  return c.json({
    ok: true,
    review_id: reviewId,
    warehouse_cleanup_status: nextStatus,
    deleted_videos_count: deletedVideos,
  });
});

weakAccountsApi.post("/sync", async (c) => {
  const body = await c.req.json<any>().catch(() => ({}));
  const rawCandidates: any[] = Array.isArray(body?.candidates) ? body.candidates.slice(0, 500) : [];
  const shouldNotify = body?.notify !== false;
  const forceNotify = body?.force_notify === true;
  const rawBatch = Number(body?.batch_size ?? WEAK_ACCOUNT_BATCH_SIZE);
  const batchSize = Number.isFinite(rawBatch)
    ? Math.max(1, Math.min(10, Math.round(rawBatch)))
    : WEAK_ACCOUNT_BATCH_SIZE;

  // Two indexed scans joined in O(N + M) JS maps instead of an O(N * M) OR-join full scan on Accounts.
  const [linksRes, accountsRes] = await Promise.all([
    c.env.DB.prepare(
      `SELECT l.profile_url AS link_url, l.topic_name, cr.account_key AS route_account_key
       FROM Links l
       LEFT JOIN Catalog_Routes cr ON cr.profile_url = l.profile_url`,
    ).all<{ link_url: string; topic_name: string; route_account_key: string | null }>(),
    c.env.DB.prepare(
      `SELECT account_key, platform, handle, display_name, profile_url, monitoring_status
       FROM Accounts`,
    ).all<{
      account_key: string;
      platform: string | null;
      handle: string | null;
      display_name: string | null;
      profile_url: string | null;
      monitoring_status: string | null;
    }>(),
  ]);

  const accountByKey = new Map<string, (typeof accountsRes.results)[number]>();
  const accountByUrl = new Map<string, (typeof accountsRes.results)[number]>();
  for (const acc of accountsRes.results) {
    accountByKey.set(acc.account_key, acc);
    if (acc.profile_url) {
      accountByUrl.set(acc.profile_url, acc);
    }
  }

  const activeLinkRows: ActiveLinkRecord[] = linksRes.results.map((lr) => {
    const acc =
      (lr.route_account_key ? accountByKey.get(lr.route_account_key) : undefined) ||
      accountByUrl.get(lr.link_url) ||
      null;
    return {
      link_url: lr.link_url,
      topic_name: lr.topic_name,
      account_key: acc?.account_key ?? lr.route_account_key ?? null,
      account_platform: acc?.platform ?? null,
      account_handle: acc?.handle ?? null,
      account_display_name: acc?.display_name ?? null,
      monitoring_status: acc?.monitoring_status ?? null,
    };
  });

  const byNormUrl = new Map<string, ActiveLinkRecord | null>();
  for (const row of activeLinkRows) {
    const norm = normalizeUrlKey(row.link_url);
    if (norm) byNormUrl.set(norm, byNormUrl.has(norm) ? null : row);
  }

  type NormalizedCandidate = {
    link: ActiveLinkRecord;
    platform: WeakAccountPlatform;
    handle: string | null;
    display_name: string | null;
    aqs_score: number;
    tier: string;
    confidence: string;
    warehouse_videos: number;
    followers: number | null;
    med_likes: number | null;
    p2_consistency: number | null;
    pillars_json: string;
    flags_json: string;
    reason_summary: string;
    evidence_json: string;
  };

  const matchedByLinkUrl = new Map<string, NormalizedCandidate>();
  let unmatchedInactive = 0;

  for (const item of rawCandidates) {
    if (!item || typeof item !== "object") continue;
    const rawUrl = String(item.profile_url || "").trim();
    const rawPlat = String(item.platform || "")
      .trim()
      .toLowerCase();
    const plat: WeakAccountPlatform | null = ALLOWED_PLATFORMS.has(rawPlat as WeakAccountPlatform)
      ? (rawPlat as WeakAccountPlatform)
      : inferPlatformFromUrl(rawUrl);
    if (!plat) continue;

    const activeLink = byNormUrl.get(normalizeUrlKey(rawUrl));
    if (!activeLink || plat !== inferPlatformFromUrl(activeLink.link_url)) {
      unmatchedInactive += 1;
      continue;
    }

    const score = optionalFiniteNumber(item.aqs_score);
    if (score === null || score < 0 || score > 100) continue;
    const tier = String(item.tier || "D")
      .trim()
      .toUpperCase();
    if (!ALLOWED_TIERS.has(tier)) continue;
    const confidence = String(item.confidence || "medium")
      .trim()
      .slice(0, 32);
    const flags: string[] = Array.isArray(item.flags)
      ? Array.from(
          new Set<string>(
            item.flags
              .filter((f: unknown): f is string => typeof f === "string" && Boolean(f.trim()))
              .map((f: string) => f.trim().slice(0, 64)),
          ),
        ).slice(0, 12)
      : [];
    const pillarsObj = item.pillars && typeof item.pillars === "object" ? item.pillars : {};
    const evidenceObj = item.evidence && typeof item.evidence === "object" ? item.evidence : {};
    const normalized: NormalizedCandidate = {
      link: activeLink,
      platform: plat,
      handle:
        (typeof item.handle === "string" && item.handle.trim()
          ? item.handle.trim().replace(/^@+/, "").slice(0, 120)
          : null) ||
        (activeLink.account_handle ? activeLink.account_handle.replace(/^@+/, "") : null),
      display_name:
        (typeof item.display_name === "string" && item.display_name.trim()
          ? item.display_name.trim().slice(0, 200)
          : null) ||
        activeLink.account_display_name ||
        null,
      aqs_score: Math.round(score * 10) / 10,
      tier,
      confidence,
      warehouse_videos: optionalNonNegInt(item.warehouse_videos) ?? 0,
      followers: optionalNonNegInt(item.followers),
      med_likes: optionalNonNegInt(item.med_likes),
      p2_consistency: optionalFiniteNumber(item.p2_consistency),
      pillars_json: JSON.stringify(pillarsObj),
      flags_json: JSON.stringify(flags),
      reason_summary: String(item.reason_summary || formatFlagsVi(flags))
        .trim()
        .slice(0, 400),
      evidence_json: JSON.stringify(evidenceObj),
    };

    const existingMatched = matchedByLinkUrl.get(activeLink.link_url);
    if (!existingMatched || normalized.aqs_score < existingMatched.aqs_score) {
      matchedByLinkUrl.set(activeLink.link_url, normalized);
    }
  }

  const existingRows = (
    await c.env.DB.prepare("SELECT * FROM Weak_Account_Reviews").all<WeakAccountReviewRow>()
  ).results;
  const existingByUrl = new Map<string, WeakAccountReviewRow>(
    existingRows.map((row) => [row.profile_url, row]),
  );

  const nowMs = Date.now();
  const stmts: D1PreparedStatement[] = [];
  let queued = 0;
  let updated = 0;
  let snoozed = 0;
  let resolvedStale = 0;

  for (const [linkUrl, cand] of matchedByLinkUrl.entries()) {
    const existing = existingByUrl.get(linkUrl);
    if (existing) {
      const snoozeMs = existing.snooze_until ? Date.parse(existing.snooze_until) : NaN;
      const isActiveSnooze =
        existing.status === "kept" && Number.isFinite(snoozeMs) && snoozeMs > nowMs;

      if (isActiveSnooze) {
        stmts.push(
          c.env.DB.prepare(
            `UPDATE Weak_Account_Reviews
             SET account_key = COALESCE(?, account_key),
                 handle = COALESCE(?, handle),
                 display_name = COALESCE(?, display_name),
                 aqs_score = ?, tier = ?, confidence = ?,
                 warehouse_videos = ?, followers = ?, med_likes = ?, p2_consistency = ?,
                 pillars_json = ?, flags_json = ?, reason_summary = ?, evidence_json = ?,
                 updated_at = CURRENT_TIMESTAMP
             WHERE review_id = ?`,
          ).bind(
            cand.link.account_key,
            cand.handle,
            cand.display_name,
            cand.aqs_score,
            cand.tier,
            cand.confidence,
            cand.warehouse_videos,
            cand.followers,
            cand.med_likes,
            cand.p2_consistency,
            cand.pillars_json,
            cand.flags_json,
            cand.reason_summary,
            cand.evidence_json,
            existing.review_id,
          ),
        );
        snoozed += 1;
      } else if (existing.status === "pending") {
        stmts.push(
          c.env.DB.prepare(
            `UPDATE Weak_Account_Reviews
             SET account_key = COALESCE(?, account_key),
                 handle = COALESCE(?, handle),
                 display_name = COALESCE(?, display_name),
                 aqs_score = ?, tier = ?, confidence = ?,
                 warehouse_videos = ?, followers = ?, med_likes = ?, p2_consistency = ?,
                 pillars_json = ?, flags_json = ?, reason_summary = ?, evidence_json = ?,
                 updated_at = CURRENT_TIMESTAMP
             WHERE review_id = ?`,
          ).bind(
            cand.link.account_key,
            cand.handle,
            cand.display_name,
            cand.aqs_score,
            cand.tier,
            cand.confidence,
            cand.warehouse_videos,
            cand.followers,
            cand.med_likes,
            cand.p2_consistency,
            cand.pillars_json,
            cand.flags_json,
            cand.reason_summary,
            cand.evidence_json,
            existing.review_id,
          ),
        );
        updated += 1;
      } else {
        // Re-open expired snooze or re-monitored account into pending review.
        stmts.push(
          c.env.DB.prepare(
            `UPDATE Weak_Account_Reviews
             SET account_key = COALESCE(?, account_key),
                 platform = ?, handle = COALESCE(?, handle), display_name = COALESCE(?, display_name),
                 status = 'pending',
                 aqs_score = ?, tier = ?, confidence = ?,
                 warehouse_videos = ?, followers = ?, med_likes = ?, p2_consistency = ?,
                 pillars_json = ?, flags_json = ?, reason_summary = ?, evidence_json = ?,
                 notification_status = 'pending',
                 telegram_chat_id = NULL, telegram_message_id = NULL, notified_at = NULL,
                 reviewer_id = NULL, decision_at = NULL, snooze_until = NULL,
                 warehouse_cleanup_status = 'none', deleted_videos_count = 0, cleanup_completed_at = NULL,
                 updated_at = CURRENT_TIMESTAMP
             WHERE review_id = ?`,
          ).bind(
            cand.link.account_key,
            cand.platform,
            cand.handle,
            cand.display_name,
            cand.aqs_score,
            cand.tier,
            cand.confidence,
            cand.warehouse_videos,
            cand.followers,
            cand.med_likes,
            cand.p2_consistency,
            cand.pillars_json,
            cand.flags_json,
            cand.reason_summary,
            cand.evidence_json,
            existing.review_id,
          ),
        );
        queued += 1;
      }
    } else {
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO Weak_Account_Reviews (
             review_id, profile_url, account_key, platform, handle, display_name,
             status, aqs_score, tier, confidence,
             warehouse_videos, followers, med_likes, p2_consistency,
             pillars_json, flags_json, reason_summary, evidence_json,
             notification_status
           ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        ).bind(
          shortId(),
          linkUrl,
          cand.link.account_key,
          cand.platform,
          cand.handle,
          cand.display_name,
          cand.aqs_score,
          cand.tier,
          cand.confidence,
          cand.warehouse_videos,
          cand.followers,
          cand.med_likes,
          cand.p2_consistency,
          cand.pillars_json,
          cand.flags_json,
          cand.reason_summary,
          cand.evidence_json,
        ),
      );
      queued += 1;
    }
  }

  // Clean up pending weak reviews for accounts that improved or are no longer in Links.
  for (const row of existingRows) {
    if (row.status === "pending" && !matchedByLinkUrl.has(row.profile_url)) {
      stmts.push(
        c.env.DB.prepare(
          "DELETE FROM Weak_Account_Reviews WHERE review_id = ? AND status = 'pending'",
        ).bind(row.review_id),
      );
      resolvedStale += 1;
    }
  }

  for (let i = 0; i < stmts.length; i += 50) {
    await c.env.DB.batch(stmts.slice(i, i + 50));
  }

  const counts = await loadWeakCounts(c.env);
  let notifiedCount = 0;
  let notifySkippedReason: string | null = null;

  if (shouldNotify && c.env.BOT_TOKEN && c.env.ADMIN_USER_ID) {
    if (counts.unnotified === 0) {
      notifySkippedReason = "no_unnotified_pending";
    } else {
      let cooldownActive = false;
      if (!forceNotify) {
        const lastRow = await c.env.DB.prepare(
          "SELECT MAX(notified_at) AS last_notified FROM Weak_Account_Reviews WHERE notified_at IS NOT NULL",
        ).first<{ last_notified: string | null }>();
        const lastMs = lastRow?.last_notified ? Date.parse(lastRow.last_notified) : NaN;
        if (Number.isFinite(lastMs) && nowMs - lastMs < WEAK_ACCOUNT_AUTO_NOTIFY_COOLDOWN_MS) {
          cooldownActive = true;
        }
      }
      if (cooldownActive) {
        notifySkippedReason = "notify_cooldown";
      } else {
        try {
          const sentRes = await sendWeakAccountBatchToTelegram(c.env, c.env.ADMIN_USER_ID, {
            limit: batchSize,
            onlyUnnotified: true,
            headingPrefix: "🧹 [Rà soát định kỳ] ",
          });
          notifiedCount = sentRes.count;
        } catch (err) {
          console.error("weak_account_notify_failed", err);
          notifySkippedReason = "telegram_send_failed";
        }
      }
    }
  } else if (!shouldNotify) {
    notifySkippedReason = "notify_disabled";
  }

  const finalCounts = notifiedCount > 0 ? await loadWeakCounts(c.env) : counts;

  return c.json({
    ok: true,
    matched_active: matchedByLinkUrl.size,
    queued,
    updated,
    snoozed,
    unmatched_inactive: unmatchedInactive,
    resolved_stale: resolvedStale,
    counts: finalCounts,
    notified_count: notifiedCount,
    notify_skipped_reason: notifySkippedReason,
  });
});
