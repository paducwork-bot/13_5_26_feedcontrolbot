import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import zlib from "node:zlib";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import {
  abrWarmRequestSchema,
  creatorQuerySchema,
  type DesktopOs,
  desktopOsSchema,
  detailsEventRequestSchema,
  feedNextRequestSchema,
  feedQuerySchema,
  getBaseLanguageCode,
  interactionToggleRequestSchema,
  platformSchema,
  playbackPreferencesPatchSchema,
  postIdSchema,
  profileUpdateRequestSchema,
  subtitleAlignRequestSchema,
  subtitleLookupRequestSchema,
  type SubtitleLookupResponse,
  subtitleSettingsPatchSchema,
  type SubtitleTimelineResponse,
  subtitleTranslateRequestSchema,
  subtitleTranslateStreamRequestSchema,
  SYSTEM_VOLUME_BRIDGE_PORT,
  systemVolumeUpdateSchema,
  userIdSchema,
  type WarehouseVideo,
  watchEventRequestSchema,
} from "../shared/contracts.js";
import {
  type AbrCacheManager,
  HLS_FILE_NAME_RE,
  hlsContentType,
  isEligibleForAbr,
} from "./abr.js";
import {
  type AuthAccountConfig,
  authenticateRequest,
  buildAccountSessionSetCookie,
  buildClearSessionCookie,
  isDirectLoopbackRequest,
  isRequestSecure,
  isSameOriginMutation,
  matchAccountByToken,
  resolveAccountsList,
} from "./auth.js";
import {
  convertSrtToVtt,
  matchesIfRange,
  MEDIA_HEAD_SLICE_BYTES,
  mediaContentType,
  MediaHeadCache,
  parseByteRange,
  resolveWarehouseFileAsync,
  STATIC_MEDIA_CACHE_MAX_FILE_BYTES,
} from "./media.js";
import {
  computeWatchReward,
  extractVideoFeatures,
  profileVideoPsychology,
  RecommendationEngine,
} from "./reco.js";
import { isValidTimezone, parseValidBirthDate } from "./reco-psychology.js";
import { DEFAULT_USER_ID, RecoStore } from "./reco-store.js";
import {
  createHostSystemVolumeAdapter,
  detectDesktopClientOs,
  hostPlatformToDesktopOs,
  isMobileUserAgent,
  type SystemVolumeAdapter,
} from "./system-volume.js";
import { buildBridgeScript } from "./volume-bridge.js";
import type { LocalDictionaryLookup } from "./local-dictionary.js";
import { cuesToWebVtt, filterSubtitleCues } from "./subtitle-filter.js";
import {
  alignSubtitleCuesBatch,
  buildTimelineFromPack,
  detectScriptLanguage,
  hydrateTimelineGlossesFromCache,
  lookupSubtitleToken,
  parseSubtitleCues,
  readSubtitlePackFile,
  resolveTransliterationInfo,
  translateLinesBatch,
  translateLinesStream,
} from "./subtitles.js";
import type { IndexedVideo, WarehouseStore } from "./warehouse.js";
import {
  isChineseSubtitleContext,
  normalizeChineseToSimplifiedLangCode,
  simplifyChineseWebVtt,
  toSimplifiedChinese,
} from "./zh-simplified.js";

const gzipAsync = promisify(zlib.gzip);
const brotliCompressAsync = promisify(zlib.brotliCompress);
const MEDIA_READ_HIGH_WATER_MARK = 1024 * 1024; // 1 MiB sequential read buffer for NVMe MP4 Range throughput
const COMPRESS_MIN_BYTES = 1024;
const COMPRESSIBLE_CONTENT_TYPE_RE =
  /^(?:application\/(?:json|vnd\.apple\.mpegurl)|text\/(?:vtt|plain|html|css|javascript)|application\/javascript|image\/svg\+xml)\b/i;

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  `connect-src 'self' http://127.0.0.1:${SYSTEM_VOLUME_BRIDGE_PORT}`,
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join("; ");

export interface CreateServerOptions {
  store: WarehouseStore;
  recoStore?: RecoStore;
  abrCache?: AbrCacheManager | null;
  resolveUserId?: (req: FastifyRequest) => string | null;
  staticDir?: string;
  logger?: boolean;
  accessToken?: string;
  accounts?: readonly AuthAccountConfig[];
  publicAppUrl?: string;
  bypassLoopbackAuth?: boolean;
  translateSubtitlesFn?: typeof translateLinesBatch;
  translateSubtitlesStreamFn?: typeof translateLinesStream;
  lookupSubtitleTokenFn?: typeof lookupSubtitleToken;
  alignSubtitlesFn?: typeof alignSubtitleCuesBatch;
  localDict?: LocalDictionaryLookup | null;
  systemVolumeAdapter?: SystemVolumeAdapter;
  hostDesktopOs?: DesktopOs | null;
}

