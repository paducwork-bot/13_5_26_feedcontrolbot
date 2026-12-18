import { PlaybackCoverage } from "../lib/playback-coverage";
import {
  ArrowLeft,
  Captions,
  ChevronLeft,
  Ellipsis,
  FastForward,
  List,
  Maximize,
  Minimize,
  Pause,
  Play,
  Rewind,
  Settings,
  VolumeX,
} from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  lazy,
  type PointerEvent as ReactPointerEvent,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  type ClozeExerciseCard,
  type ExerciseAttemptResponse,
  type Orientation,
  resolveVideoTargetLanguage,
  type SubtitleCue,
  type SystemVolumeSource,
  type WarehouseVideo,
  type WatchExitDirection,
  type WatchMicroSignals,
} from "../../shared/contracts";
import { api } from "../lib/api";
import { isDocumentFullscreen } from "../lib/feed-scroller";
import { formatPlaybackTime } from "../lib/format";
import { autoLevelCap, initialBandwidth, mediaLink, reportSegment, subscribeMediaLink } from "../lib/media-network";
import {
  computeHoldStepTime,
  computeHoldSpeedOutwardStep,
  exceededMobileLongPressSlop,
  getOrderedHoldSpeedRates,
  isInteractiveLongPressTarget,
  isLongPressEligibleNow,
  MOBILE_HOLD_SPEED_DEFAULT_INDEX,
  MOBILE_HOLD_SPEED_DELAY_MS,
  MOBILE_HOLD_SPEED_RATE,
  MOBILE_SETTINGS_LONG_PRESS_MS,
  type MobileHoldSeekDirection,
  type MobileHoldSpeedRate,
  type MobileLongPressZone,
  resolveHoldSeekHlsBufferSeconds,
  resolveHoldSeekSpeed,
  resolveMobileLongPressZone,
  triggerMobileHaptic,
} from "../lib/mobile-long-press";
import {
  clampSeekTime,
  isPortraitRotatedLandscapeFullscreen,
  resolveScrubberKeyboardTarget,
  resolveScrubberTimeFromPoint,
  resolveSeekableDuration,
} from "../lib/playback-scrubber";
import {
  canPrimeNextHls,
  isVideoElementPlayable,
  PREVIEW_SECONDS,
  type SlidePreloadMode,
} from "../lib/preload";
import { useSubtitleSettings } from "../lib/subtitle-settings-context";
import { hasIosCache, takeIosSeek } from "../lib/ios-media";
import { alignHlsPreview, startSwipePreview } from "../lib/swipe-preview";
import { useMediaSession } from "../lib/use-media-session";
import { useSubtitleTimeline } from "../lib/use-subtitle-timeline";
import { type HardwareVolumeChangeEvent, toPerceptualGain } from "../lib/use-system-volume";
import {
  buildSwBypassMediaUrl,
  invalidateAcceleratorMediaUrl,
  isBufferHealthyForPreload,
  isVideoHlsReady,
  loadHlsModule,
  loadVideoQualityMode,
  preferNativeHls,
  reportActivePlaybackPosition,
  reportObservedHlsHeight,
  resolveHlsBackBufferLength,
  resolveHlsLevelIndex,
  resolveHlsMasterUrl,
  resolvePosterImageUrl,
  resolveVideoStreamUrl,
  saveVideoQualityMode,
  subscribeHlsReady,
  type VideoQualityMode,
} from "../lib/video-accelerator";
import type { PlaybackSnapshot } from "../providers/playback";
import { MidVideoCheckOverlay } from "./mid-video-check-overlay";
import { MobilePlaybackSheet } from "./mobile-playback-sheet";
import { SubtitleOverlay } from "./subtitle-overlay";
import { VolumeControl } from "./volume-control";

const SubtitleListPanel = lazy(() =>
  import("./subtitle-list-panel").then((mod) => ({ default: mod.SubtitleListPanel })),
);
const SubtitleSettingsModal = lazy(() =>
  import("./subtitle-settings-modal").then((mod) => ({ default: mod.SubtitleSettingsModal })),
);

// Leave room above the 5s queue threshold without pulling 30s on every skip.
const ACTIVE_HLS_BUFFER_SECONDS = 8;
const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;
const QUALITY_MODES: readonly VideoQualityMode[] = ["auto", "1440p", "1080p", "540p", "original"];

interface HlsControllerLike {
  autoLevelCapping: number;
  loadSource(url: string): void;
  attachMedia(media: HTMLMediaElement): void;
  startLoad(): void;
  stopLoad(): void;
  pauseBuffering(): void;
  resumeBuffering(): void;
  recoverMediaError(): void;
  destroy(): void;
  currentLevel: number;
  nextLevel: number;
  levels: Array<{ height?: number; width?: number; bitrate?: number }>;
  config?: { maxBufferLength?: number; maxMaxBufferLength?: number };
  on(event: string, listener: (...args: any[]) => void): void;
}

interface HoldSeekSession {
  mode: MobileHoldSeekDirection;
  pointerId: number | null;
  rotated90: boolean;
  edgeMin: number;
  edgeMax: number;
  anchorPos: number;
  stepOut: number;
  rateIndex: number;
  rate: MobileHoldSpeedRate;
  stepping: boolean;
  maxNativeRate: number;
  wasPlaying: boolean;
  startTime: number;
  virtualTime: number;
  lastTickMs: number;
  lastMediaSeekMs: number;
  lastAppliedTime: number;
  lastUiSyncMs: number;
  probeStartWallMs: number;
  probeStartMediaSec: number;
  hitBoundary: boolean;
  rafId: number | null;
}

const HOLD_SEEK_PROBE_MIN_SEC = 0.55;
const HOLD_SEEK_PROBE_MIN_RATIO = 0.6;
const HOLD_SEEK_STEP_MAX_ELAPSED_MS = 250;

function readBufferedEnd(element: HTMLVideoElement): number {
  if (element.buffered.length === 0) return 0;
  const current = element.currentTime;
  for (let i = 0; i < element.buffered.length; i += 1) {
    if (element.buffered.start(i) <= current + 0.5 && element.buffered.end(i) >= current) {
      return element.buffered.end(i);
    }
  }
  // A disjoint range after seeking cannot keep the current position playing.
  return 0;
}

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

export interface SlideNavigationTracker {
  wasEnteredFromNext: (slideIndex: number) => boolean;
  getExitDirection: (slideIndex: number) => WatchExitDirection;
}

export interface WatchTelemetryPayload {
  decisionId?: string;
  videoKey: string;
  watchSec: number;
  durationSec: number | null;
  maxProgress: number;
  coveredSec?: number;
  replays: number;
  signals?: WatchMicroSignals;
  isBeacon?: boolean;
}

