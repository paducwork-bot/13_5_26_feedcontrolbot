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
  Volume2,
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
import type { WarehouseVideo } from "../../shared/contracts";
import type { SlidePreloadMode } from "../lib/preload";
import { CarouselSlideView } from "./carousel-slide-view";
import type { WatchTelemetryPayload } from "./video-player";

const STILL_SLIDE_DURATION_MS = 3800;
const HOLD_LIVE_DELAY_MS = 260;

export function MediaCarouselPlayer({
  video,
  active,
  preloadMode,
  muted,
  onMutedChange,
  autoNext,
  onAutoNextChange,
  progressTarget,
  onNext,
  onReady,
  onDispose,
  onWatchCommit,
  onIntrinsicSize,
  cleanView,
  onCleanViewChange,
  getFullscreenTarget,
}: {
  video: WarehouseVideo;
  active: boolean;
  preloadMode: Exclude<SlidePreloadMode, "none">;
  muted: boolean;
  onMutedChange: (muted: boolean) => void;
  autoNext: boolean;
  onAutoNextChange: (autoNext: boolean) => void;
  progressTarget: HTMLElement | null;
  onNext?: () => void;
  onReady?: () => void;
  onDispose?: () => void;
  onWatchCommit?: (payload: WatchTelemetryPayload) => void;
  onIntrinsicSize?: (width: number, height: number) => void;
  cleanView: boolean;
  onCleanViewChange: (value: boolean) => void;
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
  const [isDragging, setIsDragging] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [viewError, setViewError] = useState("");
  const [audioStatus, setAudioStatus] = useState<"idle" | "playing" | "blocked" | "error">("idle");

  const stageRef = useRef<HTMLDivElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const optionsMenuRef = useRef<HTMLDetailsElement>(null);
  const readyNotifiedRef = useRef(false);
  const holdTimerRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);
  const onDisposeRef = useRef(onDispose);
  onDisposeRef.current = onDispose;
  const onWatchCommitRef = useRef(onWatchCommit);
  onWatchCommitRef.current = onWatchCommit;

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

  const closeOptions = () => {
    if (optionsMenuRef.current?.open) optionsMenuRef.current.open = false;
  };

  const flushWatchTelemetry = useCallback(
    (isBeacon = false) => {
      const stats = watchStatsRef.current;
      if (stats.committed) return;
      const now = performance.now();
      let totalSec = stats.watchedSec;
      if (stats.activeSinceMs > 0) {
        totalSec += Math.max(0, (now - stats.activeSinceMs) / 1000);
        stats.activeSinceMs = 0;
      }
      stats.watchedSec = totalSec;
      if (totalSec < 0.25 && stats.visitedIndices.size <= 1) return;
      stats.committed = true;

      const slideCoverage = slideCount > 0 ? stats.visitedIndices.size / slideCount : 0;
      const timeCoverage = Math.min(1, totalSec / estimatedDurationSec);
      const maxProgress = Math.min(1, Math.max(slideCoverage, timeCoverage));

      onWatchCommitRef.current?.({
        videoKey: video.key,
        watchSec: Number(Math.min(totalSec, 3600).toFixed(2)),
        durationSec: Number(estimatedDurationSec.toFixed(2)),
        maxProgress: Number(maxProgress.toFixed(3)),
        replays: stats.replays,
        isBeacon,
      });
    },
    [estimatedDurationSec, slideCount, video.key],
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
    setIsDragging(false);
    setAudioStatus("idle");
    readyNotifiedRef.current = false;
    watchStatsRef.current = {
      activeSinceMs: 0,
      watchedSec: 0,
      visitedIndices: new Set<number>([0]),
      replays: 0,
      committed: false,
    };
  }, [video.key]);

  // Safety ready signal so vertical lookahead preloading never stalls
  useEffect(() => {
    const timer = window.setTimeout(() => notifyReady(), 450);
    return () => window.clearTimeout(timer);
  }, [notifyReady, video.key]);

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
      watchStatsRef.current = {
        activeSinceMs: performance.now(),
        watchedSec: 0,
        visitedIndices: new Set<number>([slideIndex]),
        replays: 0,
        committed: false,
      };
      const onPageHide = () => flushWatchTelemetry(true);
      window.addEventListener("pagehide", onPageHide);
      return () => {
        window.removeEventListener("pagehide", onPageHide);
        flushWatchTelemetry(false);
      };
    }
    setHoldLive(false);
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

  // Sync optional background audio track (<audio>)
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    if (!active || !isPlaying) {
      el.pause();
      if (!active) el.muted = true;
      return;
    }
    el.muted = muted;
    let cancelled = false;
    const startAudio = async () => {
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
    return () => {
      cancelled = true;
    };
  }, [active, isPlaying, muted, video.audioUrl]);

  const toggleAudioMute = useCallback(
    (nextMuted: boolean) => {
      onMutedChange(nextMuted);
      const el = audioRef.current;
      if (!el || !active) return;
      el.muted = nextMuted;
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
    [active, isPlaying, onMutedChange],
  );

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

  // Track fullscreen changes
  useEffect(() => {
    if (!active) return;
    const onFsChange = () => setFullscreen(document.fullscreenElement !== null);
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
    [autoNext, onNext, slideCount],
  );

  const jumpToSlide = useCallback(
    (targetIndex: number) => {
      if (targetIndex < 0 || targetIndex >= slideCount) return;
      setAutoSlide(false);
      setSegmentProgress(0);
      setSlideIndex(targetIndex);
    },
    [slideCount],
  );

  // Smooth rAF auto-advance timer for still slides in photo / mixed carousels
  useEffect(() => {
    if (!shouldAutoAdvanceStill) {
      if (!currentIsLive) setSegmentProgress(isPlaying && autoSlide ? 0 : 1);
      return;
    }

    let rafId = 0;
    const startMs = performance.now();
    const tick = (now: number) => {
      const ratio = Math.min(1, (now - startMs) / STILL_SLIDE_DURATION_MS);
      setSegmentProgress(ratio);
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

  const toggleFullscreen = useCallback(async () => {
    closeOptions();
    setViewError("");
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await getFullscreenTarget()?.requestFullscreen();
    } catch {
      setViewError("Trình duyệt chưa cho phép toàn màn hình.");
    }
  }, [getFullscreenTarget]);

  // Keyboard shortcuts when active (ArrowLeft/Right switch slides, Space play/pause, M mute, F fullscreen)
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], dialog')) {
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
        toggleAudioMute(!muted);
      } else if (event.key === "f" || event.key === "F") {
        event.preventDefault();
        void toggleFullscreen();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, advanceSlide, hasAnyAudio, isCarousel, muted, toggleAudioMute, toggleFullscreen, togglePlayback]);

  // Horizontal swipe & press-and-hold Live Photo handlers
  const clearHoldTimer = () => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!active || event.button > 0) return;
    if ((event.target as HTMLElement | null)?.closest("button, a, summary")) return;
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: performance.now(),
      axis: "none",
      moved: false,
    };
    suppressClickRef.current = false;

    if (currentIsLive) {
      clearHoldTimer();
      holdTimerRef.current = window.setTimeout(() => {
        if (!dragStateRef.current.moved) {
          suppressClickRef.current = true;
          setHoldLive(true);
        }
      }, HOLD_LIVE_DELAY_MS);
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (state.pointerId !== event.pointerId) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;

    if (Math.abs(dx) > 6 || Math.abs(dy) > 6) {
      state.moved = true;
      clearHoldTimer();
    }

    if (!isCarousel) return;

    if (state.axis === "none") {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.15) {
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
      const fastFlick = Math.abs(dx) > 28 && Math.abs(dx) / dt > 0.35;
      if ((dx < -threshold || (fastFlick && dx < 0)) && slideIndex < slideCount - 1) {
        advanceSlide(1, true);
      } else if ((dx > threshold || (fastFlick && dx > 0)) && slideIndex > 0) {
        advanceSlide(-1, true);
      }
      setDragOffsetPx(0);
      setIsDragging(false);
    }
  };

  const handleStageClick = () => {
    if (!active) return;
    if (suppressClickRef.current) {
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

      {active && hasAnyAudio && muted && (
        <button
          type="button"
          className="mobile-sound-prompt"
          onClick={() => toggleAudioMute(false)}
        >
          <VolumeX size={14} aria-hidden="true" /> Chạm để bật tiếng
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
                  loopLive={!isCarousel ? !autoNext : !autoSlide || holdLive}
                  onReady={idx === 0 ? notifyReady : undefined}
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

          {active && isCarousel && slideIndex > 0 && (
            <button
              type="button"
              className="carousel-arrow carousel-arrow-prev"
              aria-label="Ảnh trước"
              onClick={(event) => {
                event.stopPropagation();
                advanceSlide(-1, true);
              }}
            >
              <ChevronLeft size={22} />
            </button>
          )}

          {active && isCarousel && slideIndex < slideCount - 1 && (
            <button
              type="button"
              className="carousel-arrow carousel-arrow-next"
              aria-label="Ảnh tiếp theo"
              onClick={(event) => {
                event.stopPropagation();
                advanceSlide(1, true);
              }}
            >
              <ChevronRight size={22} />
            </button>
          )}

          {active && !isPlaying && !holdLive && (isCarousel || currentIsLive || hasBackgroundAudio) && (
            <div className="player-center-overlay" aria-hidden="true">
              <span className="player-center-badge">
                <Play size={34} fill="currentColor" />
              </span>
            </div>
          )}
        </div>
      </div>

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
                <button
                  type="button"
                  className="toolbar-audio"
                  aria-label={muted ? "Bật âm thanh" : "Tắt âm thanh"}
                  onClick={() => toggleAudioMute(!muted)}
                >
                  {muted ? <VolumeX size={18} /> : <Volume2 size={18} />}
                </button>
              )}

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
                        toggleAudioMute(!muted);
                        closeOptions();
                      }}
                    >
                      {muted ? "Bật âm thanh" : "Tắt âm thanh"}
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
