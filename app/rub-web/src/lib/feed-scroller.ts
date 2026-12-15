export interface FeedScrollSyncState {
  lastClientHeight: number;
  needsRealign: boolean;
  suppressIndexSyncUntilMs: number;
}

export interface FeedScrollRealignResult {
  shouldScroll: boolean;
  targetScrollTop: number;
}

export type FeedScrollIndexAction =
  | { kind: "ignore" }
  | { kind: "realign"; targetScrollTop: number }
  | { kind: "activate"; nextIndex: number };

export type FeedGateSlideDescriptor =
  | { kind: "exercise"; id?: string }
  | { kind: "video"; key: string; id?: string };

export interface FeedScrollGateResult {
  /** Highest slide index currently unlocked in the vertical scroll track (`>= activeIndex`). */
  maxScrollableIndex: number;
  /** Whether a forward slide exists (already in `slides` or still loadable via `hasMorePages`). */
  hasNextSlide: boolean;
  /** Whether scrolling down to `activeIndex + 1` is currently allowed. */
  canScrollDown: boolean;
  /** True when a next slide exists (or more pages exist) but is not playable yet. */
  isNextGated: boolean;
  /** Index of the single off-flow slide to keep mounted so it can finish preloading, or null. */
  gatedPreloadIndex: number | null;
}

export interface FrozenFeedScrollGateSnapshot {
  maxScrollableIndex: number;
  mountedGatedPreloadIndex: number | null;
  mountedGatedPreloadId: string | null;
}

export interface EffectiveFeedScrollGate {
  gate: FeedScrollGateResult;
  mountedGatedPreloadIndex: number | null;
  mountedGatedPreloadId: string | null;
}

export interface FeedScrollSnapSettleResult {
  shouldSnap: boolean;
  targetIndex: number;
  targetScrollTop: number;
  driftPx: number;
}

const DEFAULT_SUPPRESS_MS = 180;
const DEFAULT_SNAP_TOLERANCE_PX = 1.5;

export function getFeedGateSlideId(slide: FeedGateSlideDescriptor, index: number): string {
  if (slide.id) return slide.id;
  return slide.kind === "video" ? `video:${slide.key}` : `exercise:${index}`;
}
const SCROLL_GATE_IGNORED_OVERLAY_SELECTOR = [
  ".od-settings-backdrop",
  ".mobile-sheet-backdrop",
  ".mid-video-check-overlay",
  ".od-list-body",
  "dialog",
  "[role='dialog']",
  "[role='slider']",
  "input",
  "textarea",
  "select",
].join(", ");

/**
 * Computes the TikTok-style forward scroll gate for the vertical feed:
 * - Current slide and all earlier slides (`0..activeIndex`) remain freely scrollable.
 * - Forward slides unlock contiguously ONLY when ready to display/play immediately:
 *   exercise cards are instantly interactive; video/carousel slides require presence in `playableKeys`.
 * - The first unready forward slide (`gatedPreloadIndex`) stays mounted off-flow so it can finish
 *   preloading without adding scrollable height below the current slide.
 */
