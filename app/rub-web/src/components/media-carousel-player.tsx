import {
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Ellipsis,
  Maximize,
  Minimize,
  Music,
  Pause,
  Play,
  VolumeX,
} from "lucide-react";
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type {
  SystemVolumeSource,
  WarehouseVideo,
  WatchExitDirection,
  WatchMicroSignals,
} from "../../shared/contracts";
import { isDocumentFullscreen } from "../lib/feed-scroller";
import {
  exceededMobileLongPressSlop,
  isInteractiveLongPressTarget,
  isLongPressEligibleNow,
  MOBILE_SETTINGS_LONG_PRESS_MS,
  triggerMobileHaptic,
} from "../lib/mobile-long-press";
import type { SlidePreloadMode } from "../lib/preload";
import { useMediaSession } from "../lib/use-media-session";
import { type HardwareVolumeChangeEvent, toPerceptualGain } from "../lib/use-system-volume";
import { CarouselSlideView } from "./carousel-slide-view";
import { MobilePlaybackSheet } from "./mobile-playback-sheet";
import type { SlideNavigationTracker, WatchTelemetryPayload } from "./video-player";
import { VolumeControl } from "./volume-control";

const STILL_SLIDE_DURATION_MS = 3800;
const HOLD_LIVE_DELAY_MS = 260;

