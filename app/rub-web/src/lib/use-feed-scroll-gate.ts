import {
  type RefObject,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  computeFeedScrollGate,
  createFeedScrollSnapController,
  type FeedGateSlideDescriptor,
  type FeedScrollGateResult,
  type FeedScrollSnapController,
  type FrozenFeedScrollGateSnapshot,
  getFeedGateSlideId,
  isEventInsideScrollableDescendant,
  resolveEffectiveFeedScrollGate,
} from "./feed-scroller";
import { triggerMobileHaptic } from "./mobile-long-press";

const WHEEL_TRIGGER_COOLDOWN_MS = 500;
const POST_TRANSITION_WHEEL_GRACE_MS = 450;
const HAPTIC_COOLDOWN_MS = 750;
const LOADING_PILL_AUTO_HIDE_MS = 2800;
const TOUCH_SWIPE_UP_MIN_PX = 28;
const TOUCH_VERTICAL_RATIO = 1.25;
const EMPTY_UNLOCKED_IDS: ReadonlySet<string> = new Set();
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface UseFeedScrollGateOptions {
  slides: readonly FeedGateSlideDescriptor[];
  active: number;
  playableKeys: ReadonlySet<string>;
  hasMorePages?: boolean;
  nextVideoIndex?: number | null;
  scrollerRef: RefObject<HTMLElement | null>;
  scrollerActive?: boolean;
  resetKey?: number | string;
  isIndexSyncSuppressed?: (nowMs: number) => boolean;
  onDemandNextLoad?: () => void;
  onAutoAdvanceReady?: () => void;
  onSettledIndex?: (index: number) => void;
}

export interface UseFeedScrollGateReturn {
  gate: FeedScrollGateResult;
  mountedGatedPreloadIndex: number | null;
  isScrollActive: boolean;
  nextScrollDemand: boolean;
  preloadDemandTick: number;
  showLoadingBar: boolean;
  showLoadingPill: boolean;
  triggerBlockedScrollDown: (options?: { queueAutoAdvance?: boolean }) => void;
  queueAutoAdvance: () => void;
  clearQueuedAutoAdvance: () => void;
  handleScrollerScroll: () => void;
  beginProgrammaticScroll: () => void;
  handleScrollerWheel: (event: ReactWheelEvent<HTMLElement>) => void;
  handleScrollerTouchStart: (event: ReactTouchEvent<HTMLElement>) => void;
  handleScrollerTouchMove: (event: ReactTouchEvent<HTMLElement>) => void;
  handleScrollerTouchEnd: () => void;
}