export function computeFeedScrollGate(params: {
  slides: readonly FeedGateSlideDescriptor[];
  activeIndex: number;
  playableKeys: ReadonlySet<string>;
  everUnlockedIds?: ReadonlySet<string>;
  hasMorePages?: boolean;
  nextVideoIndex?: number | null;
}): FeedScrollGateResult {
  const {
    slides,
    playableKeys,
    everUnlockedIds,
    hasMorePages = false,
    nextVideoIndex,
  } = params;
  if (slides.length === 0) {
    return {
      maxScrollableIndex: 0,
      hasNextSlide: hasMorePages,
      canScrollDown: false,
      isNextGated: hasMorePages,
      gatedPreloadIndex: null,
    };
  }

  const clampedActive = Math.max(0, Math.min(slides.length - 1, params.activeIndex));
  let maxScrollableIndex = clampedActive;

  while (maxScrollableIndex + 1 < slides.length) {
    const candidateIndex = maxScrollableIndex + 1;
    const candidate = slides[candidateIndex];
    if (!candidate) break;
    const wasUnlocked = Boolean(
      everUnlockedIds?.has(getFeedGateSlideId(candidate, candidateIndex)),
    );
    if (candidate.kind === "video" && !playableKeys.has(candidate.key) && !wasUnlocked) {
      break;
    }
    maxScrollableIndex += 1;
  }

  const hasImmediateSlide = clampedActive + 1 < slides.length;
  const hasNextSlide = hasImmediateSlide || hasMorePages;
  const canScrollDown = maxScrollableIndex > clampedActive;
  const isNextGated = hasNextSlide && !canScrollDown;

  let gatedPreloadIndex: number | null = null;
  if (maxScrollableIndex + 1 < slides.length) {
    gatedPreloadIndex = maxScrollableIndex + 1;
  } else if (
    typeof nextVideoIndex === "number" &&
    nextVideoIndex > maxScrollableIndex &&
    nextVideoIndex < slides.length
  ) {
    gatedPreloadIndex = nextVideoIndex;
  }

  return {
    maxScrollableIndex,
    hasNextSlide,
    canScrollDown,
    isNextGated,
    gatedPreloadIndex,
  };
}

/**
 * Resolves the gate & off-flow preload slot to render in `.feed-scroller`.
 * While a swipe or smooth scroll is actively in progress (`isScrollActive`), freezes
 * `maxScrollableIndex` and `mountedGatedPreloadIndex` at their pre-scroll snapshot so
 * iOS WebKit's `scroll-snap-type: y mandatory` deceleration is never aborted mid-flight
 * by dynamic `scrollHeight` or snap-child mutations.
 */
export function resolveEffectiveFeedScrollGate(params: {
  slides: readonly FeedGateSlideDescriptor[];
  activeIndex: number;
  liveGate: FeedScrollGateResult;
  nextVideoIndex?: number | null;
  isScrollActive: boolean;
  frozenSnapshot: FrozenFeedScrollGateSnapshot | null;
  playableKeys?: ReadonlySet<string>;
  everUnlockedIds?: ReadonlySet<string>;
}): EffectiveFeedScrollGate {
  const {
    slides,
    activeIndex,
    liveGate,
    nextVideoIndex,
    isScrollActive,
    frozenSnapshot,
    playableKeys,
    everUnlockedIds,
  } = params;
  if (slides.length === 0) {
    return {
      gate: liveGate,
      mountedGatedPreloadIndex: null,
      mountedGatedPreloadId: null,
    };
  }

  const lastIndex = slides.length - 1;
  const clampedActive = Math.max(0, Math.min(lastIndex, activeIndex));
  const livePreloadIdx = liveGate.gatedPreloadIndex;
  const liveMountedIdx =
    livePreloadIdx !== null &&
    livePreloadIdx > liveGate.maxScrollableIndex &&
    livePreloadIdx <= lastIndex &&
    (livePreloadIdx === clampedActive + 1 ||
      (typeof nextVideoIndex === "number" && livePreloadIdx === nextVideoIndex))
      ? livePreloadIdx
      : null;
  const liveMountedSlide = liveMountedIdx !== null ? slides[liveMountedIdx] : undefined;
  const liveMountedId =
    liveMountedIdx !== null && liveMountedSlide
      ? getFeedGateSlideId(liveMountedSlide, liveMountedIdx)
      : null;

  if (!isScrollActive || !frozenSnapshot) {
    return {
      gate: liveGate,
      mountedGatedPreloadIndex: liveMountedIdx,
      mountedGatedPreloadId: liveMountedId,
    };
  }

  let frozenMax = Math.max(
    clampedActive,
    Math.min(lastIndex, Math.max(0, frozenSnapshot.maxScrollableIndex)),
  );
  if (playableKeys || everUnlockedIds) {
    for (let i = clampedActive + 1; i <= frozenMax; i += 1) {
      const candidate = slides[i];
      if (!candidate || candidate.kind !== "video") continue;
      const wasUnlocked = Boolean(everUnlockedIds?.has(getFeedGateSlideId(candidate, i)));
      if (!playableKeys?.has(candidate.key) && !wasUnlocked) {
        frozenMax = i - 1;
        break;
      }
    }
  }
  let frozenMountedIdx: number | null = null;
  let frozenMountedId: string | null = null;
  if (
    frozenSnapshot.mountedGatedPreloadIndex !== null &&
    frozenSnapshot.mountedGatedPreloadIndex > frozenMax &&
    frozenSnapshot.mountedGatedPreloadIndex <= lastIndex
  ) {
    const candidate = slides[frozenSnapshot.mountedGatedPreloadIndex];
    if (candidate) {
      const candidateId = getFeedGateSlideId(candidate, frozenSnapshot.mountedGatedPreloadIndex);
      if (
        frozenSnapshot.mountedGatedPreloadId === null ||
        candidateId === frozenSnapshot.mountedGatedPreloadId
      ) {
        frozenMountedIdx = frozenSnapshot.mountedGatedPreloadIndex;
        frozenMountedId = candidateId;
      }
    }
  }

  return {
    gate: {
      maxScrollableIndex: frozenMax,
      hasNextSlide: liveGate.hasNextSlide,
      canScrollDown: frozenMax > clampedActive,
      isNextGated: liveGate.isNextGated,
      gatedPreloadIndex: frozenMountedIdx,
    },
    mountedGatedPreloadIndex: frozenMountedIdx,
    mountedGatedPreloadId: frozenMountedId,
  };
}

