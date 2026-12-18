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
import { resolveSlidePreloadMode } from "../lib/preload";
import { useFeedPace } from "../lib/use-feed-pace";
import { useIosMedia } from "../lib/use-ios-media";
import { useFeedScrollGate } from "../lib/use-feed-scroll-gate";
import type { HardwareVolumeChangeEvent } from "../lib/use-system-volume";
import {
  cancelUpcomingPrefetch,
  canPrimeSecondHls,
  isVideoHlsReady,
  registerVideosMeta,
  requestAbrWarmupForUpcoming,
  scheduleUpcomingPrefetch,
  setActiveBufferHealth,
  setActiveMediaVideo,
  syncCacheWindowToSw,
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
  commentCounts?: Readonly<Record<string, number>>;
  commentsVideoKey?: string | null;
  onToggleLike: (videoKey: string) => void;
  onToggleSave: (videoKey: string) => void;
  onComments?: (video: WarehouseVideo) => void;
  onActiveVideoChange?: (video: WarehouseVideo | null) => void;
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
  commentCounts,
  commentsVideoKey = null,
  onToggleLike,
  onToggleSave,
  onComments,
  onActiveVideoChange,
  onDetails,
  onExternalOpen,
  onWatchCommit,
}: CreatorFeedPlayerProps) {
  const safeInitial = Math.max(0, Math.min(items.length - 1, initialIndex));
  const [active, setActive] = useState(safeInitial);
  useIosMedia(items, active, true);
  const [settledActive, setSettledActive] = useState(safeInitial);
  const [readyKeys, setReadyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [playableKeys, setPlayableKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [activeBufferState, setActiveBufferState] = useState<{
    key: string;
    healthy: boolean;
    buffering: boolean;
    prime: boolean;
  }>({ key: "", healthy: false, buffering: false, prime: false });
  const stageRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLElement>(null);
  const activeRef = useRef(safeInitial);
  activeRef.current = active;
  const scrollSyncRef = useRef(createFeedScrollSyncState());
  const { saveData, rapid, limited, advancePreview, highLatency, decoderReady } =
    useFeedPace(active, creatorName);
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
  const canWarmEarly = Boolean(
    (rapid || advancePreview) && activeVideo && playableKeys.has(activeVideo.key) && !activeBuffering &&
      next1Video?.mediaKind === "video" && isVideoHlsReady(next1Video),
  );
  const next1Ready = Boolean(next1Video && readyKeys.has(next1Video.key));
  const next1Playable = Boolean(next1Video && playableKeys.has(next1Video.key));
  const primeNextHls = Boolean(
    !limited && activeVideo && activeBufferState.key === activeVideo.key && activeBufferState.prime &&
      next1Video?.mediaKind === "video" && isVideoHlsReady(next1Video),
  );
  const primeSecondHls = Boolean(
    activeReady && !activeBuffering && active === settledActive && !saveData && !limited && next1Playable &&
      !document.hidden && canPrimeSecondHls(next1Video, items[active + 2]),
  );

  const handleBufferHealthChange = useCallback(
    (videoKey: string, healthy: boolean, buffering: boolean, prime: boolean) => {
      setActiveBufferState((prev) =>
        prev.key === videoKey && prev.healthy === healthy && prev.buffering === buffering && prev.prime === prime
          ? prev
          : { key: videoKey, healthy, buffering, prime },
      );
    },
    [],
  );

  useEffect(() => {
    setActiveMediaVideo(activeVideo);
  }, [activeVideo?.key]);

  const activeVideoRef = useRef(activeVideo);
  activeVideoRef.current = activeVideo;
  const onActiveVideoChangeRef = useRef(onActiveVideoChange);
  onActiveVideoChangeRef.current = onActiveVideoChange;
  useEffect(() => {
    onActiveVideoChangeRef.current?.(activeVideoRef.current ?? null);
  }, [activeVideo?.key]);

  useEffect(() => {
    if (items.length === 0) return;
    syncCacheWindowToSw(items, active);
  }, [active, items]);

  useEffect(() => {
    if (!canWarmEarly && (active !== settledActive || !activeReady || activeBuffering)) {
      setActiveBufferHealth(false);
      cancelUpcomingPrefetch();
      return;
    }
    setActiveBufferHealth(true);
    scheduleUpcomingPrefetch(items, active, saveData, { next1Ready, rapid, highLatency });
  }, [active, activeBuffering, activeReady, items, next1Ready, saveData, settledActive, rapid, highLatency, canWarmEarly, limited]);

  const markReady = useCallback((key: string) => {
    setReadyKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const handlePlayableChange = useCallback((key: string, playable: boolean) => {
    setPlayableKeys((prev) => {
      if (playable === prev.has(key)) return prev;
      const next = new Set(prev);
      if (playable) next.add(key);
      else next.delete(key);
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
    setPlayableKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const slideDescriptors = useMemo(
    () => items.map((video) => ({ kind: "video" as const, key: video.key, id: `video:${video.key}` })),
    [items],
  );

  const activateSlideIndex = useCallback((nextIndex: number) => {
    if (nextIndex === activeRef.current) return;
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
  }, []);

  const isScrollIndexSyncSuppressed = useCallback(
    (nowMs: number) => nowMs < scrollSyncRef.current.suppressIndexSyncUntilMs,
    [],
  );

  const moveRef = useRef<(delta: number, options?: { fromAutoNext?: boolean }) => void>(() => {});

  const handleDemandNextLoad = useCallback(() => {
    requestAbrWarmupForUpcoming(items, activeRef.current, false);
  }, [items]);

  const handleAutoAdvanceReady = useCallback(() => {
    moveRef.current(1, { fromAutoNext: pendingAutoNextRef.current });
  }, []);

  const scrollGate = useFeedScrollGate({
    slides: slideDescriptors,
    active,
    primeSecondHls,
    scrollerRef,
    scrollerActive: items.length > 0,
    resetKey: creatorName,
    isIndexSyncSuppressed: isScrollIndexSyncSuppressed,
    onDemandNextLoad: handleDemandNextLoad,
    onAutoAdvanceReady: handleAutoAdvanceReady,
    onSettledIndex: activateSlideIndex,
  });

  useEffect(() => {
    if (scrollGate.isScrollActive) return;
    setSettledActive(active);
    const settleTimer = window.setTimeout(() => {
      requestAbrWarmupForUpcoming(items, active, saveData);
    }, 60);
    return () => {
      window.clearTimeout(settleTimer);
    };
  }, [active, items, saveData, scrollGate.isScrollActive]);

  const move = useCallback(
    (delta: number, options?: { fromAutoNext?: boolean }) => {
      const el = scrollerRef.current;
      if (!el || el.clientHeight <= 0) return;
      if (delta > 0) {
        if (scrollGate.gate.isNextGated) {
          if (options?.fromAutoNext) {
            pendingAutoNextRef.current = true;
          }
          scrollGate.triggerBlockedScrollDown({
            queueAutoAdvance: Boolean(options?.fromAutoNext),
          });
          return;
        }
        if (!scrollGate.gate.canScrollDown) {
          if (scrollGate.isScrollActive && scrollGate.gate.hasNextSlide) {
            if (options?.fromAutoNext) {
              pendingAutoNextRef.current = true;
            }
            scrollGate.queueAutoAdvance();
          }
          return;
        }
      } else if (delta < 0) {
        pendingAutoNextRef.current = false;
        scrollGate.clearQueuedAutoAdvance();
      }
      clearFeedScrollSuppression(scrollSyncRef.current);
      if (delta > 0 && options?.fromAutoNext) {
        pendingAutoNextRef.current = true;
      }
      const maxTarget =
        delta > 0 ? scrollGate.gate.maxScrollableIndex : Math.max(0, items.length - 1);
      const target = Math.max(0, Math.min(maxTarget, active + delta));
      const slideHeight = el.getBoundingClientRect().height || el.clientHeight;
      const targetTop = target * slideHeight;
      if (target === active && Math.abs(el.scrollTop - targetTop) <= 1.5) {
        return;
      }
      scrollGate.beginProgrammaticScroll();
      el.scrollTo({
        top: targetTop,
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
      });
    },
    [
      active,
      items.length,
      scrollGate.beginProgrammaticScroll,
      scrollGate.clearQueuedAutoAdvance,
      scrollGate.gate.canScrollDown,
      scrollGate.gate.hasNextSlide,
      scrollGate.gate.isNextGated,
      scrollGate.gate.maxScrollableIndex,
      scrollGate.isScrollActive,
      scrollGate.queueAutoAdvance,
      scrollGate.triggerBlockedScrollDown,
    ],
  );
  moveRef.current = move;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        document.querySelector(".od-settings-backdrop, .mobile-sheet-backdrop") !== null ||
        (event.target as HTMLElement | null)?.closest(
          'input, textarea, select, [contenteditable="true"], [role="slider"], dialog, [role="dialog"]',
        )
      ) {
        return;
      }
      if (event.key === "Escape") {
        if (
          document.fullscreenElement !== null ||
          document.querySelector(".rub-comments-drawer") !== null ||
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

      <div
        ref={stageRef}
        className={`creator-player-stage${commentsVideoKey !== null ? " has-comments-open" : ""}`}
      >
        <section
          ref={scrollerRef}
          className="feed-scroller creator-player-scroller"
          tabIndex={0}
          onWheel={(event) => {
            clearFeedScrollSuppression(scrollSyncRef.current);
            scrollGate.handleScrollerWheel(event);
          }}
          onTouchStart={(event) => {
            clearFeedScrollSuppression(scrollSyncRef.current);
            scrollGate.handleScrollerTouchStart(event);
          }}
          onTouchMove={scrollGate.handleScrollerTouchMove}
          onTouchEnd={scrollGate.handleScrollerTouchEnd}
          onTouchCancel={scrollGate.handleScrollerTouchEnd}
          onScroll={(event) => {
            const el = event.currentTarget;
            const action = resolveFeedScrollIndex(scrollSyncRef.current, {
              clientHeight: el.clientHeight,
              scrollTop: el.scrollTop,
              itemCount: items.length,
              activeIndex: activeRef.current,
              nowMs: performance.now(),
              maxScrollableIndex: scrollGate.gate.maxScrollableIndex,
            });
            if (action.kind === "ignore") return;
            if (action.kind === "realign") {
              el.scrollTo({ top: action.targetScrollTop, behavior: "instant" });
              return;
            }
            scrollGate.handleScrollerScroll();
            activateSlideIndex(action.nextIndex);
          }}
        >
          {items.map((video, index) => {
            if (index > scrollGate.gate.maxScrollableIndex) return null;
            if (index < active - 8 || index > active + 2) {
              return <div className="feed-slide" key={video.key} inert />;
            }

            const preloadMode = resolveSlidePreloadMode({
              index,
              active,
              settledActive,
              activeReady,
              activeBuffering,
              primeNextHls,
              primeSecondHls,
              secondPlayable: index === active + 2 && playableKeys.has(video.key),
              retainNextHls: scrollGate.retainNextHls,
              next1Ready,
              next1Playable,
              forceNextPreload: scrollGate.nextScrollDemand || (
                canWarmEarly && decoderReady && !document.hidden && index === active + 1
              ),
              saveData,
            });
            return (
              <div
                className="feed-slide"
                key={video.key}
                inert={!scrollGate.isScrollActive && active !== index}
              >
                <VideoCard
                  video={video}
                  active={active === index}
                  preloadMode={preloadMode}
                  rapidSwipe={rapid && index === active}
                  previewOnSwipe={index === active + 1 && scrollGate.previewNext && !saveData}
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
                  commentCount={commentCounts?.[video.key] ?? 0}
                  commentsOpen={commentsVideoKey === video.key}
                  onComments={onComments ? () => onComments(video) : undefined}
                  index={index}
                  onDetails={() => onDetails(video)}
                  onOpenCreator={() => onBack()}
                  onExternalOpen={onExternalOpen}
                  onPrev={index > 0 ? () => move(-1) : undefined}
                  onNext={
                    index < items.length - 1 ? () => move(1, { fromAutoNext: true }) : undefined
                  }
                  onReady={() => markReady(video.key)}
                  onPlayableChange={(playable) => handlePlayableChange(video.key, playable)}
                  onBufferHealthChange={
                    active === index
                      ? (healthy, buffering, prime) =>
                          handleBufferHealthChange(video.key, healthy, buffering, prime)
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

        {(scrollGate.showLoadingBar || scrollGate.showLoadingPill) && (
          <div
            className="feed-next-gate-indicator"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            {scrollGate.showLoadingPill && (
              <div className="feed-next-loading-pill">
                <span className="feed-next-spinner" aria-hidden="true" />
                <span>Đang tải video tiếp theo…</span>
              </div>
            )}
            {scrollGate.showLoadingBar && (
              <div className="feed-next-loading-bar" aria-hidden="true" />
            )}
          </div>
        )}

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
            className={`feed-nav-btn${scrollGate.showLoadingBar ? " is-loading-next" : ""}`}
            aria-label={
              scrollGate.showLoadingBar ? "Đang tải video tiếp theo…" : "Video tiếp theo"
            }
            title={scrollGate.showLoadingBar ? "Đang tải video tiếp theo…" : "Video tiếp theo"}
            aria-busy={scrollGate.showLoadingBar || undefined}
            disabled={!scrollGate.gate.hasNextSlide}
            onClick={() => move(1)}
          >
            <ChevronDown size={20} />
          </button>
        </div>
      </div>
    </div>
  );
}
