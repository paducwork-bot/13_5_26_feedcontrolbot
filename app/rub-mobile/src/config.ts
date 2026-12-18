export const DEFAULT_RUB_BASE_URL = "https://rub.onlydict.com";
export const DEFAULT_ONLYDICT_BASE_URL = "https://onlydict.com";
export const APP_BOUND_DOMAINS = ["rub.onlydict.com"] as const;

function normalizeHttpsUrl(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return fallback;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.origin;
    }
  } catch {
    // Fall back to canonical default
  }
  return fallback;
}

export const RUB_BASE_URL = normalizeHttpsUrl(
  process.env.EXPO_PUBLIC_API_BASE_URL,
  DEFAULT_RUB_BASE_URL,
);

export const ONLYDICT_BASE_URL = normalizeHttpsUrl(
  process.env.EXPO_PUBLIC_ONLYDICT_URL,
  DEFAULT_ONLYDICT_BASE_URL,
);

export function isAppBoundRubUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return APP_BOUND_DOMAINS.some((domain) => host === domain);
  } catch {
    return false;
  }
}

export const USE_APP_BOUND_DOMAINS = isAppBoundRubUrl(RUB_BASE_URL);

export const RUB_PRIVACY_URL = `${RUB_BASE_URL}/privacy`;
export const RUB_TERMS_URL = `${RUB_BASE_URL}/terms`;
export const RUB_SUPPORT_URL = `${RUB_BASE_URL}/support`;

export const RUB_AUTH_CALLBACK_URL = "rub://auth/callback";
export const ONLYDICT_APP_SCHEME_PROBE_URL = "onlydict://auth/rub";

export type ParsedRubAuthCallback =
  | { kind: "code"; state: string; code: string }
  | { kind: "cancelled"; state: string };

export interface RubWebViewSource {
  uri: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

export function buildMobileRedeemUrl(ticket: string): string {
  return `${RUB_BASE_URL}/api/auth/mobile-redeem?ticket=${encodeURIComponent(ticket)}`;
}

export function buildMobilePkceRedeemSource(code: string, verifier: string): RubWebViewSource {
  return {
    uri: `${RUB_BASE_URL}/api/auth/mobile-pkce-redeem`,
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: `code=${encodeURIComponent(code)}&verifier=${encodeURIComponent(verifier)}`,
  };
}

export function buildOnlyDictAppAuthUrl(state: string, challenge: string): string {
  return `onlydict://auth/rub?state=${encodeURIComponent(state)}&challenge=${encodeURIComponent(challenge)}`;
}

export function buildOnlyDictWebConnectUrl(state: string, challenge: string): string {
  return `${ONLYDICT_BASE_URL}/mobile/connect?client=rub&state=${encodeURIComponent(state)}&challenge=${encodeURIComponent(challenge)}`;
}

export function parseRubAuthCallbackUrl(rawUrl: string | null | undefined): ParsedRubAuthCallback | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (
      parsed.protocol !== "rub:" ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.hash
    ) {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/u, "");
    const isHostStyle = parsed.hostname === "auth" && cleanPath === "/callback";
    const isPathStyle = parsed.hostname === "" && cleanPath === "/auth/callback";
    if (!isHostStyle && !isPathStyle) return null;

    const states = parsed.searchParams.getAll("state");
    if (states.length !== 1) return null;
    const state = states[0] ?? "";
    if (!/^[a-f0-9]{64}$/.test(state)) return null;

    const errorParam = parsed.searchParams.get("error");
    if (errorParam === "cancelled") {
      return { kind: "cancelled", state };
    }

    const codes = parsed.searchParams.getAll("code");
    if (codes.length !== 1) return null;
    const code = codes[0] ?? "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(code)) return null;

    return { kind: "code", state, code };
  } catch {
    return null;
  }
}

export function isInternalRubWebViewUrl(rawUrl: string): boolean {
  if (!rawUrl || rawUrl === "about:blank") return true;
  try {
    const target = new URL(rawUrl);
    const rubOrigin = new URL(RUB_BASE_URL);
    if (target.origin !== rubOrigin.origin) return false;
    // Open legal pages in Safari view controller so user can easily close and return to feed
    if (
      target.pathname === "/privacy" ||
      target.pathname === "/terms" ||
      target.pathname === "/support"
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