/**
 * Checks whether a settled `.feed-scroller` came to rest off-snap (a known iOS WKWebView /
 * Safari scroll-snap stall) and computes the exact target slide & `scrollTop` to snap to.
 */
export function resolveFeedScrollSnapSettle(params: {
  clientHeight: number;
  scrollTop: number;
  itemCount: number;
  maxScrollableIndex?: number;
  preferredIndex?: number | null;
  tolerancePx?: number;
  slideHeight?: number;
  scrollHeight?: number;
}): FeedScrollSnapSettleResult {
  const {
    clientHeight,
    scrollTop,
    itemCount,
    maxScrollableIndex,
    preferredIndex = null,
    tolerancePx = DEFAULT_SNAP_TOLERANCE_PX,
    slideHeight,
    scrollHeight,
  } = params;
  const stepHeight =
    slideHeight !== undefined && Number.isFinite(slideHeight) && slideHeight > 0
      ? slideHeight
      : clientHeight;
  if (clientHeight <= 0 || stepHeight <= 0 || itemCount <= 0 || !Number.isFinite(scrollTop)) {
    return {
      shouldSnap: false,
      targetIndex: 0,
      targetScrollTop: Number.isFinite(scrollTop) ? scrollTop : 0,
      driftPx: 0,
    };
  }

  const effectiveMax =
    maxScrollableIndex !== undefined
      ? Math.max(0, Math.min(itemCount - 1, maxScrollableIndex))
      : itemCount - 1;
  const rawIndex =
    preferredIndex !== null && Number.isFinite(preferredIndex)
      ? Math.round(preferredIndex)
      : Math.round(scrollTop / stepHeight);
  const targetIndex = Math.max(0, Math.min(effectiveMax, rawIndex));
  const rawTargetScrollTop = targetIndex * stepHeight;
  const maxScrollTop =
    scrollHeight !== undefined && Number.isFinite(scrollHeight) && scrollHeight >= clientHeight
      ? Math.max(0, scrollHeight - clientHeight)
      : null;
  const targetScrollTop =
    maxScrollTop !== null ? Math.min(rawTargetScrollTop, maxScrollTop) : rawTargetScrollTop;
  const driftPx = Math.abs(scrollTop - targetScrollTop);

  return {
    shouldSnap: driftPx > tolerancePx,
    targetIndex,
    targetScrollTop,
    driftPx,
  };
}

