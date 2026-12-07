import fs from "node:fs";
import path from "node:path";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import {
  detailsEventRequestSchema,
  feedNextRequestSchema,
  feedQuerySchema,
  interactionToggleRequestSchema,
  platformSchema,
  postIdSchema,
  userIdSchema,
  watchEventRequestSchema,
} from "../shared/contracts.js";
import {
  buildClearSessionCookie,
  buildSessionSetCookie,
  constantTimeEqual,
  isAuthorizedRequest,
  isDirectLoopbackRequest,
  isRequestSecure,
  isSameOriginMutation,
} from "./auth.js";
import {
  convertSrtToVtt,
  mediaContentType,
  parseByteRange,
  resolveWarehouseFileAsync,
} from "./media.js";
import {
  computeWatchReward,
  extractVideoFeatures,
  RecommendationEngine,
} from "./reco.js";
import { RecoStore } from "./reco-store.js";
import type { WarehouseStore } from "./warehouse.js";

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join("; ");

export interface CreateServerOptions {
  store: WarehouseStore;
  recoStore?: RecoStore;
  resolveUserId?: (req: FastifyRequest) => string | null;
  staticDir?: string;
  logger?: boolean;
  accessToken?: string;
  publicAppUrl?: string;
  bypassLoopbackAuth?: boolean;
}

