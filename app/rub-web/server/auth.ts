import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { SsoMode } from "../shared/contracts.js";
import {
  type ExtractedOnlyDictCookie,
  type OnlyDictBearerSessionPayload,
  type OnlyDictBridge,
  type OnlyDictExternalIdentity,
} from "./onlydict-bridge.js";
import {
  deriveUnlinkedOnlyDictUserId,
  ONLYDICT_PROVIDER,
  type RecoStore,
} from "./reco-store.js";

export const SESSION_COOKIE_NAME = "rub_session";
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const SESSION_CLOCK_SKEW_SECONDS = 300;
const USER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const LOOPBACK_REMOTE_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export interface AuthAccountConfig {
  userId: string;
  token: string;
  displayName: string;
  description: string;
}

export interface AuthResolution {
  authenticated: boolean;
  authRequired: boolean;
  isLoopback: boolean;
  account: AuthAccountConfig | null;
  userId: string | null;
  method: "cookie" | "header" | "loopback" | "open" | "none";
}

export function normalizeAccountUserId(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[_-]+/, "")
    .slice(0, 48);
  if (!cleaned || !USER_ID_PATTERN.test(cleaned)) return null;
  return cleaned;
}

function parseAccountValueSpec(
  userId: string,
  rawValue: string,
): AuthAccountConfig | null {
  const parts = rawValue.split("|");
  const token = (parts[0] ?? "").trim();
  if (!token) return null;
  const displayName = (parts[1] ?? "").trim().slice(0, 80) || userId;
  const description = (parts[2] ?? "").trim().slice(0, 200);
  return { userId, token, displayName, description };
}

export function loadAuthAccountsFromEnv(
  env: Record<string, string | undefined>,
): AuthAccountConfig[] {
  const accounts: AuthAccountConfig[] = [];
  const seenIds = new Set<string>();
  const seenTokens: string[] = [];

  const register = (candidate: AuthAccountConfig | null) => {
    if (!candidate) return;
    if (seenIds.has(candidate.userId)) return;
    if (seenTokens.some((existing) => constantTimeEqual(existing, candidate.token))) {
      return;
    }
    seenIds.add(candidate.userId);
    seenTokens.push(candidate.token);
    accounts.push(candidate);
  };

  const ownerToken = (env.RUB_ACCESS_TOKEN ?? "").trim();
  if (ownerToken) {
    register({
      userId: "owner",
      token: ownerToken,
      displayName: (env.RUB_OWNER_NAME ?? "").trim().slice(0, 80) || "Anh Đức (Chính)",
      description:
        (env.RUB_OWNER_DESCRIPTION ?? "").trim().slice(0, 200) ||
        "Hồ sơ xem mặc định trên rub-web (đồng bộ điện thoại & Mac)",
    });
  }

  const accountKeys = Object.keys(env)
    .filter((key) => key.startsWith("RUB_ACCOUNT_") && key.length > "RUB_ACCOUNT_".length)
    .sort((a, b) => a.localeCompare(b));

  for (const key of accountKeys) {
    const rawId = key.slice("RUB_ACCOUNT_".length);
    const userId = normalizeAccountUserId(rawId);
    const rawValue = (env[key] ?? "").trim();
    if (!userId || !rawValue) continue;
    register(parseAccountValueSpec(userId, rawValue));
  }

  const compact = (env.RUB_ACCOUNTS ?? "").trim();
  if (compact) {
    for (const entry of compact.split(/[;\n]+/)) {
      const trimmed = entry.trim();
      if (!trimmed || !trimmed.includes("=")) continue;
      const eqIdx = trimmed.indexOf("=");
      const userId = normalizeAccountUserId(trimmed.slice(0, eqIdx));
      const spec = trimmed.slice(eqIdx + 1).trim();
      if (!userId || !spec) continue;
      register(parseAccountValueSpec(userId, spec));
    }
  }

  return accounts;
}

