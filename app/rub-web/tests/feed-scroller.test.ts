import { describe, expect, it } from "vitest";
import {
  clearFeedScrollSuppression,
  createFeedScrollSyncState,
  forceRealignFeedScroller,
  realignFeedScroller,
  resolveFeedScrollIndex,
  resolveFullscreenTargetElement,
} from "../src/lib/feed-scroller.js";

describe("feed-scroller fullscreen and resize sync", () => {
  it("prefers the feed container over an individual video card as fullscreen target", () => {
    const feedColumn = { id: "feed-column" } as unknown as HTMLElement;
    const videoCard = { id: "video-card" } as unknown as HTMLElement;

    expect(resolveFullscreenTargetElement(feedColumn, videoCard)).toBe(feedColumn);
    expect(resolveFullscreenTargetElement(null, videoCard)).toBe(videoCard);
    expect(resolveFullscreenTargetElement(undefined, null)).toBeNull();
  });

  it("keeps the active slide locked across multi-frame fullscreen entry animation", () => {
    const state = createFeedScrollSyncState();
    // Initial steady state on slide 47 (48 / 3769) at normal desktop height
    const initial = resolveFeedScrollIndex(state, {
      clientHeight: 836,
      scrollTop: 47 * 836,
      itemCount: 100,
      activeIndex: 47,
      nowMs: 1000,
    });
    expect(initial).toEqual({ kind: "activate", nextIndex: 47 });

    // Entering fullscreen animates height 836 -> 920 -> 1080 while browser keeps old scrollTop
    const midFrameScroll = resolveFeedScrollIndex(state, {
      clientHeight: 920,
      scrollTop: 47 * 836,
      itemCount: 100,
      activeIndex: 47,
      nowMs: 1020,
    });
    expect(midFrameScroll).toEqual({ kind: "realign", targetScrollTop: 47 * 920 });

    const finalResize = realignFeedScroller(state, {
      clientHeight: 1080,
      scrollTop: 47 * 920,
      activeIndex: 47,
      nowMs: 1060,
    });
    expect(finalResize).toEqual({ shouldScroll: true, targetScrollTop: 47 * 1080 });

    // A stale browser snap scroll firing inside the suppression window must not corrupt active index
    const staleSnap = resolveFeedScrollIndex(state, {
      clientHeight: 1080,
      scrollTop: 44 * 1080,
      itemCount: 100,
      activeIndex: 47,
      nowMs: 1120,
    });
    expect(staleSnap).toEqual({ kind: "realign", targetScrollTop: 47 * 1080 });
  });

  it("allows immediate video switching inside fullscreen once the user navigates", () => {
    const state = createFeedScrollSyncState();
    forceRealignFeedScroller(state, {
      clientHeight: 1080,
      scrollTop: 0,
      activeIndex: 0,
      nowMs: 2000,
    });

    // User presses ArrowDown / clicks Next / scrolls wheel right after entering fullscreen
    clearFeedScrollSuppression(state);
    const nextAction = resolveFeedScrollIndex(state, {
      clientHeight: 1080,
      scrollTop: 1080,
      itemCount: 12,
      activeIndex: 0,
      nowMs: 2020,
    });
    expect(nextAction).toEqual({ kind: "activate", nextIndex: 1 });
  });

  it("preserves the newly watched slide when exiting fullscreen back to normal layout", () => {
    const state = createFeedScrollSyncState();
    state.lastClientHeight = 1080;

    // User switched from slide 0 -> slide 5 while in fullscreen, then exited fullscreen (1080 -> 836)
    const exitResult = forceRealignFeedScroller(state, {
      clientHeight: 836,
      scrollTop: 5 * 1080,
      activeIndex: 5,
      nowMs: 5000,
    });
    expect(exitResult).toEqual({ shouldScroll: true, targetScrollTop: 5 * 836 });
  });

  it("realigns cleanly after the scroller returns from display:none (clientHeight === 0)", () => {
    const state = createFeedScrollSyncState();
    state.lastClientHeight = 836;

    // Switching to Personal Profile hides .feed-stage -> clientHeight becomes 0
    const hidden = realignFeedScroller(state, {
      clientHeight: 0,
      scrollTop: 0,
      activeIndex: 12,
      nowMs: 3000,
    });
    expect(hidden).toEqual({ shouldScroll: false, targetScrollTop: 0 });
    expect(state.needsRealign).toBe(true);

    // Returning to Feed restores clientHeight = 836 with browser-reset scrollTop = 0
    const restored = realignFeedScroller(state, {
      clientHeight: 836,
      scrollTop: 0,
      activeIndex: 12,
      nowMs: 3500,
    });
    expect(restored).toEqual({ shouldScroll: true, targetScrollTop: 12 * 836 });
  });
});
