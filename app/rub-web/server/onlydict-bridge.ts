import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import type {
  OnlyDictExamRecord,
  OnlyDictReviewVocabItem,
  OnlyDictSyncSummary,
  SsoMode,
  UserLearningLanguageProfile,
} from "../shared/contracts.js";
import { constantTimeEqual } from "./auth.js";
import {
  deriveUnlinkedOnlyDictUserId,
  type LearnerSyncCacheRecord,
  ONLYDICT_PROVIDER,
  type RecoStore,
} from "./reco-store.js";

export const DEFAULT_ONLYDICT_API_BASE_URL = "http://127.0.0.1:3100";
export const DEFAULT_ONLYDICT_PUBLIC_URL = "https://onlydict.com";

const ONLYDICT_COOKIE_NAMES = [
  "__Secure-better-auth.session_token",
  "better-auth.session_token",
] as const;

export const ONLYDICT_BEARER_COOKIE_NAME = "rub_od_bearer";
const ONLYDICT_BEARER_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

const MAX_AUTH_CACHE_ENTRIES = 512;
const MAX_AUTH_CACHE_TTL_MS = 60_000;
const LINK_CSRF_BUCKET_MS = 15 * 60_000;
const DEFAULT_VERIFY_TIMEOUT_MS = 2_500;
const DEFAULT_SYNC_TIMEOUT_MS = 4_500;

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type OnlyDictMobileClientOrigin = "onlydict://auth" | "rub://auth";

export interface OnlyDictBearerSessionPayload {
  accessToken: string;
  refreshToken?: string;
  expiresAtSec?: number;
  clientOrigin?: OnlyDictMobileClientOrigin;
}

export interface ExtractedOnlyDictCookie {
  cookieName: string;
  rawCookiePair: string;
  cacheKey: string;
  authKind?: "cookie" | "bearer";
  bearerToken?: string;
  refreshToken?: string;
  bearerExpiresAtMs?: number;
  clientOrigin?: OnlyDictMobileClientOrigin;
}

export interface OnlyDictPasswordLoginResult {
  ok: boolean;
  statusCode: number;
  accessToken?: string;
  refreshToken?: string;
  expiresAtSec?: number;
  clientOrigin?: OnlyDictMobileClientOrigin;
  sessionId?: string;
  user?: {
    id: string;
    email: string | null;
    name: string | null;
    image: string | null;
  };
  errorMessage?: string;
}

export interface OnlyDictExternalIdentity {
  provider: "onlydict";
  subjectId: string;
  sessionId: string;
  email: string | null;
  name: string | null;
  image: string | null;
  expiresAtMs: number;
}

export type OnlyDictVerifyResult =
  | {
      status: "valid";
      identity: OnlyDictExternalIdentity;
      fromCache: boolean;
      refreshedBearer?: OnlyDictBearerSessionPayload;
    }
  | { status: "invalid" }
  | { status: "unavailable"; reason: string };

export interface OnlyDictBridgeOptions {
  ssoMode?: SsoMode;
  apiBaseUrl?: string;
  publicUrl?: string;
  allowedLinkOrigins?: readonly string[];
  csrfSecret?: string;
  fetchFn?: FetchLike;
  nowFn?: () => number;
  verifyTimeoutMs?: number;
  syncTimeoutMs?: number;
}

export interface OnlyDictPushResult {
  ok: boolean;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface OnlyDictPullResult {
  ok: boolean;
  cache: LearnerSyncCacheRecord | null;
  mergedProfiles: UserLearningLanguageProfile[] | null;
  errorMessage: string | null;
}

function normalizeOriginUrl(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function extractOnlyDictSessionCookie(
  cookieHeader: string | undefined,
): ExtractedOnlyDictCookie | null {
  if (!cookieHeader) return null;
  const rawPairs = new Map<string, string>();
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key || !val) continue;
    if (!rawPairs.has(key)) {
      rawPairs.set(key, val);
    }
  }
  for (const name of ONLYDICT_COOKIE_NAMES) {
    const val = rawPairs.get(name);
    if (val) {
      const rawCookiePair = `${name}=${val}`;
      const cacheKey = crypto.createHash("sha256").update(rawCookiePair, "utf8").digest("hex");
      return { cookieName: name, rawCookiePair, cacheKey, authKind: "cookie" };
    }
  }
  return null;
}

function deriveBearerCipherKey(secret: Buffer): Buffer {
  return crypto.createHash("sha256").update("rub-od-bearer-v1:").update(secret).digest();
}

function isValidBearerTokenFormat(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(value);
}

function normalizeMobileClientOrigin(value: unknown): OnlyDictMobileClientOrigin | undefined {
  if (value === "rub://auth" || value === "onlydict://auth") return value;
  return undefined;
}