export async function createServer(options: CreateServerOptions): Promise<FastifyInstance> {
  const ownsRecoStore = !options.recoStore;
  const recoStore = options.recoStore ?? new RecoStore(":memory:");
  const recoEngine = new RecommendationEngine(recoStore);
  const accessToken = (options.accessToken ?? "").trim();
  const authEnabled = accessToken.length > 0;
  const bypassLoopbackAuth = options.bypassLoopbackAuth ?? true;
  const publicAppUrl = (options.publicAppUrl ?? process.env.PUBLIC_APP_URL ?? "").trim() || undefined;
  const mediaCacheControl = authEnabled ? "private, max-age=86400" : "public, max-age=86400";

  const app = Fastify({
    logger: options.logger ? { level: "warn" } : false,
    trustProxy: true,
    bodyLimit: 65536,
  });

  if (ownsRecoStore) {
    app.addHook("onClose", async () => {
      recoStore.close();
    });
  }

  // Allow sendBeacon JSON payloads sent with text/plain content type
  app.addContentTypeParser("text/plain", { parseAs: "string" }, (_req, body, done) => {
    try {
      const trimmed = typeof body === "string" ? body.trim() : "";
      done(null, trimmed ? JSON.parse(trimmed) : {});
    } catch {
      done(null, {});
    }
  });

  const resolveViewerId = (req: FastifyRequest): string => {
    const external = options.resolveUserId?.(req)?.trim();
    if (external && userIdSchema.safeParse(external).success) {
      recoStore.ensureProfile(external);
      return external;
    }
    return recoStore.getActiveDefaultUserId();
  };

  await app.register(rateLimit, {
    max: 600,
    timeWindow: "1 minute",
  });

  const fail = (code: string, message: string) => ({ error: { code, message } });

  app.addHook("onRequest", async (req, reply) => {
    reply
      .header("X-Content-Type-Options", "nosniff")
      .header("X-Frame-Options", "DENY")
      .header("Referrer-Policy", "strict-origin-when-cross-origin")
      .header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
      .header("Content-Security-Policy", CONTENT_SECURITY_POLICY);

    const pathname = req.url.split("?", 1)[0] ?? req.url;
    const isMutating =
      req.method === "POST" ||
      req.method === "PUT" ||
      req.method === "PATCH" ||
      req.method === "DELETE";

    if (isMutating && (pathname.startsWith("/api/v1/") || pathname.startsWith("/api/auth/"))) {
      if (!isSameOriginMutation(req, publicAppUrl)) {
        reply.header("Cache-Control", "no-store");
        return reply
          .code(403)
          .send(fail("FORBIDDEN_ORIGIN", "Yêu cầu từ nguồn không hợp lệ."));
      }
    }

    if (authEnabled && pathname.startsWith("/api/v1/")) {
      if (!isAuthorizedRequest(req, accessToken, bypassLoopbackAuth)) {
        reply.header("Cache-Control", "no-store");
        return reply
          .code(401)
          .send(fail("UNAUTHORIZED", "Vui lòng đăng nhập để truy cập kho video."));
      }
    }
  });

  app.setErrorHandler((error, request, reply) => {
    const status =
      error &&
      typeof error === "object" &&
      "statusCode" in error &&
      typeof error.statusCode === "number"
        ? error.statusCode
        : 503;
    request.log.error({ requestId: request.id, status }, "Request failed");
    if (status === 429) {
      return reply
        .code(429)
        .send(fail("RATE_LIMITED", "Bạn thao tác quá nhanh. Hãy thử lại sau một chút."));
    }
    if (status >= 400 && status < 500) {
      return reply.code(status).send(fail("INVALID_REQUEST", "Yêu cầu không hợp lệ."));
    }
    return reply
      .code(503)
      .send(fail("SERVICE_UNAVAILABLE", "Dịch vụ tạm thời gián đoạn. Vui lòng thử lại."));
  });

  app.get("/api/auth/status", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const authenticated = isAuthorizedRequest(req, accessToken, bypassLoopbackAuth);
    return {
      authRequired: authEnabled,
      authenticated,
    };
  });

  app.post(
    "/api/auth/login",
    { config: { rateLimit: { max: 10, timeWindow: "15 minutes" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!authEnabled) {
        return { ok: true, authenticated: true };
      }
      const body = (req.body ?? {}) as { token?: unknown };
      const supplied = typeof body.token === "string" ? body.token.trim() : "";
      if (!supplied || !constantTimeEqual(supplied, accessToken)) {
        return reply
          .code(401)
          .send(fail("INVALID_CREDENTIALS", "Mã truy cập không chính xác."));
      }
      const secure = isRequestSecure(req, publicAppUrl);
      reply.header("Set-Cookie", buildSessionSetCookie(accessToken, secure));
      return { ok: true, authenticated: true };
    },
  );

  app.post("/api/auth/logout", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const secure = isRequestSecure(req, publicAppUrl);
    reply.header("Set-Cookie", buildClearSessionCookie(secure));
    return { ok: true, authenticated: false };
  });

  app.get("/api/health", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (authEnabled && !isAuthorizedRequest(req, accessToken, bypassLoopbackAuth)) {
      return {
        status: "ok",
        authRequired: true,
      };
    }
    const info = options.store.health();
    return {
      status: "ok",
      authRequired: authEnabled,
      warehouse: info,
      activeProfileId: recoStore.getActiveDefaultUserId(),
    };
  });

  app.get("/api/v1/topics", async (_req, reply) => {
    reply.header("Cache-Control", "no-store");
    return options.store.getTopics();
  });

  app.get("/api/v1/feed", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = feedQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_QUERY", "Bộ lọc hoặc phân trang không hợp lệ."));
    }
    const query = parsed.data;
    if (query.sort !== "recommended") {
      return options.store.listFeed(query);
    }

    const userId = resolveViewerId(req);
    const filtered = options.store.filterCatalog({
      platform: query.platform,
      format: query.format,
      topic: query.topic,
      q: query.q,
    });
    const excludeKeys = new Set<string>(
      (query.exclude ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0 && item.length <= 160)
        .slice(0, 600),
    );
    const remainingTotal = filtered.filter((entry) => !excludeKeys.has(entry.video.key)).length;
    const useExcludePaging = excludeKeys.size > 0;
    const needed = useExcludePaging ? query.limit : query.cursor + query.limit;
    const ranked = recoEngine.rankCandidates({
      userId,
      candidates: filtered,
      allCatalog: options.store.getAllIndexedVideos(),
      limit: needed,
      excludeKeys,
      sessionSalt: query.sessionId ? `${userId}:${query.sessionId}` : undefined,
    });
    const page = useExcludePaging ? ranked : ranked.slice(query.cursor, query.cursor + query.limit);
    const hasMore = useExcludePaging
      ? page.length < remainingTotal
      : query.cursor + page.length < remainingTotal;

    return {
      items: page.map((item) => item.entry.video),
      total: filtered.length,
      nextCursor: hasMore ? (useExcludePaging ? excludeKeys.size + page.length : query.cursor + page.length) : null,
      sort: "recommended" as const,
      seed: null,
    };
  });

  app.post("/api/v1/feed/next", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = feedNextRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_BODY", "Yêu cầu lấy video tiếp theo không hợp lệ."));
    }
    const body = parsed.data;
    const userId = resolveViewerId(req);
    const filtered = options.store.filterCatalog({
      platform: body.platform,
      format: body.format,
      topic: body.topic,
      q: body.q,
    });
    const excludeKeys = new Set(body.excludeKeys);
    const recentShownEntries = body.recentKeys
      .map((k) => options.store.getIndexedByKey(k))
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

    const remainingTotal = filtered.filter((entry) => !excludeKeys.has(entry.video.key)).length;
    const ranked = recoEngine.rankCandidates({
      userId,
      candidates: filtered,
      allCatalog: options.store.getAllIndexedVideos(),
      limit: body.limit,
      excludeKeys,
      recentShownEntries,
      sessionSalt: body.sessionId ? `${userId}:${body.sessionId}` : undefined,
    });

    return {
      items: ranked.map((item) => item.entry.video),
      total: filtered.length,
      nextCursor: ranked.length < remainingTotal ? excludeKeys.size + ranked.length : null,
      sort: "recommended" as const,
      seed: null,
    };
  });

  app.get("/api/v1/interactions/state", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const userId = resolveViewerId(req);
    return recoStore.getInteractionState(userId);
  });

  app.post("/api/v1/events/watch", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = watchEventRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_EVENT", "Dữ liệu sự kiện xem không hợp lệ."));
    }
    const body = parsed.data;
    const entry = options.store.getIndexedByKey(body.videoKey);
    if (!entry) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy video trong kho."));
    }
    const userId = resolveViewerId(req);
    const existing = recoStore.getInteraction(userId, body.videoKey);
    const effectiveDuration = body.durationSec ?? entry.video.durationSec;
    const { watchRatio, reward } = computeWatchReward({
      watchSec: body.watchSec,
      durationSec: effectiveDuration,
      maxProgress: body.maxProgress,
      replays: body.replays,
      liked: existing?.liked,
      saved: existing?.saved,
      detailsOpened: Boolean(body.detailsOpened || existing?.detailsOpened),
    });
    const features = extractVideoFeatures(entry);
    recoStore.recordWatchEvent({
      userId,
      sessionId: body.sessionId,
      videoKey: body.videoKey,
      watchSec: body.watchSec,
      durationSec: effectiveDuration,
      watchRatio,
      replays: body.replays,
      detailsOpened: body.detailsOpened,
      reward,
      features,
    });
    return { ok: true, userId, reward };
  });

  app.post("/api/v1/interactions/like", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = interactionToggleRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_INTERACTION", "Thao tác thích không hợp lệ."));
    }
    const body = parsed.data;
    const entry = options.store.getIndexedByKey(body.videoKey);
    if (!entry) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy video trong kho."));
    }
    const userId = resolveViewerId(req);
    const result = recoStore.recordToggleInteraction({
      userId,
      sessionId: body.sessionId,
      videoKey: body.videoKey,
      kind: "like",
      value: body.value,
      features: extractVideoFeatures(entry),
    });
    return { ok: true, userId, reward: result.reward };
  });

  app.post("/api/v1/interactions/save", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = interactionToggleRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_INTERACTION", "Thao tác lưu không hợp lệ."));
    }
    const body = parsed.data;
    const entry = options.store.getIndexedByKey(body.videoKey);
    if (!entry) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy video trong kho."));
    }
    const userId = resolveViewerId(req);
    const result = recoStore.recordToggleInteraction({
      userId,
      sessionId: body.sessionId,
      videoKey: body.videoKey,
      kind: "save",
      value: body.value,
      features: extractVideoFeatures(entry),
    });
    return { ok: true, userId, reward: result.reward };
  });

  app.post("/api/v1/events/details", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = detailsEventRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_EVENT", "Sự kiện xem chi tiết không hợp lệ."));
    }
    const body = parsed.data;
    const entry = options.store.getIndexedByKey(body.videoKey);
    if (!entry) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy video trong kho."));
    }
    const userId = resolveViewerId(req);
    const result = recoStore.recordDetailsOpen({
      userId,
      sessionId: body.sessionId,
      videoKey: body.videoKey,
      features: extractVideoFeatures(entry),
    });
    return { ok: true, userId, reward: result.reward };
  });

  // Loopback-only internal endpoints for the local FeedControl dashboard (127.0.0.1:8787)
  const ensureLoopback = (req: FastifyRequest, reply: FastifyReply): boolean => {
    reply.header("Cache-Control", "no-store");
    if (!isDirectLoopbackRequest(req)) {
      reply.code(403).send(fail("FORBIDDEN", "Internal endpoint is loopback-only."));
      return false;
    }
    return true;
  };

  app.get("/api/internal/reco/profiles", async (req, reply) => {
    if (!ensureLoopback(req, reply)) return;
    return {
      activeUserId: recoStore.getActiveDefaultUserId(),
      profiles: recoStore.listProfiles(),
    };
  });

  app.get("/api/internal/reco/inspect", async (req, reply) => {
    if (!ensureLoopback(req, reply)) return;
    const q = req.query as { userId?: string; topLimit?: string; eventLimit?: string };
    const activeUserId = recoStore.getActiveDefaultUserId();
    let targetUserId = activeUserId;
    if (q.userId && q.userId.trim()) {
      const parsedId = userIdSchema.safeParse(q.userId.trim());
      if (!parsedId.success) {
        return reply.code(400).send(fail("INVALID_USER_ID", "Mã hồ sơ không hợp lệ."));
      }
      targetUserId = parsedId.data;
    }
    const profile = recoStore.getProfile(targetUserId);
    if (!profile) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy hồ sơ người xem."));
    }
    const topLimit = Math.max(1, Math.min(30, Number(q.topLimit) || 15));
    const eventLimit = Math.max(1, Math.min(50, Number(q.eventLimit) || 20));
    const inspect = recoEngine.inspectUser({
      userId: targetUserId,
      catalog: options.store.getAllIndexedVideos(),
      topLimit,
      eventLimit,
    });
    return {
      activeUserId,
      profile,
      profiles: recoStore.listProfiles(),
      inspect,
    };
  });

  app.post("/api/internal/reco/profiles", async (req, reply) => {
    if (!ensureLoopback(req, reply)) return;
    const body = (req.body ?? {}) as {
      userId?: string;
      displayName?: string;
      description?: string;
      activate?: boolean;
    };
    const parsedId = userIdSchema.safeParse(body.userId ?? "");
    if (!parsedId.success) {
      return reply
        .code(400)
        .send(fail("INVALID_USER_ID", "userId chỉ gồm chữ thường, số, gạch dưới/ngang (1-48 ký tự)."));
    }
    const displayName = String(body.displayName ?? parsedId.data).trim().slice(0, 80) || parsedId.data;
    const description = String(body.description ?? "").trim().slice(0, 200);
    const created = recoStore.createProfile(parsedId.data, displayName, description);
    if (body.activate) {
      recoStore.setActiveDefaultUserId(created.userId);
    }
    return {
      ok: true,
      activeUserId: recoStore.getActiveDefaultUserId(),
      profile: recoStore.getProfile(created.userId),
      profiles: recoStore.listProfiles(),
    };
  });

  app.post("/api/internal/reco/active", async (req, reply) => {
    if (!ensureLoopback(req, reply)) return;
    const body = (req.body ?? {}) as { userId?: string };
    const parsedId = userIdSchema.safeParse(body.userId ?? "");
    if (!parsedId.success) {
      return reply.code(400).send(fail("INVALID_USER_ID", "Mã hồ sơ không hợp lệ."));
    }
    if (!recoStore.getProfile(parsedId.data)) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy hồ sơ người xem."));
    }
    const active = recoStore.setActiveDefaultUserId(parsedId.data);
    return { ok: true, activeUserId: active.userId, profile: active };
  });

  app.post("/api/internal/reco/reset", async (req, reply) => {
    if (!ensureLoopback(req, reply)) return;
    const body = (req.body ?? {}) as { userId?: string };
    const parsedId = userIdSchema.safeParse(body.userId ?? "");
    if (!parsedId.success) {
      return reply.code(400).send(fail("INVALID_USER_ID", "Mã hồ sơ không hợp lệ."));
    }
    if (!recoStore.getProfile(parsedId.data)) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy hồ sơ người xem."));
    }
    recoStore.resetProfile(parsedId.data);
    return { ok: true, userId: parsedId.data, profile: recoStore.getProfile(parsedId.data) };
  });

  app.post("/api/internal/reco/delete", async (req, reply) => {
    if (!ensureLoopback(req, reply)) return;
    const body = (req.body ?? {}) as { userId?: string };
    const parsedId = userIdSchema.safeParse(body.userId ?? "");
    if (!parsedId.success) {
      return reply.code(400).send(fail("INVALID_USER_ID", "Mã hồ sơ không hợp lệ."));
    }
    try {
      const deleted = recoStore.deleteProfile(parsedId.data);
      if (!deleted) {
        return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy hồ sơ người xem."));
      }
      return { ok: true, activeUserId: recoStore.getActiveDefaultUserId() };
    } catch {
      return reply.code(400).send(fail("CANNOT_DELETE_DEFAULT", "Không thể xóa hồ sơ mặc định."));
    }
  });

  app.get("/api/v1/videos/by-keys", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const raw = (req.query as { keys?: string }).keys ?? "";
    const keys = raw
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && item.length <= 160)
      .slice(0, 100);
    return { items: options.store.getByKeys(keys) };
  });

  app.get("/api/v1/videos/:platform/:postId/details", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const params = req.params as { platform?: string; postId?: string };
    const platform = platformSchema.safeParse(params.platform);
    const postId = postIdSchema.safeParse(params.postId);
    if (!platform.success || !postId.success) {
      return reply.code(400).send(fail("INVALID_ID", "Mã video không hợp lệ."));
    }
    const details = options.store.getVideoDetails(platform.data, postId.data);
    if (!details) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy video trong kho."));
    }
    return details;
  });

  const serveRangeFile = (
    req: FastifyRequest,
    reply: FastifyReply,
    filePath: string,
    fileSize: number,
    sha256: string,
    dbMediaType: string | null,
  ) => {
    const contentType = mediaContentType(filePath, dbMediaType);
    const etag = `"${sha256.slice(0, 24)}"`;

    reply
      .header("Accept-Ranges", "bytes")
      .header("Content-Type", contentType)
      .header("ETag", etag)
      .header("Cache-Control", mediaCacheControl);

    const rangeHeader = req.headers.range;
    if (!rangeHeader && req.headers["if-none-match"] === etag) {
      return reply.code(304).send();
    }

    const parsedRange = parseByteRange(rangeHeader, fileSize);
    if (parsedRange.kind === "invalid") {
      reply.header("Content-Range", `bytes */${fileSize}`);
      return reply.code(416).send();
    }

    if (parsedRange.kind === "partial") {
      const { start, end } = parsedRange;
      const chunkLength = end - start + 1;
      reply
        .code(206)
        .header("Content-Range", `bytes ${start}-${end}/${fileSize}`)
        .header("Content-Length", String(chunkLength));

      if (req.method === "HEAD") return reply.send();
      return reply.send(fs.createReadStream(filePath, { start, end }));
    }

    reply.code(200).header("Content-Length", String(fileSize));
    if (req.method === "HEAD") return reply.send();
    return reply.send(fs.createReadStream(filePath));
  };

  const serveStaticMediaFile = (
    req: FastifyRequest,
    reply: FastifyReply,
    filePath: string,
    fileSize: number,
    sha256: string,
    dbMediaType: string | null,
  ) => {
    const etag = `"${sha256.slice(0, 24)}"`;
    reply
      .header("Content-Type", mediaContentType(filePath, dbMediaType))
      .header("ETag", etag)
      .header("Cache-Control", mediaCacheControl);

    if (req.headers["if-none-match"] === etag) {
      return reply.code(304).send();
    }

    reply.header("Content-Length", String(fileSize));
    if (req.method === "HEAD") return reply.send();
    return reply.send(fs.createReadStream(filePath));
  };

  // Stream video MP4 with full HTTP 206 Partial Content byte-range support
  app.route({
    method: ["GET", "HEAD"],
    url: "/api/v1/media/:platform/:postId/video",
    config: { rateLimit: { max: 2000, timeWindow: "1 minute" } },
    handler: async (req, reply) => {
      const params = req.params as { platform?: string; postId?: string };
      const platform = platformSchema.safeParse(params.platform);
      const postId = postIdSchema.safeParse(params.postId);
      if (!platform.success || !postId.success) {
        return reply.code(400).send(fail("INVALID_ID", "Mã video không hợp lệ."));
      }

      const entry = options.store.getVideo(platform.data, postId.data);
      if (!entry) {
        return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy bài đăng trong kho."));
      }
      if (!entry.videoAssetRelpath) {
        return reply.code(404).send(fail("NOT_FOUND", "Bài đăng này không có tệp video chính."));
      }

      const resolved = await resolveWarehouseFileAsync(
        options.store.warehouseDir,
        entry.videoAssetRelpath,
      );
      if (!resolved) {
        return reply.code(404).send(fail("MEDIA_MISSING", "Tệp video không còn tồn tại trên đĩa."));
      }

      return serveRangeFile(
        req,
        reply,
        resolved.filePath,
        resolved.size,
        entry.videoAssetSha256 ?? "video",
        entry.videoAssetMediaType,
      );
    },
  });

  // Stream background audio for photo / live-photo carousels with HTTP 206 support
  app.route({
    method: ["GET", "HEAD"],
    url: "/api/v1/media/:platform/:postId/audio",
    config: { rateLimit: { max: 2000, timeWindow: "1 minute" } },
    handler: async (req, reply) => {
      const params = req.params as { platform?: string; postId?: string };
      const platform = platformSchema.safeParse(params.platform);
      const postId = postIdSchema.safeParse(params.postId);
      if (!platform.success || !postId.success) {
        return reply.code(400).send(fail("INVALID_ID", "Mã bài đăng không hợp lệ."));
      }

      const entry = options.store.getVideo(platform.data, postId.data);
      if (!entry?.audioAssetRelpath) {
        return reply.code(404).send(fail("NOT_FOUND", "Bài đăng này không có nhạc nền."));
      }

      const resolved = await resolveWarehouseFileAsync(
        options.store.warehouseDir,
        entry.audioAssetRelpath,
      );
      if (!resolved) {
        return reply.code(404).send(fail("MEDIA_MISSING", "Tệp nhạc nền không còn tồn tại."));
      }

      const audioExt = path.extname(resolved.filePath).toLowerCase() || ".mp3";
      reply.header(
        "Content-Disposition",
        `inline; filename="${platform.data}_${postId.data}_music${audioExt}"`,
      );

      return serveRangeFile(
        req,
        reply,
        resolved.filePath,
        resolved.size,
        entry.audioAssetSha256 ?? "audio",
        entry.audioAssetMediaType,
      );
    },
  });

  // Serve individual slide photo (for photo / photo_carousel / live_photo / live_photo_carousel)
  app.route({
    method: ["GET", "HEAD"],
    url: "/api/v1/media/:platform/:postId/slides/:index/image",
    config: { rateLimit: { max: 3000, timeWindow: "1 minute" } },
    handler: async (req, reply) => {
      const params = req.params as { platform?: string; postId?: string; index?: string };
      const platform = platformSchema.safeParse(params.platform);
      const postId = postIdSchema.safeParse(params.postId);
      const indexNum = Number(params.index);
      if (!platform.success || !postId.success || !Number.isInteger(indexNum) || indexNum < 0) {
        return reply.code(400).send(fail("INVALID_ID", "Mã ảnh slide không hợp lệ."));
      }

      const entry = options.store.getVideo(platform.data, postId.data);
      const slide = entry?.slides[indexNum];
      if (!entry || !slide?.imageRelpath) {
        return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy ảnh slide."));
      }

      const resolved = await resolveWarehouseFileAsync(
        options.store.warehouseDir,
        slide.imageRelpath,
      );
      if (!resolved) {
        return reply.code(404).send(fail("MEDIA_MISSING", "Tệp ảnh slide không còn tồn tại."));
      }

      return serveStaticMediaFile(
        req,
        reply,
        resolved.filePath,
        resolved.size,
        slide.imageSha256 ?? `slide-${indexNum}`,
        slide.imageMediaType,
      );
    },
  });

  // Stream individual slide live-photo motion clip with HTTP 206 byte-range support
  app.route({
    method: ["GET", "HEAD"],
    url: "/api/v1/media/:platform/:postId/slides/:index/video",
    config: { rateLimit: { max: 3000, timeWindow: "1 minute" } },
    handler: async (req, reply) => {
      const params = req.params as { platform?: string; postId?: string; index?: string };
      const platform = platformSchema.safeParse(params.platform);
      const postId = postIdSchema.safeParse(params.postId);
      const indexNum = Number(params.index);
      if (!platform.success || !postId.success || !Number.isInteger(indexNum) || indexNum < 0) {
        return reply.code(400).send(fail("INVALID_ID", "Mã clip Live Photo không hợp lệ."));
      }

      const entry = options.store.getVideo(platform.data, postId.data);
      const slide = entry?.slides[indexNum];
      if (!entry || !slide?.videoRelpath) {
        return reply.code(404).send(fail("NOT_FOUND", "Slide này không có clip Live Photo."));
      }

      const resolved = await resolveWarehouseFileAsync(
        options.store.warehouseDir,
        slide.videoRelpath,
      );
      if (!resolved) {
        return reply.code(404).send(fail("MEDIA_MISSING", "Tệp clip Live Photo không còn tồn tại."));
      }

      return serveRangeFile(
        req,
        reply,
        resolved.filePath,
        resolved.size,
        slide.videoSha256 ?? `live-${indexNum}`,
        slide.videoMediaType,
      );
    },
  });

  // Serve extracted warehouse poster frame (supports both /poster.jpg for edge caching and /poster alias)
  const posterHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    const params = req.params as { platform?: string; postId?: string };
    const platform = platformSchema.safeParse(params.platform);
    const postId = postIdSchema.safeParse(params.postId);
    if (!platform.success || !postId.success) {
      return reply.code(400).send(fail("INVALID_ID", "Mã video không hợp lệ."));
    }

    const entry = options.store.getVideo(platform.data, postId.data);
    if (!entry?.posterAssetRelpath) {
      return reply.code(404).send(fail("NOT_FOUND", "Video chưa có ảnh đại diện."));
    }

    const resolved = await resolveWarehouseFileAsync(
      options.store.warehouseDir,
      entry.posterAssetRelpath,
    );
    if (!resolved) {
      return reply.code(404).send(fail("NOT_FOUND", "Video chưa có ảnh đại diện."));
    }

    return serveStaticMediaFile(
      req,
      reply,
      resolved.filePath,
      resolved.size,
      entry.posterAssetSha256 ?? "poster",
      entry.posterAssetMediaType,
    );
  };

  for (const posterUrl of [
    "/api/v1/media/:platform/:postId/poster",
    "/api/v1/media/:platform/:postId/poster.jpg",
  ]) {
    app.route({
      method: ["GET", "HEAD"],
      url: posterUrl,
      config: { rateLimit: { max: 2000, timeWindow: "1 minute" } },
      handler: posterHandler,
    });
  }

  // Serve WebVTT subtitles (converting SRT to WebVTT automatically when needed)
  app.get("/api/v1/media/:platform/:postId/subtitles/:index", async (req, reply) => {
    const params = req.params as { platform?: string; postId?: string; index?: string };
    const platform = platformSchema.safeParse(params.platform);
    const postId = postIdSchema.safeParse(params.postId);
    const indexNum = Number(params.index);
    if (!platform.success || !postId.success || !Number.isInteger(indexNum) || indexNum < 0) {
      return reply.code(400).send(fail("INVALID_ID", "Mã phụ đề không hợp lệ."));
    }

    const entry = options.store.getVideo(platform.data, postId.data);
    const sub = entry?.subtitles[indexNum];
    if (!entry || !sub) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy phụ đề."));
    }

    const resolved = await resolveWarehouseFileAsync(options.store.warehouseDir, sub.relpath);
    if (!resolved) {
      return reply.code(404).send(fail("NOT_FOUND", "Tệp phụ đề không tồn tại."));
    }

    const etag = `"${sub.sha256.slice(0, 24)}"`;
    reply
      .header("Content-Type", "text/vtt; charset=utf-8")
      .header("ETag", etag)
      .header("Cache-Control", mediaCacheControl);

    if (req.headers["if-none-match"] === etag) {
      return reply.code(304).send();
    }

    const raw = await fs.promises.readFile(resolved.filePath, "utf8");
    const vtt = sub.isSrt ? convertSrtToVtt(raw) : raw.replace(/^\uFEFF/, "");
    return reply.send(vtt);
  });

  // Serve built React SPA when dist/web exists
  if (options.staticDir && fs.existsSync(options.staticDir)) {
    const resolvedStatic = path.resolve(options.staticDir);
    await app.register(fastifyStatic, {
      root: resolvedStatic,
      prefix: "/",
      wildcard: true,
      cacheControl: false,
      setHeaders: (res, filePath) => {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else {
          res.setHeader("Cache-Control", "no-cache");
        }
      },
    });

    app.setNotFoundHandler((req, reply) => {
      const pathname = req.url.split("?", 1)[0] ?? req.url;
      if (pathname.startsWith("/api/")) {
        reply.header("Cache-Control", "no-store");
        return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy đường dẫn API."));
      }
      if (
        (req.method !== "GET" && req.method !== "HEAD") ||
        pathname.startsWith("/assets/") ||
        /\.[a-z0-9]{1,8}$/i.test(pathname)
      ) {
        reply.header("Cache-Control", "no-store");
        return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy tệp tĩnh."));
      }
      reply.header("Cache-Control", "no-cache");
      return reply.sendFile("index.html");
    });
  } else {
    app.setNotFoundHandler((_req, reply) =>
      reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy nội dung.")),
    );
  }

  return app;
}