export function MediaCarouselPlayer({
  video,
  active,
  slideIndex: feedSlideIndex = 0,
  preloadMode,
  muted,
  onMutedChange,
  volume = 1,
  onVolumeChange,
  systemVolumeSynced = false,
  systemVolumeSource = "browser",
  hardwareVolumeOnly = false,
  canConnectLocalBridge = false,
  onConnectLocalBridge,
  externalVolumeChange = null,
  autoNext,
  onAutoNextChange,
  progressTarget,
  onPrev,
  onNext,
  onReady,
  onPlayableChange,
  onDispose,
  onWatchCommit,
  navigationTracker,
  onIntrinsicSize,
  cleanView,
  onCleanViewChange,
  onDetails,
  onOpenCreator,
  getFullscreenTarget,
}: {
  video: WarehouseVideo;
  active: boolean;
  slideIndex?: number;
  preloadMode: Exclude<SlidePreloadMode, "none">;
  muted: boolean;
  onMutedChange: (muted: boolean) => void;
  volume?: number;
  onVolumeChange?: (volume: number, immediate?: boolean) => void;
  systemVolumeSynced?: boolean;
  systemVolumeSource?: SystemVolumeSource;
  hardwareVolumeOnly?: boolean;
  canConnectLocalBridge?: boolean;
  onConnectLocalBridge?: () => void;
  externalVolumeChange?: HardwareVolumeChangeEvent | null;
  autoNext: boolean;
  onAutoNextChange: (autoNext: boolean) => void;
  progressTarget: HTMLElement | null;
  onPrev?: () => void;
  onNext?: () => void;
  onReady?: () => void;
  onPlayableChange?: (playable: boolean) => void;
  onDispose?: () => void;
  onWatchCommit?: (payload: WatchTelemetryPayload) => void;
  navigationTracker?: SlideNavigationTracker;
  onIntrinsicSize?: (width: number, height: number) => void;
  cleanView: boolean;
  onCleanViewChange: (value: boolean) => void;
  onDetails?: () => void;
  onOpenCreator?: () => void;
  getFullscreenTarget: () => HTMLElement | null;
}) {
  const slides = video.slides;
  const slideCount = slides.length;
  const isCarousel = slideCount > 1;
  const hasBackgroundAudio = Boolean(video.audioUrl);
  const hasAnyAudio = hasBackgroundAudio || video.hasLivePhoto;

  const [slideIndex, setSlideIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(true);
  const [autoSlide, setAutoSlide] = useState(true);
  const [liveMotionEnabled, setLiveMotionEnabled] = useState(true);
  const [holdLive, setHoldLive] = useState(false);
  const [segmentProgress, setSegmentProgress] = useState(0);
  const [dragOffsetPx, setDragOffsetPx] = useState(0);
  const [creatorPullPx, setCreatorPullPx] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [fullscreen, setFullscreen] = useState(() => isDocumentFullscreen());
  const [mobileSettingsOpen, setMobileSettingsOpen] = useState(false);
  const [viewError, setViewError] = useState("");
  const [audioStatus, setAudioStatus] = useState<"idle" | "playing" | "blocked" | "error">("idle");

  const stageRef = useRef<HTMLDivElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const optionsMenuRef = useRef<HTMLDetailsElement>(null);
  const readyNotifiedRef = useRef(false);
  const playableNotifiedRef = useRef(false);
  const onPlayableChangeRef = useRef(onPlayableChange);
  onPlayableChangeRef.current = onPlayableChange;
  const holdTimerRef = useRef<number | null>(null);
  const settingsHoldTriggeredRef = useRef(false);
  const suppressClickRef = useRef(false);
  const suppressClickUntilRef = useRef(0);
  const onDisposeRef = useRef(onDispose);
  onDisposeRef.current = onDispose;
  const onWatchCommitRef = useRef(onWatchCommit);
  onWatchCommitRef.current = onWatchCommit;
  const navigationTrackerRef = useRef(navigationTracker);
  navigationTrackerRef.current = navigationTracker;
  const feedSlideIndexRef = useRef(feedSlideIndex);
  feedSlideIndexRef.current = feedSlideIndex;
  const volumeDragStartRef = useRef<number | null>(null);
  const autoplayBlocked = audioStatus === "blocked" && !muted;
  const displayedVolume = muted
    ? 0
    : hardwareVolumeOnly
      ? 1
      : Math.max(0, Math.min(1, volume));
  const mediaGain = systemVolumeSynced || hardwareVolumeOnly ? 1 : toPerceptualGain(volume);
  const effectiveVolumeRef = useRef(displayedVolume);
  effectiveVolumeRef.current = displayedVolume;
  const lastExternalSeqRef = useRef(externalVolumeChange?.seq ?? 0);
  const prevSyncedRef = useRef(systemVolumeSynced);

  const dragStateRef = useRef<{
    pointerId: number | null;
    startX: number;
    startY: number;
    startTime: number;
    axis: "none" | "horizontal" | "vertical";
    moved: boolean;
  }>({
    pointerId: null,
    startX: 0,
    startY: 0,
    startTime: 0,
    axis: "none",
    moved: false,
  });

  const estimatedDurationSec = Math.max(
    6,
    video.durationSec ?? (isCarousel ? slideCount * 3.5 : video.hasLivePhoto ? 5 : 6),
  );
  const watchStatsRef = useRef({
    activeSinceMs: 0,
    watchedSec: 0,
    visitedIndices: new Set<number>([0]),
    replays: 0,
    pauseCount: 0,
    pauseSec: 0,
    pausedAtMs: 0,
    carouselSwipes: 0,
    livePhotoHolds: 0,
    unmuteCount: 0,
    muteCount: 0,
    volumeUpCount: 0,
    volumeDownCount: 0,
    initialVolume: muted ? 0 : volume,
    currentVolume: muted ? 0 : volume,
    returnedFromNext: false,
    fullscreenEntered: false,
    committed: false,
  });

  const currentSlide = slides[slideIndex] ?? slides[0];
  const currentIsLive = Boolean(currentSlide?.videoUrl);
  const effectiveLivePlaying =
    active && currentIsLive && (holdLive || (liveMotionEnabled && isPlaying));
  const shouldAutoAdvanceStill =
    active && isCarousel && autoSlide && isPlaying && !currentIsLive && !isDragging;

  const notifyReady = useCallback(() => {
    if (!readyNotifiedRef.current) {
      readyNotifiedRef.current = true;
      onReady?.();
    }
  }, [onReady]);

  const notifyPlayableReady = useCallback(() => {
    notifyReady();
    if (!playableNotifiedRef.current) {
      playableNotifiedRef.current = true;
      onPlayableChangeRef.current?.(true);
    }
  }, [notifyReady]);

  const closeOptions = () => {
    if (optionsMenuRef.current?.open) optionsMenuRef.current.open = false;
  };

  const flushWatchTelemetry = useCallback(
    (isBeacon = false) => {
      const stats = watchStatsRef.current;
      if (stats.committed) return;
      const now = performance.now();
      if (stats.pausedAtMs > 0) {
        stats.pauseSec += Math.min(45, Math.max(0, (now - stats.pausedAtMs) / 1000));
        stats.pausedAtMs = 0;
      }
      let totalSec = stats.watchedSec;
      if (stats.activeSinceMs > 0) {
        totalSec += Math.max(0, (now - stats.activeSinceMs) / 1000);
        stats.activeSinceMs = 0;
      }
      stats.watchedSec = totalSec;
      const hasAnyMicro = Boolean(
        stats.pauseCount > 0 ||
          stats.carouselSwipes > 0 ||
          stats.livePhotoHolds > 0 ||
          stats.unmuteCount > 0 ||
          stats.muteCount > 0 ||
          stats.volumeUpCount > 0 ||
          stats.volumeDownCount > 0 ||
          stats.returnedFromNext ||
          stats.fullscreenEntered,
      );
      if (totalSec < 0.25 && stats.visitedIndices.size <= 1 && !hasAnyMicro) return;
      stats.committed = true;

      const slideCoverage = slideCount > 0 ? stats.visitedIndices.size / slideCount : 0;
      const timeCoverage = Math.min(1, totalSec / estimatedDurationSec);
      const maxProgress = Math.min(1, Math.max(slideCoverage, timeCoverage));
      const exitDirection: WatchExitDirection = isBeacon
        ? "exit"
        : (navigationTrackerRef.current?.getExitDirection(feedSlideIndexRef.current) ?? "exit");
      const volumeDelta = Number((stats.currentVolume - stats.initialVolume).toFixed(2));
      const signals: WatchMicroSignals = {
        dwellSec: Number(Math.min(totalSec, 3600).toFixed(2)),
        exitDirection,
        ...(stats.pauseCount > 0 ? { pauseCount: stats.pauseCount } : {}),
        ...(stats.pauseSec >= 0.2 ? { pauseSec: Number(Math.min(stats.pauseSec, 1800).toFixed(2)) } : {}),
        ...(stats.carouselSwipes > 0 ? { carouselSwipes: stats.carouselSwipes } : {}),
        ...(stats.livePhotoHolds > 0 ? { livePhotoHolds: stats.livePhotoHolds } : {}),
        ...(stats.unmuteCount > 0 ? { unmuteCount: stats.unmuteCount } : {}),
        ...(stats.muteCount > 0 ? { muteCount: stats.muteCount } : {}),
        ...(stats.volumeUpCount > 0 ? { volumeUpCount: stats.volumeUpCount } : {}),
        ...(stats.volumeDownCount > 0 ? { volumeDownCount: stats.volumeDownCount } : {}),
        ...(Math.abs(volumeDelta) >= 0.02 ? { volumeDelta } : {}),
        ...(stats.returnedFromNext ? { returnedFromNext: true } : {}),
        ...(stats.fullscreenEntered ? { fullscreenEntered: true } : {}),
      };

      onWatchCommitRef.current?.({
        decisionId: video.decisionId,
        videoKey: video.key,
        watchSec: Number(Math.min(totalSec, 3600).toFixed(2)),
        durationSec: Number(estimatedDurationSec.toFixed(2)),
        maxProgress: Number(maxProgress.toFixed(3)),
        replays: stats.replays,
        signals,
        isBeacon,
      });
    },
    [estimatedDurationSec, slideCount, video.key, video.decisionId],
  );

  // Reset per-post state when key changes
  useEffect(() => {
    setSlideIndex(0);
    setIsPlaying(true);
    setAutoSlide(true);
    setLiveMotionEnabled(true);
    setHoldLive(false);
    setSegmentProgress(0);
    setDragOffsetPx(0);
    setCreatorPullPx(0);
    setIsDragging(false);
    setAudioStatus("idle");
    readyNotifiedRef.current = false;
    playableNotifiedRef.current = false;
    watchStatsRef.current = {
      activeSinceMs: 0,
      watchedSec: 0,
      visitedIndices: new Set<number>([0]),
      replays: 0,
      pauseCount: 0,
      pauseSec: 0,
      pausedAtMs: 0,
      carouselSwipes: 0,
      livePhotoHolds: 0,
      unmuteCount: 0,
      muteCount: 0,
      volumeUpCount: 0,
      volumeDownCount: 0,
      initialVolume: effectiveVolumeRef.current,
      currentVolume: effectiveVolumeRef.current,
      returnedFromNext: false,
      fullscreenEntered: false,
      committed: false,
    };
  }, [video.key]);

  // Safety ready signal so vertical lookahead preloading never stalls
  useEffect(() => {
    if (slideCount === 0) {
      notifyPlayableReady();
      return;
    }
    const timer = window.setTimeout(() => notifyReady(), 450);
    return () => window.clearTimeout(timer);
  }, [notifyPlayableReady, notifyReady, slideCount, video.key]);

  // Dispose & flush telemetry on unmount
  useEffect(() => {
    return () => {
      flushWatchTelemetry(true);
      onDisposeRef.current?.();
      if (holdTimerRef.current !== null) {
        window.clearTimeout(holdTimerRef.current);
      }
    };
  }, [flushWatchTelemetry]);

  // Track active watch window & pagehide beacon
  useEffect(() => {
    if (active) {
      const returnedFromNext = Boolean(
        navigationTrackerRef.current?.wasEnteredFromNext(feedSlideIndexRef.current),
      );
      watchStatsRef.current = {
        activeSinceMs: document.visibilityState === "visible" ? performance.now() : 0,
        watchedSec: 0,
        visitedIndices: new Set<number>([slideIndex]),
        replays: 0,
        pauseCount: 0,
        pauseSec: 0,
        pausedAtMs: 0,
        carouselSwipes: 0,
        livePhotoHolds: 0,
        unmuteCount: 0,
        muteCount: 0,
        volumeUpCount: 0,
        volumeDownCount: 0,
        initialVolume: effectiveVolumeRef.current,
        currentVolume: effectiveVolumeRef.current,
        returnedFromNext,
        fullscreenEntered: false,
        committed: false,
      };
      const onPageHide = () => flushWatchTelemetry(true);
      const onVisChange = () => {
        const st = watchStatsRef.current;
        if (document.visibilityState === "hidden") {
          if (st.activeSinceMs > 0) {
            st.watchedSec += Math.max(0, (performance.now() - st.activeSinceMs) / 1000);
            st.activeSinceMs = 0;
          }
          if (st.pausedAtMs > 0) {
            st.pauseSec += Math.min(45, Math.max(0, (performance.now() - st.pausedAtMs) / 1000));
            st.pausedAtMs = 0;
          }
        } else if (document.visibilityState === "visible" && !st.committed) {
          st.activeSinceMs = performance.now();
        }
      };
      window.addEventListener("pagehide", onPageHide);
      document.addEventListener("visibilitychange", onVisChange);
      return () => {
        window.removeEventListener("pagehide", onPageHide);
        document.removeEventListener("visibilitychange", onVisChange);
        flushWatchTelemetry(false);
      };
    }
    setHoldLive(false);
    setMobileSettingsOpen(false);
    setDragOffsetPx(0);
    setCreatorPullPx(0);
    setIsDragging(false);
    closeOptions();
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, flushWatchTelemetry]);

  // Track visited slides and update card dimensions for active slide
  useEffect(() => {
    if (!active) return;
    watchStatsRef.current.visitedIndices.add(slideIndex);
    if (currentSlide?.width && currentSlide?.height) {
      onIntrinsicSize?.(currentSlide.width, currentSlide.height);
    }
  }, [active, currentSlide?.height, currentSlide?.width, onIntrinsicSize, slideIndex]);

  // Preload neighboring slide images inside carousel for instant swiping
  useEffect(() => {
    if (preloadMode === "metadata" || slideCount <= 1) return;
    const targets = [slideIndex - 1, slideIndex + 1, slideIndex + 2];
    for (const idx of targets) {
      const url = slides[idx]?.imageUrl;
      if (!url) continue;
      const img = new Image();
      img.decoding = "async";
      img.src = url;
    }
  }, [preloadMode, slideCount, slideIndex, slides]);

  // Re-anchor initialVolume baseline once when host macOS volume finishes hydrating
  useEffect(() => {
    const wasSynced = prevSyncedRef.current;
    prevSyncedRef.current = systemVolumeSynced;
    if (!wasSynced && systemVolumeSynced && active) {
      const st = watchStatsRef.current;
      if (
        st.volumeUpCount === 0 &&
        st.volumeDownCount === 0 &&
        st.muteCount === 0 &&
        st.unmuteCount === 0
      ) {
        const eff = muted || audioStatus === "blocked" ? 0 : Math.max(0, Math.min(1, volume));
        st.initialVolume = eff;
        st.currentVolume = eff;
      }
    }
  }, [active, audioStatus, muted, systemVolumeSynced, volume]);

  // Attribute host macOS hardware volume keys (F10/F11/F12) & Control Center changes to the active slide
  useEffect(() => {
    if (!externalVolumeChange) return;
    if (!active) {
      lastExternalSeqRef.current = externalVolumeChange.seq;
      return;
    }
    if (externalVolumeChange.seq === lastExternalSeqRef.current) return;
    lastExternalSeqRef.current = externalVolumeChange.seq;
    const st = watchStatsRef.current;
    st.currentVolume = externalVolumeChange.nextEffective;
    if (
      (!externalVolumeChange.prevMuted && externalVolumeChange.nextMuted) ||
      (externalVolumeChange.prevEffective > 0.005 && externalVolumeChange.nextEffective <= 0.005)
    ) {
      st.muteCount += 1;
    } else if (
      (externalVolumeChange.prevMuted && !externalVolumeChange.nextMuted) ||
      (externalVolumeChange.prevEffective <= 0.005 && externalVolumeChange.nextEffective > 0.005)
    ) {
      st.unmuteCount += 1;
    }
    if (externalVolumeChange.nextEffective > externalVolumeChange.prevEffective + 0.015) {
      st.volumeUpCount += 1;
    } else if (externalVolumeChange.nextEffective < externalVolumeChange.prevEffective - 0.015) {
      st.volumeDownCount += 1;
    }
  }, [active, externalVolumeChange]);

  // Sync optional background audio track (<audio>) and auto-pause/resume across tab switches
  const audioPausedByTabHideRef = useRef(false);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    if (!active || !isPlaying) {
      audioPausedByTabHideRef.current = false;
      el.pause();
      if (!active) el.muted = true;
      return;
    }
    el.muted = muted;
    el.volume = mediaGain;
    let cancelled = false;
    const startAudio = async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        audioPausedByTabHideRef.current = true;
        el.pause();
        return;
      }
      audioPausedByTabHideRef.current = false;
      try {
        await el.play();
        if (!cancelled) setAudioStatus("playing");
      } catch (err) {
        if (cancelled) return;
        const name = err instanceof DOMException ? err.name : "";
        if (name === "NotAllowedError") {
          setAudioStatus("blocked");
        }
      }
    };
    void startAudio();

    const onTabVisChange = () => {
      const audioEl = audioRef.current;
      if (!audioEl) return;
      if (document.visibilityState === "hidden") {
        if (!audioEl.paused && !audioEl.ended) {
          audioPausedByTabHideRef.current = true;
          audioEl.pause();
        }
      } else if (document.visibilityState === "visible" && audioPausedByTabHideRef.current) {
        audioPausedByTabHideRef.current = false;
        void audioEl
          .play()
          .then(() => {
            if (!cancelled) setAudioStatus("playing");
          })
          .catch(() => {});
      }
    };
    document.addEventListener("visibilitychange", onTabVisChange);
    return () => {
      cancelled = true;
      audioPausedByTabHideRef.current = false;
      document.removeEventListener("visibilitychange", onTabVisChange);
    };
    // Volume updates are applied in the dedicated mediaGain effect below without restarting playback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, isPlaying, muted, video.audioUrl]);

  // Automatically unlock background audio on first user gesture if browser blocked unmuted autoplay
  useEffect(() => {
    if (!active || !isPlaying || muted || audioStatus !== "blocked") return;
    const unlock = (event: Event) => {
      if (event instanceof KeyboardEvent && (event.key === "m" || event.key === "M")) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target?.closest(".toolbar-audio, .toolbar-volume-wrap, .mobile-sound-prompt")) return;
      const el = audioRef.current;
      if (!el) return;
      el.muted = false;
      el.volume = mediaGain;
      void el
        .play()
        .then(() => setAudioStatus("playing"))
        .catch(() => {});
    };
    window.addEventListener("pointerdown", unlock, { capture: true, passive: true });
    window.addEventListener("keydown", unlock, { capture: true, passive: true });
    return () => {
      window.removeEventListener("pointerdown", unlock, { capture: true });
      window.removeEventListener("keydown", unlock, { capture: true });
    };
  }, [active, audioStatus, isPlaying, mediaGain, muted]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el || !active) return;
    el.volume = mediaGain;
  }, [active, mediaGain]);

  const toggleAudioMute = useCallback(
    (nextMuted: boolean) => {
      if (!nextMuted && audioStatus === "blocked" && !muted) {
        const fallbackVol = hardwareVolumeOnly
          ? 1
          : volume > 0.01
            ? volume
            : systemVolumeSynced
              ? 0.5
              : 0.75;
        if (systemVolumeSynced && volume <= 0.01) {
          onVolumeChange?.(fallbackVol, true);
        }
        effectiveVolumeRef.current = fallbackVol;
        if (active) {
          watchStatsRef.current.unmuteCount += 1;
          watchStatsRef.current.currentVolume = fallbackVol;
        }
        const el = audioRef.current;
        if (el && active) {
          el.muted = false;
          el.volume = systemVolumeSynced || hardwareVolumeOnly ? 1 : toPerceptualGain(fallbackVol);
          if (isPlaying) {
            void el
              .play()
              .then(() => setAudioStatus("playing"))
              .catch(() => {});
          }
        }
        return;
      }
      const restoredVol = hardwareVolumeOnly
        ? 1
        : !nextMuted && volume <= 0.01
          ? systemVolumeSynced
            ? 0.5
            : 0.75
          : volume;
      effectiveVolumeRef.current = nextMuted ? 0 : restoredVol;
      if (systemVolumeSynced) {
        if (!nextMuted && volume <= 0.01) {
          onVolumeChange?.(restoredVol, true);
        } else {
          onMutedChange(nextMuted);
        }
      } else {
        if (!hardwareVolumeOnly && !nextMuted && volume <= 0.01) {
          onVolumeChange?.(restoredVol, true);
        }
        onMutedChange(nextMuted);
      }
      if (active) {
        const st = watchStatsRef.current;
        if (nextMuted) {
          st.muteCount += 1;
          st.currentVolume = 0;
        } else {
          st.unmuteCount += 1;
          st.currentVolume = restoredVol;
        }
      }
      const el = audioRef.current;
      if (!el || !active) return;
      el.muted = nextMuted;
      if (!nextMuted) {
        el.volume = systemVolumeSynced || hardwareVolumeOnly ? 1 : toPerceptualGain(restoredVol);
      }
      if (!nextMuted && isPlaying) {
        void el
          .play()
          .then(() => setAudioStatus("playing"))
          .catch((err) => {
            const name = err instanceof DOMException ? err.name : "";
            if (name === "NotAllowedError") setAudioStatus("blocked");
          });
      }
    },
    [
      active,
      audioStatus,
      hardwareVolumeOnly,
      isPlaying,
      muted,
      onMutedChange,
      onVolumeChange,
      systemVolumeSynced,
      volume,
    ],
  );

  const applyVolumeLevel = useCallback(
    (nextRaw: number, meta: { immediate: boolean; countGesture: boolean }) => {
      const clamped = Math.max(0, Math.min(1, Number(nextRaw.toFixed(2))));
      const prevEff = effectiveVolumeRef.current;
      const nextMuted = clamped <= 0.005;
      const nextEff = nextMuted ? 0 : clamped;
      effectiveVolumeRef.current = nextEff;
      onVolumeChange?.(clamped, meta.immediate);
      if (!systemVolumeSynced && nextMuted !== muted) onMutedChange(nextMuted);
      const el = audioRef.current;
      if (el && active) {
        el.volume = systemVolumeSynced || hardwareVolumeOnly ? 1 : toPerceptualGain(clamped);
        el.muted = nextMuted;
        if (!nextMuted && isPlaying && el.paused) {
          void el
            .play()
            .then(() => setAudioStatus("playing"))
            .catch(() => {});
        }
      }
      if (active) {
        const st = watchStatsRef.current;
        st.currentVolume = nextEff;
        if (meta.countGesture) {
          if (prevEff <= 0.005 && clamped > 0.005) st.unmuteCount += 1;
          else if (prevEff > 0.005 && nextMuted) st.muteCount += 1;
          if (clamped > prevEff + 0.015) st.volumeUpCount += 1;
          else if (clamped < prevEff - 0.015) st.volumeDownCount += 1;
        }
      }
    },
    [active, hardwareVolumeOnly, isPlaying, muted, onMutedChange, onVolumeChange, systemVolumeSynced],
  );

  const commitVolumeDragGesture = useCallback(() => {
    const startVol = volumeDragStartRef.current;
    volumeDragStartRef.current = null;
    if (!active || startVol === null) return;
    const endVol = effectiveVolumeRef.current;
    const st = watchStatsRef.current;
    st.currentVolume = endVol;
    if (startVol <= 0.005 && endVol > 0.005) st.unmuteCount += 1;
    else if (startVol > 0.005 && endVol <= 0.005) st.muteCount += 1;
    if (endVol > startVol + 0.015) st.volumeUpCount += 1;
    else if (endVol < startVol - 0.015) st.volumeDownCount += 1;
  }, [active]);

  const retryAudio = useCallback(() => {
    const el = audioRef.current;
    if (!el || !video.audioUrl) return;
    setAudioStatus("idle");
    el.load();
    el.muted = muted;
    if (active && isPlaying) {
      void el
        .play()
        .then(() => setAudioStatus("playing"))
        .catch((err) => {
          const name = err instanceof DOMException ? err.name : "";
          if (name === "NotAllowedError") setAudioStatus("blocked");
        });
    }
  }, [active, isPlaying, muted, video.audioUrl]);

  // Release background audio element cleanly on unmount
  useEffect(() => {
    const el = audioRef.current;
    return () => {
      if (!el) return;
      el.pause();
      el.removeAttribute("src");
      el.load();
    };
  }, []);

  // Track fullscreen changes and sync immediately when becoming active inside fullscreen
  useEffect(() => {
    setFullscreen(isDocumentFullscreen());
    if (!active) return;
    const onFsChange = () => setFullscreen(isDocumentFullscreen());
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, [active]);

  // Close options menu on outside click / Escape
  useEffect(() => {
    if (!active) return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        optionsMenuRef.current?.open &&
        !optionsMenuRef.current.contains(event.target as Node | null)
      ) {
        optionsMenuRef.current.open = false;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && optionsMenuRef.current?.open) {
        optionsMenuRef.current.open = false;
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [active]);

  const advanceSlide = useCallback(
    (delta: number, manual: boolean) => {
      if (slideCount <= 1) return;
      if (manual) {
        setAutoSlide(false);
        if (active) watchStatsRef.current.carouselSwipes += 1;
      }
      setSegmentProgress(0);
      setSlideIndex((prev) => {
        const next = prev + delta;
        if (next < 0) return 0;
        if (next >= slideCount) {
          if (!manual) {
            watchStatsRef.current.replays += 1;
            if (autoNext && onNext) {
              window.setTimeout(() => onNext(), 0);
              return prev;
            }
            return 0;
          }
          return slideCount - 1;
        }
        return next;
      });
    },
    [active, autoNext, onNext, slideCount],
  );

  const jumpToSlide = useCallback(
    (targetIndex: number) => {
      if (targetIndex < 0 || targetIndex >= slideCount) return;
      setAutoSlide(false);
      if (active) watchStatsRef.current.carouselSwipes += 1;
      setSegmentProgress(0);
      setSlideIndex(targetIndex);
    },
    [active, slideCount],
  );

  const activeSegmentFillRef = useRef<HTMLSpanElement | null>(null);

  // Smooth rAF auto-advance timer for still slides via direct CSS var mutation (0 React renders/sec)
  useEffect(() => {
    if (!shouldAutoAdvanceStill) {
      if (!currentIsLive) setSegmentProgress(isPlaying && autoSlide ? 0 : 1);
      return;
    }

    let rafId = 0;
    const startMs = performance.now();
    if (activeSegmentFillRef.current) {
      activeSegmentFillRef.current.style.setProperty("--seg-fill", "0%");
    }
    const tick = (now: number) => {
      const ratio = Math.min(1, (now - startMs) / STILL_SLIDE_DURATION_MS);
      if (activeSegmentFillRef.current) {
        activeSegmentFillRef.current.style.setProperty(
          "--seg-fill",
          `${(ratio * 100).toFixed(1)}%`,
        );
      }
      if (ratio >= 1) {
        advanceSlide(1, false);
        return;
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [advanceSlide, autoSlide, currentIsLive, isPlaying, shouldAutoAdvanceStill, slideIndex]);

  const handleLiveEnded = useCallback(() => {
    if (!active || holdLive) return;
    if (isCarousel && autoSlide && isPlaying) {
      advanceSlide(1, false);
    } else if (!isCarousel) {
      watchStatsRef.current.replays += 1;
      if (autoNext && onNext) onNext();
    }
  }, [active, advanceSlide, autoNext, autoSlide, holdLive, isCarousel, isPlaying, onNext]);

  const togglePlayback = useCallback(() => {
    if (!active) return;
    setIsPlaying((prev) => {
      const next = !prev;
      const st = watchStatsRef.current;
      if (!next) {
        st.pauseCount += 1;
        if (st.pausedAtMs <= 0) st.pausedAtMs = performance.now();
      } else if (st.pausedAtMs > 0) {
        st.pauseSec += Math.min(45, Math.max(0, (performance.now() - st.pausedAtMs) / 1000));
        st.pausedAtMs = 0;
      }
      if (next && isCarousel) setAutoSlide(true);
      const el = audioRef.current;
      if (el) {
        if (next) {
          el.muted = muted;
          void el
            .play()
            .then(() => setAudioStatus("playing"))
            .catch((err) => {
              const name = err instanceof DOMException ? err.name : "";
              if (name === "NotAllowedError") setAudioStatus("blocked");
            });
        } else {
          el.pause();
        }
      }
      return next;
    });
  }, [active, isCarousel, muted]);

  useMediaSession({
    active,
    video,
    playing: isPlaying,
    onPlay: () => {
      if (!isPlaying) togglePlayback();
    },
    onPause: () => {
      if (isPlaying) togglePlayback();
    },
    onPrev,
    onNext,
  });

  const toggleFullscreen = useCallback(async () => {
    closeOptions();
    setViewError("");
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else {
        if (active) watchStatsRef.current.fullscreenEntered = true;
        await getFullscreenTarget()?.requestFullscreen();
      }
    } catch {
      setViewError("Trình duyệt chưa cho phép toàn màn hình.");
    }
  }, [active, getFullscreenTarget]);

  // Keyboard shortcuts when active (ArrowLeft/Right switch slides, Space play/pause, M mute, F fullscreen)
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        mobileSettingsOpen ||
        target?.closest(
          'input, textarea, select, [contenteditable="true"], [role="slider"], dialog, [role="dialog"]',
        )
      ) {
        return;
      }
      if (event.key === "ArrowLeft" && isCarousel) {
        event.preventDefault();
        advanceSlide(-1, true);
      } else if (event.key === "ArrowRight" && isCarousel) {
        event.preventDefault();
        advanceSlide(1, true);
      } else if (event.key === " " || event.code === "Space") {
        event.preventDefault();
        togglePlayback();
      } else if ((event.key === "m" || event.key === "M") && hasAnyAudio) {
        event.preventDefault();
        toggleAudioMute(!autoplayBlocked && displayedVolume > 0);
      } else if ((event.key === "=" || event.key === "+") && hasAnyAudio) {
        event.preventDefault();
        applyVolumeLevel(effectiveVolumeRef.current + 0.06, { immediate: true, countGesture: true });
      } else if ((event.key === "-" || event.key === "_") && hasAnyAudio) {
        event.preventDefault();
        applyVolumeLevel(effectiveVolumeRef.current - 0.06, { immediate: true, countGesture: true });
      } else if (event.key === "f" || event.key === "F") {
        event.preventDefault();
        void toggleFullscreen();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    active,
    advanceSlide,
    applyVolumeLevel,
    autoplayBlocked,
    displayedVolume,
    hasAnyAudio,
    isCarousel,
    mobileSettingsOpen,
    toggleAudioMute,
    toggleFullscreen,
    togglePlayback,
  ]);

  // Horizontal swipe & press-and-hold Live Photo handlers
  const clearHoldTimer = () => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!active || event.button > 0 || !event.isPrimary) return;
    if (isInteractiveLongPressTarget(event.target)) return;
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: performance.now(),
      axis: "none",
      moved: false,
    };
    suppressClickRef.current = false;
    settingsHoldTriggeredRef.current = false;
    clearHoldTimer();

    if (currentIsLive) {
      holdTimerRef.current = window.setTimeout(() => {
        if (!dragStateRef.current.moved) {
          suppressClickRef.current = true;
          watchStatsRef.current.livePhotoHolds += 1;
          setHoldLive(true);
        }
      }, HOLD_LIVE_DELAY_MS);
    } else if (isLongPressEligibleNow(event.pointerType) && !mobileSettingsOpen) {
      holdTimerRef.current = window.setTimeout(() => {
        if (!dragStateRef.current.moved && dragStateRef.current.pointerId === event.pointerId) {
          settingsHoldTriggeredRef.current = true;
          suppressClickRef.current = true;
          suppressClickUntilRef.current = performance.now() + 650;
          dragStateRef.current.pointerId = null;
          dragStateRef.current.axis = "none";
          triggerMobileHaptic("medium");
          setMobileSettingsOpen(true);
        }
      }, MOBILE_SETTINGS_LONG_PRESS_MS);
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (state.pointerId !== event.pointerId) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;

    if (
      exceededMobileLongPressSlop({
        startX: state.startX,
        startY: state.startY,
        clientX: event.clientX,
        clientY: event.clientY,
        slopPx: currentIsLive ? 6 : undefined,
      })
    ) {
      state.moved = true;
      clearHoldTimer();
    }

    if (!isCarousel && !onOpenCreator) return;

    if (state.axis === "none") {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      const canDragSingleToCreator = !isCarousel && Boolean(onOpenCreator) && dx < 0;
      if ((isCarousel || canDragSingleToCreator) && Math.abs(dx) > Math.abs(dy) * 1.15) {
        state.axis = "horizontal";
        setIsDragging(true);
        suppressClickRef.current = true;
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Ignore capture failure on synthetic events
        }
      } else {
        state.axis = "vertical";
        return;
      }
    }

    if (state.axis === "horizontal") {
      const atStart = slideIndex === 0 && dx > 0;
      const atEnd = slideIndex === slideCount - 1 && dx < 0;
      setDragOffsetPx(atStart || atEnd ? dx * 0.28 : dx);
      if (atEnd && onOpenCreator) {
        setCreatorPullPx(Math.min(150, -dx));
      } else {
        setCreatorPullPx(0);
      }
    }
  };

  const finishPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    clearHoldTimer();
    if (holdLive) setHoldLive(false);

    const state = dragStateRef.current;
    if (state.pointerId !== event.pointerId) return;
    const dx = event.clientX - state.startX;
    const dt = Math.max(1, performance.now() - state.startTime);
    const wasHorizontal = state.axis === "horizontal";

    dragStateRef.current.pointerId = null;
    dragStateRef.current.axis = "none";

    if (wasHorizontal) {
      const stageWidth = stageRef.current?.clientWidth || 320;
      const threshold = Math.min(80, stageWidth * 0.18);
      const creatorThreshold = Math.min(84, stageWidth * 0.22);
      const fastFlick = Math.abs(dx) > 28 && Math.abs(dx) / dt > 0.35;
      const creatorFastFlick = dx < -34 && Math.abs(dx) / dt > 0.4;
      if ((dx < -threshold || (fastFlick && dx < 0)) && slideIndex < slideCount - 1) {
        advanceSlide(1, true);
      } else if ((dx > threshold || (fastFlick && dx > 0)) && slideIndex > 0) {
        advanceSlide(-1, true);
      } else if (
        slideIndex === slideCount - 1 &&
        onOpenCreator &&
        (dx <= -creatorThreshold || creatorFastFlick)
      ) {
        onOpenCreator();
      }
      setDragOffsetPx(0);
      setCreatorPullPx(0);
      setIsDragging(false);
    }
  };

  const handleStageClick = () => {
    if (!active) return;
    if (suppressClickRef.current || performance.now() < suppressClickUntilRef.current) {
      suppressClickRef.current = false;
      return;
    }
    togglePlayback();
  };

  const trackStyle: CSSProperties = {
    transform: `translate3d(calc(${-slideIndex * 100}% + ${dragOffsetPx}px), 0, 0)`,
  };

  return (
    <div className="video-player carousel-player">
      {hasBackgroundAudio && video.audioUrl && (
        <audio
          ref={audioRef}
          src={video.audioUrl}
          loop
          preload={active || preloadMode === "auto" ? "auto" : "metadata"}
          muted={!active || muted}
          onPlay={() => setAudioStatus("playing")}
          onError={() => setAudioStatus("error")}
        />
      )}

      {active && hasAnyAudio && (muted || audioStatus === "blocked") && (
        <button
          type="button"
          className={`mobile-sound-prompt ${audioStatus === "blocked" && !muted ? "is-autoplay-blocked" : ""}`}
          onClick={() => toggleAudioMute(false)}
        >
          <VolumeX size={14} aria-hidden="true" />{" "}
          {audioStatus === "blocked" && !muted ? "Chạm để mở lại tiếng" : "Chạm để bật tiếng"}
        </button>
      )}

      <div className="player-viewport carousel-viewport">
        <div
          ref={stageRef}
          className={`carousel-stage ${isDragging ? "is-dragging" : ""}`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishPointer}
          onPointerCancel={finishPointer}
          onContextMenu={(event) => {
            if (settingsHoldTriggeredRef.current || isLongPressEligibleNow("mouse")) {
              event.preventDefault();
            }
          }}
          onClick={handleStageClick}
          onDoubleClick={active ? () => void toggleFullscreen() : undefined}
        >
          <div className={`carousel-track ${isDragging ? "is-dragging" : ""}`} style={trackStyle}>
            {slides.map((slide, idx) => {
              const isCurrent = idx === slideIndex;
              const isNearby = Math.abs(idx - slideIndex) <= 1;
              return (
                <CarouselSlideView
                  key={`${video.key}-slide-${slide.index}`}
                  slide={slide}
                  title={video.title}
                  isCurrent={isCurrent}
                  isNearby={isNearby}
                  active={active}
                  liveMotionActive={effectiveLivePlaying}
                  muted={hasBackgroundAudio ? true : muted}
                  volume={mediaGain}
                  loopLive={!isCarousel ? !autoNext : !autoSlide || holdLive}
                  onReady={idx === 0 ? notifyReady : undefined}
                  onPlayableReady={idx === 0 ? notifyPlayableReady : undefined}
                  onIntrinsicSize={onIntrinsicSize}
                  onLiveProgress={isCurrent ? setSegmentProgress : undefined}
                  onLiveEnded={isCurrent ? handleLiveEnded : undefined}
                />
              );
            })}
          </div>

          {active && (
            <div className="carousel-top-hud">
              <div className="carousel-top-left">
                {currentIsLive ? (
                  <button
                    type="button"
                    className={`carousel-live-pill ${effectiveLivePlaying ? "is-live-playing" : ""}`}
                    aria-pressed={liveMotionEnabled}
                    title="Bật/tắt ảnh động Live Photo (hoặc nhấn giữ ảnh để xem)"
                    onClick={(event) => {
                      event.stopPropagation();
                      setLiveMotionEnabled((prev) => !prev);
                    }}
                  >
                    <CircleDot size={13} aria-hidden="true" />
                    <span>{holdLive ? "LIVE · Đang giữ" : liveMotionEnabled ? "LIVE" : "LIVE · Tĩnh"}</span>
                  </button>
                ) : video.hasLivePhoto ? (
                  <span className="carousel-still-pill">Ảnh tĩnh</span>
                ) : null}

                {hasBackgroundAudio && (
                  <button
                    type="button"
                    className={`carousel-music-pill ${!muted && isPlaying ? "is-playing" : ""}`}
                    aria-label={muted ? "Bật nhạc nền" : "Tắt nhạc nền"}
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleAudioMute(!muted);
                    }}
                  >
                    <Music size={12} aria-hidden="true" />
                    <span>{muted ? "Nhạc nền (tắt tiếng)" : "Nhạc nền"}</span>
                  </button>
                )}
              </div>

              {isCarousel && (
                <span className="carousel-counter-pill" aria-live="polite">
                  {slideIndex + 1} / {slideCount}
                </span>
              )}
            </div>
          )}

          {active && !isPlaying && !holdLive && (isCarousel || currentIsLive || hasBackgroundAudio) && (
            <div className="player-center-overlay" aria-hidden="true">
              <span className="player-center-badge">
                <Play size={34} fill="currentColor" />
              </span>
            </div>
          )}

          {creatorPullPx > 6 && (
            <div
              className={`creator-swipe-hint ${creatorPullPx >= Math.min(84, (stageRef.current?.clientWidth || 320) * 0.22) ? "is-armed" : ""}`}
              style={
                {
                  opacity: Math.min(
                    1,
                    0.25 +
                      Math.min(
                        1,
                        creatorPullPx / Math.min(84, (stageRef.current?.clientWidth || 320) * 0.22),
                      ) *
                        0.75,
                  ),
                  transform: `translate3d(${(1 - Math.min(1, creatorPullPx / Math.min(84, (stageRef.current?.clientWidth || 320) * 0.22))) * 44}px, -50%, 0)`,
                } as CSSProperties
              }
              aria-hidden="true"
            >
              <ChevronLeft size={16} />
              <span>
                {creatorPullPx >= Math.min(84, (stageRef.current?.clientWidth || 320) * 0.22)
                  ? `Mở kênh @${video.creator}`
                  : `Xem kênh @${video.creator}`}
              </span>
            </div>
          )}
        </div>
      </div>

      {active && mobileSettingsOpen && (
        <MobilePlaybackSheet
          open={mobileSettingsOpen}
          onClose={() => setMobileSettingsOpen(false)}
          creatorName={video.creator}
          cleanView={cleanView}
          onCleanViewChange={onCleanViewChange}
          autoNext={autoNext}
          onAutoNextChange={onAutoNextChange}
          hasAudio={hasAnyAudio}
          muted={muted || autoplayBlocked}
          onToggleMute={() => toggleAudioMute(!autoplayBlocked && !muted)}
          canFullscreen={Boolean(document.fullscreenEnabled)}
          isFullscreen={fullscreen}
          onToggleFullscreen={() => void toggleFullscreen()}
          isCarousel={isCarousel}
          autoSlide={autoSlide}
          onAutoSlideChange={(next) => {
            setAutoSlide(next);
            if (next) setIsPlaying(true);
          }}
          hasLivePhoto={video.hasLivePhoto}
          liveMotionEnabled={liveMotionEnabled}
          onLiveMotionChange={setLiveMotionEnabled}
          onOpenDetails={onDetails}
          onOpenCreator={onOpenCreator}
        />
      )}

      {active &&
        progressTarget &&
        createPortal(
          <div className="playback-slot-inner carousel-slot-inner" data-hud-visible="true">
            <div
              className="carousel-segments"
              role="tablist"
              aria-label={`Tiến độ ${slideCount} slide`}
            >
              {slides.map((slide, idx) => {
                const fillPct =
                  idx < slideIndex
                    ? 100
                    : idx === slideIndex
                      ? Math.round(
                          (isCarousel || currentIsLive ? segmentProgress : 1) * 100,
                        )
                      : 0;
                return (
                  <button
                    key={slide.index}
                    type="button"
                    role="tab"
                    aria-selected={idx === slideIndex}
                    aria-label={`Slide ${idx + 1} / ${slideCount}${slide.videoUrl ? " (Ảnh Live)" : ""}`}
                    className={`carousel-segment-btn ${idx === slideIndex ? "is-current" : ""} ${slide.videoUrl ? "is-live-seg" : ""}`}
                    onClick={() => jumpToSlide(idx)}
                  >
                    <span className="carousel-segment-track">
                      <span
                        ref={idx === slideIndex ? activeSegmentFillRef : undefined}
                        className="carousel-segment-fill"
                        style={{ "--seg-fill": `${fillPct}%` } as CSSProperties}
                      />
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="player-toolbar">
              {(isCarousel || currentIsLive || hasBackgroundAudio) && (
                <button
                  type="button"
                  className="toolbar-play"
                  aria-label={isPlaying ? "Tạm dừng trình chiếu" : "Tiếp tục trình chiếu"}
                  onClick={togglePlayback}
                >
                  {isPlaying ? (
                    <Pause size={18} fill="currentColor" />
                  ) : (
                    <Play size={18} fill="currentColor" />
                  )}
                </button>
              )}

              {isCarousel && (
                <div className="carousel-toolbar-pager">
                  <button
                    type="button"
                    className="toolbar-slide-btn"
                    disabled={slideIndex <= 0}
                    aria-label="Ảnh trước"
                    onClick={() => advanceSlide(-1, true)}
                  >
                    <ChevronLeft size={16} />
                  </button>
                  <span className="toolbar-time">
                    {slideIndex + 1} / {slideCount}
                  </span>
                  <button
                    type="button"
                    className="toolbar-slide-btn"
                    disabled={slideIndex >= slideCount - 1}
                    aria-label="Ảnh tiếp theo"
                    onClick={() => advanceSlide(1, true)}
                  >
                    <ChevronRight size={16} />
                  </button>
                </div>
              )}

              {!isCarousel && (
                <span className="toolbar-time">
                  {currentIsLive ? "Ảnh Live" : "Ảnh tĩnh"}
                </span>
              )}

              <div className="toolbar-spacer" />

              {hasAnyAudio && (
                <VolumeControl
                  displayedVolume={displayedVolume}
                  autoplayBlocked={autoplayBlocked}
                  systemSynced={systemVolumeSynced}
                  systemSource={systemVolumeSource}
                  hardwareVolumeOnly={hardwareVolumeOnly}
                  canConnectLocalBridge={canConnectLocalBridge}
                  onConnectLocalBridge={onConnectLocalBridge}
                  onToggleMute={() => toggleAudioMute(!autoplayBlocked && displayedVolume > 0)}
                  onChangeVolume={applyVolumeLevel}
                  onDragStart={() => {
                    volumeDragStartRef.current = effectiveVolumeRef.current;
                  }}
                  onDragEnd={commitVolumeDragGesture}
                />
              )}

              <button
                type="button"
                className="mobile-options-trigger"
                aria-label="Mở cài đặt hiển thị"
                onClick={() => setMobileSettingsOpen(true)}
              >
                <Ellipsis size={19} />
              </button>

              <details className="player-options" ref={optionsMenuRef}>
                <summary aria-label="Tùy chọn hiển thị">
                  <span>Tùy chọn</span>
                  <Ellipsis size={19} />
                </summary>
                <div className="player-options-panel">
                  <label>
                    <input
                      type="checkbox"
                      checked={cleanView}
                      onChange={(event) => {
                        onCleanViewChange(event.target.checked);
                        closeOptions();
                      }}
                    />
                    Ẩn thông tin bài đăng
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={autoNext}
                      onChange={(event) => {
                        onAutoNextChange(event.target.checked);
                        closeOptions();
                      }}
                    />
                    Tự chuyển bài tiếp theo
                  </label>
                  {isCarousel && (
                    <label>
                      <input
                        type="checkbox"
                        checked={autoSlide}
                        onChange={(event) => {
                          setAutoSlide(event.target.checked);
                          if (event.target.checked) setIsPlaying(true);
                          closeOptions();
                        }}
                      />
                      Tự động lướt ảnh
                    </label>
                  )}
                  {video.hasLivePhoto && (
                    <label>
                      <input
                        type="checkbox"
                        checked={liveMotionEnabled}
                        onChange={(event) => {
                          setLiveMotionEnabled(event.target.checked);
                          closeOptions();
                        }}
                      />
                      Phát chuyển động ảnh Live
                    </label>
                  )}
                  {hasAnyAudio && (
                    <button
                      type="button"
                      className="mobile-only-option"
                      onClick={() => {
                        toggleAudioMute(!autoplayBlocked && !muted);
                        closeOptions();
                      }}
                    >
                      {muted || autoplayBlocked ? "Bật âm thanh" : "Tắt âm thanh"}
                    </button>
                  )}
                  {document.fullscreenEnabled && (
                    <button type="button" onClick={() => void toggleFullscreen()}>
                      {fullscreen ? "Thoát toàn màn hình" : "Toàn màn hình"}
                    </button>
                  )}
                </div>
              </details>

              {(document.fullscreenEnabled || fullscreen) && (
                <button
                  type="button"
                  className="toolbar-fullscreen"
                  aria-label={fullscreen ? "Thoát toàn màn hình" : "Toàn màn hình"}
                  onClick={() => void toggleFullscreen()}
                >
                  {fullscreen ? <Minimize size={18} /> : <Maximize size={18} />}
                </button>
              )}
            </div>

            {viewError && (
              <p className="view-error" role="status">
                {viewError}
              </p>
            )}
          </div>,
          progressTarget,
        )}

      {active && hasBackgroundAudio && (audioStatus === "error" || (audioStatus === "blocked" && !muted)) && (
        <div className="playback-message" role="status" data-playback-state={audioStatus}>
          {audioStatus === "error"
            ? "Không tải được nhạc nền của bài đăng."
            : "Trình duyệt đang chặn tự phát nhạc nền."}
          {audioStatus === "blocked" ? (
            <button type="button" className="text-button" onClick={() => toggleAudioMute(false)}>
              Phát nhạc ngay
            </button>
          ) : (
            <button type="button" className="text-button" onClick={retryAudio}>
              Thử lại
            </button>
          )}
        </div>
      )}
    </div>
  );
}