export function sealOnlyDictBearerCookieValue(
  input: string | OnlyDictBearerSessionPayload,
  secret: Buffer,
): string {
  const key = deriveBearerCipherKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  if (typeof input === "string") {
    const encrypted = Buffer.concat([cipher.update(input, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `b1.${iv.toString("hex")}.${tag.toString("hex")}.${encrypted.toString("hex")}`;
  }
  const compact: {
    a: string;
    r?: string;
    e?: number;
    o?: OnlyDictMobileClientOrigin;
  } = { a: input.accessToken };
  if (isValidBearerTokenFormat(input.refreshToken)) compact.r = input.refreshToken;
  if (typeof input.expiresAtSec === "number" && Number.isFinite(input.expiresAtSec)) {
    compact.e = Math.floor(input.expiresAtSec);
  }
  if (input.clientOrigin) compact.o = input.clientOrigin;
  const serialized = JSON.stringify(compact);
  const encrypted = Buffer.concat([cipher.update(serialized, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `b2.${iv.toString("hex")}.${tag.toString("hex")}.${encrypted.toString("hex")}`;
}

export function unsealOnlyDictBearerSession(
  rawValue: string | undefined,
  secret: Buffer,
): OnlyDictBearerSessionPayload | null {
  if (!rawValue) return null;
  const parts = rawValue.split(".");
  if (parts.length !== 4 || (parts[0] !== "b1" && parts[0] !== "b2")) return null;
  const [version, ivHex, tagHex, dataHex] = parts;
  if (!ivHex || !tagHex || !dataHex) return null;
  if (
    !/^[a-f0-9]{24}$/i.test(ivHex) ||
    !/^[a-f0-9]{32}$/i.test(tagHex) ||
    !/^[a-f0-9]+$/i.test(dataHex)
  ) {
    return null;
  }
  try {
    const key = deriveBearerCipherKey(secret);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, "hex")),
      decipher.final(),
    ]).toString("utf8");
    if (version === "b1") {
      return isValidBearerTokenFormat(decrypted)
        ? { accessToken: decrypted, clientOrigin: "onlydict://auth" }
        : null;
    }
    const parsed = JSON.parse(decrypted) as {
      a?: unknown;
      r?: unknown;
      e?: unknown;
      o?: unknown;
    } | null;
    if (!parsed || !isValidBearerTokenFormat(parsed.a)) return null;
    const refreshToken = isValidBearerTokenFormat(parsed.r) ? parsed.r : undefined;
    const expiresAtSec =
      typeof parsed.e === "number" && Number.isFinite(parsed.e) ? Math.floor(parsed.e) : undefined;
    const clientOrigin = normalizeMobileClientOrigin(parsed.o) ?? "onlydict://auth";
    return {
      accessToken: parsed.a,
      ...(refreshToken ? { refreshToken } : {}),
      ...(expiresAtSec !== undefined ? { expiresAtSec } : {}),
      clientOrigin,
    };
  } catch {
    return null;
  }
}

export function unsealOnlyDictBearerCookieValue(
  rawValue: string | undefined,
  secret: Buffer,
): string | null {
  return unsealOnlyDictBearerSession(rawValue, secret)?.accessToken ?? null;
}

export function buildOnlyDictBearerSetCookie(
  input: string | OnlyDictBearerSessionPayload,
  secret: Buffer,
  secure: boolean,
): string {
  const sealed = sealOnlyDictBearerCookieValue(input, secret);
  const parts = [
    `${ONLYDICT_BEARER_COOKIE_NAME}=${sealed}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${ONLYDICT_BEARER_TTL_SECONDS}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearOnlyDictBearerCookie(secure: boolean): string {
  const parts = [
    `${ONLYDICT_BEARER_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function extractOnlyDictAuthCredential(
  cookieHeader: string | undefined,
  bearerSecret?: Buffer,
): ExtractedOnlyDictCookie | null {
  const direct = extractOnlyDictSessionCookie(cookieHeader);
  if (direct) return direct;
  if (!cookieHeader || !bearerSecret) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key !== ONLYDICT_BEARER_COOKIE_NAME) continue;
    const val = part.slice(idx + 1).trim();
    const session = unsealOnlyDictBearerSession(val, bearerSecret);
    if (!session) return null;
    const cacheKey = crypto
      .createHash("sha256")
      .update(`bearer:${session.accessToken}`, "utf8")
      .digest("hex");
    return {
      cookieName: ONLYDICT_BEARER_COOKIE_NAME,
      rawCookiePair: "",
      cacheKey,
      authKind: "bearer",
      bearerToken: session.accessToken,
      ...(session.refreshToken ? { refreshToken: session.refreshToken } : {}),
      ...(session.expiresAtSec !== undefined
        ? { bearerExpiresAtMs: session.expiresAtSec * 1000 }
        : {}),
      clientOrigin: session.clientOrigin ?? "onlydict://auth",
    };
  }
  return null;
}

export function computeReviewStreakDays(
  reviewActivity: ReadonlyArray<{ date?: string; count?: number }>,
  nowMs = Date.now(),
): { streakDays: number; recentActivityCount: number } {
  const activeDates = new Set<string>();
  let recentActivityCount = 0;
  for (const row of reviewActivity) {
    const count = Number(row.count ?? 0);
    if (!Number.isFinite(count) || count <= 0) continue;
    recentActivityCount += Math.trunc(count);
    if (typeof row.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(row.date)) {
      activeDates.add(row.date);
    }
  }
  if (activeDates.size === 0) return { streakDays: 0, recentActivityCount };

  const formatUtcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const today = formatUtcDate(nowMs);
  const yesterday = formatUtcDate(nowMs - 86_400_000);
  let cursorMs = activeDates.has(today)
    ? nowMs
    : activeDates.has(yesterday)
      ? nowMs - 86_400_000
      : 0;
  if (!cursorMs) return { streakDays: 0, recentActivityCount };

  let streakDays = 0;
  while (activeDates.has(formatUtcDate(cursorMs)) && streakDays < 365) {
    streakDays += 1;
    cursorMs -= 86_400_000;
  }
  return { streakDays, recentActivityCount };
}

function normalizeVocabStatus(raw: unknown): OnlyDictReviewVocabItem["status"] {
  if (raw === "learned" || raw === "unlearned" || raw === "unsure" || raw === "favorite") {
    return raw;
  }
  return "unlearned";
}

function vocabPriorityRank(item: OnlyDictReviewVocabItem): number {
  const statusWeight =
    item.status === "unsure"
      ? 0
      : item.status === "unlearned"
        ? 1
        : item.status === "favorite"
          ? 2
          : 3;
  return statusWeight * 10_000 + Math.min(9_999, item.reviewCount);
}

function formatLevelForOnlyDict(profile: UserLearningLanguageProfile): string {
  const raw = profile.level.trim();
  if (profile.code === "zh" && profile.cert.trim().toUpperCase() === "HSK" && /^\d+$/.test(raw)) {
    return `Cấp ${raw}`;
  }
  return raw;
}

interface AuthCacheEntry {
  identity: OnlyDictExternalIdentity;
  cachedUntilMs: number;
}

type BearerRefreshOutcome =
  | {
      status: "valid";
      identity: OnlyDictExternalIdentity;
      refreshedBearer: OnlyDictBearerSessionPayload;
    }
  | { status: "invalid" }
  | { status: "unavailable"; reason: string };

const MAX_REFRESH_CACHE_ENTRIES = 128;
const REFRESH_GRACE_TTL_MS = 60_000;
const BEARER_PROACTIVE_REFRESH_WINDOW_MS = 60_000;

export class OnlyDictBridge {
  readonly ssoMode: SsoMode;
  readonly apiBaseUrl: string;
  readonly publicUrl: string;
  readonly publicOrigin: string;
  readonly allowedLinkOrigins: ReadonlySet<string>;
  private readonly csrfSecret: Buffer;
  private readonly fetchFn: FetchLike;
  private readonly nowFn: () => number;
  private readonly verifyTimeoutMs: number;
  private readonly syncTimeoutMs: number;
  // Contract 1.3: BoundedLRU (<=512) caching ONLY external identity (never canonical_user_id).
  private readonly authCache = new Map<string, AuthCacheEntry>();
  // Single-flight deduplication + short rotation grace cache so concurrent requests never
  // send the same rotated refreshToken twice to OnlyDict (which revokes the session on reuse).
  private readonly refreshInFlight = new Map<string, Promise<BearerRefreshOutcome>>();
  private readonly recentlyRefreshed = new Map<
    string,
    {
      identity: OnlyDictExternalIdentity;
      refreshedBearer: OnlyDictBearerSessionPayload;
      cachedUntilMs: number;
    }
  >();

  constructor(options: OnlyDictBridgeOptions = {}) {
    this.ssoMode = options.ssoMode ?? "off";
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_ONLYDICT_API_BASE_URL)
      .trim()
      .replace(/\/+$/, "");
    this.publicUrl = (options.publicUrl ?? DEFAULT_ONLYDICT_PUBLIC_URL)
      .trim()
      .replace(/\/+$/, "");
    this.publicOrigin = normalizeOriginUrl(this.publicUrl) ?? DEFAULT_ONLYDICT_PUBLIC_URL;
    const linkOrigins = new Set<string>();
    for (const raw of options.allowedLinkOrigins ?? []) {
      const origin = normalizeOriginUrl(raw);
      if (origin) linkOrigins.add(origin);
    }
    this.allowedLinkOrigins = linkOrigins;
    const secretMaterial = options.csrfSecret?.trim() || crypto.randomBytes(32).toString("hex");
    this.csrfSecret = crypto
      .createHash("sha256")
      .update(`rub-onlydict-link-csrf-v1:${secretMaterial}`, "utf8")
      .digest();
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.verifyTimeoutMs = options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
    this.syncTimeoutMs = options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  }

  get enabled(): boolean {
    return this.ssoMode !== "off";
  }

  clearAuthCache(): void {
    this.authCache.clear();
  }

  invalidateCookieCache(cacheKey: string): void {
    this.authCache.delete(cacheKey);
  }

  get bearerCookieSecret(): Buffer {
    return this.csrfSecret;
  }

  extractAuthCredential(cookieHeader: string | undefined): ExtractedOnlyDictCookie | null {
    return extractOnlyDictAuthCredential(cookieHeader, this.csrfSecret);
  }

  buildBearerSetCookie(
    input: string | OnlyDictBearerSessionPayload,
    secure: boolean,
  ): string {
    return buildOnlyDictBearerSetCookie(input, this.csrfSecret, secure);
  }

  private buildUpstreamHeaders(
    cred: ExtractedOnlyDictCookie,
    opts: { json?: boolean; origin?: boolean; extra?: Record<string, string> } = {},
  ): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(opts.json ? { "Content-Type": "application/json" } : {}),
      ...(opts.extra ?? {}),
    };
    if (cred.authKind === "bearer" && cred.bearerToken) {
      headers.Authorization = `Bearer ${cred.bearerToken}`;
    } else {
      headers.Cookie = cred.rawCookiePair;
      if (opts.origin) headers.Origin = this.publicOrigin;
    }
    return headers;
  }

  async loginWithOnlyDictPassword(
    email: string,
    password: string,
  ): Promise<OnlyDictPasswordLoginResult> {
    try {
      const response = await this.fetchFn(`${this.apiBaseUrl}/api/native-auth`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          action: "login",
          email: email.trim(),
          password,
        }),
        signal: AbortSignal.timeout(Math.max(this.verifyTimeoutMs, 6_000)),
      });
      if (response.status === 401 || response.status === 403 || response.status === 400) {
        return {
          ok: false,
          statusCode: 401,
          errorMessage: "Email hoặc mật khẩu OnlyDict không chính xác.",
        };
      }
      if (response.status === 429) {
        return {
          ok: false,
          statusCode: 429,
          errorMessage: "Bạn thử đăng nhập quá nhiều lần. Vui lòng đợi một chút.",
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          statusCode: 503,
          errorMessage: "Máy chủ xác thực OnlyDict đang tạm gián đoạn.",
        };
      }
      const raw = (await response.json()) as {
        accessToken?: unknown;
        refreshToken?: unknown;
        expiresAt?: unknown;
        sessionId?: unknown;
        user?: { id?: unknown; email?: unknown; name?: unknown; image?: unknown } | null;
      } | null;
      const accessToken = typeof raw?.accessToken === "string" ? raw.accessToken.trim() : "";
      const refreshToken = isValidBearerTokenFormat(raw?.refreshToken) ? raw.refreshToken : undefined;
      const expiresAtSec =
        typeof raw?.expiresAt === "number" && Number.isFinite(raw.expiresAt)
          ? Math.floor(raw.expiresAt)
          : undefined;
      const userId = typeof raw?.user?.id === "string" ? raw.user.id.trim() : "";
      if (!accessToken || !userId) {
        return {
          ok: false,
          statusCode: 503,
          errorMessage: "Phản hồi đăng nhập OnlyDict không hợp lệ.",
        };
      }
      return {
        ok: true,
        statusCode: 200,
        accessToken,
        ...(refreshToken ? { refreshToken } : {}),
        ...(expiresAtSec !== undefined ? { expiresAtSec } : {}),
        clientOrigin: "onlydict://auth",
        sessionId: typeof raw?.sessionId === "string" ? raw.sessionId : undefined,
        user: {
          id: userId,
          email: typeof raw?.user?.email === "string" ? raw.user.email : null,
          name: typeof raw?.user?.name === "string" ? raw.user.name : null,
          image: typeof raw?.user?.image === "string" ? raw.user.image : null,
        },
      };
    } catch {
      return {
        ok: false,
        statusCode: 503,
        errorMessage: "Không thể kết nối máy chủ OnlyDict lúc này.",
      };
    }
  }

  async exchangeOnlyDictAuthCode(
    code: string,
    verifier: string,
    clientOrigin: OnlyDictMobileClientOrigin = "rub://auth",
  ): Promise<OnlyDictPasswordLoginResult> {
    try {
      const response = await this.fetchFn(`${this.apiBaseUrl}/api/client-auth/exchange`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          client: { type: "mobile", origin: clientOrigin },
          code: code.trim(),
          verifier: verifier.trim(),
        }),
        signal: AbortSignal.timeout(Math.max(this.verifyTimeoutMs, 6_000)),
      });
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        return {
          ok: false,
          statusCode: 401,
          errorMessage: "Phiên xác thực OnlyDict không hợp lệ hoặc đã hết hạn. Vui lòng thử lại.",
        };
      }
      if (response.status === 429) {
        return {
          ok: false,
          statusCode: 429,
          errorMessage: "Bạn thử đăng nhập quá nhiều lần. Vui lòng đợi một chút.",
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          statusCode: 503,
          errorMessage: "Máy chủ xác thực OnlyDict đang tạm gián đoạn.",
        };
      }
      const raw = (await response.json()) as {
        accessToken?: unknown;
        refreshToken?: unknown;
        expiresAt?: unknown;
        sessionId?: unknown;
        user?: { id?: unknown; email?: unknown; name?: unknown; image?: unknown } | null;
      } | null;
      const accessToken = isValidBearerTokenFormat(raw?.accessToken) ? raw.accessToken : "";
      const refreshToken = isValidBearerTokenFormat(raw?.refreshToken) ? raw.refreshToken : undefined;
      const expiresAtSec =
        typeof raw?.expiresAt === "number" && Number.isFinite(raw.expiresAt)
          ? Math.floor(raw.expiresAt)
          : undefined;
      const userId = typeof raw?.user?.id === "string" ? raw.user.id.trim() : "";
      if (!accessToken || !userId) {
        return {
          ok: false,
          statusCode: 503,
          errorMessage: "Phản hồi xác thực OnlyDict không hợp lệ.",
        };
      }
      return {
        ok: true,
        statusCode: 200,
        accessToken,
        ...(refreshToken ? { refreshToken } : {}),
        ...(expiresAtSec !== undefined ? { expiresAtSec } : {}),
        clientOrigin,
        sessionId: typeof raw?.sessionId === "string" ? raw.sessionId : undefined,
        user: {
          id: userId,
          email: typeof raw?.user?.email === "string" ? raw.user.email : null,
          name: typeof raw?.user?.name === "string" ? raw.user.name : null,
          image: typeof raw?.user?.image === "string" ? raw.user.image : null,
        },
      };
    } catch {
      return {
        ok: false,
        statusCode: 503,
        errorMessage: "Không thể kết nối máy chủ OnlyDict lúc này.",
      };
    }
  }

  private async refreshBearerSession(
    refreshToken: string,
    clientOrigin: OnlyDictMobileClientOrigin,
  ): Promise<BearerRefreshOutcome> {
    const nowMs = this.nowFn();
    const refreshKey = crypto
      .createHash("sha256")
      .update(`${clientOrigin}:${refreshToken}`, "utf8")
      .digest("hex");

    const recent = this.recentlyRefreshed.get(refreshKey);
    if (recent) {
      if (nowMs < recent.cachedUntilMs) {
        return {
          status: "valid",
          identity: recent.identity,
          refreshedBearer: recent.refreshedBearer,
        };
      }
      this.recentlyRefreshed.delete(refreshKey);
    }

    const existing = this.refreshInFlight.get(refreshKey);
    if (existing) return existing;

    const task = (async (): Promise<BearerRefreshOutcome> => {
      try {
        const response = await this.fetchFn(`${this.apiBaseUrl}/api/client-auth/refresh`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            client: { type: "mobile", origin: clientOrigin },
            refreshToken,
          }),
          signal: AbortSignal.timeout(Math.max(this.verifyTimeoutMs, 4_000)),
        });
        if (response.status === 400 || response.status === 401 || response.status === 403) {
          return { status: "invalid" };
        }
        if (!response.ok) {
          return { status: "unavailable", reason: `upstream_http_${response.status}` };
        }
        const raw = (await response.json()) as {
          accessToken?: unknown;
          refreshToken?: unknown;
          expiresAt?: unknown;
          sessionId?: unknown;
          user?: { id?: unknown; email?: unknown; name?: unknown; image?: unknown } | null;
        } | null;
        const nextAccess = isValidBearerTokenFormat(raw?.accessToken) ? raw.accessToken : "";
        const nextRefresh = isValidBearerTokenFormat(raw?.refreshToken) ? raw.refreshToken : "";
        const subjectId = typeof raw?.user?.id === "string" ? raw.user.id.trim() : "";
        if (!nextAccess || !nextRefresh || !subjectId) {
          return { status: "unavailable", reason: "invalid_refresh_payload" };
        }
        const refreshedNowMs = this.nowFn();
        const expiresAtSec =
          typeof raw?.expiresAt === "number" && Number.isFinite(raw.expiresAt)
            ? Math.floor(raw.expiresAt)
            : Math.floor((refreshedNowMs + 15 * 60_000) / 1000);
        const newCacheKey = crypto
          .createHash("sha256")
          .update(`bearer:${nextAccess}`, "utf8")
          .digest("hex");
        const identity: OnlyDictExternalIdentity = {
          provider: "onlydict",
          subjectId,
          sessionId:
            typeof raw?.sessionId === "string" && raw.sessionId.trim()
              ? raw.sessionId.trim()
              : `bearer_${newCacheKey.slice(0, 24)}`,
          email:
            typeof raw?.user?.email === "string" && raw.user.email.trim()
              ? raw.user.email.trim()
              : null,
          name:
            typeof raw?.user?.name === "string" && raw.user.name.trim()
              ? raw.user.name.trim()
              : null,
          image:
            typeof raw?.user?.image === "string" && raw.user.image.trim()
              ? raw.user.image.trim()
              : null,
          expiresAtMs: expiresAtSec * 1000,
        };
        const refreshedBearer: OnlyDictBearerSessionPayload = {
          accessToken: nextAccess,
          refreshToken: nextRefresh,
          expiresAtSec,
          clientOrigin,
        };
        this.writeCache(newCacheKey, identity, refreshedNowMs);
        this.recentlyRefreshed.set(refreshKey, {
          identity,
          refreshedBearer,
          cachedUntilMs: refreshedNowMs + REFRESH_GRACE_TTL_MS,
        });
        while (this.recentlyRefreshed.size > MAX_REFRESH_CACHE_ENTRIES) {
          const oldest = this.recentlyRefreshed.keys().next().value;
          if (!oldest) break;
          this.recentlyRefreshed.delete(oldest);
        }
        return { status: "valid", identity, refreshedBearer };
      } catch (err) {
        const name = err instanceof Error ? err.name : "network_error";
        return { status: "unavailable", reason: name };
      } finally {
        this.refreshInFlight.delete(refreshKey);
      }
    })();

    this.refreshInFlight.set(refreshKey, task);
    return task;
  }

  async revokeBearerSession(accessToken: string): Promise<void> {
    try {
      await this.fetchFn(`${this.apiBaseUrl}/api/client-auth/logout`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: "{}",
        signal: AbortSignal.timeout(2_500),
      });
    } catch {
      // Best-effort upstream revocation
    }
  }

  getAuthCacheSize(): number {
    return this.authCache.size;
  }

  private readCache(cacheKey: string, nowMs: number): OnlyDictExternalIdentity | null {
    const entry = this.authCache.get(cacheKey);
    if (!entry) return null;
    if (nowMs >= entry.cachedUntilMs || nowMs >= entry.identity.expiresAtMs) {
      this.authCache.delete(cacheKey);
      return null;
    }
    // Refresh LRU recency
    this.authCache.delete(cacheKey);
    this.authCache.set(cacheKey, entry);
    return entry.identity;
  }

  private writeCache(
    cacheKey: string,
    identity: OnlyDictExternalIdentity,
    nowMs: number,
  ): void {
    const remainingMs = identity.expiresAtMs - nowMs;
    const ttlMs = Math.min(MAX_AUTH_CACHE_TTL_MS, remainingMs);
    if (ttlMs <= 0) return;
    if (this.authCache.has(cacheKey)) {
      this.authCache.delete(cacheKey);
    }
    this.authCache.set(cacheKey, {
      identity,
      cachedUntilMs: nowMs + ttlMs,
    });
    while (this.authCache.size > MAX_AUTH_CACHE_ENTRIES) {
      const oldest = this.authCache.keys().next().value;
      if (!oldest) break;
      this.authCache.delete(oldest);
    }
  }

  async verifySession(
    cookie: ExtractedOnlyDictCookie,
    options: { bypassCache?: boolean } = {},
  ): Promise<OnlyDictVerifyResult> {
    const nowMs = this.nowFn();
    if (!options.bypassCache) {
      const cached = this.readCache(cookie.cacheKey, nowMs);
      if (cached) {
        return { status: "valid", identity: cached, fromCache: true };
      }
    }

    try {
      if (cookie.authKind === "bearer" && cookie.bearerToken) {
        const clientOrigin: OnlyDictMobileClientOrigin = cookie.clientOrigin ?? "onlydict://auth";
        const needsProactiveRefresh =
          Boolean(cookie.refreshToken) &&
          typeof cookie.bearerExpiresAtMs === "number" &&
          cookie.bearerExpiresAtMs <= nowMs + BEARER_PROACTIVE_REFRESH_WINDOW_MS;

        if (needsProactiveRefresh && cookie.refreshToken) {
          const refreshed = await this.refreshBearerSession(cookie.refreshToken, clientOrigin);
          if (refreshed.status === "valid") {
            return {
              status: "valid",
              identity: refreshed.identity,
              fromCache: false,
              refreshedBearer: refreshed.refreshedBearer,
            };
          }
          if (refreshed.status === "invalid") {
            this.authCache.delete(cookie.cacheKey);
            return { status: "invalid" };
          }
          return { status: "unavailable", reason: refreshed.reason };
        }

        const response = await this.fetchFn(`${this.apiBaseUrl}/api/native-auth`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${cookie.bearerToken}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ action: "session" }),
          signal: AbortSignal.timeout(this.verifyTimeoutMs),
        });
        if (response.status === 401 || response.status === 403) {
          if (cookie.refreshToken) {
            const refreshed = await this.refreshBearerSession(cookie.refreshToken, clientOrigin);
            if (refreshed.status === "valid") {
              this.authCache.delete(cookie.cacheKey);
              return {
                status: "valid",
                identity: refreshed.identity,
                fromCache: false,
                refreshedBearer: refreshed.refreshedBearer,
              };
            }
            if (refreshed.status === "unavailable") {
              return { status: "unavailable", reason: refreshed.reason };
            }
          }
          this.authCache.delete(cookie.cacheKey);
          return { status: "invalid" };
        }
        if (!response.ok) {
          return { status: "unavailable", reason: `upstream_http_${response.status}` };
        }
        const raw = (await response.json()) as {
          user?: { id?: unknown; email?: unknown; name?: unknown; image?: unknown } | null;
        } | null;
        const subjectId = typeof raw?.user?.id === "string" ? raw.user.id.trim() : "";
        if (!subjectId) {
          this.authCache.delete(cookie.cacheKey);
          return { status: "invalid" };
        }
        const bearerExpiry =
          typeof cookie.bearerExpiresAtMs === "number" && cookie.bearerExpiresAtMs > nowMs
            ? cookie.bearerExpiresAtMs
            : nowMs + 15 * 60_000;
        const identity: OnlyDictExternalIdentity = {
          provider: "onlydict",
          subjectId,
          sessionId: `bearer_${cookie.cacheKey.slice(0, 24)}`,
          email:
            typeof raw?.user?.email === "string" && raw.user.email.trim()
              ? raw.user.email.trim()
              : null,
          name:
            typeof raw?.user?.name === "string" && raw.user.name.trim()
              ? raw.user.name.trim()
              : null,
          image:
            typeof raw?.user?.image === "string" && raw.user.image.trim()
              ? raw.user.image.trim()
              : null,
          expiresAtMs: bearerExpiry,
        };
        this.writeCache(cookie.cacheKey, identity, nowMs);
        return { status: "valid", identity, fromCache: false };
      }

      const response = await this.fetchFn(`${this.apiBaseUrl}/api/auth/get-session`, {
        method: "GET",
        headers: {
          Cookie: cookie.rawCookiePair,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(this.verifyTimeoutMs),
      });

      if (response.status === 401 || response.status === 403) {
        this.authCache.delete(cookie.cacheKey);
        return { status: "invalid" };
      }
      if (!response.ok) {
        return { status: "unavailable", reason: `upstream_http_${response.status}` };
      }

      const raw = (await response.json()) as {
        session?: { id?: unknown; userId?: unknown; expiresAt?: unknown } | null;
        user?: { id?: unknown; email?: unknown; name?: unknown; image?: unknown } | null;
      } | null;

      if (!raw || !raw.session || !raw.user) {
        this.authCache.delete(cookie.cacheKey);
        return { status: "invalid" };
      }

      const subjectId = typeof raw.user.id === "string" ? raw.user.id.trim() : "";
      const sessionId = typeof raw.session.id === "string" ? raw.session.id.trim() : "";
      if (!subjectId || !sessionId) {
        this.authCache.delete(cookie.cacheKey);
        return { status: "invalid" };
      }

      const parsedExp =
        typeof raw.session.expiresAt === "string" || typeof raw.session.expiresAt === "number"
          ? Date.parse(String(raw.session.expiresAt))
          : Number.NaN;
      const expiresAtMs = Number.isFinite(parsedExp) ? parsedExp : nowMs + MAX_AUTH_CACHE_TTL_MS;
      if (expiresAtMs <= nowMs) {
        this.authCache.delete(cookie.cacheKey);
        return { status: "invalid" };
      }

      const identity: OnlyDictExternalIdentity = {
        provider: "onlydict",
        subjectId,
        sessionId,
        email: typeof raw.user.email === "string" && raw.user.email.trim() ? raw.user.email.trim() : null,
        name: typeof raw.user.name === "string" && raw.user.name.trim() ? raw.user.name.trim() : null,
        image: typeof raw.user.image === "string" && raw.user.image.trim() ? raw.user.image.trim() : null,
        expiresAtMs,
      };
      this.writeCache(cookie.cacheKey, identity, nowMs);
      return { status: "valid", identity, fromCache: false };
    } catch (err) {
      const name = err instanceof Error ? err.name : "network_error";
      return { status: "unavailable", reason: name };
    }
  }

  // Contract 1.4: session-bound CSRF token tied to both current RUB userId & OnlyDict sessionId.
  mintLinkCsrfToken(rubUserId: string, onlydictSessionId: string): string {
    const bucket = Math.floor(this.nowFn() / LINK_CSRF_BUCKET_MS);
    return this.computeLinkCsrfDigest(rubUserId, onlydictSessionId, bucket);
  }

  verifyLinkCsrfToken(
    supplied: string | undefined,
    rubUserId: string,
    onlydictSessionId: string,
  ): boolean {
    const clean = (supplied ?? "").trim();
    if (!clean || clean.length !== 64) return false;
    const bucket = Math.floor(this.nowFn() / LINK_CSRF_BUCKET_MS);
    const current = this.computeLinkCsrfDigest(rubUserId, onlydictSessionId, bucket);
    const previous = this.computeLinkCsrfDigest(rubUserId, onlydictSessionId, bucket - 1);
    return constantTimeEqual(clean, current) || constantTimeEqual(clean, previous);
  }

  private computeLinkCsrfDigest(
    rubUserId: string,
    onlydictSessionId: string,
    bucket: number,
  ): string {
    return crypto
      .createHmac("sha256", this.csrfSecret)
      .update(`link:${rubUserId}:${onlydictSessionId}:${bucket}`, "utf8")
      .digest("hex");
  }

  // Contract 1.4: Dedicated strict CSRF validator (never uses isSameOriginMutation,
  // rejects missing Origin, ignores x-forwarded-host, and has zero loopback exemption).
  validateStrictLinkRequest(
    req: FastifyRequest,
    rubUserId: string,
    onlydictSessionId: string,
    bodyCsrfToken?: string,
  ): { ok: true } | { ok: false; reason: string } {
    const secFetchSite = String(req.headers["sec-fetch-site"] ?? "")
      .trim()
      .toLowerCase();
    if (secFetchSite === "cross-site") {
      return { ok: false, reason: "cross_site_blocked" };
    }

    const rawOrigin = String(req.headers.origin ?? "").trim();
    if (!rawOrigin || rawOrigin === "null") {
      return { ok: false, reason: "origin_required" };
    }
    const normalizedOrigin = normalizeOriginUrl(rawOrigin);
    if (!normalizedOrigin || !this.allowedLinkOrigins.has(normalizedOrigin)) {
      return { ok: false, reason: "origin_not_allowlisted" };
    }

    const headerToken = String(req.headers["x-rub-link-csrf"] ?? "").trim();
    const token = headerToken || (bodyCsrfToken ?? "").trim();
    if (!this.verifyLinkCsrfToken(token, rubUserId, onlydictSessionId)) {
      return { ok: false, reason: "invalid_csrf_token" };
    }
    return { ok: true };
  }

  async pullLearnerSnapshot(
    cookie: ExtractedOnlyDictCookie,
    canonicalUserId: string,
    identity: OnlyDictExternalIdentity,
    recoStore: RecoStore,
  ): Promise<OnlyDictPullResult> {
    const nowIso = new Date(this.nowFn()).toISOString();
    try {
      const [profileRes, vocabRes] = await Promise.all([
        this.fetchFn(`${this.apiBaseUrl}/api/learning-profile`, {
          method: "GET",
          headers: this.buildUpstreamHeaders(cookie),
          signal: AbortSignal.timeout(this.syncTimeoutMs),
        }),
        this.fetchFn(`${this.apiBaseUrl}/api/learning`, {
          method: "POST",
          headers: this.buildUpstreamHeaders(cookie, { json: true, origin: true }),
          body: JSON.stringify({
            action: "vocabulary.list",
            sort: "review",
            limit: 250,
            offset: 0,
          }),
          signal: AbortSignal.timeout(this.syncTimeoutMs),
        }).catch(() => null),
      ]);

      if (!profileRes.ok) {
        return {
          ok: false,
          cache: recoStore.getLearnerSyncCache(canonicalUserId),
          mergedProfiles: null,
          errorMessage: `OnlyDict trả về lỗi HTTP ${profileRes.status} khi đọc hồ sơ học tập.`,
        };
      }

      const profileEnvelope = (await profileRes.json()) as {
        ok?: boolean;
        data?: {
          account?: { tier?: string; tierLabel?: string };
          languages?: {
            nativeLanguage?: string;
            preferredLearningLanguage?: string;
            learningLanguages?: string[];
            profiles?: Array<{
              code?: string;
              cert?: string;
              level?: string;
              isPreferred?: boolean;
            }>;
          };
          vocabulary?: Record<string, unknown>;
          lookups?: Record<string, unknown>;
          reviewActivity?: Array<{ date?: string; count?: number }>;
          exam?: {
            syncedRecords?: Array<{
              id?: string;
              skill?: string;
              title?: string;
              date?: string;
              score?: string;
            }>;
          };
        };
      };

      const data = profileEnvelope?.data;
      if (!data) {
        return {
          ok: false,
          cache: recoStore.getLearnerSyncCache(canonicalUserId),
          mergedProfiles: null,
          errorMessage: "Phản hồi hồ sơ học tập từ OnlyDict không đúng định dạng.",
        };
      }

      let reviewVocab: OnlyDictReviewVocabItem[] = [];
      const vocabStats: Record<string, number> = {};
      if (vocabRes && vocabRes.ok) {
        try {
          const vocabJson = (await vocabRes.json()) as {
            ok?: boolean;
            data?: { items?: Array<Record<string, unknown>>; total?: number };
          };
          const rawItems = Array.isArray(vocabJson?.data?.items) ? vocabJson.data.items : [];
          reviewVocab = rawItems
            .map((row): OnlyDictReviewVocabItem | null => {
              const id = typeof row.id === "string" ? row.id : "";
              const word = typeof row.word === "string" ? row.word.trim() : "";
              if (!id || !word) return null;
              const rawLang =
                typeof row.language === "string"
                  ? row.language
                  : typeof row.source_language === "string"
                    ? row.source_language
                    : "en";
              return {
                id,
                word,
                meaning: typeof row.meaning === "string" ? row.meaning.trim().slice(0, 240) : "",
                language: rawLang.trim().toLowerCase().split("-")[0] || "en",
                status: normalizeVocabStatus(row.status),
                reviewCount: Math.max(0, Math.trunc(Number(row.review_count ?? 0) || 0)),
                lastReviewedAt:
                  typeof row.last_reviewed_at === "string" ? row.last_reviewed_at : null,
                phonetic: typeof row.phonetic === "string" ? row.phonetic : null,
                sentence: typeof row.sentence === "string" ? row.sentence.slice(0, 240) : null,
              };
            })
            .filter((item): item is OnlyDictReviewVocabItem => item !== null)
            .sort((a, b) => vocabPriorityRank(a) - vocabPriorityRank(b))
            .slice(0, 250);

          if (typeof vocabJson?.data?.total === "number" && Number.isFinite(vocabJson.data.total)) {
            vocabStats.total = Math.max(0, Math.trunc(vocabJson.data.total));
          }
        } catch {
          // Keep profile sync successful even if vocab payload parsing fails
        }
      }

      // Tally status counts from either profileSummary or pulled reviewVocab
      const rawVocabSummary = data.vocabulary ?? {};
      for (const key of ["total", "learned", "unlearned", "unsure", "favorite", "due", "totalWords"]) {
        const val = rawVocabSummary[key];
        if (typeof val === "number" && Number.isFinite(val)) {
          vocabStats[key] = Math.max(0, Math.trunc(val));
        }
      }
      if (reviewVocab.length > 0) {
        const counts = { learned: 0, unlearned: 0, unsure: 0, favorite: 0 };
        for (const item of reviewVocab) {
          counts[item.status] += 1;
        }
        for (const [k, v] of Object.entries(counts)) {
          if (vocabStats[k] === undefined) vocabStats[k] = v;
        }
        if (vocabStats.total === undefined) vocabStats.total = reviewVocab.length;
      }

      const onlydictProfiles = (data.languages?.profiles ?? [])
        .filter(
          (p): p is { code: string; cert: string; level: string; isPreferred?: boolean } =>
            Boolean(p && typeof p.code === "string" && typeof p.cert === "string" && typeof p.level === "string"),
        )
        .map((p) => ({
          code: p.code.trim().toLowerCase(),
          cert: p.cert.trim(),
          level: p.level.trim(),
          isPreferred: Boolean(p.isPreferred),
        }));

      const { streakDays, recentActivityCount } = computeReviewStreakDays(
        data.reviewActivity ?? [],
        this.nowFn(),
      );

      const examRecords: OnlyDictExamRecord[] = (data.exam?.syncedRecords ?? [])
        .filter(
          (r): r is { id: string; skill: string; title: string; date: string; score?: string } =>
            Boolean(r && typeof r.id === "string" && typeof r.skill === "string" && typeof r.title === "string" && typeof r.date === "string"),
        )
        .slice(0, 40);

      const savedCache = recoStore.upsertLearnerSyncCache({
        canonicalUserId,
        provider: ONLYDICT_PROVIDER,
        subjectId: identity.subjectId,
        externalEmail: identity.email,
        externalName: identity.name,
        tier: data.account?.tier ?? null,
        tierLabel: data.account?.tierLabel ?? null,
        nativeLanguage: data.languages?.nativeLanguage ?? "vi",
        preferredLanguage: data.languages?.preferredLearningLanguage ?? "en",
        learningLanguages: Array.isArray(data.languages?.learningLanguages)
          ? data.languages.learningLanguages
          : [],
        onlydictProfiles,
        reviewVocab,
        vocabStats,
        lookupSummary: data.lookups && typeof data.lookups === "object" ? data.lookups : {},
        streakDays,
        recentActivityCount,
        examRecords,
        syncedAt: nowIso,
        syncError: null,
      });

      const mergedProfiles =
        onlydictProfiles.length > 0
          ? recoStore.mergeOnlyDictProfilesIntoViewer(canonicalUserId, onlydictProfiles)
          : recoStore.getProfile(canonicalUserId)?.learningProfiles ?? [];

      return {
        ok: true,
        cache: savedCache,
        mergedProfiles,
        errorMessage: null,
      };
    } catch (err) {
      const msg =
        err instanceof Error && err.name === "TimeoutError"
          ? "Kết nối OnlyDict quá thời gian chờ."
          : "Không thể kết nối máy chủ OnlyDict để đồng bộ.";
      return {
        ok: false,
        cache: recoStore.getLearnerSyncCache(canonicalUserId),
        mergedProfiles: null,
        errorMessage: msg,
      };
    }
  }

  async pushLanguageProfilesToOnlyDict(
    cookie: ExtractedOnlyDictCookie,
    input: {
      nativeLanguage?: string;
      learningProfiles: readonly UserLearningLanguageProfile[];
    },
  ): Promise<OnlyDictPushResult> {
    if (input.learningProfiles.length === 0) {
      return { ok: true, errorCode: null, errorMessage: null };
    }

    const sendBatch = async (
      profilesToPush: readonly UserLearningLanguageProfile[],
    ): Promise<OnlyDictPushResult> => {
      const learningLanguages = profilesToPush.map((p) => p.code);
      const preferred =
        profilesToPush.find((p) => p.isPreferred)?.code ?? learningLanguages[0]!;
      const learningLanguageProfiles = profilesToPush.map((p) => ({
        code: p.code,
        cert: p.cert,
        level: formatLevelForOnlyDict(p),
        isPreferred: p.code === preferred,
      }));
      try {
        const response = await this.fetchFn(`${this.apiBaseUrl}/api/account/language-settings`, {
          method: "POST",
          headers: this.buildUpstreamHeaders(cookie, { json: true, origin: true }),
          body: JSON.stringify({
            nativeLanguage: input.nativeLanguage || "vi",
            learningLanguages,
            learningLanguageProfiles,
            preferredLearningLanguage: preferred,
          }),
          signal: AbortSignal.timeout(this.syncTimeoutMs),
        });
        if (response.ok) {
          return { ok: true, errorCode: null, errorMessage: null };
        }
        const errPayload = (await response.json().catch(() => null)) as {
          error?: { code?: string; message?: string };
        } | null;
        return {
          ok: false,
          errorCode: errPayload?.error?.code ?? `http_${response.status}`,
          errorMessage:
            errPayload?.error?.message ??
            `OnlyDict từ chối cập nhật ngôn ngữ (HTTP ${response.status}). Hồ sơ cục bộ trên Rub-Web vẫn đã được lưu.`,
        };
      } catch {
        return {
          ok: false,
          errorCode: "upstream_unreachable",
          errorMessage:
            "Không thể đẩy cập nhật lên OnlyDict lúc này. Hồ sơ cục bộ trên Rub-Web vẫn đã được lưu.",
        };
      }
    };

    const fullRes = await sendBatch(input.learningProfiles);
    if (fullRes.ok) return fullRes;

    // Graceful fallback for Basic/Plus OnlyDict tiers that cap total learningLanguages (e.g. Basic = 1):
    // still sync the user's preferred language cleanly instead of failing silently!
    if (fullRes.errorCode === "tier_language_limit" && input.learningProfiles.length > 1) {
      const primary =
        input.learningProfiles.find((p) => p.isPreferred) ?? input.learningProfiles[0]!;
      const fallbackRes = await sendBatch([{ ...primary, isPreferred: true }]);
      if (fallbackRes.ok) {
        return { ok: true, errorCode: "partial_tier_limit", errorMessage: null };
      }
    }
    return fullRes;
  }

  async recordLookupEventToOnlyDict(
    cookie: ExtractedOnlyDictCookie,
    input: {
      query: string;
      sourceLanguage?: string | null;
      targetLanguage?: string | null;
      meaning?: string | null;
      phonetic?: string | null;
      provider?: string | null;
      sourceUrl?: string | null;
      sourceTitle?: string | null;
    },
  ): Promise<boolean> {
    const cleanQuery = input.query.trim();
    if (!cleanQuery) return false;
    try {
      const response = await this.fetchFn(`${this.apiBaseUrl}/api/lookup-events`, {
        method: "POST",
        headers: this.buildUpstreamHeaders(cookie, { json: true, origin: true }),
        body: JSON.stringify({
          surface: "video_subtitle",
          query: cleanQuery.slice(0, 200),
          sourceLanguage: input.sourceLanguage || null,
          targetLanguage: input.targetLanguage || "vi",
          meaning: input.meaning?.trim().slice(0, 400) || null,
          phonetic: input.phonetic?.trim().slice(0, 120) || null,
          resultType: "dictionary",
          sourceUrl: input.sourceUrl || null,
          sourceTitle: input.sourceTitle?.slice(0, 200) || "Rub-Web Video Subtitle",
          contextMetadata: input.provider
            ? { lookup: { provider: input.provider } }
            : undefined,
        }),
        signal: AbortSignal.timeout(2_500),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async flushClozeEvents(
    store: RecoStore, cookie: ExtractedOnlyDictCookie, userId: string, subjectId: string,
    eventId?: string,
  ): Promise<boolean> {
    const events = store.claimClozeEvents(
      userId, subjectId, process.env.ONLYDICT_IDEMPOTENT_REVIEWS === "1", eventId,
    );
    let delivered = false;
    for (const event of events) {
      const result = await this.deliverClozeOutboxEvent(cookie, event.payload_json, event.event_id);
      if (result.ok) {
        store.markOutboxEventDelivered(event.event_id);
        delivered = true;
      } else {
        store.recordOutboxDeliveryFailure(event.event_id, result.error ?? "delivery_failed");
      }
    }
    return delivered;
  }

  async deliverClozeOutboxEvent(
    cookie: ExtractedOnlyDictCookie,
    payloadJson: string,
    eventId?: string,
  ): Promise<{ ok: boolean; error: string | null }> {
    let payload: {
      onlydictWordId?: string | null;
      nextStatusForOnlyDict?: string;
      activityDate?: string;
    };
    try {
      payload = JSON.parse(payloadJson) as typeof payload;
    } catch {
      return { ok: false, error: "invalid_outbox_payload" };
    }
    const date =
      typeof payload.activityDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(payload.activityDate)
        ? payload.activityDate
        : new Date().toISOString().slice(0, 10);

    // Contract 2.1: Never auto-promote unlearned/unsure -> learned on a single MCQ!
    const safeStatus =
      payload.nextStatusForOnlyDict === "learned" ||
      payload.nextStatusForOnlyDict === "favorite" ||
      payload.nextStatusForOnlyDict === "unlearned" ||
      payload.nextStatusForOnlyDict === "unsure"
        ? payload.nextStatusForOnlyDict
        : "unsure";

    const body = payload.onlydictWordId
      ? {
          action: "review.record",
          id: payload.onlydictWordId,
          status: safeStatus,
          countActivity: true,
          date,
        }
      : {
          action: "activity.increment",
          date,
        };

    try {
      const response = await this.fetchFn(`${this.apiBaseUrl}/api/learning`, {
        method: "POST",
        headers: this.buildUpstreamHeaders(cookie, {
          json: true,
          origin: true,
          extra: eventId ? { "Idempotency-Key": eventId } : undefined,
        }),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(3_000),
      });
      if (response.ok) return { ok: true, error: null };
      return { ok: false, error: `http_${response.status}` };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.name : "network_error",
      };
    }
  }

  buildSyncSummary(input: {
    canonicalUserId: string;
    recoStore: RecoStore;
    activeOnlyDictIdentity?: OnlyDictExternalIdentity | null;
    canLinkNow?: boolean;
    linkCsrfToken?: string | null;
  }): OnlyDictSyncSummary {
    const link = input.recoStore.findExternalLinkByCanonicalUserId(
      ONLYDICT_PROVIDER,
      input.canonicalUserId,
    );
    const cache = input.recoStore.getLearnerSyncCache(input.canonicalUserId);
    const outboxPendingCount = input.recoStore.countPendingOutboxEvents(input.canonicalUserId);
    const activeIdentity = input.activeOnlyDictIdentity ?? null;
    const isTemporarySsoProfile =
      !link &&
      activeIdentity !== null &&
      deriveUnlinkedOnlyDictUserId(activeIdentity.subjectId) === input.canonicalUserId;

    const vocabByStatus: Record<string, number> = {};
    for (const key of ["unlearned", "unsure", "favorite", "learned"]) {
      const val = cache?.vocabStats[key];
      if (typeof val === "number" && Number.isFinite(val)) {
        vocabByStatus[key] = val;
      }
    }
    const vocabTotal =
      cache?.vocabStats.total ??
      cache?.vocabStats.totalWords ??
      cache?.reviewVocab.length ??
      0;
    const vocabDueCount =
      (vocabByStatus.unlearned ?? 0) + (vocabByStatus.unsure ?? 0);
    const lookupSummary = cache?.lookupSummary ?? {};
    const lookupTotal = Math.max(0, Math.trunc(Number(lookupSummary.totalLookups ?? 0) || 0));
    const lookupUniqueWords = Math.max(0, Math.trunc(Number(lookupSummary.uniqueWords ?? 0) || 0));

    return {
      ssoMode: this.ssoMode,
      onlydictPublicUrl: this.publicUrl,
      linked: Boolean(link),
      isTemporarySsoProfile,
      canLinkNow: Boolean(input.canLinkNow),
      linkCsrfToken: input.linkCsrfToken ?? null,
      onlydictSessionActive: Boolean(activeIdentity),
      subjectId: link?.subjectId ?? activeIdentity?.subjectId ?? cache?.subjectId ?? null,
      externalEmail: link?.externalEmail ?? activeIdentity?.email ?? cache?.externalEmail ?? null,
      externalName: link?.externalName ?? activeIdentity?.name ?? cache?.externalName ?? null,
      linkedAt: link?.linkedAt ?? null,
      tier: cache?.tier ?? null,
      tierLabel: cache?.tierLabel ?? null,
      nativeLanguage: cache?.nativeLanguage ?? "vi",
      preferredLanguage: cache?.preferredLanguage ?? "en",
      learningLanguages: cache?.learningLanguages ?? [],
      streakDays: cache?.streakDays ?? 0,
      recentActivityCount: cache?.recentActivityCount ?? 0,
      vocabTotal,
      vocabDueCount,
      vocabByStatus,
      lookupTotal,
      lookupUniqueWords,
      topReviewVocab: (cache?.reviewVocab ?? []).slice(0, 20),
      examRecords: (cache?.examRecords ?? []).slice(0, 12),
      syncedAt: cache?.syncedAt ?? null,
      syncError: cache?.syncError ?? null,
      outboxPendingCount,
    };
  }
}

export function extractReviewTermsFromLearnerCache(
  cache: LearnerSyncCacheRecord | null,
  languageFilter?: string,
  limit = 60,
): string[] {
  if (!cache) return [];
  const normLang = languageFilter?.trim().toLowerCase();
  const terms: string[] = [];
  const seen = new Set<string>();
  const pushTerm = (rawWord: unknown, rawLang?: unknown) => {
    if (terms.length >= limit) return;
    if (typeof rawWord !== "string") return;
    const langBase =
      typeof rawLang === "string" ? rawLang.trim().toLowerCase().split("-")[0] : "";
    if (normLang && normLang !== "all" && langBase && langBase !== normLang) return;
    const clean = rawWord.trim().toLowerCase();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    terms.push(clean);
  };

  for (const item of cache.reviewVocab) {
    if (item.status === "learned" && terms.length >= 25) continue;
    pushTerm(item.word, item.language);
  }

  // Secondary learning signal: words frequently/recently looked up on OnlyDict Extension/Web/Rub-Web
  const lookups = cache.lookupSummary ?? {};
  for (const listKey of ["unsavedFrequentWords", "recentLookups"] as const) {
    const rawList = lookups[listKey];
    if (!Array.isArray(rawList)) continue;
    for (const row of rawList) {
      if (!row || typeof row !== "object") continue;
      const rec = row as Record<string, unknown>;
      pushTerm(rec.query ?? rec.normalizedQuery ?? rec.word, rec.sourceLanguage ?? rec.source_language);
    }
  }
  return terms;
}