export function resolveAccountsList(options: {
  accessToken?: string;
  accounts?: readonly AuthAccountConfig[];
}): AuthAccountConfig[] {
  const result: AuthAccountConfig[] = [];
  const seenIds = new Set<string>();
  const seenTokens: string[] = [];

  const pushUnique = (acc: AuthAccountConfig) => {
    const userId = normalizeAccountUserId(acc.userId);
    const token = acc.token.trim();
    if (!userId || !token || seenIds.has(userId)) return;
    if (seenTokens.some((existing) => constantTimeEqual(existing, token))) return;
    seenIds.add(userId);
    seenTokens.push(token);
    result.push({
      userId,
      token,
      displayName: acc.displayName.trim().slice(0, 80) || userId,
      description: acc.description.trim().slice(0, 200),
    });
  };

  for (const acc of options.accounts ?? []) {
    pushUnique(acc);
  }

  const fallbackToken = (options.accessToken ?? "").trim();
  if (fallbackToken && !seenIds.has("owner")) {
    pushUnique({
      userId: "owner",
      token: fallbackToken,
      displayName: "Anh Đức (Chính)",
      description: "Hồ sơ xem mặc định trên rub-web (đồng bộ điện thoại & Mac)",
    });
  }

  return result;
}

export function constantTimeEqual(left: string, right: string): boolean {
  if (!left || !right) return false;
  const a = crypto.createHash("sha256").update(left, "utf8").digest();
  const b = crypto.createHash("sha256").update(right, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

function sessionSigningKey(accessToken: string): Buffer {
  return crypto.createHash("sha256").update(`rub-session-v1:${accessToken}`, "utf8").digest();
}

function accountSessionSigningKey(userId: string, token: string): Buffer {
  return crypto
    .createHash("sha256")
    .update(`rub-session-v2:${userId}:${token}`, "utf8")
    .digest();
}

export function createSessionCookieValue(
  accessToken: string,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const payload = `v1.${Math.floor(nowSec)}`;
  const sig = crypto
    .createHmac("sha256", sessionSigningKey(accessToken))
    .update(payload, "utf8")
    .digest("hex");
  return `${payload}.${sig}`;
}

export function createAccountSessionCookieValue(
  account: Pick<AuthAccountConfig, "userId" | "token">,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const payload = `v2.${account.userId}.${Math.floor(nowSec)}`;
  const sig = crypto
    .createHmac("sha256", accountSessionSigningKey(account.userId, account.token))
    .update(payload, "utf8")
    .digest("hex");
  return `${payload}.${sig}`;
}

export function verifySessionCookieValue(
  cookieValue: string | undefined,
  accessToken: string,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!cookieValue || !accessToken) return false;
  const parts = cookieValue.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const issuedRaw = parts[1] ?? "";
  const suppliedSig = parts[2] ?? "";
  if (!/^\d+$/.test(issuedRaw) || !/^[a-f0-9]{64}$/i.test(suppliedSig)) return false;
  const issuedAt = Number.parseInt(issuedRaw, 10);
  if (!Number.isSafeInteger(issuedAt)) return false;
  if (issuedAt > nowSec + SESSION_CLOCK_SKEW_SECONDS) return false;
  if (nowSec - issuedAt > SESSION_TTL_SECONDS) return false;

  const expectedSig = crypto
    .createHmac("sha256", sessionSigningKey(accessToken))
    .update(`v1.${issuedRaw}`, "utf8")
    .digest("hex");
  return constantTimeEqual(suppliedSig.toLowerCase(), expectedSig.toLowerCase());
}

export function matchAccountByToken(
  suppliedToken: string,
  accounts: readonly AuthAccountConfig[],
): AuthAccountConfig | null {
  const candidate = suppliedToken.trim();
  if (!candidate || accounts.length === 0) return null;
  let matched: AuthAccountConfig | null = null;
  for (const account of accounts) {
    if (constantTimeEqual(candidate, account.token)) {
      matched = account;
    }
  }
  return matched;
}

export function verifySessionCookieAgainstAccounts(
  cookieValue: string | undefined,
  accounts: readonly AuthAccountConfig[],
  nowSec = Math.floor(Date.now() / 1000),
): AuthAccountConfig | null {
  if (!cookieValue || accounts.length === 0) return null;
  const parts = cookieValue.split(".");

  // Legacy v1.<issuedAt>.<sig> cookie maps to primary owner account
  if (parts.length === 3 && parts[0] === "v1") {
    const owner = accounts.find((acc) => acc.userId === "owner") ?? accounts[0];
    if (!owner) return null;
    return verifySessionCookieValue(cookieValue, owner.token, nowSec) ? owner : null;
  }

  // Multi-account v2.<userId>.<issuedAt>.<sig> cookie
  if (parts.length !== 4 || parts[0] !== "v2") return null;
  const userId = parts[1] ?? "";
  const issuedRaw = parts[2] ?? "";
  const suppliedSig = parts[3] ?? "";
  if (!USER_ID_PATTERN.test(userId)) return null;
  if (!/^\d+$/.test(issuedRaw) || !/^[a-f0-9]{64}$/i.test(suppliedSig)) return null;
  const issuedAt = Number.parseInt(issuedRaw, 10);
  if (!Number.isSafeInteger(issuedAt)) return null;
  if (issuedAt > nowSec + SESSION_CLOCK_SKEW_SECONDS) return null;
  if (nowSec - issuedAt > SESSION_TTL_SECONDS) return null;

  const account = accounts.find((acc) => acc.userId === userId);
  if (!account) return null;
  const expectedSig = crypto
    .createHmac("sha256", accountSessionSigningKey(account.userId, account.token))
    .update(`v2.${account.userId}.${issuedRaw}`, "utf8")
    .digest("hex");
  return constantTimeEqual(suppliedSig.toLowerCase(), expectedSig.toLowerCase()) ? account : null;
}

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

function extractHostName(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    return close >= 0 ? trimmed.slice(0, close + 1) : trimmed;
  }
  return trimmed.split(":")[0] ?? "";
}

