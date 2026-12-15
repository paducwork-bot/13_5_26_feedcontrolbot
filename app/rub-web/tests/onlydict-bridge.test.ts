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
  computeReviewStreakDays,
  extractOnlyDictSessionCookie,
  extractReviewTermsFromLearnerCache,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-web-s2-test-"));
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
    token: "owner-secret-token-12345",
    displayName: "Anh Đức (Chính)",
    description: "Main profile",
  },
  {
    userId: "acc2",
    token: "acc2-secret-token-67890",
    displayName: "Guest Two",
    description: "Secondary profile",
  },
];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("S2 OnlyDict Bridge & Fail-Closed Dual-Auth", () => {
  it("extracts only OnlyDict Better Auth cookies and computes UTC streak days accurately", () => {
    const extracted = extractOnlyDictSessionCookie(
      "rub_session=v2.owner.1.abc; __Secure-better-auth.session_token=tok_xyz.sig; other=1",
    );
    expect(extracted).not.toBeNull();
    expect(extracted?.cookieName).toBe("__Secure-better-auth.session_token");
    expect(extracted?.rawCookiePair).toBe("__Secure-better-auth.session_token=tok_xyz.sig");
    expect(extracted?.rawCookiePair).not.toContain("rub_session");

    const nowMs = Date.parse("2026-12-13T10:00:00Z");
    const streak = computeReviewStreakDays(
      [
        { date: "2026-12-13", count: 5 },
        { date: "2026-12-12", count: 2 },
        { date: "2026-12-11", count: 1 },
        { date: "2026-12-09", count: 4 },
      ],
      nowMs,
    );
    expect(streak.streakDays).toBe(3);
    expect(streak.recentActivityCount).toBe(12);
  });

  it("enforces fail-closed authRequired and disables subjectless loopback bypass on /api/v1/* in dual and sso_required modes", async () => {
    const warehouseDir = createMinimalWarehouseFixture();
    const store = new WarehouseStore({ warehouseDir });
    const recoStore = new RecoStore(":memory:");
    const bridge = new OnlyDictBridge({
      ssoMode: "dual",
      allowedLinkOrigins: ["https://rub.mexxai.com"],
      fetchFn: async () => new Response("null", { status: 200 }),
    });

    // Notice accounts is empty [] — Contract 1.2: must STILL force authRequired = true (never method: "open")!
    const app = await createServer({
      store,
      recoStore,
      learningStore: null,
      accounts: [],
      ssoMode: "dual",
      onlydictBridge: bridge,
      bypassLoopbackAuth: true,
    });

    try {
      const loopbackV1 = await app.inject({
        method: "GET",
        url: "/api/v1/profile/me",
        headers: { host: "127.0.0.1:3220" },
      });
      expect(loopbackV1.statusCode).toBe(401);

      // Loopback Control Center /api/internal/reco/* stays accessible on loopback!
      const loopbackInternal = await app.inject({
        method: "GET",
        url: "/api/internal/reco/learning-shadow",
        headers: { host: "127.0.0.1:3220" },
      });
      expect(loopbackInternal.statusCode).toBe(200);

      const statusRes = await app.inject({
        method: "GET",
        url: "/api/auth/status",
        headers: { host: "127.0.0.1:3220" },
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json().authRequired).toBe(true);
      expect(statusRes.json().authenticated).toBe(false);
    } finally {
      await app.close();
      recoStore.close();
    }
  });

  it("detects 409 AUTH_SUBJECT_CONFLICT simultaneously, enforces strict link CSRF/Origin/live-verify, and preserves owner history upon atomic link", async () => {
    const warehouseDir = createMinimalWarehouseFixture();
    const store = new WarehouseStore({ warehouseDir });
    const recoStore = new RecoStore(":memory:");
    recoStore.createProfile("owner", "Anh Đức (Chính)", "Owner profile");
    recoStore.updateProfileMetadata("owner", {
      learningProfiles: [
        {
          code: "zh",
          cert: "HSK",
          level: "4",
          isPreferred: false,
          skills: { listening: "strong", speaking: "strong", reading: "weak", writing: "skip" },
          notes: "Không học viết chữ Hán",
        },
      ],
    });

    let getSessionCalls = 0;
    let upstreamDown = false;
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (upstreamDown) {
        throw new Error("ECONNREFUSED");
      }
      if (url.endsWith("/api/auth/get-session")) {
        getSessionCalls += 1;
        const cookie = String((init?.headers as Record<string, string>)?.Cookie ?? "");
        if (cookie.includes("valid_od_token")) {
          return new Response(
            JSON.stringify({
              session: {
                id: "sess_od_123",
                userId: "user_od_abc",
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
              },
              user: {
                id: "user_od_abc",
                email: "duc@mexxai.com",
                name: "Anh Duc",
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("null", { status: 200 });
      }
      if (url.endsWith("/api/learning-profile")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              account: { tier: "pro", tierLabel: "Pro" },
              languages: {
                nativeLanguage: "vi",
                preferredLearningLanguage: "en",
                learningLanguages: ["en", "zh"],
                profiles: [
                  { code: "en", cert: "IELTS", level: "6.5", isPreferred: true },
                  { code: "zh", cert: "HSK", level: "Cấp 4", isPreferred: false },
                ],
              },
              vocabulary: { total: 42, unlearned: 10, unsure: 5, learned: 27 },
              reviewActivity: [{ date: new Date().toISOString().slice(0, 10), count: 8 }],
              exam: { syncedRecords: [{ id: "ex1", skill: "reading", title: "Cam 19", date: "2026-12-10", score: "7.5" }] },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/learning")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              total: 2,
              items: [
                {
                  id: "v1",
                  word: "significant",
                  meaning: "đáng kể",
                  language: "en",
                  status: "unsure",
                  review_count: 1,
                },
                {
                  id: "v2",
                  word: "经济",
                  meaning: "kinh tế",
                  language: "zh",
                  status: "unlearned",
                  review_count: 0,
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    };

    const bridge = new OnlyDictBridge({
      ssoMode: "dual",
      apiBaseUrl: "http://127.0.0.1:3000",
      publicUrl: "https://onlydict.mexxai.com",
      allowedLinkOrigins: ["https://rub.mexxai.com"],
      csrfSecret: "unit-test-csrf-secret-999",
      fetchFn: mockFetch,
    });

    const app = await createServer({
      store,
      recoStore,
      learningStore: null,
      accounts: TEST_ACCOUNTS,
      publicAppUrl: "https://rub.mexxai.com",
      ssoMode: "dual",
      onlydictBridge: bridge,
    });

    const rubCookiePair = buildAccountSessionSetCookie(TEST_ACCOUNTS[0]!, true).split(";")[0]!;
    const odCookiePair = "__Secure-better-auth.session_token=valid_od_token";
    const bothCookies = `${rubCookiePair}; ${odCookiePair}`;

    try {
      // 1. Both cookies present before linking -> 409 AUTH_SUBJECT_CONFLICT on /api/v1/*
      const conflictRes = await app.inject({
        method: "GET",
        url: "/api/v1/profile/me",
        headers: { host: "rub.mexxai.com", cookie: bothCookies },
      });
      expect(conflictRes.statusCode).toBe(409);
      expect(conflictRes.json().error.code).toBe("AUTH_SUBJECT_CONFLICT");

      // 2. /api/auth/status is exempt and provides canLink + linkCsrfToken (and auth cache was populated!)
      const statusRes = await app.inject({
        method: "GET",
        url: "/api/auth/status",
        headers: { host: "rub.mexxai.com", cookie: bothCookies },
      });
      expect(statusRes.statusCode).toBe(200);
      const statusBody = statusRes.json();
      expect(statusBody.conflict).toBe(true);
      expect(statusBody.canLink).toBe(true);
      expect(typeof statusBody.linkCsrfToken).toBe("string");
      const callsBeforeLink = getSessionCalls;
      expect(callsBeforeLink).toBe(1); // second request hit BoundedLRU auth-cache!

      // 3. Dedicated strict CSRF/Origin checks on /api/v1/auth/link-onlydict:
      // 3a. Reject missing Origin even with valid CSRF token
      const noOrigin = await app.inject({
        method: "POST",
        url: "/api/v1/auth/link-onlydict",
        headers: {
          host: "rub.mexxai.com",
          cookie: bothCookies,
          "x-rub-link-csrf": statusBody.linkCsrfToken,
        },
        payload: {},
      });
      expect(noOrigin.statusCode).toBe(403);
      // Verify live upstream check ran (bypassing auth-cache!)
      expect(getSessionCalls).toBe(callsBeforeLink + 1);

      // 3b. Reject spoofed x-forwarded-host / non-allowlisted Origin (including loopback!)
      const badOrigin = await app.inject({
        method: "POST",
        url: "/api/v1/auth/link-onlydict",
        headers: {
          host: "127.0.0.1:3220",
          "x-forwarded-host": "evil.example",
          origin: "http://127.0.0.1:3220",
          cookie: bothCookies,
          "x-rub-link-csrf": statusBody.linkCsrfToken,
        },
        payload: {},
      });
      expect(badOrigin.statusCode).toBe(403);

      // 3c. Reject missing/wrong CSRF token even with allowlisted Origin
      const badCsrf = await app.inject({
        method: "POST",
        url: "/api/v1/auth/link-onlydict",
        headers: {
          host: "rub.mexxai.com",
          origin: "https://rub.mexxai.com",
          cookie: bothCookies,
          "x-rub-link-csrf": "0".repeat(64),
        },
        payload: {},
      });
      expect(badCsrf.statusCode).toBe(403);

      // 3d. Reject with 503 if OnlyDict goes down at link time (never trusts auth-cache!)
      upstreamDown = true;
      const outageLink = await app.inject({
        method: "POST",
        url: "/api/v1/auth/link-onlydict",
        headers: {
          host: "rub.mexxai.com",
          origin: "https://rub.mexxai.com",
          cookie: bothCookies,
          "x-rub-link-csrf": statusBody.linkCsrfToken,
        },
        payload: {},
      });
      expect(outageLink.statusCode).toBe(503);
      expect(recoStore.findExternalLinkBySubject(ONLYDICT_PROVIDER, "user_od_abc")).toBeNull();
      upstreamDown = false;

      // 4. Valid link succeeds atomically, links user_od_abc -> owner, pulls vocab & preserves zh 4-skill skip!
      const okLink = await app.inject({
        method: "POST",
        url: "/api/v1/auth/link-onlydict",
        headers: {
          host: "rub.mexxai.com",
          origin: "https://rub.mexxai.com",
          cookie: bothCookies,
          "x-rub-link-csrf": statusBody.linkCsrfToken,
        },
        payload: {},
      });
      expect(okLink.statusCode).toBe(200);
      expect(okLink.json().canonicalUserId).toBe("owner");
      expect(okLink.json().synced).toBe(true);

      // 5. Immediately after linking, even with auth-cache hot, canonical_user_id resolves LIVE to "owner"!
      const afterLinkProfile = await app.inject({
        method: "GET",
        url: "/api/v1/profile/me",
        headers: { host: "rub.mexxai.com", cookie: bothCookies },
      });
      expect(afterLinkProfile.statusCode).toBe(200);
      const prof = afterLinkProfile.json();
      expect(prof.profile.userId).toBe("owner");
      expect(prof.onlydictSync.linked).toBe(true);
      expect(prof.onlydictSync.vocabTotal).toBe(42);
      expect(prof.onlydictSync.streakDays).toBe(1);
      // Verify OnlyDict IELTS 6.5 was merged AND local zh writing:"skip" + notes were preserved!
      const enProf = prof.profile.learningProfiles.find((p: { code: string }) => p.code === "en");
      const zhProf = prof.profile.learningProfiles.find((p: { code: string }) => p.code === "zh");
      expect(enProf?.cert).toBe("IELTS");
      expect(enProf?.level).toBe("6.5");
      expect(zhProf?.level).toBe("4");
      expect(zhProf?.skills.writing).toBe("skip");
      expect(zhProf?.notes).toBe("Không học viết chữ Hán");

      // 6. Shadow Inspector automatically picks up synced OnlyDict review terms when reviewTerms query is empty!
      const shadowRes = await app.inject({
        method: "GET",
        url: "/api/internal/reco/learning-shadow?userId=owner",
        headers: { host: "127.0.0.1:3220" },
      });
      expect(shadowRes.statusCode).toBe(200);
      expect(shadowRes.json().onlydictSync.reviewTermsSource).toBe("onlydict_cache");
      expect(shadowRes.json().reviewTermsUsed).toContain("significant");
      expect(shadowRes.json().reviewTermsUsed).toContain("经济");

      // 7. Mixed-outage matrix (Contract 1.3):
      // Clear auth cache and simulate OnlyDict outage:
      bridge.clearAuthCache();
      upstreamDown = true;

      // 7a. SSO-only -> 503
      const ssoOutage = await app.inject({
        method: "GET",
        url: "/api/v1/profile/me",
        headers: { host: "rub.mexxai.com", cookie: odCookiePair },
      });
      expect(ssoOutage.statusCode).toBe(503);

      // 7b. Mixed RUB+SSO -> 503 (cannot prove absence of conflict!)
      const mixedOutage = await app.inject({
        method: "GET",
        url: "/api/v1/profile/me",
        headers: { host: "rub.mexxai.com", cookie: bothCookies },
      });
      expect(mixedOutage.statusCode).toBe(503);

      // 7c. Pure RUB credential in dual mode STILL WORKS using cached learner_sync_cache!
      const pureRubDuringOutage = await app.inject({
        method: "GET",
        url: "/api/v1/profile/me",
        headers: { host: "rub.mexxai.com", cookie: rubCookiePair },
      });
      expect(pureRubDuringOutage.statusCode).toBe(200);
      expect(pureRubDuringOutage.json().onlydictSync.vocabTotal).toBe(42);
    } finally {
      await app.close();
      recoStore.close();
    }
  });

  it("rejects linking with 409 ALREADY_LINKED and 409 PROFILE_NOT_EMPTY, and freezes outbox payloads", () => {
    const recoStore = new RecoStore(":memory:");
    try {
      recoStore.createProfile("owner", "Owner", "");
      recoStore.createProfile("acc2", "Acc2", "");

      // Create non-empty temporary od_* profile for subject_busy
      const busyTempId = deriveUnlinkedOnlyDictUserId("subject_busy");
      recoStore.createProfile(busyTempId, "Temp Learner", "");
      recoStore.updateProfileMetadata(busyTempId, {
        learningProfiles: [
          {
            code: "en",
            cert: "IELTS",
            level: "7.0",
            isPreferred: true,
            skills: { listening: "average", speaking: "average", reading: "average", writing: "average" },
            notes: "",
          },
        ],
      });

      const nonEmptyAttempt = recoStore.linkExternalIdentityAtomic({
        provider: ONLYDICT_PROVIDER,
        subjectId: "subject_busy",
        canonicalUserId: "owner",
      });
      expect(nonEmptyAttempt.ok).toBe(false);
      if (!nonEmptyAttempt.ok) expect(nonEmptyAttempt.code).toBe("PROFILE_NOT_EMPTY");

      // Clean link succeeds, then linking same subject to acc2 fails with ALREADY_LINKED
      const firstLink = recoStore.linkExternalIdentityAtomic({
        provider: ONLYDICT_PROVIDER,
        subjectId: "subject_clean",
        canonicalUserId: "owner",
        externalEmail: "clean@mexxai.com",
      });
      expect(firstLink.ok).toBe(true);

      const dupSubject = recoStore.linkExternalIdentityAtomic({
        provider: ONLYDICT_PROVIDER,
        subjectId: "subject_clean",
        canonicalUserId: "acc2",
      });
      expect(dupSubject.ok).toBe(false);
      if (!dupSubject.ok) expect(dupSubject.code).toBe("ALREADY_LINKED");

      // Contract 2.2: Outbox event freezes subject_id + canonical_user_id + payload at creation time
      const outbox = recoStore.enqueueOnlyDictOutboxEvent({
        eventId: "evt_001",
        onlydictSubjectId: "subject_clean",
        canonicalUserId: "owner",
        kind: "cloze_review",
        exerciseVersion: 1,
        payload: { wordId: "w1", correct: true },
      });
      expect(outbox.onlydictSubjectId).toBe("subject_clean");
      expect(outbox.status).toBe("pending");
      expect(recoStore.countPendingOutboxEvents("owner")).toBe(1);
    } finally {
      recoStore.close();
    }
  });

  it("falls back to preferred language on OnlyDict tier_language_limit, forwards video_subtitle lookup events, and extracts lookup review terms", async () => {
    const pushedPayloads: Array<Record<string, unknown>> = [];
    const lookupPayloads: Array<Record<string, unknown>> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith("/api/account/language-settings")) {
        pushedPayloads.push(body);
        const langs = Array.isArray(body.learningLanguages) ? body.learningLanguages : [];
        if (langs.length > 1) {
          return new Response(
            JSON.stringify({ ok: false, error: { code: "tier_language_limit", message: "Basic allows 1 language" } }),
            { status: 403, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
      }
      if (url.endsWith("/api/lookup-events")) {
        lookupPayloads.push(body);
        return new Response(JSON.stringify({ ok: true, data: { eventId: "lk1", lookupCount: 1 } }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 404 });
    };

    const bridge = new OnlyDictBridge({
      ssoMode: "dual",
      fetchFn: mockFetch,
    });
    const cookie = extractOnlyDictSessionCookie("__Secure-better-auth.session_token=tok_auto")!;

    const pushRes = await bridge.pushLanguageProfilesToOnlyDict(cookie, {
      nativeLanguage: "vi",
      learningProfiles: [
        {
          code: "en",
          cert: "IELTS",
          level: "6.5",
          isPreferred: true,
          skills: { listening: "average", speaking: "average", reading: "strong", writing: "weak" },
          notes: "",
        },
        {
          code: "zh",
          cert: "HSK",
          level: "4",
          isPreferred: false,
          skills: { listening: "strong", speaking: "strong", reading: "weak", writing: "skip" },
          notes: "",
        },
      ],
    });
    expect(pushRes.ok).toBe(true);
    expect(pushRes.errorCode).toBe("partial_tier_limit");
    expect(pushedPayloads.length).toBe(2);
    expect(pushedPayloads[1]?.learningLanguages).toEqual(["en"]);

    const lookupOk = await bridge.recordLookupEventToOnlyDict(cookie, {
      query: "resilience",
      sourceLanguage: "en",
      targetLanguage: "vi",
      meaning: "khả năng phục hồi",
      sourceUrl: "https://rub.mexxai.com",
    });
    expect(lookupOk).toBe(true);
    expect(lookupPayloads[0]?.surface).toBe("video_subtitle");
    expect(lookupPayloads[0]?.query).toBe("resilience");

    const terms = extractReviewTermsFromLearnerCache(
      {
        canonicalUserId: "owner",
        provider: "onlydict",
        subjectId: "s1",
        externalEmail: null,
        externalName: null,
        tier: "normal",
        tierLabel: "Basic (Free)",
        nativeLanguage: "vi",
        preferredLanguage: "en",
        learningLanguages: ["en"],
        onlydictProfiles: [],
        reviewVocab: [],
        vocabStats: {},
        lookupSummary: {
          unsavedFrequentWords: [{ query: "algorithm", sourceLanguage: "en" }],
          recentLookups: [{ query: "韧性", sourceLanguage: "zh" }],
        },
        streakDays: 0,
        recentActivityCount: 0,
        examRecords: [],
        syncedAt: new Date().toISOString(),
        syncError: null,
      },
      "en",
    );
    expect(terms).toEqual(["algorithm"]);
  });
});


it("keeps explicitly removed languages hidden until the viewer adds them back", () => {
  const store = new RecoStore(":memory:");
  try {
    const remote = [{code: "en", cert: "IELTS", level: "6", isPreferred: true}];
    const original = store.mergeOnlyDictProfilesIntoViewer("owner", remote);
    expect(original).toHaveLength(1);
    store.updateProfileMetadata("owner", { learningProfiles: [] });
    expect(store.mergeOnlyDictProfilesIntoViewer("owner", remote)).toEqual([]);
    store.updateProfileMetadata("owner", { learningProfiles: original });
    expect(store.mergeOnlyDictProfilesIntoViewer("owner", remote)).toHaveLength(1);
  } finally {
    store.close();
  }
});

it("leases due reviews by both identities and blocks uncertain retries by default", () => {
  const store = new RecoStore(":memory:");
  try {
    store.enqueueOnlyDictOutboxEvent({
      eventId: "cloze:one", canonicalUserId: "owner", onlydictSubjectId: "demo",
      kind: "cloze_review", payload: { deliveryProtocol: 1 },
    });
    expect(store.claimClozeEvents("owner", "wrong", true)).toEqual([]);
    expect(store.claimClozeEvents("other", "demo", true)).toEqual([]);
    expect(store.claimClozeEvents("owner", "demo", false)).toHaveLength(1);
    expect(store.claimClozeEvents("owner", "demo", true)).toEqual([]);
    store.recordOutboxDeliveryFailure("cloze:one", "timeout", 0);
    expect(store.claimClozeEvents("owner", "demo", false)).toEqual([]);
    expect(store.claimClozeEvents("owner", "demo", true)).toHaveLength(1);
    store.markOutboxEventDelivered("cloze:one");
    expect(store.countPendingOutboxEvents("owner")).toBe(0);
  } finally {
    store.close();
  }
});
