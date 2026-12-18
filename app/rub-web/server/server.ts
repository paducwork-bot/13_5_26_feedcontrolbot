import { DecisionRegistry } from "./reco-decisions.js";
import crypto from "node:crypto";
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
  commentIdSchema,
  createVideoCommentRequestSchema,
  creatorQuerySchema,
  deleteAccountRequestSchema,
  type DesktopOs,
  desktopOsSchema,
  detailsEventRequestSchema,
  exerciseAttemptRequestSchema,
  exerciseCheckpointsRequestSchema,
  exerciseForVideoRequestSchema,
  feedNextRequestSchema,
  feedQuerySchema,
  focusAnchorRequestSchema,
  type FocusLanguage,
  getBaseLanguageCode,
  interactionToggleRequestSchema,
  internalCommentPatchRequestSchema,
  internalCommentsQuerySchema,
  type LearningBadge,
  platformSchema,
  playbackPreferencesPatchSchema,
  postIdSchema,
  profileUpdateRequestSchema,
  type RubFeatureFlags,
  type SsoMode,
  subtitleAlignRequestSchema,
  subtitleLookupRequestSchema,
  type SubtitleLookupResponse,
  subtitleSettingsPatchSchema,
  type SubtitleTimelineResponse,
  subtitleTranslateRequestSchema,
  subtitleTranslateStreamRequestSchema,
  SYSTEM_VOLUME_BRIDGE_PORT,
  type SystemVolumeState,
  systemVolumeUpdateSchema,
  toggleCommentLikeRequestSchema,
  updateVideoCommentRequestSchema,
  userIdSchema,
  userLearningLanguageProfileSchema,
  videoCommentsQuerySchema,
  type WarehouseVideo,
  impressionRequestSchema,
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
  buildAccountSessionSetCookie,
  buildClearSessionCookie,
  type DualAuthResolution,
  isDirectLoopbackRequest,
  isRequestSecure,
  isSameOriginMutation,
  matchAccountByToken,
  resolveAccountsList,
  resolveDualAuthRequest,
} from "./auth.js";
import {
  buildClearOnlyDictBearerCookie,
  DEFAULT_ONLYDICT_API_BASE_URL,
  DEFAULT_ONLYDICT_PUBLIC_URL,
  extractReviewTermsFromLearnerCache,
  OnlyDictBridge,
} from "./onlydict-bridge.js";
import {
  buildAppleAppSiteAssociation,
  DEFAULT_RUB_PUBLIC_URL,
  renderComplianceHtmlPage,
} from "./compliance-pages.js";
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
  buildFocusModeReasonVi,
  computeWatchFocusDelta,
  evaluateEffectiveFocus,
  resolveFeatureFlags,
} from "./focus-state.js";
import {
  computeWatchReward,
  extractVideoFeatures,
  profileVideoPsychology,
  RecommendationEngine,
} from "./reco.js";
import { classifyVideoArchetype, isValidTimezone, parseValidBirthDate } from "./reco-psychology.js";
import {
  generateMidVideoCheckpointsForVideo,
  generateRecallPairForVideo,
  interleaveExercisesIntoFeedV4,
} from "./reco-exercises.js";
import { LearningShadowStore } from "./reco-learning.js";
import {
  DEFAULT_USER_ID,
  deriveUnlinkedOnlyDictUserId,
  ONLYDICT_PROVIDER,
  RecoStore,
} from "./reco-store.js";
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
  learningStore?: LearningShadowStore | null;
  abrCache?: AbrCacheManager | null;
  resolveUserId?: (req: FastifyRequest) => string | null;
  staticDir?: string;
  logger?: boolean;
  accessToken?: string;
  accounts?: readonly AuthAccountConfig[];
  publicAppUrl?: string;
  bypassLoopbackAuth?: boolean;
  ssoMode?: SsoMode;
  onlydictBridge?: OnlyDictBridge | null;
  onlydictApiBaseUrl?: string;
  onlydictPublicUrl?: string;
  allowedLinkOrigins?: readonly string[];
  linkCsrfSecret?: string;
  appleTeamId?: string;
  appleBundleId?: string;
  translateSubtitlesFn?: typeof translateLinesBatch;
  translateSubtitlesStreamFn?: typeof translateLinesStream;
  lookupSubtitleTokenFn?: typeof lookupSubtitleToken;
  alignSubtitlesFn?: typeof alignSubtitleCuesBatch;
  localDict?: LocalDictionaryLookup | null;
  systemVolumeAdapter?: SystemVolumeAdapter;
  hostDesktopOs?: DesktopOs | null;
  featureFlags?: Partial<RubFeatureFlags>;
}

