import {
  ArrowLeft,
  Captions,
  Ellipsis,
  Maximize,
  Minimize,
  Pause,
  Play,
  Volume2,
  VolumeX,
} from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Orientation, WarehouseVideo } from "../../shared/contracts";
import { formatPlaybackTime } from "../lib/format";
import type { SlidePreloadMode } from "../lib/preload";
import type { PlaybackSnapshot } from "../providers/playback";

const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;

interface ScreenOrientationWithLock extends ScreenOrientation {
  lock?: (orientation: string) => Promise<void>;
}

async function tryLockLandscapeOrientation(): Promise<void> {
  const orientation = window.screen?.orientation as ScreenOrientationWithLock | undefined;
  if (typeof orientation?.lock !== "function") return;
  try {
    await orientation.lock("landscape");
  } catch {
    // Unsupported on iOS Safari / desktop / portrait-locked devices; CSS 90deg rotation handles fallback
  }
}

function tryUnlockScreenOrientation(): void {
  const orientation = window.screen?.orientation as ScreenOrientationWithLock | undefined;
  if (typeof orientation?.unlock !== "function") return;
  try {
    orientation.unlock();
  } catch {
    // Ignore unlock errors
  }
}

function RotateLandscapeIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="4" y="5" width="9" height="14" rx="2" />
      <path d="M15.5 5a4.5 4.5 0 0 1 4.5 4.5" />
      <path d="m18 8 2 1.7 1.7-2" />
      <path d="M15.5 19H18a2 2 0 0 0 2-2v-3" />
    </svg>
  );
}

export interface WatchTelemetryPayload {
  videoKey: string;
  watchSec: number;
  durationSec: number | null;
  maxProgress: number;
  replays: number;
  isBeacon?: boolean;
}

