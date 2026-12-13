import { ArrowLeft, ChevronDown, ChevronUp } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  SystemVolumeSource,
  WarehouseVideo,
  WatchExitDirection,
} from "../../shared/contracts";
import {
  clearFeedScrollSuppression,
  createFeedScrollSyncState,
  forceRealignFeedScroller,
  realignFeedScroller,
  resolveFeedScrollIndex,
} from "../lib/feed-scroller";
import { isSaveDataConnection, resolveSlidePreloadMode } from "../lib/preload";
import type { HardwareVolumeChangeEvent } from "../lib/use-system-volume";
import {
  cancelUpcomingPrefetch,
  registerVideosMeta,
  requestAbrWarmupForUpcoming,
  scheduleUpcomingPrefetch,
  setActiveBufferHealth,
  setActiveMediaVideo,
} from "../lib/video-accelerator";
import { VideoCard } from "./video-card";
import type { SlideNavigationTracker, WatchTelemetryPayload } from "./video-player";

export interface CreatorFeedPlayerProps {
  creatorName: string;
  items: readonly WarehouseVideo[];
  initialIndex: number;
  onBack: () => void;
  muted: boolean;
  onMutedChange: (muted: boolean) => void;
  volume: number;
  onVolumeChange: (volume: number, immediate?: boolean) => void;
  systemVolumeSynced?: boolean;
  systemVolumeSource?: SystemVolumeSource;
  hardwareVolumeOnly?: boolean;
  canConnectLocalBridge?: boolean;
  onConnectLocalBridge?: () => void;
  externalVolumeChange?: HardwareVolumeChangeEvent | null;
  captionsEnabled: boolean;
  onCaptionsChange: (enabled: boolean) => void;
  playbackRate: number;
  onPlaybackRateChange: (rate: number) => void;
  autoNext: boolean;
  onAutoNextChange: (autoNext: boolean) => void;
  cleanView: boolean;
  onCleanViewChange: (value: boolean) => void;
  likedSet: ReadonlySet<string>;
  savedSet: ReadonlySet<string>;
  onToggleLike: (videoKey: string) => void;
  onToggleSave: (videoKey: string) => void;
  onDetails: (video: WarehouseVideo) => void;
  onExternalOpen?: (video: WarehouseVideo) => void;
  onWatchCommit: (payload: WatchTelemetryPayload) => void;
}

