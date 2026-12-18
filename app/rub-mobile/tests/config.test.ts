/// <reference types="node" />
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildMobilePkceRedeemSource,
  buildMobileRedeemUrl,
  buildOnlyDictAppAuthUrl,
  buildOnlyDictWebConnectUrl,
  isAppBoundRubUrl,
  isInternalRubWebViewUrl,
  ONLYDICT_BASE_URL,
  parseRubAuthCallbackUrl,
  RUB_BASE_URL,
  USE_APP_BOUND_DOMAINS,
} from "../src/config";

const appJson = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../app.json"), "utf8"),
) as {
  expo: {
    name: string;
    slug: string;
    scheme: string;
    ios: {
      bundleIdentifier: string;
      associatedDomains: string[];
      infoPlist: Record<string, unknown>;
      privacyManifests: {
        NSPrivacyTracking: boolean;
        NSPrivacyAccessedAPITypes: unknown[];
        NSPrivacyCollectedDataTypes: unknown[];
      };
    };
  };
};

const easJson = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../eas.json"), "utf8"),
) as {
  cli: { appVersionSource: string };
  build: {
    production: {
      autoIncrement: boolean;
      env: Record<string, string>;
    };
  };
};

describe("Rub Mobile iOS configuration & URL boundary compliance", () => {
  it("matches com.onlydict.rub, rub.onlydict.com, and Apple Privacy Manifest requirements", () => {
    expect(appJson.expo.ios.bundleIdentifier).toBe("com.onlydict.rub");
    expect(appJson.expo.ios.associatedDomains).toContain("applinks:rub.onlydict.com");
    expect(appJson.expo.ios.infoPlist.ITSAppUsesNonExemptEncryption).toBe(false);
    expect(appJson.expo.ios.infoPlist.LSApplicationQueriesSchemes).toContain("onlydict");
    expect(appJson.expo.ios.infoPlist.WKAppBoundDomains).toEqual(["rub.onlydict.com"]);
    expect(USE_APP_BOUND_DOMAINS).toBe(true);
    expect(isAppBoundRubUrl("https://rub.onlydict.com")).toBe(true);
    expect(isAppBoundRubUrl("http://rub.onlydict.com")).toBe(false);
    expect(isAppBoundRubUrl("http://127.0.0.1:3220")).toBe(false);
    expect(isAppBoundRubUrl("https://onlydict.com")).toBe(false);
    expect(isAppBoundRubUrl("https://evil.example")).toBe(false);
    expect(appJson.expo.ios.privacyManifests.NSPrivacyTracking).toBe(false);
    expect(appJson.expo.ios.privacyManifests.NSPrivacyAccessedAPITypes.length).toBeGreaterThanOrEqual(4);
    expect(appJson.expo.ios.privacyManifests.NSPrivacyCollectedDataTypes.length).toBeGreaterThanOrEqual(4);

    expect(easJson.cli.appVersionSource).toBe("remote");
    expect(easJson.build.production.autoIncrement).toBe(true);
    expect(easJson.build.production.env.EXPO_PUBLIC_API_BASE_URL).toBe("https://rub.onlydict.com");
    expect(easJson.build.production.env.EXPO_PUBLIC_ONLYDICT_URL).toBe("https://onlydict.com");
  });

  it("keeps rub.onlydict.com app routes inside WebView and routes legal/external links to Safari", () => {
    expect(RUB_BASE_URL).toBe("https://rub.onlydict.com");
    expect(ONLYDICT_BASE_URL).toBe("https://onlydict.com");
    expect(buildMobileRedeemUrl("abc123")).toBe(
      "https://rub.onlydict.com/api/auth/mobile-redeem?ticket=abc123",
    );
    expect(buildMobilePkceRedeemSource("code123", "ver456")).toEqual({
      uri: "https://rub.onlydict.com/api/auth/mobile-pkce-redeem",
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "code=code123&verifier=ver456",
    });
    expect(isInternalRubWebViewUrl("https://rub.onlydict.com/api/auth/mobile-pkce-redeem")).toBe(true);

    expect(isInternalRubWebViewUrl("https://rub.onlydict.com/")).toBe(true);
    expect(isInternalRubWebViewUrl("https://rub.onlydict.com/api/auth/mobile-redeem?ticket=x")).toBe(true);
    expect(isInternalRubWebViewUrl("https://rub.onlydict.com/privacy")).toBe(false);
    expect(isInternalRubWebViewUrl("https://rub.onlydict.com/terms")).toBe(false);
    expect(isInternalRubWebViewUrl("https://rub.onlydict.com/support")).toBe(false);
    expect(isInternalRubWebViewUrl("https://onlydict.com/settings")).toBe(false);
    expect(isInternalRubWebViewUrl("https://youtube.com/watch?v=123")).toBe(false);
  });

  it("builds PKCE OnlyDict app/web handoff URLs and strictly validates rub://auth/callback links", () => {
    const validState = "a".repeat(64);
    const validCode = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";

    expect(buildOnlyDictAppAuthUrl(validState, validCode)).toBe(
      `onlydict://auth/rub?state=${validState}&challenge=${validCode}`,
    );
    expect(buildOnlyDictWebConnectUrl(validState, validCode)).toBe(
      `https://onlydict.com/mobile/connect?client=rub&state=${validState}&challenge=${validCode}`,
    );

    expect(parseRubAuthCallbackUrl(`rub://auth/callback?state=${validState}&code=${validCode}`)).toEqual({
      kind: "code",
      state: validState,
      code: validCode,
    });
    expect(parseRubAuthCallbackUrl(`rub:///auth/callback?state=${validState}&code=${validCode}`)).toEqual({
      kind: "code",
      state: validState,
      code: validCode,
    });
    expect(parseRubAuthCallbackUrl(`rub://auth/callback?state=${validState}&error=cancelled`)).toEqual({
      kind: "cancelled",
      state: validState,
    });

    for (const bad of [
      `onlydict://auth/callback?state=${validState}&code=${validCode}`,
      `rub://auth/other?state=${validState}&code=${validCode}`,
      `rub://auth/callback?state=short&code=${validCode}`,
      `rub://auth/callback?state=${validState}&code=short`,
      `rub://auth/callback?state=${validState}&state=${validState}&code=${validCode}`,
      `rub://auth/callback?state=${validState}&code=${validCode}#frag`,
      `rub://user@auth/callback?state=${validState}&code=${validCode}`,
      `rub://auth:443/callback?state=${validState}&code=${validCode}`,
      "not-a-url",
      "",
      null,
    ]) {
      expect(parseRubAuthCallbackUrl(bad)).toBeNull();
    }
  });
});
