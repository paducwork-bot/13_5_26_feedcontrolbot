import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";

export const SESSION_COOKIE_NAME = "rub_session";
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const SESSION_CLOCK_SKEW_SECONDS = 300;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const LOOPBACK_REMOTE_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function constantTimeEqual(left: string, right: string): boolean {
  if (!left || !right) return false;
  const a = crypto.createHash("sha256").update(left, "utf8").digest();
  const b = crypto.createHash("sha256").update(right, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

function sessionSigningKey(accessToken: string): Buffer {
  return crypto.createHash("sha256").update(`rub-session-v1:${accessToken}`, "utf8").digest();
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
    "x-forwarded-for",
    "x-forwarded-host",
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

export function isAuthorizedRequest(
  req: FastifyRequest,
  accessToken: string | undefined,
  bypassLoopback = true,
): boolean {
  const expected = (accessToken ?? "").trim();
  if (!expected) return true;
  if (bypassLoopback && isDirectLoopbackRequest(req)) return true;

  const directHeader = String(req.headers["x-rub-token"] ?? "").trim();
  if (directHeader && constantTimeEqual(directHeader, expected)) return true;

  const authHeader = String(req.headers.authorization ?? "").trim();
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer && constantTimeEqual(bearer, expected)) return true;
  }

  const cookies = parseCookieHeader(
    typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
  );
  return verifySessionCookieValue(cookies[SESSION_COOKIE_NAME], expected);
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
  if (isDirectLoopbackRequest(req) && LOOPBACK_HOSTS.has(sourceHostName)) {
    return true;
  }
  return false;
}