export function CreatorFeedPlayer({
  creatorName,
  items,
  initialIndex,
  onBack,
  muted,
  onMutedChange,
  volume,
  onVolumeChange,
  systemVolumeSynced = false,
  systemVolumeSource = "browser",
  hardwareVolumeOnly = false,
  canConnectLocalBridge = false,
  onConnectLocalBridge,
  externalVolumeChange = null,
  captionsEnabled,
  onCaptionsChange,
  playbackRate,
  onPlaybackRateChange,
  autoNext,
  onAutoNextChange,
  cleanView,
  onCleanViewChange,
  likedSet,
  savedSet,
  onToggleLike,
  onToggleSave,
  onDetails,
  onExternalOpen,
  onWatchCommit,
}: CreatorFeedPlayerProps) {
  const safeInitial = Math.max(0, Math.min(items.length - 1, initialIndex));
  const [active, setActive] = useState(safeInitial);
  const [settledActive, setSettledActive] = useState(safeInitial);
  const [readyKeys, setReadyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [activeBufferState, setActiveBufferState] = useState<{
    key: string;
    healthy: boolean;
    buffering: boolean;
  }>({ key: "", healthy: false, buffering: false });
  const stageRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLElement>(null);
  const activeRef = useRef(safeInitial);
  activeRef.current = active;
  const scrollSyncRef = useRef(createFeedScrollSyncState());
  const saveData = useMemo(() => isSaveDataConnection(), []);
  const navTransitionRef = useRef<{
    fromIndex: number;
    toIndex: number;
    direction: WatchExitDirection;
    wasVisitedBefore: boolean;
  }>({
    fromIndex: safeInitial,
    toIndex: safeInitial,
    direction: "next",
    wasVisitedBefore: false,
  });
  const visitedSlidesRef = useRef<Set<number>>(new Set([safeInitial]));
  const pendingAutoNextRef = useRef(false);

  const navigationTracker = useMemo<SlideNavigationTracker>(
    () => ({
      wasEnteredFromNext: (slideIndex: number) =>
        navTransitionRef.current.toIndex === slideIndex &&
        navTransitionRef.current.direction === "prev" &&
        navTransitionRef.current.wasVisitedBefore,
      getExitDirection: (slideIndex: number) => {
        if (navTransitionRef.current.fromIndex === slideIndex) {
          return navTransitionRef.current.direction;
        }
        return "exit";
      },
    }),
    [],
  );

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el || el.clientHeight <= 0) return;
    scrollSyncRef.current.lastClientHeight = el.clientHeight;
    el.scrollTo({ top: safeInitial * el.clientHeight, behavior: "instant" });
  }, [safeInitial]);

  const getStageFullscreenTarget = useCallback(() => stageRef.current, []);

  // Keep creator feed aligned across fullscreen & resize transitions, and exit fullscreen on unmount
  useEffect(() => {
    const el = scrollerRef.current;
    const stageEl = stageRef.current;
    if (!el) return;
    const syncState = scrollSyncRef.current;
    if (el.clientHeight > 0 && syncState.lastClientHeight <= 0) {
      syncState.lastClientHeight = el.clientHeight;
    }

    let rafId = 0;
    const alignForResize = () => {
      const res = realignFeedScroller(syncState, {
        clientHeight: el.clientHeight,
        scrollTop: el.scrollTop,
        activeIndex: activeRef.current,
        nowMs: performance.now(),
      });
      if (res.shouldScroll) {
        el.scrollTo({ top: res.targetScrollTop, behavior: "instant" });
      }
    };

    const alignForFullscreen = () => {
      const run = () => {
        const res = forceRealignFeedScroller(syncState, {
          clientHeight: el.clientHeight,
          scrollTop: el.scrollTop,
          activeIndex: activeRef.current,
          nowMs: performance.now(),
        });
        if (res.shouldScroll) {
          el.scrollTo({ top: res.targetScrollTop, behavior: "instant" });
        }
      };
      run();
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(run);
    };

    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(alignForResize) : null;
    observer?.observe(el);
    document.addEventListener("fullscreenchange", alignForFullscreen);
    window.addEventListener("resize", alignForResize);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      document.removeEventListener("fullscreenchange", alignForFullscreen);
      window.removeEventListener("resize", alignForResize);
      if (stageEl && document.fullscreenElement === stageEl) {
        void document.exitFullscreen().catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    if (items.length > 0) {
      registerVideosMeta(items);
    }
  }, [items]);

  const activeVideo = items[active];
  const next1Video = items[active + 1];
  const activeBufferHealthy = Boolean(
    activeVideo && activeBufferState.key === activeVideo.key && activeBufferState.healthy,
  );
  const activeBuffering = Boolean(
    activeVideo && activeBufferState.key === activeVideo.key && activeBufferState.buffering,
  );
  const activeIsSlidePost = Boolean(
    activeVideo && activeVideo.mediaKind !== "video" && activeVideo.slides.length > 0,
  );
  const activeReady = Boolean(
    activeBufferHealthy ||
      (activeIsSlidePost && activeVideo && readyKeys.has(activeVideo.key)),
  );
  const next1Ready = Boolean(next1Video && readyKeys.has(next1Video.key));

  const handleBufferHealthChange = useCallback(
    (videoKey: string, healthy: boolean, buffering: boolean) => {
      setActiveBufferState((prev) =>
        prev.key === videoKey && prev.healthy === healthy && prev.buffering === buffering
          ? prev
          : { key: videoKey, healthy, buffering },
      );
    },
    [],
  );

  useEffect(() => {
    setActiveMediaVideo(activeVideo);
    const settleTimer = window.setTimeout(() => {
      setSettledActive(active);
      requestAbrWarmupForUpcoming(items, active, saveData);
    }, 120);
    return () => {
      window.clearTimeout(settleTimer);
    };
  }, [active, activeVideo?.key, items, saveData]);

  useEffect(() => {
    if (active !== settledActive || !activeReady || activeBuffering) {
      setActiveBufferHealth(false);
      cancelUpcomingPrefetch();
      return;
    }
    setActiveBufferHealth(true);
    scheduleUpcomingPrefetch(items, active, saveData, { next1Ready });
  }, [active, activeBuffering, activeReady, items, next1Ready, saveData, settledActive]);

  const markReady = useCallback((key: string) => {
    setReadyKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const unmarkReady = useCallback((key: string) => {
    setReadyKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const move = useCallback(
    (delta: number) => {
      const el = scrollerRef.current;
      if (!el || el.clientHeight <= 0) return;
      clearFeedScrollSuppression(scrollSyncRef.current);
      const target = Math.max(0, Math.min(items.length - 1, active + delta));
      el.scrollTo({
        top: target * el.clientHeight,
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
      });
    },
    [active, items.length],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        document.querySelector(".od-settings-backdrop") !== null ||
        (event.target as HTMLElement | null)?.closest(
          'input, textarea, select, [contenteditable="true"], [role="slider"], dialog, [role="dialog"]',
        )
      ) {
        return;
      }
      if (event.key === "Escape") {
        if (
          document.fullscreenElement !== null ||
          document.querySelector('.video-card[data-landscape-fullscreen="true"]') !== null
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onBack();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        move(event.key === "ArrowDown" ? 1 : -1);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [move, onBack]);

  return (
    <div className="creator-player-layer" role="region" aria-label={`Video của @${creatorName}`}>
      <div className="creator-player-topbar">
        <button
          type="button"
          className="creator-player-back"
          onClick={onBack}
          aria-label={`Quay lại trang kênh @${creatorName}`}
        >
          <ArrowLeft size={18} />
          <span>@{creatorName}</span>
        </button>
        <span className="creator-player-counter">
          {active + 1} / {items.length}
        </span>
      </div>

      <div ref={stageRef} className="creator-player-stage">
        <section
          ref={scrollerRef}
          className="feed-scroller creator-player-scroller"
          tabIndex={0}
          onWheel={() => clearFeedScrollSuppression(scrollSyncRef.current)}
          onTouchStart={() => clearFeedScrollSuppression(scrollSyncRef.current)}
          onScroll={(event) => {
            const el = event.currentTarget;
            const action = resolveFeedScrollIndex(scrollSyncRef.current, {
              clientHeight: el.clientHeight,
              scrollTop: el.scrollTop,
              itemCount: items.length,
              activeIndex: activeRef.current,
              nowMs: performance.now(),
            });
            if (action.kind === "ignore") return;
            if (action.kind === "realign") {
              el.scrollTo({ top: action.targetScrollTop, behavior: "instant" });
              return;
            }
            const { nextIndex } = action;
            setActive((prev) => {
              if (prev === nextIndex) return prev;
              const wasAuto = pendingAutoNextRef.current;
              pendingAutoNextRef.current = false;
              const direction: WatchExitDirection =
                nextIndex < prev ? "prev" : wasAuto ? "auto_next" : "next";
              const wasVisitedBefore = visitedSlidesRef.current.has(nextIndex);
              visitedSlidesRef.current.add(nextIndex);
              navTransitionRef.current = {
                fromIndex: prev,
                toIndex: nextIndex,
                direction,
                wasVisitedBefore,
              };
              return nextIndex;
            });
          }}
        >
          {items.map((video, index) => {
            const preloadMode = resolveSlidePreloadMode({
              index,
              active,
              settledActive,
              activeReady,
              activeBuffering,
              next1Ready,
              saveData,
            });
            return (
              <div className="feed-slide" key={video.key} inert={active !== index}>
                <VideoCard
                  video={video}
                  active={active === index}
                  preloadMode={preloadMode}
                  muted={muted}
                  onMutedChange={onMutedChange}
                  volume={volume}
                  onVolumeChange={onVolumeChange}
                  systemVolumeSynced={systemVolumeSynced}
                  systemVolumeSource={systemVolumeSource}
                  hardwareVolumeOnly={hardwareVolumeOnly}
                  canConnectLocalBridge={canConnectLocalBridge}
                  onConnectLocalBridge={onConnectLocalBridge}
                  externalVolumeChange={externalVolumeChange}
                  captionsEnabled={captionsEnabled}
                  onCaptionsChange={onCaptionsChange}
                  playbackRate={playbackRate}
                  onPlaybackRateChange={onPlaybackRateChange}
                  autoNext={autoNext}
                  onAutoNextChange={onAutoNextChange}
                  cleanView={cleanView}
                  onCleanViewChange={onCleanViewChange}
                  liked={likedSet.has(video.key)}
                  onToggleLike={() => onToggleLike(video.key)}
                  saved={savedSet.has(video.key)}
                  onToggleSave={() => onToggleSave(video.key)}
                  index={index}
                  onDetails={() => onDetails(video)}
                  onExternalOpen={onExternalOpen}
                  onPrev={index > 0 ? () => move(-1) : undefined}
                  onNext={
                    index < items.length - 1
                      ? () => {
                          pendingAutoNextRef.current = true;
                          move(1);
                        }
                      : undefined
                  }
                  onReady={() => markReady(video.key)}
                  onBufferHealthChange={
                    active === index
                      ? (healthy, buffering) =>
                          handleBufferHealthChange(video.key, healthy, buffering)
                      : undefined
                  }
                  onDispose={() => unmarkReady(video.key)}
                  onWatchCommit={onWatchCommit}
                  navigationTracker={navigationTracker}
                  getFullscreenTarget={getStageFullscreenTarget}
                />
              </div>
            );
          })}
        </section>

        <div className="feed-nav-arrows" aria-label="Điều hướng video kênh">
          <button
            type="button"
            className="feed-nav-btn"
            aria-label="Video trước"
            disabled={active <= 0}
            onClick={() => move(-1)}
          >
            <ChevronUp size={20} />
          </button>
          <button
            type="button"
            className="feed-nav-btn"
            aria-label="Video tiếp theo"
            disabled={active >= items.length - 1}
            onClick={() => move(1)}
          >
            <ChevronDown size={20} />
          </button>
        </div>
      </div>
    </div>
  );
}
