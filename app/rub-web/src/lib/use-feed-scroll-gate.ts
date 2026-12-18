import {
  type RefObject,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  canResumeFeedGesture,
  computeFeedScrollGate,
  createFeedScrollSnapController,
  type PendingFeedGesture,
  type FeedGateSlideDescriptor,
  type FeedScrollGateResult,
  type FeedScrollSnapController,
  getFeedGateSlideId,
  incomingSlidePhase,
  isCommittedFeedSwipe,
  isEventInsideScrollableDescendant,
} from "./feed-scroller";
import { triggerMobileHaptic } from "./mobile-long-press";

const WHEEL_BURST_GAP_MS = 160;
const HAPTIC_COOLDOWN_MS = 750;
const LOADING_PILL_DELAY_MS = 180;
const LOADING_PILL_AUTO_HIDE_MS = 2800;
const TOUCH_SWIPE_UP_MIN_PX = 28;
const TOUCH_VERTICAL_RATIO = 1.25;
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface UseFeedScrollGateOptions {
  slides: readonly FeedGateSlideDescriptor[];
  active: number;
  hasMorePages?: boolean;
  primeSecondHls?: boolean;
  scrollerRef: RefObject<HTMLElement | null>;
  scrollerActive?: boolean;
  gestureEnabled?: boolean;
  resetKey?: number | string;
  isIndexSyncSuppressed?: (nowMs: number) => boolean;
  onDemandNextLoad?: () => void;
  onAutoAdvanceReady?: () => void;
  onSettledIndex?: (index: number) => void;
}

export interface UseFeedScrollGateReturn {
  gate: FeedScrollGateResult;
  retainNextHls: boolean;
  isScrollActive: boolean;
  nextScrollDemand: boolean;
  previewNext: boolean;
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
  handleScrollerTouchEnd: (event: ReactTouchEvent<HTMLElement>) => void;
}

