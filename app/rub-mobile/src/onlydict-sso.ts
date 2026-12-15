import * as Crypto from "expo-crypto";
import * as Linking from "expo-linking";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { AppState } from "react-native";
import {
  buildOnlyDictAppAuthUrl,
  buildOnlyDictWebConnectUrl,
  ONLYDICT_APP_SCHEME_PROBE_URL,
  parseRubAuthCallbackUrl,
  RUB_AUTH_CALLBACK_URL,
  RUB_BASE_URL,
} from "./config";
import { postJsonWithRetry, TransportNetworkError } from "./network";

export type LoginSuccessPayload =
  | {
      kind: "ticket";
      userId: string;
      displayName: string;
      authMethod: "onlydict";
      mobileTicket: string;
    }
  | {
      kind: "webview-pkce";
      userId: string;
      displayName: string;
      authMethod: "onlydict";
      code: string;
      verifier: string;
    };

interface PendingPkceAuth {
  state: string;
  verifier: string;
  expiresAt: number;
}

interface ExchangeApiResponse {
  ok?: boolean;
  authenticated?: boolean;
  mobileTicket?: string;
  user?: {
    userId?: string;
    displayName?: string;
  } | null;
  error?: {
    code?: string;
    message?: string;
  };
}

const PENDING_PKCE_KEY = "rub_onlydict_pkce_pending_v1";
const PENDING_TTL_MS = 5 * 60_000;
const SECURE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

let inFlightCallback: Promise<LoginSuccessPayload | null> | undefined;
let lastCompletedCallbackUrl: string | undefined;

function randomHex32(): string {
  return Array.from(Crypto.getRandomBytes(32), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

async function computePkceChallenge(verifier: string): Promise<string> {
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, {
    encoding: Crypto.CryptoEncoding.BASE64,
  });
  return digest.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * iOS delivers Linking URL events while the app is still transitioning from
 * background/inactive -> active. Waiting for AppState === "active" plus a short
 * settle window prevents iOS 5G URLSession/QUIC -1200 TLS handshake aborts.
 */
async function waitForForegroundActive(timeoutMs = 2500, settleMs = 350): Promise<void> {
  if (AppState.currentState !== "active") {
    await new Promise<void>((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        sub.remove();
        resolve();
      };
      const sub = AppState.addEventListener("change", (next) => {
        if (next === "active") done();
      });
      const timer = setTimeout(done, timeoutMs);
      if (AppState.currentState === "active") done();
    });
  }
  await new Promise<void>((resolve) => setTimeout(resolve, settleMs));
}

export async function clearPendingOnlyDictSso(): Promise<void> {
  await SecureStore.deleteItemAsync(PENDING_PKCE_KEY).catch(() => undefined);
}

export async function startOnlyDictSso(): Promise<
  | { mode: "app" }
  | { mode: "web"; payload: LoginSuccessPayload }
  | { mode: "cancelled" }
> {
  const state = randomHex32();
  const verifier = randomHex32();
  const challenge = await computePkceChallenge(verifier);
  const pending: PendingPkceAuth = {
    state,
    verifier,
    expiresAt: Date.now() + PENDING_TTL_MS,
  };
  await SecureStore.setItemAsync(PENDING_PKCE_KEY, JSON.stringify(pending), SECURE_OPTIONS);

  const canOpenOnlyDictApp = await Linking.canOpenURL(ONLYDICT_APP_SCHEME_PROBE_URL).catch(
    () => false,
  );
  if (canOpenOnlyDictApp) {
    try {
      await Linking.openURL(buildOnlyDictAppAuthUrl(state, challenge));
      return { mode: "app" };
    } catch {
      // Fall through to in-app OnlyDict web auth sheet if native launch fails
    }
  }

  const webUrl = buildOnlyDictWebConnectUrl(state, challenge);
  const result = await WebBrowser.openAuthSessionAsync(webUrl, RUB_AUTH_CALLBACK_URL);
  if (result.type === "success" && result.url) {
    const payload = await completeOnlyDictSsoCallback(result.url);
    if (payload) {
      return { mode: "web", payload };
    }
    return { mode: "cancelled" };
  }

  await clearPendingOnlyDictSso();
  return { mode: "cancelled" };
}

export async function completeOnlyDictSsoCallback(
  rawUrl: string,
): Promise<LoginSuccessPayload | null> {
  const parsed = parseRubAuthCallbackUrl(rawUrl);
  if (!parsed) return null;
  if (rawUrl === lastCompletedCallbackUrl) return null;
  if (inFlightCallback) return inFlightCallback;

  const task: Promise<LoginSuccessPayload | null> = (async (): Promise<LoginSuccessPayload | null> => {
    if (parsed.kind === "cancelled") {
      await clearPendingOnlyDictSso();
      lastCompletedCallbackUrl = rawUrl;
      return null;
    }

    const rawPending = await SecureStore.getItemAsync(PENDING_PKCE_KEY);
    if (!rawPending) {
      throw new Error("Phiên xác thực OnlyDict đã hết hạn. Vui lòng nhấn Tiếp tục lại.");
    }

    let pending: PendingPkceAuth | null = null;
    try {
      pending = JSON.parse(rawPending) as PendingPkceAuth;
    } catch {
      pending = null;
    }

    if (
      !pending ||
      !Number.isFinite(pending.expiresAt) ||
      pending.expiresAt <= Date.now() ||
      !/^[a-f0-9]{64}$/.test(pending.verifier) ||
      pending.state !== parsed.state
    ) {
      await clearPendingOnlyDictSso();
      throw new Error("Phiên xác thực OnlyDict không khớp hoặc đã hết hạn. Vui lòng thử lại.");
    }

    await waitForForegroundActive();

    let result;
    try {
      result = await postJsonWithRetry<ExchangeApiResponse>(
        `${RUB_BASE_URL}/api/auth/onlydict-exchange`,
        {
          code: parsed.code,
          verifier: pending.verifier,
          issueMobileTicket: true,
        },
      );
    } catch (err) {
      if (err instanceof TransportNetworkError) {
        // Every native URLSession attempt failed before reaching the server (code is still unspent).
        // Hand the encrypted HTTPS POST directly to WKWebView (WebKit networking stack, identical to Safari).
        await clearPendingOnlyDictSso();
        lastCompletedCallbackUrl = rawUrl;
        return {
          kind: "webview-pkce",
          userId: "onlydict_user",
          displayName: "OnlyDict Learner",
          authMethod: "onlydict",
          code: parsed.code,
          verifier: pending.verifier,
        };
      }
      throw err;
    }

    await clearPendingOnlyDictSso();
    const json = result.data;

    if (!result.ok || !json?.authenticated || !json.mobileTicket) {
      throw new Error(
        json?.error?.message ?? "Không thể hoàn tất đăng nhập từ OnlyDict. Vui lòng thử lại.",
      );
    }

    lastCompletedCallbackUrl = rawUrl;
    return {
      kind: "ticket",
      userId: json.user?.userId || "onlydict_user",
      displayName: json.user?.displayName || "OnlyDict Learner",
      authMethod: "onlydict",
      mobileTicket: json.mobileTicket,
    };
  })().finally(() => {
    inFlightCallback = undefined;
  });

  inFlightCallback = task;
  return task;
}
