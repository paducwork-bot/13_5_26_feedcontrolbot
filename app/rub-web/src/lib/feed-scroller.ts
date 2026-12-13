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

const DEFAULT_SUPPRESS_MS = 180;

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
  },
): FeedScrollIndexAction {
  const {
    clientHeight,
    scrollTop,
    itemCount,
    activeIndex,
    nowMs,
    suppressMs = DEFAULT_SUPPRESS_MS,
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

  const nextIndex = Math.max(0, Math.min(itemCount - 1, Math.round(scrollTop / clientHeight)));
  return { kind: "activate", nextIndex };
}
