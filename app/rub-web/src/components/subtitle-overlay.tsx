import {
  ChevronsLeft,
  ChevronsRight,
  Eye,
  MoveVertical,
  RotateCcw,
} from "lucide-react";
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  resolveVideoTargetLanguage,
  type SubtitleCue,
  type SubtitleLookupResponse,
  type SubtitleSettings,
  type SubtitleSettingsPatch,
  type SubtitleTimelineResponse,
} from "../../shared/contracts";
import { api } from "../lib/api";
import {
  computeSubtitleDragPosition,
  resolvePendingDragIntent,
  resolveSubtitleLineBackground,
  SUBTITLE_LONG_PRESS_DELAY_MS,
} from "../lib/subtitle-position";
import {
  findActiveCueIndex,
  findCueWordGloss,
  getSubtitleCueIndexAtTime,
  isTokenInSourcePhrase,
  shouldAutoPauseAfterCue,
  splitTextWithHighlight,
  tokenizeSubtitle,
} from "../lib/subtitle-tokenize";
import { type ActiveLookupState, SubtitleLookupPopover } from "./subtitle-lookup-popover";

const tokenLookupCache = new Map<string, SubtitleLookupResponse>();

export interface SubtitleOverlayProps {
  videoRef: RefObject<HTMLVideoElement | null>;
  timeline: SubtitleTimelineResponse | null;
  loading: boolean;
  translating: boolean;
  error?: string;
  onRetry?: () => void;
  active: boolean;
  cleanView: boolean;
  landscapeFullscreen: boolean;
  settings: SubtitleSettings;
  onUpdateSettings: (patch: SubtitleSettingsPatch) => void;
  onActiveCueChange?: (cue: SubtitleCue | null, index: number) => void;
  onWarmWindow?: (currentTime: number, options?: { urgent?: boolean }) => void;
  onSubtitleInteraction?: (kind: "lookup" | "seek_back" | "seek_forward") => void;
}

interface LongPressDragState {
  phase: "idle" | "pending" | "dragging";
  mode: "none" | "touch" | "pointer";
  id: number | null;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  anchorX: number;
  anchorY: number;
  startPos: number;
  latestPos: number;
  posScale: number;
  rotated90: boolean;
  containerWidth: number;
  containerHeight: number;
  timerId: number | null;
  cleanupListeners: (() => void) | null;
}

function readDragMetrics(container: HTMLElement, landscapeFullscreen: boolean) {
  const rect = container.getBoundingClientRect();
  const rawScale = window.getComputedStyle(container).getPropertyValue("--od-pos-scale").trim();
  const parsedScale = Number.parseFloat(rawScale);
  const posScale =
    Number.isFinite(parsedScale) && parsedScale > 0 && parsedScale <= 1 ? parsedScale : 0.64;
  const rotated90 =
    landscapeFullscreen &&
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(orientation: portrait)").matches;
  return {
    containerWidth: rect.width,
    containerHeight: rect.height,
    posScale,
    rotated90,
  };
}

