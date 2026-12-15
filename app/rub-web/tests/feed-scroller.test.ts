import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearFeedScrollSuppression,
  computeFeedScrollGate,
  createFeedScrollSnapController,
  createFeedScrollSyncState,
  FEED_SCROLL_RECOVERY_VERIFY_MS,
  FEED_SCROLL_SETTLE_IDLE_MS,
  FEED_SCROLL_TOUCH_END_SETTLE_MS,
  FEED_SCROLL_TOUCH_STUCK_SAFETY_MS,
  type FeedScrollSnapDocumentLike,
  type FeedScrollSnapElement,
  forceRealignFeedScroller,
  realignFeedScroller,
  resolveEffectiveFeedScrollGate,
  resolveFeedScrollIndex,
  resolveFeedScrollSnapSettle,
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

describe("TikTok-style forward scroll load gate", () => {
  it("blocks scrolling down until the next video is playable, while keeping it mounted off-flow to preload", () => {
    const slides = [
      { kind: "video" as const, key: "v0" },
      { kind: "video" as const, key: "v1" },
      { kind: "video" as const, key: "v2" },
    ];
    const locked = computeFeedScrollGate({
      slides,
      activeIndex: 0,
      playableKeys: new Set(["v0"]),
      hasMorePages: true,
      nextVideoIndex: 1,
    });
    expect(locked).toEqual({
      maxScrollableIndex: 0,
      hasNextSlide: true,
      canScrollDown: false,
      isNextGated: true,
      gatedPreloadIndex: 1,
    });

    // Once v1 becomes playable, v1 unlocks immediately while unready v2 stays gated
    const unlockedV1 = computeFeedScrollGate({
      slides,
      activeIndex: 0,
      playableKeys: new Set(["v0", "v1"]),
      hasMorePages: true,
      nextVideoIndex: 1,
    });
    expect(unlockedV1).toEqual({
      maxScrollableIndex: 1,
      hasNextSlide: true,
      canScrollDown: true,
      isNextGated: false,
      gatedPreloadIndex: 2,
    });
  });

  it("allows scrolling onto instant exercise cards while still gating the next unready video behind them", () => {
    const slides = [
      { kind: "video" as const, key: "v0" },
      { kind: "exercise" as const },
      { kind: "exercise" as const },
      { kind: "video" as const, key: "v1" },
    ];

    // On v0: exercises 1 & 2 are instantly ready; v1 stays off-flow in gatedPreloadIndex=3
    const onV0 = computeFeedScrollGate({
      slides,
      activeIndex: 0,
      playableKeys: new Set(["v0"]),
      nextVideoIndex: 3,
    });
    expect(onV0).toEqual({
      maxScrollableIndex: 2,
      hasNextSlide: true,
      canScrollDown: true,
      isNextGated: false,
      gatedPreloadIndex: 3,
    });

    // On exercise 2 (right before unready v1): scrolling down to v1 is blocked until v1 finishes loading
    const onEx2 = computeFeedScrollGate({
      slides,
      activeIndex: 2,
      playableKeys: new Set(["v0"]),
      nextVideoIndex: 3,
    });
    expect(onEx2).toEqual({
      maxScrollableIndex: 2,
      hasNextSlide: true,
      canScrollDown: false,
      isNextGated: true,
      gatedPreloadIndex: 3,
    });
  });

  it("gates the last loaded slide while more pages exist, and releases cleanly at true end-of-feed", () => {
    const slides = [
      { kind: "video" as const, key: "v0" },
      { kind: "video" as const, key: "v1" },
    ];

    const waitingForNextPage = computeFeedScrollGate({
      slides,
      activeIndex: 1,
      playableKeys: new Set(["v0", "v1"]),
      hasMorePages: true,
    });
    expect(waitingForNextPage).toEqual({
      maxScrollableIndex: 1,
      hasNextSlide: true,
      canScrollDown: false,
      isNextGated: true,
      gatedPreloadIndex: null,
    });

    const trueEndOfFeed = computeFeedScrollGate({
      slides,
      activeIndex: 1,
      playableKeys: new Set(["v0", "v1"]),
      hasMorePages: false,
    });
    expect(trueEndOfFeed).toEqual({
      maxScrollableIndex: 1,
      hasNextSlide: false,
      canScrollDown: false,
      isNextGated: false,
      gatedPreloadIndex: null,
    });
  });

  it("enforces maxScrollableIndex as a defense-in-depth realign guard while always allowing scroll up", () => {
    const state = createFeedScrollSyncState();
    state.lastClientHeight = 800;

    // Attempting to scroll down past maxScrollableIndex (2) snaps back cleanly to slide 2
    const blockedDown = resolveFeedScrollIndex(state, {
      clientHeight: 800,
      scrollTop: 3 * 800,
      itemCount: 10,
      activeIndex: 2,
      nowMs: 1000,
      maxScrollableIndex: 2,
    });
    expect(blockedDown).toEqual({ kind: "realign", targetScrollTop: 2 * 800 });

    // Scrolling UP to slide 1 while slide 3 is gated remains completely unobstructed
    const allowedUp = resolveFeedScrollIndex(state, {
      clientHeight: 800,
      scrollTop: 1 * 800,
      itemCount: 10,
      activeIndex: 2,
      nowMs: 1050,
      maxScrollableIndex: 2,
    });
    expect(allowedUp).toEqual({ kind: "activate", nextIndex: 1 });
  });

  it("never re-gates previously unlocked slides when scrolling back up past disposed videos, while still gating newly swapped slides", () => {
    const slides = [
      { kind: "video" as const, key: "v0", id: "video:v0" },
      { kind: "video" as const, key: "v1", id: "video:v1" },
      { kind: "video" as const, key: "v2", id: "video:v2" },
      { kind: "video" as const, key: "v3", id: "video:v3" },
    ];
    const everUnlockedIds = new Set(["video:v0", "video:v1", "video:v2"]);

    // v1 was unmounted & removed from playableKeys while watching v3; swiping back up to v0 keeps v1 & v2 in-flow
    const scrolledUp = computeFeedScrollGate({
      slides,
      activeIndex: 0,
      playableKeys: new Set(["v0"]),
      everUnlockedIds,
    });
    expect(scrolledUp.maxScrollableIndex).toBe(2);
    expect(scrolledUp.gatedPreloadIndex).toBe(3);

    // Replacing v2 with a brand-new slide (e.g., EN -> ZH Focus Language switch) still gates the new slide
    const switchedSlides = [
      { kind: "video" as const, key: "v0", id: "video:v0" },
      { kind: "video" as const, key: "v_zh_new", id: "video:v_zh_new" },
    ];
    const afterSwitch = computeFeedScrollGate({
      slides: switchedSlides,
      activeIndex: 0,
      playableKeys: new Set(["v0"]),
      everUnlockedIds,
    });
    expect(afterSwitch.maxScrollableIndex).toBe(0);
    expect(afterSwitch.isNextGated).toBe(true);
    expect(afterSwitch.gatedPreloadIndex).toBe(1);
  });
});