export async function createServer(options: CreateServerOptions): Promise<FastifyInstance> {
  const ownsRecoStore = !options.recoStore;
  const recoStore = options.recoStore ?? new RecoStore(":memory:");
  const ownsLearningStore = options.learningStore === undefined;
  const learningStore =
    options.learningStore !== undefined
      ? options.learningStore
      : new LearningShadowStore(options.store.warehouseDir);
  const featureFlags = resolveFeatureFlags(process.env, options.featureFlags);
  const decisions = new DecisionRegistry();
  const recoEngine = new RecommendationEngine(recoStore, learningStore, featureFlags);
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
  const ssoMode: SsoMode = options.ssoMode ?? "off";
  const publicAppUrl = (options.publicAppUrl ?? process.env.PUBLIC_APP_URL ?? "").trim() || undefined;
  const derivedLinkOrigins = [
    ...(options.allowedLinkOrigins ?? []),
    ...(publicAppUrl ? [publicAppUrl] : []),
  ];
  const onlydictBridge =
    options.onlydictBridge !== undefined
      ? options.onlydictBridge
      : new OnlyDictBridge({
          ssoMode,
          apiBaseUrl: options.onlydictApiBaseUrl ?? DEFAULT_ONLYDICT_API_BASE_URL,
          publicUrl: options.onlydictPublicUrl ?? DEFAULT_ONLYDICT_PUBLIC_URL,
          allowedLinkOrigins: derivedLinkOrigins,
          csrfSecret:
            options.linkCsrfSecret ??
            accounts.map((a) => `${a.userId}:${a.token}`).join("|") ??
            undefined,
        });
  // Contract 1.2: When RUB_SSO_MODE in {dual, sso_required}, force authRequired = true
  // and disable subjectless loopback bypass on protected /api/v1/* user APIs.
  const authEnabled = accounts.length > 0 || ssoMode !== "off";
  const bypassLoopbackAuth =
    ssoMode === "off" ? (options.bypassLoopbackAuth ?? true) : false;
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

  const resolveMediaCacheControl = (
    req: FastifyRequest,
    sha256: string,
    pathVersion?: string,
  ): string => {
    const q = req.query as { v?: unknown } | undefined;
    const queryVersion = typeof q?.v === "string" ? q.v.trim() : "";
    const version = queryVersion || (typeof pathVersion === "string" ? pathVersion.trim() : "");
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

  const decorateVideoWithAbr = (
    video: WarehouseVideo,
    learningBadge?: LearningBadge | null,
  ): WarehouseVideo => {
    const withBadge: WarehouseVideo = learningBadge ? { ...video, learningBadge } : video;
    if (!abrCache?.enabled || !withBadge.videoUrl) return withBadge;
    const entry = options.store.getIndexedByKey(withBadge.key);
    if (!entry?.videoAssetSha256) return withBadge;
    const eligible = isEligibleForAbr({
      sizeBytes: withBadge.videoSizeBytes ?? null,
      durationSec: withBadge.durationSec,
      width: withBadge.width,
      height: withBadge.height,
      videoCodec: withBadge.videoCodec,
    });
    if (!eligible) return withBadge;
    const hlsUrl = `/api/v1/media/${encodeURIComponent(withBadge.platform)}/${encodeURIComponent(withBadge.postId)}/hls/${entry.videoAssetSha256.slice(0, 12)}/master.m3u8`;
    return {
      ...withBadge,
      hlsUrl,
      hlsReady: abrCache.hasReady(entry.videoAssetSha256, withBadge),
    };
  };

  const enqueueEntryForAbr = async (
    entry: IndexedVideo,
    priority: "high" | "background",
  ): Promise<boolean> => {
    if (!abrCache?.enabled || !entry.videoAssetRelpath || !entry.videoAssetSha256) return false;
    if (abrCache.hasReady(entry.videoAssetSha256, entry.video)) return false;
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
    if (ownsLearningStore) learningStore?.close();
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

  // Allow form-urlencoded body ONLY on /api/auth/mobile-pkce-redeem (WKWebView POST fallback).
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (req, body, done) => {
      const pathname = req.url.split("?", 1)[0] ?? req.url;
      if (pathname !== "/api/auth/mobile-pkce-redeem") {
        done(null, {});
        return;
      }
      const params = new URLSearchParams(typeof body === "string" ? body : "");
      done(null, {
        code: params.get("code") ?? "",
        verifier: params.get("verifier") ?? "",
      });
    },
  );

  const authCache = new WeakMap<FastifyRequest, Promise<DualAuthResolution>>();
  const getRequestAuth = (req: FastifyRequest): Promise<DualAuthResolution> => {
    let cached = authCache.get(req);
    if (!cached) {
      cached = resolveDualAuthRequest(req, {
        accounts,
        ssoMode,
        bypassLoopback: bypassLoopbackAuth,
        onlydictBridge,
        recoStore,
      });
      authCache.set(req, cached);
    }
    return cached;
  };

  const inFlightSyncUsers = new Set<string>();
  const AUTO_SYNC_STALE_MS = 90_000;

  const maybeAutoSyncOnlyDict = async (
    canonicalUserId: string,
    auth: DualAuthResolution,
    mode: "await_if_empty" | "await_if_stale" | "background",
  ): Promise<void> => {
    if (!onlydictBridge || !onlydictBridge.enabled) return;
    if (!auth.onlydictCookie || !auth.onlydictIdentity) return;
    void onlydictBridge.flushClozeEvents(
      recoStore, auth.onlydictCookie, canonicalUserId, auth.onlydictIdentity.subjectId,
    ).catch(() => app.log.warn("OnlyDict queue unavailable"));
    const existing = recoStore.getLearnerSyncCache(canonicalUserId);
    if (existing?.syncedAt) {
      const ageMs = Date.now() - Date.parse(existing.syncedAt);
      if (Number.isFinite(ageMs) && ageMs < AUTO_SYNC_STALE_MS) return;
    }
    if (inFlightSyncUsers.has(canonicalUserId)) return;
    const run = (async () => {
      inFlightSyncUsers.add(canonicalUserId);
      try {
        await onlydictBridge.pullLearnerSnapshot(
          auth.onlydictCookie!,
          canonicalUserId,
          auth.onlydictIdentity!,
          recoStore,
        );
      } finally {
        inFlightSyncUsers.delete(canonicalUserId);
      }
    })();
    if (mode === "await_if_stale" || (mode === "await_if_empty" && !existing)) {
      await run;
    } else {
      void run;
    }
  };

  const buildAuthStatusPayload = (auth: DualAuthResolution, user: { userId: string; displayName: string; description: string } | null) => {
    const canLink = Boolean(
      onlydictBridge?.enabled &&
        auth.canLink &&
        auth.rubAccount &&
        auth.onlydictIdentity,
    );
    const linkCsrfToken =
      canLink && onlydictBridge && auth.rubAccount && auth.onlydictIdentity
        ? onlydictBridge.mintLinkCsrfToken(auth.rubAccount.userId, auth.onlydictIdentity.sessionId)
        : null;
    return {
      authRequired: authEnabled,
      authenticated: auth.authenticated,
      isLoopback: auth.isLoopback,
      accountCount: accounts.length,
      user,
      authMethod: auth.method,
      ssoMode,
      onlydictPublicUrl: onlydictBridge?.publicUrl ?? DEFAULT_ONLYDICT_PUBLIC_URL,
      conflict: auth.conflict,
      conflictMessageVi: auth.conflict ? auth.errorMessage : null,
      upstreamUnavailable: auth.upstreamUnavailable,
      canLink,
      linkCsrfToken,
      rubSession: auth.rubAccount
        ? { userId: auth.rubAccount.userId, displayName: auth.rubAccount.displayName }
        : null,
      onlydictSession: auth.onlydictIdentity
        ? {
            authenticated: true,
            subjectId: auth.onlydictIdentity.subjectId,
            email: auth.onlydictIdentity.email,
            name: auth.onlydictIdentity.name,
            isLinked: Boolean(auth.onlydictLinkedCanonicalUserId),
            linkedCanonicalUserId: auth.onlydictLinkedCanonicalUserId,
          }
        : null,
    };
  };

  const resolveViewerIdFromAuth = (req: FastifyRequest, auth: DualAuthResolution): string => {
    const external = options.resolveUserId?.(req)?.trim();
    if (external && userIdSchema.safeParse(external).success) {
      recoStore.ensureProfileExists(external);
      return external;
    }
    if (auth.userId && userIdSchema.safeParse(auth.userId).success) {
      const displayName =
        auth.account?.displayName ??
        auth.onlydictIdentity?.name ??
        auth.onlydictIdentity?.email ??
        undefined;
      const description =
        auth.account?.description ??
        (auth.onlydictIdentity
          ? `Tài khoản OnlyDict (${auth.onlydictIdentity.email ?? auth.onlydictIdentity.subjectId})`
          : undefined);
      recoStore.ensureProfileExists(auth.userId, displayName, description);
      return auth.userId;
    }
    return recoStore.getActiveDefaultUserId();
  };

  const resolveViewerId = async (req: FastifyRequest): Promise<string> => {
    const auth = await getRequestAuth(req);
    return resolveViewerIdFromAuth(req, auth);
  };

  // 2-way host OS system volume sync (macOS / Windows / Linux):
  // - Direct loopback desktop always controls this host machine's own speakers.
  // - Public tunnel allows authenticated `owner` when the client browser OS matches this server host OS.
  // - Other desktop computers (e.g. Windows/Linux visiting a Mac-hosted server) stay isolated from host
  //   speakers and can connect 2-way to their OWN speakers via the local loopback volume bridge (127.0.0.1:3221).
  const canUseHostSystemVolume = async (req: FastifyRequest): Promise<boolean> => {
    const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";
    if (isMobileUserAgent(ua)) return false;
    if (isDirectLoopbackRequest(req)) return true;
    if (!hostDesktopOs || !authEnabled) return false;
    const auth = await getRequestAuth(req);
    if (!auth.authenticated || auth.method === "open") return false;
    const viewerId = resolveViewerIdFromAuth(req, auth);
    return viewerId === DEFAULT_USER_ID && detectDesktopClientOs(ua) === hostDesktopOs;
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

    const isLinkOnlyDictRoute = pathname === "/api/v1/auth/link-onlydict";

    if (isMutating && pathname.startsWith("/api/") && !isLinkOnlyDictRoute) {
      if (!isSameOriginMutation(req, publicAppUrl)) {
        reply.header("Cache-Control", "no-store");
        return reply
          .code(403)
          .send(fail("FORBIDDEN_ORIGIN", "Yêu cầu từ nguồn không hợp lệ."));
      }
    }

    if (authEnabled && pathname.startsWith("/api/v1/") && !isLinkOnlyDictRoute) {
      const auth = await getRequestAuth(req);
      if (!auth.authenticated) {
        reply.header("Cache-Control", "no-store");
        return reply
          .code(auth.statusCode)
          .send(
            fail(
              auth.errorCode ?? "UNAUTHORIZED",
              auth.errorMessage ?? "Vui lòng đăng nhập để truy cập kho video.",
            ),
          );
      }
    }
  });

  // Transparently rotate the encrypted rub_od_bearer cookie whenever OnlyDict refreshes an expired 15m accessToken.
  app.addHook("onSend", async (req, reply, payload) => {
    if (!onlydictBridge?.enabled) return payload;
    const cached = authCache.get(req);
    if (!cached) return payload;
    const auth = await cached.catch(() => null);
    if (!auth?.refreshedOnlyDictBearer) return payload;
    if (reply.getHeader("set-cookie")) return payload;
    const secure = isRequestSecure(req, publicAppUrl);
    reply.header(
      "Set-Cookie",
      onlydictBridge.buildBearerSetCookie(auth.refreshedOnlyDictBearer, secure),
    );
    return payload;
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
    const auth = await getRequestAuth(req);
    let user: { userId: string; displayName: string; description: string } | null = null;
    if (auth.authenticated) {
      const uid = resolveViewerIdFromAuth(req, auth);
      const profile = recoStore.ensureProfile(
        uid,
        auth.account?.displayName ?? auth.onlydictIdentity?.name ?? undefined,
        auth.account?.description,
      );
      user = {
        userId: profile.userId,
        displayName: profile.displayName,
        description: profile.description,
      };
    }
    return buildAuthStatusPayload(auth, user);
  });

  // Single-RTT cold-start bootstrap: collapses auth/status + topics + interactions + settings + initial feed into 1 compressed request
  app.get("/api/bootstrap", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const auth = await getRequestAuth(req);
    if (authEnabled && !auth.authenticated) {
      return {
        auth: buildAuthStatusPayload(auth, null),
      };
    }

    const uid = resolveViewerIdFromAuth(req, auth);
    const profile = recoStore.ensureProfile(
      uid,
      auth.account?.displayName ?? auth.onlydictIdentity?.name ?? undefined,
      auth.account?.description,
    );
    void maybeAutoSyncOnlyDict(uid, auth, "background");
    const systemVolumePromise: Promise<SystemVolumeState | undefined> = (async () => {
      try {
        if (!(await canUseHostSystemVolume(req))) return undefined;
        let timer: NodeJS.Timeout | undefined;
        try {
          const state = await Promise.race([
            systemVolume.read(),
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => resolve(undefined), 250);
              timer.unref?.();
            }),
          ]);
          return state && state.supported && state.source !== "browser" ? state : undefined;
        } finally {
          if (timer) clearTimeout(timer);
        }
      } catch {
        return undefined;
      }
    })();
    const q = req.query as { sessionId?: string; limit?: string; includeExercises?: string };
    const limitRaw = Number(q.limit);
    const limit =
      Number.isFinite(limitRaw) && limitRaw >= 1 && limitRaw <= 30 ? Math.trunc(limitRaw) : 12;
    const sessionId =
      typeof q.sessionId === "string" && q.sessionId.trim().length > 0 && q.sessionId.trim().length <= 80
        ? q.sessionId.trim()
        : undefined;
    const includeExercises = q.includeExercises === "1" || q.includeExercises === "true";

    const allCatalog = options.store.getAllIndexedVideos();
    const rankedMeta = recoEngine.rankCandidatesWithMeta({
      userId: uid,
      candidates: allCatalog,
      allCatalog,
      limit,
      sessionSalt: sessionId ? `${uid}:${sessionId}` : undefined,
    });
    const ranked = rankedMeta.items;
    const hasMore = ranked.length < allCatalog.length;
    const decoratedRanked = ranked.map((item) => {
      enqueueEntryForAbr(item.entry, "background");
      return {
        entry: item.entry,
        video: {
          ...decorateVideoWithAbr(item.entry.video, item.learningBadge),
          decisionId: decisions.issue(uid, sessionId, rankedMeta, item),
        },
      };
    });
    const suppressCloze =
      rankedMeta.activeMode === "chill" &&
      (rankedMeta.activeModeSource === "user_nudge" ||
        rankedMeta.phase === "study_aversion" ||
        rankedMeta.phase === "relief_needed" ||
        rankedMeta.phase === "mood_pivot");
    const interleaved =
      includeExercises && !suppressCloze
        ? await interleaveExercisesIntoFeedV4({
            userId: uid,
            entries: decoratedRanked,
            learningStore,
            recoStore,
            warehouseStore: options.store,
            focusScore: rankedMeta.focusScore,
            focusZone: rankedMeta.focusZone,
            focusLanguage: rankedMeta.focusLanguage,
            exerciseIntensity: rankedMeta.exerciseIntensity,
            recallPairEnabled: featureFlags.recallPairEnabled,
            focusV4Enabled: featureFlags.focusV4Enabled,
          })
        : null;

    const initialSystemVolume = await systemVolumePromise;

    return {
      auth: buildAuthStatusPayload(auth, {
        userId: profile.userId,
        displayName: profile.displayName,
        description: profile.description,
      }),
      topics: options.store.getTopics(),
      interactions: recoStore.getInteractionState(uid),
      subtitleSettings: recoStore.getSubtitleSettings(uid),
      playbackPreferences: recoStore.getPlaybackPreferences(uid),
      ...(initialSystemVolume ? { systemVolume: initialSystemVolume } : {}),
      learningMode: rankedMeta.activeMode,
      learningModeSource: rankedMeta.activeModeSource,
      focusScore: rankedMeta.focusScore,
      focusZone: rankedMeta.focusZone,
      focusLanguage: rankedMeta.focusLanguage,
      availableFocusLanguages: rankedMeta.availableFocusLanguages,
      exerciseIntensity: rankedMeta.exerciseIntensity,
      midVideoMuted: rankedMeta.midVideoMuted,
      featureFlags,
      modeReasonVi: rankedMeta.modeReasonVi,
      feed: {
        items: decoratedRanked.map((d) => d.video),
        ...(interleaved
          ? {
              slides: interleaved.slides,
              exerciseCooldownVideos: interleaved.cooldownVideos,
            }
          : {}),
        activeMode: rankedMeta.activeMode,
        activeModeSource: rankedMeta.activeModeSource,
        focusMomentum: rankedMeta.focusMomentum,
        focusScore: rankedMeta.focusScore,
        focusZone: rankedMeta.focusZone,
        focusLanguage: rankedMeta.focusLanguage,
        availableFocusLanguages: rankedMeta.availableFocusLanguages,
        exerciseIntensity: rankedMeta.exerciseIntensity,
        midVideoMuted: rankedMeta.midVideoMuted,
        featureFlags,
        modeReasonVi: rankedMeta.modeReasonVi,
        total: allCatalog.length,
        nextCursor: hasMore ? ranked.length : null,
        sort: "recommended" as const,
        seed: null,
      },
    };
  });

  // Contract 1.4: Explicit OnlyDict <-> Rub-Web account linking with dedicated strict Origin + CSRF + live dual-session check.
  app.post(
    "/api/v1/auth/link-onlydict",
    { config: { rateLimit: { max: 10, timeWindow: "15 minutes" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!onlydictBridge || !onlydictBridge.enabled) {
        return reply
          .code(400)
          .send(fail("SSO_DISABLED", "Tính năng đồng bộ OnlyDict SSO hiện chưa được bật."));
      }

      // Live dual-session verification (bypassCache: true — NEVER trusts auth-cache at link time!).
      const liveAuth = await resolveDualAuthRequest(req, {
        accounts,
        ssoMode: "dual",
        bypassLoopback: false,
        onlydictBridge,
        recoStore,
        bypassSsoCache: true,
      });

      if (liveAuth.upstreamUnavailable) {
        return reply
          .code(503)
          .send(
            fail(
              "AUTH_UPSTREAM_UNAVAILABLE",
              "Không thể xác thực trực tiếp phiên OnlyDict lúc này. Không thực hiện liên kết.",
            ),
          );
      }

      const rubAccount = liveAuth.rubAccount;
      const onlydictIdentity = liveAuth.onlydictIdentity;
      const onlydictCookie = liveAuth.onlydictCookie;
      if (!rubAccount || !onlydictIdentity || !onlydictCookie) {
        return reply
          .code(401)
          .send(
            fail(
              "DUAL_SESSION_REQUIRED",
              "Cần đồng thời phiên đăng nhập Rub-Web và phiên OnlyDict hợp lệ để thực hiện liên kết.",
            ),
          );
      }

      const body = (req.body ?? {}) as { csrfToken?: unknown };
      const bodyCsrf = typeof body.csrfToken === "string" ? body.csrfToken : undefined;
      const strictCheck = onlydictBridge.validateStrictLinkRequest(
        req,
        rubAccount.userId,
        onlydictIdentity.sessionId,
        bodyCsrf,
      );
      if (!strictCheck.ok) {
        return reply
          .code(403)
          .send(
            fail(
              "FORBIDDEN_LINK_REQUEST",
              "Yêu cầu liên kết tài khoản không vượt qua kiểm tra Origin/CSRF nghiêm ngặt.",
            ),
          );
      }

      const linkRes = recoStore.linkExternalIdentityAtomic({
        provider: ONLYDICT_PROVIDER,
        subjectId: onlydictIdentity.subjectId,
        canonicalUserId: rubAccount.userId,
        externalEmail: onlydictIdentity.email,
        externalName: onlydictIdentity.name,
      });

      if (!linkRes.ok) {
        return reply.code(409).send(fail(linkRes.code, linkRes.message));
      }

      const pullRes = await onlydictBridge.pullLearnerSnapshot(
        onlydictCookie,
        rubAccount.userId,
        onlydictIdentity,
        recoStore,
      );

      const profile = recoStore.ensureProfile(
        rubAccount.userId,
        rubAccount.displayName,
        rubAccount.description,
      );

      return {
        ok: true,
        canonicalUserId: profile.userId,
        subjectId: onlydictIdentity.subjectId,
        alreadyLinkedToSame: linkRes.alreadyLinkedToSame,
        synced: pullRes.ok,
        syncError: pullRes.errorMessage,
        user: {
          userId: profile.userId,
          displayName: profile.displayName,
          description: profile.description,
        },
      };
    },
  );

  app.post("/api/v1/auth/unlink-onlydict", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const userId = await resolveViewerId(req);
    const removed = recoStore.unlinkExternalIdentity(ONLYDICT_PROVIDER, userId);
    return { ok: true, unlinked: removed, userId };
  });

  app.get("/api/v1/onlydict/sync", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const auth = await getRequestAuth(req);
    const userId = resolveViewerIdFromAuth(req, auth);
    if (!onlydictBridge) {
      return reply.code(400).send(fail("SSO_DISABLED", "OnlyDict bridge chưa được cấu hình."));
    }
    return onlydictBridge.buildSyncSummary({
      canonicalUserId: userId,
      recoStore,
      activeOnlyDictIdentity: auth.onlydictIdentity,
    });
  });

  app.post(
    "/api/v1/onlydict/sync",
    { config: { rateLimit: { max: 20, timeWindow: "5 minutes" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!onlydictBridge) {
        return reply.code(400).send(fail("SSO_DISABLED", "OnlyDict bridge chưa được cấu hình."));
      }
      const auth = await getRequestAuth(req);
      const userId = resolveViewerIdFromAuth(req, auth);
      const body = (req.body ?? {}) as { direction?: unknown };
      const direction =
        body.direction === "push" || body.direction === "both" ? body.direction : "pull";

      const onlydictCookie =
        auth.onlydictCookie ??
        onlydictBridge.extractAuthCredential(
          typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
        );
      if (!onlydictCookie) {
        return reply
          .code(401)
          .send(
            fail(
              "ONLYDICT_SESSION_REQUIRED",
              `Chưa phát hiện phiên đăng nhập trên ${onlydictBridge.publicUrl}. Hãy đăng nhập OnlyDict trên cùng trình duyệt rồi thử lại.`,
            ),
          );
      }

      const verifyRes = auth.onlydictIdentity
        ? { status: "valid" as const, identity: auth.onlydictIdentity, fromCache: true }
        : await onlydictBridge.verifySession(onlydictCookie);
      if (verifyRes.status === "unavailable") {
        return reply
          .code(503)
          .send(fail("AUTH_UPSTREAM_UNAVAILABLE", "Máy chủ OnlyDict đang tạm gián đoạn."));
      }
      if (verifyRes.status !== "valid") {
        return reply
          .code(401)
          .send(fail("ONLYDICT_SESSION_EXPIRED", "Phiên OnlyDict đã hết hạn. Vui lòng đăng nhập lại."));
      }

      const linked = recoStore.findExternalLinkBySubject(
        ONLYDICT_PROVIDER,
        verifyRes.identity.subjectId,
      );
      if (linked && linked.canonicalUserId !== userId) {
        return reply
          .code(409)
          .send(
            fail(
              "AUTH_SUBJECT_CONFLICT",
              "Phiên OnlyDict hiện tại thuộc về một hồ sơ Rub-Web khác.",
            ),
          );
      }

      let pushed = false;
      let pushError: string | null = null;
      if (direction === "push" || direction === "both") {
        const currentProfile = recoStore.ensureProfile(userId);
        const existingCache = recoStore.getLearnerSyncCache(userId);
        const pushRes = await onlydictBridge.pushLanguageProfilesToOnlyDict(onlydictCookie, {
          nativeLanguage: existingCache?.nativeLanguage ?? "vi",
          learningProfiles: currentProfile.learningProfiles,
        });
        pushed = pushRes.ok;
        pushError = pushRes.errorMessage;
      }

      let pulled = false;
      let mergedLearningProfiles: ReturnType<typeof recoStore.mergeOnlyDictProfilesIntoViewer> | undefined;
      if (direction === "pull" || direction === "both") {
        const pullRes = await onlydictBridge.pullLearnerSnapshot(
          onlydictCookie,
          userId,
          verifyRes.identity,
          recoStore,
        );
        pulled = pullRes.ok;
        if (pullRes.mergedProfiles) {
          mergedLearningProfiles = pullRes.mergedProfiles;
        }
        if (!pullRes.ok && !pushed) {
          return reply
            .code(502)
            .send(fail("ONLYDICT_SYNC_FAILED", pullRes.errorMessage ?? "Đồng bộ OnlyDict thất bại."));
        }
      }

      const summary = onlydictBridge.buildSyncSummary({
        canonicalUserId: userId,
        recoStore,
        activeOnlyDictIdentity: verifyRes.identity,
      });

      return {
        ok: pulled || pushed,
        pulled,
        pushed,
        pushError,
        ...(mergedLearningProfiles ? { mergedLearningProfiles } : {}),
        summary,
      };
    },
  );

  const mobileAuthTickets = new Map<
    string,
    { setCookies: string[]; expiresAtMs: number }
  >();
  const mintMobileAuthTicket = (setCookies: string[]): string => {
    const now = Date.now();
    for (const [k, v] of mobileAuthTickets) {
      if (v.expiresAtMs <= now) mobileAuthTickets.delete(k);
    }
    while (mobileAuthTickets.size >= 128) {
      const oldest = mobileAuthTickets.keys().next().value;
      if (!oldest) break;
      mobileAuthTickets.delete(oldest);
    }
    const ticket = crypto.randomBytes(32).toString("hex");
    mobileAuthTickets.set(ticket, { setCookies, expiresAtMs: now + 60_000 });
    return ticket;
  };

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
      const body = (req.body ?? {}) as { token?: unknown; issueMobileTicket?: unknown };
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
      const sessionCookie = buildAccountSessionSetCookie(matched, secure);
      reply.header("Set-Cookie", sessionCookie);
      const mobileTicket =
        body.issueMobileTicket === true ? mintMobileAuthTicket([sessionCookie]) : undefined;
      return {
        ok: true,
        authenticated: true,
        user: {
          userId: profile.userId,
          displayName: profile.displayName,
          description: profile.description,
        },
        ...(mobileTicket ? { mobileTicket } : {}),
      };
    },
  );

  // First-party OnlyDict ecosystem login (Guideline 4.8): authenticates directly against
  // OnlyDict /api/native-auth and stores an encrypted HttpOnly rub_od_bearer session cookie.
  app.post(
    "/api/auth/onlydict-login",
    { config: { rateLimit: { max: 10, timeWindow: "15 minutes" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!onlydictBridge?.enabled) {
        return reply
          .code(400)
          .send(fail("SSO_DISABLED", "Đăng nhập OnlyDict chưa được bật trên máy chủ này."));
      }
      const body = (req.body ?? {}) as {
        email?: unknown;
        password?: unknown;
        issueMobileTicket?: unknown;
      };
      const email = typeof body.email === "string" ? body.email.trim() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!email || !email.includes("@") || !password) {
        return reply
          .code(400)
          .send(fail("INVALID_INPUT", "Vui lòng nhập đầy đủ email và mật khẩu OnlyDict."));
      }

      const loginRes = await onlydictBridge.loginWithOnlyDictPassword(email, password);
      if (!loginRes.ok || !loginRes.accessToken || !loginRes.user) {
        return reply
          .code(loginRes.statusCode)
          .send(
            fail(
              loginRes.statusCode === 401
                ? "INVALID_CREDENTIALS"
                : loginRes.statusCode === 429
                  ? "RATE_LIMITED"
                  : "AUTH_UPSTREAM_UNAVAILABLE",
              loginRes.errorMessage ?? "Không thể đăng nhập bằng tài khoản OnlyDict.",
            ),
          );
      }

      const existingLink = recoStore.findExternalLinkBySubject(ONLYDICT_PROVIDER, loginRes.user.id);
      const canonicalUserId =
        existingLink?.canonicalUserId ?? deriveUnlinkedOnlyDictUserId(loginRes.user.id);
      const displayName = loginRes.user.name || loginRes.user.email || "OnlyDict Learner";
      const description = `Tài khoản OnlyDict (${loginRes.user.email ?? loginRes.user.id})`;
      const profile = recoStore.ensureProfile(canonicalUserId, displayName, description);

      const secure = isRequestSecure(req, publicAppUrl);
      const setCookies = [
        onlydictBridge.buildBearerSetCookie(
          {
            accessToken: loginRes.accessToken,
            refreshToken: loginRes.refreshToken,
            expiresAtSec: loginRes.expiresAtSec,
            clientOrigin: loginRes.clientOrigin ?? "onlydict://auth",
          },
          secure,
        ),
        buildClearSessionCookie(secure),
      ];
      reply.header("Set-Cookie", setCookies);
      const mobileTicket =
        body.issueMobileTicket === true ? mintMobileAuthTicket(setCookies) : undefined;

      return {
        ok: true,
        authenticated: true,
        user: {
          userId: profile.userId,
          displayName: profile.displayName,
          description: profile.description,
        },
        ...(mobileTicket ? { mobileTicket } : {}),
      };
    },
  );

  // First-party PKCE exchange for Rub iOS app-to-app SSO handoff (OnlyDict app / onlydict.com -> rub://auth/callback)
  app.post(
    "/api/auth/onlydict-exchange",
    { config: { rateLimit: { max: 20, timeWindow: "15 minutes" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!onlydictBridge?.enabled) {
        return reply
          .code(400)
          .send(fail("SSO_DISABLED", "Đăng nhập OnlyDict chưa được bật trên máy chủ này."));
      }
      const body = (req.body ?? {}) as {
        code?: unknown;
        verifier?: unknown;
        issueMobileTicket?: unknown;
      };
      const code = typeof body.code === "string" ? body.code.trim() : "";
      const verifier = typeof body.verifier === "string" ? body.verifier.trim() : "";
      if (!/^[A-Za-z0-9_-]{43}$/.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
        return reply
          .code(400)
          .send(fail("INVALID_INPUT", "Mã xác thực OnlyDict không hợp lệ."));
      }

      const exchangeRes = await onlydictBridge.exchangeOnlyDictAuthCode(code, verifier, "rub://auth");
      if (!exchangeRes.ok || !exchangeRes.accessToken || !exchangeRes.user) {
        return reply
          .code(exchangeRes.statusCode)
          .send(
            fail(
              exchangeRes.statusCode === 401
                ? "INVALID_CREDENTIALS"
                : exchangeRes.statusCode === 429
                  ? "RATE_LIMITED"
                  : "AUTH_UPSTREAM_UNAVAILABLE",
              exchangeRes.errorMessage ?? "Không thể hoàn tất xác thực từ OnlyDict.",
            ),
          );
      }

      const existingLink = recoStore.findExternalLinkBySubject(
        ONLYDICT_PROVIDER,
        exchangeRes.user.id,
      );
      const canonicalUserId =
        existingLink?.canonicalUserId ?? deriveUnlinkedOnlyDictUserId(exchangeRes.user.id);
      const displayName = exchangeRes.user.name || exchangeRes.user.email || "OnlyDict Learner";
      const description = `Tài khoản OnlyDict (${exchangeRes.user.email ?? exchangeRes.user.id})`;
      const profile = recoStore.ensureProfile(canonicalUserId, displayName, description);

      const secure = isRequestSecure(req, publicAppUrl);
      const setCookies = [
        onlydictBridge.buildBearerSetCookie(
          {
            accessToken: exchangeRes.accessToken,
            refreshToken: exchangeRes.refreshToken,
            expiresAtSec: exchangeRes.expiresAtSec,
            clientOrigin: "rub://auth",
          },
          secure,
        ),
        buildClearSessionCookie(secure),
      ];
      reply.header("Set-Cookie", setCookies);
      const mobileTicket =
        body.issueMobileTicket === true ? mintMobileAuthTicket(setCookies) : undefined;

      return {
        ok: true,
        authenticated: true,
        user: {
          userId: profile.userId,
          displayName: profile.displayName,
          description: profile.description,
        },
        ...(mobileTicket ? { mobileTicket } : {}),
      };
    },
  );

  // One-time 60s cookie handoff from native Expo iOS shell into WKWebView
  app.get("/api/auth/mobile-redeem", async (req, reply) => {
    reply
      .header("Cache-Control", "no-store")
      .header("Referrer-Policy", "no-referrer");
    const rawTicket = String((req.query as { ticket?: unknown })?.ticket ?? "").trim();
    const entry = /^[a-f0-9]{64}$/i.test(rawTicket) ? mobileAuthTickets.get(rawTicket) : undefined;
    if (entry) {
      mobileAuthTickets.delete(rawTicket);
      if (entry.expiresAtMs > Date.now()) {
        reply.header("Set-Cookie", entry.setCookies);
      }
    }
    return reply.redirect("/");
  });

  // WKWebView POST fallback when iOS URLSession hits transient TLS errors during app-switch resume.
  // Keeps PKCE code & verifier strictly inside the encrypted POST body (never in URL query/history).
  app.post(
    "/api/auth/mobile-pkce-redeem",
    { config: { rateLimit: { max: 20, timeWindow: "15 minutes" } } },
    async (req, reply) => {
      reply
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer");
      if (!onlydictBridge?.enabled) {
        return reply.code(303).redirect("/");
      }
      const body = (req.body ?? {}) as { code?: unknown; verifier?: unknown };
      const code = typeof body.code === "string" ? body.code.trim() : "";
      const verifier = typeof body.verifier === "string" ? body.verifier.trim() : "";
      if (!/^[A-Za-z0-9_-]{43}$/.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
        return reply.code(303).redirect("/");
      }
      const exchangeRes = await onlydictBridge.exchangeOnlyDictAuthCode(code, verifier, "rub://auth");
      if (!exchangeRes.ok || !exchangeRes.accessToken || !exchangeRes.user) {
        return reply.code(303).redirect("/");
      }
      const existingLink = recoStore.findExternalLinkBySubject(
        ONLYDICT_PROVIDER,
        exchangeRes.user.id,
      );
      const canonicalUserId =
        existingLink?.canonicalUserId ?? deriveUnlinkedOnlyDictUserId(exchangeRes.user.id);
      const displayName = exchangeRes.user.name || exchangeRes.user.email || "OnlyDict Learner";
      const description = `Tài khoản OnlyDict (${exchangeRes.user.email ?? exchangeRes.user.id})`;
      recoStore.ensureProfile(canonicalUserId, displayName, description);

      const secure = isRequestSecure(req, publicAppUrl);
      reply.header("Set-Cookie", [
        onlydictBridge.buildBearerSetCookie(
          {
            accessToken: exchangeRes.accessToken,
            refreshToken: exchangeRes.refreshToken,
            expiresAtSec: exchangeRes.expiresAtSec,
            clientOrigin: "rub://auth",
          },
          secure,
        ),
        buildClearSessionCookie(secure),
      ]);
      return reply.code(303).redirect("/");
    },
  );

  app.post("/api/auth/logout", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const cred = onlydictBridge?.extractAuthCredential(
      typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
    );
    if (cred) {
      onlydictBridge?.invalidateCookieCache(cred.cacheKey);
      if (cred.authKind === "bearer" && cred.bearerToken) {
        void onlydictBridge?.revokeBearerSession(cred.bearerToken);
      }
    }
    const secure = isRequestSecure(req, publicAppUrl);
    reply.header("Set-Cookie", [
      buildClearSessionCookie(secure),
      buildClearOnlyDictBearerCookie(secure),
    ]);
    return { ok: true, authenticated: false, user: null };
  });

  // Apple App Store Guideline 5.1.1(v): In-app permanent account & personal data deletion
  const handleDeleteAccount = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    const auth = await getRequestAuth(req);
    let targetUserId: string | null = null;
    if (authEnabled) {
      if (!auth.authenticated) {
        return reply
          .code(auth.statusCode)
          .send(
            fail(
              auth.errorCode ?? "UNAUTHORIZED",
              auth.errorMessage ?? "Vui lòng đăng nhập để xóa dữ liệu tài khoản.",
            ),
          );
      }
      if (!auth.userId || !userIdSchema.safeParse(auth.userId).success) {
        return reply
          .code(401)
          .send(fail("UNAUTHORIZED", "Cần xác thực tài khoản cụ thể trước khi xóa dữ liệu."));
      }
      targetUserId = auth.userId;
    } else {
      const resolved = options.resolveUserId?.(req)?.trim() ?? "";
      if (!resolved || !userIdSchema.safeParse(resolved).success) {
        return reply
          .code(401)
          .send(fail("UNAUTHORIZED", "Vui lòng đăng nhập để xóa dữ liệu tài khoản."));
      }
      targetUserId = resolved;
    }

    const parsedBody = deleteAccountRequestSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return reply
        .code(400)
        .send(
          fail(
            "INVALID_CONFIRMATION",
            "Vui lòng nhập chính xác DELETE để xác nhận xóa toàn bộ dữ liệu tài khoản.",
          ),
        );
    }

    const deletion = recoStore.deleteUserAccountData(targetUserId);
    decisions.clearUser(targetUserId);
    if (auth.onlydictCookie) {
      onlydictBridge?.invalidateCookieCache(auth.onlydictCookie.cacheKey);
      if (auth.onlydictCookie.authKind === "bearer" && auth.onlydictCookie.bearerToken) {
        void onlydictBridge?.revokeBearerSession(auth.onlydictCookie.bearerToken);
      }
    }
    const secure = isRequestSecure(req, publicAppUrl);
    reply.header("Set-Cookie", [
      buildClearSessionCookie(secure),
      buildClearOnlyDictBearerCookie(secure),
    ]);
    const odOrigin = (onlydictBridge?.publicUrl ?? DEFAULT_ONLYDICT_PUBLIC_URL).replace(/\/+$/, "");
    return {
      ok: true,
      deleted: true,
      userId: targetUserId,
      deletedProfileRow: deletion.deletedProfileRow,
      unlinkedOnlyDict: deletion.unlinkedOnlyDict,
      onlydictAccountUrl: `${odOrigin}/settings`,
    };
  };

  app.delete("/api/account", handleDeleteAccount);
  app.delete("/api/v1/account", handleDeleteAccount);

  // Apple Universal Links & App Store public compliance routes
  app.get("/.well-known/apple-app-site-association", async (_req, reply) => {
    reply
      .header("Content-Type", "application/json; charset=utf-8")
      .header("Cache-Control", "public, max-age=3600");
    return buildAppleAppSiteAssociation({
      teamId: options.appleTeamId ?? process.env.APPLE_TEAM_ID,
      bundleId: options.appleBundleId ?? process.env.APPLE_APP_BUNDLE_IDENTIFIER,
    });
  });

  for (const kind of ["privacy", "terms", "support"] as const) {
    app.get(`/${kind}`, async (_req, reply) => {
      const html = renderComplianceHtmlPage(kind, {
        publicAppUrl: publicAppUrl ?? DEFAULT_RUB_PUBLIC_URL,
        onlydictPublicUrl: onlydictBridge?.publicUrl ?? DEFAULT_ONLYDICT_PUBLIC_URL,
      });
      reply
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Cache-Control", "public, max-age=300");
      return reply.send(html);
    });
  }

  app.get("/api/health", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const auth = await getRequestAuth(req);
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
      ssoMode,
      accountCount: accounts.length,
      warehouse: info,
      ...(abrCache ? { abr: abrCache.getStats() } : {}),
      activeProfileId: resolveViewerIdFromAuth(req, auth),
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

    const userId = await resolveViewerId(req);
    const filtered = options.store.filterCatalog(query);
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
    const rankedMeta = recoEngine.rankCandidatesWithMeta({
      userId,
      candidates: filtered,
      allCatalog: options.store.getAllIndexedVideos(),
      limit: needed,
      planOffset: excludeKeys.size,
      excludeKeys,
      durationTier: query.durationTier,
      learningModeOverride: query.learningMode,
      focusLanguageOverride: query.focusLanguage,
      sessionSalt: query.sessionId ? `${userId}:${query.sessionId}` : undefined,
    });
    const ranked = rankedMeta.items;
    const page = useExcludePaging ? ranked : ranked.slice(query.cursor, query.cursor + query.limit);
    const hasMore = useExcludePaging
      ? page.length < remainingTotal
      : query.cursor + page.length < remainingTotal;

    const decoratedPage = page.map((item) => {
      enqueueEntryForAbr(item.entry, "background");
      return {
        entry: item.entry,
        video: {
          ...decorateVideoWithAbr(item.entry.video, item.learningBadge),
          decisionId: decisions.issue(userId, query.sessionId, rankedMeta, item),
        },
      };
    });
    const suppressCloze =
      rankedMeta.activeMode === "chill" &&
      (rankedMeta.activeModeSource === "user_nudge" ||
        rankedMeta.phase === "study_aversion" ||
        rankedMeta.phase === "relief_needed" ||
        rankedMeta.phase === "mood_pivot");
    const interleaved =
      query.includeExercises && !suppressCloze
        ? await interleaveExercisesIntoFeedV4({
            userId,
            entries: decoratedPage,
            learningStore,
            recoStore,
            warehouseStore: options.store,
            focusScore: rankedMeta.focusScore,
            focusZone: rankedMeta.focusZone,
            focusLanguage: rankedMeta.focusLanguage,
            exerciseIntensity: rankedMeta.exerciseIntensity,
            recallPairEnabled: featureFlags.recallPairEnabled,
            focusV4Enabled: featureFlags.focusV4Enabled,
          })
        : null;

    return {
      items: decoratedPage.map((d) => d.video),
      ...(interleaved
        ? {
            slides: interleaved.slides,
            exerciseCooldownVideos: interleaved.cooldownVideos,
          }
        : {}),
      activeMode: rankedMeta.activeMode,
      activeModeSource: rankedMeta.activeModeSource,
      focusMomentum: rankedMeta.focusMomentum,
      focusScore: rankedMeta.focusScore,
      focusZone: rankedMeta.focusZone,
      focusLanguage: rankedMeta.focusLanguage,
      availableFocusLanguages: rankedMeta.availableFocusLanguages,
      exerciseIntensity: rankedMeta.exerciseIntensity,
      midVideoMuted: rankedMeta.midVideoMuted,
      featureFlags,
      modeReasonVi: rankedMeta.modeReasonVi,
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
    const userId = await resolveViewerId(req);
    const filtered = options.store.filterCatalog(body);
    const excludeKeys = new Set(body.excludeKeys);
    const recentShownEntries = body.recentKeys
      .map((k) => options.store.getIndexedByKey(k))
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

    const remainingTotal = filtered.filter((entry) => !excludeKeys.has(entry.video.key)).length;
    const rankedMeta = recoEngine.rankCandidatesWithMeta({
      userId,
      candidates: filtered,
      allCatalog: options.store.getAllIndexedVideos(),
      limit: body.limit,
      excludeKeys,
      recentShownEntries,
      planOffset: body.planOffset ?? excludeKeys.size,
      previousPlan: decisions.resolve(userId, {
        decisionId: body.previousDecisionId,
        videoKey: body.recentKeys.at(-1) ?? "",
        sessionId: body.sessionId,
      }),
      durationTier: body.durationTier,
      learningModeOverride: body.learningMode,
      focusLanguageOverride: body.focusLanguage,
      sessionSalt: body.sessionId ? `${userId}:${body.sessionId}` : undefined,
    });
    const ranked = rankedMeta.items;

    const decoratedRanked = ranked.map((item) => {
      enqueueEntryForAbr(item.entry, "background");
      return {
        entry: item.entry,
        video: {
          ...decorateVideoWithAbr(item.entry.video, item.learningBadge),
          decisionId: decisions.issue(userId, body.sessionId, rankedMeta, item),
        },
      };
    });
    const suppressCloze =
      rankedMeta.activeMode === "chill" &&
      (rankedMeta.activeModeSource === "user_nudge" ||
        rankedMeta.phase === "study_aversion" ||
        rankedMeta.phase === "relief_needed" ||
        rankedMeta.phase === "mood_pivot");
    const interleaved =
      body.includeExercises && !suppressCloze
        ? await interleaveExercisesIntoFeedV4({
            userId,
            entries: decoratedRanked,
            learningStore,
            recoStore,
            warehouseStore: options.store,
            focusScore: rankedMeta.focusScore,
            focusZone: rankedMeta.focusZone,
            focusLanguage: rankedMeta.focusLanguage,
            exerciseIntensity: rankedMeta.exerciseIntensity,
            recallPairEnabled: featureFlags.recallPairEnabled,
            focusV4Enabled: featureFlags.focusV4Enabled,
          })
        : null;

    return {
      items: decoratedRanked.map((d) => d.video),
      ...(interleaved
        ? {
            slides: interleaved.slides,
            exerciseCooldownVideos: interleaved.cooldownVideos,
          }
        : {}),
      activeMode: rankedMeta.activeMode,
      activeModeSource: rankedMeta.activeModeSource,
      focusMomentum: rankedMeta.focusMomentum,
      focusScore: rankedMeta.focusScore,
      focusZone: rankedMeta.focusZone,
      focusLanguage: rankedMeta.focusLanguage,
      availableFocusLanguages: rankedMeta.availableFocusLanguages,
      exerciseIntensity: rankedMeta.exerciseIntensity,
      midVideoMuted: rankedMeta.midVideoMuted,
      featureFlags,
      modeReasonVi: rankedMeta.modeReasonVi,
      total: filtered.length,
      nextCursor: ranked.length < remainingTotal ? excludeKeys.size + ranked.length : null,
      sort: "recommended" as const,
      seed: null,
    };
  });

  // Contract 2.1: Strictly server-graded Cloze attempt inside ONE SQLite BEGIN IMMEDIATE transaction + idempotent outbox.
  app.post(
    "/api/v1/exercises/attempt",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const parsed = exerciseAttemptRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply
          .code(400)
          .send(fail("INVALID_EXERCISE_ATTEMPT", "Dữ liệu nộp bài tập không hợp lệ."));
      }
      const body = parsed.data;
      const hasOrderAnswer = Array.isArray(body.selectedOrder) && body.selectedOrder.length > 0;
      if (!body.skipped && !body.selectedOptionId && !hasOrderAnswer) {
        return reply
          .code(400)
          .send(fail("OPTION_REQUIRED", "Vui lòng chọn một đáp án hoặc bấm Bỏ qua."));
      }

      const auth = await getRequestAuth(req);
      const userId = resolveViewerIdFromAuth(req, auth);
      const graded = recoStore.gradeExerciseSubmissionAtomic({
        userId,
        instanceId: body.instanceId,
        submissionId: body.submissionId,
        exerciseVersion: body.exerciseVersion,
        selectedOptionId: body.skipped ? null : (body.selectedOptionId ?? null),
        selectedOrder: body.skipped ? null : (body.selectedOrder ?? null),
        skipped: body.skipped,
        responseMs: body.responseMs,
        onlydictSubjectId: auth.onlydictIdentity?.subjectId ?? null,
      });

      if (!graded.ok) {
        return reply.code(graded.statusCode).send(fail(graded.code, graded.message));
      }

      let outboxDelivered = graded.response.outboxDelivered;
      if (
        graded.outboxEvent &&
        onlydictBridge?.enabled &&
        auth.onlydictCookie &&
        auth.onlydictIdentity?.subjectId === graded.outboxEvent.onlydictSubjectId
      ) {
        const EXERCISE_OUTBOX_FLUSH_BUDGET_MS = 1_200;
        const flushPromise = onlydictBridge
          .flushClozeEvents(
            recoStore,
            auth.onlydictCookie,
            userId,
            auth.onlydictIdentity.subjectId,
            graded.outboxEvent.eventId,
          )
          .catch(() => false);
        let budgetTimer: ReturnType<typeof setTimeout> | null = null;
        try {
          outboxDelivered = await Promise.race([
            flushPromise,
            new Promise<boolean>((resolve) => {
              budgetTimer = setTimeout(() => resolve(false), EXERCISE_OUTBOX_FLUSH_BUDGET_MS);
              budgetTimer.unref?.();
            }),
          ]);
        } finally {
          if (budgetTimer !== null) clearTimeout(budgetTimer);
        }
      }

      return {
        ...graded.response,
        outboxDelivered,
      };
    },
  );

  // Phase 2: Mid-Video Quick Checkpoints anchored to clean cue boundaries & bestWindows
  app.post(
    "/api/v1/exercises/checkpoints",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const parsed = exerciseCheckpointsRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send(fail("INVALID_BODY", "Mã video không hợp lệ."));
      }
      if (!featureFlags.midVideoCheckEnabled) {
        return { ok: true, checkpoints: [], muted: false, reason: "feature_disabled" };
      }
      if (!learningStore) {
        return { ok: true, checkpoints: [], muted: false, reason: "learning_store_unavailable" };
      }
      const entry = options.store.getIndexedByKey(parsed.data.videoKey);
      if (!entry) {
        return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy video trong kho."));
      }
      const userId = await resolveViewerId(req);
      const profile = recoStore.ensureProfile(userId);
      const learnerCache = recoStore.getLearnerSyncCache(userId);
      const focusState = evaluateEffectiveFocus(recoStore.getFocusState(userId), {
        nowMs: Date.now(),
        timezone: profile.timezone,
        learnVsFunSlider: profile.tastePrefs.learnVsFun,
        learningActive: profile.learningProfiles.some((p) => p.code === "en" || p.code === "zh"),
        defaultFocusLanguage: recoStore.resolveDefaultFocusLanguage(profile),
      });
      const result = await generateMidVideoCheckpointsForVideo({
        userId,
        entry,
        learningProfiles: profile.learningProfiles,
        learnerCache,
        learningStore,
        recoStore,
        warehouseStore: options.store,
        focusScore: focusState.score,
        focusZone: focusState.zone,
        focusLanguage: focusState.focusLanguage,
        exerciseIntensity: focusState.exerciseIntensity,
        midVideoMuted: focusState.midVideoMuted,
        midVideoCheckEnabled: featureFlags.midVideoCheckEnabled,
        decoratedVideo: decorateVideoWithAbr(entry.video),
      });
      return {
        ok: true,
        checkpoints: result.checkpoints,
        muted: result.muted,
        reason: result.reason,
      };
    },
  );

  // On-demand Contextual Video Cloze / 2-Slide Rapid Recall Pair for long videos (> 3 min)
  // after finishing or sustained watch. Preserves `exercise` for v3.1 clients and adds `exercises`.
  app.post(
    "/api/v1/exercises/for-video",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const parsed = exerciseForVideoRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send(fail("INVALID_BODY", "Mã video không hợp lệ."));
      }
      if (!learningStore) {
        return { ok: true, exercise: null, exercises: [], reason: "learning_store_unavailable" };
      }
      const entry = options.store.getIndexedByKey(parsed.data.videoKey);
      if (!entry) {
        return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy video trong kho."));
      }
      const userId = await resolveViewerId(req);
      const profile = recoStore.ensureProfile(userId);
      const learnerCache = recoStore.getLearnerSyncCache(userId);
      const focusState = evaluateEffectiveFocus(recoStore.getFocusState(userId), {
        nowMs: Date.now(),
        timezone: profile.timezone,
        learnVsFunSlider: profile.tastePrefs.learnVsFun,
        learningActive: profile.learningProfiles.some((p) => p.code === "en" || p.code === "zh"),
        defaultFocusLanguage: recoStore.resolveDefaultFocusLanguage(profile),
      });
      const defaultPairEligible =
        featureFlags.focusV4Enabled &&
        featureFlags.recallPairEnabled &&
        focusState.score >= 65 &&
        focusState.exerciseIntensity >= 0.35;
      const desiredCount: 1 | 2 =
        parsed.data.count !== undefined
          ? parsed.data.count >= 2 && featureFlags.recallPairEnabled
            ? 2
            : 1
          : defaultPairEligible
            ? 2
            : 1;
      const result = await generateRecallPairForVideo({
        userId,
        entry,
        learningProfiles: profile.learningProfiles,
        learnerCache,
        learningStore,
        recoStore,
        warehouseStore: options.store,
        decoratedVideo: decorateVideoWithAbr(entry.video),
        desiredCount,
        requiredLanguage:
          featureFlags.focusV4Enabled && focusState.zone === "focus"
            ? focusState.focusLanguage
            : null,
        allowRecentlySeen: true,
      });
      return {
        ok: true,
        exercise: result.exercises[0] ?? null,
        exercises: result.exercises,
        reason: result.reason,
      };
    },
  );

  app.get("/api/v1/interactions/state", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const userId = await resolveViewerId(req);
    return recoStore.getInteractionState(userId);
  });

  app.get("/api/v1/settings/subtitles", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const userId = await resolveViewerId(req);
    return recoStore.getSubtitleSettings(userId);
  });

  app.put("/api/v1/settings/subtitles", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = subtitleSettingsPatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_SETTINGS", "Cài đặt phụ đề không hợp lệ."));
    }
    const userId = await resolveViewerId(req);
    return recoStore.upsertSubtitleSettings(userId, parsed.data);
  });

  app.get("/api/v1/settings/playback", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const userId = await resolveViewerId(req);
    return recoStore.getPlaybackPreferences(userId);
  });

  app.put("/api/v1/settings/playback", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = playbackPreferencesPatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_SETTINGS", "Cài đặt phát video không hợp lệ."));
    }
    const userId = await resolveViewerId(req);
    return recoStore.upsertPlaybackPreferences(userId, parsed.data);
  });

  app.get("/api/v1/system/volume", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!(await canUseHostSystemVolume(req))) {
      return { supported: false, volume: 1, muted: false, source: "browser" as const };
    }
    return systemVolume.read();
  });

  app.put("/api/v1/system/volume", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!(await canUseHostSystemVolume(req))) {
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
        // Auto 2-way sync: forward subtitle lookup events silently to OnlyDict (/api/lookup-events)
        // when the viewer has an active OnlyDict session (never blocks popover latency!).
        if (onlydictBridge?.enabled) {
          const auth = await getRequestAuth(req);
          if (auth.onlydictCookie && auth.onlydictIdentity) {
            void onlydictBridge.recordLookupEventToOnlyDict(auth.onlydictCookie, {
              query: result.text,
              sourceLanguage: result.detectedSourceLang ?? body.sourceLang ?? null,
              targetLanguage: body.targetLang ?? "vi",
              meaning: result.translation,
              phonetic: result.pronunciation ?? null,
              provider: result.provider,
              sourceUrl: publicAppUrl ?? DEFAULT_RUB_PUBLIC_URL,
            });
          }
        }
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
    const auth = await getRequestAuth(req);
    const userId = resolveViewerIdFromAuth(req, auth);
    await maybeAutoSyncOnlyDict(userId, auth, "await_if_stale");
    const profile = recoStore.ensureProfile(userId);
    const insights = recoEngine.buildPersonalProfileInsights({
      userId,
      profile,
      warehouseStore: options.store,
      topLimit: 12,
      eventLimit: 20,
    });
    return {
      ...insights,
      onlydictSync: onlydictBridge
        ? onlydictBridge.buildSyncSummary({
            canonicalUserId: userId,
            recoStore,
            activeOnlyDictIdentity: auth.onlydictIdentity,
          })
        : null,
    };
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

    const auth = await getRequestAuth(req);
    const userId = resolveViewerIdFromAuth(req, auth);
    const updated = recoStore.updateProfileMetadata(userId, patch);

    // Best-effort sync of language cert/level back to OnlyDict when linked & SSO session is active.
    if (
      patch.learningProfiles &&
      patch.learningProfiles.length > 0 &&
      onlydictBridge?.enabled &&
      auth.onlydictCookie &&
      auth.onlydictIdentity
    ) {
      const existingCache = recoStore.getLearnerSyncCache(userId);
      await onlydictBridge
        .pushLanguageProfilesToOnlyDict(auth.onlydictCookie, {
          nativeLanguage: existingCache?.nativeLanguage ?? "vi",
          learningProfiles: updated.learningProfiles,
        })
        .catch(() => undefined);
    }

    const insights = recoEngine.buildPersonalProfileInsights({
      userId,
      profile: updated,
      warehouseStore: options.store,
      topLimit: 12,
      eventLimit: 20,
    });
    return {
      ...insights,
      onlydictSync: onlydictBridge
        ? onlydictBridge.buildSyncSummary({
            canonicalUserId: userId,
            recoStore,
            activeOnlyDictIdentity: auth.onlydictIdentity,
          })
        : null,
    };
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
    const userId = await resolveViewerId(req);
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

  app.post("/api/v1/events/impression", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const parsed = impressionRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(fail("INVALID_EVENT", "Lượt hiển thị không hợp lệ."));
    const decision = decisions.resolve(await resolveViewerId(req), parsed.data);
    if (decision) recoStore.recordImpression(decision);
    return { ok: true };
  });

  app.post(
    "/api/v1/profile/focus-anchor",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const parsed = focusAnchorRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply
          .code(400)
          .send(fail("INVALID_FOCUS_ANCHOR", "Thông số điều chỉnh Tập trung không hợp lệ."));
      }
      const userId = await resolveViewerId(req);
      const profile = recoStore.ensureProfile(userId);
      const nowMs = Date.now();
      const saved = recoStore.setFocusAnchor({
        userId,
        mode: parsed.data.mode,
        targetScore: parsed.data.targetScore,
        focusLanguage: parsed.data.focusLanguage,
        muteMidVideoForSession: parsed.data.muteMidVideoForSession,
        resetAnchor: parsed.data.resetAnchor,
        nowMs,
      });
      const evaluated = evaluateEffectiveFocus(saved, {
        nowMs,
        timezone: profile.timezone,
        learnVsFunSlider: profile.tastePrefs.learnVsFun,
        learningActive: profile.learningProfiles.some((p) => p.code === "en" || p.code === "zh"),
        defaultFocusLanguage: recoStore.resolveDefaultFocusLanguage(profile),
      });
      return {
        ok: true,
        focusScore: evaluated.score,
        focusZone: evaluated.zone,
        activeMode: evaluated.zone,
        activeModeSource: evaluated.source,
        focusMomentum: Number(Math.max(0.01, Math.min(0.99, evaluated.score / 100)).toFixed(3)),
        focusLanguage: evaluated.focusLanguage,
        exerciseIntensity: evaluated.exerciseIntensity,
        midVideoMuted: evaluated.midVideoMuted,
        modeReasonVi: buildFocusModeReasonVi({
          score: evaluated.score,
          zone: evaluated.zone,
          source: evaluated.source,
          focusLanguage: evaluated.focusLanguage,
        }),
      };
    },
  );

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
    const userId = await resolveViewerId(req);
    const existing = recoStore.getInteraction(userId, body.videoKey);
    const effectiveDuration = body.durationSec ?? entry.video.durationSec;
    const features = extractVideoFeatures(entry);
    const psych = profileVideoPsychology(entry);
    const ling = learningStore?.getVideoLinguistics(entry.video.key) ?? null;
    const archetype = classifyVideoArchetype(entry, psych, ling?.language ?? null);
    const decision = decisions.resolve(userId, body);
    const outcome = computeWatchReward({
      watchSec: body.watchSec,
      durationSec: effectiveDuration,
      maxProgress: body.maxProgress,
      coveredSec: body.coveredSec,
      replays: body.replays,
      liked: existing?.liked,
      saved: existing?.saved,
      detailsOpened: Boolean(body.detailsOpened || existing?.detailsOpened),
      signals: body.signals,
      videoContext: {
        primaryTopic: entry.video.primaryTopic,
        bigTopic: entry.video.bigTopic,
        audioType: entry.audioType,
        archetype,
        hasTranscript: entry.video.hasTranscript,
      },
    });
    const { watchRatio, reward, axisMultipliers, longTermScale, isQuickSkip } = outcome;
    let consecutiveStudySkips = 0;
    if (isQuickSkip && (archetype === "pure_study" || psych.cognitiveTier === "high")) {
      const recent = recoStore.getRecentEvents(userId, 5);
      for (const ev of recent) {
        if (ev.eventType !== "watch") continue;
        const evEntry = options.store.getIndexedByKey(ev.videoKey);
        const evLing = evEntry ? (learningStore?.getVideoLinguistics(evEntry.video.key) ?? null) : null;
        const evPsych = evEntry ? profileVideoPsychology(evEntry) : null;
        const evArch = evEntry ? classifyVideoArchetype(evEntry, evPsych ?? undefined, evLing?.language ?? null) : null;
        const evSkipped = ev.outcome?.isQuickSkip ?? (ev.reward <= -0.35 && ev.watchRatio < 0.25);
        if (evSkipped && (evArch === "pure_study" || evPsych?.cognitiveTier === "high")) {
          consecutiveStudySkips += 1;
        } else {
          break;
        }
      }
    }
    const hasStudyMicro = Boolean(
      outcome.learningIntent ||
        (body.signals?.subtitleInteractions ?? 0) > 0 ||
        (body.signals?.seekBackCount ?? 0) > 0 ||
        body.signals?.slowdownUsed,
    );
    const focusDelta = featureFlags.focusV4Enabled
      ? computeWatchFocusDelta({
          archetype,
          cognitiveTier: psych.cognitiveTier,
          durationSec: effectiveDuration,
          watchRatio,
          dwellSec: body.signals?.dwellSec ?? body.watchSec,
          reward,
          replays: body.replays,
          isQuickSkip,
          exitDirection: body.signals?.exitDirection,
          hasStudyMicro,
          consecutiveStudySkips,
        })
      : undefined;
    const rawLang = (ling?.language ?? entry.video.videoLanguage ?? "").trim().toLowerCase().slice(0, 2);
    const videoLanguage: FocusLanguage | null =
      rawLang === "en" || rawLang === "zh" ? rawLang : null;

    const watchResult = recoStore.recordWatchEvent({
      eventId: body.eventId,
      decision,
      outcome,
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
      longTermScale,
      isQuickSkip,
      reward,
      features,
      cognitiveTier: psych.cognitiveTier,
      focusDelta,
      skipFocusUpdate: !featureFlags.focusV4Enabled,
      videoLanguage,
      countForExercisePacing: body.watchSec >= 4,
    });
    return {
      ok: true,
      userId,
      reward: watchResult.reward,
      idempotentReplay: watchResult.idempotentReplay,
      focusScore: watchResult.focusScore,
      focusZone: watchResult.focusZone,
      focusLanguage: watchResult.focusLanguage,
      exerciseIntensity: watchResult.exerciseIntensity,
    };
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
    const userId = await resolveViewerId(req);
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
    const userId = await resolveViewerId(req);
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

  app.get("/api/v1/videos/:platform/:postId/comments", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const params = req.params as { platform?: string; postId?: string };
    const platform = platformSchema.safeParse(params.platform);
    const postId = postIdSchema.safeParse(params.postId);
    if (!platform.success || !postId.success) {
      return reply.code(400).send(fail("INVALID_ID", "Mã video không hợp lệ."));
    }
    const query = videoCommentsQuerySchema.safeParse(req.query ?? {});
    if (!query.success) {
      return reply.code(400).send(fail("INVALID_QUERY", "Tham số phân trang không hợp lệ."));
    }
    const videoKey = `${platform.data}:${postId.data}`;
    if (!options.store.getIndexedByKey(videoKey)) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy video trong kho."));
    }
    const userId = await resolveViewerId(req);
    const result = recoStore.listVideoComments({
      userId,
      videoKey,
      cursor: query.data.cursor,
      limit: query.data.limit,
    });
    return { videoKey, ...result };
  });

  app.post("/api/v1/videos/:platform/:postId/comments", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const params = req.params as { platform?: string; postId?: string };
    const platform = platformSchema.safeParse(params.platform);
    const postId = postIdSchema.safeParse(params.postId);
    if (!platform.success || !postId.success) {
      return reply.code(400).send(fail("INVALID_ID", "Mã video không hợp lệ."));
    }
    const parsed = createVideoCommentRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .code(400)
        .send(fail("INVALID_COMMENT", "Nội dung bình luận phải từ 1 đến 2000 ký tự."));
    }
    const videoKey = `${platform.data}:${postId.data}`;
    if (!options.store.getIndexedByKey(videoKey)) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy video trong kho."));
    }
    const userId = await resolveViewerId(req);
    const result = recoStore.createVideoComment({
      userId,
      videoKey,
      body: parsed.data.body,
      parentId: parsed.data.parentId ?? null,
      videoTimeSec: parsed.data.videoTimeSec ?? null,
      source: parsed.data.source,
    });
    if (!result.ok) {
      return reply.code(404).send(fail(result.code, result.message));
    }
    return reply.code(201).send({
      comment: result.comment,
      totalCount: result.totalCount,
      rootCount: result.rootCount,
    });
  });

  app.patch("/api/v1/comments/:commentId", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const params = req.params as { commentId?: string };
    const commentId = commentIdSchema.safeParse(params.commentId);
    if (!commentId.success) {
      return reply.code(400).send(fail("INVALID_ID", "Mã bình luận không hợp lệ."));
    }
    const parsed = updateVideoCommentRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .code(400)
        .send(fail("INVALID_COMMENT", "Nội dung bình luận phải từ 1 đến 2000 ký tự."));
    }
    const userId = await resolveViewerId(req);
    const result = recoStore.updateVideoComment({
      userId,
      commentId: commentId.data,
      body: parsed.data.body,
    });
    if (!result.ok) {
      return reply.code(result.statusCode).send(fail(result.code, result.message));
    }
    return { comment: result.comment };
  });

  app.delete("/api/v1/comments/:commentId", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const params = req.params as { commentId?: string };
    const commentId = commentIdSchema.safeParse(params.commentId);
    if (!commentId.success) {
      return reply.code(400).send(fail("INVALID_ID", "Mã bình luận không hợp lệ."));
    }
    const userId = await resolveViewerId(req);
    const result = recoStore.deleteVideoComment({
      userId,
      commentId: commentId.data,
    });
    if (!result.ok) {
      return reply.code(result.statusCode).send(fail(result.code, result.message));
    }
    return result;
  });

  app.post("/api/v1/comments/:commentId/like", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const params = req.params as { commentId?: string };
    const commentId = commentIdSchema.safeParse(params.commentId);
    if (!commentId.success) {
      return reply.code(400).send(fail("INVALID_ID", "Mã bình luận không hợp lệ."));
    }
    const parsed = toggleCommentLikeRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_INTERACTION", "Thao tác thích không hợp lệ."));
    }
    const userId = await resolveViewerId(req);
    const result = recoStore.toggleVideoCommentLike({
      userId,
      commentId: commentId.data,
      value: parsed.data.value,
    });
    if (!result.ok) {
      return reply.code(404).send(fail(result.code, result.message));
    }
    return result;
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
    const userId = await resolveViewerId(req);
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
    const userId = await resolveViewerId(req);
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
    const userId = await resolveViewerId(req);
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
      inspect: { ...inspect, delivery: recoStore.getDeliveryMetrics(targetUserId) },
    };
  });

  app.get("/api/internal/reco/learning-shadow", async (req, reply) => {
    if (!ensureLoopback(req, reply)) return;
    const q = req.query as {
      userId?: string;
      lang?: string;
      duration?: string;
      reviewTerms?: string;
      limit?: string;
    };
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
    const rawLang = (q.lang ?? "").trim().toLowerCase();
    const languageFilter: "en" | "zh" | "all" | undefined =
      rawLang === "en" || rawLang === "zh" || rawLang === "all" ? rawLang : undefined;
    const rawDur = (q.duration ?? "all").trim().toLowerCase();
    const durationFilter: "all" | "long" | "short" =
      rawDur === "long" || rawDur === "short" ? rawDur : "all";
    const manualReviewTerms = String(q.reviewTerms ?? "")
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .slice(0, 80)
      .map((term) => ({ term, urgency: 0.85 }));

    const learnerCache = recoStore.getLearnerSyncCache(targetUserId);
    const syncedLink = recoStore.findExternalLinkByCanonicalUserId(
      ONLYDICT_PROVIDER,
      targetUserId,
    );
    let reviewTerms = manualReviewTerms;
    let reviewTermsSource: "manual" | "onlydict_cache" | "none" =
      manualReviewTerms.length > 0 ? "manual" : "none";
    if (reviewTerms.length === 0 && learnerCache) {
      const autoTerms = extractReviewTermsFromLearnerCache(learnerCache, languageFilter, 60);
      if (autoTerms.length > 0) {
        reviewTerms = autoTerms.map((term) => ({ term, urgency: 0.9 }));
        reviewTermsSource = "onlydict_cache";
      }
    }
    const onlydictMeta = {
      ssoMode,
      linked: Boolean(syncedLink),
      externalEmail: syncedLink?.externalEmail ?? learnerCache?.externalEmail ?? null,
      tierLabel: learnerCache?.tierLabel ?? null,
      streakDays: learnerCache?.streakDays ?? 0,
      vocabTotal: learnerCache?.vocabStats.total ?? learnerCache?.reviewVocab.length ?? 0,
      vocabDueCount:
        (learnerCache?.vocabStats.unlearned ?? 0) + (learnerCache?.vocabStats.unsure ?? 0),
      syncedAt: learnerCache?.syncedAt ?? null,
      reviewTermsSource,
    };
    const limit = Math.max(1, Math.min(50, Number(q.limit) || 20));

    if (!learningStore) {
      return {
        available: false,
        linguisticsDbPath: "",
        profilerVersion: null,
        totalIndexed: 0,
        userId: targetUserId,
        learningProfiles: profile.learningProfiles,
        activeLanguage: languageFilter ?? "all",
        durationFilter,
        targetBandByLang: {},
        reviewTermsUsed: reviewTerms.map((r) => r.term),
        topMatches: [],
        supplyMatrix: [],
        supplyGapsVi: ["LearningShadowStore đang tắt."],
        onlydictSync: onlydictMeta,
        latencyMs: 0,
      };
    }

    return {
      ...learningStore.inspectShadow({
        userId: targetUserId,
        learningProfiles: profile.learningProfiles,
        warehouseStore: options.store,
        languageFilter,
        durationFilter,
        reviewTerms,
        limit,
      }),
      onlydictSync: onlydictMeta,
    };
  });

  app.post("/api/internal/reco/learning-profiles", async (req, reply) => {
    if (!ensureLoopback(req, reply)) return;
    const body = (req.body ?? {}) as { userId?: string; learningProfiles?: unknown };
    const activeUserId = recoStore.getActiveDefaultUserId();
    const rawUid = (body.userId ?? activeUserId).trim();
    const parsedId = userIdSchema.safeParse(rawUid);
    if (!parsedId.success) {
      return reply.code(400).send(fail("INVALID_USER_ID", "Mã hồ sơ không hợp lệ."));
    }
    if (!recoStore.getProfile(parsedId.data)) {
      return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy hồ sơ người xem."));
    }
    const parsedProfiles = userLearningLanguageProfileSchema.array().max(7).safeParse(
      body.learningProfiles ?? [],
    );
    if (!parsedProfiles.success) {
      return reply
        .code(400)
        .send(fail("INVALID_LEARNING_PROFILES", "Danh sách hồ sơ ngôn ngữ & kỹ năng không hợp lệ."));
    }
    const updated = recoStore.updateProfileMetadata(parsedId.data, {
      learningProfiles: parsedProfiles.data,
    });
    return {
      ok: true,
      userId: updated.userId,
      learningProfiles: updated.learningProfiles,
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
    decisions.clearUser(parsedId.data);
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
      decisions.clearUser(parsedId.data);
      if (!deleted) {
        return reply.code(404).send(fail("NOT_FOUND", "Không tìm thấy hồ sơ người xem."));
      }
      return { ok: true, activeUserId: recoStore.getActiveDefaultUserId() };
    } catch {
      return reply.code(400).send(fail("CANNOT_DELETE_DEFAULT", "Không thể xóa hồ sơ mặc định."));
    }
  });

  app.get("/api/internal/reco/comments", async (req, reply) => {
    if (!ensureLoopback(req, reply)) return;
    const parsed = internalCommentsQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send(fail("INVALID_QUERY", "Bộ lọc bình luận không hợp lệ."));
    }
    const result = recoStore.listInternalComments(parsed.data);
    return {
      totalCount: result.totalCount,
      openCount: result.openCount,
      resolvedCount: result.resolvedCount,
      nextCursor: result.nextCursor,
      items: result.items.map((comment) => {
        const entry = options.store.getIndexedByKey(comment.videoKey);
        const video = entry?.video;
        return {
          comment,
          video: video
            ? {
                key: video.key,
                platform: video.platform,
                postId: video.postId,
                title: video.title,
                creator: video.creator,
                accountHandle: video.accountHandle,
                primaryTopic: video.primaryTopic,
                primaryTopicLabel: video.primaryTopicLabel,
                videoLanguage: video.videoLanguage,
                durationSec: video.durationSec,
                qualityGrade: video.qualityGrade,
                postUrl: video.postUrl,
                hasTranscript: video.hasTranscript,
                hasSubtitlePack: Boolean(video.hasSubtitlePack),
              }
            : null,
        };
      }),
    };
  });

  app.patch("/api/internal/reco/comments/:commentId", async (req, reply) => {
    if (!ensureLoopback(req, reply)) return;
    const params = req.params as { commentId?: string };
    const commentId = commentIdSchema.safeParse(params.commentId);
    if (!commentId.success) {
      return reply.code(400).send(fail("INVALID_ID", "Mã bình luận không hợp lệ."));
    }
    const parsed = internalCommentPatchRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .code(400)
        .send(fail("INVALID_COMMENT", "Dữ liệu cập nhật bình luận không hợp lệ."));
    }
    const result = recoStore.patchInternalComment({
      commentId: commentId.data,
      aiStatus: parsed.data.aiStatus,
      aiNote: parsed.data.aiNote,
      pinned: parsed.data.pinned,
      replyBody: parsed.data.replyBody,
    });
    if (!result.ok) {
      return reply.code(404).send(fail(result.code, result.message));
    }
    return { ok: true, comment: result.comment, reply: result.reply };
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
  // Relative playlist URLs inherit the content version in the directory path.
  for (const leaf of [":file", ":version/:file"]) {
    app.route({
      method: ["GET", "HEAD"],
      url: `/api/v1/media/:platform/:postId/hls/${leaf}`,
      config: { rateLimit: { max: 4000, timeWindow: "1 minute" } },
      handler: async (req, reply) => {
        if (!abrCache?.enabled) {
          return reply.code(404).send(fail("ABR_DISABLED", "Bộ nhớ đệm ABR hiện đang tắt."));
        }
        const params = req.params as { platform?: string; postId?: string; file?: string; version?: string };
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

        const version = params.version;
        if (version !== undefined && version !== entry.videoAssetSha256.slice(0, 12)) {
          return reply.code(404).send(fail("HLS_STALE", "Phiên bản video đã thay đổi."));
        }
        const resolved = abrCache.resolveHlsFile(entry.videoAssetSha256, file, entry.video);
        if (!resolved) {
          if (file === "master.m3u8") {
            const queued = await enqueueEntryForAbr(entry, "high");
            if (queued || abrCache.isEncoding(entry.videoAssetSha256, entry.video)) {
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
          .header("Cache-Control", resolveMediaCacheControl(req, entry.videoAssetSha256, version))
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
  }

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
        if (abrCache.hasReady(entry.videoAssetSha256, entry.video)) {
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
