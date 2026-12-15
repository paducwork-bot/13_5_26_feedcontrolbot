import { afterEach, describe, expect, it, vi } from "vitest";
import { canPrimeNextHls, resolveSlidePreloadMode } from "../src/lib/preload.js";

const signedOut = { auth: { authRequired: true, authenticated: false } };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.resetModules();
});

describe("feed startup", () => {
  it("starts before the app, reuses the response and requests auto-managed exercises", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(signedOut));
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("window", { localStorage: { getItem: () => "0" } });
    const early = await import("../src/lib/bootstrap-request.js");
    expect(fetch).toHaveBeenCalledTimes(1);
    const player = await import("../src/lib/video-accelerator.js");
    const first = player.startBootstrapPrefetch();
    expect(player.startBootstrapPrefetch()).toBe(first);
    expect(await first).toEqual(signedOut);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(
      `/api/bootstrap?sessionId=${early.getInitialSessionId()}&limit=12&includeExercises=1`,
    );
    expect(init.credentials).toBe("same-origin");
    expect(player.consumeInitialBootstrapFeed()).toEqual(signedOut);
    expect(player.consumeInitialBootstrapFeed()).toBeNull();
  });

  it("discards an old response even when the body finishes after switching accounts", async () => {
    let finish!: (body: unknown) => void;
    const body = new Promise((resolve) => {
      finish = resolve;
    });
    const json = vi.fn(() => body);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json })
      .mockResolvedValueOnce(Response.json(signedOut));
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("window", {});
    const player = await import("../src/lib/video-accelerator.js");
    const previous = player.startBootstrapPrefetch();
    await vi.waitFor(() => expect(json).toHaveBeenCalled());
    const id = player.getInitialSessionId();
    player.resetBootstrapCache();
    expect(fetch.mock.calls[0]![1].signal.aborted).toBe(true);
    expect(player.getInitialSessionId()).not.toBe(id);
    expect(await player.startBootstrapPrefetch()).toEqual(signedOut);
    finish({ auth: { authRequired: true, authenticated: true } });
    expect(await previous).toBeNull();
    expect(player.peekBootstrapData()).toEqual(signedOut);
    expect(fetch.mock.calls[1]![0]).toContain("includeExercises=1");
  });

  it("keeps schema validation and allows fallback after bad or failed responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ auth: {} }))
        .mockRejectedValueOnce(new Error("offline")),
    );
    vi.stubGlobal("window", {});
    const player = await import("../src/lib/video-accelerator.js");
    expect(await player.startBootstrapPrefetch()).toBeNull();
    expect(player.peekBootstrapData()).toBeNull();
    player.resetBootstrapCache();
    expect(await player.startBootstrapPrefetch()).toBeNull();
  });

  it("keeps the request timeout active until the body is consumed", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, { signal }) => ({
        ok: true,
        json: () =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("timeout")));
          }),
      })),
    );
    const player = await import("../src/lib/video-accelerator.js");
    const request = player.startBootstrapPrefetch();
    await vi.advanceTimersByTimeAsync(15001);
    expect(await request).toBeNull();
  });
});

describe("HLS startup", () => {
  it("uses native playback only for automatic quality on compatible devices", async () => {
    const { preferNativeHls } = await import("../src/lib/video-accelerator.js");
    const canPlayType = vi.fn(() => "maybe");
    vi.stubGlobal("document", { createElement: () => ({ canPlayType }) });
    expect(preferNativeHls("auto")).toBe(true);
    expect(preferNativeHls("auto")).toBe(true);
    expect(preferNativeHls("540p")).toBe(false);
    expect(preferNativeHls("1080p")).toBe(false);
    expect(preferNativeHls("1440p")).toBe(false);
    expect(preferNativeHls("original")).toBe(false);
    expect(canPlayType).toHaveBeenCalledTimes(1);
  });

  it("keeps hls.js on browsers without native support", async () => {
    const { preferNativeHls } = await import("../src/lib/video-accelerator.js");
    vi.stubGlobal("document", { createElement: () => ({ canPlayType: () => "" }) });
    expect(preferNativeHls("auto")).toBe(false);
  });

  it("only advances the next HLS player with enough real playback time on a fast link", () => {
    const video = { currentTime: 10, playbackRate: 1, readyState: 4 };
    const fast = { effectiveType: "4g", downlink: 8 };
    expect(canPrimeNextHls(video, 13, false, fast)).toBe(true);
    expect(canPrimeNextHls(video, 12, false, fast)).toBe(false);
    expect(canPrimeNextHls(video, 12, true, fast)).toBe(true);
    expect(canPrimeNextHls(video, 11, true, fast)).toBe(false);
    expect(canPrimeNextHls({ ...video, playbackRate: 2 }, 13, false, fast)).toBe(false);
    expect(canPrimeNextHls({ ...video, readyState: 2 }, 13, true, fast)).toBe(false);
    expect(canPrimeNextHls(video, 13, false, { ...fast, saveData: true })).toBe(false);
    expect(canPrimeNextHls(video, 13, false, { ...fast, downlink: 4 })).toBe(false);
    expect(canPrimeNextHls(video, 13, false, { ...fast, effectiveType: "3g" })).toBe(false);
    expect(canPrimeNextHls(video, 13, false, {})).toBe(false);
  });

  it("blocks early playback on scroll, save-data, buffering and beyond the next slide", () => {
    const base = {
      index: 1,
      active: 0,
      settledActive: 0,
      activeReady: false,
      saveData: false,
      next1Ready: false,
      primeNextHls: true,
    };
    expect(resolveSlidePreloadMode(base)).toBe("auto");
    for (const change of [
      { saveData: true },
      { settledActive: 2 },
      { activeBuffering: true },
      { index: 2 },
    ]) {
      expect(resolveSlidePreloadMode({ ...base, ...change })).toBe("none");
    }
  });
});