describe("mid-scroll gate freeze and post-scroll snap settle (iOS WKWebView guard)", () => {
  it("freezes maxScrollableIndex and avoids inserting a new gated preload child while scrolling", () => {
    const slides = [
      { kind: "video" as const, key: "v0", id: "video:v0" },
      { kind: "video" as const, key: "v1", id: "video:v1" },
      { kind: "video" as const, key: "v2", id: "video:v2" },
    ];

    // Before swipe on slide 0: v1 is unlocked, v2 is not mounted yet
    const preLive = computeFeedScrollGate({
      slides,
      activeIndex: 0,
      playableKeys: new Set(["v0", "v1"]),
      nextVideoIndex: 1,
    });
    const preEffective = resolveEffectiveFeedScrollGate({
      slides,
      activeIndex: 0,
      liveGate: preLive,
      nextVideoIndex: 1,
      isScrollActive: false,
      frozenSnapshot: null,
    });
    expect(preEffective.gate.maxScrollableIndex).toBe(1);
    expect(preEffective.mountedGatedPreloadIndex).toBeNull();

    const snapshot = {
      maxScrollableIndex: preEffective.gate.maxScrollableIndex,
      mountedGatedPreloadIndex: preEffective.mountedGatedPreloadIndex,
      mountedGatedPreloadId: preEffective.mountedGatedPreloadId,
    };

    // Mid-swipe: active crossed 50% to slide 1 AND v2 finishes loading in SW cache
    const midLive = computeFeedScrollGate({
      slides,
      activeIndex: 1,
      playableKeys: new Set(["v0", "v1", "v2"]),
      nextVideoIndex: 2,
    });
    const frozen = resolveEffectiveFeedScrollGate({
      slides,
      activeIndex: 1,
      liveGate: midLive,
      nextVideoIndex: 2,
      isScrollActive: true,
      frozenSnapshot: snapshot,
    });
    expect(frozen.gate.maxScrollableIndex).toBe(1);
    expect(frozen.mountedGatedPreloadIndex).toBeNull();
    expect(frozen.gate.isNextGated).toBe(false);

    // Once scroll settles, v2 unlocks cleanly
    const settled = resolveEffectiveFeedScrollGate({
      slides,
      activeIndex: 1,
      liveGate: midLive,
      nextVideoIndex: 2,
      isScrollActive: false,
      frozenSnapshot: null,
    });
    expect(settled.gate.maxScrollableIndex).toBe(2);
    expect(settled.mountedGatedPreloadIndex).toBeNull();
  });

  it("keeps an already-mounted off-flow preload slide mounted off-flow when it turns playable mid-swipe", () => {
    const slides = [
      { kind: "video" as const, key: "v0", id: "video:v0" },
      { kind: "exercise" as const, id: "exercise:1" },
      { kind: "video" as const, key: "v1", id: "video:v1" },
    ];
    const snapshot = {
      maxScrollableIndex: 1,
      mountedGatedPreloadIndex: 2,
      mountedGatedPreloadId: "video:v1",
    };
    const midLive = computeFeedScrollGate({
      slides,
      activeIndex: 1,
      playableKeys: new Set(["v0", "v1"]),
      nextVideoIndex: 2,
    });
    const frozen = resolveEffectiveFeedScrollGate({
      slides,
      activeIndex: 1,
      liveGate: midLive,
      nextVideoIndex: 2,
      isScrollActive: true,
      frozenSnapshot: snapshot,
    });
    // Keeps index 2 in `.is-gated-preload` so <video> stays alive without mutating scrollHeight mid-snap
    expect(frozen.gate.maxScrollableIndex).toBe(1);
    expect(frozen.mountedGatedPreloadIndex).toBe(2);
    expect(frozen.mountedGatedPreloadId).toBe("video:v1");

    // If the slide list shrinks/replaces index 2 with a different ID, clamps safely without mounting a wrong node
    const replaced = [
      { kind: "video" as const, key: "v0", id: "video:v0" },
      { kind: "exercise" as const, id: "exercise:1" },
      { kind: "video" as const, key: "v_other", id: "video:v_other" },
    ];
    const frozenReplaced = resolveEffectiveFeedScrollGate({
      slides: replaced,
      activeIndex: 1,
      liveGate: midLive,
      nextVideoIndex: 2,
      isScrollActive: true,
      frozenSnapshot: snapshot,
    });
    expect(frozenReplaced.mountedGatedPreloadIndex).toBeNull();

    // If a mid-scroll splice removes an exercise and shifts an unready, never-unlocked video into <= frozenMax,
    // frozenMax stops before that unready video so it cannot slip in-flow unexpectedly
    const splicedSlides = [
      { kind: "video" as const, key: "v0", id: "video:v0" },
      { kind: "video" as const, key: "v1_unready", id: "video:v1_unready" },
    ];
    const frozenSpliced = resolveEffectiveFeedScrollGate({
      slides: splicedSlides,
      activeIndex: 0,
      liveGate: computeFeedScrollGate({
        slides: splicedSlides,
        activeIndex: 0,
        playableKeys: new Set(["v0"]),
      }),
      isScrollActive: true,
      frozenSnapshot: {
        maxScrollableIndex: 1,
        mountedGatedPreloadIndex: null,
        mountedGatedPreloadId: null,
      },
      playableKeys: new Set(["v0"]),
      everUnlockedIds: new Set(["video:v0"]),
    });
    expect(frozenSpliced.gate.maxScrollableIndex).toBe(0);
  });

  it("detects mid-way iOS scroll-snap stalls and ignores subpixel rounding within tolerance", () => {
    expect(
      resolveFeedScrollSnapSettle({ clientHeight: 834, scrollTop: 2 * 834, itemCount: 5 }),
    ).toEqual({ shouldSnap: false, targetIndex: 2, targetScrollTop: 1668, driftPx: 0 });

    expect(
      resolveFeedScrollSnapSettle({ clientHeight: 834, scrollTop: 2 * 834 - 1, itemCount: 5 }),
    ).toEqual({ shouldSnap: false, targetIndex: 2, targetScrollTop: 1668, driftPx: 1 });

    // Exact reported iPhone bug: ~103pt short of slide 2 boundary after passing midpoint
    expect(
      resolveFeedScrollSnapSettle({ clientHeight: 834, scrollTop: 2 * 834 - 103, itemCount: 5 }),
    ).toEqual({ shouldSnap: true, targetIndex: 2, targetScrollTop: 1668, driftPx: 103 });

    // Stalled before midpoint -> snaps back to slide 1
    expect(
      resolveFeedScrollSnapSettle({ clientHeight: 834, scrollTop: 834 + 220, itemCount: 5 }),
    ).toEqual({ shouldSnap: true, targetIndex: 1, targetScrollTop: 834, driftPx: 220 });

    // Respects maxScrollableIndex clamp and preferredIndex (resize/fullscreen lock)
    expect(
      resolveFeedScrollSnapSettle({
        clientHeight: 834,
        scrollTop: 3 * 834,
        itemCount: 5,
        maxScrollableIndex: 2,
      }),
    ).toEqual({ shouldSnap: true, targetIndex: 2, targetScrollTop: 1668, driftPx: 834 });

    expect(
      resolveFeedScrollSnapSettle({
        clientHeight: 834,
        scrollTop: 834 + 300,
        itemCount: 5,
        preferredIndex: 2,
      }),
    ).toEqual({ shouldSnap: true, targetIndex: 2, targetScrollTop: 1668, driftPx: 534 });

    expect(
      resolveFeedScrollSnapSettle({ clientHeight: 0, scrollTop: 120, itemCount: 5 }),
    ).toEqual({ shouldSnap: false, targetIndex: 0, targetScrollTop: 120, driftPx: 0 });
  });
});