export function isDirectLoopbackRequest(req: FastifyRequest): boolean {
  const proxyHeaders = [
    "cf-connecting-ip",
    "cf-ray",
    "cf-visitor",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-real-ip",
    "true-client-ip",
    "forwarded",
  ];
  for (const header of proxyHeaders) {
    if (req.headers[header] !== undefined) return false;
  }

  const hostRaw = String(req.headers.host ?? "").trim().toLowerCase();
  if (!hostRaw) return false;
  if (!LOOPBACK_HOSTS.has(extractHostName(hostRaw))) return false;

  const remote = req.socket?.remoteAddress;
  if (remote && !LOOPBACK_REMOTE_ADDRS.has(remote)) return false;
  return true;
}

export function isRequestSecure(req: FastifyRequest, publicAppUrl?: string): boolean {
  const xfProto = String(req.headers["x-forwarded-proto"] ?? "")
    .split(",")[0]
    ?.trim()
    .toLowerCase();
  if (xfProto === "https") return true;

  const cfVisitor = String(req.headers["cf-visitor"] ?? "").toLowerCase();
  if (cfVisitor.includes('"https"')) return true;

  if (!isDirectLoopbackRequest(req) && publicAppUrl?.toLowerCase().startsWith("https://")) {
    return true;
  }
  return false;
}

export function buildSessionSetCookie(
  accessToken: string,
  secure: boolean,
  nowSec?: number,
): string {
  const value = createSessionCookieValue(accessToken, nowSec);
  const parts = [
    `${SESSION_COOKIE_NAME}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildAccountSessionSetCookie(
  account: Pick<AuthAccountConfig, "userId" | "token">,
  secure: boolean,
  nowSec?: number,
): string {
  const value = createAccountSessionCookieValue(account, nowSec);
  const parts = [
    `${SESSION_COOKIE_NAME}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearSessionCookie(secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function authenticateRequest(
  req: FastifyRequest,
  accounts: readonly AuthAccountConfig[],
  bypassLoopback = true,
): AuthResolution {
  const isLoopback = isDirectLoopbackRequest(req);
  if (accounts.length === 0) {
    return {
      authenticated: true,
      authRequired: false,
      isLoopback,
      account: null,
      userId: null,
      method: "open",
    };
  }

  const directHeader = String(req.headers["x-rub-token"] ?? "").trim();
  if (directHeader) {
    const matched = matchAccountByToken(directHeader, accounts);
    if (matched) {
      return {
        authenticated: true,
        authRequired: true,
        isLoopback,
        account: matched,
        userId: matched.userId,
        method: "header",
      };
    }
  }

  const authHeader = String(req.headers.authorization ?? "").trim();
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) {
      const matched = matchAccountByToken(bearer, accounts);
      if (matched) {
        return {
          authenticated: true,
          authRequired: true,
          isLoopback,
          account: matched,
          userId: matched.userId,
          method: "header",
        };
      }
    }
  }

  const cookies = parseCookieHeader(
    typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
  );
  const cookieAccount = verifySessionCookieAgainstAccounts(cookies[SESSION_COOKIE_NAME], accounts);
  if (cookieAccount) {
    return {
      authenticated: true,
      authRequired: true,
      isLoopback,
      account: cookieAccount,
      userId: cookieAccount.userId,
      method: "cookie",
    };
  }

  if (bypassLoopback && isLoopback) {
    return {
      authenticated: true,
      authRequired: true,
      isLoopback,
      account: null,
      userId: null,
      method: "loopback",
    };
  }

  return {
    authenticated: false,
    authRequired: true,
    isLoopback,
    account: null,
    userId: null,
    method: "none",
  };
}

export function parseSsoMode(raw: string | undefined): SsoMode {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "dual") return "dual";
  if (clean === "sso_required" || clean === "required") return "sso_required";
  return "off";
}