export const FEED_SCROLL_SETTLE_IDLE_MS = 160;
export const FEED_SCROLL_TOUCH_END_SETTLE_MS = 120;
export const FEED_SCROLL_RECOVERY_VERIFY_MS = 320;
export const FEED_SCROLL_TOUCH_STUCK_SAFETY_MS = 15_000;
const FORCED_SNAP_IGNORE_MS = 120;

export interface FeedScrollSnapElement {
  clientHeight: number;
  scrollTop: number;
  readonly scrollHeight?: number;
  readonly offsetHeight: number;
  style: { scrollSnapType: string };
  getBoundingClientRect?: () => { height: number };
  scrollTo: (options: { top: number; behavior: ScrollBehavior }) => void;
  addEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => void;
  removeEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => void;
}

export interface FeedScrollSnapWindowLike {
  addEventListener: FeedScrollSnapElement["addEventListener"];
  removeEventListener: FeedScrollSnapElement["removeEventListener"];
}

export interface FeedScrollSnapDocumentLike {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener: FeedScrollSnapElement["addEventListener"];
  removeEventListener: FeedScrollSnapElement["removeEventListener"];
}

export interface FeedScrollSnapControllerOptions {
  getElement: () => FeedScrollSnapElement | null;
  getItemCount: () => number;
  getMaxScrollableIndex: () => number;
  getActiveIndex: () => number;
  isIndexSyncSuppressed?: (nowMs: number) => boolean;
  onScrollActiveChange: (active: boolean) => void;
  onSettledIndex?: (index: number) => void;
  now?: () => number;
  prefersReducedMotion?: () => boolean;
}

export interface FeedScrollSnapController {
  notifyScroll: () => void;
  beginProgrammaticScroll: () => void;
  notifyUserGesture: () => void;
  isActive: () => boolean;
  isTouching: () => boolean;
  reset: () => void;
  attach: (
    el: FeedScrollSnapElement,
    win?: FeedScrollSnapWindowLike,
    doc?: FeedScrollSnapDocumentLike,
  ) => () => void;
  dispose: () => void;
}

/**
 * Tracks active scroll/touch state and enforces a two-stage post-scroll snap recovery:
 * 1. Smoothly glides to the nearest (or resize-locked) slide if iOS WebKit stalls off-snap.
 * 2. If still off-snap after verification (e.g. WebKit ignored smooth `scrollTo`), temporarily
 *    clears `scrollSnapType`, assigns `scrollTop`, flushes layout, and restores snap on rAF.
 * Uses capture-phase `touchstart` on the scroller and `touchend`/`touchcancel` on `window`
 * so gestures starting over `stopPropagation()` controls are still tracked accurately.
 */