export function useFeedScrollGate({
  slides,
  active,
  playableKeys,
  hasMorePages = false,
  nextVideoIndex,
  scrollerRef,
  scrollerActive = true,
  resetKey = 0,
  isIndexSyncSuppressed,
  onDemandNextLoad,
  onAutoAdvanceReady,
  onSettledIndex,
}: UseFeedScrollGateOptions): UseFeedScrollGateReturn {
  const [isScrollActive, setIsScrollActive] = useState(false);
  const [nextScrollDemand, setNextScrollDemand] = useState(false);
  const [preloadDemandTick, setPreloadDemandTick] = useState(0);
  const [pillVisible, setPillVisible] = useState(false);

  const everUnlockedRef = useRef<{ epoch: number | string; ids: Set<string> }>({
    epoch: resetKey,
    ids: new Set(),
  });
  const frozenSnapshotRef = useRef<{
    epoch: number | string;
    snapshot: FrozenFeedScrollGateSnapshot;
  } | null>(null);
  const lastRenderedSnapshotRef = useRef<FrozenFeedScrollGateSnapshot | null>(null);
  const resetKeyRef = useRef(resetKey);
  resetKeyRef.current = resetKey;

  const slidesRef = useRef(slides);
  slidesRef.current = slides;
  const activeRef = useRef(active);
  activeRef.current = active;
  const isIndexSyncSuppressedRef = useRef(isIndexSyncSuppressed);
  isIndexSyncSuppressedRef.current = isIndexSyncSuppressed;
  const onDemandNextLoadRef = useRef(onDemandNextLoad);
  onDemandNextLoadRef.current = onDemandNextLoad;
  const onAutoAdvanceReadyRef = useRef(onAutoAdvanceReady);
  onAutoAdvanceReadyRef.current = onAutoAdvanceReady;
  const onSettledIndexRef = useRef(onSettledIndex);
  onSettledIndexRef.current = onSettledIndex;

  // Read-only in render (React 19 concurrent / StrictMode safe); mutations live in useLayoutEffect below.
  const activeUnlockedIds =
    everUnlockedRef.current.epoch === resetKey ? everUnlockedRef.current.ids : EMPTY_UNLOCKED_IDS;

  const liveGate = useMemo(
    () =>
      computeFeedScrollGate({
        slides,
        activeIndex: active,
        playableKeys,
        everUnlockedIds: activeUnlockedIds,
        hasMorePages,
        nextVideoIndex,
      }),
    [active, activeUnlockedIds, hasMorePages, nextVideoIndex, playableKeys, slides],
  );

  const activeFrozenSnapshot =
    isScrollActive && frozenSnapshotRef.current?.epoch === resetKey
      ? frozenSnapshotRef.current.snapshot
      : null;

  const effective = useMemo(
    () =>
      resolveEffectiveFeedScrollGate({
        slides,
        activeIndex: active,
        liveGate,
        nextVideoIndex,
        isScrollActive: isScrollActive && activeFrozenSnapshot !== null,
        frozenSnapshot: activeFrozenSnapshot,
        playableKeys,
        everUnlockedIds: activeUnlockedIds,
      }),
    [
      active,
      activeFrozenSnapshot,
      activeUnlockedIds,
      isScrollActive,
      liveGate,
      nextVideoIndex,
      playableKeys,
      slides,
    ],
  );
  const gate = effective.gate;

  // Commit unlocked slide IDs & last rendered DOM snapshot only after React commits the tree
  // so discarded concurrent renders never poison the scroll-freeze snapshot or unlocked set.
  useIsomorphicLayoutEffect(() => {
    if (everUnlockedRef.current.epoch !== resetKey) {
      everUnlockedRef.current = { epoch: resetKey, ids: new Set() };
      frozenSnapshotRef.current = null;
      lastRenderedSnapshotRef.current = null;
    }
    if (!isScrollActive && slides.length > 0) {
      const unlockedLimit = Math.min(slides.length - 1, liveGate.maxScrollableIndex);
      for (let i = 0; i <= unlockedLimit; i += 1) {
        const slide = slides[i];
        if (slide) {
          everUnlockedRef.current.ids.add(getFeedGateSlideId(slide, i));
        }
      }
    }
    if (!isScrollActive || lastRenderedSnapshotRef.current === null) {
      lastRenderedSnapshotRef.current = {
        maxScrollableIndex: gate.maxScrollableIndex,
        mountedGatedPreloadIndex: effective.mountedGatedPreloadIndex,
        mountedGatedPreloadId: effective.mountedGatedPreloadId,
      };
    }
  }, [
    effective.mountedGatedPreloadId,
    effective.mountedGatedPreloadIndex,
    gate.maxScrollableIndex,
    isScrollActive,
    liveGate.maxScrollableIndex,
    resetKey,
    slides,
  ]);

  const effectiveGateRef = useRef(gate);
  effectiveGateRef.current = gate;

  const snapControllerRef = useRef<FeedScrollSnapController | null>(null);
  if (snapControllerRef.current === null) {
    snapControllerRef.current = createFeedScrollSnapController({
      getElement: () => scrollerRef.current,
      getItemCount: () => slidesRef.current.length,
      getMaxScrollableIndex: () => effectiveGateRef.current.maxScrollableIndex,
      getActiveIndex: () => activeRef.current,
      isIndexSyncSuppressed: (nowMs) => Boolean(isIndexSyncSuppressedRef.current?.(nowMs)),
      onScrollActiveChange: (scrollMoving) => {
        frozenSnapshotRef.current =
          scrollMoving && lastRenderedSnapshotRef.current
            ? { epoch: resetKeyRef.current, snapshot: lastRenderedSnapshotRef.current }
            : null;
        setIsScrollActive(scrollMoving);
      },
      onSettledIndex: (index) => {
        onSettledIndexRef.current?.(index);
      },
    });
  }

  const prevActiveRef = useRef(active);
  const lastActiveChangeMsRef = useRef(0);
  const lastWheelTriggerMsRef = useRef(0);
  const lastHapticMsRef = useRef(0);
  const pillTimerRef = useRef<number | null>(null);
  const queuedAdvanceActiveRef = useRef<number | null>(null);

  const touchRef = useRef<{
    startX: number;
    startY: number;
    startActive: number;
    startedAtBottom: boolean;
    target: EventTarget | null;
    triggered: boolean;
  } | null>(null);

  const clearPillTimer = useCallback(() => {
    if (pillTimerRef.current !== null) {
      window.clearTimeout(pillTimerRef.current);
      pillTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    const controller = snapControllerRef.current;
    if (!controller) return;
    if (!scrollerActive) {
      controller.reset();
      return;
    }
    const el = scrollerRef.current;
    if (!el) return;
    return controller.attach(el);
  }, [resetKey, scrollerActive, scrollerRef]);

  useEffect(() => {
    snapControllerRef.current?.reset();
    setIsScrollActive(false);
  }, [resetKey]);

  useEffect(
    () => () => {
      snapControllerRef.current?.dispose();
    },
    [],
  );

  // Reset demand & grace window whenever active slide or feed epoch changes
  useEffect(() => {
    if (prevActiveRef.current !== active) {
      prevActiveRef.current = active;
      lastActiveChangeMsRef.current = performance.now();
    }
    setNextScrollDemand(false);
    setPillVisible(false);
    clearPillTimer();
    queuedAdvanceActiveRef.current = null;
  }, [active, clearPillTimer, resetKey]);

  // Unlock UI cleanly the instant the next slide becomes playable (or end-of-feed is reached)
  useEffect(() => {
    if (liveGate.isNextGated) return;
    setNextScrollDemand(false);
    setPillVisible(false);
    clearPillTimer();

    if (!isScrollActive && gate.canScrollDown && queuedAdvanceActiveRef.current === active) {
      queuedAdvanceActiveRef.current = null;
      onAutoAdvanceReadyRef.current?.();
    }
  }, [active, clearPillTimer, gate.canScrollDown, isScrollActive, liveGate.isNextGated]);

  useEffect(() => clearPillTimer, [clearPillTimer]);

  const queueAutoAdvance = useCallback(() => {
    queuedAdvanceActiveRef.current = activeRef.current;
  }, []);

  const clearQueuedAutoAdvance = useCallback(() => {
    queuedAdvanceActiveRef.current = null;
  }, []);

  const handleScrollerScroll = useCallback(() => {
    snapControllerRef.current?.notifyScroll();
  }, []);

  const beginProgrammaticScroll = useCallback(() => {
    snapControllerRef.current?.beginProgrammaticScroll();
  }, []);

  const triggerBlockedScrollDown = useCallback(
    (options?: { queueAutoAdvance?: boolean }) => {
      if (!liveGate.isNextGated) return;
      if (options?.queueAutoAdvance) {
        queuedAdvanceActiveRef.current = activeRef.current;
      }
      setNextScrollDemand(true);
      setPreloadDemandTick((tick) => tick + 1);
      setPillVisible(true);
      clearPillTimer();
      pillTimerRef.current = window.setTimeout(() => {
        pillTimerRef.current = null;
        setPillVisible(false);
      }, LOADING_PILL_AUTO_HIDE_MS);

      const now = performance.now();
      if (now - lastHapticMsRef.current >= HAPTIC_COOLDOWN_MS) {
        lastHapticMsRef.current = now;
        triggerMobileHaptic("light");
      }

      onDemandNextLoadRef.current?.();
    },
    [clearPillTimer, liveGate.isNextGated],
  );

  const handleScrollerWheel = useCallback(
    (event: ReactWheelEvent<HTMLElement>) => {
      snapControllerRef.current?.notifyUserGesture();
      if (event.deltaY < 0) {
        queuedAdvanceActiveRef.current = null;
        return;
      }
      if (!liveGate.isNextGated) return;
      if (event.deltaY < 6 || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      if (isEventInsideScrollableDescendant(event.target, scrollerRef.current)) return;

      const now = performance.now();
      // Ignore macOS trackpad momentum events immediately following a completed slide transition
      if (now - lastActiveChangeMsRef.current < POST_TRANSITION_WHEEL_GRACE_MS) return;
      if (now - lastWheelTriggerMsRef.current < WHEEL_TRIGGER_COOLDOWN_MS) return;
      lastWheelTriggerMsRef.current = now;
      triggerBlockedScrollDown();
    },
    [liveGate.isNextGated, scrollerRef, triggerBlockedScrollDown],
  );

  const handleScrollerTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLElement>) => {
      snapControllerRef.current?.notifyUserGesture();
      if (event.touches.length !== 1) {
        touchRef.current = null;
        return;
      }
      const touch = event.touches[0];
      if (!touch) {
        touchRef.current = null;
        return;
      }
      const scrollerEl = scrollerRef.current;
      const startedAtBottom = scrollerEl
        ? scrollerEl.scrollTop + scrollerEl.clientHeight >= scrollerEl.scrollHeight - 4
        : true;
      touchRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        startActive: activeRef.current,
        startedAtBottom,
        target: event.target,
        triggered: false,
      };
    },
    [scrollerRef],
  );

  const handleScrollerTouchMove = useCallback(
    (event: ReactTouchEvent<HTMLElement>) => {
      const state = touchRef.current;
      if (!state || state.triggered || event.touches.length !== 1) return;
      const touch = event.touches[0];
      if (!touch) return;
      const dy = state.startY - touch.clientY;
      const dx = Math.abs(touch.clientX - state.startX);

      // Swiping down (moving toward previous video) cancels any queued auto-next
      if (dy < -TOUCH_SWIPE_UP_MIN_PX && Math.abs(dy) > dx * TOUCH_VERTICAL_RATIO) {
        queuedAdvanceActiveRef.current = null;
        return;
      }

      if (!liveGate.isNextGated || !state.startedAtBottom || state.startActive !== activeRef.current) {
        return;
      }
      if (dy < TOUCH_SWIPE_UP_MIN_PX || dy <= dx * TOUCH_VERTICAL_RATIO) return;
      if (isEventInsideScrollableDescendant(state.target, scrollerRef.current)) return;

      state.triggered = true;
      triggerBlockedScrollDown();
    },
    [liveGate.isNextGated, scrollerRef, triggerBlockedScrollDown],
  );

  const handleScrollerTouchEnd = useCallback(() => {
    touchRef.current = null;
  }, []);

  return {
    gate,
    mountedGatedPreloadIndex: effective.mountedGatedPreloadIndex,
    isScrollActive,
    nextScrollDemand,
    preloadDemandTick,
    showLoadingBar: liveGate.isNextGated && nextScrollDemand,
    showLoadingPill: liveGate.isNextGated && pillVisible,
    triggerBlockedScrollDown,
    queueAutoAdvance,
    clearQueuedAutoAdvance,
    handleScrollerScroll,
    beginProgrammaticScroll,
    handleScrollerWheel,
    handleScrollerTouchStart,
    handleScrollerTouchMove,
    handleScrollerTouchEnd,
  };
}