export interface DualAuthResolution {
  authenticated: boolean;
  authRequired: boolean;
  isLoopback: boolean;
  account: AuthAccountConfig | null;
  userId: string | null;
  method: "cookie" | "header" | "onlydict_sso" | "dual_same_subject" | "loopback" | "open" | "none";
  statusCode: 200 | 401 | 409 | 503;
  errorCode: "UNAUTHORIZED" | "AUTH_SUBJECT_CONFLICT" | "AUTH_UPSTREAM_UNAVAILABLE" | null;
  errorMessage: string | null;
  conflict: boolean;
  upstreamUnavailable: boolean;
  canLink: boolean;
  rubAccount: AuthAccountConfig | null;
  onlydictCookie: ExtractedOnlyDictCookie | null;
  onlydictIdentity: OnlyDictExternalIdentity | null;
  onlydictLinkedCanonicalUserId: string | null;
  refreshedOnlyDictBearer: OnlyDictBearerSessionPayload | null;
}

export async function resolveDualAuthRequest(
  req: FastifyRequest,
  options: {
    accounts: readonly AuthAccountConfig[];
    ssoMode: SsoMode;
    bypassLoopback: boolean;
    onlydictBridge?: OnlyDictBridge | null;
    recoStore?: RecoStore | null;
    bypassSsoCache?: boolean;
  },
): Promise<DualAuthResolution> {
  const { accounts, ssoMode, bypassLoopback, onlydictBridge, recoStore, bypassSsoCache } = options;
  const isLoopback = isDirectLoopbackRequest(req);

  // Legacy mode: 100% identical behavior when RUB_SSO_MODE=off
  if (ssoMode === "off" || !onlydictBridge) {
    const legacy = authenticateRequest(req, accounts, bypassLoopback);
    return {
      authenticated: legacy.authenticated,
      authRequired: legacy.authRequired,
      isLoopback: legacy.isLoopback,
      account: legacy.account,
      userId: legacy.userId,
      method: legacy.method,
      statusCode: legacy.authenticated ? 200 : 401,
      errorCode: legacy.authenticated ? null : "UNAUTHORIZED",
      errorMessage: legacy.authenticated ? null : "Vui lòng đăng nhập để truy cập kho video.",
      conflict: false,
      upstreamUnavailable: false,
      canLink: false,
      rubAccount: legacy.account,
      onlydictCookie: null,
      onlydictIdentity: null,
      onlydictLinkedCanonicalUserId: null,
      refreshedOnlyDictBearer: null,
    };
  }

  // Contract 1.2: ssoMode in {dual, sso_required} forces authRequired = true and disables subjectless loopback bypass.
  const rubMatches: Array<{ account: AuthAccountConfig; method: "header" | "cookie" }> = [];
  if (ssoMode === "dual" && accounts.length > 0) {
    const directHeader = String(req.headers["x-rub-token"] ?? "").trim();
    if (directHeader) {
      const matched = matchAccountByToken(directHeader, accounts);
      if (matched) rubMatches.push({ account: matched, method: "header" });
    }
    const authHeader = String(req.headers.authorization ?? "").trim();
    if (authHeader.toLowerCase().startsWith("bearer ")) {
      const bearer = authHeader.slice(7).trim();
      if (bearer) {
        const matched = matchAccountByToken(bearer, accounts);
        if (matched) rubMatches.push({ account: matched, method: "header" });
      }
    }
    const cookies = parseCookieHeader(
      typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
    );
    const cookieAccount = verifySessionCookieAgainstAccounts(
      cookies[SESSION_COOKIE_NAME],
      accounts,
    );
    if (cookieAccount) {
      rubMatches.push({ account: cookieAccount, method: "cookie" });
    }
  }

  const primaryRub = rubMatches[0] ?? null;
  let onlydictCookie = onlydictBridge.extractAuthCredential(
    typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
  );

  // URLSession cannot return a rotated HttpOnly session to WKWebView.
  // Only the foreground page may consume a single-use OnlyDict refresh token.
  if (
    onlydictCookie?.authKind === "bearer" &&
    req.method === "GET" &&
    req.url.startsWith("/api/v1/media/") &&
    req.headers["x-rub-background"] === "1"
  ) {
    onlydictCookie = { ...onlydictCookie, refreshToken: undefined };
  }

  let onlydictIdentity: OnlyDictExternalIdentity | null = null;
  let onlydictLinkedCanonicalUserId: string | null = null;
  let onlydictCanonicalUserId: string | null = null;
  let refreshedOnlyDictBearer: OnlyDictBearerSessionPayload | null = null;

  if (onlydictCookie) {
    const verifyRes = await onlydictBridge.verifySession(onlydictCookie, {
      bypassCache: bypassSsoCache,
    });
    if (verifyRes.status === "unavailable") {
      // Contract 1.3: Fail closed (503) for SSO-only AND mixed RUB+SSO requests when OnlyDict is unreachable on cache miss.
      return {
        authenticated: false,
        authRequired: true,
        isLoopback,
        account: null,
        userId: null,
        method: "none",
        statusCode: 503,
        errorCode: "AUTH_UPSTREAM_UNAVAILABLE",
        errorMessage:
          "Máy chủ xác thực OnlyDict đang tạm gián đoạn. Hãy thử lại hoặc đăng xuất phiên OnlyDict để tiếp tục bằng Rub-Web.",
        conflict: false,
        upstreamUnavailable: true,
        canLink: false,
        rubAccount: primaryRub?.account ?? null,
        onlydictCookie,
        onlydictIdentity: null,
        onlydictLinkedCanonicalUserId: null,
        refreshedOnlyDictBearer: null,
      };
    }
    if (verifyRes.status === "valid") {
      onlydictIdentity = verifyRes.identity;
      if (verifyRes.refreshedBearer) {
        refreshedOnlyDictBearer = verifyRes.refreshedBearer;
        onlydictCookie = {
          ...onlydictCookie,
          bearerToken: verifyRes.refreshedBearer.accessToken,
          refreshToken: verifyRes.refreshedBearer.refreshToken,
          bearerExpiresAtMs:
            verifyRes.refreshedBearer.expiresAtSec !== undefined
              ? verifyRes.refreshedBearer.expiresAtSec * 1000
              : onlydictCookie.bearerExpiresAtMs,
          clientOrigin: verifyRes.refreshedBearer.clientOrigin ?? onlydictCookie.clientOrigin,
          cacheKey: crypto
            .createHash("sha256")
            .update(`bearer:${verifyRes.refreshedBearer.accessToken}`, "utf8")
            .digest("hex"),
        };
      }
      // Contract 1.3: Always resolve canonical_user_id LIVE from external_identity_links (never cached).
      const link = recoStore?.findExternalLinkBySubject(
        ONLYDICT_PROVIDER,
        onlydictIdentity.subjectId,
      );
      onlydictLinkedCanonicalUserId = link?.canonicalUserId ?? null;
      onlydictCanonicalUserId =
        onlydictLinkedCanonicalUserId ?? deriveUnlinkedOnlyDictUserId(onlydictIdentity.subjectId);
    }
  }

  // Contract 1.2: Collect ALL distinct canonical_user_ids across every valid credential.
  const distinctSubjects = new Set<string>();
  for (const m of rubMatches) {
    distinctSubjects.add(m.account.userId);
  }
  if (onlydictCanonicalUserId) {
    distinctSubjects.add(onlydictCanonicalUserId);
  }

  if (distinctSubjects.size >= 2) {
    // Allow explicit linking when there is a single unambiguous RUB session + an unlinked OnlyDict session.
    const rubUserIds = new Set(rubMatches.map((m) => m.account.userId));
    const canLink =
      rubUserIds.size === 1 &&
      primaryRub !== null &&
      onlydictIdentity !== null &&
      onlydictLinkedCanonicalUserId === null;
    const rubLabel = primaryRub?.account.displayName ?? "Rub-Web";
    const odLabel = onlydictIdentity?.email ?? onlydictIdentity?.name ?? "OnlyDict";
    return {
      authenticated: false,
      authRequired: true,
      isLoopback,
      account: null,
      userId: null,
      method: "none",
      statusCode: 409,
      errorCode: "AUTH_SUBJECT_CONFLICT",
      errorMessage: canLink
        ? `Phát hiện đồng thời phiên OnlyDict (${odLabel}) và hồ sơ Rub-Web (${rubLabel}). Hãy chọn liên kết để gộp phiên hoặc đăng xuất một trong hai.`
        : "Phát hiện xung đột giữa hai tài khoản đăng nhập khác nhau. Vui lòng đăng xuất một phiên để tiếp tục.",
      conflict: true,
      upstreamUnavailable: false,
      canLink,
      rubAccount: primaryRub?.account ?? null,
      onlydictCookie,
      onlydictIdentity,
      onlydictLinkedCanonicalUserId,
      refreshedOnlyDictBearer,
    };
  }

  if (distinctSubjects.size === 1) {
    const resolvedUserId = Array.from(distinctSubjects)[0]!;
    const hasRub = primaryRub !== null;
    const hasSso = onlydictIdentity !== null;
    const method: DualAuthResolution["method"] =
      hasRub && hasSso
        ? "dual_same_subject"
        : hasSso
          ? "onlydict_sso"
          : (primaryRub?.method ?? "cookie");
    return {
      authenticated: true,
      authRequired: true,
      isLoopback,
      account: primaryRub?.account ?? null,
      userId: resolvedUserId,
      method,
      statusCode: 200,
      errorCode: null,
      errorMessage: null,
      conflict: false,
      upstreamUnavailable: false,
      canLink: false,
      rubAccount: primaryRub?.account ?? null,
      onlydictCookie,
      onlydictIdentity,
      onlydictLinkedCanonicalUserId,
      refreshedOnlyDictBearer,
    };
  }

  return {
    authenticated: false,
    authRequired: true,
    isLoopback,
    account: null,
    userId: null,
    method: "none",
    statusCode: 401,
    errorCode: "UNAUTHORIZED",
    errorMessage: "Vui lòng đăng nhập bằng OnlyDict hoặc mã truy cập để xem kho video.",
    conflict: false,
    upstreamUnavailable: false,
    canLink: false,
    rubAccount: null,
    onlydictCookie,
    onlydictIdentity: null,
    onlydictLinkedCanonicalUserId: null,
    refreshedOnlyDictBearer: null,
  };
}