export function createFeedScrollSnapController(
  options: FeedScrollSnapControllerOptions,
): FeedScrollSnapController {
  const now = options.now ?? (() => performance.now());
  const prefersReducedMotion =
    options.prefersReducedMotion ??
    (() =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  let scrollActive = false;
  let touching = false;
  let lastTouchActivityMs = 0;
  let recoveryStage = 0;
  let lockedTargetIndex: number | null = null;
  let lastForcedSnap: { top: number; untilMs: number } | null = null;
  let idleTimerId: ReturnType<typeof globalThis.setTimeout> | null = null;
  let restoreSnapRafId: number | null = null;
  let restoreSnapEl: FeedScrollSnapElement | null = null;
  let attachedDoc: FeedScrollSnapDocumentLike | null = null;

  const isDocHidden = () =>
    (attachedDoc?.visibilityState ??
      (typeof document !== "undefined" ? document.visibilityState : "visible")) === "hidden";

  const readSlideHeight = (el: FeedScrollSnapElement): number => {
    const rectHeight = el.getBoundingClientRect?.().height;
    return rectHeight !== undefined && Number.isFinite(rectHeight) && rectHeight > 0
      ? rectHeight
      : el.clientHeight;
  };

  const clearIdleTimer = () => {
    if (idleTimerId !== null) {
      globalThis.clearTimeout(idleTimerId);
      idleTimerId = null;
    }
  };

  const clearRestoreSnapRaf = () => {
    if (restoreSnapRafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(restoreSnapRafId);
    }
    restoreSnapRafId = null;
    if (restoreSnapEl) {
      restoreSnapEl.style.scrollSnapType = "";
      restoreSnapEl = null;
    }
  };

  const setScrollActive = (next: boolean) => {
    if (scrollActive === next) return;
    scrollActive = next;
    options.onScrollActiveChange(next);
  };

  const scheduleIdleCheck = (delayMs: number) => {
    clearIdleTimer();
    idleTimerId = globalThis.setTimeout(() => {
      idleTimerId = null;
      runSettleCheck();
    }, Math.max(0, delayMs));
  };

  const forceInstantSnap = (
    el: FeedScrollSnapElement,
    targetScrollTop: number,
    immediateRestore = false,
  ) => {
    lastForcedSnap = { top: targetScrollTop, untilMs: now() + FORCED_SNAP_IGNORE_MS };
    clearRestoreSnapRaf();
    el.style.scrollSnapType = "none";
    el.scrollTop = targetScrollTop;
    void el.offsetHeight;
    if (!immediateRestore && !isDocHidden() && typeof globalThis.requestAnimationFrame === "function") {
      restoreSnapEl = el;
      restoreSnapRafId = globalThis.requestAnimationFrame(() => {
        restoreSnapRafId = null;
        if (restoreSnapEl) {
          restoreSnapEl.style.scrollSnapType = "";
          restoreSnapEl = null;
        }
      });
    } else {
      el.style.scrollSnapType = "";
      restoreSnapEl = null;
    }
  };

  const finishSettle = (settledIndex: number | null) => {
    setScrollActive(false);
    if (settledIndex !== null) {
      options.onSettledIndex?.(settledIndex);
    }
  };

  const runSettleCheck = () => {
    clearIdleTimer();
    const currentMs = now();
    if (touching) {
      const elapsed = currentMs - lastTouchActivityMs;
      if (elapsed < FEED_SCROLL_TOUCH_STUCK_SAFETY_MS) {
        scheduleIdleCheck(FEED_SCROLL_TOUCH_STUCK_SAFETY_MS - elapsed);
        return;
      }
      touching = false;
    }

    const el = options.getElement();
    const itemCount = options.getItemCount();
    if (!el || el.clientHeight <= 0 || itemCount <= 0) {
      recoveryStage = 0;
      lockedTargetIndex = null;
      finishSettle(null);
      return;
    }

    const suppressed = Boolean(options.isIndexSyncSuppressed?.(currentMs));
    const preferredIndex =
      lockedTargetIndex !== null ? lockedTargetIndex : suppressed ? options.getActiveIndex() : null;
    const settle = resolveFeedScrollSnapSettle({
      clientHeight: el.clientHeight,
      scrollTop: el.scrollTop,
      itemCount,
      maxScrollableIndex: options.getMaxScrollableIndex(),
      preferredIndex,
      slideHeight: readSlideHeight(el),
      scrollHeight: el.scrollHeight,
    });

    if (!settle.shouldSnap) {
      recoveryStage = 0;
      lockedTargetIndex = null;
      finishSettle(settle.targetIndex);
      return;
    }

    const skipSmooth = prefersReducedMotion() || isDocHidden();
    if (recoveryStage === 0 && !skipSmooth) {
      recoveryStage = 1;
      lockedTargetIndex = preferredIndex !== null ? settle.targetIndex : null;
      setScrollActive(true);
      el.scrollTo({ top: settle.targetScrollTop, behavior: "smooth" });
      scheduleIdleCheck(FEED_SCROLL_RECOVERY_VERIFY_MS);
      return;
    }

    if (recoveryStage <= 1) {
      recoveryStage = 2;
      lockedTargetIndex = null;
      forceInstantSnap(el, settle.targetScrollTop, isDocHidden());
      finishSettle(settle.targetIndex);
      return;
    }

    lockedTargetIndex = null;
    finishSettle(settle.targetIndex);
  };

  const markScrollActive = () => {
    setScrollActive(true);
    if (touching) {
      lastTouchActivityMs = now();
      scheduleIdleCheck(FEED_SCROLL_TOUCH_STUCK_SAFETY_MS);
    } else {
      scheduleIdleCheck(FEED_SCROLL_SETTLE_IDLE_MS);
    }
  };

  const notifyScroll = () => {
    if (lastForcedSnap) {
      if (now() <= lastForcedSnap.untilMs) {
        const el = options.getElement();
        if (el && Math.abs(el.scrollTop - lastForcedSnap.top) <= DEFAULT_SNAP_TOLERANCE_PX) {
          return;
        }
      } else {
        lastForcedSnap = null;
      }
    }
    markScrollActive();
  };

  const beginProgrammaticScroll = () => {
    lastForcedSnap = null;
    lockedTargetIndex = null;
    recoveryStage = 0;
    markScrollActive();
  };

  const notifyUserGesture = () => {
    lastForcedSnap = null;
    lockedTargetIndex = null;
    recoveryStage = 0;
  };

  const reset = () => {
    clearIdleTimer();
    clearRestoreSnapRaf();
    touching = false;
    recoveryStage = 0;
    lockedTargetIndex = null;
    lastForcedSnap = null;
    setScrollActive(false);
  };

  const attach = (
    el: FeedScrollSnapElement,
    win: FeedScrollSnapWindowLike = window,
    doc: FeedScrollSnapDocumentLike = document,
  ): (() => void) => {
    attachedDoc = doc;
    const onTouchStartCapture = () => {
      clearRestoreSnapRaf();
      touching = true;
      lastTouchActivityMs = now();
      recoveryStage = 0;
      lockedTargetIndex = null;
      lastForcedSnap = null;
      scheduleIdleCheck(FEED_SCROLL_TOUCH_STUCK_SAFETY_MS);
    };

    const onTouchEndCapture = (event: Event) => {
      const touches = (event as { touches?: { length: number } }).touches;
      if (touches && touches.length > 0) return;
      if (!touching) return;
      touching = false;
      clearIdleTimer();

      const cur = options.getElement();
      if (!cur || cur.clientHeight <= 0 || options.getItemCount() <= 0) {
        if (scrollActive) {
          scheduleIdleCheck(FEED_SCROLL_TOUCH_END_SETTLE_MS);
        }
        return;
      }

      const offSnap = resolveFeedScrollSnapSettle({
        clientHeight: cur.clientHeight,
        scrollTop: cur.scrollTop,
        itemCount: options.getItemCount(),
        maxScrollableIndex: options.getMaxScrollableIndex(),
        slideHeight: readSlideHeight(cur),
        scrollHeight: cur.scrollHeight,
      }).shouldSnap;

      if (scrollActive || offSnap) {
        scheduleIdleCheck(FEED_SCROLL_TOUCH_END_SETTLE_MS);
      }
    };

    const onScrollEnd = () => {
      if (!touching) {
        runSettleCheck();
      }
    };

    const onBlurOrHidden = () => {
      if (touching) {
        touching = false;
        clearIdleTimer();
        if (isDocHidden()) {
          runSettleCheck();
        } else {
          scheduleIdleCheck(FEED_SCROLL_TOUCH_END_SETTLE_MS);
        }
      } else if (isDocHidden() && scrollActive) {
        runSettleCheck();
      }
    };

    const onVisibilityChange = () => {
      if (doc.visibilityState === "hidden") {
        onBlurOrHidden();
      }
    };

    el.addEventListener("touchstart", onTouchStartCapture, { capture: true, passive: true });
    el.addEventListener("scrollend", onScrollEnd, { passive: true });
    win.addEventListener("touchend", onTouchEndCapture, { capture: true, passive: true });
    win.addEventListener("touchcancel", onTouchEndCapture, { capture: true, passive: true });
    win.addEventListener("blur", onBlurOrHidden);
    doc.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      el.removeEventListener("touchstart", onTouchStartCapture, { capture: true });
      el.removeEventListener("scrollend", onScrollEnd);
      win.removeEventListener("touchend", onTouchEndCapture, { capture: true });
      win.removeEventListener("touchcancel", onTouchEndCapture, { capture: true });
      win.removeEventListener("blur", onBlurOrHidden);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      if (attachedDoc === doc) {
        attachedDoc = null;
      }
      reset();
    };
  };

  return {
    notifyScroll,
    beginProgrammaticScroll,
    notifyUserGesture,
    isActive: () => scrollActive,
    isTouching: () => touching,
    reset,
    attach,
    dispose: () => {
      clearIdleTimer();
      clearRestoreSnapRaf();
      attachedDoc = null;
      touching = false;
      recoveryStage = 0;
      lockedTargetIndex = null;
      lastForcedSnap = null;
      scrollActive = false;
    },
  };
}