function createFakeScroller(
  clientHeight = 834,
  initialScrollTop = 0,
  opts?: { rectHeight?: number; scrollHeight?: number; ignoreWrites?: boolean },
) {
  const target = new EventTarget();
  const scrollToCalls: Array<{ top: number; behavior: ScrollBehavior }> = [];
  const snapHistory: string[] = [];
  const listenerRegistrations: Array<{ type: string; options: unknown }> = [];
  let snapValue = "";
  let scrollTop = initialScrollTop;

  const el: FeedScrollSnapElement & { dispatch: (type: string) => void } = {
    clientHeight,
    scrollHeight: opts?.scrollHeight,
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(v: number) {
      if (!opts?.ignoreWrites) {
        scrollTop = v;
      }
    },
    get offsetHeight() {
      return clientHeight;
    },
    getBoundingClientRect: () => ({ height: opts?.rectHeight ?? clientHeight }),
    style: {
      get scrollSnapType() {
        return snapValue;
      },
      set scrollSnapType(v: string) {
        snapValue = v;
        snapHistory.push(v);
      },
    },
    scrollTo: (callOpts) => {
      scrollToCalls.push(callOpts);
    },
    addEventListener: (type, listener, options) => {
      listenerRegistrations.push({ type, options });
      target.addEventListener(type, listener, options);
    },
    removeEventListener: target.removeEventListener.bind(target),
    dispatch: (type: string) => {
      target.dispatchEvent(new Event(type));
    },
  };

  return { el, target, scrollToCalls, snapHistory, listenerRegistrations };
}