export function SubtitleOverlay({
  videoRef,
  timeline,
  loading,
  translating,
  error,
  onRetry,
  active,
  cleanView,
  landscapeFullscreen,
  settings,
  onUpdateSettings,
  onActiveCueChange,
  onWarmWindow,
  onSubtitleInteraction,
}: SubtitleOverlayProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const [cueStackEl, setCueStackEl] = useState<HTMLDivElement | null>(null);
  const [activeCueIndex, setActiveCueIndex] = useState(-1);
  const [autoPausedCueId, setAutoPausedCueId] = useState<string | null>(null);
  const [spoilerRevealedCueId, setSpoilerRevealedCueId] = useState<string | null>(null);
  const [isDraggingPos, setIsDraggingPos] = useState(false);
  const [dragPosition, setDragPosition] = useState<number | null>(null);
  const [dragCueSnapshot, setDragCueSnapshot] = useState<SubtitleCue | null>(null);
  const [lookup, setLookup] = useState<ActiveLookupState | null>(null);

  const hoverPausedRef = useRef(false);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const lookupReqVersionRef = useRef(0);
  const lastTimeRef = useRef<number | undefined>(undefined);
  const lastCueRef = useRef<SubtitleCue | null>(null);
  const autoPausedIdRef = useRef<string | null>(null);
  autoPausedIdRef.current = autoPausedCueId;
  const activeCueIndexRef = useRef(-1);
  activeCueIndexRef.current = activeCueIndex;
  const lastWarmBucketRef = useRef(-1);
  const suppressClickUntilRef = useRef(0);
  const longPressRef = useRef<LongPressDragState>({
    phase: "idle",
    mode: "none",
    id: null,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    anchorX: 0,
    anchorY: 0,
    startPos: 20,
    latestPos: 20,
    posScale: 0.64,
    rotated90: false,
    containerWidth: 0,
    containerHeight: 0,
    timerId: null,
    cleanupListeners: null,
  });

  const onActiveCueChangeRef = useRef(onActiveCueChange);
  onActiveCueChangeRef.current = onActiveCueChange;
  const onWarmWindowRef = useRef(onWarmWindow);
  onWarmWindowRef.current = onWarmWindow;
  const onUpdateSettingsRef = useRef(onUpdateSettings);
  onUpdateSettingsRef.current = onUpdateSettings;
  const landscapeFullscreenRef = useRef(landscapeFullscreen);
  landscapeFullscreenRef.current = landscapeFullscreen;

  const targetLang = resolveVideoTargetLanguage(settings);
  const cues = timeline?.cues ?? [];
  const activeCue = activeCueIndex >= 0 ? (cues[activeCueIndex] ?? null) : null;
  const activeCueRef = useRef<SubtitleCue | null>(null);
  activeCueRef.current = activeCue;
  const effectivePosition = dragPosition ?? settings.videoSubtitlePosition;
  const effectivePositionRef = useRef(effectivePosition);
  effectivePositionRef.current = effectivePosition;

  const clearHoverCloseTimer = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const resumeHoverPauseIfOwned = useCallback(() => {
    if (!hoverPausedRef.current) return;
    hoverPausedRef.current = false;
    if (settings.videoResumeAfterHover) {
      const el = videoRef.current;
      if (el && el.paused && !el.ended) {
        void el.play().catch(() => {});
      }
    }
  }, [settings.videoResumeAfterHover, videoRef]);

  const closeLookup = useCallback(() => {
    clearHoverCloseTimer();
    lookupReqVersionRef.current += 1;
    setLookup(null);
  }, [clearHoverCloseTimer]);
  const closeLookupRef = useRef(closeLookup);
  closeLookupRef.current = closeLookup;

  const shouldSuppressClick = useCallback(() => performance.now() < suppressClickUntilRef.current, []);

  const cancelOrFinishLongPressDrag = useCallback((commit: boolean) => {
    const st = longPressRef.current;
    if (st.timerId !== null) {
      window.clearTimeout(st.timerId);
      st.timerId = null;
    }
    if (st.cleanupListeners) {
      st.cleanupListeners();
      st.cleanupListeners = null;
    }
    const wasDragging = st.phase === "dragging";
    const startPos = st.startPos;
    const finalPos = st.latestPos;
    st.phase = "idle";
    st.mode = "none";
    st.id = null;

    if (wasDragging) {
      suppressClickUntilRef.current = performance.now() + 450;
      setIsDraggingPos(false);
      setDragPosition(null);
      setDragCueSnapshot(null);
      if (commit && finalPos !== startPos) {
        onUpdateSettingsRef.current({ videoSubtitlePosition: finalPos });
      }
    }
  }, []);

  const armLongPressDrag = useCallback(
    (options?: { fromStart?: boolean }) => {
      const st = longPressRef.current;
      if (st.timerId !== null) {
        window.clearTimeout(st.timerId);
        st.timerId = null;
      }
      if (st.phase !== "pending") return;
      const container = overlayRef.current;
      if (!container) {
        cancelOrFinishLongPressDrag(false);
        return;
      }

      const metrics = readDragMetrics(container, landscapeFullscreenRef.current);
      const startPos = effectivePositionRef.current;
      st.phase = "dragging";
      st.anchorX = options?.fromStart ? st.startX : st.lastX;
      st.anchorY = options?.fromStart ? st.startY : st.lastY;
      st.startPos = startPos;
      st.posScale = metrics.posScale;
      st.rotated90 = metrics.rotated90;
      st.containerWidth = metrics.containerWidth;
      st.containerHeight = metrics.containerHeight;

      const initialPos = options?.fromStart
        ? computeSubtitleDragPosition({
            startPos,
            startClientX: st.anchorX,
            startClientY: st.anchorY,
            clientX: st.lastX,
            clientY: st.lastY,
            containerWidth: st.containerWidth,
            containerHeight: st.containerHeight,
            posScale: st.posScale,
            rotated90: st.rotated90,
          })
        : startPos;
      st.latestPos = initialPos;

      closeLookupRef.current();
      setDragCueSnapshot(activeCueRef.current);
      setIsDraggingPos(true);
      setDragPosition(initialPos);

      if (typeof window !== "undefined") {
        try {
          window.getSelection()?.removeAllRanges();
        } catch {
          // Ignore selection clearing failures
        }
      }

      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        try {
          navigator.vibrate(12);
        } catch {
          // Ignore unsupported vibration
        }
      }
    },
    [cancelOrFinishLongPressDrag],
  );

  // Reset transient state when video or timeline changes
  useEffect(() => {
    cancelOrFinishLongPressDrag(false);
    setActiveCueIndex(-1);
    setAutoPausedCueId(null);
    setSpoilerRevealedCueId(null);
    setDragCueSnapshot(null);
    setLookup(null);
    hoverPausedRef.current = false;
    lastTimeRef.current = undefined;
    lastCueRef.current = null;
    lastWarmBucketRef.current = -1;
  }, [cancelOrFinishLongPressDrag, timeline?.videoKey, timeline?.trackIndex, timeline?.targetLanguage]);

  // Direct non-passive touchmove guard on `.od-cue-stack` itself (which has pointer-events: auto)
  // so iOS Safari / WKWebView registers the hit-tested subtitle box as non-fast-scrollable before touchstart.
  useEffect(() => {
    if (!cueStackEl) return;
    const lockCueStackTouchMove = (event: TouchEvent) => {
      if (longPressRef.current.mode === "touch" && longPressRef.current.phase !== "idle") {
        event.preventDefault();
      }
    };
    cueStackEl.addEventListener("touchmove", lockCueStackTouchMove, { passive: false });
    return () => cueStackEl.removeEventListener("touchmove", lockCueStackTouchMove);
  }, [cueStackEl]);

  // Native touch press-and-hold / vertical drag on `.od-cue-stack`:
  // - `.od-cue-stack` uses `touch-action: none` AND we preventDefault on touchmove from the
  //   very first move so iOS Safari / WKWebView UIScrollView NEVER hijacks subtitle drags into feed scrolling.
  // - Quick taps (<10px, <220ms) still trigger normal `click` for word lookup / spoiler reveal.
  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) return;

    const onOverlayTouchMove = (event: TouchEvent) => {
      if (longPressRef.current.phase !== "idle" && longPressRef.current.mode === "touch") {
        event.preventDefault();
      }
    };

    const onOverlayTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        cancelOrFinishLongPressDrag(longPressRef.current.phase === "dragging");
        return;
      }
      const targetEl =
        event.target instanceof Element
          ? event.target
          : event.target instanceof Node
            ? event.target.parentElement
            : null;
      if (!targetEl || !targetEl.closest(".od-cue-stack")) return;
      const touch = event.touches[0];
      if (!touch) return;

      event.stopPropagation();
      cancelOrFinishLongPressDrag(false);

      const st = longPressRef.current;
      const rotated90 =
        landscapeFullscreenRef.current &&
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(orientation: portrait)").matches;
      st.phase = "pending";
      st.mode = "touch";
      st.id = touch.identifier;
      st.startX = touch.clientX;
      st.startY = touch.clientY;
      st.lastX = touch.clientX;
      st.lastY = touch.clientY;
      st.rotated90 = rotated90;

      const targetNode: EventTarget = event.target ?? overlay;

      const findTrackedTouch = (list: TouchList): Touch | null => {
        for (let i = 0; i < list.length; i += 1) {
          const item = list.item(i);
          if (item && item.identifier === st.id) return item;
        }
        return null;
      };

      const onMove = (moveEv: TouchEvent) => {
        if (st.mode !== "touch") return;
        if (moveEv.touches.length > 1) {
          cancelOrFinishLongPressDrag(st.phase === "dragging");
          return;
        }
        const tracked = findTrackedTouch(moveEv.touches);
        if (!tracked) return;

        // Always prevent vertical feed scrolling for touches that originated inside the subtitle box
        moveEv.preventDefault();
        moveEv.stopPropagation();

        st.lastX = tracked.clientX;
        st.lastY = tracked.clientY;

        if (st.phase === "pending") {
          const intent = resolvePendingDragIntent({
            startX: st.startX,
            startY: st.startY,
            clientX: tracked.clientX,
            clientY: tracked.clientY,
            mode: "touch",
            rotated90: st.rotated90,
          });
          if (intent === "arm") {
            armLongPressDrag({ fromStart: true });
          } else if (intent === "cancel") {
            cancelOrFinishLongPressDrag(false);
          }
          return;
        }

        if (st.phase === "dragging") {
          const nextPos = computeSubtitleDragPosition({
            startPos: st.startPos,
            startClientX: st.anchorX,
            startClientY: st.anchorY,
            clientX: tracked.clientX,
            clientY: tracked.clientY,
            containerWidth: st.containerWidth,
            containerHeight: st.containerHeight,
            posScale: st.posScale,
            rotated90: st.rotated90,
          });
          if (nextPos !== st.latestPos) {
            st.latestPos = nextPos;
            setDragPosition(nextPos);
          }
        }
      };

      const onEnd = (endEv: TouchEvent) => {
        if (st.mode !== "touch") return;
        if (!findTrackedTouch(endEv.changedTouches)) return;
        const wasDragging = st.phase === "dragging";
        if (wasDragging) {
          endEv.preventDefault();
          endEv.stopPropagation();
        }
        cancelOrFinishLongPressDrag(wasDragging);
      };

      const onCancel = () => {
        if (st.mode !== "touch") return;
        cancelOrFinishLongPressDrag(st.phase === "dragging");
      };

      targetNode.addEventListener("touchmove", onMove as EventListener, { passive: false });
      targetNode.addEventListener("touchend", onEnd as EventListener, { passive: false });
      targetNode.addEventListener("touchcancel", onCancel as EventListener);
      st.cleanupListeners = () => {
        targetNode.removeEventListener("touchmove", onMove as EventListener);
        targetNode.removeEventListener("touchend", onEnd as EventListener);
        targetNode.removeEventListener("touchcancel", onCancel as EventListener);
      };

      st.timerId = window.setTimeout(() => armLongPressDrag(), SUBTITLE_LONG_PRESS_DELAY_MS);
    };

    overlay.addEventListener("touchstart", onOverlayTouchStart, { passive: true });
    overlay.addEventListener("touchmove", onOverlayTouchMove, { passive: false });

    return () => {
      overlay.removeEventListener("touchstart", onOverlayTouchStart);
      overlay.removeEventListener("touchmove", onOverlayTouchMove);
      cancelOrFinishLongPressDrag(false);
    };
  }, [active, armLongPressDrag, cancelOrFinishLongPressDrag, settings.enableVideoLearning]);

  // Reset spoiler tap reveal whenever cue changes
  useEffect(() => {
    if (spoilerRevealedCueId && activeCue?.id !== spoilerRevealedCueId) {
      setSpoilerRevealedCueId(null);
    }
  }, [activeCue?.id, spoilerRevealedCueId]);

  // Clear auto-pause indicator when user turns off auto-pause
  useEffect(() => {
    if (!settings.videoPauseAfterSubtitle) {
      setAutoPausedCueId(null);
    }
  }, [settings.videoPauseAfterSubtitle]);

  // Dismiss pinned lookup on outside pointerdown or Escape
  useEffect(() => {
    if (!lookup?.pinned) return;
    const onOutside = (event: PointerEvent) => {
      if (overlayRef.current && !overlayRef.current.contains(event.target as Node | null)) {
        closeLookup();
      }
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeLookup();
      }
    };
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("keydown", onEscape, true);
    return () => {
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("keydown", onEscape, true);
    };
  }, [closeLookup, lookup?.pinned]);

  // Frame-accurate rAF cue synchronization + auto-pause-after-cue (mirrors OnlyDict SubtitleOverlay.ts)
  useEffect(() => {
    const videoEl = videoRef.current;
    if (!active || !settings.enableVideoLearning || !videoEl || !timeline) {
      return;
    }

    let frameId: number | null = null;

    const tickOnce = () => {
      const shiftedTime = videoEl.currentTime + settings.videoSubtitleOffset;
      const idx = findActiveCueIndex(timeline.cues, shiftedTime);
      const cue = idx >= 0 ? (timeline.cues[idx] ?? null) : null;

      if (
        settings.videoPauseAfterSubtitle &&
        !autoPausedIdRef.current &&
        !videoEl.paused &&
        shouldAutoPauseAfterCue({
          cue: lastCueRef.current,
          currentTime: shiftedTime,
          previousTime: lastTimeRef.current,
        })
      ) {
        const endedCue = lastCueRef.current;
        if (endedCue) {
          const pauseSec = Math.max(0, endedCue.end - settings.videoSubtitleOffset);
          videoEl.currentTime = pauseSec;
          videoEl.pause();
          setAutoPausedCueId(endedCue.id);
        }
      }

      lastTimeRef.current = shiftedTime;
      if (cue) lastCueRef.current = cue;

      if (idx !== activeCueIndexRef.current) {
        activeCueIndexRef.current = idx;
        setActiveCueIndex(idx);
        onActiveCueChangeRef.current?.(cue, idx);
      }

      const warmBucket = Math.floor(Math.max(0, shiftedTime) / 8);
      if (warmBucket !== lastWarmBucketRef.current) {
        lastWarmBucketRef.current = warmBucket;
        onWarmWindowRef.current?.(shiftedTime);
      }
    };

    const scheduleFrame = () => {
      if (frameId !== null) return;
      const step = () => {
        frameId = null;
        tickOnce();
        if (!videoEl.paused) {
          frameId = window.requestAnimationFrame(step);
        }
      };
      frameId = window.requestAnimationFrame(step);
    };

    const onPlay = () => {
      setAutoPausedCueId(null);
      hoverPausedRef.current = false;
      lastTimeRef.current = undefined;
      lastCueRef.current = null;
      scheduleFrame();
    };
    const onSeeked = () => {
      lastTimeRef.current = undefined;
      lastCueRef.current = null;
      lastWarmBucketRef.current = -1;
      const shifted = videoEl.currentTime + settings.videoSubtitleOffset;
      onWarmWindowRef.current?.(shifted, { urgent: true });
      tickOnce();
      if (!videoEl.paused) scheduleFrame();
    };
    const onTimeUpdate = () => {
      if (frameId === null) tickOnce();
    };

    videoEl.addEventListener("play", onPlay);
    videoEl.addEventListener("playing", scheduleFrame);
    videoEl.addEventListener("seeked", onSeeked);
    videoEl.addEventListener("timeupdate", onTimeUpdate);

    tickOnce();
    if (!videoEl.paused) scheduleFrame();

    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      videoEl.removeEventListener("play", onPlay);
      videoEl.removeEventListener("playing", scheduleFrame);
      videoEl.removeEventListener("seeked", onSeeked);
      videoEl.removeEventListener("timeupdate", onTimeUpdate);
    };
  }, [
    active,
    settings.enableVideoLearning,
    settings.videoPauseAfterSubtitle,
    settings.videoSubtitleOffset,
    timeline,
    videoRef,
  ]);

  const seekToCueIndex = useCallback(
    (index: number) => {
      const videoEl = videoRef.current;
      const target = cues[index];
      if (!videoEl || !target) return;
      setAutoPausedCueId(null);
      hoverPausedRef.current = false;
      lastTimeRef.current = undefined;
      lastCueRef.current = null;
      const prevSec = videoEl.currentTime;
      const targetSec = Math.max(0, target.start - settings.videoSubtitleOffset);
      videoEl.currentTime = targetSec;
      onSubtitleInteraction?.(targetSec <= prevSec + 0.25 ? "seek_back" : "seek_forward");
      void videoEl.play().catch(() => {});
    },
    [cues, onSubtitleInteraction, settings.videoSubtitleOffset, videoRef],
  );

  const getControlCueIndex = useCallback(() => {
    const videoEl = videoRef.current;
    if (!videoEl || cues.length === 0) return -1;
    return getSubtitleCueIndexAtTime(cues, videoEl.currentTime + settings.videoSubtitleOffset);
  }, [cues, settings.videoSubtitleOffset, videoRef]);

  const handleDragPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button > 0) return;
    event.preventDefault();
    event.stopPropagation();
    const btn = event.currentTarget;
    const container = overlayRef.current;
    if (!container) return;
    try {
      btn.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events
    }

    const metrics = readDragMetrics(container, landscapeFullscreen);
    const startX = event.clientX;
    const startY = event.clientY;
    const startPos = effectivePosition;
    let latestPos = startPos;
    setDragCueSnapshot(activeCue);
    setIsDraggingPos(true);

    const onMove = (moveEv: PointerEvent) => {
      latestPos = computeSubtitleDragPosition({
        startPos,
        startClientX: startX,
        startClientY: startY,
        clientX: moveEv.clientX,
        clientY: moveEv.clientY,
        containerWidth: metrics.containerWidth,
        containerHeight: metrics.containerHeight,
        posScale: metrics.posScale,
        rotated90: metrics.rotated90,
      });
      setDragPosition(latestPos);
    };

    const onEnd = () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onEnd, true);
      window.removeEventListener("pointercancel", onEnd, true);
      btn.removeEventListener("lostpointercapture", onEnd);
      if (btn.hasPointerCapture(event.pointerId)) {
        try {
          btn.releasePointerCapture(event.pointerId);
        } catch {
          // Ignore
        }
      }
      setIsDraggingPos(false);
      setDragPosition(null);
      setDragCueSnapshot(null);
      if (latestPos !== startPos) {
        onUpdateSettings({ videoSubtitlePosition: latestPos });
      }
    };

    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onEnd, true);
    window.addEventListener("pointercancel", onEnd, true);
    btn.addEventListener("lostpointercapture", onEnd);
  };

  const handleCueStackPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    // Touch pointers are handled via native touch events so iOS WebKit scroll locking is reliable
    if (event.pointerType === "touch" || event.button > 0) return;
    cancelOrFinishLongPressDrag(false);

    const st = longPressRef.current;
    const rotated90 =
      landscapeFullscreenRef.current &&
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(orientation: portrait)").matches;
    st.phase = "pending";
    st.mode = "pointer";
    st.id = event.pointerId;
    st.startX = event.clientX;
    st.startY = event.clientY;
    st.lastX = event.clientX;
    st.lastY = event.clientY;
    st.rotated90 = rotated90;

    const onMove = (moveEv: PointerEvent) => {
      if (st.mode !== "pointer" || moveEv.pointerId !== st.id) return;
      st.lastX = moveEv.clientX;
      st.lastY = moveEv.clientY;

      if (st.phase === "pending") {
        const intent = resolvePendingDragIntent({
          startX: st.startX,
          startY: st.startY,
          clientX: moveEv.clientX,
          clientY: moveEv.clientY,
          mode: "pointer",
          rotated90: st.rotated90,
        });
        if (intent === "arm") {
          moveEv.preventDefault();
          armLongPressDrag({ fromStart: true });
        } else if (intent === "cancel") {
          cancelOrFinishLongPressDrag(false);
        }
        return;
      }

      if (st.phase === "dragging") {
        moveEv.preventDefault();
        const nextPos = computeSubtitleDragPosition({
          startPos: st.startPos,
          startClientX: st.anchorX,
          startClientY: st.anchorY,
          clientX: moveEv.clientX,
          clientY: moveEv.clientY,
          containerWidth: st.containerWidth,
          containerHeight: st.containerHeight,
          posScale: st.posScale,
          rotated90: st.rotated90,
        });
        if (nextPos !== st.latestPos) {
          st.latestPos = nextPos;
          setDragPosition(nextPos);
        }
      }
    };

    const onUp = (upEv: PointerEvent) => {
      if (st.mode !== "pointer" || upEv.pointerId !== st.id) return;
      cancelOrFinishLongPressDrag(st.phase === "dragging");
    };

    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
    st.cleanupListeners = () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
    };

    st.timerId = window.setTimeout(() => armLongPressDrag(), SUBTITLE_LONG_PRESS_DELAY_MS);
  };

  const triggerTokenLookup = useCallback(
    (wordText: string, cue: SubtitleCue, pinned: boolean) => {
      if (!settings.videoShowMiniDictionary && !pinned) return;
      onSubtitleInteraction?.("lookup");
      clearHoverCloseTimer();
      const sourceLang = timeline?.sourceLanguage || "auto";

      // Direction B (0ms instant): Read pre-aligned contextual gloss straight from the subtitle cue
      const cueGloss = findCueWordGloss(cue, wordText);
      if (cueGloss) {
        lookupReqVersionRef.current += 1;
        setLookup({
          text: wordText,
          cueId: cue.id,
          cueText: cue.text,
          cueTranslation: cue.translation,
          sourceLang,
          pinned,
          loading: false,
          result: {
            text: wordText,
            translation: cueGloss.meaning,
            pronunciation: cueGloss.pronunciation ?? null,
            detectedSourceLang: sourceLang === "auto" ? null : sourceLang,
            provider: "subtitle_align",
            matchedTranslationSpan: cueGloss.match ?? null,
            sourcePhrase: cueGloss.phrase ?? null,
            matchSource: "subtitle_context",
          },
        });
        return;
      }

      const cacheKey = `${sourceLang}:${targetLang}:${wordText.toLowerCase()}:${cue.text}:${cue.translation ?? ""}`;
      const cached = tokenLookupCache.get(cacheKey);
      if (cached) {
        lookupReqVersionRef.current += 1;
        setLookup({
          text: wordText,
          cueId: cue.id,
          cueText: cue.text,
          cueTranslation: cue.translation,
          sourceLang,
          pinned,
          loading: false,
          result: cached,
        });
        return;
      }

      const reqVer = ++lookupReqVersionRef.current;
      setLookup({
        text: wordText,
        cueId: cue.id,
        cueText: cue.text,
        cueTranslation: cue.translation,
        sourceLang,
        pinned,
        loading: true,
        result: null,
      });

      api
        .lookupSubtitleToken({
          text: wordText,
          context: cue.text,
          cueTranslation: cue.translation,
          sourceLang,
          targetLang,
        })
        .then((res) => {
          tokenLookupCache.set(cacheKey, res);
          if (lookupReqVersionRef.current !== reqVer) return;
          setLookup((prev) =>
            prev
              ? { ...prev, loading: false, result: res, error: undefined }
              : null,
          );
        })
        .catch(() => {
          if (lookupReqVersionRef.current !== reqVer) return;
          setLookup((prev) =>
            prev ? { ...prev, loading: false, error: "Chưa tra được từ này." } : null,
          );
        });
    },
    [
      clearHoverCloseTimer,
      onSubtitleInteraction,
      settings.videoShowMiniDictionary,
      targetLang,
      timeline?.sourceLanguage,
    ],
  );

  // If background cue alignment finishes while a lookup spinner is showing, resolve immediately
  useEffect(() => {
    if (!lookup?.loading || !activeCue || lookup.cueId !== activeCue.id) return;
    const gloss = findCueWordGloss(activeCue, lookup.text);
    if (!gloss) return;
    lookupReqVersionRef.current += 1;
    const sourceLang = timeline?.sourceLanguage || "auto";
    setLookup((prev) =>
      prev && prev.loading && prev.cueId === activeCue.id
        ? {
            ...prev,
            loading: false,
            error: undefined,
            result: {
              text: prev.text,
              translation: gloss.meaning,
              pronunciation: gloss.pronunciation ?? null,
              detectedSourceLang: sourceLang === "auto" ? null : sourceLang,
              provider: "subtitle_align",
              matchedTranslationSpan: gloss.match ?? null,
              sourcePhrase: gloss.phrase ?? null,
              matchSource: "subtitle_context",
            },
          }
        : prev,
    );
  }, [activeCue, lookup?.cueId, lookup?.loading, lookup?.text, timeline?.sourceLanguage]);

  const scheduleHoverLookupClose = useCallback(() => {
    clearHoverCloseTimer();
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setLookup((prev) => (prev && !prev.pinned ? null : prev));
    }, 140);
  }, [clearHoverCloseTimer]);

  const displayCue = activeCue ?? (isDraggingPos ? dragCueSnapshot : null);

  const tokens = useMemo(() => {
    if (!displayCue) return [];
    return tokenizeSubtitle(displayCue, timeline?.sourceLanguage);
  }, [displayCue, timeline?.sourceLanguage]);

  if (!active || !settings.enableVideoLearning) return null;

  const cuePronunciation = displayCue?.sourceTransliteration?.trim() || "";
  const cueTranslation = displayCue?.translation?.trim() || "";
  const showPronunciation = settings.videoShowPronunciation && Boolean(cuePronunciation);
  const showOriginal = settings.videoShowOriginal && Boolean(displayCue?.text);
  const showTranslation = settings.videoShowTranslation && Boolean(cueTranslation);
  const hasVisibleLines = showPronunciation || showOriginal || showTranslation;

  const isSpoilerHidden =
    settings.videoSpoilSub && Boolean(displayCue) && spoilerRevealedCueId !== displayCue?.id;
  const lineBg = resolveSubtitleLineBackground(settings.videoSubtitleBackgroundOpacity);
  const isNoBg = lineBg === "transparent";

  const currentControlIdx = getControlCueIndex();
  const canPrev = currentControlIdx > 0;
  const canRepeat = currentControlIdx >= 0;
  const canNext = currentControlIdx >= 0 && currentControlIdx < cues.length - 1;
  const autoPauseState = autoPausedCueId
    ? "paused"
    : settings.videoPauseAfterSubtitle
      ? "enabled"
      : "disabled";

  const overlayStyle = {
    "--od-pos-pct": `${effectivePosition}%`,
    "--od-font-size": `${settings.videoSubtitleFontSize}px`,
    "--od-line-bg": lineBg,
  } as CSSProperties;

  return (
    <div
      ref={overlayRef}
      className={[
        "od-subtitle-overlay",
        cleanView ? "is-clean-view" : "",
        landscapeFullscreen ? "is-landscape-fs" : "",
        isNoBg ? "is-no-bg" : "",
        isDraggingPos ? "is-moving" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      style={overlayStyle}
      aria-live="off"
    >
      {/* Desktop Edge Controls (left/right rails — exact OnlyDict SubtitleOverlay.ts layout) */}
      {settings.videoShowSubtitleControls && cues.length > 0 && (
        <div
          className={`od-edge-controls ${isDraggingPos ? "is-moving" : ""}`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          <div className="od-control-rail od-control-rail-left">
            <button
              type="button"
              className="od-control-btn"
              disabled={!canPrev}
              aria-label="Quay lại câu phụ đề trước"
              title="Câu trước"
              onClick={() => seekToCueIndex(Math.max(0, getControlCueIndex() - 1))}
            >
              <ChevronsLeft size={21} />
            </button>
            <button
              type="button"
              className="od-control-btn"
              disabled={!canRepeat}
              aria-label="Tua lại câu phụ đề hiện tại"
              title="Nghe lại câu này"
              onClick={() => seekToCueIndex(getControlCueIndex())}
            >
              <RotateCcw size={19} />
            </button>
            <button
              type="button"
              className="od-control-btn"
              disabled={!canNext}
              aria-label="Chuyển tới câu phụ đề sau"
              title="Câu tiếp"
              onClick={() => seekToCueIndex(Math.min(cues.length - 1, getControlCueIndex() + 1))}
            >
              <ChevronsRight size={21} />
            </button>
          </div>

          <div className="od-control-rail od-control-rail-right">
            <button
              type="button"
              className="od-control-btn od-move-btn"
              aria-label="Kéo lên hoặc xuống để di chuyển phụ đề"
              title="Kéo lên/xuống đổi vị trí phụ đề"
              onPointerDown={handleDragPointerDown}
            >
              <MoveVertical size={20} />
            </button>
            <button
              type="button"
              className="od-control-btn od-auto-pause-btn"
              data-state={autoPauseState}
              aria-pressed={settings.videoPauseAfterSubtitle}
              aria-label={
                settings.videoPauseAfterSubtitle
                  ? "Tắt tự động dừng sau mỗi câu phụ đề"
                  : "Bật tự động dừng sau mỗi câu phụ đề"
              }
              title={
                settings.videoPauseAfterSubtitle
                  ? "Đang bật: Tự dừng sau mỗi câu"
                  : "Tự dừng sau mỗi câu phụ đề"
              }
              onClick={() => {
                setAutoPausedCueId(null);
                onUpdateSettings({
                  videoPauseAfterSubtitle: !settings.videoPauseAfterSubtitle,
                });
              }}
            >
              <svg viewBox="0 0 40 24" aria-hidden="true">
                <rect
                  className="od-switch-track"
                  x="3"
                  y="3"
                  width="34"
                  height="18"
                  rx="9"
                />
                <circle
                  className="od-switch-thumb"
                  cx={settings.videoPauseAfterSubtitle ? 28 : 12}
                  cy="12"
                  r="7"
                />
              </svg>
            </button>
          </div>
        </div>
      )}

      {/* Cue Layer (Pronunciation -> Original -> Translation + Lookup Popover + Drag Position Pill) */}
      <div className="od-cue-layer">
        {isDraggingPos && (
          <div className="od-drag-pos-badge" aria-live="polite">
            <MoveVertical size={13} aria-hidden="true" />
            <span>Kéo lên/xuống · {Math.round(effectivePosition)}%</span>
          </div>
        )}

        {lookup && !isDraggingPos && (
          <SubtitleLookupPopover
            lookup={lookup}
            onClose={closeLookup}
            onPointerEnter={clearHoverCloseTimer}
            onPointerLeave={() => {
              if (!lookup.pinned) scheduleHoverLookupClose();
            }}
          />
        )}

        {loading && !timeline && (
          <div className="od-video-line od-video-status">Đang tải phụ đề…</div>
        )}

        {!loading && !timeline && error && onRetry && (
          <button
            type="button"
            className="od-video-line od-video-status od-video-retry-btn"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onRetry();
            }}
          >
            <RotateCcw size={12} />
            <span>Tải phụ đề chậm · Chạm để thử lại</span>
          </button>
        )}

        {hasVisibleLines && displayCue && (
          <div
            ref={setCueStackEl}
            className={[
              "od-cue-stack",
              isDraggingPos ? "is-dragging" : "",
              settings.videoSpoilSub ? "od-spoiler-active" : "",
              isSpoilerHidden ? "is-spoiler-masked" : "is-spoiler-revealed",
            ]
              .filter(Boolean)
              .join(" ")}
            tabIndex={settings.videoSpoilSub ? 0 : undefined}
            onPointerDown={handleCueStackPointerDown}
            onContextMenu={(event) => {
              if (
                longPressRef.current.phase !== "idle" ||
                (typeof window !== "undefined" &&
                  window.matchMedia("(max-width: 650px)").matches)
              ) {
                event.preventDefault();
              }
            }}
            onClick={(event) => {
              event.stopPropagation();
              if (shouldSuppressClick()) {
                event.preventDefault();
                return;
              }
              if (isSpoilerHidden) {
                setSpoilerRevealedCueId(displayCue.id);
                return;
              }
              if (settings.videoPauseOnClick) {
                const el = videoRef.current;
                if (el && !el.paused) {
                  hoverPausedRef.current = false;
                  el.pause();
                }
              }
            }}
          >
            {showPronunciation && (
              <p className="od-video-line od-video-pronunciation">
                <span className="od-spoil-content">{cuePronunciation}</span>
              </p>
            )}

            {showOriginal && (
              <p
                className="od-video-line od-video-original"
                onPointerEnter={(event) => {
                  if (event.pointerType !== "mouse" || isDraggingPos) return;
                  if (settings.videoPauseOnHover) {
                    const el = videoRef.current;
                    if (el && !el.paused && !el.ended) {
                      el.pause();
                      hoverPausedRef.current = true;
                    }
                  }
                }}
                onPointerLeave={(event) => {
                  if (event.pointerType !== "mouse") return;
                  if (!lookup?.pinned) scheduleHoverLookupClose();
                  if (!lookup?.pinned) resumeHoverPauseIfOwned();
                }}
              >
                <span className="od-spoil-content">
                  {(() => {
                    const nodes: React.ReactNode[] = [];
                    let cursor = 0;
                    tokens.forEach((tok) => {
                      if (tok.startChar > cursor) {
                        nodes.push(displayCue.text.slice(cursor, tok.startChar));
                      }
                      const isLookupCue = lookup?.cueId === displayCue.id;
                      const isLookupActive =
                        isLookupCue &&
                        lookup?.text.toLowerCase() === tok.text.toLowerCase();
                      const isPhrasePeer =
                        isLookupCue &&
                        !isLookupActive &&
                        isTokenInSourcePhrase(tok.text, lookup?.result?.sourcePhrase);
                      nodes.push(
                        <button
                          key={tok.id}
                          type="button"
                          className={[
                            "od-video-token",
                            isLookupActive ? "is-lookup-active" : "",
                            isPhrasePeer ? "is-phrase-peer" : "",
                          ]
                            .filter(Boolean)
                            .join(" ")}
                          onPointerEnter={(ev) => {
                            if (ev.pointerType !== "mouse" || isDraggingPos) return;
                            if (!settings.videoShowMiniDictionary || lookup?.pinned) return;
                            if (isSpoilerHidden) return;
                            triggerTokenLookup(tok.text, displayCue, false);
                          }}
                          onPointerLeave={(ev) => {
                            if (ev.pointerType !== "mouse") return;
                            if (!lookup?.pinned) scheduleHoverLookupClose();
                          }}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            if (shouldSuppressClick()) {
                              ev.preventDefault();
                              return;
                            }
                            if (isSpoilerHidden) {
                              setSpoilerRevealedCueId(displayCue.id);
                              return;
                            }
                            if (settings.videoPauseOnClick) {
                              const el = videoRef.current;
                              if (el && !el.paused) {
                                hoverPausedRef.current = false;
                                el.pause();
                              }
                            }
                            triggerTokenLookup(tok.text, displayCue, true);
                          }}
                        >
                          {tok.text}
                        </button>,
                      );
                      cursor = tok.endChar;
                    });
                    if (cursor < displayCue.text.length) {
                      const trailing = displayCue.text.slice(cursor).trimEnd();
                      if (trailing) nodes.push(trailing);
                    }
                    return nodes;
                  })()}
                </span>
              </p>
            )}

            {showTranslation && (
              <p className="od-video-line od-video-translation">
                <span className="od-spoil-content">
                  {splitTextWithHighlight(
                    cueTranslation,
                    lookup?.cueId === displayCue.id
                      ? lookup.result?.matchedTranslationSpan
                      : null,
                  ).map((seg, idx) =>
                    seg.highlighted ? (
                      <mark key={idx} className="od-translation-highlight">
                        {seg.text}
                      </mark>
                    ) : (
                      <span key={idx}>{seg.text}</span>
                    ),
                  )}
                </span>
              </p>
            )}

            {!showTranslation && translating && settings.videoShowTranslation && (
              <p className="od-video-line od-video-status">Đang dịch phụ đề…</p>
            )}

            {isSpoilerHidden && (
              <span className="od-spoiler-touch-hint" aria-hidden="true">
                <Eye size={12} /> Chạm để hiện phụ đề
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