export function VideoPlayer({
  video,
  active,
  preloadMode,
  muted,
  onMutedChange,
  captionsEnabled,
  onCaptionsChange,
  playbackRate,
  onPlaybackRateChange,
  autoNext,
  onAutoNextChange,
  progressTarget,
  onRetry,
  onNext,
  onReady,
  onDispose,
  onWatchCommit,
  onIntrinsicSize,
  effectiveOrientation,
  landscapeFullscreen,
  onLandscapeFullscreenChange,
  cleanView,
  onCleanViewChange,
  getFullscreenTarget,
}: {
  video: WarehouseVideo;
  active: boolean;
  preloadMode: Exclude<SlidePreloadMode, "none">;
  muted: boolean;
  onMutedChange: (muted: boolean) => void;
  captionsEnabled: boolean;
  onCaptionsChange: (enabled: boolean) => void;
  playbackRate: number;
  onPlaybackRateChange: (rate: number) => void;
  autoNext: boolean;
  onAutoNextChange: (autoNext: boolean) => void;
  progressTarget: HTMLElement | null;
  onRetry: () => void;
  onNext?: () => void;
  onReady?: () => void;
  onDispose?: () => void;
  onWatchCommit?: (payload: WatchTelemetryPayload) => void;
  onIntrinsicSize?: (width: number, height: number) => void;
  effectiveOrientation: Orientation;
  landscapeFullscreen: boolean;
  onLandscapeFullscreenChange: (value: boolean) => void;
  cleanView: boolean;
  onCleanViewChange: (value: boolean) => void;
  getFullscreenTarget: () => HTMLElement | null;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const optionsMenu = useRef<HTMLDetailsElement>(null);
  const readyNotifiedRef = useRef(false);
  const enteredNativeFsRef = useRef(false);
  const onDisposeRef = useRef(onDispose);
  onDisposeRef.current = onDispose;
  const onWatchCommitRef = useRef(onWatchCommit);
  onWatchCommitRef.current = onWatchCommit;
  const watchStatsRef = useRef({
    activeSinceMs: 0,
    watchedSec: 0,
    lastTime: 0,
    maxProgress: 0,
    replays: 0,
    durationSec: video.durationSec,
    committed: false,
  });
  const [playback, setPlayback] = useState<PlaybackSnapshot>({
    status: "loading",
    ready: false,
    currentTime: 0,
    duration: video.durationSec ?? 0,
    buffered: 0,
    muted,
  });
  const [seek, setSeek] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [hudVisible, setHudVisible] = useState(true);
  const [hudTick, setHudTick] = useState(0);
  const [viewError, setViewError] = useState("");
  const [activeTrackIndex, setActiveTrackIndex] = useState(0);

  const hasSubtitles = video.subtitles.length > 0;
  const isFullscreenActive = fullscreen || landscapeFullscreen;
  const isPlaying = playback.status === "playing" || playback.status === "buffering";

  const notifyReady = useCallback(() => {
    if (!readyNotifiedRef.current) {
      readyNotifiedRef.current = true;
      onReady?.();
    }
  }, [onReady]);

  // Track active slide watch time, completion progress, and replays; commit on swipe-away or pagehide
  useEffect(() => {
    const flushWatch = (isBeacon = false) => {
      const st = watchStatsRef.current;
      if (st.committed || st.activeSinceMs <= 0) return;
      st.committed = true;
      const wallElapsedSec = Math.max(0, (performance.now() - st.activeSinceMs) / 1000);
      // Require >= 0.35s presence to ignore rapid multi-slide fling jumps
      const effectiveWatchSec =
        st.watchedSec > 0 ? st.watchedSec : Math.min(wallElapsedSec, 2.5);
      if (wallElapsedSec < 0.35 && effectiveWatchSec < 0.35) return;
      onWatchCommitRef.current?.({
        videoKey: video.key,
        watchSec: Number(effectiveWatchSec.toFixed(2)),
        durationSec: st.durationSec,
        maxProgress: Number(Math.min(1, Math.max(0, st.maxProgress)).toFixed(3)),
        replays: st.replays,
        isBeacon,
      });
    };

    if (active) {
      watchStatsRef.current = {
        activeSinceMs: performance.now(),
        watchedSec: 0,
        lastTime: videoRef.current?.currentTime ?? 0,
        maxProgress: 0,
        replays: 0,
        durationSec: video.durationSec,
        committed: false,
      };
      const onPageHide = () => flushWatch(true);
      const onVisChange = () => {
        if (document.visibilityState === "hidden") flushWatch(true);
      };
      window.addEventListener("pagehide", onPageHide);
      document.addEventListener("visibilitychange", onVisChange);
      return () => {
        window.removeEventListener("pagehide", onPageHide);
        document.removeEventListener("visibilitychange", onVisChange);
        flushWatch(false);
      };
    }
    return undefined;
  }, [active, video.key, video.durationSec]);

  const closeOptions = () => {
    if (optionsMenu.current?.open) optionsMenu.current.open = false;
  };

  useEffect(() => {
    if (!active) return;
    const update = () => {
      const isFs = document.fullscreenElement !== null;
      setFullscreen(isFs);
      if (!isFs && enteredNativeFsRef.current) {
        enteredNativeFsRef.current = false;
        onLandscapeFullscreenChange(false);
        tryUnlockScreenOrientation();
      }
    };
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, [active, onLandscapeFullscreenChange]);

  useEffect(() => {
    if (!landscapeFullscreen) {
      setHudVisible(true);
      tryUnlockScreenOrientation();
      return;
    }
    if (!hudVisible || !isPlaying || dragging) return;
    const timer = window.setTimeout(() => {
      if (!optionsMenu.current?.open) {
        setHudVisible(false);
      }
    }, 3200);
    return () => window.clearTimeout(timer);
  }, [dragging, hudTick, hudVisible, isPlaying, landscapeFullscreen]);

  useEffect(() => {
    if (!active) return;
    const onPointerDown = (event: PointerEvent) => {
      if (optionsMenu.current?.open && !optionsMenu.current.contains(event.target as Node | null)) {
        optionsMenu.current.open = false;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && optionsMenu.current?.open) {
        optionsMenu.current.open = false;
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [active]);

  const syncTracks = useCallback(
    (element: HTMLVideoElement | null) => {
      if (!element) return;
      const tracks = element.textTracks;
      for (let i = 0; i < tracks.length; i += 1) {
        const track = tracks[i];
        if (!track) continue;
        track.mode = active && captionsEnabled && i === activeTrackIndex ? "showing" : "hidden";
      }
    },
    [active, activeTrackIndex, captionsEnabled],
  );

  // Release hardware decoder & abort in-flight Range streams cleanly on unmount
  useEffect(() => {
    const element = videoRef.current;
    return () => {
      onDisposeRef.current?.();
      if (!element) return;
      element.pause();
      element.removeAttribute("src");
      element.load();
    };
  }, []);

  // When a metadata-preloaded slide upgrades to "auto", ensure ready state notifies cascade if already buffered
  useEffect(() => {
    const element = videoRef.current;
    if (!element || active || preloadMode !== "auto") return;
    if (element.readyState >= 3) {
      notifyReady();
    }
  }, [active, notifyReady, preloadMode]);

  // Transition smoothly between preloaded (paused, muted) and active (playing) without remounting
  useEffect(() => {
    const element = videoRef.current;
    if (!element) return;

    if (!active) {
      element.pause();
      element.muted = true;
      closeOptions();
      return;
    }

    // Re-fire readiness immediately when promoting an already-buffered slide to active
    if (element.readyState >= 2) {
      onReady?.();
      setPlayback((prev) => ({
        ...prev,
        ready: true,
        duration: Number.isFinite(element.duration) ? element.duration : prev.duration,
      }));
    }

    if (element.ended) {
      element.currentTime = 0;
    }
    element.muted = muted;
    element.playbackRate = playbackRate;
    syncTracks(element);

    let cancelled = false;
    const startPlay = async () => {
      try {
        await element.play();
      } catch (err) {
        if (cancelled) return;
        const name = err instanceof DOMException ? err.name : "";
        if (name === "NotAllowedError") {
          setPlayback((prev) => ({ ...prev, status: "blocked", ready: true }));
        }
      }
    };
    void startPlay();

    return () => {
      cancelled = true;
      element.pause();
    };
    // Only re-trigger autoplay when active state or video source changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, video.videoUrl]);

  useEffect(() => {
    const element = videoRef.current;
    if (!element || !active) return;
    element.muted = muted;
    setPlayback((prev) => ({ ...prev, muted }));
  }, [active, muted]);

  useEffect(() => {
    const element = videoRef.current;
    if (!element || !active) return;
    element.playbackRate = playbackRate;
  }, [active, playbackRate]);

  useEffect(() => {
    syncTracks(videoRef.current);
  }, [syncTracks]);

  const togglePlayback = useCallback(() => {
    if (!active) return;
    const element = videoRef.current;
    if (!element) return;
    if (!element.paused && !element.ended) {
      element.pause();
    } else {
      void element.play().catch(() => {
        setPlayback((prev) => ({ ...prev, status: "blocked", ready: true }));
      });
    }
  }, [active]);

  const seekBy = useCallback(
    (deltaSeconds: number) => {
      if (!active) return;
      const element = videoRef.current;
      if (!element || !Number.isFinite(element.duration) || element.duration <= 0) return;
      const next = Math.max(0, Math.min(element.duration, element.currentTime + deltaSeconds));
      element.currentTime = next;
      setPlayback((prev) => ({ ...prev, currentTime: next }));
    },
    [active],
  );

  const enterLandscapeFullscreen = useCallback(async () => {
    closeOptions();
    setViewError("");
    setHudVisible(true);
    setHudTick((value) => value + 1);
    onLandscapeFullscreenChange(true);
    const target = getFullscreenTarget();
    if (document.fullscreenEnabled && target?.requestFullscreen) {
      try {
        await target.requestFullscreen();
        enteredNativeFsRef.current = true;
        await tryLockLandscapeOrientation();
      } catch {
        enteredNativeFsRef.current = false;
      }
    }
  }, [getFullscreenTarget, onLandscapeFullscreenChange]);

  const exitLandscapeFullscreen = useCallback(async () => {
    closeOptions();
    enteredNativeFsRef.current = false;
    onLandscapeFullscreenChange(false);
    tryUnlockScreenOrientation();
    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } catch {
        // Ignore fullscreen exit errors
      }
    }
  }, [onLandscapeFullscreenChange]);

  const toggleFullscreen = useCallback(async () => {
    closeOptions();
    setViewError("");
    if (landscapeFullscreen) {
      await exitLandscapeFullscreen();
      return;
    }
    const isMobilePortrait =
      window.matchMedia("(max-width: 650px)").matches && window.innerHeight > window.innerWidth;
    if (effectiveOrientation === "landscape" && isMobilePortrait) {
      await enterLandscapeFullscreen();
      return;
    }
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await getFullscreenTarget()?.requestFullscreen();
    } catch {
      setViewError("Trình duyệt chưa cho phép toàn màn hình.");
    }
  }, [
    effectiveOrientation,
    enterLandscapeFullscreen,
    exitLandscapeFullscreen,
    getFullscreenTarget,
    landscapeFullscreen,
  ]);

  // Keyboard shortcuts attach ONLY to the active video slide
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], dialog')) {
        return;
      }
      if (event.key === "Escape" && landscapeFullscreen && !optionsMenu.current?.open) {
        event.preventDefault();
        void exitLandscapeFullscreen();
      } else if (event.key === " " || event.code === "Space") {
        event.preventDefault();
        togglePlayback();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        seekBy(-5);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        seekBy(5);
      } else if (event.key === "m" || event.key === "M") {
        event.preventDefault();
        onMutedChange(!muted);
      } else if ((event.key === "c" || event.key === "C") && hasSubtitles) {
        event.preventDefault();
        onCaptionsChange(!captionsEnabled);
      } else if (event.key === "f" || event.key === "F") {
        event.preventDefault();
        void toggleFullscreen();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    active,
    captionsEnabled,
    exitLandscapeFullscreen,
    hasSubtitles,
    landscapeFullscreen,
    muted,
    onCaptionsChange,
    onMutedChange,
    seekBy,
    toggleFullscreen,
    togglePlayback,
  ]);

  const readBufferedEnd = (element: HTMLVideoElement): number => {
    if (element.buffered.length === 0) return 0;
    const current = element.currentTime;
    for (let i = 0; i < element.buffered.length; i += 1) {
      if (element.buffered.start(i) <= current + 0.5 && element.buffered.end(i) >= current) {
        return element.buffered.end(i);
      }
    }
    return element.buffered.end(element.buffered.length - 1);
  };

  const cycleRate = () => {
    const idx = PLAYBACK_RATES.indexOf(playbackRate as (typeof PLAYBACK_RATES)[number]);
    const next = PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length] ?? 1;
    onPlaybackRateChange(next);
  };

  const position = seek ?? Math.min(playback.currentTime, playback.duration || playback.currentTime);
  const progress = playback.duration > 0 ? Math.min(100, (position / playback.duration) * 100) : 0;
  const bufferedPct =
    playback.duration > 0 ? Math.min(100, (playback.buffered / playback.duration) * 100) : 0;
  const htmlPreload: "auto" | "metadata" =
    preloadMode === "active" || preloadMode === "auto" ? "auto" : "metadata";

  function commitSeek() {
    if (seek !== null && videoRef.current) {
      videoRef.current.currentTime = seek;
      setPlayback((prev) => ({ ...prev, currentTime: seek }));
    }
    setSeek(null);
    setDragging(false);
  }

  return (
    <div className="video-player">
      {active && (
        <div className="mobile-playback-access">
          <button
            type="button"
            className="keyboard-play-toggle"
            disabled={!playback.ready}
            onClick={togglePlayback}
          >
            {isPlaying ? "Tạm dừng video" : "Phát video"}
          </button>
        </div>
      )}
      {active && playback.ready && playback.muted && (
        <button
          type="button"
          className="mobile-sound-prompt"
          onClick={() => onMutedChange(false)}
        >
          <VolumeX size={14} aria-hidden="true" /> Chạm để bật tiếng
        </button>
      )}
      {active && landscapeFullscreen && (
        <div
          className="landscape-fs-topbar"
          data-hud-visible={hudVisible}
          onPointerDown={() => setHudTick((value) => value + 1)}
        >
          <button
            type="button"
            className="landscape-fs-back"
            aria-label="Thoát toàn màn hình ngang"
            onClick={() => void exitLandscapeFullscreen()}
          >
            <ArrowLeft size={20} />
            <span>Thu nhỏ</span>
          </button>
          <span className="landscape-fs-title">
            @{video.creator} · {video.title}
          </span>
        </div>
      )}
      <div className="player-viewport">
        <div className="native-video-surface">
          <video
            ref={videoRef}
            className="native-video-element"
            src={video.videoUrl ?? undefined}
            poster={video.posterUrl ?? undefined}
            playsInline
            preload={htmlPreload}
            loop={!autoNext}
            muted={!active || muted}
            onClick={
              active
                ? () => {
                    if (landscapeFullscreen) {
                      setHudVisible((prev) => !prev);
                      setHudTick((value) => value + 1);
                    } else {
                      togglePlayback();
                    }
                  }
                : undefined
            }
            onDoubleClick={active ? () => void toggleFullscreen() : undefined}
            onLoadedMetadata={(event) => {
              const el = event.currentTarget;
              if (el.videoWidth > 0 && el.videoHeight > 0) {
                onIntrinsicSize?.(el.videoWidth, el.videoHeight);
              }
              syncTracks(el);
              setPlayback((prev) => ({
                ...prev,
                ready: true,
                duration: Number.isFinite(el.duration) ? el.duration : prev.duration,
                buffered: readBufferedEnd(el),
              }));
            }}
            onLoadedData={() => {
              if (preloadMode === "auto" || active) notifyReady();
            }}
            onCanPlay={(event) => {
              const el = event.currentTarget;
              notifyReady();
              setPlayback((prev) => ({
                ...prev,
                ready: true,
                buffered: readBufferedEnd(el),
                status:
                  prev.status === "loading" || prev.status === "buffering"
                    ? el.paused
                      ? "paused"
                      : "playing"
                    : prev.status,
              }));
            }}
            onPlay={() =>
              setPlayback((prev) => ({ ...prev, status: "playing", ready: true }))
            }
            onPlaying={() => {
              notifyReady();
              setPlayback((prev) => ({ ...prev, status: "playing", ready: true }));
            }}
            onPause={() =>
              setPlayback((prev) => ({
                ...prev,
                status: prev.status === "error" ? "error" : "paused",
              }))
            }
            onWaiting={() => {
              if (active) setPlayback((prev) => ({ ...prev, status: "buffering" }));
            }}
            onTimeUpdate={(event) => {
              if (!active) return;
              const el = event.currentTarget;
              const cur = el.currentTime;
              const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : video.durationSec;
              const st = watchStatsRef.current;
              if (dur && dur > 0) {
                st.durationSec = dur;
                st.maxProgress = Math.max(st.maxProgress, Math.min(1, cur / dur));
              }
              const delta = cur - st.lastTime;
              if (delta > 0 && delta <= 2.5) {
                st.watchedSec += delta;
              } else if (
                dur &&
                dur >= 3 &&
                st.lastTime >= dur * 0.8 &&
                cur <= Math.min(2.0, dur * 0.25)
              ) {
                // Native HTML5 <video loop> wrapped seamlessly back to the beginning
                st.replays += 1;
              }
              st.lastTime = cur;
              setPlayback((prev) => ({
                ...prev,
                currentTime: cur,
                duration: Number.isFinite(el.duration) ? el.duration : prev.duration,
                buffered: readBufferedEnd(el),
              }));
            }}
            onProgress={(event) => {
              const el = event.currentTarget;
              setPlayback((prev) => ({
                ...prev,
                buffered: readBufferedEnd(el),
              }));
            }}
            onEnded={() => {
              if (active) {
                watchStatsRef.current.maxProgress = 1;
              }
              setPlayback((prev) => ({ ...prev, status: "ended" }));
              if (active && autoNext && onNext) onNext();
            }}
            onError={() => {
              // Do not stall lookahead cascade if a video fails to decode
              notifyReady();
              setPlayback((prev) => ({ ...prev, status: "error", ready: false }));
            }}
          >
            {active &&
              video.subtitles.map((track, idx) => (
                <track
                  key={track.url}
                  kind="subtitles"
                  src={track.url}
                  srcLang={track.lang}
                  label={track.label}
                  default={captionsEnabled && idx === activeTrackIndex}
                />
              ))}
          </video>

          {active && playback.ready && (playback.status === "paused" || (landscapeFullscreen && hudVisible)) && (
            <div className="player-center-overlay" aria-hidden={!landscapeFullscreen}>
              {landscapeFullscreen ? (
                <button
                  type="button"
                  className="player-center-badge player-center-btn"
                  aria-label={isPlaying ? "Tạm dừng video" : "Phát video"}
                  onClick={(event) => {
                    event.stopPropagation();
                    togglePlayback();
                    setHudTick((value) => value + 1);
                  }}
                >
                  {isPlaying ? (
                    <Pause size={32} fill="currentColor" />
                  ) : (
                    <Play size={34} fill="currentColor" />
                  )}
                </button>
              ) : (
                <span className="player-center-badge">
                  <Play size={34} fill="currentColor" />
                </span>
              )}
            </div>
          )}

          {active && effectiveOrientation === "landscape" && !isFullscreenActive && (
            <button
              type="button"
              className="landscape-fullscreen-pill"
              aria-label="Xem toàn màn hình ngang"
              onClick={(event) => {
                event.stopPropagation();
                void enterLandscapeFullscreen();
              }}
            >
              <RotateLandscapeIcon />
              <span>Toàn màn hình</span>
            </button>
          )}
        </div>
      </div>

      {active &&
        progressTarget &&
        createPortal(
          <div
            className="playback-slot-inner"
            data-hud-visible={landscapeFullscreen ? hudVisible : true}
            onPointerDown={() => {
              if (landscapeFullscreen) setHudTick((value) => value + 1);
            }}
          >
            <div className="playback-scrubber" data-seeking={dragging || seek !== null}>
              <span className="playback-time" aria-hidden="true">
                {formatPlaybackTime(position)} / {formatPlaybackTime(playback.duration)}
              </span>
              <input
                className="playback-progress"
                type="range"
                min={0}
                max={playback.duration || 1}
                step={0.1}
                value={position}
                aria-label="Tua video"
                aria-valuetext={`${formatPlaybackTime(position)} / ${formatPlaybackTime(playback.duration)}`}
                disabled={!playback.ready || playback.duration <= 0}
                style={
                  {
                    "--played": `${progress}%`,
                    "--buffered": `${bufferedPct}%`,
                  } as CSSProperties
                }
                onChange={(event) => setSeek(Number(event.target.value))}
                onPointerDown={() => setDragging(true)}
                onPointerUp={commitSeek}
                onPointerCancel={() => {
                  setSeek(null);
                  setDragging(false);
                }}
                onKeyUp={commitSeek}
                onBlur={commitSeek}
              />
            </div>

            <div className="player-toolbar">
              <button
                type="button"
                className="toolbar-play"
                disabled={!playback.ready}
                aria-label={isPlaying ? "Tạm dừng video" : "Phát video"}
                onClick={togglePlayback}
              >
                {isPlaying ? (
                  <Pause size={18} fill="currentColor" />
                ) : (
                  <Play size={18} fill="currentColor" />
                )}
              </button>
              <span className="toolbar-time">
                {formatPlaybackTime(position)} / {formatPlaybackTime(playback.duration)}
              </span>
              <div className="toolbar-spacer" />

              <button
                type="button"
                className="toolbar-speed"
                disabled={!playback.ready}
                aria-label={`Tốc độ phát ${playbackRate}x`}
                title="Đổi tốc độ phát"
                onClick={cycleRate}
              >
                {playbackRate}x
              </button>

              {hasSubtitles && (
                <button
                  type="button"
                  className={`toolbar-cc ${captionsEnabled ? "is-active" : ""}`}
                  aria-label={captionsEnabled ? "Tắt phụ đề" : "Bật phụ đề"}
                  aria-pressed={captionsEnabled}
                  title={
                    captionsEnabled
                      ? `Phụ đề: ${video.subtitles[activeTrackIndex]?.label ?? "Bật"}`
                      : "Bật phụ đề"
                  }
                  onClick={() => onCaptionsChange(!captionsEnabled)}
                >
                  <Captions size={18} />
                </button>
              )}

              <button
                type="button"
                className="toolbar-audio"
                disabled={!playback.ready}
                aria-label={playback.muted ? "Bật âm thanh" : "Tắt âm thanh"}
                onClick={() => onMutedChange(!playback.muted)}
              >
                {playback.muted ? <VolumeX size={18} /> : <Volume2 size={18} />}
              </button>

              <details className="player-options" ref={optionsMenu}>
                <summary aria-label="Tùy chọn video">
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
                    Ẩn thông tin video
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
                    Tự chuyển video tiếp theo
                  </label>
                  {hasSubtitles && (
                    <label>
                      <input
                        type="checkbox"
                        checked={captionsEnabled}
                        onChange={(event) => {
                          onCaptionsChange(event.target.checked);
                          closeOptions();
                        }}
                      />
                      Hiện phụ đề ({video.subtitles[activeTrackIndex]?.label})
                    </label>
                  )}
                  {video.subtitles.length > 1 && (
                    <button
                      type="button"
                      onClick={() => {
                        setActiveTrackIndex((prev) => (prev + 1) % video.subtitles.length);
                        onCaptionsChange(true);
                        closeOptions();
                      }}
                    >
                      Đổi ngôn ngữ phụ đề ({video.subtitles.length})
                    </button>
                  )}
                  <button
                    type="button"
                    className="mobile-only-option"
                    onClick={() => {
                      cycleRate();
                      closeOptions();
                    }}
                  >
                    Tốc độ phát: {playbackRate}x
                  </button>
                  <button
                    type="button"
                    className="mobile-only-option"
                    disabled={!playback.ready}
                    onClick={() => {
                      onMutedChange(!playback.muted);
                      closeOptions();
                    }}
                  >
                    {playback.muted ? "Bật âm thanh" : "Tắt âm thanh"}
                  </button>
                  {(document.fullscreenEnabled || effectiveOrientation === "landscape") && (
                    <button type="button" onClick={() => void toggleFullscreen()}>
                      {isFullscreenActive ? "Thoát toàn màn hình" : "Toàn màn hình"}
                    </button>
                  )}
                </div>
              </details>

              {(document.fullscreenEnabled || isFullscreenActive) && (
                <button
                  type="button"
                  className="toolbar-fullscreen"
                  aria-label={isFullscreenActive ? "Thoát toàn màn hình" : "Toàn màn hình"}
                  onClick={() => void toggleFullscreen()}
                >
                  {isFullscreenActive ? <Minimize size={18} /> : <Maximize size={18} />}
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

      {active && (
        <div className="playback-message" role="status" data-playback-state={playback.status}>
          {playback.status === "error"
            ? `Không phát được tệp video (${video.videoCodec ?? "mp4"}). Trình duyệt có thể chưa hỗ trợ codec này.`
            : playback.status === "blocked"
              ? "Nhấn phát để tiếp tục; trình duyệt đang chặn tự phát."
              : playback.status === "loading" && !playback.ready
                ? "Đang tải video từ kho…"
                : playback.status === "buffering"
                  ? "Đang đệm video…"
                  : ""}
          {playback.status === "blocked" && (
            <button type="button" className="text-button" onClick={togglePlayback}>
              Phát ngay
            </button>
          )}
          {playback.status === "error" && (
            <>
              <button type="button" className="text-button" onClick={onRetry}>
                Thử lại
              </button>
              {onNext && (
                <button type="button" className="text-button" onClick={onNext}>
                  Video tiếp
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