export function isAuthorizedRequest(
  req: FastifyRequest,
  accessToken: string | undefined,
  bypassLoopback = true,
): boolean {
  const accounts = resolveAccountsList({ accessToken });
  return authenticateRequest(req, accounts, bypassLoopback).authenticated;
}

export function isSameOriginMutation(req: FastifyRequest, publicAppUrl?: string): boolean {
  const secFetchSite = String(req.headers["sec-fetch-site"] ?? "")
    .trim()
    .toLowerCase();
  if (secFetchSite === "cross-site") return false;

  const rawOrigin = String(req.headers.origin ?? "").trim();
  const rawReferer = String(req.headers.referer ?? "").trim();
  const sourceHeader = rawOrigin || rawReferer;
  if (!sourceHeader) return true;
  if (rawOrigin === "null") return false;

  let parsedSource: URL;
  try {
    parsedSource = new URL(sourceHeader);
  } catch {
    return false;
  }
  if (parsedSource.protocol !== "http:" && parsedSource.protocol !== "https:") {
    return false;
  }

  const sourceHost = parsedSource.host.toLowerCase();
  const sourceHostName = extractHostName(sourceHost);

  const allowedHosts = new Set<string>();
  const hostHeader = String(req.headers.host ?? "").trim().toLowerCase();
  if (hostHeader) allowedHosts.add(hostHeader);

  const xfHost = String(req.headers["x-forwarded-host"] ?? "")
    .split(",")[0]
    ?.trim()
    .toLowerCase();
  if (xfHost) allowedHosts.add(xfHost);

  if (publicAppUrl) {
    try {
      allowedHosts.add(new URL(publicAppUrl).host.toLowerCase());
    } catch {
      // Ignore malformed PUBLIC_APP_URL
    }
  }

  if (allowedHosts.has(sourceHost)) return true;
  const pathname = req.url.split("?", 1)[0] ?? req.url;
  if (isDirectLoopbackRequest(req) && LOOPBACK_HOSTS.has(sourceHostName)) {
    // Internal loopback APIs only accept same-port or local Control Center (:8787) origins.
    if (pathname.startsWith("/api/internal/")) {
      const port = parsedSource.port || (parsedSource.protocol === "https:" ? "443" : "80");
      return port === "8787";
    }
    return true;
  }
  return false;
}