export function VideoPlayer({
  video,
  active,
  previewOnSwipe = false,
  rapidSwipe = false,
  slideIndex = 0,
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
  captionsEnabled,
  onCaptionsChange,
  playbackRate,
  onPlaybackRateChange,
  autoNext,
  onAutoNextChange,
  progressTarget,
  onRetry,
  onPrev,
  onNext,
  onReady,
  onPlayableChange,
  onBufferHealthChange,
  onDispose,
  onWatchCommit,
  navigationTracker,
  onIntrinsicSize,
  effectiveOrientation,
  landscapeFullscreen,
  onLandscapeFullscreenChange,
  cleanView,
  onCleanViewChange,
  onDetails,
  onOpenCreator,
  getFullscreenTarget,
  midVideoEnabled = false,
  onMidVideoExerciseResult,
  onMuteMidVideoForSession,
}: {
  video: WarehouseVideo;
  active: boolean;
  previewOnSwipe?: boolean;
  rapidSwipe?: boolean;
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
  captionsEnabled: boolean;
  onCaptionsChange: (enabled: boolean) => void;
  playbackRate: number;
  onPlaybackRateChange: (rate: number) => void;
  autoNext: boolean;
  onAutoNextChange: (autoNext: boolean) => void;
  progressTarget: HTMLElement | null;
  onRetry: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onReady?: () => void;
  onPlayableChange?: (playable: boolean) => void;
  onBufferHealthChange?: (healthy: boolean, buffering: boolean, primeNextHls: boolean) => void;
  onDispose?: () => void;
  onWatchCommit?: (payload: WatchTelemetryPayload) => void;
  navigationTracker?: SlideNavigationTracker;
  onIntrinsicSize?: (width: number, height: number) => void;
  effectiveOrientation: Orientation;
  landscapeFullscreen: boolean;
  onLandscapeFullscreenChange: (value: boolean) => void;
  cleanView: boolean;
  onCleanViewChange: (value: boolean) => void;
  onDetails?: () => void;
  onOpenCreator?: () => void;
  getFullscreenTarget: () => HTMLElement | null;
  midVideoEnabled?: boolean;
  onMidVideoExerciseResult?: (res: ExerciseAttemptResponse) => void;
  onMuteMidVideoForSession?: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const optionsMenu = useRef<HTMLDetailsElement>(null);
  const readyNotifiedRef = useRef(false);
  const playableReportedRef = useRef(false);
  const onPlayableChangeRef = useRef(onPlayableChange);
  onPlayableChangeRef.current = onPlayableChange;
  const backgroundRetryCountRef = useRef(0);
  const backgroundRetryTimerRef = useRef<number | null>(null);
  const lastBufferHealthRef = useRef({
    healthy: false,
    buffering: false,
    primeNextHls: false,
  });
  const onBufferHealthChangeRef = useRef(onBufferHealthChange);
  onBufferHealthChangeRef.current = onBufferHealthChange;
  const enteredNativeFsRef = useRef(false);
  const onDisposeRef = useRef(onDispose);
  onDisposeRef.current = onDispose;
  const onWatchCommitRef = useRef(onWatchCommit);
  onWatchCommitRef.current = onWatchCommit;
  const navigationTrackerRef = useRef(navigationTracker);
  navigationTrackerRef.current = navigationTracker;
  const slideIndexRef = useRef(slideIndex);
  slideIndexRef.current = slideIndex;
  const volumeDragStartRef = useRef<number | null>(null);
  const effectiveVolumeRef = useRef(muted ? 0 : volume);
  const lastExternalSeqRef = useRef(externalVolumeChange?.seq ?? 0);
  const prevSyncedRef = useRef(systemVolumeSynced);
  const watchStatsRef = useRef({
    activeSegmentStartMs: 0,
    accumulatedDwellMs: 0,
    watchedSec: 0,
    coverage: new PlaybackCoverage(),
    lastTime: 0,
    maxProgress: 0,
    replays: 0,
    wasEnded: false,
    pauseCount: 0,
    pauseSec: 0,
    pausedAtMs: 0,
    seekBackCount: 0,
    seekForwardCount: 0,
    unmuteCount: 0,
    muteCount: 0,
    volumeUpCount: 0,
    volumeDownCount: 0,
    initialVolume: muted ? 0 : volume,
    currentVolume: muted ? 0 : volume,
    returnedFromNext: false,
    fullscreenEntered: false,
    slowdownUsed: false,
    speedupUsed: false,
    subtitleInteractions: 0,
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
  const [scrubberEl, setScrubberEl] = useState<HTMLDivElement | null>(null);
  const scrubberElRef = useRef<HTMLDivElement | null>(null);
  scrubberElRef.current = scrubberEl;
  const scrubStateRef = useRef<{
    mode: "touch" | "pointer";
    id: number;
    targetSec: number;
  } | null>(null);
  const detachTouchScrubRef = useRef<(() => void) | null>(null);
  const pendingSeekRef = useRef<{ targetSec: number; untilMs: number } | null>(null);
  const playbackDurationRef = useRef(0);
  playbackDurationRef.current = playback.duration;
  const playbackRateRef = useRef(playbackRate);
  playbackRateRef.current = playbackRate;
  const rateEnforceRef = useRef<{ target: number; count: number }>({ target: 1, count: 0 });
  const landscapeFullscreenRef = useRef(landscapeFullscreen);
  landscapeFullscreenRef.current = landscapeFullscreen;
  const [holdSeekMode, setHoldSeekMode] = useState<MobileHoldSeekDirection | null>(null);
  const [holdSeekRate, setHoldSeekRate] = useState<MobileHoldSpeedRate>(MOBILE_HOLD_SPEED_RATE);
  const [holdSeekTime, setHoldSeekTime] = useState<number | null>(null);
  const holdSeekRef = useRef<HoldSeekSession | null>(null);
  const [fullscreen, setFullscreen] = useState(() => isDocumentFullscreen());
  const [hudVisible, setHudVisible] = useState(true);
  const [hudTick, setHudTick] = useState(0);
  const [viewError, setViewError] = useState("");
  const [activeTrackIndex, setActiveTrackIndex] = useState(0);
  const [creatorPullPx, setCreatorPullPx] = useState(0);
  const [subtitleListOpen, setSubtitleListOpen] = useState(false);
  const [subtitleSettingsOpen, setSubtitleSettingsOpen] = useState(false);
  const [mobileSettingsOpen, setMobileSettingsOpen] = useState(false);
  const [checkpoints, setCheckpoints] = useState<ClozeExerciseCard[]>([]);
  const [activeCheckpoint, setActiveCheckpoint] = useState<ClozeExerciseCard | null>(null);
  const [replayingCheckpoint, setReplayingCheckpoint] = useState(false);
  const fetchedCheckpointsKeyRef = useRef<string | null>(null);
  const triggeredCheckpointIdsRef = useRef<Set<string>>(new Set());
  const pausedByCheckpointRef = useRef(false);
  const checkpointReplayEndRef = useRef<number | null>(null);
  const [activeCue, setActiveCue] = useState<SubtitleCue | null>(null);
  const [autoplayMutedFallback, setAutoplayMutedFallback] = useState(false);
  const [showBufferingBadge, setShowBufferingBadge] = useState(false);
  const [bypassSw, setBypassSw] = useState(false);
  const [mediaErrorCode, setMediaErrorCode] = useState<number | null>(null);
  const [qualityMode, setQualityMode] = useState<VideoQualityMode>(() => loadVideoQualityMode());
  const [hlsFallbackToMp4, setHlsFallbackToMp4] = useState(false);
  const [hlsActiveHeight, setHlsActiveHeight] = useState<number | null>(null);
  const hlsMasterUrl = resolveHlsMasterUrl(video);
  const [useHlsSession, setUseHlsSession] = useState<boolean>(
    () => loadVideoQualityMode() !== "original" && Boolean(hlsMasterUrl) && isVideoHlsReady(video),
  );
  const hlsInstanceRef = useRef<HlsControllerLike | null>(null);
  const hlsStartedLoadRef = useRef(false);
  // Leave headroom for one more network round trip without starting a
  // second segment on every short skip. Restore the normal target on settle.
  const activeBufferTarget =
    rapidSwipe && playbackRate <= 1
      ? qualityMode === "auto" ? 1.4 : 3
      : ACTIVE_HLS_BUFFER_SECONDS;
  const bufferTargetRef = useRef(activeBufferTarget);
  bufferTargetRef.current = activeBufferTarget;
  const activeRef = useRef(active);
  activeRef.current = active;
  const preloadModeRef = useRef(preloadMode);
  preloadModeRef.current = preloadMode;
  const qualityModeRef = useRef(qualityMode);
  qualityModeRef.current = qualityMode;
  const playbackReadyRef = useRef(false);
  playbackReadyRef.current = playback.ready;
  const needsReloadOnActiveRef = useRef(false);
  const autoRecoveryAttemptRef = useRef(0);
  const resumeTimeAfterRecoveryRef = useRef<number | null>(null);
  const networkRetryTimerRef = useRef<number | null>(null);
  const pausedByTabHideRef = useRef(false);
  const baseVideoSrc = resolveVideoStreamUrl(video);
  const effectiveVideoSrc = bypassSw ? buildSwBypassMediaUrl(baseVideoSrc) : baseVideoSrc;
  const activeUseHls =
    !hlsFallbackToMp4 && qualityMode !== "original" && Boolean(hlsMasterUrl) && useHlsSession;
  const nativeHls = activeUseHls && preferNativeHls(qualityMode);
  const mediaSrc = activeUseHls ? (nativeHls ? hlsMasterUrl : null) : effectiveVideoSrc;
  const {
    settings: subtitleSettings,
    updateSettings: updateSubtitleSettings,
    resetSettings: resetSubtitleSettings,
  } = useSubtitleSettings();
  const viewportRef = useRef<HTMLDivElement>(null);
  const suppressClickRef = useRef(false);
  const suppressClickUntilRef = useRef(0);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStateRef = useRef<{
    pointerId: number | null;
    startX: number;
    startY: number;
    currentX: number;
    currentY: number;
    triggered: boolean;
    zone: MobileLongPressZone;
  }>({
    pointerId: null,
    startX: 0,
    startY: 0,
    currentX: 0,
    currentY: 0,
    triggered: false,
    zone: "center",
  });
  const swipeStateRef = useRef<{
    pointerId: number | null;
    startX: number;
    startY: number;
    startTime: number;
    axis: "none" | "horizontal" | "vertical";
  }>({
    pointerId: null,
    startX: 0,
    startY: 0,
    startTime: 0,
    axis: "none",
  });

  const getDesiredPlaybackRate = useCallback((): number => {
    const hs = holdSeekRef.current;
    if (hs?.mode === "forward" && !hs.stepping) return hs.rate;
    return playbackRateRef.current;
  }, []);

  const applyElementPlaybackRate = useCallback(
    (element: HTMLVideoElement, rate: number, resetRetry = true): boolean => {
      if (!Number.isFinite(rate) || rate <= 0) return false;
      if (resetRetry || Math.abs(rateEnforceRef.current.target - rate) > 0.001) {
        rateEnforceRef.current = { target: rate, count: 0 };
      }
      try {
        if (Math.abs(element.defaultPlaybackRate - rate) > 0.001) {
          element.defaultPlaybackRate = rate;
        }
      } catch {
        // Ignore unsupported defaultPlaybackRate assignments
      }
      try {
        if (Math.abs(element.playbackRate - rate) > 0.001) {
          element.playbackRate = rate;
        }
        return Math.abs(element.playbackRate - rate) <= 0.1;
      } catch {
        return false;
      }
    },
    [],
  );

  const syncHoldHlsBuffer = useCallback((rate: number | null) => {
    const hls = hlsInstanceRef.current;
    if (!hls?.config) return;
    const base = activeRef.current ? bufferTargetRef.current : PREVIEW_SECONDS;
    const seconds = rate !== null ? resolveHoldSeekHlsBufferSeconds(rate, base) : base;
    hls.config.maxBufferLength = seconds;
    hls.config.maxMaxBufferLength = seconds;
    if (rate !== null && activeRef.current) {
      hls.resumeBuffering();
    }
  }, []);

  const enterHoldStepping = useCallback(
    (vid: HTMLVideoElement, state: HoldSeekSession, now: number) => {
      state.stepping = true;
      const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : state.virtualTime;
      state.virtualTime = cur;
      state.lastTickMs = now;
      state.lastMediaSeekMs = now;
      state.lastAppliedTime = cur;
      state.lastUiSyncMs = now;
      state.hitBoundary = false;
      if (!vid.paused) {
        vid.pause();
      }
      setHoldSeekTime(cur);
    },
    [],
  );

  const hasSubtitles = video.subtitles.length > 0;
  const subtitlesOn = hasSubtitles && subtitleSettings.enableVideoLearning;
  const effectiveTrackIndex = hasSubtitles ? Math.min(activeTrackIndex, video.subtitles.length - 1) : 0;
  const resolvedTargetLang = resolveVideoTargetLanguage(subtitleSettings);
  const {
    timeline: subtitleTimeline,
    loading: subtitleLoading,
    loadingMore: subtitleLoadingMore,
    translating: subtitleTranslating,
    totalCues: subtitleTotalCues,
    translatedCount: subtitleTranslatedCount,
    error: subtitleError,
    warmWindowAround,
    warmCueRange,
    retry: retrySubtitleTimeline,
  } = useSubtitleTimeline({
    video,
    active,
    prefetch: !active && preloadMode === "auto",
    enabled: subtitlesOn || subtitleListOpen || subtitleSettingsOpen,
    trackIndex: effectiveTrackIndex,
    targetLang: resolvedTargetLang,
    needTranslation:
      subtitleSettings.videoShowTranslation ||
      subtitleSettings.videoSubtitleListShowTranslation ||
      subtitleSettings.videoShowMiniDictionary,
    needPronunciation:
      subtitleSettings.videoShowPronunciation ||
      subtitleSettings.videoSubtitleListShowPronunciation,
    needGlossAlignment: subtitleSettings.videoShowMiniDictionary,
  });
  const isFullscreenActive = fullscreen || landscapeFullscreen;
  const isPlaying = playback.status === "playing" || playback.status === "buffering";

  // Delay visual buffering badge by 400ms so brief decoder/seek handoffs stay visually seamless like TikTok
  useEffect(() => {
    if (!active || playback.status !== "buffering") {
      setShowBufferingBadge(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setShowBufferingBadge(true);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [active, playback.status]);

  useEffect(() => {
    setBypassSw(false);
    setMediaErrorCode(null);
    setHlsFallbackToMp4(false);
    setHlsActiveHeight(null);
    const savedQuality = loadVideoQualityMode();
    setQualityMode(savedQuality);
    setUseHlsSession(
      savedQuality !== "original" && Boolean(resolveHlsMasterUrl(video)) && isVideoHlsReady(video),
    );
    needsReloadOnActiveRef.current = false;
    autoRecoveryAttemptRef.current = 0;
    resumeTimeAfterRecoveryRef.current = null;
    readyNotifiedRef.current = false;
    playableReportedRef.current = false;
    backgroundRetryCountRef.current = 0;
    if (backgroundRetryTimerRef.current !== null) {
      window.clearTimeout(backgroundRetryTimerRef.current);
      backgroundRetryTimerRef.current = null;
    }
    if (networkRetryTimerRef.current !== null) {
      window.clearTimeout(networkRetryTimerRef.current);
      networkRetryTimerRef.current = null;
    }
    return () => {
      if (backgroundRetryTimerRef.current !== null) {
        window.clearTimeout(backgroundRetryTimerRef.current);
        backgroundRetryTimerRef.current = null;
      }
      if (networkRetryTimerRef.current !== null) {
        window.clearTimeout(networkRetryTimerRef.current);
        networkRetryTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video.key]);

  // Promote an inactive/unstarted slide to HLS ABR as soon as the server finishes transcoding it
  useEffect(() => {
    if (!hlsMasterUrl || useHlsSession) return;
    const maybeAdoptHls = () => {
      if (qualityModeRef.current === "original") return;
      if (activeRef.current && playbackReadyRef.current) return;
      // Keep an already-playable off-screen MP4 intact so scrolling down stays 0ms instant
      if (!activeRef.current && playableReportedRef.current) return;
      if (isVideoHlsReady(video)) {
        setUseHlsSession(true);
      }
    };
    maybeAdoptHls();
    return subscribeHlsReady(maybeAdoptHls);
  }, [hlsMasterUrl, useHlsSession, video]);

  // Attach hls.js only for managed playback. Native players use the video src directly.
  useEffect(() => {
    const element = videoRef.current;
    if (!element || !activeUseHls || nativeHls || !hlsMasterUrl) {
      if (hlsInstanceRef.current) {
        hlsInstanceRef.current.destroy();
        hlsInstanceRef.current = null;
      }
      setHlsActiveHeight(null);
      return;
    }

    let cancelled = false;
    let fatalRecoveryCount = 0;
    let nativeAlternative: HTMLSourceElement | undefined;

    const attach = async () => {
      try {
        const mod = await loadHlsModule();
        if (cancelled) return;
        const HlsCtor = mod.default;

        if (HlsCtor.isSupported()) {
          const initialMode = qualityModeRef.current;
          const shouldStartLoadNow = activeRef.current || preloadModeRef.current === "auto";
          hlsStartedLoadRef.current = shouldStartLoadNow;
          const hls = new HlsCtor({
            startLevel: initialMode === "1440p" || initialMode === "1080p" ? -1 : 0,
            autoStartLoad: shouldStartLoadNow,
            enableWorker: true,
            lowLatencyMode: false,
            maxBufferLength: activeRef.current ? bufferTargetRef.current : PREVIEW_SECONDS,
            maxMaxBufferLength: activeRef.current ? bufferTargetRef.current : PREVIEW_SECONDS,
            backBufferLength: resolveHlsBackBufferLength(),
            abrEwmaDefaultEstimate: initialBandwidth(),
            xhrSetup: (xhr: XMLHttpRequest) => {
              xhr.withCredentials = true;
            },
          });
          hlsInstanceRef.current = hls as unknown as HlsControllerLike;

          hls.on(HlsCtor.Events.MANIFEST_PARSED, () => {
            if (cancelled) return;
            const curMode = qualityModeRef.current;
            hls.autoLevelCapping = autoLevelCap(curMode, mediaLink(), !activeRef.current);
            // Assigning currentLevel = -1 here restarts the opening fragment
            // as a bandwidth probe, sometimes downloading it in two tiers.
            if (curMode !== "auto") hls.currentLevel = resolveHlsLevelIndex(hls.levels, curMode);
            if ((activeRef.current || preloadModeRef.current === "auto") && !hlsStartedLoadRef.current) {
              hlsStartedLoadRef.current = true;
              hls.startLoad();
            }
            if (activeRef.current) {
              if (typeof document !== "undefined" && document.visibilityState === "hidden") {
                pausedByTabHideRef.current = true;
              } else {
                applyElementPlaybackRate(element, getDesiredPlaybackRate());
                void element
                  .play()
                  .then(() => {
                    if (!cancelled && activeRef.current) {
                      applyElementPlaybackRate(element, getDesiredPlaybackRate());
                    }
                  })
                  .catch(() => {});
              }
            }
          });

          hls.on(HlsCtor.Events.FRAG_LOADED, (_event, { frag, payload, networkDetails }) => {
            if (cancelled || !activeRef.current || frag.type !== "main" ||
                frag.sn === "initSegment" || !(networkDetails instanceof XMLHttpRequest) ||
                networkDetails.getResponseHeader("X-Rub-Accel")) return;
            const { start, first, end } = frag.stats.loading;
            const joined = Number(networkDetails.getResponseHeader("X-Rub-Join-Ms")) || 0;
            reportSegment(payload.byteLength, end - start, first - start, joined);
          });

          // HLS segments can be slightly shorter than the nominal 2s. Stop
          // after the first media fragment without flushing the decoded frame.
          hls.on(HlsCtor.Events.FRAG_BUFFERED, (_event, { frag }) => {
            if (
              !cancelled &&
              !activeRef.current &&
              frag.type === "main" &&
              frag.sn !== "initSegment"
            ) {
              hls.pauseBuffering();
            }
          });

          hls.on(HlsCtor.Events.LEVEL_SWITCHED, (_evt: unknown, data: { level: number }) => {
            if (cancelled) return;
            const lvl = hls.levels[data.level];
            if (lvl?.width && lvl?.height) {
              const shortSide = Math.min(lvl.width, lvl.height);
              setHlsActiveHeight(shortSide);
              if (activeRef.current) reportObservedHlsHeight(shortSide);
            } else if (lvl?.height) {
              setHlsActiveHeight(lvl.height);
              reportObservedHlsHeight(lvl.height);
            }
          });

          hls.on(
            HlsCtor.Events.ERROR,
            (_evt: unknown, data: { fatal?: boolean; type?: string }) => {
              if (cancelled || !data?.fatal) return;
              if (fatalRecoveryCount < 1) {
                fatalRecoveryCount += 1;
                if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR) {
                  hls.startLoad();
                  return;
                }
                if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR) {
                  hls.recoverMediaError();
                  return;
                }
              }
              if (element.currentTime > 0.2) {
                resumeTimeAfterRecoveryRef.current = element.currentTime;
              }
              invalidateAcceleratorMediaUrl(baseVideoSrc);
              hls.destroy();
              hlsInstanceRef.current = null;
              setHlsFallbackToMp4(true);
            },
          );

          hls.loadSource(hlsMasterUrl);
          hls.attachMedia(element);
          // hls.js inserts the managed blob source first. Safari can then
          // select a native alternative for AirPlay without replacing it on
          // normal swipes. The app shell keeps its existing routing policy.
          if (
            !hasIosCache() &&
            "ManagedMediaSource" in window &&
            element.querySelector('source[src^="blob:"]') &&
            element.canPlayType("application/vnd.apple.mpegurl")
          ) {
            nativeAlternative = document.createElement("source");
            nativeAlternative.type = "application/vnd.apple.mpegurl";
            nativeAlternative.src = hlsMasterUrl;
            element.appendChild(nativeAlternative);
            element.disableRemotePlayback = false;
          }
          return;
        }

        // Native HLS fallback (iOS Safari / macOS Safari when MSE unavailable)
        if (element.canPlayType("application/vnd.apple.mpegurl")) {
          element.src = hlsMasterUrl;
          element.load();
          if (activeRef.current) {
            if (typeof document !== "undefined" && document.visibilityState === "hidden") {
              pausedByTabHideRef.current = true;
            } else {
              applyElementPlaybackRate(element, getDesiredPlaybackRate());
              void element
                .play()
                .then(() => {
                  if (!cancelled && activeRef.current) {
                    applyElementPlaybackRate(element, getDesiredPlaybackRate());
                  }
                })
                .catch(() => {});
            }
          }
          return;
        }

        setHlsFallbackToMp4(true);
      } catch {
        if (!cancelled) {
          setHlsFallbackToMp4(true);
        }
      }
    };

    void attach();

    return () => {
      cancelled = true;
      nativeAlternative?.remove();
      hlsStartedLoadRef.current = false;
      if (hlsInstanceRef.current) {
        hlsInstanceRef.current.destroy();
        hlsInstanceRef.current = null;
      }
      setHlsActiveHeight(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeUseHls, hlsMasterUrl, nativeHls]);

  // Expand HLS buffer budget and start loading when an off-screen/metadata slide activates or upgrades to "auto"
  useEffect(() => {
    const hls = hlsInstanceRef.current;
    if (!hls || !activeUseHls) return;
    if (hls.config) {
      const base = active ? activeBufferTarget : PREVIEW_SECONDS;
      const hs = holdSeekRef.current;
      const seconds =
        active && hs?.mode === "forward" ? resolveHoldSeekHlsBufferSeconds(hs.rate, base) : base;
      hls.config.maxBufferLength = seconds;
      hls.config.maxMaxBufferLength = seconds;
    }
    const cap = autoLevelCap(qualityModeRef.current, mediaLink(), !active);
    if (hls.autoLevelCapping !== cap) hls.autoLevelCapping = cap;
    if (active) hls.resumeBuffering();
    else if (preloadMode === "metadata") {
      // A skipped clip can still be fetching its first segment. Release that
      // transfer and keep its media element for a possible reverse swipe.
      if (!playableReportedRef.current && hlsStartedLoadRef.current && hls.levels.length) {
        hls.stopLoad();
        hlsStartedLoadRef.current = false;
      } else {
        hls.pauseBuffering();
      }
    } else if (!playableReportedRef.current) hls.resumeBuffering();
    if ((active || preloadMode === "auto") && !hlsStartedLoadRef.current) {
      hlsStartedLoadRef.current = true;
      hls.startLoad();
    }
  }, [active, activeBufferTarget, activeUseHls, preloadMode]);

  // Apply in-place ABR tier switches (auto / 1440p / 1080p / 540p) without reloading the video
  useEffect(() => {
    if (!activeUseHls || nativeHls) return;
    const updateCap = () => {
      const player = hlsInstanceRef.current;
      if (!player) return;
      const cap = autoLevelCap(qualityMode, mediaLink(), !activeRef.current);
      if (player.autoLevelCapping !== cap) player.autoLevelCapping = cap;
    };
    updateCap();
    const hls = hlsInstanceRef.current;
    if (hls) hls.nextLevel = resolveHlsLevelIndex(hls.levels, qualityMode);
    return subscribeMediaLink(updateCap);
  }, [activeUseHls, nativeHls, qualityMode]);

  useEffect(() => {
    setActiveTrackIndex(0);
    setActiveCue(null);
    if (!active) {
      setSubtitleListOpen(false);
      setSubtitleSettingsOpen(false);
      setMobileSettingsOpen(false);
    }
  }, [active, video.key]);

  useEffect(() => {
    if (!subtitleSettings.videoShowSubtitleList && subtitleListOpen) {
      setSubtitleListOpen(false);
    }
  }, [subtitleListOpen, subtitleSettings.videoShowSubtitleList]);

  useEffect(() => {
    if (subtitleListOpen && !subtitleTimeline && !subtitleLoading && subtitleError) {
      retrySubtitleTimeline();
    }
  }, [
    retrySubtitleTimeline,
    subtitleError,
    subtitleListOpen,
    subtitleLoading,
    subtitleTimeline,
  ]);

  const toggleSubtitlesMaster = useCallback(() => {
    const next = !subtitleSettings.enableVideoLearning;
    if (next && active) {
      watchStatsRef.current.subtitleInteractions += 1;
    }
    updateSubtitleSettings({ enableVideoLearning: next });
    onCaptionsChange(next);
  }, [active, onCaptionsChange, subtitleSettings.enableVideoLearning, updateSubtitleSettings]);

  const recordSubtitleInteraction = useCallback(
    (kind: "lookup" | "seek_back" | "seek_forward" | "copy") => {
      if (!active) return;
      const st = watchStatsRef.current;
      st.subtitleInteractions += 1;
      if (kind === "seek_back") {
        st.seekBackCount += 1;
      } else if (kind === "seek_forward") {
        st.seekForwardCount += 1;
      }
      if (videoRef.current) {
        st.lastTime = videoRef.current.currentTime;
      }
    },
    [active],
  );

  const seekToSubtitleCue = useCallback(
    (cue: SubtitleCue) => {
      const el = videoRef.current;
      if (!el) return;
      const prevTime = el.currentTime;
      const targetSec = Math.max(0, cue.start - subtitleSettings.videoSubtitleOffset);
      el.currentTime = targetSec;
      const st = watchStatsRef.current;
      st.lastTime = targetSec;
      st.subtitleInteractions += 1;
      if (targetSec <= prevTime + 0.25) {
        st.seekBackCount += 1;
      } else if (targetSec > prevTime + 1.5) {
        st.seekForwardCount += 1;
      }
      setPlayback((prev) => ({ ...prev, currentTime: targetSec }));
      void el.play().catch(() => {});
    },
    [subtitleSettings.videoSubtitleOffset],
  );

  const notifyReady = useCallback(() => {
    if (!readyNotifiedRef.current) {
      readyNotifiedRef.current = true;
      onReady?.();
    }
  }, [onReady]);

  const syncPlayableState = useCallback((playable: boolean) => {
    if (playableReportedRef.current === playable) return;
    playableReportedRef.current = playable;
    onPlayableChangeRef.current?.(playable);
  }, []);

  const evaluateElementPlayable = useCallback(
    (element: HTMLVideoElement | null): boolean => {
      if (!element) return false;
      const dur =
        Number.isFinite(element.duration) && element.duration > 0
          ? element.duration
          : (video.durationSec ?? 0);
      const playable = isVideoElementPlayable({
        readyState: element.readyState,
        bufferedEnd: readBufferedEnd(element),
        durationSec: dur,
        currentTime: element.currentTime,
        hasError: element.error !== null,
      });
      if (playable) {
        syncPlayableState(true);
      }
      return playable;
    },
    [syncPlayableState, video.durationSec],
  );

  const reportBufferHealth = useCallback(
    (element: HTMLVideoElement | null, buffering: boolean) => {
      if (!active || !element) return;
      const dur =
        Number.isFinite(element.duration) && element.duration > 0
          ? element.duration
          : (video.durationSec ?? 0);
      const bufEnd = readBufferedEnd(element);
      const healthy = isBufferHealthyForPreload({
        currentTime: element.currentTime,
        bufferedEnd: bufEnd,
        duration: dur,
        readyState: element.readyState,
        buffering,
      });
      const prev = lastBufferHealthRef.current;
      const primeNextHls =
        !healthy &&
        !buffering &&
        qualityModeRef.current === "auto" &&
        canPrimeNextHls(element, bufEnd, prev.primeNextHls || prev.healthy);
      if (
        prev.healthy !== healthy ||
        prev.buffering !== buffering ||
        prev.primeNextHls !== primeNextHls
      ) {
        lastBufferHealthRef.current = { healthy, buffering, primeNextHls };
        onBufferHealthChangeRef.current?.(healthy, buffering, primeNextHls);
      }
      if (healthy) {
        notifyReady();
        syncPlayableState(true);
      }
    },
    [active, notifyReady, syncPlayableState, video.durationSec],
  );

  const autoplayBlocked = autoplayMutedFallback && !muted;
  const displayedVolume = muted
    ? 0
    : hardwareVolumeOnly
      ? 1
      : Math.max(0, Math.min(1, volume));
  const mediaGain = systemVolumeSynced || hardwareVolumeOnly ? 1 : toPerceptualGain(volume);
  effectiveVolumeRef.current = displayedVolume;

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
        const eff = muted || autoplayMutedFallback ? 0 : Math.max(0, Math.min(1, volume));
        st.initialVolume = eff;
        st.currentVolume = eff;
      }
    }
  }, [active, autoplayMutedFallback, muted, systemVolumeSynced, volume]);

  // Attribute host macOS hardware volume keys (F10/F11/F12) & Control Center changes to the active video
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

  // Track active slide watch time, dwell time, replays, pauses, seeks, volume, & return navigation
  useEffect(() => {
    const closePauseSegment = (st: typeof watchStatsRef.current, nowMs: number) => {
      if (st.pausedAtMs > 0) {
        const pausedDelta = Math.max(0, (nowMs - st.pausedAtMs) / 1000);
        st.pauseSec += Math.min(45, pausedDelta);
        st.pausedAtMs = 0;
      }
    };

    const resetStatsWindow = (returnedFromNext: boolean) => {
      const curVol = effectiveVolumeRef.current;
      watchStatsRef.current = {
        activeSegmentStartMs: document.visibilityState === "visible" ? performance.now() : 0,
        accumulatedDwellMs: 0,
        watchedSec: 0,
        coverage: new PlaybackCoverage(),
        lastTime: videoRef.current?.currentTime ?? 0,
        maxProgress: 0,
        replays: 0,
        wasEnded: false,
        pauseCount: 0,
        pauseSec: 0,
        pausedAtMs: 0,
        seekBackCount: 0,
        seekForwardCount: 0,
        unmuteCount: 0,
        muteCount: 0,
        volumeUpCount: 0,
        volumeDownCount: 0,
        initialVolume: curVol,
        currentVolume: curVol,
        returnedFromNext,
        fullscreenEntered: false,
        slowdownUsed: false,
        speedupUsed: false,
        subtitleInteractions: 0,
        durationSec: video.durationSec,
        committed: false,
      };
    };

    const flushWatch = (isBeacon = false, allowResumeAfter = false) => {
      const st = watchStatsRef.current;
      if (st.committed) return;
      const nowMs = performance.now();
      closePauseSegment(st, nowMs);
      if (st.activeSegmentStartMs > 0) {
        st.accumulatedDwellMs += Math.max(0, nowMs - st.activeSegmentStartMs);
        st.activeSegmentStartMs = 0;
      }

      const dwellSec = Math.max(0, st.accumulatedDwellMs / 1000);
      const effectiveWatchSec =
        st.watchedSec > 0
          ? st.watchedSec
          : st.pauseCount > 0
            ? Math.min(dwellSec, 1.0)
            : Math.min(dwellSec, 2.5);
      const hasAnyMicro = Boolean(
        st.pauseCount > 0 ||
          st.seekBackCount > 0 ||
          st.seekForwardCount > 0 ||
          st.unmuteCount > 0 ||
          st.muteCount > 0 ||
          st.volumeUpCount > 0 ||
          st.volumeDownCount > 0 ||
          st.returnedFromNext ||
          st.fullscreenEntered ||
          st.slowdownUsed ||
          st.subtitleInteractions > 0,
      );

      // Require >= 0.35s presence (unless user actively interacted) to ignore rapid fling jumps
      if (dwellSec < 0.35 && effectiveWatchSec < 0.35 && !hasAnyMicro) {
        if (!allowResumeAfter) st.committed = true;
        return;
      }
      st.committed = true;

      const exitDirection: WatchExitDirection = isBeacon
        ? "exit"
        : (navigationTrackerRef.current?.getExitDirection(slideIndexRef.current) ?? "exit");
      const volumeDelta = Number((st.currentVolume - st.initialVolume).toFixed(2));

      const signals: WatchMicroSignals = {
        dwellSec: Number(Math.min(dwellSec, 7200).toFixed(2)),
        exitDirection,
        ...(st.pauseCount > 0 ? { pauseCount: st.pauseCount } : {}),
        ...(st.pauseSec >= 0.2 ? { pauseSec: Number(Math.min(st.pauseSec, 1800).toFixed(2)) } : {}),
        ...(st.seekBackCount > 0 ? { seekBackCount: st.seekBackCount } : {}),
        ...(st.seekForwardCount > 0 ? { seekForwardCount: st.seekForwardCount } : {}),
        ...(st.unmuteCount > 0 ? { unmuteCount: st.unmuteCount } : {}),
        ...(st.muteCount > 0 ? { muteCount: st.muteCount } : {}),
        ...(st.volumeUpCount > 0 ? { volumeUpCount: st.volumeUpCount } : {}),
        ...(st.volumeDownCount > 0 ? { volumeDownCount: st.volumeDownCount } : {}),
        ...(Math.abs(volumeDelta) >= 0.02 ? { volumeDelta } : {}),
        ...(st.returnedFromNext ? { returnedFromNext: true } : {}),
        ...(st.fullscreenEntered ? { fullscreenEntered: true } : {}),
        ...(st.slowdownUsed ? { slowdownUsed: true } : {}),
        ...(st.speedupUsed ? { speedupUsed: true } : {}),
        ...(st.subtitleInteractions > 0 ? { subtitleInteractions: st.subtitleInteractions } : {}),
      };

      onWatchCommitRef.current?.({
        decisionId: video.decisionId,
        videoKey: video.key,
        watchSec: Number(Math.min(effectiveWatchSec, 7200).toFixed(2)),
        durationSec: st.durationSec,
        coveredSec: Number(Math.min(st.coverage.seconds, 7200).toFixed(3)),
        maxProgress: Number(Math.min(1, Math.max(0, st.maxProgress)).toFixed(3)),
        replays: st.replays,
        signals,
        isBeacon,
      });

      if (allowResumeAfter) {
        resetStatsWindow(false);
        watchStatsRef.current.activeSegmentStartMs = 0;
      }
    };

    if (active) {
      const enteredViaBack = Boolean(
        navigationTrackerRef.current?.wasEnteredFromNext(slideIndexRef.current),
      );
      resetStatsWindow(enteredViaBack);
      const onPageHide = () => flushWatch(true, false);
      const onVisChange = () => {
        if (document.visibilityState === "hidden") {
          flushWatch(true, true);
        } else if (document.visibilityState === "visible") {
          watchStatsRef.current.activeSegmentStartMs = performance.now();
          watchStatsRef.current.committed = false;
        }
      };
      window.addEventListener("pagehide", onPageHide);
      document.addEventListener("visibilitychange", onVisChange);
      return () => {
        window.removeEventListener("pagehide", onPageHide);
        document.removeEventListener("visibilitychange", onVisChange);
        flushWatch(false, false);
      };
    }
    return undefined;
  }, [active, video.key, video.durationSec, video.decisionId]);

  const closeOptions = () => {
    if (optionsMenu.current?.open) optionsMenu.current.open = false;
  };

  useEffect(() => {
    setFullscreen(isDocumentFullscreen());
    if (!active) {
      enteredNativeFsRef.current = false;
      return;
    }
    const update = () => {
      const isFs = isDocumentFullscreen();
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
    if (!hudVisible || !isPlaying || dragging || holdSeekMode !== null) return;
    const timer = window.setTimeout(() => {
      if (!optionsMenu.current?.open) {
        setHudVisible(false);
      }
    }, 3200);
    return () => window.clearTimeout(timer);
  }, [dragging, holdSeekMode, hudTick, hudVisible, isPlaying, landscapeFullscreen]);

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
      // Keep native browser <track> hidden because custom OnlyDict SubtitleOverlay renders captions
      const tracks = element.textTracks;
      for (let i = 0; i < tracks.length; i += 1) {
        const track = tracks[i];
        if (!track) continue;
        track.mode = "hidden";
      }
    },
    [],
  );

  // Release hardware decoder, HLS instance & abort in-flight Range streams cleanly on unmount
  useEffect(() => {
    const element = videoRef.current;
    return () => {
      if (backgroundRetryTimerRef.current !== null) {
        window.clearTimeout(backgroundRetryTimerRef.current);
        backgroundRetryTimerRef.current = null;
      }
      onDisposeRef.current?.();
      if (hlsInstanceRef.current) {
        hlsInstanceRef.current.destroy();
        hlsInstanceRef.current = null;
      }
      if (!element) return;
      element.pause();
      element.removeAttribute("src");
      element.load();
    };
  }, []);

  // When a metadata-preloaded slide upgrades to "auto" (or activates), sync ready & playable state
  useEffect(() => {
    const element = videoRef.current;
    if (!element) return;
    if (!active && preloadMode === "auto" && element.readyState >= 2) {
      notifyReady();
    }
    if (active || preloadMode === "auto") {
      evaluateElementPlayable(element);
    }
  }, [active, evaluateElementPlayable, notifyReady, preloadMode]);

  // Automatically retry a stalled/failed background preload as soon as browser connectivity recovers
  useEffect(() => {
    if (active || preloadMode !== "auto") return;
    const onOnline = () => {
      if (playableReportedRef.current || activeRef.current) return;
      const el = videoRef.current;
      if (!el) return;
      if (evaluateElementPlayable(el)) return;
      const hls = hlsInstanceRef.current;
      if (hls && activeUseHls) {
        hlsStartedLoadRef.current = true;
        hls.startLoad();
        return;
      }
      if (
        needsReloadOnActiveRef.current ||
        el.error !== null ||
        (el.readyState < 2 && el.networkState !== HTMLMediaElement.NETWORK_LOADING)
      ) {
        needsReloadOnActiveRef.current = false;
        backgroundRetryCountRef.current = 0;
        el.load();
      }
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [active, activeUseHls, evaluateElementPlayable, preloadMode]);

  // Transition smoothly between preloaded (paused, muted) and active (playing) without remounting
  useEffect(() => {
    const element = videoRef.current;
    if (!element) return;

    if (!active) {
      pausedByTabHideRef.current = false;
      if (networkRetryTimerRef.current !== null) {
        window.clearTimeout(networkRetryTimerRef.current);
        networkRetryTimerRef.current = null;
      }
      element.pause();
      element.muted = true;
      setAutoplayMutedFallback(false);
      closeOptions();
      return;
    }

    // Cancel any queued off-screen retry timer once this slide becomes active
    if (backgroundRetryTimerRef.current !== null) {
      window.clearTimeout(backgroundRetryTimerRef.current);
      backgroundRetryTimerRef.current = null;
    }

    // If a background preload hit a transient network/SW error off-screen, recover cleanly on activation
    if ((needsReloadOnActiveRef.current || element.error !== null) && !activeUseHls) {
      needsReloadOnActiveRef.current = false;
      setMediaErrorCode(null);
      setPlayback((prev) => ({
        ...prev,
        status: prev.ready ? "buffering" : "loading",
      }));
      element.load();
    }

    // Re-fire readiness & real buffer health immediately when promoting an already-buffered slide to active
    lastBufferHealthRef.current = { healthy: false, buffering: false, primeNextHls: false };
    if (element.readyState >= 2) {
      if (activeUseHls && !hlsInstanceRef.current && element.videoWidth > 0 && element.videoHeight > 0) {
        reportObservedHlsHeight(Math.min(element.videoWidth, element.videoHeight));
      }
      setPlayback((prev) => ({
        ...prev,
        ready: true,
        duration: Number.isFinite(element.duration) ? element.duration : prev.duration,
      }));
      reportBufferHealth(element, false);
    }

    if (element.ended) {
      element.currentTime = 0;
    }
    element.muted = muted;
    element.volume = mediaGain;
    applyElementPlaybackRate(element, getDesiredPlaybackRate());
    setAutoplayMutedFallback(false);
    setPlayback((prev) => ({ ...prev, muted }));
    syncTracks(element);

    let cancelled = false;
    const startPlay = async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        pausedByTabHideRef.current = true;
        return;
      }
      pausedByTabHideRef.current = false;
      try {
        await element.play();
        if (!cancelled) {
          applyElementPlaybackRate(element, getDesiredPlaybackRate());
          setAutoplayMutedFallback(false);
          setPlayback((prev) => ({ ...prev, muted: element.muted }));
        }
      } catch (err) {
        if (cancelled) return;
        const name = err instanceof DOMException ? err.name : "";
        if (name === "NotAllowedError") {
          // Preserve user's saved unmuted preference while letting video autoplay muted
          // until the first user gesture unlocks audio cleanly.
          if (!element.muted) {
            element.muted = true;
            setAutoplayMutedFallback(true);
            setPlayback((prev) => ({ ...prev, muted: true }));
            try {
              await element.play();
              if (!cancelled) {
                applyElementPlaybackRate(element, getDesiredPlaybackRate());
              }
              return;
            } catch (mutedErr) {
              if (cancelled) return;
              const mutedName = mutedErr instanceof DOMException ? mutedErr.name : "";
              if (mutedName !== "NotAllowedError") return;
            }
          }
          setPlayback((prev) => ({ ...prev, status: "blocked", ready: true }));
        }
      }
    };
    void startPlay();

    return () => {
      cancelled = true;
      pausedByTabHideRef.current = false;
      element.pause();
    };
    // Only re-trigger autoplay when active state or resolved video source (including SW-bypass / ABR mode) changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, activeUseHls, effectiveVideoSrc, nativeHls]);

  // Only hls.js can keep a hard one-fragment limit while the preview plays.
  useEffect(() => {
    const el = videoRef.current;
    if (
      !el ||
      active ||
      !previewOnSwipe ||
      !playback.ready ||
      preloadMode !== "auto" ||
      !activeUseHls ||
      nativeHls ||
      !hlsInstanceRef.current
    ) return;
    return startSwipePreview(el, () => activeRef.current);
  }, [active, activeUseHls, nativeHls, playback.ready, preloadMode, previewOnSwipe]);

  // Auto-pause active video when user switches to another tab & seamlessly resume on return
  // (without counting tab switches as user pauses in recommendation watch telemetry).
  useEffect(() => {
    if (!active) {
      pausedByTabHideRef.current = false;
      return;
    }
    const onTabVisibilityChange = () => {
      const el = videoRef.current;
      if (!el) return;
      if (document.visibilityState === "hidden") {
        const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : video.durationSec;
        reportActivePlaybackPosition(video.key, el.currentTime, dur);
        if (!el.paused && !el.ended) {
          pausedByTabHideRef.current = true;
          el.pause();
        }
        return;
      }
      if (document.visibilityState === "visible") {
        if (activeUseHls && hlsInstanceRef.current) {
          hlsInstanceRef.current.resumeBuffering();
        } else if (!activeUseHls && el.error) {
          el.load();
        }
        if (pausedByTabHideRef.current) {
          pausedByTabHideRef.current = false;
          void el.play().catch((err) => {
            const name = err instanceof DOMException ? err.name : "";
            if (name === "NotAllowedError" && !el.muted) {
              el.muted = true;
              setAutoplayMutedFallback(true);
              setPlayback((prev) => ({ ...prev, muted: true }));
              void el.play().catch(() => {});
            }
          });
        }
        reportBufferHealth(el, el.readyState < 3 && !el.paused);
      }
    };
    document.addEventListener("visibilitychange", onTabVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onTabVisibilityChange);
    };
  }, [active, activeUseHls, reportBufferHealth, video.durationSec, video.key]);

  useEffect(() => {
    const element = videoRef.current;
    if (!element || !active) return;
    if (muted) {
      setAutoplayMutedFallback(false);
      element.muted = true;
      setPlayback((prev) => ({ ...prev, muted: true }));
      return;
    }
    if (autoplayMutedFallback) return;
    const wasPlaying = !element.paused;
    element.muted = false;
    setPlayback((prev) => ({ ...prev, muted: false }));
    // If async hydration switched muted->false before user gesture, handle browser pause gracefully
    if (wasPlaying) {
      void element.play().catch((err) => {
        const name = err instanceof DOMException ? err.name : "";
        if (name === "NotAllowedError") {
          element.muted = true;
          setAutoplayMutedFallback(true);
          setPlayback((prev) => ({ ...prev, muted: true }));
          void element.play().catch(() => {});
        }
      });
    }
  }, [active, autoplayMutedFallback, muted]);

  // Automatically restore saved unmuted sound on the user's very first interaction anywhere
  useEffect(() => {
    if (!active || !autoplayMutedFallback || muted) return;
    const unlockAudio = (event: Event) => {
      if (
        event instanceof KeyboardEvent &&
        (event.key === "m" ||
          event.key === "M" ||
          event.key === "Shift" ||
          event.key === "Control" ||
          event.key === "Alt" ||
          event.key === "Meta")
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target?.closest(".toolbar-audio, .toolbar-volume-wrap, .mobile-sound-prompt")) {
        return;
      }
      const el = videoRef.current;
      setAutoplayMutedFallback(false);
      const restoredVol = hardwareVolumeOnly ? 1 : Math.max(0, Math.min(1, volume));
      if (el) {
        const wasPlaying = !el.paused;
        el.muted = false;
        el.volume = systemVolumeSynced || hardwareVolumeOnly ? 1 : toPerceptualGain(restoredVol);
        if (wasPlaying || watchStatsRef.current.pausedAtMs <= 0) {
          void el.play().catch((err) => {
            const name = err instanceof DOMException ? err.name : "";
            if (name === "NotAllowedError") {
              el.muted = true;
              setAutoplayMutedFallback(true);
              setPlayback((prev) => ({ ...prev, muted: true }));
              if (wasPlaying) void el.play().catch(() => {});
            }
          });
        }
      }
      watchStatsRef.current.initialVolume = restoredVol;
      watchStatsRef.current.currentVolume = restoredVol;
      setPlayback((prev) => ({ ...prev, muted: false }));
    };
    window.addEventListener("pointerdown", unlockAudio, { capture: true, passive: true });
    window.addEventListener("keydown", unlockAudio, { capture: true, passive: true });
    return () => {
      window.removeEventListener("pointerdown", unlockAudio, { capture: true });
      window.removeEventListener("keydown", unlockAudio, { capture: true });
    };
  }, [active, autoplayMutedFallback, hardwareVolumeOnly, muted, systemVolumeSynced, volume]);

  useEffect(() => {
    const element = videoRef.current;
    if (!element || !active) return;
    element.volume = mediaGain;
  }, [active, mediaGain]);

  const handleToggleMute = useCallback(() => {
    const el = videoRef.current;
    const st = watchStatsRef.current;
    if (autoplayMutedFallback && !muted) {
      setAutoplayMutedFallback(false);
      const fallbackVol = hardwareVolumeOnly
        ? 1
        : volume > 0.01
          ? volume
          : systemVolumeSynced
            ? 0.5
            : 0.75;
      if (el && active) {
        el.muted = false;
        el.volume = systemVolumeSynced || hardwareVolumeOnly ? 1 : toPerceptualGain(fallbackVol);
        if (el.paused) void el.play().catch(() => {});
      }
      if (systemVolumeSynced && volume <= 0.01) {
        onVolumeChange?.(fallbackVol, true);
      }
      if (active) {
        st.unmuteCount += 1;
        st.currentVolume = fallbackVol;
      }
      effectiveVolumeRef.current = fallbackVol;
      setPlayback((prev) => ({ ...prev, muted: false }));
      return;
    }
    const nextMuted = !muted && displayedVolume > 0;
    const restoredVol = hardwareVolumeOnly
      ? 1
      : !nextMuted && volume <= 0.01
        ? systemVolumeSynced
          ? 0.5
          : 0.75
        : volume;
    setAutoplayMutedFallback(false);
    if (el && active) {
      el.muted = nextMuted;
      if (!nextMuted) {
        el.volume = systemVolumeSynced || hardwareVolumeOnly ? 1 : toPerceptualGain(restoredVol);
        if (el.paused) void el.play().catch(() => {});
      }
    }
    if (active) {
      if (nextMuted) {
        st.muteCount += 1;
        st.currentVolume = 0;
      } else {
        st.unmuteCount += 1;
        st.currentVolume = restoredVol;
      }
    }
    effectiveVolumeRef.current = nextMuted ? 0 : restoredVol;
    setPlayback((prev) => ({ ...prev, muted: nextMuted }));
    if (systemVolumeSynced) {
      if (!nextMuted && volume <= 0.01) {
        onVolumeChange?.(restoredVol, true);
      } else {
        onMutedChange(nextMuted);
      }
      return;
    }
    if (!hardwareVolumeOnly && !nextMuted && volume <= 0.01) {
      onVolumeChange?.(restoredVol, true);
    }
    onMutedChange(nextMuted);
  }, [
    active,
    autoplayMutedFallback,
    displayedVolume,
    hardwareVolumeOnly,
    muted,
    onMutedChange,
    onVolumeChange,
    systemVolumeSynced,
    volume,
  ]);

  const applyVolumeLevel = useCallback(
    (nextRaw: number, meta: { immediate: boolean; countGesture: boolean }) => {
      const clamped = Math.max(0, Math.min(1, Number(nextRaw.toFixed(2))));
      const prevEff = effectiveVolumeRef.current;
      const el = videoRef.current;
      const nextMuted = clamped <= 0.005;
      const nextEff = nextMuted ? 0 : clamped;
      effectiveVolumeRef.current = nextEff;
      setAutoplayMutedFallback(false);
      if (el && active) {
        el.volume = systemVolumeSynced || hardwareVolumeOnly ? 1 : toPerceptualGain(clamped);
        el.muted = nextMuted;
        if (!nextMuted && el.paused) void el.play().catch(() => {});
      }
      setPlayback((prev) => ({ ...prev, muted: nextMuted }));
      onVolumeChange?.(clamped, meta.immediate);
      if (!systemVolumeSynced && nextMuted !== muted) {
        onMutedChange(nextMuted);
      }
      if (active) {
        const st = watchStatsRef.current;
        st.currentVolume = nextEff;
        if (meta.countGesture) {
          if (prevEff <= 0.005 && clamped > 0.005) {
            st.unmuteCount += 1;
          } else if (prevEff > 0.005 && nextMuted) {
            st.muteCount += 1;
          }
          if (clamped > prevEff + 0.015) {
            st.volumeUpCount += 1;
          } else if (clamped < prevEff - 0.015) {
            st.volumeDownCount += 1;
          }
        }
      }
    },
    [active, hardwareVolumeOnly, muted, onMutedChange, onVolumeChange, systemVolumeSynced],
  );

  const commitVolumeDragGesture = useCallback(() => {
    const startVol = volumeDragStartRef.current;
    volumeDragStartRef.current = null;
    if (!active || startVol === null) return;
    const endVol = effectiveVolumeRef.current;
    const st = watchStatsRef.current;
    st.currentVolume = endVol;
    if (startVol <= 0.005 && endVol > 0.005) {
      st.unmuteCount += 1;
    } else if (startVol > 0.005 && endVol <= 0.005) {
      st.muteCount += 1;
    }
    if (endVol > startVol + 0.015) {
      st.volumeUpCount += 1;
    } else if (endVol < startVol - 0.015) {
      st.volumeDownCount += 1;
    }
  }, [active]);

  useEffect(() => {
    const element = videoRef.current;
    if (!element || !active) return;
    applyElementPlaybackRate(element, getDesiredPlaybackRate());
  }, [active, applyElementPlaybackRate, getDesiredPlaybackRate, playbackRate]);

  useEffect(() => {
    syncTracks(videoRef.current);
  }, [syncTracks]);

  const recordUserPause = useCallback(() => {
    if (!active || document.visibilityState !== "visible") return;
    const st = watchStatsRef.current;
    st.pauseCount += 1;
    if (st.pausedAtMs <= 0) {
      st.pausedAtMs = performance.now();
    }
  }, [active]);

  // Phase 2: Reset & fetch Mid-Video Quick Checkpoints once per eligible active video (>= 90s)
  useEffect(() => {
    setCheckpoints([]);
    setActiveCheckpoint(null);
    setReplayingCheckpoint(false);
    fetchedCheckpointsKeyRef.current = null;
    triggeredCheckpointIdsRef.current = new Set();
    pausedByCheckpointRef.current = false;
    checkpointReplayEndRef.current = null;
  }, [video.key]);

  useEffect(() => {
    if (!active || !midVideoEnabled) {
      setActiveCheckpoint(null);
      setReplayingCheckpoint(false);
      pausedByCheckpointRef.current = false;
      checkpointReplayEndRef.current = null;
      if (!midVideoEnabled) {
        setCheckpoints([]);
        fetchedCheckpointsKeyRef.current = null;
      }
      return;
    }
    if ((video.durationSec ?? 0) < 90) return;
    if (fetchedCheckpointsKeyRef.current === video.key) return;

    const controller = new AbortController();
    void api
      .requestExerciseCheckpoints(video.key, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        fetchedCheckpointsKeyRef.current = video.key;
        setCheckpoints(res.muted ? [] : res.checkpoints);
      })
      .catch(() => {
        // Mid-video check fetch failure must never disturb playback
      });
    return () => controller.abort();
  }, [active, midVideoEnabled, video.durationSec, video.key]);

  const handleReplayCheckpointSnippet = useCallback(() => {
    const el = videoRef.current;
    const cp = activeCheckpoint;
    if (!el || !cp) return;
    const stopAt = cp.triggerAtSec ?? cp.cueEndSec;
    const replayStart = Math.max(0, Math.min(cp.cueStartSec - 0.3, stopAt - 4));
    checkpointReplayEndRef.current = stopAt;
    watchStatsRef.current.lastTime = replayStart;
    el.currentTime = replayStart;
    setReplayingCheckpoint(true);
    void el.play().catch(() => {
      checkpointReplayEndRef.current = null;
      setReplayingCheckpoint(false);
    });
  }, [activeCheckpoint]);

  const handleResumeFromCheckpoint = useCallback(() => {
    checkpointReplayEndRef.current = null;
    pausedByCheckpointRef.current = false;
    setReplayingCheckpoint(false);
    setActiveCheckpoint(null);
    const el = videoRef.current;
    if (el && activeRef.current) {
      void el.play().catch(() => {});
    }
  }, []);

  const handleMidVideoOverlayResult = useCallback(
    (res: ExerciseAttemptResponse) => {
      if (res.midVideoMuted) {
        setCheckpoints([]);
      }
      onMidVideoExerciseResult?.(res);
    },
    [onMidVideoExerciseResult],
  );

  const handleMuteMidVideo = useCallback(() => {
    setCheckpoints([]);
    onMuteMidVideoForSession?.();
  }, [onMuteMidVideoForSession]);

  const togglePlayback = useCallback(() => {
    if (!active || activeCheckpoint !== null) return;
    const element = videoRef.current;
    if (!element) return;
    pausedByTabHideRef.current = false;
    if (!element.paused && !element.ended) {
      recordUserPause();
      element.pause();
    } else {
      const st = watchStatsRef.current;
      if (st.pausedAtMs > 0) {
        st.pauseSec += Math.min(45, Math.max(0, (performance.now() - st.pausedAtMs) / 1000));
        st.pausedAtMs = 0;
      }
      if (element.ended || st.wasEnded) {
        st.replays += 1;
        st.wasEnded = false;
      }
      void element.play().catch(() => {
        setPlayback((prev) => ({ ...prev, status: "blocked", ready: true }));
      });
    }
  }, [active, recordUserPause]);

  const seekBy = useCallback(
    (deltaSeconds: number) => {
      if (!active) return;
      const element = videoRef.current;
      if (!element || !Number.isFinite(element.duration) || element.duration <= 0) return;
      const prevTime = element.currentTime;
      const next = Math.max(0, Math.min(element.duration, prevTime + deltaSeconds));
      element.currentTime = next;
      const st = watchStatsRef.current;
      st.lastTime = next;
      if (deltaSeconds < -0.5) {
        st.seekBackCount += 1;
        if (prevTime >= element.duration * 0.75 && next <= element.duration * 0.15) {
          st.replays += 1;
        }
      } else if (deltaSeconds > 1.0) {
        st.seekForwardCount += 1;
      }
      setPlayback((prev) => ({ ...prev, currentTime: next }));
    },
    [active],
  );

  useMediaSession({
    active,
    video,
    playing: isPlaying,
    onPlay: () => {
      if (videoRef.current?.paused) togglePlayback();
    },
    onPause: () => {
      if (videoRef.current && !videoRef.current.paused) togglePlayback();
    },
    onPrev,
    onNext,
    onSeekBackward: () => seekBy(-5),
    onSeekForward: () => seekBy(5),
  });

  const enterLandscapeFullscreen = useCallback(async () => {
    closeOptions();
    setViewError("");
    setHudVisible(true);
    setHudTick((value) => value + 1);
    if (active) {
      watchStatsRef.current.fullscreenEntered = true;
    }
    onLandscapeFullscreenChange(true);
    const target = getFullscreenTarget();
    if (document.fullscreenEnabled && target?.requestFullscreen) {
      try {
        if (document.fullscreenElement !== target) {
          await target.requestFullscreen();
        }
        enteredNativeFsRef.current = true;
        await tryLockLandscapeOrientation();
      } catch {
        enteredNativeFsRef.current = false;
      }
    }
  }, [active, getFullscreenTarget, onLandscapeFullscreenChange]);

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
      else {
        if (active) watchStatsRef.current.fullscreenEntered = true;
        await getFullscreenTarget()?.requestFullscreen();
      }
    } catch {
      setViewError("Trình duyệt chưa cho phép toàn màn hình.");
    }
  }, [
    active,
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
      if (
        activeCheckpoint !== null ||
        subtitleSettingsOpen ||
        mobileSettingsOpen ||
        target?.closest(
          'input, textarea, select, [contenteditable="true"], [role="slider"], dialog, [role="dialog"]',
        )
      ) {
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
        handleToggleMute();
      } else if (event.key === "=" || event.key === "+") {
        event.preventDefault();
        applyVolumeLevel(effectiveVolumeRef.current + 0.06, { immediate: true, countGesture: true });
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        applyVolumeLevel(effectiveVolumeRef.current - 0.06, { immediate: true, countGesture: true });
      } else if ((event.key === "c" || event.key === "C") && hasSubtitles) {
        event.preventDefault();
        toggleSubtitlesMaster();
      } else if (event.key === "f" || event.key === "F") {
        event.preventDefault();
        void toggleFullscreen();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    active,
    activeCheckpoint,
    applyVolumeLevel,
    captionsEnabled,
    exitLandscapeFullscreen,
    handleToggleMute,
    hasSubtitles,
    landscapeFullscreen,
    mobileSettingsOpen,
    seekBy,
    subtitleSettingsOpen,
    toggleFullscreen,
    togglePlayback,
    toggleSubtitlesMaster,
  ]);

  const selectRate = (next: number) => {
    if (active) {
      if (next < 1) watchStatsRef.current.slowdownUsed = true;
      else if (next > 1) watchStatsRef.current.speedupUsed = true;
    }
    onPlaybackRateChange(next);
  };

  const cycleRate = () => {
    const idx = PLAYBACK_RATES.indexOf(playbackRate as (typeof PLAYBACK_RATES)[number]);
    const next = PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length] ?? 1;
    selectRate(next);
  };

  const selectQualityMode = (next: VideoQualityMode) => {
    if (next === qualityMode) return;
    saveVideoQualityMode(next);
    const el = videoRef.current;
    const crossingHlsBoundary = (qualityMode === "original") !== (next === "original");
    const switchingPlayer = activeUseHls && nativeHls !== preferNativeHls(next);
    if ((crossingHlsBoundary || switchingPlayer) && el && el.currentTime > 0.2) {
      resumeTimeAfterRecoveryRef.current = el.currentTime;
    }
    setQualityMode(next);
    if (next !== "original" && hlsMasterUrl && isVideoHlsReady(video)) {
      setHlsFallbackToMp4(false);
      setUseHlsSession(true);
    }
  };

  const cycleQualityMode = () => {
    const idx = QUALITY_MODES.indexOf(qualityMode);
    const next = QUALITY_MODES[(idx + 1) % QUALITY_MODES.length] ?? "auto";
    selectQualityMode(next);
  };

  const qualityLabel =
    qualityMode === "original"
      ? "Bản gốc (100%)"
      : qualityMode === "540p"
        ? activeUseHls
          ? "540p Mượt (ABR)"
          : "540p (Đang chuẩn bị…)"
        : qualityMode === "1080p"
          ? activeUseHls
            ? "1080p HD (ABR)"
            : "1080p (Đang chuẩn bị…)"
          : qualityMode === "1440p"
            ? activeUseHls
              ? "2K 1440p (ABR)"
              : "2K 1440p (Đang chuẩn bị…)"
            : activeUseHls
              ? hlsActiveHeight
                ? `Tự động (ABR · ${hlsActiveHeight}p)`
                : "Tự động (ABR)"
              : "Tự động (Đang tối ưu…)";

  const effectiveDuration =
    playback.duration > 0 ? playback.duration : (video.durationSec ?? 0);
  const scrubberDisabled = !playback.ready || effectiveDuration <= 0;
  const position =
    seek ??
    holdSeekTime ??
    Math.min(playback.currentTime, effectiveDuration || playback.currentTime);
  const progress =
    effectiveDuration > 0 ? Math.min(100, Math.max(0, (position / effectiveDuration) * 100)) : 0;
  const bufferedPct =
    effectiveDuration > 0
      ? Math.min(100, Math.max(0, (playback.buffered / effectiveDuration) * 100))
      : 0;
  // WebKit can request an entire MP4 even for "metadata". The service
  // worker warms a bounded range while the poster covers the paused player.
  const htmlPreload = active ? "auto" : activeUseHls ? "metadata" : "none";

  const applySeekTarget = useCallback(
    (rawTarget: number) => {
      const element = videoRef.current;
      if (!element || !Number.isFinite(rawTarget)) return;
      const dur = resolveSeekableDuration(element, playbackDurationRef.current, video.durationSec);
      if (!(dur > 0)) return;
      const prevTime = Number.isFinite(element.currentTime) ? element.currentTime : 0;
      const target = clampSeekTime(rawTarget, dur);
      pendingSeekRef.current = { targetSec: target, untilMs: performance.now() + 1800 };
      if (element.readyState >= 1) {
        try {
          element.currentTime = target;
        } catch {
          pendingSeekRef.current = null;
          return;
        }
      } else if (target > 0.2) {
        resumeTimeAfterRecoveryRef.current = target;
      }
      if (activeRef.current) {
        const st = watchStatsRef.current;
        st.lastTime = target;
        if (target < prevTime - 0.8) {
          st.seekBackCount += 1;
          if (dur >= 1.5 && prevTime >= dur * 0.75 && target <= dur * 0.15) {
            st.replays += 1;
          }
        } else if (target > prevTime + 1.5) {
          st.seekForwardCount += 1;
        }
      }
      setPlayback((prev) => ({
        ...prev,
        currentTime: target,
        duration: prev.duration > 0 ? prev.duration : dur,
      }));
    },
    [video.durationSec],
  );

  const cancelScrub = useCallback(() => {
    detachTouchScrubRef.current?.();
    detachTouchScrubRef.current = null;
    if (scrubStateRef.current !== null) {
      scrubStateRef.current = null;
      setSeek(null);
      setDragging(false);
    }
  }, []);

  const readScrubberTime = useCallback(
    (clientX: number, clientY: number): number | null => {
      const track = scrubberElRef.current;
      const dur = resolveSeekableDuration(
        videoRef.current,
        playbackDurationRef.current,
        video.durationSec,
      );
      if (!track || !(dur > 0)) return null;
      return resolveScrubberTimeFromPoint({
        clientX,
        clientY,
        rect: track.getBoundingClientRect(),
        duration: dur,
        rotated90: isPortraitRotatedLandscapeFullscreen(landscapeFullscreenRef.current),
        fallbackSec: videoRef.current?.currentTime ?? 0,
      });
    },
    [video.durationSec],
  );

  // Direct non-passive touch listeners on the scrubber so iOS Safari / WKWebView lets users
  // tap anywhere or drag along the bar without the vertical feed scroller hijacking or canceling.
  useEffect(() => {
    if (!scrubberEl) return;

    const findTouch = (list: TouchList, id: number): Touch | null => {
      for (let i = 0; i < list.length; i += 1) {
        const item = list.item(i);
        if (item && item.identifier === id) return item;
      }
      return null;
    };

    const detachWindowListeners = () => {
      detachTouchScrubRef.current?.();
      detachTouchScrubRef.current = null;
    };

    const finishTouchScrub = (event: TouchEvent) => {
      const st = scrubStateRef.current;
      if (!st || st.mode !== "touch") return;
      const ended = findTouch(event.changedTouches, st.id);
      if (!ended && findTouch(event.touches, st.id)) return;
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
      const finalSec = ended
        ? (readScrubberTime(ended.clientX, ended.clientY) ?? st.targetSec)
        : st.targetSec;
      scrubStateRef.current = null;
      detachWindowListeners();
      setSeek(null);
      setDragging(false);
      if (landscapeFullscreenRef.current) setHudTick((value) => value + 1);
      applySeekTarget(finalSec);
    };

    const onTouchMove = (event: TouchEvent) => {
      const st = scrubStateRef.current;
      if (!st || st.mode !== "touch") return;
      if (event.touches.length > 1) {
        const finalSec = st.targetSec;
        scrubStateRef.current = null;
        detachWindowListeners();
        setSeek(null);
        setDragging(false);
        applySeekTarget(finalSec);
        return;
      }
      const touch = findTouch(event.touches, st.id);
      if (!touch) return;
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
      const nextSec = readScrubberTime(touch.clientX, touch.clientY);
      if (nextSec !== null) {
        st.targetSec = nextSec;
        setSeek(nextSec);
      }
    };

    const onTouchStart = (event: TouchEvent) => {
      if (
        !activeRef.current ||
        !playbackReadyRef.current ||
        holdSeekRef.current !== null ||
        event.touches.length !== 1
      ) {
        return;
      }
      const touch = event.touches[0];
      if (!touch) return;
      const nextSec = readScrubberTime(touch.clientX, touch.clientY);
      if (nextSec === null) return;
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
      detachWindowListeners();
      if (landscapeFullscreenRef.current) setHudTick((value) => value + 1);
      scrubStateRef.current = { mode: "touch", id: touch.identifier, targetSec: nextSec };
      setDragging(true);
      setSeek(nextSec);
      triggerMobileHaptic("light");

      window.addEventListener("touchmove", onTouchMove, { passive: false });
      window.addEventListener("touchend", finishTouchScrub, { passive: false });
      window.addEventListener("touchcancel", finishTouchScrub, { passive: false });
      detachTouchScrubRef.current = () => {
        window.removeEventListener("touchmove", onTouchMove);
        window.removeEventListener("touchend", finishTouchScrub);
        window.removeEventListener("touchcancel", finishTouchScrub);
      };
    };

    scrubberEl.addEventListener("touchstart", onTouchStart, { passive: false });
    scrubberEl.addEventListener("touchmove", onTouchMove, { passive: false });
    scrubberEl.addEventListener("touchend", finishTouchScrub, { passive: false });
    scrubberEl.addEventListener("touchcancel", finishTouchScrub, { passive: false });

    return () => {
      scrubberEl.removeEventListener("touchstart", onTouchStart);
      scrubberEl.removeEventListener("touchmove", onTouchMove);
      scrubberEl.removeEventListener("touchend", finishTouchScrub);
      scrubberEl.removeEventListener("touchcancel", finishTouchScrub);
      detachWindowListeners();
    };
  }, [applySeekTarget, readScrubberTime, scrubberEl]);

  const handleScrubberPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch" && typeof window !== "undefined" && "ontouchstart" in window) {
      return;
    }
    if (scrubberDisabled || event.button > 0 || !event.isPrimary) return;
    const nextSec = readScrubberTime(event.clientX, event.clientY);
    if (nextSec === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (landscapeFullscreen) setHudTick((value) => value + 1);
    scrubStateRef.current = { mode: "pointer", id: event.pointerId, targetSec: nextSec };
    setDragging(true);
    setSeek(nextSec);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore pointer capture errors on synthetic events
    }
  };

  const handleScrubberPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const st = scrubStateRef.current;
    if (!st || st.mode !== "pointer" || st.id !== event.pointerId) return;
    event.preventDefault();
    const nextSec = readScrubberTime(event.clientX, event.clientY);
    if (nextSec !== null) {
      st.targetSec = nextSec;
      setSeek(nextSec);
    }
  };

  const finishScrubberPointer = (
    event: ReactPointerEvent<HTMLDivElement>,
    readPoint: boolean,
  ) => {
    const st = scrubStateRef.current;
    if (!st || st.mode !== "pointer" || st.id !== event.pointerId) return;
    const finalSec = readPoint
      ? (readScrubberTime(event.clientX, event.clientY) ?? st.targetSec)
      : st.targetSec;
    scrubStateRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore pointer capture release errors
    }
    setSeek(null);
    setDragging(false);
    if (landscapeFullscreen) setHudTick((value) => value + 1);
    applySeekTarget(finalSec);
  };

  const handleScrubberKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (scrubberDisabled) return;
    const next = resolveScrubberKeyboardTarget({
      key: event.key,
      currentSec: position,
      duration: effectiveDuration,
    });
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (landscapeFullscreen) setHudTick((value) => value + 1);
    applySeekTarget(next);
  };

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStateRef.current.pointerId = null;
  }, []);

  const stopHoldSeek = useCallback(
    (options?: { resumePlayback?: boolean }) => {
      const state = holdSeekRef.current;
      if (!state) return;
      holdSeekRef.current = null;
      if (state.rafId !== null) {
        window.cancelAnimationFrame(state.rafId);
        state.rafId = null;
      }
      setHoldSeekMode(null);
      setHoldSeekRate(MOBILE_HOLD_SPEED_RATE);
      setHoldSeekTime(null);
      syncHoldHlsBuffer(null);

      const element = videoRef.current;
      if (!element) return;
      const allowResume = options?.resumePlayback ?? activeRef.current;
      applyElementPlaybackRate(element, playbackRateRef.current);

      if (!state.stepping) {
        if (activeRef.current && Number.isFinite(element.currentTime)) {
          watchStatsRef.current.lastTime = element.currentTime;
          setPlayback((prev) => ({ ...prev, currentTime: element.currentTime }));
        }
        if (!state.wasPlaying && !element.paused) {
          element.pause();
        }
        return;
      }

      const dur = resolveSeekableDuration(element, playbackDurationRef.current, video.durationSec);
      const finalTime = clampSeekTime(state.virtualTime, dur);
      if (element.readyState >= 1) {
        pendingSeekRef.current = { targetSec: finalTime, untilMs: performance.now() + 1800 };
        try {
          element.currentTime = finalTime;
        } catch {
          pendingSeekRef.current = null;
        }
      }
      if (activeRef.current) {
        const st = watchStatsRef.current;
        st.lastTime = finalTime;
        if (state.mode === "rewind" && state.startTime - finalTime > 0.8) {
          st.seekBackCount += 1;
          if (dur >= 1.5 && state.startTime >= dur * 0.75 && finalTime <= dur * 0.15) {
            st.replays += 1;
          }
        } else if (state.mode === "forward" && finalTime - state.startTime > 1.0) {
          st.seekForwardCount += 1;
        }
      }
      const shouldResume =
        allowResume &&
        state.wasPlaying &&
        (typeof document === "undefined" || document.visibilityState === "visible");
      setPlayback((prev) => ({
        ...prev,
        currentTime: finalTime,
        status: shouldResume ? "playing" : prev.status,
      }));
      if (shouldResume) {
        void element
          .play()
          .then(() => {
            if (activeRef.current && holdSeekRef.current === null) {
              applyElementPlaybackRate(element, playbackRateRef.current);
            }
          })
          .catch(() => {});
      }
    },
    [applyElementPlaybackRate, syncHoldHlsBuffer, video.durationSec],
  );

  const startHoldSeekLoop = useCallback(
    (state: HoldSeekSession) => {
      if (state.rafId !== null) {
        window.cancelAnimationFrame(state.rafId);
        state.rafId = null;
      }
      const tick = () => {
        const vid = videoRef.current;
        if (holdSeekRef.current !== state || !activeRef.current || !vid) {
          state.rafId = null;
          return;
        }
        const now = performance.now();
        const dur = resolveSeekableDuration(vid, playbackDurationRef.current, video.durationSec);

        if (!state.stepping) {
          const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : state.virtualTime;
          state.virtualTime = cur;
          if (now - state.lastUiSyncMs >= 48) {
            state.lastUiSyncMs = now;
            setHoldSeekTime(cur);
          }
          if (state.rate > MOBILE_HOLD_SPEED_RATE) {
            const bufferedAhead = readBufferedEnd(vid) - cur;
            const canMeasure =
              !vid.paused &&
              !vid.seeking &&
              !vid.ended &&
              vid.readyState >= 2 &&
              bufferedAhead >= 1.5 &&
              (dur <= 0 || dur - cur >= 1.5);
            if (!canMeasure) {
              state.probeStartWallMs = now;
              state.probeStartMediaSec = cur;
            } else {
              const wallElapsedSec = (now - state.probeStartWallMs) / 1000;
              const mediaAdvanceSec = cur - state.probeStartMediaSec;
              if (mediaAdvanceSec < -0.1) {
                state.probeStartWallMs = now;
                state.probeStartMediaSec = cur;
              } else if (wallElapsedSec >= HOLD_SEEK_PROBE_MIN_SEC) {
                if (mediaAdvanceSec < wallElapsedSec * state.rate * HOLD_SEEK_PROBE_MIN_RATIO) {
                  const observed = mediaAdvanceSec / wallElapsedSec;
                  state.maxNativeRate = Math.min(
                    state.maxNativeRate,
                    Math.max(MOBILE_HOLD_SPEED_RATE, observed),
                  );
                  enterHoldStepping(vid, state, now);
                } else {
                  state.probeStartWallMs = now;
                  state.probeStartMediaSec = cur;
                }
              }
            }
          }
          state.rafId = window.requestAnimationFrame(tick);
          return;
        }

        if (state.mode === "forward" && !(dur > 0)) {
          state.lastTickMs = now;
          state.rafId = window.requestAnimationFrame(tick);
          return;
        }
        const forwardCap = dur > 0 ? Math.max(0, dur - 0.05) : 0;
        const next = computeHoldStepTime({
          currentSec: state.virtualTime,
          elapsedMs: now - state.lastTickMs,
          direction: state.mode,
          rate: state.rate,
          durationSec: state.mode === "forward" ? forwardCap : undefined,
          maxElapsedMs: HOLD_SEEK_STEP_MAX_ELAPSED_MS,
        });
        state.lastTickMs = now;
        state.virtualTime = next;

        const atBoundary = state.mode === "rewind" ? next <= 0 : dur > 0 && next >= forwardCap;
        if (now - state.lastUiSyncMs >= 32 || atBoundary) {
          state.lastUiSyncMs = now;
          setHoldSeekTime(next);
        }

        const mediaDiff = Math.abs(state.lastAppliedTime - next);
        const sinceSeek = now - state.lastMediaSeekMs;
        const minDiff = Math.max(0.16, state.rate * 0.08);
        const forceDiff = Math.max(0.5, state.rate * 0.25);
        if (
          vid.readyState >= 1 &&
          ((!vid.seeking && mediaDiff >= minDiff && sinceSeek >= 90) ||
            (mediaDiff >= forceDiff && sinceSeek >= 280) ||
            (atBoundary && !state.hitBoundary))
        ) {
          state.lastAppliedTime = next;
          state.lastMediaSeekMs = now;
          try {
            vid.currentTime = next;
          } catch {
            // Ignore transient seek errors while decoder re-syncs
          }
        }

        if (atBoundary) {
          if (!state.hitBoundary) {
            state.hitBoundary = true;
            triggerMobileHaptic("light");
          }
          state.rafId = null;
          return;
        }
        state.rafId = window.requestAnimationFrame(tick);
      };
      state.rafId = window.requestAnimationFrame(tick);
    },
    [enterHoldStepping, video.durationSec],
  );

  const exitHoldStepping = useCallback(
    (vid: HTMLVideoElement, state: HoldSeekSession, nextRate: MobileHoldSpeedRate, now: number) => {
      const dur = resolveSeekableDuration(vid, playbackDurationRef.current, video.durationSec);
      const resumeTime = clampSeekTime(state.virtualTime, dur);
      state.stepping = false;
      state.hitBoundary = false;
      state.virtualTime = resumeTime;
      state.probeStartWallMs = now;
      state.probeStartMediaSec = resumeTime;
      if (vid.readyState >= 1) {
        pendingSeekRef.current = { targetSec: resumeTime, untilMs: now + 1800 };
        try {
          vid.currentTime = resumeTime;
        } catch {
          pendingSeekRef.current = null;
        }
      }
      applyElementPlaybackRate(vid, nextRate);
      void vid
        .play()
        .then(() => {
          if (holdSeekRef.current === state && !state.stepping) {
            applyElementPlaybackRate(vid, state.rate);
          }
        })
        .catch(() => {});
    },
    [applyElementPlaybackRate, video.durationSec],
  );

  const updateHoldSeekPointer = useCallback(
    (clientX: number, clientY: number) => {
      const state = holdSeekRef.current;
      if (!state) return;
      const pointerPos = state.rotated90 ? clientY : clientX;
      const next = resolveHoldSeekSpeed({
        currentIndex: state.rateIndex,
        anchorPos: state.anchorPos,
        pointerPos,
        edgeMin: state.edgeMin,
        edgeMax: state.edgeMax,
        direction: state.mode,
        stepOut: state.stepOut,
      });
      state.anchorPos = next.anchorPos;
      state.stepOut = next.stepOut;
      if (next.index === state.rateIndex) return;

      state.rateIndex = next.index;
      state.rate = next.rate;
      setHoldSeekRate(next.rate);
      triggerMobileHaptic("light");

      const vid = videoRef.current;
      if (!vid || state.mode !== "forward") return;
      const now = performance.now();
      syncHoldHlsBuffer(next.rate);

      if (state.stepping) {
        if (next.rate <= MOBILE_HOLD_SPEED_RATE && next.rate <= state.maxNativeRate) {
          exitHoldStepping(vid, state, next.rate, now);
          if (state.rafId === null) startHoldSeekLoop(state);
        }
        return;
      }

      if (next.rate > state.maxNativeRate) {
        enterHoldStepping(vid, state, now);
        if (state.rafId === null) startHoldSeekLoop(state);
        return;
      }

      state.probeStartWallMs = now;
      state.probeStartMediaSec = Number.isFinite(vid.currentTime)
        ? vid.currentTime
        : state.virtualTime;
      const accepted = applyElementPlaybackRate(vid, next.rate);
      if (!accepted && next.rate > MOBILE_HOLD_SPEED_RATE) {
        state.maxNativeRate = Math.min(state.maxNativeRate, Math.max(1, vid.playbackRate));
        enterHoldStepping(vid, state, now);
      }
      if (state.rafId === null) startHoldSeekLoop(state);
    },
    [
      applyElementPlaybackRate,
      enterHoldStepping,
      exitHoldStepping,
      startHoldSeekLoop,
      syncHoldHlsBuffer,
    ],
  );

  const startHoldSeek = useCallback(
    (
      direction: MobileHoldSeekDirection,
      origin: { pointerId: number | null; clientX: number; clientY: number },
    ) => {
      const element = videoRef.current;
      if (!element || !activeRef.current) return;
      const dur = resolveSeekableDuration(element, playbackDurationRef.current, video.durationSec);
      if (!(dur > 0) && element.readyState < 1) return;

      cancelScrub();
      stopHoldSeek({ resumePlayback: false });
      pendingSeekRef.current = null;

      const wasPlaying = !element.paused && !element.ended;
      const startTime = clampSeekTime(
        Number.isFinite(element.currentTime) ? element.currentTime : 0,
        dur,
      );
      const now = performance.now();
      const rotated90 = isPortraitRotatedLandscapeFullscreen(landscapeFullscreenRef.current);
      const rect = viewportRef.current?.getBoundingClientRect();
      const edgeMin = rect ? (rotated90 ? rect.top : rect.left) : 0;
      const edgeMax = rect ? (rotated90 ? rect.top + rect.height : rect.left + rect.width) : 0;
      const anchorPos = rotated90 ? origin.clientY : origin.clientX;
      const stepOut = computeHoldSpeedOutwardStep({ anchorPos, edgeMin, edgeMax, direction });
      const initialRate = MOBILE_HOLD_SPEED_RATE;
      triggerMobileHaptic("light");

      const state: HoldSeekSession = {
        mode: direction,
        pointerId: origin.pointerId,
        rotated90,
        edgeMin,
        edgeMax,
        anchorPos,
        stepOut,
        rateIndex: MOBILE_HOLD_SPEED_DEFAULT_INDEX,
        rate: initialRate,
        stepping: direction === "rewind",
        maxNativeRate: Number.POSITIVE_INFINITY,
        wasPlaying,
        startTime,
        virtualTime: startTime,
        lastTickMs: now,
        lastMediaSeekMs: now,
        lastAppliedTime: startTime,
        lastUiSyncMs: now,
        probeStartWallMs: now,
        probeStartMediaSec: startTime,
        hitBoundary: direction === "rewind" && startTime <= 0.02,
        rafId: null,
      };
      holdSeekRef.current = state;
      setHoldSeekMode(direction);
      setHoldSeekRate(initialRate);
      setHoldSeekTime(startTime);

      if (direction === "forward") {
        watchStatsRef.current.speedupUsed = true;
        syncHoldHlsBuffer(initialRate);
        applyElementPlaybackRate(element, initialRate);
        if (element.paused) {
          void element
            .play()
            .then(() => {
              if (holdSeekRef.current === state && !state.stepping) {
                applyElementPlaybackRate(element, state.rate);
              }
            })
            .catch(() => {});
        }
        startHoldSeekLoop(state);
        return;
      }

      if (!element.paused) {
        element.pause();
      }
      if (state.hitBoundary) return;
      startHoldSeekLoop(state);
    },
    [
      applyElementPlaybackRate,
      cancelScrub,
      startHoldSeekLoop,
      stopHoldSeek,
      syncHoldHlsBuffer,
      video.durationSec,
    ],
  );

  // Keep feed scrolling locked and track thumb movement immediately when hold-seek activates on iOS.
  useEffect(() => {
    if (!active) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const lockActiveHoldTouchMove = (event: TouchEvent) => {
      if (holdSeekRef.current === null) return;
      if (event.cancelable) {
        event.preventDefault();
      }
      const touch = event.touches[0];
      if (event.touches.length === 1 && touch) {
        updateHoldSeekPointer(touch.clientX, touch.clientY);
      }
    };
    viewport.addEventListener("touchmove", lockActiveHoldTouchMove, { passive: false });
    return () => {
      viewport.removeEventListener("touchmove", lockActiveHoldTouchMove);
    };
  }, [active, updateHoldSeekPointer]);

  // Track sliding across the full viewport (even over the action rail) and always exit hold-seek on release.
  useEffect(() => {
    if (holdSeekMode === null) return;
    const endHold = () => {
      suppressClickRef.current = true;
      suppressClickUntilRef.current = performance.now() + 500;
      clearLongPressTimer();
      stopHoldSeek();
    };
    const onPointerMove = (event: PointerEvent) => {
      const hs = holdSeekRef.current;
      if (!hs) return;
      if (hs.pointerId !== null && event.pointerId !== hs.pointerId) return;
      updateHoldSeekPointer(event.clientX, event.clientY);
    };
    const onTouchMove = (event: TouchEvent) => {
      if (holdSeekRef.current === null) return;
      if (event.cancelable) {
        event.preventDefault();
      }
      const touch = event.touches[0];
      if (event.touches.length === 1 && touch) {
        updateHoldSeekPointer(touch.clientX, touch.clientY);
      }
    };
    const onPointerEnd = (event: PointerEvent) => {
      const lpId = longPressStateRef.current.pointerId;
      if (lpId !== null && event.pointerId !== lpId) return;
      endHold();
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length > 0) return;
      endHold();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        clearLongPressTimer();
        stopHoldSeek({ resumePlayback: false });
      }
    };
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
    window.addEventListener("pointerup", onPointerEnd, true);
    window.addEventListener("pointercancel", onPointerEnd, true);
    window.addEventListener("touchend", onTouchEnd, true);
    window.addEventListener("touchcancel", onTouchEnd, true);
    window.addEventListener("blur", endHold);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("touchmove", onTouchMove, true);
      window.removeEventListener("pointerup", onPointerEnd, true);
      window.removeEventListener("pointercancel", onPointerEnd, true);
      window.removeEventListener("touchend", onTouchEnd, true);
      window.removeEventListener("touchcancel", onTouchEnd, true);
      window.removeEventListener("blur", endHold);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [clearLongPressTimer, holdSeekMode, stopHoldSeek, updateHoldSeekPointer]);

  useEffect(() => {
    clearLongPressTimer();
    longPressStateRef.current.triggered = false;
    stopHoldSeek({ resumePlayback: false });
    cancelScrub();
    pendingSeekRef.current = null;
    if (!active) {
      setCreatorPullPx(0);
      swipeStateRef.current.pointerId = null;
      swipeStateRef.current.axis = "none";
    }
    return () => {
      clearLongPressTimer();
      stopHoldSeek({ resumePlayback: false });
      cancelScrub();
    };
  }, [active, cancelScrub, clearLongPressTimer, stopHoldSeek, video.key]);

  const canSwipeCreator = Boolean(active && onOpenCreator && !landscapeFullscreen);
  const creatorSwipeThreshold = Math.min(84, (viewportRef.current?.clientWidth || 340) * 0.22);

  const handleViewportPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!active || event.button > 0 || !event.isPrimary || scrubStateRef.current !== null) return;
    if (isInteractiveLongPressTarget(event.target)) return;

    suppressClickRef.current = false;
    longPressStateRef.current.triggered = false;
    clearLongPressTimer();

    if (canSwipeCreator) {
      swipeStateRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startTime: performance.now(),
        axis: "none",
      };
    }

    if (
      isLongPressEligibleNow(event.pointerType) &&
      !mobileSettingsOpen &&
      !subtitleSettingsOpen &&
      !subtitleListOpen &&
      activeCheckpoint === null
    ) {
      const zone = resolveMobileLongPressZone({
        clientX: event.clientX,
        clientY: event.clientY,
        rect: event.currentTarget.getBoundingClientRect(),
        rotated90: isPortraitRotatedLandscapeFullscreen(landscapeFullscreen),
      });
      const wantsHoldSeek = zone !== "center";
      if (!wantsHoldSeek || playbackReadyRef.current) {
        longPressStateRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          currentX: event.clientX,
          currentY: event.clientY,
          triggered: false,
          zone,
        };
        const delayMs = wantsHoldSeek
          ? MOBILE_HOLD_SPEED_DELAY_MS
          : MOBILE_SETTINGS_LONG_PRESS_MS;
        longPressTimerRef.current = window.setTimeout(() => {
          longPressTimerRef.current = null;
          const cur = longPressStateRef.current;
          if (cur.pointerId !== event.pointerId) return;
          cur.triggered = true;
          suppressClickRef.current = true;
          suppressClickUntilRef.current = performance.now() + 650;
          swipeStateRef.current.pointerId = null;
          swipeStateRef.current.axis = "none";
          setCreatorPullPx(0);
          if (cur.zone === "center") {
            triggerMobileHaptic("medium");
            setMobileSettingsOpen(true);
          } else {
            startHoldSeek(cur.zone === "left" ? "rewind" : "forward", {
              pointerId: cur.pointerId,
              clientX: cur.currentX,
              clientY: cur.currentY,
            });
          }
        }, delayMs);
      }
    }
  };

  const handleViewportPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const activeHold = holdSeekRef.current;
    if (
      activeHold !== null &&
      (activeHold.pointerId === null || activeHold.pointerId === event.pointerId)
    ) {
      updateHoldSeekPointer(event.clientX, event.clientY);
      return;
    }

    const lp = longPressStateRef.current;
    if (lp.pointerId === event.pointerId && !lp.triggered) {
      lp.currentX = event.clientX;
      lp.currentY = event.clientY;
      if (
        exceededMobileLongPressSlop({
          startX: lp.startX,
          startY: lp.startY,
          clientX: event.clientX,
          clientY: event.clientY,
        })
      ) {
        clearLongPressTimer();
      }
    }

    const st = swipeStateRef.current;
    if (st.pointerId !== event.pointerId || !canSwipeCreator || lp.triggered) return;
    const dx = event.clientX - st.startX;
    const dy = event.clientY - st.startY;

    if (st.axis === "none") {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      clearLongPressTimer();
      if (dx < 0 && Math.abs(dx) > Math.abs(dy) * 1.25) {
        st.axis = "horizontal";
        suppressClickRef.current = true;
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Ignore pointer capture failure on synthetic events
        }
      } else {
        st.axis = "vertical";
        return;
      }
    }

    if (st.axis === "horizontal") {
      setCreatorPullPx(Math.max(0, Math.min(150, -dx)));
    }
  };

  const finishViewportPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    const lp = longPressStateRef.current;
    if (lp.pointerId === event.pointerId) {
      if (lp.triggered || holdSeekRef.current !== null) {
        suppressClickRef.current = true;
        suppressClickUntilRef.current = performance.now() + 500;
      }
      clearLongPressTimer();
      if (holdSeekRef.current !== null) {
        stopHoldSeek();
      }
    }

    const st = swipeStateRef.current;
    if (st.pointerId !== event.pointerId) return;
    const dx = event.clientX - st.startX;
    const dt = Math.max(1, performance.now() - st.startTime);
    const wasHorizontal = st.axis === "horizontal";

    st.pointerId = null;
    st.axis = "none";
    setCreatorPullPx(0);

    if (wasHorizontal && canSwipeCreator && !lp.triggered) {
      const fastFlick = dx < -34 && Math.abs(dx) / dt > 0.4;
      if (dx <= -creatorSwipeThreshold || fastFlick) {
        onOpenCreator?.();
      }
    }
  };

  const pullProgress = creatorPullPx > 0 ? Math.min(1, creatorPullPx / creatorSwipeThreshold) : 0;
  const pullArmed = creatorPullPx >= creatorSwipeThreshold;

  return (
    <div className={`video-player ${subtitleListOpen ? "has-subtitle-list-open" : ""}`}>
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
      {active && playback.ready && (muted || autoplayBlocked) && (
        <button
          type="button"
          className={`mobile-sound-prompt ${autoplayBlocked ? "is-autoplay-blocked" : ""}`}
          onClick={handleToggleMute}
        >
          <VolumeX size={14} aria-hidden="true" />{" "}
          {autoplayBlocked
            ? systemVolumeSynced && !hardwareVolumeOnly
              ? `Chạm để mở tiếng (${Math.round(displayedVolume * 100)}%)`
              : "Chạm để mở lại tiếng"
            : "Chạm để bật tiếng"}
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
      <div
        ref={viewportRef}
        className={`player-viewport ${canSwipeCreator ? "has-creator-swipe" : ""}`}
        data-hold-seek={holdSeekMode ?? undefined}
        onPointerDown={handleViewportPointerDown}
        onPointerMove={handleViewportPointerMove}
        onPointerUp={finishViewportPointer}
        onPointerCancel={finishViewportPointer}
        onContextMenu={(event) => {
          if (
            longPressStateRef.current.triggered ||
            holdSeekRef.current !== null ||
            isLongPressEligibleNow("mouse")
          ) {
            event.preventDefault();
          }
        }}
      >
        <div
          className={`native-video-surface ${creatorPullPx > 0 ? "is-creator-pulling" : ""}`}
          style={
            creatorPullPx > 0
              ? ({
                  transform: `translate3d(${-Math.min(30, creatorPullPx * 0.24)}px, 0, 0)`,
                } as CSSProperties)
              : undefined
          }
        >
          <video
            ref={videoRef}
            className={`native-video-element ${hasSubtitles ? "has-custom-subtitles" : ""}`}
            src={mediaSrc ?? undefined}
            poster={resolvePosterImageUrl(video) ?? undefined}
            playsInline
            preload={htmlPreload}
            disableRemotePlayback={hasIosCache() && activeUseHls && !nativeHls}
            loop={!autoNext}
            muted={!active || muted || autoplayMutedFallback}
            onClick={
              active
                ? () => {
                    if (
                      suppressClickRef.current ||
                      performance.now() < suppressClickUntilRef.current
                    ) {
                      suppressClickRef.current = false;
                      return;
                    }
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
                if (activeUseHls && !hlsInstanceRef.current && activeRef.current) {
                  reportObservedHlsHeight(Math.min(el.videoWidth, el.videoHeight));
                }
              }
              if (active && Number.isFinite(el.duration) && el.duration > 0) {
                resumeTimeAfterRecoveryRef.current ??= takeIosSeek(video.key);
              }
              if (
                resumeTimeAfterRecoveryRef.current !== null &&
                resumeTimeAfterRecoveryRef.current > 0.2
              ) {
                const targetTime = resumeTimeAfterRecoveryRef.current;
                resumeTimeAfterRecoveryRef.current = null;
                if (Number.isFinite(el.duration) && el.duration > 1) {
                  el.currentTime = Math.min(targetTime, Math.max(0, el.duration - 0.5));
                }
              }
              setMediaErrorCode(null);
              syncTracks(el);
              setPlayback((prev) => ({
                ...prev,
                ready: true,
                duration: Number.isFinite(el.duration) ? el.duration : prev.duration,
                buffered: readBufferedEnd(el),
              }));
            }}
            onResize={(event) => {
              const el = event.currentTarget;
              if (activeUseHls && !hlsInstanceRef.current && activeRef.current && el.videoWidth > 0 && el.videoHeight > 0) {
                reportObservedHlsHeight(Math.min(el.videoWidth, el.videoHeight));
              }
            }}
            onLoadedData={(event) => {
              // Background preloaded slide (active+1) notifies cascade as soon as frame 0 is decoded;
              // decoder retention still requires sufficient runway / canplay.
              const el = event.currentTarget;
              if (!active && preloadMode === "auto") {
                notifyReady();
                evaluateElementPlayable(el);
              } else if (active) {
                applyElementPlaybackRate(el, getDesiredPlaybackRate());
                reportBufferHealth(el, false);
                evaluateElementPlayable(el);
              }
            }}
            onCanPlay={(event) => {
              const el = event.currentTarget;
              if (!active && preloadMode === "auto" && hlsInstanceRef.current) {
                alignHlsPreview(el);
              }
              if (!active) notifyReady();
              else reportBufferHealth(el, false);
              evaluateElementPlayable(el);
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
            onCanPlayThrough={(event) => {
              const el = event.currentTarget;
              if (!active) notifyReady();
              else reportBufferHealth(el, false);
              evaluateElementPlayable(el);
            }}
            onPlay={(event) => {
              if (active) {
                applyElementPlaybackRate(event.currentTarget, getDesiredPlaybackRate());
                const st = watchStatsRef.current;
                if (st.pausedAtMs > 0) {
                  st.pauseSec += Math.min(
                    45,
                    Math.max(0, (performance.now() - st.pausedAtMs) / 1000),
                  );
                  st.pausedAtMs = 0;
                }
              }
              setPlayback((prev) => ({ ...prev, status: "playing", ready: true }));
            }}
            onPlaying={(event) => {
              if (active) {
                applyElementPlaybackRate(event.currentTarget, getDesiredPlaybackRate());
              }
              autoRecoveryAttemptRef.current = 0;
              setMediaErrorCode(null);
              reportBufferHealth(event.currentTarget, false);
              evaluateElementPlayable(event.currentTarget);
              setPlayback((prev) => ({ ...prev, status: "playing", ready: true }));
            }}
            onRateChange={(event) => {
              if (!activeRef.current) return;
              const el = event.currentTarget;
              const hs = holdSeekRef.current;
              if (hs?.mode === "forward" && !hs.stepping) {
                if (el.playbackRate < hs.rate - 0.15) {
                  if (hs.rate > MOBILE_HOLD_SPEED_RATE && rateEnforceRef.current.count >= 1) {
                    hs.maxNativeRate = Math.min(hs.maxNativeRate, Math.max(1, el.playbackRate));
                    enterHoldStepping(el, hs, performance.now());
                    if (hs.rafId === null) startHoldSeekLoop(hs);
                    return;
                  }
                  if (rateEnforceRef.current.count < 2) {
                    rateEnforceRef.current.count += 1;
                    applyElementPlaybackRate(el, hs.rate, false);
                  }
                }
                return;
              }
              if (hs?.stepping) return;
              const desired = playbackRateRef.current;
              if (
                !el.paused &&
                Math.abs(el.playbackRate - desired) > 0.05 &&
                rateEnforceRef.current.count < 2
              ) {
                rateEnforceRef.current.count += 1;
                applyElementPlaybackRate(el, desired, false);
              }
            }}
            onPause={() =>
              setPlayback((prev) => ({
                ...prev,
                status: prev.status === "error" ? "error" : "paused",
              }))
            }
            onWaiting={(event) => {
              if (active) {
                reportBufferHealth(event.currentTarget, true);
                setPlayback((prev) => ({ ...prev, status: "buffering" }));
              }
            }}
            onDurationChange={(event) => {
              const resolved = resolveSeekableDuration(event.currentTarget, 0, video.durationSec);
              if (resolved > 0) {
                setPlayback((prev) =>
                  Math.abs(prev.duration - resolved) < 0.05 ? prev : { ...prev, duration: resolved },
                );
              }
            }}
            onSeeked={(event) => {
              if (!active) return;
              if (holdSeekRef.current?.stepping || scrubStateRef.current !== null) return;
              const el = event.currentTarget;
              if (pendingSeekRef.current && !el.seeking) {
                pendingSeekRef.current = null;
              }
              if (pendingSeekRef.current === null && Number.isFinite(el.currentTime)) {
                watchStatsRef.current.lastTime = el.currentTime;
                setPlayback((prev) => ({
                  ...prev,
                  currentTime: el.currentTime,
                  buffered: readBufferedEnd(el),
                }));
              }
            }}
            onTimeUpdate={(event) => {
              if (!active) return;
              const el = event.currentTarget;
              reportBufferHealth(el, false);
              const cur = el.currentTime;
              const dur = resolveSeekableDuration(el, 0, video.durationSec) || null;
              const pending = pendingSeekRef.current;
              if (
                pending &&
                !el.seeking &&
                (Math.abs(cur - pending.targetSec) <= 0.85 || performance.now() >= pending.untilMs)
              ) {
                pendingSeekRef.current = null;
              }
              const seekInFlight = pendingSeekRef.current !== null || el.seeking;
              const isStepping = holdSeekRef.current?.stepping === true;
              const isScrubActive = scrubStateRef.current !== null || dragging || seek !== null;

              if (!seekInFlight && !isStepping) {
                reportActivePlaybackPosition(video.key, cur, dur);
              }
              const st = watchStatsRef.current;
              if (dur && dur > 0) {
                st.durationSec = dur;
                if (!seekInFlight && !isStepping) {
                  st.maxProgress = Math.max(st.maxProgress, Math.min(1, cur / dur));
                }
              }
              const delta = cur - st.lastTime;
              if (
                !seekInFlight &&
                !isStepping &&
                delta > 0 &&
                delta <= 2.5 &&
                document.visibilityState === "visible"
              ) {
                st.coverage.add(st.lastTime, cur);
                st.watchedSec += delta;
              } else if (
                !seekInFlight &&
                !isStepping &&
                !isScrubActive &&
                dur &&
                dur >= 1.5 &&
                st.lastTime >= dur * 0.78 &&
                cur <= Math.min(2.5, dur * 0.3)
              ) {
                // Native HTML5 <video loop> wrapped seamlessly back to the beginning
                st.replays += 1;
              }
              if (!seekInFlight && !isStepping) {
                st.lastTime = cur;
              }
              if (checkpointReplayEndRef.current !== null && cur >= checkpointReplayEndRef.current) {
                checkpointReplayEndRef.current = null;
                setReplayingCheckpoint(false);
                pausedByCheckpointRef.current = true;
                el.pause();
              } else if (
                !seekInFlight &&
                holdSeekRef.current === null &&
                !isScrubActive &&
                delta > 0 &&
                delta <= 2.5 &&
                activeCheckpoint === null &&
                checkpointReplayEndRef.current === null &&
                checkpoints.length > 0 &&
                document.visibilityState === "visible"
              ) {
                const due = checkpoints.find(
                  (cp) =>
                    cp.triggerAtSec !== null &&
                    cp.triggerAtSec !== undefined &&
                    !triggeredCheckpointIdsRef.current.has(cp.instanceId) &&
                    cur >= cp.triggerAtSec &&
                    cur <= cp.triggerAtSec + 1.8,
                );
                if (due) {
                  triggeredCheckpointIdsRef.current.add(due.instanceId);
                  pausedByCheckpointRef.current = true;
                  el.pause();
                  setActiveCheckpoint(due);
                }
              }
              const nextDur = dur ?? undefined;
              const nextBuf = readBufferedEnd(el);
              setPlayback((prev) => {
                const durResolved = nextDur ?? prev.duration;
                const nextTime = seekInFlight || isStepping ? prev.currentTime : cur;
                if (
                  !isScrubActive &&
                  Math.abs(nextTime - prev.currentTime) < 0.25 &&
                  Math.abs(nextBuf - prev.buffered) < 1 &&
                  durResolved === prev.duration
                ) {
                  return prev;
                }
                return {
                  ...prev,
                  currentTime: nextTime,
                  duration: durResolved,
                  buffered: nextBuf,
                };
              });
            }}
            onProgress={(event) => {
              const el = event.currentTarget;
              if (!active) {
                if (preloadMode === "auto") {
                  evaluateElementPlayable(el);
                }
                return;
              }
              evaluateElementPlayable(el);
              reportBufferHealth(el, el.readyState < 3 && !el.paused);
              const nextBuf = readBufferedEnd(el);
              setPlayback((prev) =>
                Math.abs(nextBuf - prev.buffered) < 0.5 ? prev : { ...prev, buffered: nextBuf },
              );
            }}
            onEnded={() => {
              if (holdSeekRef.current !== null) {
                stopHoldSeek({ resumePlayback: false });
              }
              if (active) {
                watchStatsRef.current.maxProgress = 1;
                watchStatsRef.current.wasEnded = true;
              }
              setPlayback((prev) => ({ ...prev, status: "ended" }));
              if (active && autoNext && onNext) onNext();
            }}
            onError={(event) => {
              const el = event.currentTarget;
              const errCode = el.error?.code ?? 0;
              invalidateAcceleratorMediaUrl(baseVideoSrc);

              // If HLS playback errored at the <video> element level, fall back cleanly to original MP4
              if (activeUseHls) {
                if (el.currentTime > 0.2) {
                  resumeTimeAfterRecoveryRef.current = el.currentTime;
                }
                syncPlayableState(false);
                setHlsFallbackToMp4(true);
                return;
              }

              // Background preloaded slide errored off-screen:
              if (!active) {
                // MEDIA_ERR_ABORTED (1) is benign cancellation
                if (errCode === 1) return;
                notifyReady();
                needsReloadOnActiveRef.current = true;
                syncPlayableState(false);
                // Retry transient failures only. Navigation is independent of playback.
                if (errCode === 3 || errCode === 4) return;
                if (preloadModeRef.current === "auto" && backgroundRetryCountRef.current < 2) {
                  const attempt = backgroundRetryCountRef.current;
                  backgroundRetryCountRef.current += 1;
                  if (backgroundRetryTimerRef.current !== null) {
                    window.clearTimeout(backgroundRetryTimerRef.current);
                  }
                  if (attempt === 0 && !bypassSw) {
                    backgroundRetryTimerRef.current = window.setTimeout(() => {
                      backgroundRetryTimerRef.current = null;
                      needsReloadOnActiveRef.current = false;
                      setBypassSw(true);
                    }, 600);
                  } else {
                    backgroundRetryTimerRef.current = window.setTimeout(() => {
                      backgroundRetryTimerRef.current = null;
                      const cur = videoRef.current;
                      if (!cur || activeRef.current) return;
                      needsReloadOnActiveRef.current = false;
                      cur.load();
                    }, 1800);
                  }
                }
                return;
              }

              // MEDIA_ERR_ABORTED (1) is benign cancellation
              if (errCode === 1) return;

              // First active error: transparently fall back to direct network stream (bypassing SW)
              // while preserving playback position so transient SW/tunnel resets are invisible to the user.
              if (autoRecoveryAttemptRef.current === 0) {
                autoRecoveryAttemptRef.current = 1;
                resumeTimeAfterRecoveryRef.current = el.currentTime > 0.2 ? el.currentTime : null;
                setMediaErrorCode(null);
                setPlayback((prev) => ({
                  ...prev,
                  status: prev.ready ? "buffering" : "loading",
                }));
                if (!bypassSw) {
                  setBypassSw(true);
                  return;
                }
                networkRetryTimerRef.current = window.setTimeout(() => {
                  networkRetryTimerRef.current = null;
                  const cur = videoRef.current;
                  if (!cur) return;
                  cur.load();
                  void cur.play().catch(() => {});
                }, 350);
                return;
              }

              // Second chance for transient network disconnects (e.g., Cloudflare Tunnel edge reconnect)
              if (autoRecoveryAttemptRef.current === 1 && (errCode === 2 || errCode === 0)) {
                autoRecoveryAttemptRef.current = 2;
                if (el.currentTime > 0.2) {
                  resumeTimeAfterRecoveryRef.current = el.currentTime;
                }
                setPlayback((prev) => ({
                  ...prev,
                  status: prev.ready ? "buffering" : "loading",
                }));
                networkRetryTimerRef.current = window.setTimeout(() => {
                  networkRetryTimerRef.current = null;
                  const cur = videoRef.current;
                  if (!cur) return;
                  cur.load();
                  void cur.play().catch(() => {});
                }, 650);
                return;
              }

              // Do not stall lookahead cascade if a video genuinely fails after direct retries
              notifyReady();
              syncPlayableState(false);
              onBufferHealthChangeRef.current?.(true, false, false);
              setMediaErrorCode(errCode);
              setPlayback((prev) => ({ ...prev, status: "error", ready: false }));
            }}
          >
          </video>

          {active &&
            activeCheckpoint === null &&
            holdSeekMode === null &&
            playback.ready &&
            (playback.status === "paused" || (landscapeFullscreen && hudVisible)) && (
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
        {active && holdSeekMode !== null && (
          <>
            <div
              className={`hold-speed-edge is-${holdSeekMode}`}
              data-hold-rate={holdSeekRate}
              aria-hidden="true"
            />
            <div
              className={`hold-speed-indicator is-${holdSeekMode}`}
              data-hold-rate={holdSeekRate}
              role="status"
              aria-live="polite"
            >
              <div className="hold-speed-main">
                {holdSeekMode === "rewind" ? (
                  <>
                    <Rewind size={15} fill="currentColor" aria-hidden="true" />
                    <span>Tua lùi {holdSeekRate}x</span>
                    <span className="hold-speed-time">
                      {formatPlaybackTime(holdSeekTime ?? position)}
                    </span>
                  </>
                ) : (
                  <>
                    <span>Tua nhanh {holdSeekRate}x</span>
                    <span className="hold-speed-time">
                      {formatPlaybackTime(holdSeekTime ?? position)}
                    </span>
                    <FastForward size={15} fill="currentColor" aria-hidden="true" />
                  </>
                )}
              </div>
              <div className="hold-speed-steps" aria-hidden="true">
                <span className="hold-speed-arrow">‹</span>
                {getOrderedHoldSpeedRates(holdSeekMode).map((rate) => (
                  <span
                    key={rate}
                    className={`hold-speed-step ${rate === holdSeekRate ? "is-active" : ""}`}
                  >
                    {rate}x
                  </span>
                ))}
                <span className="hold-speed-arrow">›</span>
              </div>
            </div>
          </>
        )}
        {active && hasSubtitles && (
          <SubtitleOverlay
            videoRef={videoRef}
            timeline={subtitleTimeline}
            loading={subtitleLoading}
            translating={subtitleTranslating}
            error={subtitleError}
            onRetry={retrySubtitleTimeline}
            active={active}
            cleanView={cleanView}
            landscapeFullscreen={landscapeFullscreen}
            settings={subtitleSettings}
            onUpdateSettings={updateSubtitleSettings}
            onActiveCueChange={(cue) => setActiveCue(cue)}
            onWarmWindow={warmWindowAround}
            onSubtitleInteraction={recordSubtitleInteraction}
          />
        )}

        {active && activeCheckpoint && (
          <MidVideoCheckOverlay
            checkpoint={activeCheckpoint}
            replaying={replayingCheckpoint}
            onReplaySnippet={handleReplayCheckpointSnippet}
            onResult={handleMidVideoOverlayResult}
            onResume={handleResumeFromCheckpoint}
            onMuteForSession={handleMuteMidVideo}
          />
        )}

        {active && hasSubtitles && !cleanView && (
          <div
            className="od-mobile-sub-rail"
            onPointerDown={(event) => event.stopPropagation()}
            onTouchStart={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className={`od-mobile-rail-btn ${subtitlesOn ? "is-active" : ""}`}
              aria-pressed={subtitlesOn}
              aria-label={subtitlesOn ? "Tắt phụ đề" : "Bật phụ đề"}
              title={subtitlesOn ? "Tắt phụ đề (nhấn giữ video để mở cài đặt)" : "Bật phụ đề"}
              onClick={toggleSubtitlesMaster}
            >
              <Captions size={16} />
              <span>{subtitlesOn ? "CC" : "Tắt"}</span>
            </button>
          </div>
        )}

        {creatorPullPx > 6 && (
          <div
            className={`creator-swipe-hint ${pullArmed ? "is-armed" : ""}`}
            style={
              {
                opacity: Math.min(1, 0.25 + pullProgress * 0.75),
                transform: `translate3d(${(1 - pullProgress) * 44}px, -50%, 0)`,
              } as CSSProperties
            }
            aria-hidden="true"
          >
            <ChevronLeft size={16} />
            <span>{pullArmed ? `Mở kênh @${video.creator}` : `Xem kênh @${video.creator}`}</span>
          </div>
        )}
      </div>

      {active && hasSubtitles && subtitleSettings.videoShowSubtitleList && subtitleListOpen && (
        <Suspense fallback={null}>
          <SubtitleListPanel
            open={subtitleListOpen}
            onClose={() => setSubtitleListOpen(false)}
            onOpenSettings={() => setSubtitleSettingsOpen(true)}
            timeline={subtitleTimeline}
            loading={subtitleLoading}
            loadingMore={subtitleLoadingMore}
            translating={subtitleTranslating}
            totalCues={subtitleTotalCues}
            translatedCount={subtitleTranslatedCount}
            error={subtitleError}
            onRetry={retrySubtitleTimeline}
            onWarmCueRange={warmCueRange}
            activeCueId={activeCue?.id ?? null}
            settings={subtitleSettings}
            onUpdateSettings={updateSubtitleSettings}
            onSeekToCue={seekToSubtitleCue}
            onPauseVideo={() => {
              recordUserPause();
              videoRef.current?.pause();
            }}
            onSubtitleInteraction={recordSubtitleInteraction}
          />
        </Suspense>
      )}

      {active && subtitleSettingsOpen && (
        <Suspense fallback={null}>
          <SubtitleSettingsModal
            open={subtitleSettingsOpen}
            onClose={() => setSubtitleSettingsOpen(false)}
            settings={subtitleSettings}
            onUpdate={updateSubtitleSettings}
            onReset={resetSubtitleSettings}
            sourceLanguage={subtitleTimeline?.sourceLanguage ?? video.subtitles[effectiveTrackIndex]?.lang}
            transliterationKind={subtitleTimeline?.transliterationKind}
            availableTranslations={subtitleTimeline?.availableTranslations}
            sampleCue={
              activeCue
                ? {
                    text: activeCue.text,
                    pronunciation: activeCue.sourceTransliteration,
                    translation: activeCue.translation,
                  }
                : subtitleTimeline?.cues[0]
                  ? {
                      text: subtitleTimeline.cues[0].text,
                      pronunciation: subtitleTimeline.cues[0].sourceTransliteration,
                      translation: subtitleTimeline.cues[0].translation,
                    }
                  : undefined
            }
          />
        </Suspense>
      )}

      {active && mobileSettingsOpen && (
        <MobilePlaybackSheet
          open={mobileSettingsOpen}
          onClose={() => setMobileSettingsOpen(false)}
          creatorName={video.creator}
          cleanView={cleanView}
          onCleanViewChange={onCleanViewChange}
          autoNext={autoNext}
          onAutoNextChange={onAutoNextChange}
          hasAudio
          muted={muted || autoplayBlocked}
          audioDisabled={!playback.ready}
          onToggleMute={handleToggleMute}
          canFullscreen={Boolean(document.fullscreenEnabled || effectiveOrientation === "landscape")}
          isFullscreen={isFullscreenActive}
          onToggleFullscreen={() => void toggleFullscreen()}
          playbackRate={playbackRate}
          playbackReady={playback.ready}
          onSelectPlaybackRate={selectRate}
          hasHls={Boolean(video.hlsUrl)}
          qualityMode={qualityMode}
          activeUseHls={activeUseHls}
          hlsActiveHeight={hlsActiveHeight}
          onSelectQualityMode={selectQualityMode}
          hasSubtitles={hasSubtitles}
          subtitlesOn={subtitlesOn}
          subtitleTrackLabel={video.subtitles[effectiveTrackIndex]?.label}
          subtitleTrackIndex={effectiveTrackIndex}
          subtitleTrackCount={video.subtitles.length}
          showSubtitleList={subtitleSettings.videoShowSubtitleList}
          subtitleListOpen={subtitleListOpen}
          onToggleSubtitles={toggleSubtitlesMaster}
          onCycleSubtitleTrack={() =>
            setActiveTrackIndex((prev) => (prev + 1) % video.subtitles.length)
          }
          onToggleSubtitleList={() => setSubtitleListOpen((prev) => !prev)}
          onOpenSubtitleSettings={() => setSubtitleSettingsOpen(true)}
          onOpenDetails={onDetails}
          onOpenCreator={onOpenCreator}
        />
      )}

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
            <div
              ref={setScrubberEl}
              className="playback-scrubber"
              role="slider"
              tabIndex={scrubberDisabled ? -1 : 0}
              aria-label="Tua video"
              aria-valuemin={0}
              aria-valuemax={Number(effectiveDuration.toFixed(1))}
              aria-valuenow={Number(position.toFixed(1))}
              aria-valuetext={`${formatPlaybackTime(position)} / ${formatPlaybackTime(effectiveDuration)}`}
              aria-disabled={scrubberDisabled || undefined}
              data-seeking={dragging || seek !== null}
              data-hold-seek={holdSeekMode ?? undefined}
              data-disabled={scrubberDisabled || undefined}
              style={
                {
                  "--played": `${progress}%`,
                  "--buffered": `${bufferedPct}%`,
                } as CSSProperties
              }
              onPointerDown={handleScrubberPointerDown}
              onPointerMove={handleScrubberPointerMove}
              onPointerUp={(event) => finishScrubberPointer(event, true)}
              onPointerCancel={(event) => finishScrubberPointer(event, false)}
              onLostPointerCapture={(event) => finishScrubberPointer(event, false)}
              onKeyDown={handleScrubberKeyDown}
              onClick={(event) => event.stopPropagation()}
            >
              <span className="playback-time" aria-hidden="true">
                {formatPlaybackTime(position)} / {formatPlaybackTime(effectiveDuration)}
              </span>
              <span className="playback-progress" aria-hidden="true">
                <span className="playback-progress-track">
                  <span className="playback-progress-buffered" />
                  <span className="playback-progress-played" />
                </span>
                <span className="playback-progress-thumb" />
              </span>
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
                {formatPlaybackTime(position)} / {formatPlaybackTime(effectiveDuration)}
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
                <div className={`od-toolbar-pill ${subtitlesOn ? "is-enabled" : ""}`}>
                  <button
                    type="button"
                    className="od-pill-toggle"
                    aria-label={subtitlesOn ? "Tắt phụ đề" : "Bật phụ đề"}
                    aria-pressed={subtitlesOn}
                    title={
                      subtitlesOn
                        ? `Phụ đề: ${video.subtitles[effectiveTrackIndex]?.label ?? "BẬT"} (Phím C)`
                        : "Bật phụ đề (Phím C)"
                    }
                    onClick={toggleSubtitlesMaster}
                  >
                    <Captions size={15} />
                    <span>{subtitlesOn ? "BẬT" : "TẮT"}</span>
                  </button>
                  {subtitleSettings.videoShowSubtitleList && (
                    <button
                      type="button"
                      className={`od-pill-icon ${subtitleListOpen ? "is-active" : ""}`}
                      aria-label="Mở hoặc đóng danh sách phụ đề"
                      aria-pressed={subtitleListOpen}
                      title="Danh sách phụ đề"
                      onClick={() => setSubtitleListOpen((prev) => !prev)}
                    >
                      <List size={15} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="od-pill-icon"
                    aria-label="Mở cài đặt phụ đề video"
                    title="Cài đặt phụ đề"
                    onClick={() => setSubtitleSettingsOpen(true)}
                  >
                    <Settings size={15} />
                  </button>
                </div>
              )}

              <VolumeControl
                displayedVolume={displayedVolume}
                autoplayBlocked={autoplayBlocked}
                disabled={!playback.ready}
                systemSynced={systemVolumeSynced}
                systemSource={systemVolumeSource}
                hardwareVolumeOnly={hardwareVolumeOnly}
                canConnectLocalBridge={canConnectLocalBridge}
                onConnectLocalBridge={onConnectLocalBridge}
                onToggleMute={handleToggleMute}
                onChangeVolume={applyVolumeLevel}
                onDragStart={() => {
                  volumeDragStartRef.current = effectiveVolumeRef.current;
                }}
                onDragEnd={commitVolumeDragGesture}
              />

              <button
                type="button"
                className="mobile-options-trigger"
                aria-label="Mở cài đặt phát"
                onClick={() => setMobileSettingsOpen(true)}
              >
                <Ellipsis size={19} />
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
                  {video.hlsUrl && (
                    <button
                      type="button"
                      onClick={() => {
                        cycleQualityMode();
                        closeOptions();
                      }}
                    >
                      Chất lượng: {qualityLabel}
                    </button>
                  )}
                  {hasSubtitles && (
                    <>
                      <label>
                        <input
                          type="checkbox"
                          checked={subtitlesOn}
                          onChange={() => {
                            toggleSubtitlesMaster();
                            closeOptions();
                          }}
                        />
                        Hiện phụ đề ({video.subtitles[effectiveTrackIndex]?.label})
                      </label>
                      {video.subtitles.length > 1 && (
                        <button
                          type="button"
                          onClick={() => {
                            setActiveTrackIndex((prev) => (prev + 1) % video.subtitles.length);
                            closeOptions();
                          }}
                        >
                          Đổi track phụ đề ({effectiveTrackIndex + 1}/{video.subtitles.length})
                        </button>
                      )}
                      {subtitleSettings.videoShowSubtitleList && (
                        <button
                          type="button"
                          onClick={() => {
                            setSubtitleListOpen((prev) => !prev);
                            closeOptions();
                          }}
                        >
                          {subtitleListOpen ? "Đóng danh sách phụ đề" : "Danh sách phụ đề"}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setSubtitleSettingsOpen(true);
                          closeOptions();
                        }}
                      >
                        Cài đặt phụ đề (Pinyin / Dịch)…
                      </button>
                    </>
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
                      handleToggleMute();
                      closeOptions();
                    }}
                  >
                    {muted || autoplayBlocked ? "Bật âm thanh" : "Tắt âm thanh"}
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
            ? mediaErrorCode === 2
              ? "Kết nối tải video bị gián đoạn. Nhấn Thử lại để tiếp tục."
              : `Không phát được tệp video (${video.videoCodec ?? "mp4"}). Trình duyệt có thể chưa hỗ trợ codec này.`
            : playback.status === "blocked"
              ? "Nhấn phát để tiếp tục; trình duyệt đang chặn tự phát."
              : playback.status === "loading" && !playback.ready
                ? "Đang tải video từ kho…"
                : playback.status === "buffering" && showBufferingBadge
                  ? "Đang đệm video…"
                  : ""}
          {playback.status === "blocked" && (
            <button type="button" className="text-button" onClick={togglePlayback}>
              Phát ngay
            </button>
          )}
          {playback.status === "error" && (
            <>
              <button
                type="button"
                className="text-button"
                onClick={() => {
                  invalidateAcceleratorMediaUrl(baseVideoSrc);
                  onRetry();
                }}
              >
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