export function useFeedScrollGate({
  slides,
  active,
  hasMorePages = false,
  primeSecondHls = false,
  scrollerRef,
  scrollerActive = true,
  gestureEnabled = true,
  resetKey = 0,
  isIndexSyncSuppressed,
  onDemandNextLoad,
  onAutoAdvanceReady,
  onSettledIndex,
}: UseFeedScrollGateOptions): UseFeedScrollGateReturn {
  const [isScrollActive, setIsScrollActive] = useState(false);
  const [pageRequested, setPageRequested] = useState(false);
  const [approachingFrom, setApproachingFrom] = useState<number | null>(null);
  const [previewFrom, setPreviewFrom] = useState<number | null>(null);
  const lastPosition = useRef<number | null>(null);
  const [pillVisible, setPillVisible] = useState(false);

  const [frozenTrack, setFrozenTrack] = useState<{
    epoch: number | string;
    maxIndex: number;
  } | null>(null);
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

  const gate = computeFeedScrollGate({
    itemCount: slides.length,
    activeIndex: active,
    hasMorePages,
    frozenMaxIndex: frozenTrack?.epoch === resetKey ? frozenTrack.maxIndex : undefined,
  });
  // Transfer an in-flight +2 fetch to +1 without tearing down its video element
  // when the active index flips halfway through native scroll deceleration.
  const warming = useRef<{ id: string; epoch: number | string } | null>(null);
  const upcoming = slides[active + 1];
  const second = slides[active + 2];
  const retainNextHls = Boolean(
    upcoming &&
    warming.current?.epoch === resetKey &&
    warming.current.id === getFeedGateSlideId(upcoming, active + 1),
  );
  useIsomorphicLayoutEffect(() => {
    if (primeSecondHls && second && gate.maxScrollableIndex >= active + 2) {
      warming.current = { id: getFeedGateSlideId(second, active + 2), epoch: resetKey };
    } else if (!retainNextHls) {
      warming.current = null;
    }
  }, [active, gate.maxScrollableIndex, primeSecondHls, resetKey, retainNextHls, second]);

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
        setFrozenTrack(
          scrollMoving
            ? { epoch: resetKeyRef.current, maxIndex: effectiveGateRef.current.maxScrollableIndex }
            : null,
        );
        if (!scrollMoving) {
          lastPosition.current = null;
          setApproachingFrom(null);
          setPreviewFrom(null);
        }
        setIsScrollActive(scrollMoving);
      },
      onSettledIndex: (index) => {
        onSettledIndexRef.current?.(index);
      },
    });
  }

  const lastWheelMsRef = useRef(-Infinity);
  const pendingWheelPixels = useRef<number | null>(null);
  const lastHapticMsRef = useRef(0);
  const pillTimerRef = useRef<number | null>(null);
  const queuedAdvanceActiveRef = useRef<number | null>(null);
  const [gesture, setGesture] = useState<PendingFeedGesture | null>(null);
  const currentId = slides[active] ? getFeedGateSlideId(slides[active], active) : null;
  const nextId = upcoming ? getFeedGateSlideId(upcoming, active + 1) : null;
  const rememberGesture = useCallback(() => {
    if (!currentId || !gestureEnabled) return;
    setGesture({
      from: currentId,
      to: nextId,
      epoch: resetKey,
      releasedAt: performance.now(),
    });
  }, [currentId, gestureEnabled, nextId, resetKey]);

  const touchRef = useRef<{
    startX: number;
    startY: number;
    startActive: number;
    peakDy: number;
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
    setFrozenTrack(null);
    lastPosition.current = null;
    setApproachingFrom(null);
    setPreviewFrom(null);
    setIsScrollActive(false);
  }, [resetKey]);

  useEffect(
    () => () => {
      snapControllerRef.current?.dispose();
    },
    [],
  );

  // Reset demand whenever active slide or feed epoch changes.
  useEffect(() => {
    touchRef.current = null;
    setPageRequested(false);
    setPillVisible(false);
    clearPillTimer();
    queuedAdvanceActiveRef.current = null;
  }, [active, clearPillTimer, resetKey]);

  useEffect(() => {
    const cancel = () => {
      touchRef.current = null;
      setGesture(null);
    };
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", cancel);
    };
  }, []);

  // Resume a pending pagination gesture once the new page joins the scroll track.
  useEffect(() => {
    const validGesture =
      gesture &&
      scrollerActive &&
      gestureEnabled &&
      !document.hidden &&
      canResumeFeedGesture(gesture, currentId, nextId, resetKey, performance.now());
    if (gesture && !validGesture) setGesture(null);
    if (gate.isNextGated) return;
    setPageRequested(false);
    setPillVisible(false);
    clearPillTimer();

    if (
      !isScrollActive &&
      gate.canScrollDown &&
      (validGesture || queuedAdvanceActiveRef.current === active)
    ) {
      setGesture(null);
      queuedAdvanceActiveRef.current = null;
      onAutoAdvanceReadyRef.current?.();
    }
  }, [
    active,
    clearPillTimer,
    currentId,
    gate.canScrollDown,
    gesture,
    gestureEnabled,
    isScrollActive,
    gate.isNextGated,
    nextId,
    resetKey,
    scrollerActive,
  ]);

  useEffect(() => clearPillTimer, [clearPillTimer]);

  const queueAutoAdvance = useCallback(() => {
    queuedAdvanceActiveRef.current = activeRef.current;
  }, []);

  const clearQueuedAutoAdvance = useCallback(() => {
    setGesture(null);
    queuedAdvanceActiveRef.current = null;
  }, []);

  const handleScrollerScroll = useCallback(() => {
    snapControllerRef.current?.notifyScroll();
    const el = scrollerRef.current;
    if (!el || !el.clientHeight) return;
    // Start the incoming player during a real forward drag, before the
    // midpoint activates it. A reverse drag or a new active index cancels it.
    const from = activeRef.current;
    const position = el.scrollTop / el.clientHeight;
    const phase = incomingSlidePhase(position - from, position > (lastPosition.current ?? from));
    lastPosition.current = position;
    setApproachingFrom(phase ? from : null);
    setPreviewFrom(phase === "preview" ? from : null);
  }, [scrollerRef]);

  const beginProgrammaticScroll = useCallback(() => {
    setGesture(null);
    snapControllerRef.current?.beginProgrammaticScroll();
  }, []);

  const triggerBlockedScrollDown = useCallback(
    (options?: { queueAutoAdvance?: boolean }) => {
      if (!gate.isNextGated) return;
      if (options?.queueAutoAdvance) {
        queuedAdvanceActiveRef.current = activeRef.current;
      }
      setPageRequested(true);
      clearPillTimer();
      // The thin bar responds immediately. Avoid flashing a message and
      // vibrating on swipes that complete within a few frames.
      pillTimerRef.current = window.setTimeout(() => {
        setPillVisible(true);
        const now = performance.now();
        if (now - lastHapticMsRef.current >= HAPTIC_COOLDOWN_MS) {
          lastHapticMsRef.current = now;
          triggerMobileHaptic("light");
        }
        pillTimerRef.current = window.setTimeout(() => {
          pillTimerRef.current = null;
          setPillVisible(false);
        }, LOADING_PILL_AUTO_HIDE_MS);
      }, LOADING_PILL_DELAY_MS);

      onDemandNextLoadRef.current?.();
    },
    [clearPillTimer, gate.isNextGated],
  );

  const handleScrollerWheel = useCallback(
    (event: ReactWheelEvent<HTMLElement>) => {
      snapControllerRef.current?.notifyUserGesture();
      const now = performance.now();
      const freshBurst = now - lastWheelMsRef.current >= WHEEL_BURST_GAP_MS;
      lastWheelMsRef.current = now;
      if (freshBurst) pendingWheelPixels.current = 0;
      if (event.deltaY < 0) {
        pendingWheelPixels.current = null;
        setGesture(null);
        queuedAdvanceActiveRef.current = null;
        return;
      }
      // Trackpads can start with several tiny deltas. Consume at most one
      // request per burst, including when native scrolling handled its start.
      if (pendingWheelPixels.current === null) return;
      if (
        gate.canScrollDown ||
        !gate.hasNextSlide ||
        event.ctrlKey ||
        event.deltaY <= Math.abs(event.deltaX) ||
        isEventInsideScrollableDescendant(event.target, scrollerRef.current)
      ) {
        pendingWheelPixels.current = null;
        return;
      }
      pendingWheelPixels.current += event.deltaY;
      if (event.deltaMode === 0 && pendingWheelPixels.current < 6) return;
      pendingWheelPixels.current = null;
      rememberGesture();
      triggerBlockedScrollDown();
    },
    [gate.canScrollDown, gate.hasNextSlide, rememberGesture, scrollerRef, triggerBlockedScrollDown],
  );

  const handleScrollerTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLElement>) => {
      snapControllerRef.current?.notifyUserGesture();
      setGesture(null);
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
        peakDy: 0,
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
      if (!state || event.touches.length !== 1) return;
      const touch = event.touches[0];
      if (!touch) return;
      const dy = state.startY - touch.clientY;
      state.peakDy = Math.max(state.peakDy, dy);
      const dx = Math.abs(touch.clientX - state.startX);

      // Swiping down (moving toward previous video) cancels any queued auto-next
      if (dy < -TOUCH_SWIPE_UP_MIN_PX && Math.abs(dy) > dx * TOUCH_VERTICAL_RATIO) {
        queuedAdvanceActiveRef.current = null;
        return;
      }

      if (
        state.triggered ||
        gate.canScrollDown ||
        !gate.hasNextSlide ||
        !state.startedAtBottom ||
        state.startActive !== activeRef.current
      ) {
        return;
      }
      if (dy < TOUCH_SWIPE_UP_MIN_PX || dy <= dx * TOUCH_VERTICAL_RATIO) return;
      if (isEventInsideScrollableDescendant(state.target, scrollerRef.current)) return;

      state.triggered = true;
      triggerBlockedScrollDown();
    },
    [gate.canScrollDown, gate.hasNextSlide, scrollerRef, triggerBlockedScrollDown],
  );

  const handleScrollerTouchEnd = useCallback(
    (event: ReactTouchEvent<HTMLElement>) => {
      const state = touchRef.current;
      touchRef.current = null;
      const touch = event.changedTouches[0];
      if (
        !state?.triggered ||
        !touch ||
        event.type !== "touchend" ||
        event.touches.length ||
        state.startActive !== activeRef.current
      )
        return;
      if (
        isCommittedFeedSwipe(
          touch.clientX - state.startX,
          state.startY - touch.clientY,
          state.peakDy,
        )
      ) {
        rememberGesture();
      }
    },
    [rememberGesture],
  );

  return {
    gate,
    retainNextHls,
    isScrollActive,
    nextScrollDemand: approachingFrom === active && upcoming?.kind === "video",
    previewNext: gestureEnabled && previewFrom === active && upcoming?.kind === "video",
    showLoadingBar: gate.isNextGated && pageRequested,
    showLoadingPill: gate.isNextGated && pillVisible,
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
