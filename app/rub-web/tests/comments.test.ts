import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { buildAccountSessionSetCookie, type AuthAccountConfig } from "../server/auth.js";
import {
  deriveUnlinkedOnlyDictUserId,
  ONLYDICT_PROVIDER,
  RecoStore,
} from "../server/reco-store.js";
import { createServer } from "../server/server.js";
import { WarehouseStore } from "../server/warehouse.js";
import {
  createVideoCommentResponseSchema,
  deleteVideoCommentResponseSchema,
  toggleCommentLikeResponseSchema,
  updateVideoCommentResponseSchema,
  type VideoComment,
  type VideoCommentThread,
  videoCommentsResponseSchema,
  type WarehouseVideo,
} from "../shared/contracts.js";
import { VideoCard } from "../src/components/video-card.js";
import { VideoCommentsDrawer } from "../src/components/video-comments-drawer.js";
import {
  formatCommentRelativeTimeVi,
  insertCommentIntoThreads,
  mergeCommentPages,
  removeCommentFromThreads,
  setCommentLikeInThreads,
  updateCommentInThreads,
} from "../src/lib/comments.js";
import { SubtitleSettingsProvider } from "../src/lib/subtitle-settings-context.js";

const tempDirs: string[] = [];

const ACCOUNTS: AuthAccountConfig[] = [
  {
    userId: "owner",
    token: "owner-secret-token-comments-test",
    displayName: "Anh Đức",
    description: "Main account",
  },
  {
    userId: "guest",
    token: "guest-secret-token-comments-test",
    displayName: "Bạn Thử",
    description: "Secondary account",
  },
];

function createWarehouseFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-comments-test-"));
  tempDirs.push(dir);
  const warehouseDir = path.join(dir, "warehouse");
  fs.mkdirSync(warehouseDir, { recursive: true });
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
  `);

  const writeFile = (rel: string, content: Buffer | string) => {
    const full = path.join(warehouseDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return Buffer.byteLength(content);
  };

  const now = "2026-12-17T08:00:00.000Z";
  const v1Rel = "videos/tiktok/111/media/video.mp4";
  const v1Size = writeFile(v1Rel, Buffer.from("VIDEO_1_PAYLOAD"));
  const v2Rel = "videos/douyin/222/media/video.mp4";
  const v2Size = writeFile(v2Rel, Buffer.from("VIDEO_2_PAYLOAD"));

  const insertVideo = db.prepare(`
    INSERT INTO videos (
      video_key, platform, post_id, bundle_relpath, account_handle, post_url, title,
      has_video, has_transcript, duration_sec, width, height, video_codec, audio_type,
      content_format, primary_topic, labels_json, video_language, quality_grade,
      quality_score, selection_score, views, likes, saves, comments, published_at,
      ingested_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, 1080, 1920, 'h264', 'speech', 'short', ?, '[]', ?, 'A', 9.0, 90.0, 1000, 100, 20, 999, ?, ?, ?)
  `);
  insertVideo.run(
    "tiktok:111",
    "tiktok",
    "111",
    "videos/tiktok/111",
    "alice_en",
    "https://www.tiktok.com/@alice_en/video/111",
    "English shadowing drill",
    45,
    "language-learning",
    "en",
    now,
    now,
    now,
  );
  insertVideo.run(
    "douyin:222",
    "douyin",
    "222",
    "videos/douyin/222",
    "xiaoming",
    "https://www.douyin.com/video/222",
    "Học tiếng Trung giao tiếp",
    62,
    "language-learning",
    "zh",
    now,
    now,
    now,
  );

  const insertAsset = db.prepare(`
    INSERT INTO assets (asset_id, video_key, role, relpath, sha256, size_bytes, media_type, verified_at)
    VALUES (?, ?, 'video', ?, ?, ?, 'video/mp4', ?)
  `);
  insertAsset.run("a1", "tiktok:111", v1Rel, "11111111111111111111111111111111", v1Size, now);
  insertAsset.run("a2", "douyin:222", v2Rel, "22222222222222222222222222222222", v2Size, now);
  db.close();
  return warehouseDir;
}

async function createTestApp() {
  const warehouseDir = createWarehouseFixture();
  const store = new WarehouseStore({ warehouseDir });
  const recoStore = new RecoStore(":memory:");
  recoStore.createProfile("owner", "Anh Đức", "Main");
  recoStore.createProfile("guest", "Bạn Thử", "Guest");
  const app = await createServer({
    store,
    recoStore,
    learningStore: null,
    accounts: ACCOUNTS,
    publicAppUrl: "https://rub.onlydict.com",
    ssoMode: "off",
    bypassLoopbackAuth: true,
  });
  const ownerCookie = buildAccountSessionSetCookie(ACCOUNTS[0]!, true).split(";")[0]!;
  const guestCookie = buildAccountSessionSetCookie(ACCOUNTS[1]!, true).split(";")[0]!;
  return { app, store, recoStore, ownerCookie, guestCookie };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Rub video comments API & AI triage", () => {
  it("supports create, 1-level TikTok replies, pagination, edit, like, and cascading delete", async () => {
    const { app, ownerCookie } = await createTestApp();
    const remoteHeaders = {
      host: "rub.onlydict.com",
      origin: "https://rub.onlydict.com",
      cookie: ownerCookie,
      "x-forwarded-for": "203.0.113.10",
    };

    try {
      // Rejects blank body and unknown video
      const blankRes = await app.inject({
        method: "POST",
        url: "/api/v1/videos/tiktok/111/comments",
        headers: remoteHeaders,
        payload: { body: "   " },
      });
      expect(blankRes.statusCode).toBe(400);

      const missingRes = await app.inject({
        method: "POST",
        url: "/api/v1/videos/tiktok/999999/comments",
        headers: remoteHeaders,
        payload: { body: "Video không tồn tại" },
      });
      expect(missingRes.statusCode).toBe(404);

      // Create two root comments
      const c1Res = await app.inject({
        method: "POST",
        url: "/api/v1/videos/tiktok/111/comments",
        headers: remoteHeaders,
        payload: {
          body: "  Phụ đề giây 12 dịch hơi cứng, sửa tự nhiên hơn nhé AI  ",
          videoTimeSec: 12.4,
          source: "feed",
        },
      });
      expect(c1Res.statusCode).toBe(201);
      const c1 = createVideoCommentResponseSchema.parse(c1Res.json());
      expect(c1.comment.body).toBe("Phụ đề giây 12 dịch hơi cứng, sửa tự nhiên hơn nhé AI");
      expect(c1.comment.videoTimeSec).toBe(12.4);
      expect(c1.comment.authorRole).toBe("user");
      expect(c1.comment.canEdit).toBe(true);
      expect(c1.comment.canDelete).toBe(true);
      expect(c1.comment.aiStatus).toBe("open");
      expect(c1.totalCount).toBe(1);
      expect(c1.rootCount).toBe(1);

      const c2Res = await app.inject({
        method: "POST",
        url: "/api/v1/videos/tiktok/111/comments",
        headers: remoteHeaders,
        payload: { body: "Âm lượng đoạn intro hơi nhỏ", source: "creator" },
      });
      expect(c2Res.statusCode).toBe(201);
      const c2 = createVideoCommentResponseSchema.parse(c2Res.json());
      expect(c2.totalCount).toBe(2);
      expect(c2.rootCount).toBe(2);

      // Reply to c1 (root) and reply to that reply (must flatten to c1 with replyToDisplayName)
      const r1Res = await app.inject({
        method: "POST",
        url: "/api/v1/videos/tiktok/111/comments",
        headers: remoteHeaders,
        payload: { body: "Cụ thể là câu thứ 3", parentId: c1.comment.id },
      });
      expect(r1Res.statusCode).toBe(201);
      const r1 = createVideoCommentResponseSchema.parse(r1Res.json());
      expect(r1.comment.parentId).toBe(c1.comment.id);
      expect(r1.totalCount).toBe(3);
      expect(r1.rootCount).toBe(2);

      const r2Res = await app.inject({
        method: "POST",
        url: "/api/v1/videos/tiktok/111/comments",
        headers: remoteHeaders,
        payload: { body: "Giữ nghĩa thân mật hơn", parentId: r1.comment.id },
      });
      expect(r2Res.statusCode).toBe(201);
      const r2 = createVideoCommentResponseSchema.parse(r2Res.json());
      expect(r2.comment.parentId).toBe(c1.comment.id);
      expect(r2.comment.replyToDisplayName).toBe("Anh Đức");
      expect(r2.totalCount).toBe(4);
      expect(r2.rootCount).toBe(2);

      // Rejects replying across videos
      const crossVideoRes = await app.inject({
        method: "POST",
        url: "/api/v1/videos/douyin/222/comments",
        headers: remoteHeaders,
        payload: { body: "Nhầm video", parentId: c1.comment.id },
      });
      expect(crossVideoRes.statusCode).toBe(404);

      // List pagination (limit=1 returns newest first: c2, then cursor=1 returns c1 with replies oldest-first)
      const page1Res = await app.inject({
        method: "GET",
        url: "/api/v1/videos/tiktok/111/comments?limit=1",
        headers: { host: "rub.onlydict.com", cookie: ownerCookie },
      });
      expect(page1Res.statusCode).toBe(200);
      const page1 = videoCommentsResponseSchema.parse(page1Res.json());
      expect(page1.totalCount).toBe(4);
      expect(page1.rootCount).toBe(2);
      expect(page1.items.map((item) => item.id)).toEqual([c2.comment.id]);
      expect(page1.nextCursor).toBe(1);

      const page2Res = await app.inject({
        method: "GET",
        url: "/api/v1/videos/tiktok/111/comments?cursor=1&limit=10",
        headers: { host: "rub.onlydict.com", cookie: ownerCookie },
      });
      expect(page2Res.statusCode).toBe(200);
      const page2 = videoCommentsResponseSchema.parse(page2Res.json());
      expect(page2.items.map((item) => item.id)).toEqual([c1.comment.id]);
      expect(page2.items[0]!.replies.map((reply) => reply.id)).toEqual([
        r1.comment.id,
        r2.comment.id,
      ]);
      expect(page2.nextCursor).toBeNull();

      // interactions/state reflects commentCounts including replies
      const stateRes = await app.inject({
        method: "GET",
        url: "/api/v1/interactions/state",
        headers: { host: "rub.onlydict.com", cookie: ownerCookie },
      });
      expect(stateRes.statusCode).toBe(200);
      expect(stateRes.json().commentCounts).toEqual({ "tiktok:111": 4 });

      // Like & idempotent unlike
      const likeRes = await app.inject({
        method: "POST",
        url: `/api/v1/comments/${c1.comment.id}/like`,
        headers: remoteHeaders,
        payload: { value: true },
      });
      expect(likeRes.statusCode).toBe(200);
      expect(toggleCommentLikeResponseSchema.parse(likeRes.json())).toMatchObject({
        ok: true,
        liked: true,
        likeCount: 1,
      });

      const likeDupRes = await app.inject({
        method: "POST",
        url: `/api/v1/comments/${c1.comment.id}/like`,
        headers: remoteHeaders,
        payload: { value: true },
      });
      expect(toggleCommentLikeResponseSchema.parse(likeDupRes.json()).likeCount).toBe(1);

      const unlikeRes = await app.inject({
        method: "POST",
        url: `/api/v1/comments/${c1.comment.id}/like`,
        headers: remoteHeaders,
        payload: { value: false },
      });
      expect(toggleCommentLikeResponseSchema.parse(unlikeRes.json())).toMatchObject({
        ok: true,
        liked: false,
        likeCount: 0,
      });

      // Edit comment
      const editRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/comments/${c2.comment.id}`,
        headers: remoteHeaders,
        payload: { body: "Âm lượng đoạn intro và outro đều hơi nhỏ" },
      });
      expect(editRes.statusCode).toBe(200);
      const edited = updateVideoCommentResponseSchema.parse(editRes.json());
      expect(edited.comment.body).toBe("Âm lượng đoạn intro và outro đều hơi nhỏ");

      // Delete root comment c1 cascades r1 and r2
      const delRes = await app.inject({
        method: "DELETE",
        url: `/api/v1/comments/${c1.comment.id}`,
        headers: remoteHeaders,
      });
      expect(delRes.statusCode).toBe(200);
      const deleted = deleteVideoCommentResponseSchema.parse(delRes.json());
      expect(deleted.deletedCount).toBe(3);
      expect(deleted.totalCount).toBe(1);
      expect(deleted.rootCount).toBe(1);
    } finally {
      await app.close();
    }
  });

  it("isolates comments per user and enforces CSRF on mutating endpoints", async () => {
    const { app, ownerCookie, guestCookie } = await createTestApp();
    try {
      const createRes = await app.inject({
        method: "POST",
        url: "/api/v1/videos/tiktok/111/comments",
        headers: {
          host: "rub.onlydict.com",
          origin: "https://rub.onlydict.com",
          cookie: ownerCookie,
        },
        payload: { body: "Ghi chú riêng của chủ tài khoản" },
      });
      expect(createRes.statusCode).toBe(201);
      const commentId = createRes.json().comment.id as string;

      // Cross-origin blocked on POST / PATCH / DELETE
      for (const req of [
        { method: "POST" as const, url: "/api/v1/videos/tiktok/111/comments", payload: { body: "x" } },
        { method: "PATCH" as const, url: `/api/v1/comments/${commentId}`, payload: { body: "x" } },
        { method: "DELETE" as const, url: `/api/v1/comments/${commentId}` },
      ]) {
        const csrfRes = await app.inject({
          ...req,
          headers: {
            host: "rub.onlydict.com",
            origin: "https://evil.example",
            cookie: ownerCookie,
          },
        });
        expect(csrfRes.statusCode).toBe(403);
      }

      // Guest cannot see, edit, delete, like, or reply to owner's comment
      const guestList = await app.inject({
        method: "GET",
        url: "/api/v1/videos/tiktok/111/comments",
        headers: { host: "rub.onlydict.com", cookie: guestCookie },
      });
      expect(guestList.statusCode).toBe(200);
      expect(guestList.json().items).toHaveLength(0);
      expect(guestList.json().totalCount).toBe(0);

      const guestState = await app.inject({
        method: "GET",
        url: "/api/v1/interactions/state",
        headers: { host: "rub.onlydict.com", cookie: guestCookie },
      });
      expect(guestState.json().commentCounts).toEqual({});

      const guestHeaders = {
        host: "rub.onlydict.com",
        origin: "https://rub.onlydict.com",
        cookie: guestCookie,
      };
      expect(
        (
          await app.inject({
            method: "PATCH",
            url: `/api/v1/comments/${commentId}`,
            headers: guestHeaders,
            payload: { body: "hacked" },
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: `/api/v1/comments/${commentId}`,
            headers: guestHeaders,
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/comments/${commentId}/like`,
            headers: guestHeaders,
            payload: { value: true },
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/v1/videos/tiktok/111/comments",
            headers: guestHeaders,
            payload: { body: "reply", parentId: commentId },
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("exposes loopback-only AI read/triage endpoints and locks AI replies from viewer edits", async () => {
    const { app, ownerCookie } = await createTestApp();
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/videos/douyin/222/comments",
        headers: {
          host: "rub.onlydict.com",
          origin: "https://rub.onlydict.com",
          cookie: ownerCookie,
        },
        payload: { body: "Thêm pinyin chuẩn hơn cho video này", videoTimeSec: 5 },
      });
      expect(created.statusCode).toBe(201);
      const commentId = created.json().comment.id as string;

      // Remote/proxied requests rejected
      const blocked = await app.inject({
        method: "GET",
        url: "/api/internal/reco/comments",
        headers: {
          host: "rub.onlydict.com",
          "cf-ray": "abc123",
          cookie: ownerCookie,
        },
      });
      expect(blocked.statusCode).toBe(403);

      // Loopback reads enriched video metadata
      const listRes = await app.inject({
        method: "GET",
        url: "/api/internal/reco/comments?status=open&q=pinyin",
        headers: { host: "127.0.0.1:3220" },
      });
      expect(listRes.statusCode).toBe(200);
      const payload = listRes.json();
      expect(payload.openCount).toBe(1);
      expect(payload.resolvedCount).toBe(0);
      expect(payload.items).toHaveLength(1);
      expect(payload.items[0].video.title).toBe("Học tiếng Trung giao tiếp");
      expect(payload.items[0].video.videoLanguage).toBe("zh");

      // Loopback resolves comment and posts an AI reply
      const triageRes = await app.inject({
        method: "PATCH",
        url: `/api/internal/reco/comments/${commentId}`,
        headers: { host: "127.0.0.1:3220" },
        payload: {
          aiStatus: "resolved",
          aiNote: "Updated subtitle_translate pinyin rule",
          pinned: true,
          replyBody: "Đã cập nhật pinyin cho video này rồi nhé!",
        },
      });
      expect(triageRes.statusCode).toBe(200);
      const triage = triageRes.json();
      expect(triage.comment.aiStatus).toBe("resolved");
      expect(triage.comment.pinned).toBe(true);
      expect(triage.reply.authorRole).toBe("ai");
      expect(triage.reply.parentId).toBe(commentId);

      // Owner sees AI reply inside thread, cannot edit or delete AI reply
      const threadRes = await app.inject({
        method: "GET",
        url: "/api/v1/videos/douyin/222/comments",
        headers: { host: "rub.onlydict.com", cookie: ownerCookie },
      });
      const thread = videoCommentsResponseSchema.parse(threadRes.json());
      expect(thread.totalCount).toBe(2);
      expect(thread.items[0]!.aiStatus).toBe("resolved");
      const aiReply = thread.items[0]!.replies[0]!;
      expect(aiReply.authorRole).toBe("ai");
      expect(aiReply.canEdit).toBe(false);
      expect(aiReply.canDelete).toBe(false);

      const editAiRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/comments/${aiReply.id}`,
        headers: {
          host: "rub.onlydict.com",
          origin: "https://rub.onlydict.com",
          cookie: ownerCookie,
        },
        payload: { body: "nope" },
      });
      expect(editAiRes.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("preserves comments on reco reset, deletes on account deletion, and blocks wiping non-empty od_* on link", () => {
    const recoStore = new RecoStore(":memory:");
    recoStore.createProfile("owner", "Anh Đức", "Main");
    const created = recoStore.createVideoComment({
      userId: "owner",
      videoKey: "tiktok:111",
      body: "Giữ comment khi reset reco",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    recoStore.resetProfile("owner");
    expect(recoStore.getCommentCounts("owner")).toEqual({ "tiktok:111": 1 });

    recoStore.deleteUserAccountData("owner");
    expect(recoStore.getCommentCounts("owner")).toEqual({});

    const tempSubject = "onlydict-sub-comment-guard";
    const tempUserId = deriveUnlinkedOnlyDictUserId(tempSubject);
    recoStore.createProfile(tempUserId, "Temp User", "");
    recoStore.createVideoComment({
      userId: tempUserId,
      videoKey: "tiktok:111",
      body: "Comment trên profile tạm",
    });
    const linkRes = recoStore.linkExternalIdentityAtomic({
      provider: ONLYDICT_PROVIDER,
      subjectId: tempSubject,
      canonicalUserId: "owner",
      externalEmail: "temp@example.com",
      externalName: "Temp User",
    });
    expect(linkRes.ok).toBe(false);
    if (!linkRes.ok) {
      expect(linkRes.code).toBe("PROFILE_NOT_EMPTY");
    }
    recoStore.close();
  });
});

const SAMPLE_VIDEO: WarehouseVideo = {
  key: "tiktok:111",
  platform: "tiktok",
  postId: "111",
  mediaKind: "video",
  orientation: "portrait",
  width: 1080,
  height: 1920,
  durationSec: 45,
  title: "English shadowing drill",
  creator: "alice_en",
  creatorId: "tiktok:alice_en",
  accountHandle: "alice_en",
  profileUrl: null,
  postUrl: "https://www.tiktok.com/@alice_en/video/111",
  primaryTopic: "language-learning",
  primaryTopicLabel: "Học ngôn ngữ",
  bigTopic: "education",
  bigTopicLabel: "Giáo dục",
  labels: [],
  videoLanguage: "en",
  qualityGrade: "A",
  qualityScore: 9,
  selectionScore: 90,
  views: 1000,
  likes: 100,
  saves: 20,
  comments: 999,
  summaryVi: null,
  publishedAt: "2026-12-17T08:00:00.000Z",
  ingestedAt: "2026-12-17T08:00:00.000Z",
  videoCodec: "h264",
  hasPoster: false,
  hasTranscript: true,
  videoUrl: "/api/v1/media/tiktok/111/video",
  posterUrl: null,
  audioUrl: null,
  slides: [],
  slideCount: 0,
  hasLivePhoto: false,
  subtitles: [],
};

function makeComment(overrides: Partial<VideoComment> = {}): VideoComment {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    videoKey: "tiktok:111",
    parentId: null,
    replyToDisplayName: null,
    userId: "owner",
    authorDisplayName: "Anh Đức",
    authorRole: "user",
    body: "Phụ đề câu này dịch gọn lại chút nhé",
    videoTimeSec: 12,
    likeCount: 0,
    liked: false,
    pinned: false,
    aiStatus: "open",
    createdAt: "2026-12-17T08:00:00.000Z",
    updatedAt: "2026-12-17T08:00:00.000Z",
    canEdit: true,
    canDelete: true,
    ...overrides,
  };
}

describe("Rub comment helpers & TikTok UI rendering", () => {
  it("formats TikTok-style compact Vietnamese relative times", () => {
    const now = Date.parse("2026-12-17T10:00:00.000Z");
    expect(formatCommentRelativeTimeVi("2026-12-17T09:59:30.000Z", now)).toBe("vừa xong");
    expect(formatCommentRelativeTimeVi("2026-12-17T09:45:00.000Z", now)).toBe("15 phút");
    expect(formatCommentRelativeTimeVi("2026-12-17T07:00:00.000Z", now)).toBe("3 giờ");
    expect(formatCommentRelativeTimeVi("2026-12-15T10:00:00.000Z", now)).toBe("2 ngày");
    expect(formatCommentRelativeTimeVi("2026-11-05T10:00:00.000Z", now)).toBe("05-11");
    expect(formatCommentRelativeTimeVi("2025-11-05T10:00:00.000Z", now)).toBe("05-11-2025");
  });

  it("mutates thread lists immutably while keeping pinned comments at the top", () => {
    const pinned: VideoCommentThread = {
      ...makeComment({ id: "00000000-0000-4000-8000-000000000001", pinned: true }),
      replies: [],
    };
    const fresh = makeComment({ id: "00000000-0000-4000-8000-000000000002", body: "Mới" });
    const reply = makeComment({
      id: "00000000-0000-4000-8000-000000000003",
      parentId: fresh.id,
      body: "Trả lời",
    });

    let threads = insertCommentIntoThreads([pinned], fresh);
    expect(threads.map((t) => t.id)).toEqual([pinned.id, fresh.id]);

    threads = insertCommentIntoThreads(threads, reply);
    expect(threads[1]!.replies.map((r) => r.id)).toEqual([reply.id]);

    threads = setCommentLikeInThreads(threads, reply.id, true, 1);
    expect(threads[1]!.replies[0]!.liked).toBe(true);
    expect(threads[1]!.replies[0]!.likeCount).toBe(1);

    threads = updateCommentInThreads(threads, { ...fresh, body: "Đã sửa" });
    expect(threads[1]!.body).toBe("Đã sửa");

    threads = mergeCommentPages(threads, [pinned]);
    expect(threads).toHaveLength(2);

    threads = removeCommentFromThreads(threads, fresh.id);
    expect(threads.map((t) => t.id)).toEqual([pinned.id]);
  });

  it("renders TikTok comment button between Like and Save on VideoCard with local count", () => {
    const html = renderToStaticMarkup(
      createElement(
        SubtitleSettingsProvider,
        { userId: "owner" },
        createElement(VideoCard, {
          video: SAMPLE_VIDEO,
          active: true,
          preloadMode: "none",
          muted: false,
          onMutedChange: () => undefined,
          captionsEnabled: false,
          onCaptionsChange: () => undefined,
          playbackRate: 1,
          onPlaybackRateChange: () => undefined,
          autoNext: false,
          onAutoNextChange: () => undefined,
          cleanView: false,
          onCleanViewChange: () => undefined,
          liked: false,
          onToggleLike: () => undefined,
          saved: false,
          onToggleSave: () => undefined,
          commentCount: 3,
          commentsOpen: true,
          onComments: () => undefined,
          index: 0,
          onDetails: () => undefined,
        }),
      ),
    );
    const likePos = html.indexOf("rail-like");
    const commentPos = html.indexOf("rail-comment");
    const savePos = html.indexOf("rail-save");
    expect(likePos).toBeGreaterThan(-1);
    expect(commentPos).toBeGreaterThan(likePos);
    expect(savePos).toBeGreaterThan(commentPos);
    expect(html).toContain("has-comments is-active");
    expect(html).toContain('aria-label="Mở bình luận (3 bình luận)"');
    expect(html).not.toContain(">999<");
  });

  it("renders TikTok comment drawer empty state and threaded comments with collapsed replies", () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(VideoCommentsDrawer, {
        video: SAMPLE_VIDEO,
        source: "feed",
        initialThreads: [],
        currentUserDisplayName: "Anh Đức",
        onClose: () => undefined,
        disablePortal: true,
      }),
    );
    expect(emptyHtml).toContain("Chưa có bình luận nào");
    expect(emptyHtml).toContain("Thêm bình luận...");
    expect(emptyHtml).toContain("rub-comments-emoji-bar");

    const thread: VideoCommentThread = {
      ...makeComment({ aiStatus: "resolved" }),
      replies: [
        makeComment({
          id: "22222222-2222-4222-8222-222222222222",
          parentId: "11111111-1111-4111-8111-111111111111",
          authorRole: "ai",
          authorDisplayName: "Rub AI",
          body: "Đã sửa xong!",
          canEdit: false,
          canDelete: false,
        }),
      ],
    };
    const populatedHtml = renderToStaticMarkup(
      createElement(VideoCommentsDrawer, {
        video: SAMPLE_VIDEO,
        source: "feed",
        initialThreads: [thread],
        currentUserDisplayName: "Anh Đức",
        onClose: () => undefined,
        disablePortal: true,
      }),
    );
    expect(populatedHtml).toContain("2 bình luận");
    expect(populatedHtml).toContain("Đã xử lý");
    expect(populatedHtml).toContain("Xem 1 câu trả lời");
    expect(populatedHtml).not.toContain("Đã sửa xong!");
  });

  it("suppresses the global cyan focus-visible outline inside the pill comment input", () => {
    const commentsCss = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/styles/comments.css"),
      "utf8",
    );
    expect(commentsCss).toMatch(/\.rub-comments-input:focus-visible\s*\{[^}]*outline:\s*none;/);
  });
});