/**
 * Returns true if a wheel/touch gesture originated inside a modal, slider, or nested
 * vertically scrollable container that can still scroll down itself.
 */
export function isEventInsideScrollableDescendant(
  target: EventTarget | null,
  scrollerEl: HTMLElement | null,
): boolean {
  if (!target || typeof (target as Element).closest !== "function") return false;
  const el = target as HTMLElement;
  if (el.closest(SCROLL_GATE_IGNORED_OVERLAY_SELECTOR) !== null) {
    return true;
  }
  let node: HTMLElement | null = el;
  while (node && node !== scrollerEl) {
    if (node.scrollHeight > node.clientHeight + 2) {
      const style =
        typeof window !== "undefined" && typeof window.getComputedStyle === "function"
          ? window.getComputedStyle(node)
          : null;
      const overflowY = style?.overflowY ?? "";
      if (
        (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
        node.scrollTop + node.clientHeight < node.scrollHeight - 2
      ) {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

export function createFeedScrollSyncState(): FeedScrollSyncState {
  return {
    lastClientHeight: 0,
    needsRealign: false,
    suppressIndexSyncUntilMs: 0,
  };
}

export function isDocumentFullscreen(): boolean {
  return typeof document !== "undefined" && document.fullscreenElement !== null;
}

export function resolveFullscreenTargetElement(
  preferred: HTMLElement | null | undefined,
  fallback: HTMLElement | null | undefined,
): HTMLElement | null {
  return preferred ?? fallback ?? null;
}

export function clearFeedScrollSuppression(state: FeedScrollSyncState): void {
  state.suppressIndexSyncUntilMs = 0;
}

/**
 * Keeps `scrollTop` pinned to `activeIndex * clientHeight` when the vertical snap scroller
 * resizes (e.g., entering/exiting fullscreen or window resize) or recovers from `display: none`.
 */
export function realignFeedScroller(
  state: FeedScrollSyncState,
  params: {
    clientHeight: number;
    scrollTop: number;
    activeIndex: number;
    nowMs: number;
    suppressMs?: number;
  },
): FeedScrollRealignResult {
  const { clientHeight, scrollTop, activeIndex, nowMs, suppressMs = DEFAULT_SUPPRESS_MS } = params;
  if (clientHeight <= 0) {
    state.needsRealign = true;
    return { shouldScroll: false, targetScrollTop: scrollTop };
  }

  const heightChanged = state.lastClientHeight > 0 && clientHeight !== state.lastClientHeight;
  const shouldSync = heightChanged || state.needsRealign;
  state.lastClientHeight = clientHeight;
  state.needsRealign = false;

  if (!shouldSync) {
    return { shouldScroll: false, targetScrollTop: scrollTop };
  }

  state.suppressIndexSyncUntilMs = Math.max(state.suppressIndexSyncUntilMs, nowMs + suppressMs);
  const targetScrollTop = Math.max(0, activeIndex) * clientHeight;
  return {
    shouldScroll: Math.abs(scrollTop - targetScrollTop) > 1,
    targetScrollTop,
  };
}

/**
 * Explicitly re-locks `scrollTop` to `activeIndex * clientHeight` across a fullscreen transition,
 * even if `ResizeObserver` already observed the updated height.
 */
export function forceRealignFeedScroller(
  state: FeedScrollSyncState,
  params: {
    clientHeight: number;
    scrollTop: number;
    activeIndex: number;
    nowMs: number;
    suppressMs?: number;
  },
): FeedScrollRealignResult {
  const { clientHeight, scrollTop, activeIndex, nowMs, suppressMs = DEFAULT_SUPPRESS_MS } = params;
  if (clientHeight <= 0) {
    state.needsRealign = true;
    return { shouldScroll: false, targetScrollTop: scrollTop };
  }

  state.lastClientHeight = clientHeight;
  state.needsRealign = false;
  state.suppressIndexSyncUntilMs = Math.max(state.suppressIndexSyncUntilMs, nowMs + suppressMs);

  const targetScrollTop = Math.max(0, activeIndex) * clientHeight;
  return {
    shouldScroll: Math.abs(scrollTop - targetScrollTop) > 1,
    targetScrollTop,
  };
}

/**
 * Computes the next active slide index from a `scroll` event while protecting `activeIndex`
 * from spurious jumps during height changes (such as fullscreen transitions).
 */
export function resolveFeedScrollIndex(
  state: FeedScrollSyncState,
  params: {
    clientHeight: number;
    scrollTop: number;
    itemCount: number;
    activeIndex: number;
    nowMs: number;
    suppressMs?: number;
    maxScrollableIndex?: number;
  },
): FeedScrollIndexAction {
  const {
    clientHeight,
    scrollTop,
    itemCount,
    activeIndex,
    nowMs,
    suppressMs = DEFAULT_SUPPRESS_MS,
    maxScrollableIndex,
  } = params;
  if (clientHeight <= 0 || itemCount <= 0) {
    return { kind: "ignore" };
  }

  const clampedActive = Math.max(0, Math.min(itemCount - 1, activeIndex));
  const heightChanged = state.lastClientHeight > 0 && clientHeight !== state.lastClientHeight;
  if (heightChanged || state.needsRealign) {
    state.lastClientHeight = clientHeight;
    state.needsRealign = false;
    state.suppressIndexSyncUntilMs = Math.max(state.suppressIndexSyncUntilMs, nowMs + suppressMs);
    return {
      kind: "realign",
      targetScrollTop: clampedActive * clientHeight,
    };
  }

  if (state.lastClientHeight <= 0) {
    state.lastClientHeight = clientHeight;
  }

  if (nowMs < state.suppressIndexSyncUntilMs) {
    const expectedTop = clampedActive * clientHeight;
    if (Math.abs(scrollTop - expectedTop) > 1) {
      return {
        kind: "realign",
        targetScrollTop: expectedTop,
      };
    }
    return { kind: "ignore" };
  }

  const effectiveMax =
    maxScrollableIndex !== undefined
      ? Math.max(0, Math.min(itemCount - 1, maxScrollableIndex))
      : itemCount - 1;
  const nextIndex = Math.max(0, Math.min(itemCount - 1, Math.round(scrollTop / clientHeight)));
  if (nextIndex > effectiveMax) {
    return {
      kind: "realign",
      targetScrollTop: effectiveMax * clientHeight,
    };
  }
  return { kind: "activate", nextIndex };
}
