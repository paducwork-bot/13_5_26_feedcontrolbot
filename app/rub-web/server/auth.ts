import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";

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
