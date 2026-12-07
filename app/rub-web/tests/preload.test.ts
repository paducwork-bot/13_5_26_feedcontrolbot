import { describe, expect, it } from "vitest";
import { resolveSlidePreloadMode } from "../src/lib/preload.js";

describe("resolveSlidePreloadMode", () => {
  it("prioritizes the active video alone until it becomes ready", () => {
    const base = {
      active: 0,
      settledActive: 0,
      activeReady: false,
      next1Ready: false,
      saveData: false,
    };
    expect(resolveSlidePreloadMode({ ...base, index: 0 })).toBe("active");
    expect(resolveSlidePreloadMode({ ...base, index: 1 })).toBe("none");
    expect(resolveSlidePreloadMode({ ...base, index: 2 })).toBe("none");
  });

  it("preloads next+1 with auto and next+2 with metadata once active is ready", () => {
    const base = {
      active: 2,
      settledActive: 2,
      activeReady: true,
      next1Ready: false,
      saveData: false,
    };
    expect(resolveSlidePreloadMode({ ...base, index: 0 })).toBe("none");
    expect(resolveSlidePreloadMode({ ...base, index: 1 })).toBe("metadata");
    expect(resolveSlidePreloadMode({ ...base, index: 2 })).toBe("active");
    expect(resolveSlidePreloadMode({ ...base, index: 3 })).toBe("auto");
    expect(resolveSlidePreloadMode({ ...base, index: 4 })).toBe("metadata");
    expect(resolveSlidePreloadMode({ ...base, index: 5 })).toBe("none");
  });

  it("cascades auto preload to next+2 and metadata to next+3 once next+1 is ready", () => {
    const base = {
      active: 2,
      settledActive: 2,
      activeReady: true,
      next1Ready: true,
      saveData: false,
    };
    expect(resolveSlidePreloadMode({ ...base, index: 3 })).toBe("auto");
    expect(resolveSlidePreloadMode({ ...base, index: 4 })).toBe("auto");
    expect(resolveSlidePreloadMode({ ...base, index: 5 })).toBe("metadata");
    expect(resolveSlidePreloadMode({ ...base, index: 6 })).toBe("none");
  });

  it("pauses forward preloading while rapid scrolling has not settled", () => {
    const base = {
      active: 5,
      settledActive: 2,
      activeReady: true,
      next1Ready: true,
      saveData: false,
    };
    expect(resolveSlidePreloadMode({ ...base, index: 4 })).toBe("metadata");
    expect(resolveSlidePreloadMode({ ...base, index: 5 })).toBe("active");
    expect(resolveSlidePreloadMode({ ...base, index: 6 })).toBe("none");
  });

  it("limits lookahead to next+1 metadata on Save-Data / 2G connections", () => {
    const base = {
      active: 1,
      settledActive: 1,
      activeReady: true,
      next1Ready: true,
      saveData: true,
    };
    expect(resolveSlidePreloadMode({ ...base, index: 2 })).toBe("metadata");
    expect(resolveSlidePreloadMode({ ...base, index: 3 })).toBe("none");
  });
});
