import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAccountSessionSetCookie,
  type AuthAccountConfig,
} from "../server/auth.js";
import {
  DEFAULT_APPLE_BUNDLE_ID,
  DEFAULT_APPLE_TEAM_ID,
  DEFAULT_RUB_PUBLIC_URL,
} from "../server/compliance-pages.js";
import {
  DEFAULT_ONLYDICT_API_BASE_URL,
  DEFAULT_ONLYDICT_PUBLIC_URL,
  OnlyDictBridge,
  type FetchLike,
} from "../server/onlydict-bridge.js";
import {
  deriveUnlinkedOnlyDictUserId,
  ONLYDICT_PROVIDER,
  RecoStore,
} from "../server/reco-store.js";
import { createServer } from "../server/server.js";
import { WarehouseStore } from "../server/warehouse.js";

const tempDirs: string[] = [];

function createMinimalWarehouseFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-web-apple-test-"));
  tempDirs.push(dir);
  const warehouseDir = path.join(dir, "warehouse");
  fs.mkdirSync(warehouseDir, { recursive: true });
  const dbPath = path.join(warehouseDir, "warehouse.sqlite3");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE videos (
      video_key TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      post_id TEXT NOT NULL,
      bundle_relpath TEXT NOT NULL,
      account_handle TEXT,
      profile_url TEXT,
      post_url TEXT,
      title TEXT,
      source_status TEXT NOT NULL DEFAULT 'complete',
      has_video INTEGER NOT NULL DEFAULT 1,
      has_audio_stream INTEGER NOT NULL DEFAULT 1,
      has_transcript INTEGER NOT NULL DEFAULT 1,
      duration_sec REAL,
      width INTEGER,
      height INTEGER,
      video_codec TEXT,
      audio_type TEXT,
      content_format TEXT,
      primary_topic TEXT,
      labels_json TEXT,
      video_language TEXT,
      quality_grade TEXT,
      quality_score REAL,
      selection_score REAL,
      views INTEGER,
      likes INTEGER,
      saves INTEGER,
      comments INTEGER,
      published_at TEXT,
      ingested_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE assets (
      asset_id TEXT PRIMARY KEY,
      video_key TEXT NOT NULL,
      role TEXT NOT NULL,
      relpath TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      media_type TEXT
    );
  `);
  db.close();
  return warehouseDir;
}

const TEST_ACCOUNTS: AuthAccountConfig[] = [
  {
    userId: "owner",
    token: "owner-secret-token-apple-test",
    displayName: "Anh Đức (Chính)",
    description: "Main profile",
  },
];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("rub.onlydict.com domain defaults & Apple App Store compliance", () => {
  it("defaults to rub.onlydict.com -> onlydict.com (127.0.0.1:3100) and Team 4UPAH85MDG", () => {
    expect(DEFAULT_RUB_PUBLIC_URL).toBe("https://rub.onlydict.com");
    expect(DEFAULT_ONLYDICT_PUBLIC_URL).toBe("https://onlydict.com");
    expect(DEFAULT_ONLYDICT_API_BASE_URL).toBe("http://127.0.0.1:3100");
    expect(DEFAULT_APPLE_TEAM_ID).toBe("4UPAH85MDG");
    expect(DEFAULT_APPLE_BUNDLE_ID).toBe("com.onlydict.rub");
  });

  it("serves /.well-known/apple-app-site-association and /privacy, /terms, /support publicly", async () => {
    const warehouseDir = createMinimalWarehouseFixture();
    const store = new WarehouseStore({ warehouseDir });
    const recoStore = new RecoStore(":memory:");
    const app = await createServer({
      store,
      recoStore,
      learningStore: null,
      accounts: TEST_ACCOUNTS,
      publicAppUrl: "https://rub.onlydict.com",
      ssoMode: "dual",
    });

    try {
      const aasaRes = await app.inject({
        method: "GET",
        url: "/.well-known/apple-app-site-association",
        headers: { host: "rub.onlydict.com" },
      });
      expect(aasaRes.statusCode).toBe(200);
      expect(aasaRes.headers["content-type"]).toContain("application/json");
      const aasa = aasaRes.json();
      expect(aasa.applinks.details[0].appIDs).toEqual(["4UPAH85MDG.com.onlydict.rub"]);
      expect(aasa.webcredentials.apps).toEqual(["4UPAH85MDG.com.onlydict.rub"]);

      for (const route of ["/privacy", "/terms", "/support"]) {
        const res = await app.inject({
          method: "GET",
          url: route,
          headers: { host: "rub.onlydict.com" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.headers["content-type"]).toContain("text/html");
        expect(res.body).toContain("rub.onlydict.com");
        expect(res.body).toContain("onlydict.com");
      }
      const privacyRes = await app.inject({
        method: "GET",
        url: "/privacy",
        headers: { host: "rub.onlydict.com" },
      });
      expect(privacyRes.body).toContain("DELETE /api/account");
    } finally {
      await app.close();
      recoStore.close();
    }
  });

  it("enforces auth, CSRF, and explicit DELETE confirmation on DELETE /api/account", async () => {
    const warehouseDir = createMinimalWarehouseFixture();
    const store = new WarehouseStore({ warehouseDir });
    const recoStore = new RecoStore(":memory:");
    const app = await createServer({
      store,
      recoStore,
      learningStore: null,
      accounts: TEST_ACCOUNTS,
      publicAppUrl: "https://rub.onlydict.com",
      ssoMode: "off",
      bypassLoopbackAuth: true,
    });

    const ownerCookie = buildAccountSessionSetCookie(TEST_ACCOUNTS[0]!, true).split(";")[0]!;

    try {
      // 1. Anonymous remote request -> 401
      const anonRes = await app.inject({
        method: "DELETE",
        url: "/api/account",
        headers: {
          host: "rub.onlydict.com",
          origin: "https://rub.onlydict.com",
          "cf-connecting-ip": "1.2.3.4",
        },
        payload: { confirm: "DELETE" },
      });
      expect(anonRes.statusCode).toBe(401);

      // 2. Subjectless loopback request (no cookie) -> still 401 (never wipes owner anonymously!)
      const loopbackAnonRes = await app.inject({
        method: "DELETE",
        url: "/api/account",
        headers: { host: "127.0.0.1:3220", origin: "http://127.0.0.1:3220" },
        payload: { confirm: "DELETE" },
      });
      expect(loopbackAnonRes.statusCode).toBe(401);

      // 3. Cross-origin DELETE -> 403 CSRF
      const csrfRes = await app.inject({
        method: "DELETE",
        url: "/api/account",
        headers: {
          host: "rub.onlydict.com",
          origin: "https://evil.example",
          cookie: ownerCookie,
        },
        payload: { confirm: "DELETE" },
      });
      expect(csrfRes.statusCode).toBe(403);

      // 4. Wrong confirmation string -> 400
      const badConfirmRes = await app.inject({
        method: "DELETE",
        url: "/api/account",
        headers: {
          host: "rub.onlydict.com",
          origin: "https://rub.onlydict.com",
          cookie: ownerCookie,
        },
        payload: { confirm: "yes" },
      });
      expect(badConfirmRes.statusCode).toBe(400);
      expect(badConfirmRes.json().error.code).toBe("INVALID_CONFIRMATION");
    } finally {
      await app.close();
      recoStore.close();
    }
  });

  it("permanently deletes OnlyDict SSO od_* user profile & data and scrubs linked owner data", async () => {
    const warehouseDir = createMinimalWarehouseFixture();
    const store = new WarehouseStore({ warehouseDir });
    const recoStore = new RecoStore(":memory:");

    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/auth/get-session")) {
        return new Response(
          JSON.stringify({
            session: {
              id: "sess_del_1",
              userId: "od_subject_delete_me",
              expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            },
            user: {
              id: "od_subject_delete_me",
              email: "reviewer@onlydict.com",
              name: "App Reviewer",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    };

    const bridge = new OnlyDictBridge({
      ssoMode: "dual",
      apiBaseUrl: "http://127.0.0.1:3100",
      publicUrl: "https://onlydict.com",
      allowedLinkOrigins: ["https://rub.onlydict.com"],
      csrfSecret: "delete-test-secret",
      fetchFn: mockFetch,
    });

    const app = await createServer({
      store,
      recoStore,
      learningStore: null,
      accounts: TEST_ACCOUNTS,
      publicAppUrl: "https://rub.onlydict.com",
      ssoMode: "dual",
      onlydictBridge: bridge,
    });

    const odCookie = "__Secure-better-auth.session_token=valid_od_delete_token";
    const odUserId = deriveUnlinkedOnlyDictUserId("od_subject_delete_me");

    try {
      // Seed data for unlinked OnlyDict SSO user (`od_*`)
      recoStore.ensureProfile(odUserId, "App Reviewer", "OnlyDict SSO");
      recoStore.updateProfileMetadata(odUserId, {
        birthDate: "1996-05-10",
        gender: "female",
        learningProfiles: [
          {
            code: "en",
            cert: "IELTS",
            level: "6.5",
            isPreferred: true,
            skills: { listening: "weak", speaking: "average", reading: "strong", writing: "skip" },
          },
        ],
      });
      recoStore.recordToggleInteraction({
        userId: odUserId,
        videoKey: "tiktok:vid1",
        kind: "like",
        value: true,
        features: [{ axis: "primary_topic", value: "study", weight: 1 }],
      });
      recoStore.upsertSubtitleSettings(odUserId, { fontSize: 20 });
      recoStore.upsertPlaybackPreferences(odUserId, { autoNext: true });
      recoStore.upsertLearnerSyncCache({
        canonicalUserId: odUserId,
        provider: ONLYDICT_PROVIDER,
        subjectId: "od_subject_delete_me",
        externalEmail: "reviewer@onlydict.com",
        externalName: "App Reviewer",
        tier: "pro",
        tierLabel: "Pro",
        nativeLanguage: "vi",
        preferredLanguage: "en",
        learningLanguages: ["en"],
        onlydictProfiles: [],
        reviewVocab: [],
        vocabStats: {},
        lookupSummary: {},
        streakDays: 3,
        recentActivityCount: 5,
        examRecords: [],
        syncedAt: new Date().toISOString(),
        syncError: null,
      });

      const delOdRes = await app.inject({
        method: "DELETE",
        url: "/api/account",
        headers: {
          host: "rub.onlydict.com",
          origin: "https://rub.onlydict.com",
          cookie: odCookie,
        },
        payload: { confirm: "DELETE" },
      });
      expect(delOdRes.statusCode).toBe(200);
      expect(delOdRes.json()).toEqual({
        ok: true,
        deleted: true,
        userId: odUserId,
        deletedProfileRow: true,
        unlinkedOnlyDict: false,
        onlydictAccountUrl: "https://onlydict.com/settings",
      });
      const delCookies = ([] as string[]).concat(delOdRes.headers["set-cookie"] ?? []).join("\n");
      expect(delCookies).toContain("rub_session=;");
      expect(delCookies).toContain("rub_od_bearer=;");
      expect(delCookies).toContain("Max-Age=0");
      expect(recoStore.getProfile(odUserId)).toBeNull();
      expect(recoStore.getLearnerSyncCache(odUserId)).toBeNull();
      expect(bridge.getAuthCacheSize()).toBe(0);

      // Seed linked owner account & test DELETE /api/v1/account alias
      recoStore.updateProfileMetadata("owner", {
        birthDate: "1995-01-01",
        gender: "male",
        learningProfiles: [
          {
            code: "zh",
            cert: "HSK",
            level: "4",
            isPreferred: true,
            skills: { listening: "strong", speaking: "strong", reading: "weak", writing: "skip" },
          },
        ],
      });
      const linkRes = recoStore.linkExternalIdentityAtomic({
        provider: ONLYDICT_PROVIDER,
        subjectId: "od_linked_owner_subject",
        canonicalUserId: "owner",
        externalEmail: "owner@onlydict.com",
        externalName: "Owner",
      });
      expect(linkRes.ok).toBe(true);

      const ownerCookie = buildAccountSessionSetCookie(TEST_ACCOUNTS[0]!, true).split(";")[0]!;
      const delOwnerRes = await app.inject({
        method: "DELETE",
        url: "/api/v1/account",
        headers: {
          host: "rub.onlydict.com",
          origin: "https://rub.onlydict.com",
          cookie: ownerCookie,
        },
        payload: { confirm: "DELETE" },
      });
      expect(delOwnerRes.statusCode).toBe(200);
      expect(delOwnerRes.json()).toEqual({
        ok: true,
        deleted: true,
        userId: "owner",
        deletedProfileRow: false,
        unlinkedOnlyDict: true,
        onlydictAccountUrl: "https://onlydict.com/settings",
      });
      const scrubbedOwner = recoStore.getProfile("owner");
      expect(scrubbedOwner).not.toBeNull();
      expect(scrubbedOwner?.birthDate).toBeNull();
      expect(scrubbedOwner?.gender).toBe("unspecified");
      expect(scrubbedOwner?.learningProfiles).toEqual([]);
      expect(recoStore.findExternalLinkByCanonicalUserId(ONLYDICT_PROVIDER, "owner")).toBeNull();
    } finally {
      await app.close();
      recoStore.close();
    }
  });

  it("authenticates directly via OnlyDict /api/native-auth Bearer token and one-time mobile ticket handoff", async () => {
    const warehouseDir = createMinimalWarehouseFixture();
    const store = new WarehouseStore({ warehouseDir });
    const recoStore = new RecoStore(":memory:");
    const sampleBearerToken = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url === "http://127.0.0.1:3100/api/native-auth") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          action?: string;
          email?: string;
          password?: string;
        };
        if (body.action === "login" && body.email === "demo@onlydict.com" && body.password === "DemoPass1234!") {
          return new Response(
            JSON.stringify({
              accessToken: sampleBearerToken,
              sessionId: "client_sess_1",
              user: { id: "od_native_user_1", email: "demo@onlydict.com", name: "Demo Learner" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const headers = init?.headers as Record<string, string> | undefined;
        if (body.action === "session" && headers?.Authorization === `Bearer ${sampleBearerToken}`) {
          return new Response(
            JSON.stringify({
              user: { id: "od_native_user_1", email: "demo@onlydict.com", name: "Demo Learner" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
      }
      return new Response("{}", { status: 404 });
    };

    const bridge = new OnlyDictBridge({
      ssoMode: "dual",
      apiBaseUrl: "http://127.0.0.1:3100",
      publicUrl: "https://onlydict.com",
      allowedLinkOrigins: ["https://rub.onlydict.com"],
      csrfSecret: "mobile-bearer-test-secret",
      fetchFn: mockFetch,
    });

    const app = await createServer({
      store,
      recoStore,
      learningStore: null,
      accounts: TEST_ACCOUNTS,
      publicAppUrl: "https://rub.onlydict.com",
      ssoMode: "dual",
      onlydictBridge: bridge,
    });

    try {
      // 1. Native mobile login (no Origin header) returns one-time mobileTicket
      const loginRes = await app.inject({
        method: "POST",
        url: "/api/auth/onlydict-login",
        headers: { host: "rub.onlydict.com" },
        payload: {
          email: "demo@onlydict.com",
          password: "DemoPass1234!",
          issueMobileTicket: true,
        },
      });
      expect(loginRes.statusCode).toBe(200);
      const loginBody = loginRes.json();
      expect(loginBody.authenticated).toBe(true);
      expect(typeof loginBody.mobileTicket).toBe("string");
      expect(loginBody.mobileTicket.length).toBe(64);

      // 2. Redeem one-time ticket sets encrypted HttpOnly rub_od_bearer cookie & redirects to /
      const redeemRes = await app.inject({
        method: "GET",
        url: `/api/auth/mobile-redeem?ticket=${loginBody.mobileTicket}`,
        headers: { host: "rub.onlydict.com" },
      });
      expect(redeemRes.statusCode).toBe(302);
      expect(redeemRes.headers.location).toBe("/");
      const setCookies = ([] as string[]).concat(redeemRes.headers["set-cookie"] ?? []);
      const bearerCookie = setCookies.find((c) => c.startsWith("rub_od_bearer="))?.split(";")[0];
      expect(bearerCookie).toBeTruthy();

      // 3. Replaying the same ticket sets NO cookie
      const replayRes = await app.inject({
        method: "GET",
        url: `/api/auth/mobile-redeem?ticket=${loginBody.mobileTicket}`,
        headers: { host: "rub.onlydict.com" },
      });
      expect(replayRes.statusCode).toBe(302);
      expect(replayRes.headers["set-cookie"]).toBeUndefined();

      // 4. Subsequent /api/auth/status using rub_od_bearer cookie authenticates via OnlyDict Bearer
      const statusRes = await app.inject({
        method: "GET",
        url: "/api/auth/status",
        headers: { host: "rub.onlydict.com", cookie: bearerCookie! },
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json().authenticated).toBe(true);
      expect(statusRes.json().onlydictSession.email).toBe("demo@onlydict.com");
    } finally {
      await app.close();
      recoStore.close();
    }
  });

  it("exchanges PKCE code via /api/auth/onlydict-exchange and transparently refreshes expired Bearer tokens single-flight", async () => {
    const warehouseDir = createMinimalWarehouseFixture();
    const store = new WarehouseStore({ warehouseDir });
    const recoStore = new RecoStore(":memory:");
    const sampleCode = "CdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcdefg";
    const sampleVerifier = "a".repeat(64);
    const initialAccess = "AccessTokenOne_0123456789_-abcdefghijklmnop";
    const initialRefresh = "RefreshTokenOne_0123456789_-abcdefghijklmno";
    const rotatedAccess = "AccessTokenTwo_0123456789_-abcdefghijklmnop";
    const rotatedRefresh = "RefreshTokenTwo_0123456789_-abcdefghijklmno";

    let nowMs = Date.parse("2026-12-14T10:00:00Z");
    let refreshCalls = 0;

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url === "http://127.0.0.1:3100/api/client-auth/exchange") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          client?: { type?: string; origin?: string };
          code?: string;
          verifier?: string;
        };
        if (
          body.client?.type === "mobile" &&
          body.client?.origin === "rub://auth" &&
          body.code === sampleCode &&
          body.verifier === sampleVerifier
        ) {
          return new Response(
            JSON.stringify({
              accessToken: initialAccess,
              refreshToken: initialRefresh,
              expiresAt: Math.floor((nowMs + 15 * 60_000) / 1000),
              sessionId: "rub_client_sess_1",
              user: { id: "od_pkce_user_1", email: "pkce@onlydict.com", name: "PKCE Learner" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: "Invalid code" }), { status: 401 });
      }
      if (url === "http://127.0.0.1:3100/api/client-auth/refresh") {
        refreshCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          client?: { type?: string; origin?: string };
          refreshToken?: string;
        };
        if (
          body.client?.type === "mobile" &&
          body.client?.origin === "rub://auth" &&
          body.refreshToken === initialRefresh
        ) {
          return new Response(
            JSON.stringify({
              accessToken: rotatedAccess,
              refreshToken: rotatedRefresh,
              expiresAt: Math.floor((nowMs + 15 * 60_000) / 1000),
              sessionId: "rub_client_sess_1",
              user: { id: "od_pkce_user_1", email: "pkce@onlydict.com", name: "PKCE Learner" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: "Invalid refresh" }), { status: 401 });
      }
      if (url === "http://127.0.0.1:3100/api/native-auth") {
        const headers = init?.headers as Record<string, string> | undefined;
        if (headers?.Authorization === `Bearer ${rotatedAccess}`) {
          return new Response(
            JSON.stringify({
              user: { id: "od_pkce_user_1", email: "pkce@onlydict.com", name: "PKCE Learner" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: "Expired" }), { status: 401 });
      }
      return new Response("{}", { status: 404 });
    };

    const bridge = new OnlyDictBridge({
      ssoMode: "dual",
      apiBaseUrl: "http://127.0.0.1:3100",
      publicUrl: "https://onlydict.com",
      allowedLinkOrigins: ["https://rub.onlydict.com"],
      csrfSecret: "pkce-exchange-test-secret",
      fetchFn: mockFetch,
      nowFn: () => nowMs,
    });

    const app = await createServer({
      store,
      recoStore,
      learningStore: null,
      accounts: TEST_ACCOUNTS,
      publicAppUrl: "https://rub.onlydict.com",
      ssoMode: "dual",
      onlydictBridge: bridge,
    });

    try {
      // 1. Exchange PKCE code -> returns one-time mobileTicket
      const exRes = await app.inject({
        method: "POST",
        url: "/api/auth/onlydict-exchange",
        headers: { host: "rub.onlydict.com" },
        payload: {
          code: sampleCode,
          verifier: sampleVerifier,
          issueMobileTicket: true,
        },
      });
      expect(exRes.statusCode).toBe(200);
      const exBody = exRes.json();
      expect(exBody.authenticated).toBe(true);
      expect(exBody.mobileTicket).toMatch(/^[a-f0-9]{64}$/);

      // 2. Redeem ticket -> receives sealed b2 cookie
      const redeemRes = await app.inject({
        method: "GET",
        url: `/api/auth/mobile-redeem?ticket=${exBody.mobileTicket}`,
        headers: { host: "rub.onlydict.com" },
      });
      expect(redeemRes.statusCode).toBe(302);
      const initialCookie = ([] as string[])
        .concat(redeemRes.headers["set-cookie"] ?? [])
        .find((c) => c.startsWith("rub_od_bearer=b2."))
        ?.split(";")[0];
      expect(initialCookie).toBeTruthy();

      // 3. Advance clock past 15-minute accessToken expiry and fire 2 concurrent requests
      nowMs += 16 * 60_000;
      const background = await app.inject({
        method: "GET",
        url: "/api/v1/media/tiktok/demo/video?v=abcdef012345",
        headers: { host: "rub.onlydict.com", cookie: initialCookie!, "x-rub-background": "1" },
      });
      expect(background.statusCode).toBe(401);
      expect(background.headers["set-cookie"]).toBeUndefined();
      expect(refreshCalls).toBe(0);

      const [r1, r2] = await Promise.all([
        app.inject({
          method: "GET",
          url: "/api/auth/status",
          headers: { host: "rub.onlydict.com", cookie: initialCookie! },
        }),
        app.inject({
          method: "GET",
          url: "/api/auth/status",
          headers: { host: "rub.onlydict.com", cookie: initialCookie! },
        }),
      ]);
      expect(refreshCalls).toBe(1);
      expect(r1.statusCode).toBe(200);
      expect(r2.statusCode).toBe(200);
      expect(r1.json().authenticated).toBe(true);
      expect(r1.json().onlydictSession.email).toBe("pkce@onlydict.com");

      // Both responses rotate the cookie transparently so WKWebView stays signed in
      const rotatedCookie = ([] as string[])
        .concat(r1.headers["set-cookie"] ?? [])
        .find((c) => c.startsWith("rub_od_bearer=b2."))
        ?.split(";")[0];
      expect(rotatedCookie).toBeTruthy();
      expect(rotatedCookie).not.toBe(initialCookie);

      // 4. Subsequent request with rotated cookie verifies cleanly via /api/native-auth
      const afterRefresh = await app.inject({
        method: "GET",
        url: "/api/auth/status",
        headers: { host: "rub.onlydict.com", cookie: rotatedCookie! },
      });
      expect(afterRefresh.statusCode).toBe(200);
      expect(afterRefresh.json().authenticated).toBe(true);

      // 5. WKWebView POST fallback /api/auth/mobile-pkce-redeem exchanges form body and 303-redirects to /
      const webViewFallbackRes = await app.inject({
        method: "POST",
        url: "/api/auth/mobile-pkce-redeem",
        headers: {
          host: "rub.onlydict.com",
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: `code=${encodeURIComponent(sampleCode)}&verifier=${encodeURIComponent(sampleVerifier)}`,
      });
      expect(webViewFallbackRes.statusCode).toBe(303);
      expect(webViewFallbackRes.headers.location).toBe("/");
      const fallbackCookie = ([] as string[])
        .concat(webViewFallbackRes.headers["set-cookie"] ?? [])
        .find((c) => c.startsWith("rub_od_bearer=b2."));
      expect(fallbackCookie).toBeTruthy();
    } finally {
      await app.close();
      recoStore.close();
    }
  });
});