function makeTouchEvent(type: string, remainingTouches: number): Event {
  const ev = new Event(type);
  Object.defineProperty(ev, "touches", { value: { length: remainingTouches } });
  return ev;
}

describe("createFeedScrollSnapController lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("unfreezes immediately without extra scrollTo when native scrollend lands cleanly", () => {
    vi.useFakeTimers();
    const { el, scrollToCalls } = createFakeScroller(834, 0);
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      visibilityState: "visible" as DocumentVisibilityState,
    });
    const activeTransitions: boolean[] = [];
    const settled: number[] = [];

    const ctrl = createFeedScrollSnapController({
      getElement: () => el,
      getItemCount: () => 5,
      getMaxScrollableIndex: () => 2,
      getActiveIndex: () => 0,
      onScrollActiveChange: (a) => activeTransitions.push(a),
      onSettledIndex: (idx) => settled.push(idx),
      prefersReducedMotion: () => false,
    });
    const detach = ctrl.attach(el, win, doc as FeedScrollSnapDocumentLike);

    el.scrollTop = 450;
    ctrl.notifyScroll();
    expect(ctrl.isActive()).toBe(true);

    el.scrollTop = 834;
    el.dispatch("scrollend");
    expect(ctrl.isActive()).toBe(false);
    expect(scrollToCalls).toEqual([]);
    expect(settled).toEqual([1]);
    expect(activeTransitions).toEqual([true, false]);

    detach();
  });

  it("runs smooth recovery when stalled off-snap, then escalates to instant snap (and ignores synthetic scroll) if smooth fails", () => {
    vi.useFakeTimers();
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const { el, scrollToCalls, snapHistory } = createFakeScroller(834, 834);
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      visibilityState: "visible" as DocumentVisibilityState,
    });
    const activeTransitions: boolean[] = [];
    const settled: number[] = [];

    const ctrl = createFeedScrollSnapController({
      getElement: () => el,
      getItemCount: () => 5,
      getMaxScrollableIndex: () => 2,
      getActiveIndex: () => 2,
      onScrollActiveChange: (a) => activeTransitions.push(a),
      onSettledIndex: (idx) => settled.push(idx),
      prefersReducedMotion: () => false,
    });
    const detach = ctrl.attach(el, win, doc as FeedScrollSnapDocumentLike);

    // Swipe stalls 103pt short of slide 2 (2 * 834 - 103 = 1565) with no scrollend event (iOS < 17.4 / cancelled snap)
    el.scrollTop = 1565;
    ctrl.notifyScroll();
    expect(ctrl.isActive()).toBe(true);

    vi.advanceTimersByTime(FEED_SCROLL_SETTLE_IDLE_MS);
    expect(scrollToCalls).toEqual([{ top: 1668, behavior: "smooth" }]);
    // Remains frozen while waiting for smooth recovery
    expect(ctrl.isActive()).toBe(true);

    // Simulate WebKit ignoring smooth scrollTo (scrollTop stays 1565)
    vi.advanceTimersByTime(FEED_SCROLL_RECOVERY_VERIFY_MS);
    expect(el.scrollTop).toBe(1668);
    expect(snapHistory).toEqual(["none"]);
    expect(ctrl.isActive()).toBe(false);
    expect(settled).toEqual([2]);

    // Synthetic scroll event emitted by setting el.scrollTop = 1668 must not re-freeze
    ctrl.notifyScroll();
    expect(ctrl.isActive()).toBe(false);
    expect(activeTransitions).toEqual([true, false]);

    // Next rAF restores CSS stylesheet scroll-snap-type
    rafQueue.forEach((cb) => cb(16));
    expect(el.style.scrollSnapType).toBe("");

    detach();
  });

  it("never snaps while the user's finger is held down, and snaps after a zero-momentum lift", () => {
    vi.useFakeTimers();
    const { el, target, scrollToCalls } = createFakeScroller(834, 0);
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      visibilityState: "visible" as DocumentVisibilityState,
    });

    const ctrl = createFeedScrollSnapController({
      getElement: () => el,
      getItemCount: () => 4,
      getMaxScrollableIndex: () => 1,
      getActiveIndex: () => 0,
      onScrollActiveChange: () => undefined,
      prefersReducedMotion: () => false,
    });
    const detach = ctrl.attach(el, win, doc as FeedScrollSnapDocumentLike);

    // Register capture-phase touchstart (fires even when a child calls stopPropagation in bubble phase)
    const touchEv = makeTouchEvent("touchstart", 1);
    target.dispatchEvent(touchEv);
    expect(ctrl.isTouching()).toBe(true);
    el.scrollTop = 300;
    ctrl.notifyScroll();
    vi.advanceTimersByTime(2000);
    expect(scrollToCalls).toEqual([]);

    // Lifting only 1 of 2 fingers does not trigger snap
    win.dispatchEvent(makeTouchEvent("touchend", 1));
    vi.advanceTimersByTime(FEED_SCROLL_TOUCH_END_SETTLE_MS + 50);
    expect(scrollToCalls).toEqual([]);

    // Lifting final finger with zero velocity triggers snap back to slide 0
    win.dispatchEvent(makeTouchEvent("touchend", 0));
    expect(ctrl.isTouching()).toBe(false);
    vi.advanceTimersByTime(FEED_SCROLL_TOUCH_END_SETTLE_MS);
    expect(scrollToCalls).toEqual([{ top: 0, behavior: "smooth" }]);

    // Starting a new touch during Stage 1 recovery cancels Stage 2 so we never fight the user
    target.dispatchEvent(makeTouchEvent("touchstart", 1));
    vi.advanceTimersByTime(FEED_SCROLL_RECOVERY_VERIFY_MS + 500);
    expect(el.scrollTop).toBe(300);

    // Switching apps (visibilitychange -> hidden) clears stuck touch and snaps immediately (no paused rAF)
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 99));
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(ctrl.isTouching()).toBe(false);
    expect(el.scrollTop).toBe(0);
    expect(el.style.scrollSnapType).toBe("");
    expect(scrollToCalls).toHaveLength(1);

    // Visible-tab window blur clears stuck touch and queues smooth recovery
    doc.visibilityState = "visible";
    el.scrollTop = 250;
    target.dispatchEvent(makeTouchEvent("touchstart", 1));
    win.dispatchEvent(new Event("blur"));
    expect(ctrl.isTouching()).toBe(false);
    vi.advanceTimersByTime(FEED_SCROLL_TOUCH_END_SETTLE_MS);
    expect(scrollToCalls).toHaveLength(2);

    detach();
  });

  it("recovers via the 15s watchdog if iOS drops touchend/touchcancel, while extending during active drags", () => {
    vi.useFakeTimers();
    const { el, target, scrollToCalls, listenerRegistrations } = createFakeScroller(834, 0);
    const win = new EventTarget();
    const winRegs: Array<{ type: string; options: unknown }> = [];
    const origWinAdd = win.addEventListener.bind(win);
    win.addEventListener = (type, listener, options) => {
      winRegs.push({ type, options });
      origWinAdd(type, listener, options);
    };
    const doc = Object.assign(new EventTarget(), {
      visibilityState: "visible" as DocumentVisibilityState,
    });

    const ctrl = createFeedScrollSnapController({
      getElement: () => el,
      getItemCount: () => 4,
      getMaxScrollableIndex: () => 2,
      getActiveIndex: () => 1,
      onScrollActiveChange: () => undefined,
      prefersReducedMotion: () => false,
    });
    const detach = ctrl.attach(el, win, doc as FeedScrollSnapDocumentLike);

    // Verify capture-phase registration so child stopPropagation() cannot block touch tracking
    expect(listenerRegistrations).toContainEqual({
      type: "touchstart",
      options: { capture: true, passive: true },
    });
    expect(winRegs).toContainEqual({
      type: "touchend",
      options: { capture: true, passive: true },
    });
    expect(winRegs).toContainEqual({
      type: "touchcancel",
      options: { capture: true, passive: true },
    });

    target.dispatchEvent(makeTouchEvent("touchstart", 1));
    el.scrollTop = 731; // 103pt short of slide 1
    ctrl.notifyScroll();

    // Still actively dragging at 10s -> watchdog extends from last scroll activity
    vi.advanceTimersByTime(10_000);
    el.scrollTop = 735;
    ctrl.notifyScroll();
    vi.advanceTimersByTime(10_000);
    expect(ctrl.isTouching()).toBe(true);
    expect(scrollToCalls).toEqual([]);

    // 5s later (15s since last activity with dropped touchend) -> watchdog releases & snaps to slide 1
    vi.advanceTimersByTime(5_000);
    expect(ctrl.isTouching()).toBe(false);
    expect(scrollToCalls).toEqual([{ top: 834, behavior: "smooth" }]);

    // After Stage 2, even if scrollTop writes are ignored, controller stops escalating (no infinite loop)
    detach();
    const locked = createFakeScroller(834, 731, { ignoreWrites: true });
    const ctrl2 = createFeedScrollSnapController({
      getElement: () => locked.el,
      getItemCount: () => 3,
      getMaxScrollableIndex: () => 2,
      getActiveIndex: () => 1,
      onScrollActiveChange: () => undefined,
      prefersReducedMotion: () => false,
    });
    const detach2 = ctrl2.attach(locked.el, win, doc as FeedScrollSnapDocumentLike);
    ctrl2.notifyScroll();
    vi.advanceTimersByTime(FEED_SCROLL_SETTLE_IDLE_MS + FEED_SCROLL_RECOVERY_VERIFY_MS + 2000);
    expect(locked.scrollToCalls).toHaveLength(1);
    expect(locked.snapHistory.filter((s) => s === "none")).toHaveLength(1);
    expect(ctrl2.isActive()).toBe(false);

    // Calling detach mid-touch/mid-scroll resets touching & active cleanly (scrollerActive true -> false)
    locked.target.dispatchEvent(makeTouchEvent("touchstart", 1));
    ctrl2.notifyScroll();
    expect(ctrl2.isTouching()).toBe(true);
    expect(ctrl2.isActive()).toBe(true);
    detach2();
    expect(ctrl2.isTouching()).toBe(false);
    expect(ctrl2.isActive()).toBe(false);
    expect(FEED_SCROLL_TOUCH_STUCK_SAFETY_MS).toBe(15_000);
  });

  it("uses subpixel slideHeight without fighting CSS scroll-snap, clamps to maxScrollTop, and keeps lockedTargetIndex across Stage 1 -> Stage 2", () => {
    vi.useFakeTimers();
    const rectHeight = 712.67;
    const slide50Top = 50 * rectHeight; // 35633.5 vs 50 * 713 = 35650 (16.5px integer drift!)
    const subpixel = createFakeScroller(713, slide50Top, {
      rectHeight,
      scrollHeight: 51 * rectHeight,
    });
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      visibilityState: "visible" as DocumentVisibilityState,
    });
    const ctrlSub = createFeedScrollSnapController({
      getElement: () => subpixel.el,
      getItemCount: () => 60,
      getMaxScrollableIndex: () => 55,
      getActiveIndex: () => 50,
      onScrollActiveChange: () => undefined,
      prefersReducedMotion: () => false,
    });
    const detachSub = ctrlSub.attach(subpixel.el, win, doc as FeedScrollSnapDocumentLike);
    ctrlSub.notifyScroll();
    vi.advanceTimersByTime(FEED_SCROLL_SETTLE_IDLE_MS);
    expect(subpixel.scrollToCalls).toEqual([]);
    expect(ctrlSub.isActive()).toBe(false);
    detachSub();

    // Clamps targetScrollTop to scrollHeight - clientHeight
    const clamped = resolveFeedScrollSnapSettle({
      clientHeight: 800,
      scrollTop: 1550,
      itemCount: 3,
      maxScrollableIndex: 2,
      scrollHeight: 2380,
    });
    expect(clamped.targetScrollTop).toBe(1580);

    // lockedTargetIndex survives when suppression expires between Stage 1 and Stage 2
    const nowStart = performance.now();
    const { el, scrollToCalls } = createFakeScroller(834, 900); // closer to 1, suppressed to 2
    const ctrlLock = createFeedScrollSnapController({
      getElement: () => el,
      getItemCount: () => 5,
      getMaxScrollableIndex: () => 4,
      getActiveIndex: () => 2,
      isIndexSyncSuppressed: (ms) => ms < nowStart + 180,
      onScrollActiveChange: () => undefined,
      prefersReducedMotion: () => false,
    });
    const detachLock = ctrlLock.attach(el, win, doc as FeedScrollSnapDocumentLike);
    ctrlLock.notifyScroll();
    vi.advanceTimersByTime(FEED_SCROLL_SETTLE_IDLE_MS); // t=160ms (still suppressed) -> Stage 1 targets slide 2
    expect(scrollToCalls).toEqual([{ top: 2 * 834, behavior: "smooth" }]);
    vi.advanceTimersByTime(FEED_SCROLL_RECOVERY_VERIFY_MS); // t=480ms (suppression expired) -> Stage 2 MUST still target slide 2
    expect(el.scrollTop).toBe(2 * 834);
    detachLock();
  });

  it("finishes cleanly when Stage 1 smooth recovery succeeds via scrollend, and restores scrollSnapType on detach", () => {
    vi.useFakeTimers();
    const { el, scrollToCalls, snapHistory } = createFakeScroller(834, 834);
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      visibilityState: "visible" as DocumentVisibilityState,
    });
    const settled: number[] = [];

    const ctrl = createFeedScrollSnapController({
      getElement: () => el,
      getItemCount: () => 5,
      getMaxScrollableIndex: () => 2,
      getActiveIndex: () => 2,
      onScrollActiveChange: () => undefined,
      onSettledIndex: (idx) => settled.push(idx),
      prefersReducedMotion: () => false,
    });
    const detach = ctrl.attach(el, win, doc as FeedScrollSnapDocumentLike);

    // Stall at 1565 -> Stage 1 smooth glide toward 1668 -> succeeds via scrollend
    el.scrollTop = 1565;
    ctrl.notifyScroll();
    vi.advanceTimersByTime(FEED_SCROLL_SETTLE_IDLE_MS);
    expect(scrollToCalls).toEqual([{ top: 1668, behavior: "smooth" }]);

    el.scrollTop = 1668;
    el.dispatch("scrollend");
    expect(ctrl.isActive()).toBe(false);
    expect(snapHistory).toEqual([]);
    expect(settled).toEqual([2]);

    // If detached while a pending rAF would restore scrollSnapType, detach restores it immediately
    vi.stubGlobal("requestAnimationFrame", () => 42);
    const cancelRaf = vi.fn();
    vi.stubGlobal("cancelAnimationFrame", cancelRaf);
    el.scrollTop = 1565;
    ctrl.notifyUserGesture();
    ctrl.notifyScroll();
    vi.advanceTimersByTime(FEED_SCROLL_SETTLE_IDLE_MS);
    vi.advanceTimersByTime(FEED_SCROLL_RECOVERY_VERIFY_MS);
    expect(el.style.scrollSnapType).toBe("none");

    detach();
    expect(cancelRaf).toHaveBeenCalledWith(42);
    expect(el.style.scrollSnapType).toBe("");
  });

  it("uses instant snap immediately when prefers-reduced-motion is enabled and locks to activeIndex when suppressed", () => {
    vi.useFakeTimers();
    const { el, scrollToCalls } = createFakeScroller(834, 0);
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      visibilityState: "visible" as DocumentVisibilityState,
    });
    let suppressed = true;

    const ctrl = createFeedScrollSnapController({
      getElement: () => el,
      getItemCount: () => 5,
      getMaxScrollableIndex: () => 4,
      getActiveIndex: () => 2,
      isIndexSyncSuppressed: () => suppressed,
      onScrollActiveChange: () => undefined,
      prefersReducedMotion: () => true,
    });
    const detach = ctrl.attach(el, win, doc as FeedScrollSnapDocumentLike);

    el.scrollTop = 900; // closer to 1, but suppressed should keep activeIndex = 2
    ctrl.beginProgrammaticScroll();
    vi.advanceTimersByTime(FEED_SCROLL_SETTLE_IDLE_MS);
    expect(scrollToCalls).toEqual([]);
    expect(el.scrollTop).toBe(2 * 834);

    // Next gesture after suppression ends snaps cleanly to nearest slide
    suppressed = false;
    ctrl.notifyUserGesture();
    el.scrollTop = 834 + 100;
    ctrl.notifyScroll();
    vi.advanceTimersByTime(FEED_SCROLL_SETTLE_IDLE_MS);
    expect(el.scrollTop).toBe(834);

    detach();
  });
});