export async function createServer(options: CreateServerOptions): Promise<FastifyInstance> {
  const ownsRecoStore = !options.recoStore;
  const recoStore = options.recoStore ?? new RecoStore(":memory:");
  const recoEngine = new RecommendationEngine(recoStore);
  const subtitleCache = recoStore.getSubtitleCacheAdapter();
  const localDict = options.localDict ?? null;
  const abrCache = options.abrCache ?? null;
  const ownsSystemVolume = !options.systemVolumeAdapter;
  const systemVolume = options.systemVolumeAdapter ?? createHostSystemVolumeAdapter();
  const hostDesktopOs =
    options.hostDesktopOs !== undefined ? options.hostDesktopOs : hostPlatformToDesktopOs();
  const translateSubtitles = options.translateSubtitlesFn ?? translateLinesBatch;
  const translateSubtitlesStream = options.translateSubtitlesStreamFn ?? translateLinesStream;
  const lookupToken = options.lookupSubtitleTokenFn ?? lookupSubtitleToken;
  const alignSubtitles = options.alignSubtitlesFn ?? alignSubtitleCuesBatch;
  const accounts = resolveAccountsList({
    accessToken: options.accessToken,
    accounts: options.accounts,
  });
  const authEnabled = accounts.length > 0;
  const bypassLoopbackAuth = options.bypassLoopbackAuth ?? true;
  const publicAppUrl = (options.publicAppUrl ?? process.env.PUBLIC_APP_URL ?? "").trim() || undefined;
  const mediaCacheControl = authEnabled ? "private, max-age=86400" : "public, max-age=86400";
  const immutableMediaCacheControl = authEnabled
    ? "private, max-age=31536000, immutable"
    : "public, max-age=31536000, immutable";
  const mediaHeadCache = new MediaHeadCache();
  const parsedTimelineCache = new Map<string, SubtitleTimelineResponse>();
  const MAX_PARSED_TIMELINE_CACHE = 32;
  const putParsedTimelineCache = (key: string, value: SubtitleTimelineResponse) => {
    if (parsedTimelineCache.has(key)) parsedTimelineCache.delete(key);
    parsedTimelineCache.set(key, value);
    if (parsedTimelineCache.size > MAX_PARSED_TIMELINE_CACHE) {
      const oldest = parsedTimelineCache.keys().next().value;
      if (oldest) parsedTimelineCache.delete(oldest);
    }
  };

  const resolveMediaCacheControl = (req: FastifyRequest, sha256: string): string => {
    const q = req.query as { v?: unknown } | undefined;
    const version = typeof q?.v === "string" ? q.v.trim() : "";
    if (version.length >= 8 && sha256.startsWith(version)) {
      return immutableMediaCacheControl;
    }
    return mediaCacheControl;
  };

  for (const acc of accounts) {
    const existing = recoStore.getProfile(acc.userId);
    if (!existing) {
      recoStore.createProfile(acc.userId, acc.displayName, acc.description);
    } else if (
      acc.displayName !== acc.userId &&
      (existing.displayName === acc.userId || existing.displayName !== acc.displayName)
    ) {
      if (acc.userId !== "owner" || acc.displayName !== "Anh Đức (Chính)") {
        recoStore.createProfile(
          acc.userId,
          acc.displayName,
          acc.description || existing.description,
        );
      }
    }
  }

  const decorateVideoWithAbr = (video: WarehouseVideo): WarehouseVideo => {
    if (!abrCache?.enabled || !video.videoUrl) return video;
    const entry = options.store.getIndexedByKey(video.key);
    if (!entry?.videoAssetSha256) return video;
    const eligible = isEligibleForAbr({
      sizeBytes: video.videoSizeBytes ?? null,
      durationSec: video.durationSec,
      width: video.width,
      height: video.height,
      videoCodec: video.videoCodec,
    });
    if (!eligible) return video;
    const hlsUrl = `/api/v1/media/${encodeURIComponent(video.platform)}/${encodeURIComponent(video.postId)}/hls/master.m3u8`;
    return {
      ...video,
      hlsUrl,
      hlsReady: abrCache.hasReady(entry.videoAssetSha256),
    };
  };

  const enqueueEntryForAbr = async (
    entry: IndexedVideo,
    priority: "high" | "background",
  ): Promise<boolean> => {
    if (!abrCache?.enabled || !entry.videoAssetRelpath || !entry.videoAssetSha256) return false;
    if (abrCache.hasReady(entry.videoAssetSha256)) return false;
    const sizeBytes = entry.video.videoSizeBytes ?? 0;
    if (
      !isEligibleForAbr({
        sizeBytes,
        durationSec: entry.video.durationSec,
        width: entry.video.width,
        height: entry.video.height,
        videoCodec: entry.video.videoCodec,
      })
    ) {
      return false;
    }
    const resolved = await resolveWarehouseFileAsync(
      options.store.warehouseDir,
      entry.videoAssetRelpath,
    );
    if (!resolved) return false;
    return abrCache.enqueue(
      {
        videoKey: entry.video.key,
        sha256: entry.videoAssetSha256,
        sourcePath: resolved.filePath,
        sizeBytes: resolved.size,
        durationSec: entry.video.durationSec,
        width: entry.video.width,
        height: entry.video.height,
        videoCodec: entry.video.videoCodec,
        hasAudioStream: entry.hasAudioStream,
      },
      priority,
    );
  };

  const app = Fastify({
    logger: options.logger ? { level: "warn" } : false,
    trustProxy: ["127.0.0.1", "::1"],
    bodyLimit: 65536,
    keepAliveTimeout: 120_000,
    requestTimeout: 0,
  });
  // Keep origin idle timeout strictly above cloudflared's 90s keepAliveTimeout to prevent half-closed socket resets
  app.server.headersTimeout = 125_000;

  // Disable Nagle's algorithm on incoming sockets so HTTP 206 headers & small API JSON flush immediately
  app.server.on("connection", (socket) => {
    socket.setNoDelay(true);
  });

  app.addHook("onClose", async () => {
    mediaHeadCache.clear();
    parsedTimelineCache.clear();
    if (abrCache) await abrCache.close();
    if (ownsSystemVolume) await systemVolume.close?.();
    if (ownsRecoStore) recoStore.close();
  });

  // Transparent Brotli/Gzip compression for JSON/text API & VTT responses (shrinks tunnel payloads 4x-7x)
  app.addHook("onSend", async (req, reply, payload) => {
    if (req.method === "HEAD") return payload;
    if (reply.getHeader("content-encoding")) return payload;
    const contentType = String(reply.getHeader("content-type") ?? "");
    if (!COMPRESSIBLE_CONTENT_TYPE_RE.test(contentType)) return payload;

    let rawBuf: Buffer | null = null;
    if (typeof payload === "string") {
      if (payload.length < COMPRESS_MIN_BYTES) return payload;
      rawBuf = Buffer.from(payload, "utf8");
    } else if (Buffer.isBuffer(payload)) {
      if (payload.length < COMPRESS_MIN_BYTES) return payload;
      rawBuf = payload;
    } else {
      return payload;
    }

    const acceptEncoding = String(req.headers["accept-encoding"] ?? "").toLowerCase();
    if (acceptEncoding.includes("br")) {
      const compressed = await brotliCompressAsync(rawBuf, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
          [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        },
      });
      reply
        .header("Content-Encoding", "br")
        .header("Vary", "Accept-Encoding")
        .header("Content-Length", String(compressed.length));
      return compressed;
    }
    if (acceptEncoding.includes("gzip")) {
      const compressed = await gzipAsync(rawBuf, { level: 6 });
      reply
        .header("Content-Encoding", "gzip")
        .header("Vary", "Accept-Encoding")
        .header("Content-Length", String(compressed.length));
      return compressed;
    }
    return payload;
  });

  // Allow sendBeacon JSON payloads sent with text/plain ONLY on /api/v1/events/watch
  // (prevents CORS-safelisted simple-request CSRF on /api/internal/* and other JSON routes).
  app.addContentTypeParser("text/plain", { parseAs: "string" }, (req, body, done) => {
    const pathname = req.url.split("?", 1)[0] ?? req.url;
    if (pathname !== "/api/v1/events/watch") {
      done(null, {});
      return;
    }
    try {
      const trimmed = typeof body === "string" ? body.trim() : "";
      done(null, trimmed ? JSON.parse(trimmed) : {});
    } catch {
      done(null, {});
    }
  });

  const authCache = new WeakMap<FastifyRequest, ReturnType<typeof authenticateRequest>>();
  const getRequestAuth = (req: FastifyRequest) => {
    let cached = authCache.get(req);
    if (!cached) {
      cached = authenticateRequest(req, accounts, bypassLoopbackAuth);
      authCache.set(req, cached);
    }
    return cached;
  };

  const resolveViewerId = (req: FastifyRequest): string => {
    const external = options.resolveUserId?.(req)?.trim();
    if (external && userIdSchema.safeParse(external).success) {
      recoStore.ensureProfileExists(external);
      return external;
    }
    const auth = getRequestAuth(req);
    if (auth.userId && userIdSchema.safeParse(auth.userId).success) {
      recoStore.ensureProfileExists(
        auth.userId,
        auth.account?.displayName,
        auth.account?.description,
      );
      return auth.userId;
    }
    return recoStore.getActiveDefaultUserId();
  };

  const LOOPBACK_REMOTE = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
  await app.register(rateLimit, {
    max: 600,
    timeWindow: "1 minute",
    keyGenerator: (req) => {
      const remote = req.socket?.remoteAddress ?? "";
      const cfIp = String(req.headers["cf-connecting-ip"] ?? "").trim();
      if (cfIp && req.headers["cf-ray"] !== undefined && (!remote || LOOPBACK_REMOTE.has(remote))) {
        return cfIp;
      }
      return remote || req.ip || "unknown";
    },
  });

  const fail = (code: string, message: string) => ({ error: { code, message } });

  app.addHook("onRequest", async (req, reply) => {
    reply
      .header("X-Content-Type-Options", "nosniff")
      .header("X-Frame-Options", "DENY")
      .header("Referrer-Policy", "strict-origin-when-cross-origin")
      .header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
      .header("Cross-Origin-Opener-Policy", "same-origin")
      .header("Cross-Origin-Resource-Policy", "same-origin")
      .header("Content-Security-Policy", CONTENT_SECURITY_POLICY);

    if (isRequestSecure(req, publicAppUrl)) {
      reply.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }

    const pathname = req.url.split("?", 1)[0] ?? req.url;
    const isMutating =
      req.method === "POST" ||
      req.method === "PUT" ||
      req.method === "PATCH" ||
      req.method === "DELETE";

    if (isMutating && pathname.startsWith("/api/")) {
      if (!isSameOriginMutation(req, publicAppUrl)) {
        reply.header("Cache-Control", "no-store");
        return reply
          .code(403)
          .send(fail("FORBIDDEN_ORIGIN", "Yêu cầu từ nguồn không hợp lệ."));
      }
    }

    if (authEnabled && pathname.startsWith("/api/v1/")) {
      const auth = getRequestAuth(req);
      if (!auth.authenticated) {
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
    const auth = authenticateRequest(req, accounts, bypassLoopbackAuth);
    let user: { userId: string; displayName: string; description: string } | null = null;
    if (auth.authenticated) {
      const uid = resolveViewerId(req);
      const profile = recoStore.ensureProfile(
        uid,
        auth.account?.displayName,
        auth.account?.description,
      );
      user = {
        userId: profile.userId,
        displayName: profile.displayName,
        description: profile.description,
      };
    }
    return {
      authRequired: authEnabled,
      authenticated: auth.authenticated,
      isLoopback: auth.isLoopback,
      accountCount: accounts.length,
      user,
    };
  });

  // Single-RTT cold-start bootstrap: collapses auth/status + topics + interactions + settings + initial feed into 1 compressed request
  app.get("/api/bootstrap", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const auth = getRequestAuth(req);
    if (authEnabled && !auth.authenticated) {
      return {
        auth: {
          authRequired: authEnabled,
          authenticated: false,
          isLoopback: auth.isLoopback,
          accountCount: accounts.length,
          user: null,
        },
      };
    }

    const uid = resolveViewerId(req);
    const profile = recoStore.ensureProfile(
      uid,
      auth.account?.displayName,
      auth.account?.description,
    );
    const q = req.query as { sessionId?: string; limit?: string };
    const limitRaw = Number(q.limit);
    const limit =
      Number.isFinite(limitRaw) && limitRaw >= 1 && limitRaw <= 30 ? Math.trunc(limitRaw) : 12;
    const sessionId =
      typeof q.sessionId === "string" && q.sessionId.trim().length > 0 && q.sessionId.trim().length <= 80
        ? q.sessionId.trim()
        : undefined;

    const allCatalog = options.store.getAllIndexedVideos();
    const ranked = recoEngine.rankCandidates({
      userId: uid,
      candidates: allCatalog,
      allCatalog,
      limit,
      sessionSalt: sessionId ? `${uid}:${sessionId}` : undefined,
    });
    const hasMore = ranked.length < allCatalog.length;

    return {
      auth: {
        authRequired: authEnabled,
        authenticated: true,
        isLoopback: auth.isLoopback,
        accountCount: accounts.length,
        user: {
          userId: profile.userId,
          displayName: profile.displayName,
          description: profile.description,
        },
      },
      topics: options.store.getTopics(),
      interactions: recoStore.getInteractionState(uid),
      subtitleSettings: recoStore.getSubtitleSettings(uid),
      playbackPreferences: recoStore.getPlaybackPreferences(uid),
      feed: {
        items: ranked.map((item) => {
          enqueueEntryForAbr(item.entry, "background");
          return decorateVideoWithAbr(item.entry.video);
        }),
        total: allCatalog.length,
        nextCursor: hasMore ? ranked.length : null,
        sort: "recommended" as const,
        seed: null,
      },
    };
  });

  app.post(
    "/api/auth/login",
    { config: { rateLimit: { max: 10, timeWindow: "15 minutes" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!authEnabled) {
        const uid = recoStore.getActiveDefaultUserId();
        const profile = recoStore.ensureProfile(uid);
        return {
          ok: true,
          authenticated: true,
          user: {
            userId: profile.userId,
            displayName: profile.displayName,
            description: profile.description,
          },
        };
      }
      const body = (req.body ?? {}) as { token?: unknown };
      const supplied = typeof body.token === "string" ? body.token.trim() : "";
      const matched = matchAccountByToken(supplied, accounts);
      if (!matched) {
        return reply
          .code(401)
          .send(fail("INVALID_CREDENTIALS", "Mã truy cập không chính xác."));
      }
      const profile = recoStore.ensureProfile(
        matched.userId,
        matched.displayName,
        matched.description,
      );
      const secure = isRequestSecure(req, publicAppUrl);
      reply.header("Set-Cookie", buildAccountSessionSetCookie(matched, secure));
      return {
        ok: true,
        authenticated: true,
        user: {
          userId: profile.userId,
          displayName: profile.displayName,
          description: profile.description,
        },
      };
    },
  );

  app.post("/api/auth/logout", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const secure = isRequestSecure(req, publicAppUrl);
    reply.header("Set-Cookie", buildClearSessionCookie(secure));
    return { ok: true, authenticated: false, user: null };
  });

  app.get("/api/health", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const auth = authenticateRequest(req, accounts, bypassLoopbackAuth);
    if (authEnabled && !auth.authenticated) {
      return {
        status: "ok",
        authRequired: true,
      };
    }
    const info = options.store.health();
    return {
      status: "ok",
      authRequired: authEnabled,
      accountCount: accounts.length,
      warehouse: info,
      ...(abrCache ? { abr: abrCache.getStats() } : {}),
      activeProfileId: resolveViewerId(req),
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
      const feedRes = options.store.listFeed(query);
      return {
        ...feedRes,
        items: feedRes.items.map((video) => decorateVideoWithAbr(video)),
      };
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
      items: page.map((item) => {
        enqueueEntryForAbr(item.entry, "background");
        return decorateVideoWithAbr(item.entry.video);
      }),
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
      items: ranked.map((item) => {
        enqueueEntryForAbr(item.entry, "background");
        return decorateVideoWithAbr(item.entry.video);
      }),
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

  app.get("/api/v1/settings/subtitles", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const userId = resolveViewerId(req);
    return recoStore.getSubtitleSettings(userId);
  });

  app.put("/api/v1/settings/subtitles", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = subtitleSettingsPatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_SETTINGS", "Cài đặt phụ đề không hợp lệ."));
    }
    const userId = resolveViewerId(req);
    return recoStore.upsertSubtitleSettings(userId, parsed.data);
  });

  app.get("/api/v1/settings/playback", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const userId = resolveViewerId(req);
    return recoStore.getPlaybackPreferences(userId);
  });

  app.put("/api/v1/settings/playback", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = playbackPreferencesPatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_SETTINGS", "Cài đặt phát video không hợp lệ."));
    }
    const userId = resolveViewerId(req);
    return recoStore.upsertPlaybackPreferences(userId, parsed.data);
  });

  // 2-way host OS system volume sync (macOS / Windows / Linux):
  // - Direct loopback desktop always controls this host machine's own speakers.
  // - Public tunnel allows authenticated `owner` when the client browser OS matches this server host OS.
  // - Other desktop computers (e.g. Windows/Linux visiting a Mac-hosted server) stay isolated from host
  //   speakers and can connect 2-way to their OWN speakers via the local loopback volume bridge (127.0.0.1:3221).
  const canUseHostSystemVolume = (req: FastifyRequest): boolean => {
    const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";
    if (isMobileUserAgent(ua)) return false;
    if (isDirectLoopbackRequest(req)) return true;
    if (!hostDesktopOs || !authEnabled) return false;
    const auth = getRequestAuth(req);
    if (!auth.authenticated || auth.method === "open") return false;
    const viewerId = resolveViewerId(req);
    return viewerId === DEFAULT_USER_ID && detectDesktopClientOs(ua) === hostDesktopOs;
  };

  app.get("/api/v1/system/volume", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!canUseHostSystemVolume(req)) {
      return { supported: false, volume: 1, muted: false, source: "browser" as const };
    }
    return systemVolume.read();
  });

  app.put("/api/v1/system/volume", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!canUseHostSystemVolume(req)) {
      return reply
        .code(403)
        .send(fail("SYSTEM_VOLUME_UNAVAILABLE", "Thiết bị này không đồng bộ trực tiếp âm lượng máy chủ."));
    }
    const parsed = systemVolumeUpdateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_VOLUME", "Mức âm lượng hệ thống không hợp lệ."));
    }
    const state = await systemVolume.write(parsed.data);
    return state;
  });

  app.get("/api/v1/system/volume-bridge/download", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const q = req.query as { os?: string };
    const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";
    const parsedOs = q.os ? desktopOsSchema.safeParse(q.os.trim().toLowerCase()) : null;
    if (parsedOs && !parsedOs.success) {
      return reply
        .code(400)
        .send(fail("INVALID_OS", "Hệ điều hành không hỗ trợ (chọn windows, macos hoặc linux)."));
    }
    const targetOs: DesktopOs = parsedOs?.data ?? detectDesktopClientOs(ua) ?? "windows";
    const origins: string[] = [];
    let publicHost = "";
    if (publicAppUrl) {
      origins.push(publicAppUrl);
      try {
        publicHost = new URL(publicAppUrl).host.toLowerCase();
      } catch {
        publicHost = "";
      }
    }
    const reqHost = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
    const reqHostLower = reqHost.toLowerCase();
    if (reqHost && (isDirectLoopbackRequest(req) || (publicHost && reqHostLower === publicHost))) {
      const proto = isDirectLoopbackRequest(req) ? "http" : "https";
      origins.push(`${proto}://${reqHost}`);
    }
    const artifact = buildBridgeScript(targetOs, origins, SYSTEM_VOLUME_BRIDGE_PORT);
    reply
      .header("Content-Type", artifact.contentType)
      .header("Content-Disposition", `attachment; filename="${artifact.filename}"`)
      .header("X-Content-Type-Options", "nosniff");
    return reply.send(artifact.body);
  });

  app.post(
    "/api/v1/subtitles/translate",
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const parsed = subtitleTranslateRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send(fail("INVALID_BODY", "Yêu cầu dịch phụ đề không hợp lệ."));
      }
      const body = parsed.data;
      try {
        const result = await translateSubtitles({
          lines: body.lines,
          sourceLang: body.sourceLang,
          targetLang: body.targetLang,
          includeTransliteration: body.includeTransliteration,
          cache: subtitleCache,
        });
        return {
          sourceLang: body.sourceLang,
          targetLang: body.targetLang,
          translations: result.translations,
          transliterations: result.transliterations,
        };
      } catch {
        return reply
          .code(503)
          .send(fail("TRANSLATE_UNAVAILABLE", "Không thể dịch phụ đề lúc này. Vui lòng thử lại."));
      }
    },
  );

  app.post(
    "/api/v1/subtitles/translate-stream",
    { config: { rateLimit: { max: 180, timeWindow: "1 minute" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const parsed = subtitleTranslateStreamRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send(fail("INVALID_BODY", "Yêu cầu dịch phụ đề không hợp lệ."));
      }
      const body = parsed.data;
      const stream = new PassThrough();
      const abortController = new AbortController();
      reply.raw.on("close", () => {
        if (!reply.raw.writableEnded) {
          abortController.abort();
        }
      });

      reply
        .header("Content-Type", "application/x-ndjson; charset=utf-8")
        .header("X-Accel-Buffering", "no");

      void (async () => {
        try {
          await translateSubtitlesStream({
            items: body.items,
            sourceLang: body.sourceLang,
            targetLang: body.targetLang,
            includeTransliteration: body.includeTransliteration,
            cache: subtitleCache,
            signal: abortController.signal,
            onItem: (event) => {
              if (!stream.destroyed && !stream.writableEnded) {
                stream.write(`${JSON.stringify(event)}\n`);
              }
            },
          });
        } catch {
          // Partial lines already emitted stay valid; client cools down any missing indices
        } finally {
          if (!stream.destroyed && !stream.writableEnded) {
            stream.end();
          }
        }
      })();

      return reply.send(stream);
    },
  );

  app.post(
    "/api/v1/subtitles/align",
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const parsed = subtitleAlignRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply
          .code(400)
          .send(fail("INVALID_BODY", "Yêu cầu ghép nghĩa phụ đề không hợp lệ."));
      }
      const body = parsed.data;
      try {
        const alignments = await alignSubtitles({
          items: body.items,
          sourceLang: body.sourceLang,
          targetLang: body.targetLang,
          cache: subtitleCache,
          localDict,
        });
        return {
          sourceLang: body.sourceLang,
          targetLang: body.targetLang,
          alignments,
        };
      } catch {
        return reply
          .code(503)
          .send(fail("ALIGN_UNAVAILABLE", "Chưa thể ghép nghĩa phụ đề lúc này."));
      }
    },
  );

  app.post(
    "/api/v1/subtitles/lookup",
    { config: { rateLimit: { max: 180, timeWindow: "1 minute" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const parsed = subtitleLookupRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send(fail("INVALID_BODY", "Từ cần tra không hợp lệ."));
      }
      const body = parsed.data;
      try {
        const result: SubtitleLookupResponse = await lookupToken({
          text: body.text,
          context: body.context,
          cueTranslation: body.cueTranslation,
          sourceLang: body.sourceLang,
          targetLang: body.targetLang,
          cache: subtitleCache,
          localDict,
        });
        return result;
      } catch {
        return reply
          .code(503)
          .send(fail("LOOKUP_UNAVAILABLE", "Không tra được từ lúc này. Vui lòng thử lại."));
      }
    },
  );

  app.get("/api/v1/profile/me", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const userId = resolveViewerId(req);
    const profile = recoStore.ensureProfile(userId);
    return recoEngine.buildPersonalProfileInsights({
      userId,
      profile,
      warehouseStore: options.store,
      topLimit: 12,
      eventLimit: 20,
    });
  });

  app.put("/api/v1/profile/me", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = profileUpdateRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .code(400)
        .send(fail("INVALID_PROFILE", "Thông tin hồ sơ không hợp lệ. Vui lòng kiểm tra lại."));
    }
    const patch = parsed.data;
    if (patch.birthDate !== undefined && patch.birthDate !== null) {
      if (!parseValidBirthDate(patch.birthDate)) {
        return reply
          .code(400)
          .send(
            fail(
              "INVALID_BIRTH_DATE",
              "Ngày sinh không hợp lệ (định dạng YYYY-MM-DD, độ tuổi từ 13 trở lên).",
            ),
          );
      }
    }
    if (patch.timezone !== undefined && !isValidTimezone(patch.timezone)) {
      return reply.code(400).send(fail("INVALID_TIMEZONE", "Múi giờ không hợp lệ."));
    }

    const userId = resolveViewerId(req);
    const updated = recoStore.updateProfileMetadata(userId, patch);
    return recoEngine.buildPersonalProfileInsights({
      userId,
      profile: updated,
      warehouseStore: options.store,
      topLimit: 12,
      eventLimit: 20,
    });
  });

  app.get("/api/v1/creator", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = creatorQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_QUERY", "Mã tài khoản kênh không hợp lệ."));
    }
    const query = parsed.data;
    const creator = options.store.getCreator(query.id);
    if (!creator) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy kênh này trong kho video."));
    }
    const userId = resolveViewerId(req);
    const viewerAffinity = recoEngine.getCreatorViewerAffinity({
      userId,
      creator,
      catalog: options.store.getAllIndexedVideos(),
    });
    const items = options.store
      .listCreatorVideos(creator, {
        sort: query.sort,
        format: query.format,
      })
      .map((video) => decorateVideoWithAbr(video));
    return {
      creator: {
        id: creator.id,
        platform: creator.platform,
        displayName: creator.displayName,
        handle: creator.handle,
        profileUrl: creator.profileUrl,
        avatarPosterUrl: creator.avatarPosterUrl,
        stats: {
          videoCount: creator.entries.length,
          pureVideoCount: creator.pureVideoCount,
          photoCount: creator.photoCount,
          totalViews: creator.totalViews,
          totalLikes: creator.totalLikes,
          avgSelectionScore: creator.avgSelectionScore,
          topGrade: creator.topGrade,
        },
        topics: creator.topics,
        viewerAffinity,
      },
      items,
      total: items.length,
      sort: query.sort,
      format: query.format ?? null,
    };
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
    const { watchRatio, reward, axisMultipliers } = computeWatchReward({
      watchSec: body.watchSec,
      durationSec: effectiveDuration,
      maxProgress: body.maxProgress,
      replays: body.replays,
      liked: existing?.liked,
      saved: existing?.saved,
      detailsOpened: Boolean(body.detailsOpened || existing?.detailsOpened),
      signals: body.signals,
    });
    const features = extractVideoFeatures(entry);
    const psych = profileVideoPsychology(entry);
    recoStore.recordWatchEvent({
      userId,
      sessionId: body.sessionId,
      videoKey: body.videoKey,
      watchSec: body.watchSec,
      durationSec: effectiveDuration,
      watchRatio,
      replays: body.replays,
      detailsOpened: body.detailsOpened,
      signals: body.signals,
      axisMultipliers,
      reward,
      features,
      cognitiveTier: psych.cognitiveTier,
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
    const psych = profileVideoPsychology(entry);
    const result = recoStore.recordToggleInteraction({
      userId,
      sessionId: body.sessionId,
      videoKey: body.videoKey,
      kind: "like",
      value: body.value,
      features: extractVideoFeatures(entry),
      cognitiveTier: psych.cognitiveTier,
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
    const psych = profileVideoPsychology(entry);
    const result = recoStore.recordToggleInteraction({
      userId,
      sessionId: body.sessionId,
      videoKey: body.videoKey,
      kind: "save",
      value: body.value,
      features: extractVideoFeatures(entry),
      cognitiveTier: psych.cognitiveTier,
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
    const psych = profileVideoPsychology(entry);
    const result = recoStore.recordDetailsOpen({
      userId,
      sessionId: body.sessionId,
      videoKey: body.videoKey,
      features: extractVideoFeatures(entry),
      cognitiveTier: psych.cognitiveTier,
    });
    return { ok: true, userId, reward: result.reward };
  });

  app.post("/api/v1/events/creator-visit", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = detailsEventRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_EVENT", "Sự kiện xem kênh không hợp lệ."));
    }
    const body = parsed.data;
    const entry = options.store.getIndexedByKey(body.videoKey);
    if (!entry) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy video trong kho."));
    }
    const userId = resolveViewerId(req);
    const psych = profileVideoPsychology(entry);
    const result = recoStore.recordMicroAction({
      userId,
      sessionId: body.sessionId,
      videoKey: body.videoKey,
      action: "creator_visit",
      features: extractVideoFeatures(entry),
      cognitiveTier: psych.cognitiveTier,
    });
    return { ok: true, userId, reward: result.reward };
  });

  app.post("/api/v1/events/external-open", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = detailsEventRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_EVENT", "Sự kiện mở nguồn gốc không hợp lệ."));
    }
    const body = parsed.data;
    const entry = options.store.getIndexedByKey(body.videoKey);
    if (!entry) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy video trong kho."));
    }
    const userId = resolveViewerId(req);
    const psych = profileVideoPsychology(entry);
    const result = recoStore.recordMicroAction({
      userId,
      sessionId: body.sessionId,
      videoKey: body.videoKey,
      action: "external_open",
      features: extractVideoFeatures(entry),
      cognitiveTier: psych.cognitiveTier,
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
    return { items: options.store.getByKeys(keys).map((video) => decorateVideoWithAbr(video)) };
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

  const serveRangeFile = async (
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
      .header("X-Media-Size", String(fileSize))
      .header("Cache-Control", resolveMediaCacheControl(req, sha256));

    const ifRangeRaw =
      typeof req.headers["if-range"] === "string" ? req.headers["if-range"] : undefined;
    const rangeHeader = matchesIfRange(ifRangeRaw, etag) ? req.headers.range : undefined;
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

      // Serve hot head slices (probes, Block 0/1, small clips) straight from RAM LRU with 0 disk I/O
      if (end < MEDIA_HEAD_SLICE_BYTES) {
        const cacheKey = `head:${filePath}\0${fileSize}\0${sha256}`;
        const headBuf = await mediaHeadCache.getOrLoadHead(
          cacheKey,
          filePath,
          fileSize,
          MEDIA_HEAD_SLICE_BYTES,
        );
        if (headBuf && end < headBuf.length) {
          return reply.send(headBuf.subarray(start, end + 1));
        }
      }

      return reply.send(
        fs.createReadStream(filePath, {
          start,
          end,
          highWaterMark: MEDIA_READ_HIGH_WATER_MARK,
        }),
      );
    }

    reply.code(200).header("Content-Length", String(fileSize));
    if (req.method === "HEAD") return reply.send();

    if (fileSize <= MEDIA_HEAD_SLICE_BYTES) {
      const cacheKey = `head:${filePath}\0${fileSize}\0${sha256}`;
      const headBuf = await mediaHeadCache.getOrLoadHead(
        cacheKey,
        filePath,
        fileSize,
        MEDIA_HEAD_SLICE_BYTES,
      );
      if (headBuf && headBuf.length === fileSize) {
        return reply.send(headBuf);
      }
    }

    return reply.send(
      fs.createReadStream(filePath, { highWaterMark: MEDIA_READ_HIGH_WATER_MARK }),
    );
  };

  const serveStaticMediaFile = async (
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
      .header("Cache-Control", resolveMediaCacheControl(req, sha256));

    if (req.headers["if-none-match"] === etag) {
      return reply.code(304).send();
    }

    reply.header("Content-Length", String(fileSize));
    if (req.method === "HEAD") return reply.send();

    if (fileSize <= STATIC_MEDIA_CACHE_MAX_FILE_BYTES) {
      const cacheKey = `static:${filePath}\0${fileSize}\0${sha256}`;
      const cached = await mediaHeadCache.getOrLoadHead(
        cacheKey,
        filePath,
        fileSize,
        STATIC_MEDIA_CACHE_MAX_FILE_BYTES,
      );
      if (cached && cached.length === fileSize) {
        return reply.send(cached);
      }
    }

    return reply.send(
      fs.createReadStream(filePath, { highWaterMark: MEDIA_READ_HIGH_WATER_MARK }),
    );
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

  // Serve HLS Adaptive Bitrate playlists (.m3u8) and segments (.ts) from the bounded LRU ABR cache
  app.route({
    method: ["GET", "HEAD"],
    url: "/api/v1/media/:platform/:postId/hls/:file",
    config: { rateLimit: { max: 4000, timeWindow: "1 minute" } },
    handler: async (req, reply) => {
      if (!abrCache?.enabled) {
        return reply.code(404).send(fail("ABR_DISABLED", "Bộ nhớ đệm ABR hiện đang tắt."));
      }
      const params = req.params as { platform?: string; postId?: string; file?: string };
      const platform = platformSchema.safeParse(params.platform);
      const postId = postIdSchema.safeParse(params.postId);
      const file = typeof params.file === "string" ? params.file : "";
      if (!platform.success || !postId.success || !HLS_FILE_NAME_RE.test(file)) {
        return reply.code(400).send(fail("INVALID_ID", "Tên tệp HLS không hợp lệ."));
      }

      const entry = options.store.getVideo(platform.data, postId.data);
      if (!entry?.videoAssetSha256) {
        return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy video trong kho."));
      }

      const resolved = abrCache.resolveHlsFile(entry.videoAssetSha256, file);
      if (!resolved) {
        if (file === "master.m3u8") {
          const queued = await enqueueEntryForAbr(entry, "high");
          if (queued || abrCache.isEncoding(entry.videoAssetSha256)) {
            reply.header("Cache-Control", "no-store");
            return reply.code(202).send({ ready: false, status: "encoding" });
          }
        }
        return reply.code(404).send(fail("HLS_NOT_READY", "Bản phát thích ứng HLS chưa sẵn sàng."));
      }

      const etag = `"${resolved.cacheKey}-${file}"`;
      reply
        .header("Content-Type", hlsContentType(file))
        .header("ETag", etag)
        .header("Cache-Control", resolveMediaCacheControl(req, entry.videoAssetSha256))
        .header("Content-Length", String(resolved.size));

      if (req.headers["if-none-match"] === etag) {
        return reply.code(304).send();
      }
      if (req.method === "HEAD") return reply.send();

      // Serve HLS playlists & opening segments straight from RAM LRU (0 disk I/O + instant Brotli for manifests)
      const isHotHlsHead =
        file.endsWith(".m3u8") ||
        (resolved.size <= MEDIA_HEAD_SLICE_BYTES &&
          (file.endsWith("_seg_0000.ts") || file.endsWith("_seg_0001.ts")));
      if (isHotHlsHead) {
        const cacheKey = `hls:${resolved.cacheKey}:${file}`;
        const cached = await mediaHeadCache.getOrLoadHead(
          cacheKey,
          resolved.filePath,
          resolved.size,
          MEDIA_HEAD_SLICE_BYTES,
        );
        if (cached && cached.length === resolved.size) {
          return reply.send(cached);
        }
      }

      return reply.send(
        fs.createReadStream(resolved.filePath, { highWaterMark: MEDIA_READ_HIGH_WATER_MARK }),
      );
    },
  });

  // Trigger priority on-demand ABR transcode warmup for upcoming feed videos & query readiness
  app.post(
    "/api/v1/media/abr/warm",
    { config: { rateLimit: { max: 240, timeWindow: "1 minute" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!abrCache?.enabled) {
        return {
          enabled: false,
          readyKeys: [],
          queuedKeys: [],
          usedBytes: 0,
          maxBytes: 0,
          entryCount: 0,
        };
      }
      const parsed = abrWarmRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send(fail("INVALID_BODY", "Danh sách video cần làm nóng ABR không hợp lệ."));
      }
      const readyKeys: string[] = [];
      const queuedKeys: string[] = [];
      for (let i = 0; i < parsed.data.keys.length; i += 1) {
        const key = parsed.data.keys[i]!;
        const entry = options.store.getIndexedByKey(key);
        if (!entry?.videoAssetSha256) continue;
        if (abrCache.hasReady(entry.videoAssetSha256)) {
          readyKeys.push(key);
          continue;
        }
        const priority = i < 3 ? "high" : "background";
        if (await enqueueEntryForAbr(entry, priority)) {
          queuedKeys.push(key);
        }
      }
      const stats = abrCache.getStats();
      return {
        enabled: stats.enabled,
        readyKeys,
        queuedKeys,
        usedBytes: stats.usedBytes,
        maxBytes: stats.maxBytes,
        entryCount: stats.entryCount,
      };
    },
  );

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

    const etag = `"${sub.sha256.slice(0, 24)}-f1"`;
    reply
      .header("Content-Type", "text/vtt; charset=utf-8")
      .header("ETag", etag)
      .header("Cache-Control", mediaCacheControl);

    if (req.headers["if-none-match"] === etag) {
      return reply.code(304).send();
    }

    const raw = await fs.promises.readFile(resolved.filePath, "utf8");
    const isAsrTrack = path.basename(sub.relpath).toLowerCase().startsWith("asr_");
    const parsedForVtt = parseSubtitleCues(raw);
    const cleanedForVtt = filterSubtitleCues(parsedForVtt, {
      isAsrSource: isAsrTrack,
      durationSec: entry.video.durationSec,
      audioType: entry.audioType,
    });
    let vtt =
      cleanedForVtt.length !== parsedForVtt.length
        ? cuesToWebVtt(cleanedForVtt)
        : sub.isSrt
          ? convertSrtToVtt(raw)
          : raw.replace(/^\uFEFF/, "");
    if (isChineseSubtitleContext(sub.lang, vtt.slice(0, 1200))) {
      vtt = simplifyChineseWebVtt(vtt);
    }
    return reply.send(vtt);
  });

  const sendTimelineResponse = async (
    _req: FastifyRequest,
    reply: FastifyReply,
    payload: unknown,
  ) => {
    // Global onSend hook handles Brotli/Gzip compression uniformly
    return reply.header("Content-Type", "application/json; charset=utf-8").send(JSON.stringify(payload));
  };

  // Serve structured OnlyDict-aligned subtitle timeline (pre-translated sub_pack.json + clean VTT/SRT cues)
  // Supports optional progressive chunking via ?offset=<int>&limit=<int> or ?startSec=<float>&limit=<int>.
  app.get("/api/v1/media/:platform/:postId/subtitles/:index/timeline", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const params = req.params as { platform?: string; postId?: string; index?: string };
    const query = req.query as {
      targetLang?: string;
      offset?: string;
      limit?: string;
      startSec?: string;
    };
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

    const targetLang =
      typeof query.targetLang === "string" && /^[a-zA-Z0-9_-]{2,16}$/.test(query.targetLang.trim())
        ? query.targetLang.trim()
        : "vi";

    const hasChunkParams =
      query.offset !== undefined || query.limit !== undefined || query.startSec !== undefined;
    const parsedLimit =
      query.limit !== undefined
        ? Math.max(1, Math.min(500, Math.trunc(Number(query.limit) || 0)))
        : undefined;
    const parsedOffset =
      query.offset !== undefined ? Math.max(0, Math.trunc(Number(query.offset) || 0)) : undefined;
    const parsedStartSec =
      query.startSec !== undefined && Number.isFinite(Number(query.startSec))
        ? Math.max(0, Number(query.startSec))
        : undefined;

    // Prefer pre-generated onlydict.subtitle_pack.v1 when matching this source track
    const packRelCandidate =
      entry.subtitlePackRelpath ??
      path.posix.join(entry.bundleRelpath.replace(/\\/g, "/"), "transcripts/sub_pack.json");
    const resolvedPack = await resolveWarehouseFileAsync(
      options.store.warehouseDir,
      packRelCandidate,
    );

    const timelineCacheKey = `${entry.video.key}:${indexNum}:${sub.sha256}:${entry.subtitlePackSha256 ?? ""}:${resolvedPack ? resolvedPack.size : "raw"}:${targetLang}`;
    let baseTimeline = parsedTimelineCache.get(timelineCacheKey) ?? null;

    if (!baseTimeline) {
      if (resolvedPack) {
        const pack = await readSubtitlePackFile(resolvedPack.filePath);
        if (pack && (!pack.source_relpath || pack.source_relpath === sub.relpath)) {
          baseTimeline = buildTimelineFromPack({
            pack,
            videoKey: entry.video.key,
            trackIndex: indexNum,
            sourceLabel: sub.label,
            targetLang,
            localDict,
            durationSec: entry.video.durationSec,
            audioType: entry.audioType,
          });
        }
      }

      if (!baseTimeline) {
        const resolvedSub = await resolveWarehouseFileAsync(options.store.warehouseDir, sub.relpath);
        if (!resolvedSub) {
          return reply.code(404).send(fail("NOT_FOUND", "Tệp phụ đề không tồn tại."));
        }
        const raw = await fs.promises.readFile(resolvedSub.filePath, "utf8");
        const isAsrTrack = path.basename(sub.relpath).toLowerCase().startsWith("asr_");
        const parsedCues = filterSubtitleCues(parseSubtitleCues(raw), {
          isAsrSource: isAsrTrack,
          durationSec: entry.video.durationSec,
          audioType: entry.audioType,
        });
        const sample = parsedCues
          .slice(0, 30)
          .map((c) => c.text)
          .join("\n");
        const scriptLang = detectScriptLanguage(sample);
        const rawSourceLanguage =
          scriptLang && ["zh", "ja", "ko", "ru", "th", "ar", "he", "hi"].includes(scriptLang)
            ? scriptLang
            : sub.lang !== "auto" && sub.lang !== "und"
              ? sub.lang
              : entry.video.videoLanguage || scriptLang || "auto";
        const simplifySource = isChineseSubtitleContext(rawSourceLanguage, sample);
        const sourceLanguage = simplifySource
          ? normalizeChineseToSimplifiedLangCode(rawSourceLanguage)
          : rawSourceLanguage;
        const cues = simplifySource
          ? parsedCues.map((c) => ({ ...c, text: toSimplifiedChinese(c.text) }))
          : parsedCues;
        const { needsTransliteration, transliterationKind } = resolveTransliterationInfo(
          sourceLanguage,
          sample,
        );
        const isSameLang =
          getBaseLanguageCode(targetLang) !== "auto" &&
          getBaseLanguageCode(targetLang) === getBaseLanguageCode(sourceLanguage);

        baseTimeline = {
          videoKey: entry.video.key,
          trackIndex: indexNum,
          sourceLanguage,
          sourceLabel: sub.label,
          targetLanguage: targetLang,
          needsTransliteration,
          transliterationKind,
          availableTranslations: [],
          hasPretranslated: isSameLang,
          cues,
        };
      }

      putParsedTimelineCache(timelineCacheKey, baseTimeline);
    }

    const totalCues = baseTimeline.cues.length;
    if (!hasChunkParams) {
      const hydrated = hydrateTimelineGlossesFromCache({
        timeline: {
          ...baseTimeline,
          totalCues,
        },
        cache: subtitleCache,
        localDict,
      });
      return sendTimelineResponse(req, reply, hydrated);
    }

    let startOffset = parsedOffset ?? 0;
    if (parsedOffset === undefined && parsedStartSec !== undefined && totalCues > 0) {
      // Binary search for the first cue ending at/after startSec, stepping 2 cues back for smooth seek context
      let lo = 0;
      let hi = totalCues - 1;
      let found = totalCues - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (baseTimeline.cues[mid]!.end >= parsedStartSec) {
          found = mid;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }
      startOffset = Math.max(0, found - 2);
    }
    startOffset = Math.min(startOffset, totalCues);
    const effectiveLimit = parsedLimit ?? Math.max(1, totalCues - startOffset);
    const endOffset = Math.min(totalCues, startOffset + effectiveLimit);
    const slicedCues = baseTimeline.cues.slice(startOffset, endOffset);
    const hasMore = endOffset < totalCues;

    const hydratedChunk = hydrateTimelineGlossesFromCache({
      timeline: {
        ...baseTimeline,
        totalCues,
        chunkOffset: startOffset,
        hasMore,
        cues: slicedCues,
      },
      cache: subtitleCache,
      localDict,
    });
    return sendTimelineResponse(req, reply, hydratedChunk);
  });

  // Serve built React SPA when dist/web exists
  if (options.staticDir && fs.existsSync(options.staticDir)) {
    const resolvedStatic = path.resolve(options.staticDir);
    await app.register(fastifyStatic, {
      root: resolvedStatic,
      prefix: "/",
      wildcard: true,
      preCompressed: true,
      cacheControl: false,
      setHeaders: (res, filePath) => {
        const baseName = path.basename(filePath).replace(/\.(?:br|gz)$/, "");
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else if (baseName === "rub-media-sw.js") {
          res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
          res.setHeader("CDN-Cache-Control", "no-store");
          res.setHeader("Service-Worker-Allowed", "/");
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