describe("feed-scroller CSS hardening", () => {
  it("keeps iOS scroll-snap stability rules on .feed-scroller, root height, and mobile layout without affecting .auth-shell", () => {
    const layoutCss = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/styles/layout.css"),
      "utf8",
    );
    const tokensCss = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/styles/tokens.css"),
      "utf8",
    );
    const dialogsCss = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/styles/dialogs.css"),
      "utf8",
    );

    const scrollerBlock = layoutCss.match(/\.feed-scroller\s*\{[^}]+\}/)?.[0] ?? "";
    expect(scrollerBlock).toContain("overflow-y: scroll;");
    expect(scrollerBlock).toContain("overflow-x: hidden;");
    expect(scrollerBlock).toContain("overflow-anchor: none;");
    expect(scrollerBlock).toContain("-webkit-overflow-scrolling: touch;");
    expect(scrollerBlock).toContain("scroll-snap-type: y mandatory;");

    expect(layoutCss).toContain(".app-shell:not(.auth-shell)");
    expect(tokensCss).toMatch(/html,\s*body,\s*#root\s*\{[^}]*height:\s*100%;/);
    const authShellBlock = dialogsCss.match(/\.auth-shell\s*\{[^}]+\}/)?.[0] ?? "";
    expect(authShellBlock).toContain("overflow-y: auto;");
    expect(authShellBlock).toContain("align-items: safe center;");
  });
});
