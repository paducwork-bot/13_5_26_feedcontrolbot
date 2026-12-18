import {
  Bookmark,
  ChevronDown,
  ChevronUp,
  Compass,
  Home,
  Sparkles,
  User,
  X,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type CommentSource,
  type FeedDurationTier,
  type FeedSlideItem,
  type FocusLanguage,
  type LearningMode,
  type LearningModeSource,
  type MediaFormatFilter,
  type Platform,
  type RubFeatureFlags,
  type SortMode,
  type TopicsResponse,
  type WarehouseVideo,
  type WatchExitDirection,
} from "../../shared/contracts";
import { useAuthSession } from "../components/auth-gate";
import { ClozeExerciseCard } from "../components/cloze-exercise-card";
import { CreatorAccountView } from "../components/creator-account-view";
import { FeedHeader } from "../components/feed-header";
import { FeedSidebar } from "../components/feed-sidebar";
import { VideoCard } from "../components/video-card";
import type { SlideNavigationTracker, WatchTelemetryPayload } from "../components/video-player";
import {
  buildSlidesFromFeedResponse,
  createWatchEventId,
  extractVideosFromSlides,
  feedContinuation,
  isExerciseCardExpired,
  mapSlideIndexToVideoIndex,
  mergeTailRerankSlides,
  pruneBufferedExercisesAfterIndex,
  pruneExpiredExercisesAfterIndex,
  pruneMismatchedLanguageSlidesAfterIndex,
  recordQuickSkipAndCheckAversion,
} from "../lib/exercise-pruner";

const PersonalProfileView = lazy(() =>
  import("../components/personal-profile-view").then((mod) => ({ default: mod.PersonalProfileView })),
);
const VideoDetailsDialog = lazy(() =>
  import("../components/video-details-dialog").then((mod) => ({ default: mod.VideoDetailsDialog })),
);
const VideoCommentsDrawer = lazy(() =>
  import("../components/video-comments-drawer").then((mod) => ({
    default: mod.VideoCommentsDrawer,
  })),
);
import { api } from "../lib/api";
import {
  clearFeedScrollSuppression,
  createFeedScrollSyncState,
  forceRealignFeedScroller,
  realignFeedScroller,
  resolveFeedScrollIndex,
} from "../lib/feed-scroller";
import { loadSavedKeys, persistSavedKeys } from "../lib/format";
import {
  findAdjacentVideoSlideIndices,
  resolveSlidePreloadMode,
} from "../lib/preload";
import { SubtitleSettingsProvider } from "../lib/subtitle-settings-context";
import { prependIosHistory } from "../lib/ios-media";
import { useIosMedia } from "../lib/use-ios-media";
import { useFeedPace } from "../lib/use-feed-pace";
import { useFeedScrollGate } from "../lib/use-feed-scroll-gate";
import { usePlaybackPreferences } from "../lib/use-playback-preferences";
import { useSystemVolume } from "../lib/use-system-volume";
import {
  cancelUpcomingPrefetch,
  canPrimeSecondHls,
  consumeInitialBootstrapFeed,
  DEFAULT_LOOKAHEAD_VIDEOS,
  getInitialSessionId,
  getIosHistory,
  isVideoHlsReady,
  peekBootstrapData,
  registerVideosMeta,
  requestAbrWarmupForUpcoming,
  resolvePosterImageUrl,
  scheduleUpcomingPrefetch,
  setActiveBufferHealth,
  setActiveMediaVideo,
  subscribeActivePlaybackBucket,
  subscribeHlsReady,
  syncCacheWindowToSw,
} from "../lib/video-accelerator";

type ViewMode = "feed" | "saved" | "profile";
type FeedSourceMode = "feed" | "saved";

const SIDEBAR_COLLAPSED_STORAGE_KEY = "rub-web-sidebar-collapsed";
const COMPACT_SIDEBAR_MEDIA = "(max-width: 1024px)";
const MOBILE_LAYOUT_MEDIA = "(max-width: 650px)";

interface ActiveCreatorTarget {
  id: string;
  displayName?: string;
  platform?: Platform;
  initialPlayVideoKey?: string | null;
}

export function FeedScreen() {
  const { user, authRequired, isLoopback, accountCount, switchAccount, logout } = useAuthSession();
  const [viewMode, setViewMode] = useState<ViewMode>("feed");
  const [feedSource, setFeedSource] = useState<FeedSourceMode>("feed");
  const [topic, setTopic] = useState<string | undefined>();
  const [platform, setPlatform] = useState<Platform | undefined>();
  const [mediaFormat, setMediaFormat] = useState<MediaFormatFilter | undefined>();
  const [durationTier, setDurationTier] = useState<FeedDurationTier>("all");
  const [sort, setSort] = useState<SortMode>("recommended");
  const [seed, setSeed] = useState<number | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  const initialBootRef = useRef(consumeInitialBootstrapFeed());
  const initialBoot = initialBootRef.current;

  const [learningMode, setLearningMode] = useState<LearningMode>(
    () =>
      initialBoot?.feed?.activeMode ??
      initialBoot?.learningMode ??
      peekBootstrapData()?.feed?.activeMode ??
      peekBootstrapData()?.learningMode ??
      "balanced",
  );
  const [learningModeSource, setLearningModeSource] = useState<LearningModeSource>(
    () =>
      initialBoot?.feed?.activeModeSource ??
      initialBoot?.learningModeSource ??
      peekBootstrapData()?.feed?.activeModeSource ??
      peekBootstrapData()?.learningModeSource ??
      "auto",
  );
  const [modeReasonVi, setModeReasonVi] = useState<string>(
    () =>
      initialBoot?.feed?.modeReasonVi ??
      initialBoot?.modeReasonVi ??
      peekBootstrapData()?.feed?.modeReasonVi ??
      peekBootstrapData()?.modeReasonVi ??
      "",
  );
  const [focusScore, setFocusScore] = useState<number>(
    () =>
      initialBoot?.feed?.focusScore ??
      initialBoot?.focusScore ??
      peekBootstrapData()?.feed?.focusScore ??
      peekBootstrapData()?.focusScore ??
      50,
  );
  const [focusLanguage, setFocusLanguage] = useState<FocusLanguage | null>(
    () =>
      initialBoot?.feed?.focusLanguage ??
      initialBoot?.focusLanguage ??
      peekBootstrapData()?.feed?.focusLanguage ??
      peekBootstrapData()?.focusLanguage ??
      null,
  );
  const [availableFocusLanguages, setAvailableFocusLanguages] = useState<FocusLanguage[]>(
    () =>
      initialBoot?.feed?.availableFocusLanguages ??
      initialBoot?.availableFocusLanguages ??
      peekBootstrapData()?.feed?.availableFocusLanguages ??
      peekBootstrapData()?.availableFocusLanguages ??
      [],
  );
  const [exerciseIntensity, setExerciseIntensity] = useState<number>(
    () =>
      initialBoot?.feed?.exerciseIntensity ??
      initialBoot?.exerciseIntensity ??
      peekBootstrapData()?.feed?.exerciseIntensity ??
      peekBootstrapData()?.exerciseIntensity ??
      0.65,
  );
  const [midVideoMuted, setMidVideoMuted] = useState<boolean>(
    () =>
      initialBoot?.feed?.midVideoMuted ??
      initialBoot?.midVideoMuted ??
      peekBootstrapData()?.feed?.midVideoMuted ??
      peekBootstrapData()?.midVideoMuted ??
      false,
  );
  const [featureFlags, setFeatureFlags] = useState<RubFeatureFlags | undefined>(
    () =>
      initialBoot?.feed?.featureFlags ??
      initialBoot?.featureFlags ??
      peekBootstrapData()?.feed?.featureFlags ??
      peekBootstrapData()?.featureFlags,
  );
  const focusLanguageRef = useRef<FocusLanguage | null>(focusLanguage);
  focusLanguageRef.current = focusLanguage;
  const learningModeRef = useRef<LearningMode>(learningMode);
  learningModeRef.current = learningMode;
  // Explicit user click-nudge triggers one immediate reload while AI keeps auto-shifting on subsequent slides
  const [modeNudge, setModeNudge] = useState<{ mode: LearningMode; seq: number } | null>(null);
  const pendingNudgeOverrideRef = useRef<LearningMode | undefined>(undefined);

  const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] = useState<boolean>(() => {
    try {
      if (typeof window !== "undefined") {
        return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === "1";
      }
    } catch {
      // Ignore storage errors
    }
    return false;
  });

  const [isCompactSidebarViewport, setIsCompactSidebarViewport] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(COMPACT_SIDEBAR_MEDIA).matches;
  });

  const [sidebarDrawerOpen, setSidebarDrawerOpen] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(COMPACT_SIDEBAR_MEDIA);
    const syncViewport = () => {
      const compact = media.matches;
      setIsCompactSidebarViewport(compact);
      if (!compact) {
        setSidebarDrawerOpen(false);
      }
    };
    syncViewport();
    media.addEventListener("change", syncViewport);
    return () => media.removeEventListener("change", syncViewport);
  }, []);

  const isSidebarCollapsed = isCompactSidebarViewport
    ? !sidebarDrawerOpen
    : desktopSidebarCollapsed;
  const isSidebarOverlay = isCompactSidebarViewport && sidebarDrawerOpen;

  const handleToggleSidebar = useCallback(() => {
    if (isCompactSidebarViewport) {
      setSidebarDrawerOpen((prev) => !prev);
      return;
    }
    setDesktopSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // Ignore storage error
      }
      return next;
    });
  }, [isCompactSidebarViewport]);

  const handleExpandSidebar = useCallback(() => {
    if (isCompactSidebarViewport) {
      setSidebarDrawerOpen(true);
      return;
    }
    setDesktopSidebarCollapsed(false);
    try {
      window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, "0");
    } catch {
      // Ignore storage error
    }
  }, [isCompactSidebarViewport]);

  const handleCloseSidebarOverlay = useCallback(() => {
    setSidebarDrawerOpen(false);
  }, []);

  const [topicsData, setTopicsData] = useState<TopicsResponse | null>(
    () => initialBoot?.topics ?? peekBootstrapData()?.topics ?? null,
  );
  const history = initialBoot?.feed ? getIosHistory() : [];
  const initialIndex = Math.max(0, history.length - 1);
  const [slides, setSlides] = useState<FeedSlideItem[]>(() =>
    initialBoot?.feed ? prependIosHistory(buildSlidesFromFeedResponse(initialBoot.feed), history) : [],
  );
  const items = useMemo(() => extractVideosFromSlides(slides), [slides]);
  const [totalCount, setTotalCount] = useState(() => initialBoot?.feed?.total ?? 0);
  const [active, setActive] = useState(initialIndex);
  const [nextCursor, setNextCursor] = useState<number | null>(
    () => initialBoot?.feed?.nextCursor ?? null,
  );
  const [loading, setLoading] = useState(() => !initialBoot?.feed);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  const [detailsVideo, setDetailsVideo] = useState<WarehouseVideo | null>(null);
  const [commentsState, setCommentsState] = useState<{
    video: WarehouseVideo;
    source: CommentSource;
  } | null>(null);
  const [activeCreator, setActiveCreator] = useState<ActiveCreatorTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);

  const {
    preferences: playbackPrefs,
    setMuted,
    setVolume,
    setPlaybackRate,
    setAutoNext,
    setCleanView,
  } = usePlaybackPreferences(user?.userId);
  const { muted, volume, playbackRate, autoNext, cleanView } = playbackPrefs;
  const {
    synced: systemVolumeSynced,
    source: systemVolumeSource,
    hardwareVolumeOnly,
    clientDesktopOs,
    volume: systemVolume,
    muted: systemMuted,
    externalChange: externalVolumeChange,
    setSystemVolume,
    setSystemMuted,
    connectLocalBridge,
  } = useSystemVolume(user?.userId);
  const effectiveMuted = systemVolumeSynced ? systemMuted : muted;
  const effectiveVolume = systemVolumeSynced ? systemVolume : hardwareVolumeOnly ? 1 : volume;
  const canConnectLocalBridge =
    !hardwareVolumeOnly && clientDesktopOs !== null && !systemVolumeSynced;

  const handleMutedChange = useCallback(
    (nextMuted: boolean) => {
      if (systemVolumeSynced) {
        setSystemMuted(nextMuted, !nextMuted && systemVolume <= 0.01 ? 0.5 : undefined);
        return;
      }
      setMuted(nextMuted);
    },
    [setMuted, setSystemMuted, systemVolume, systemVolumeSynced],
  );

  const handleVolumeChange = useCallback(
    (nextVol: number, immediate = false) => {
      if (hardwareVolumeOnly) return;
      if (systemVolumeSynced) {
        setSystemVolume(nextVol, immediate);
        return;
      }
      setVolume(nextVol);
    },
    [hardwareVolumeOnly, setSystemVolume, setVolume, systemVolumeSynced],
  );

  const handleConnectLocalBridge = useCallback(() => {
    void connectLocalBridge().then((res) => {
      if (res.status === "connected") {
        const label =
          res.os === "windows" ? "Windows" : res.os === "macos" ? "macOS" : "Linux";
        setNotice(`Đã kết nối đồng bộ 2 chiều với âm lượng ${label}.`);
      } else if (res.status === "downloaded") {
        if (res.os === "windows") {
          setNotice(
            `Đã tải ${res.filename} — mở file đó rồi quay lại tab này là tự đồng bộ 2 chiều với loa Windows!`,
          );
        } else if (res.os === "linux") {
          setNotice(
            `Đã tải ${res.filename} — chạy "bash ${res.filename}" rồi quay lại tab này là tự đồng bộ 2 chiều!`,
          );
        } else {
          setNotice(
            `Đã tải ${res.filename} — mở file đó rồi quay lại tab này là tự đồng bộ 2 chiều với loa máy Mac!`,
          );
        }
      }
    });
  }, [connectLocalBridge]);

  const [captionsEnabled, setCaptionsEnabled] = useState(false);

  const [likedKeys, setLikedKeys] = useState<string[]>(
    () => initialBoot?.interactions?.likedKeys ?? [],
  );
  const [savedKeys, setSavedKeys] = useState<string[]>(
    () => initialBoot?.interactions?.savedKeys ?? loadSavedKeys(user?.userId),
  );
  const [commentCounts, setCommentCounts] = useState<Record<string, number>>(
    () => initialBoot?.interactions?.commentCounts ?? {},
  );
  const [notice, setNotice] = useState("");
  const [settledActive, setSettledActive] = useState(initialIndex);
  const [readyKeys, setReadyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [playableKeys, setPlayableKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [scrollGateEpoch, setScrollGateEpoch] = useState(0);
  const [activeBufferState, setActiveBufferState] = useState({
    key: "",
    healthy: false,
    buffering: false,
    primeNextHls: false,
  });
  const feedColumnRef = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLElement>(null);
  const scrollSyncRef = useRef(createFeedScrollSyncState());
  const prefetchedPostersRef = useRef<Set<string>>(new Set());
  const sessionIdRef = useRef<string>(getInitialSessionId());
  const usedInitialFeedBootRef = useRef(Boolean(initialBoot?.feed));
  const usedInitialTopicsBootRef = useRef(Boolean(initialBoot?.topics));
  const usedInitialInteractionsBootRef = useRef(Boolean(initialBoot?.interactions));
  const feedEpochRef = useRef(0);
  const initialScroll = useRef(initialIndex);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && initialScroll.current > 0) {
      element.scrollTop = initialScroll.current * element.clientHeight;
      initialScroll.current = 0;
    }
  }, []);
  const activeRef = useRef(initialIndex);
  activeRef.current = active;
  const slidesRef = useRef<FeedSlideItem[]>([]);
  slidesRef.current = slides;
  const itemsRef = useRef<WarehouseVideo[]>([]);
  itemsRef.current = items;
  const quickSkipTimesRef = useRef<number[]>([]);
  const offeredLongQuizKeysRef = useRef<Set<string>>(new Set());
  const tailRefreshTimerRef = useRef<number | null>(null);
  const tailRefreshInFlightRef = useRef(false);
  const tailRefreshPendingRef = useRef(false);
  const isScrollActiveRef = useRef(false);
  const pendingSlideMutationsRef = useRef<Array<() => void>>([]);

  const runOrDeferSlideMutation = useCallback((fn: () => void, epoch = feedEpochRef.current) => {
    if (!isScrollActiveRef.current) {
      if (feedEpochRef.current === epoch) fn();
      return;
    }
    pendingSlideMutationsRef.current.push(() => {
      if (feedEpochRef.current === epoch) fn();
    });
  }, []);
  const navTransitionRef = useRef<{
    fromIndex: number;
    toIndex: number;
    direction: WatchExitDirection;
    wasVisitedBefore: boolean;
  }>({
    fromIndex: 0,
    toIndex: 0,
    direction: "next",
    wasVisitedBefore: false,
  });
  const visitedSlidesRef = useRef<Set<number>>(new Set(Array.from({ length: initialIndex + 1 }, (_, i) => i)));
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

  const { saveData, rapid, limited, advancePreview, highLatency, decoderReady } =
    useFeedPace(active, scrollGateEpoch);
  const [isTabHidden, setIsTabHidden] = useState<boolean>(
    () => typeof document !== "undefined" && document.visibilityState === "hidden",
  );
  const [deferTailPrefetch, setDeferTailPrefetch] = useState(false);
  const [activeBucketTick, setActiveBucketTick] = useState(0);
  const [hlsReadyTick, setHlsReadyTick] = useState(0);
  const deferTailTimerRef = useRef<number | null>(null);
  const likedSet = useMemo(() => new Set(likedKeys), [likedKeys]);
  const savedSet = useMemo(() => new Set(savedKeys), [savedKeys]);
  const detailsOpen = detailsVideo !== null;
  const commentsOpen = commentsState !== null;
  const isFeedPaused = viewMode === "profile" || activeCreator !== null;
  const activeSlide = slides[active];
  const activeVideo = activeSlide?.kind === "video" ? activeSlide.video : undefined;

  useEffect(() => {
    if (!commentsState) return;
    if (viewMode === "profile") {
      setCommentsState(null);
      return;
    }
    if (commentsState.source === "feed") {
      if (activeCreator || !activeVideo) {
        setCommentsState(null);
        return;
      }
      if (activeVideo.key !== commentsState.video.key) {
        setCommentsState({ video: activeVideo, source: "feed" });
      }
    } else if (!activeCreator) {
      setCommentsState(null);
    }
  }, [activeCreator, activeVideo, commentsState, viewMode]);
  useEffect(() => {
    if (isTabHidden || isFeedPaused || viewMode !== "feed" || !activeVideo?.decisionId) return;
    // Record only the visible active card. A watch can arrive first or recover a missed POST.
    void api.recordImpression(activeVideo.decisionId, activeVideo.key, sessionIdRef.current)
      .catch(() => {});
  }, [activeVideo?.decisionId, activeVideo?.key, isFeedPaused, isTabHidden, viewMode]);

  const activeVideoIdx = useMemo(() => mapSlideIndexToVideoIndex(slides, active), [active, slides]);
  const adjacentVideoIndices = useMemo(
    () => findAdjacentVideoSlideIndices(slides, active),
    [active, slides],
  );
  const next1Slide =
    adjacentVideoIndices.nextVideoIndex !== null
      ? slides[adjacentVideoIndices.nextVideoIndex]
      : undefined;
  const next1Video = next1Slide?.kind === "video" ? next1Slide.video : undefined;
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
    activeSlide?.kind === "exercise" ||
      activeBufferHealthy ||
      (activeIsSlidePost && activeVideo && readyKeys.has(activeVideo.key)),
  );
  const canWarmEarly = Boolean(
    (rapid || advancePreview) && activeVideo && playableKeys.has(activeVideo.key) && !activeBuffering &&
      next1Video?.mediaKind === "video" && isVideoHlsReady(next1Video),
  );
  const next1Ready = Boolean(next1Video && readyKeys.has(next1Video.key));
  const next1Playable = Boolean(next1Video && playableKeys.has(next1Video.key));
  const second = slides[active + 2];
  const primeSecondHls = Boolean(
    activeVideo && activeReady && !activeBuffering && active === settledActive &&
      !saveData && !limited && !isFeedPaused && !isTabHidden && next1Playable &&
      adjacentVideoIndices.nextVideoIndex === active + 1 && second?.kind === "video" &&
      canPrimeSecondHls(next1Video, second.video),
  );
  const primeNextHls = Boolean(
    !limited && !isFeedPaused &&
      !isTabHidden &&
      activeVideo &&
      activeBufferState.key === activeVideo.key &&
      activeBufferState.primeNextHls &&
      next1Slide?.kind === "video" &&
      next1Slide.video.mediaKind === "video" &&
      isVideoHlsReady(next1Slide.video),
  );

  const pruneUpcomingExercises = useCallback(
    (reasonNotice?: string, groupId?: string | null) => {
      runOrDeferSlideMutation(() => {
        setSlides((current) => {
          const pruned = pruneBufferedExercisesAfterIndex(current, activeRef.current, { groupId });
          return pruned.prunedCount > 0 ? pruned.slides : current;
        });
      });
      if (reasonNotice) {
        setNotice(reasonNotice);
      }
    },
    [runOrDeferSlideMutation],
  );

  const purgeUpcomingMismatchedLanguage = useCallback((lang: FocusLanguage) => {
    cancelUpcomingPrefetch();
    setSlides((current) => {
      const pruned = pruneMismatchedLanguageSlidesAfterIndex(current, activeRef.current, lang);
      return pruned.prunedCount > 0 ? pruned.slides : current;
    });
  }, []);

  const applyFocusMetaFromResponse = useCallback(
    (meta: {
      activeMode?: LearningMode;
      activeModeSource?: LearningModeSource;
      focusScore?: number;
      focusZone?: LearningMode;
      focusLanguage?: FocusLanguage | null;
      availableFocusLanguages?: FocusLanguage[];
      exerciseIntensity?: number;
      midVideoMuted?: boolean;
      featureFlags?: RubFeatureFlags;
      modeReasonVi?: string;
    }) => {
      const resolvedZone = meta.focusZone ?? meta.activeMode;
      if (resolvedZone) setLearningMode(resolvedZone);
      if (meta.activeModeSource) setLearningModeSource(meta.activeModeSource);
      if (typeof meta.focusScore === "number") setFocusScore(meta.focusScore);
      if (meta.focusLanguage !== undefined) setFocusLanguage(meta.focusLanguage);
      if (Array.isArray(meta.availableFocusLanguages)) {
        setAvailableFocusLanguages(meta.availableFocusLanguages);
      }
      if (typeof meta.exerciseIntensity === "number") {
        setExerciseIntensity(meta.exerciseIntensity);
      }
      if (typeof meta.midVideoMuted === "boolean") setMidVideoMuted(meta.midVideoMuted);
      if (meta.featureFlags) setFeatureFlags(meta.featureFlags);
      if (meta.modeReasonVi !== undefined) setModeReasonVi(meta.modeReasonVi);

      const effectiveLang = meta.focusLanguage !== undefined ? meta.focusLanguage : focusLanguageRef.current;
      if (resolvedZone === "focus" && effectiveLang) {
        purgeUpcomingMismatchedLanguage(effectiveLang);
      }
    },
    [purgeUpcomingMismatchedLanguage],
  );

  const handleLearningModeChange = useCallback(
    (nextMode: LearningMode) => {
      const presetScore = nextMode === "focus" ? 80 : nextMode === "chill" ? 15 : 50;
      setLearningMode(nextMode);
      setLearningModeSource("user_nudge");
      setFocusScore(presetScore);
      pendingNudgeOverrideRef.current = nextMode;
      if (sort !== "recommended") {
        setSeed(null);
        setSort("recommended");
      }
      if (nextMode === "chill") {
        pruneUpcomingExercises();
      } else if (nextMode === "focus" && focusLanguageRef.current) {
        purgeUpcomingMismatchedLanguage(focusLanguageRef.current);
      }
      setModeNudge((prev) => ({ mode: nextMode, seq: (prev?.seq ?? 0) + 1 }));
      void api
        .setFocusAnchor({ mode: nextMode })
        .then((res) => {
          applyFocusMetaFromResponse(res);
        })
        .catch(() => {
          // Keep optimistic UI state; server persists on next profile sync
        });
    },
    [applyFocusMetaFromResponse, pruneUpcomingExercises, purgeUpcomingMismatchedLanguage, sort],
  );

  const handleFocusScoreChange = useCallback(
    (targetScore: number) => {
      const clamped = Math.max(0, Math.min(100, Math.round(targetScore)));
      setFocusScore(clamped);
      setLearningModeSource("user_nudge");
      if (sort !== "recommended") {
        setSeed(null);
        setSort("recommended");
      }
      if (clamped <= 27) {
        pruneUpcomingExercises();
      }
      void api
        .setFocusAnchor({ targetScore: clamped })
        .then((res) => {
          applyFocusMetaFromResponse(res);
          if (res.focusZone === "focus" && res.focusLanguage) {
            purgeUpcomingMismatchedLanguage(res.focusLanguage);
          }
          setModeNudge((prev) => ({ mode: res.focusZone, seq: (prev?.seq ?? 0) + 1 }));
        })
        .catch(() => {
          // Keep optimistic slider position
        });
    },
    [applyFocusMetaFromResponse, pruneUpcomingExercises, purgeUpcomingMismatchedLanguage, sort],
  );

  const handleResetFocusAnchor = useCallback(() => {
    void api
      .setFocusAnchor({ resetAnchor: true })
      .then((res) => {
        applyFocusMetaFromResponse(res);
        setNotice("Đã trả thang Tập trung về chế độ AI tự động.");
      })
      .catch(() => {
        // Ignore transient reset error
      });
  }, [applyFocusMetaFromResponse]);

  const handleToggleMidVideoMute = useCallback(
    (muted: boolean) => {
      setMidVideoMuted(muted);
      void api
        .setFocusAnchor({ muteMidVideoForSession: muted })
        .then((res) => {
          applyFocusMetaFromResponse(res);
          setNotice(muted ? "Đã tắt câu hỏi giữa video trong phiên này." : "Đã bật lại câu hỏi giữa video.");
        })
        .catch(() => {
          // Ignore transient error
        });
    },
    [applyFocusMetaFromResponse],
  );

  const markVideoReady = useCallback((key: string) => {
    setReadyKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const handleVideoPlayableChange = useCallback((key: string, playable: boolean) => {
    setPlayableKeys((prev) => {
      if (playable === prev.has(key)) return prev;
      const next = new Set(prev);
      if (playable) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const unmarkVideoReady = useCallback((key: string) => {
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

  const handleActiveBufferHealthChange = useCallback(
    (videoKey: string, healthy: boolean, buffering: boolean, primeNextHls: boolean) => {
      setActiveBufferState((prev) =>
        prev.key === videoKey &&
        prev.healthy === healthy &&
        prev.buffering === buffering &&
        prev.primeNextHls === primeNextHls
          ? prev
          : { key: videoKey, healthy, buffering, primeNextHls },
      );
    },
    [],
  );

  // Track tab visibility so background deep-buffering kicks in smoothly when switching tabs,
  // briefly deferring +2..+5 while scheduleTailRerank refreshes recommendations on hide.
  useEffect(() => {
    const clearDefer = () => {
      if (deferTailTimerRef.current !== null) {
        window.clearTimeout(deferTailTimerRef.current);
        deferTailTimerRef.current = null;
      }
    };
    const onVisibilityChange = () => {
      const hidden = document.visibilityState === "hidden";
      setIsTabHidden(hidden);
      clearDefer();
      if (hidden && feedSource === "feed" && sort === "recommended") {
        setDeferTailPrefetch(true);
        deferTailTimerRef.current = window.setTimeout(() => {
          deferTailTimerRef.current = null;
          setDeferTailPrefetch(false);
        }, 350);
      } else {
        setDeferTailPrefetch(false);
        runOrDeferSlideMutation(() => {
          setSlides((current) => {
            const pruned = pruneExpiredExercisesAfterIndex(current, activeRef.current);
            return pruned.prunedCount > 0 ? pruned.slides : current;
          });
        });
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearDefer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [feedSource, runOrDeferSlideMutation, sort]);

  // Nudge rolling 90s buffer window every 20s of long-video playback & whenever ABR finishes transcoding
  useEffect(() => {
    const unsubBucket = subscribeActivePlaybackBucket(() => {
      setActiveBucketTick((n) => n + 1);
    });
    const unsubHls = subscribeHlsReady(() => {
      setHlsReadyTick((n) => n + 1);
    });
    return () => {
      unsubBucket();
      unsubHls();
    };
  }, []);

  // Register video sizes with SW accelerator whenever feed items update
  useEffect(() => {
    if (items.length > 0) {
      registerVideosMeta(items);
    }
  }, [items]);

  // Keep SW focused on the active video immediately (DOM/preload settle waits for scroll idle below)
  useEffect(() => {
    if (isFeedPaused) return;
    setActiveMediaVideo(activeVideo);
  }, [activeVideo, isFeedPaused]);

  useIosMedia(items, activeVideoIdx, !isFeedPaused && !!activeVideo);

  // Protect recently watched videos and the next five previews from early eviction.
  useEffect(() => {
    if (isFeedPaused || items.length === 0) return;
    syncCacheWindowToSw(items, activeVideoIdx, {
      includeAnchorInPrevious: !activeVideo,
    });
  }, [activeVideo, activeVideoIdx, isFeedPaused, items]);

  // Also warm server HLS ABR for the 5-video lookahead window when tab goes hidden
  useEffect(() => {
    if (!isTabHidden || viewMode !== "feed" || isFeedPaused || saveData) return;
    requestAbrWarmupForUpcoming(items, activeVideoIdx, saveData);
  }, [activeVideoIdx, isFeedPaused, isTabHidden, items, saveData, viewMode]);

  // Keep upcoming previews short even when tab visibility suspends DOM decoding.
  useEffect(() => {
    if (viewMode !== "feed" || isFeedPaused || saveData) {
      setActiveBufferHealth(false);
      cancelUpcomingPrefetch();
      return;
    }
    if (isTabHidden) {
      setActiveBufferHealth(true);
      scheduleUpcomingPrefetch(items, activeVideoIdx, saveData, {
        next1Ready,
        isHidden: true,
        deferTailBehindActivePlusOne: deferTailPrefetch,
      });
      return;
    }
    if (!canWarmEarly && (active !== settledActive || !activeReady || activeBuffering)) {
      setActiveBufferHealth(false);
      cancelUpcomingPrefetch();
      return;
    }
    setActiveBufferHealth(true);
    scheduleUpcomingPrefetch(items, activeVideoIdx, saveData, {
      next1Ready,
      rapid,
      highLatency,
      isHidden: false,
    });
  }, [
    active,
    activeBucketTick,
    activeBuffering,
    activeReady,
    activeVideoIdx,
    deferTailPrefetch,
    hlsReadyTick,
    isFeedPaused,
    isTabHidden,
    items,
    next1Ready,
    rapid,
    highLatency,
    canWarmEarly,
    limited,
    saveData,
    settledActive,
    viewMode,
  ]);

  // Warm poster thumbnails & first carousel slide for the next 5 upcoming items when active is healthy or tab is hidden
  useEffect(() => {
    if (saveData || items.length === 0 || (!isTabHidden && (!activeReady || activeBuffering))) {
      return;
    }
    for (let offset = 1; offset <= DEFAULT_LOOKAHEAD_VIDEOS; offset += 1) {
      const upcoming = items[activeVideoIdx + offset];
      if (!upcoming) continue;
      const urls = [resolvePosterImageUrl(upcoming), upcoming.slides[0]?.imageUrl];
      for (const imgUrl of urls) {
        if (!imgUrl || prefetchedPostersRef.current.has(imgUrl)) continue;
        prefetchedPostersRef.current.add(imgUrl);
        const img = new Image();
        img.decoding = "async";
        img.src = imgUrl;
      }
    }
  }, [activeBuffering, activeReady, activeVideoIdx, isTabHidden, items, saveData]);

  // Debounce search input
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearchQuery(searchInput.trim());
    }, 280);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  // Load dynamic warehouse topics & platform counts (skipped on initial mount when hydrated from /api/bootstrap)
  useEffect(() => {
    if (usedInitialTopicsBootRef.current && reload === 0) {
      usedInitialTopicsBootRef.current = false;
      return;
    }
    const controller = new AbortController();
    api
      .topics(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setTopicsData(data);
      })
      .catch(() => {
        // Feed request surfaces any hard connectivity error
      });
    return () => controller.abort();
  }, [reload]);

  // Hydrate server-side liked/saved state for active viewer profile (cross-device sync)
  useEffect(() => {
    if (usedInitialInteractionsBootRef.current && reload === 0) {
      usedInitialInteractionsBootRef.current = false;
      if (initialBootRef.current?.interactions) {
        persistSavedKeys(
          initialBootRef.current.interactions.savedKeys,
          initialBootRef.current.interactions.userId || user?.userId,
        );
      }
      return;
    }
    const controller = new AbortController();
    api
      .interactionsState(controller.signal)
      .then((state) => {
        if (controller.signal.aborted) return;
        setLikedKeys(state.likedKeys);
        setSavedKeys(state.savedKeys);
        setCommentCounts(state.commentCounts ?? {});
        persistSavedKeys(state.savedKeys, state.userId || user?.userId);
      })
      .catch(() => {
        // Fallback to localStorage savedKeys when offline
      });
    return () => controller.abort();
  }, [reload, user?.userId]);

  // Load feed or saved videos (switching to personal profile preserves current feed & scroll spot)
  useEffect(() => {
    if (
      usedInitialFeedBootRef.current &&
      feedSource === "feed" &&
      !topic &&
      !platform &&
      !mediaFormat &&
      durationTier === "all" &&
      modeNudge === null &&
      sort === "recommended" &&
      !searchQuery &&
      reload === 0
    ) {
      usedInitialFeedBootRef.current = false;
      return;
    }
    const controller = new AbortController();
    feedEpochRef.current += 1;
    pendingSlideMutationsRef.current = [];
    setBusy(false);
    if (tailRefreshTimerRef.current !== null) {
      window.clearTimeout(tailRefreshTimerRef.current);
      tailRefreshTimerRef.current = null;
    }
    tailRefreshPendingRef.current = false;
    setLoading(true);
    setError("");
    setLoadMoreFailed(false);
    setSlides([]);
    setActive(0);
    setSettledActive(0);
    setReadyKeys(new Set());
    setPlayableKeys(new Set());
    setScrollGateEpoch((v) => v + 1);
    setNextCursor(null);
    setDetailsVideo(null);
    visitedSlidesRef.current = new Set([0]);
    scrollSyncRef.current = createFeedScrollSyncState();
    navTransitionRef.current = {
      fromIndex: 0,
      toIndex: 0,
      direction: "next",
      wasVisitedBefore: false,
    };
    pendingAutoNextRef.current = false;

    if (feedSource === "saved") {
      api
        .videosByKeys(savedKeys, controller.signal)
        .then((videos) => {
          if (!controller.signal.aborted) {
            setSlides(
              videos.map((video) => ({
                kind: "video" as const,
                id: `video:${video.key}`,
                video,
              })),
            );
            setTotalCount(videos.length);
            setNextCursor(null);
          }
        })
        .catch((err) => {
          if (!controller.signal.aborted) {
            setError(err instanceof Error ? err.message : "Không tải được danh sách đã lưu.");
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            setLoading(false);
            scroller.current?.scrollTo(0, 0);
          }
        });
      return () => controller.abort();
    }

    const requestSeed =
      sort === "random" ? (seed ?? Math.max(1, Math.floor(Math.random() * 2147483647))) : null;

    const nudgeOverride = pendingNudgeOverrideRef.current;
    pendingNudgeOverrideRef.current = undefined;

    api
      .feed(
        {
          topic,
          platform,
          format: mediaFormat,
          durationTier: durationTier !== "all" ? durationTier : undefined,
          learningMode: nudgeOverride,
          focusLanguage: focusLanguageRef.current ?? undefined,
          q: searchQuery || undefined,
          sort,
          seed: requestSeed,
          sessionId: sessionIdRef.current,
          cursor: 0,
          limit: 12,
          includeExercises: sort === "recommended",
        },
        controller.signal,
      )
      .then((feed) => {
        if (!controller.signal.aborted) {
          setSlides(buildSlidesFromFeedResponse(feed));
          setTotalCount(feed.total);
          setNextCursor(feed.nextCursor);
          if (feed.seed !== null) setSeed(feed.seed);
          applyFocusMetaFromResponse(feed);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Không tải được kho video.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
          scroller.current?.scrollTo(0, 0);
        }
      });

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feedSource, topic, platform, mediaFormat, durationTier, modeNudge, sort, searchQuery, reload]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Smoothly re-rank slides beyond active + 1 so active playback & next-slide preload stay untouched
  const scheduleTailRerank = useCallback(() => {
    if (feedSource !== "feed" || sort !== "recommended") return;
    if (tailRefreshInFlightRef.current) {
      // Queue a follow-up rerank instead of dropping newer signals arriving mid-flight
      tailRefreshPendingRef.current = true;
      return;
    }
    if (tailRefreshTimerRef.current !== null) {
      window.clearTimeout(tailRefreshTimerRef.current);
    }
    const scheduledEpoch = feedEpochRef.current;
    tailRefreshTimerRef.current = window.setTimeout(() => {
      tailRefreshTimerRef.current = null;
      if (feedEpochRef.current !== scheduledEpoch) return;
      if (tailRefreshInFlightRef.current) {
        tailRefreshPendingRef.current = true;
        return;
      }
      const currentSlides = slidesRef.current;
      const upcomingExIdx = currentSlides.findIndex(
        (s, idx) =>
          idx >= activeRef.current &&
          s.kind === "exercise" &&
          (idx === activeRef.current || !isExerciseCardExpired(s.exercise)),
      );
      const keepCount = Math.min(
        currentSlides.length,
        Math.max(activeRef.current + 2, upcomingExIdx >= 0 ? upcomingExIdx + 1 : 0),
      );
      if (keepCount <= 0) return;
      const headSlides = currentSlides.slice(0, keepCount);
      const headVideos = extractVideosFromSlides(headSlides);

      tailRefreshInFlightRef.current = true;
      tailRefreshPendingRef.current = false;
      api
        .feedNext({
          topic,
          platform,
          format: mediaFormat,
          durationTier: durationTier !== "all" ? durationTier : undefined,
          focusLanguage: focusLanguageRef.current ?? undefined,
          q: searchQuery || undefined,
          limit: 12,
          sessionId: sessionIdRef.current,
          ...feedContinuation(headVideos),
          // Avoid minting duplicate exercise instances when one is already queued ahead of active!
          includeExercises: upcomingExIdx < 0,
        })
        .then((fresh) => {
          if (feedEpochRef.current !== scheduledEpoch) return;
          // A fast swipe or a newly queued exercise can change the lock in flight.
          // Discard that response instead of splicing a stale plan into another prefix.
          const latestHead = slidesRef.current.slice(0, keepCount);
          if (Math.min(slidesRef.current.length, activeRef.current + 2) > keepCount ||
              latestHead.length !== keepCount ||
              latestHead.some((slide, i) => slide.id !== headSlides[i]?.id) ||
              slidesRef.current.slice(keepCount).some((slide) =>
                slide.kind === "exercise" && !isExerciseCardExpired(slide.exercise))) {
            tailRefreshPendingRef.current = true;
            return;
          }
          const freshSlides = buildSlidesFromFeedResponse(fresh);
          const strictLang =
            (fresh.focusZone ?? fresh.activeMode) === "focus"
              ? (fresh.focusLanguage ?? focusLanguageRef.current)
              : null;
          runOrDeferSlideMutation(() => {
            setSlides((latest) =>
              mergeTailRerankSlides(latest, freshSlides, activeRef.current, keepCount, Date.now(), {
                strictFocusLanguage: strictLang,
              }),
            );
          }, scheduledEpoch);
          applyFocusMetaFromResponse(fresh);
          if (deferTailTimerRef.current !== null) {
            window.clearTimeout(deferTailTimerRef.current);
            deferTailTimerRef.current = null;
          }
          setDeferTailPrefetch(false);
          setTotalCount(fresh.total);
          setNextCursor(fresh.nextCursor);
        })
        .catch(() => {
          // Keep existing queue silently if transient rerank fails
        })
        .finally(() => {
          tailRefreshInFlightRef.current = false;
          if (tailRefreshPendingRef.current && feedEpochRef.current === scheduledEpoch) {
            tailRefreshPendingRef.current = false;
            scheduleTailRerank();
          }
        });
    }, 90);
  }, [applyFocusMetaFromResponse, durationTier, feedSource, mediaFormat, platform, searchQuery, sort, topic]);

  const handleFocusLanguageChange = useCallback(
    (nextLang: FocusLanguage) => {
      if (focusLanguageRef.current === nextLang) return;
      setFocusLanguage(nextLang);
      focusLanguageRef.current = nextLang;
      // End-to-end single-language purge: immediately drop upcoming mismatched slides & invalidate stale prefetch/rerank epochs,
      // while keeping the currently active slide & vertical scroll stable!
      feedEpochRef.current += 1;
      pendingSlideMutationsRef.current = [];
      purgeUpcomingMismatchedLanguage(nextLang);
      setNotice(
        nextLang === "zh"
          ? "Đã chuyển ngôn ngữ học sang Tiếng Trung (ZH)."
          : "Đã chuyển ngôn ngữ học sang Tiếng Anh (EN).",
      );
      void api
        .setFocusAnchor({ focusLanguage: nextLang })
        .then((res) => {
          applyFocusMetaFromResponse(res);
          scheduleTailRerank();
        })
        .catch(() => {
          scheduleTailRerank();
        });
    },
    [applyFocusMetaFromResponse, purgeUpcomingMismatchedLanguage, scheduleTailRerank],
  );

  const toggleLike = useCallback(
    (videoKey: string) => {
      const nextLiked = !likedSet.has(videoKey);
      setLikedKeys((current) => {
        const exists = current.includes(videoKey);
        if (nextLiked && !exists) return [videoKey, ...current];
        if (!nextLiked && exists) return current.filter((item) => item !== videoKey);
        return current;
      });
      void api
        .toggleLike(videoKey, nextLiked, sessionIdRef.current)
        .then(() => {
          scheduleTailRerank();
        })
        .catch(() => {
          // Optimistic UI stays responsive even on transient network blip
        });
    },
    [likedSet, scheduleTailRerank],
  );

  const toggleSave = useCallback(
    (videoKey: string) => {
      const nextSaved = !savedSet.has(videoKey);
      setSavedKeys((current) => {
        const exists = current.includes(videoKey);
        const next =
          nextSaved && !exists
            ? [videoKey, ...current]
            : !nextSaved && exists
              ? current.filter((item) => item !== videoKey)
              : current;
        persistSavedKeys(next, user?.userId);
        return next;
      });
      setNotice(nextSaved ? "Đã lưu video." : "Đã bỏ khỏi danh sách đã lưu.");
      void api
        .toggleSave(videoKey, nextSaved, sessionIdRef.current)
        .then(() => {
          scheduleTailRerank();
        })
        .catch(() => {
          // Keep localStorage copy even if server sync fails temporarily
        });
    },
    [savedSet, scheduleTailRerank, user?.userId],
  );

  const handleWatchCommit = useCallback(
    (payload: WatchTelemetryPayload) => {
      const requestBody = {
        eventId: createWatchEventId(payload.videoKey),
        videoKey: payload.videoKey,
        decisionId: payload.decisionId,
        sessionId: sessionIdRef.current,
        watchSec: payload.watchSec,
        durationSec: payload.durationSec,
        maxProgress: payload.maxProgress,
        coveredSec: payload.coveredSec,
        replays: payload.replays,
        signals: payload.signals,
      };
      if (payload.isBeacon) {
        api.sendWatchBeacon(requestBody);
        return;
      }

      // Contract 4.3: Rapid-skip aversion prunes buffered exercises immediately!
      const aversionCheck = recordQuickSkipAndCheckAversion(
        quickSkipTimesRef.current,
        payload.watchSec,
      );
      quickSkipTimesRef.current = aversionCheck.timestamps;
      if (aversionCheck.aversionTriggered) {
        pruneUpcomingExercises();
      }

      // Long-video (> 3 min) Cloze / 2-Slide Rapid Recall Pair: silently queue as the next slide(s)
      // AFTER sustained watch (appears naturally like the next video when scrolling!).
      if (
        learningMode !== "chill" &&
        exerciseIntensity >= 0.2 &&
        payload.durationSec !== null &&
        payload.durationSec !== undefined &&
        payload.durationSec >= 180 &&
        (payload.coveredSec ?? payload.watchSec) >= 45 &&
        !offeredLongQuizKeysRef.current.has(payload.videoKey)
      ) {
        offeredLongQuizKeysRef.current.add(payload.videoKey);
        const scheduledEpoch = feedEpochRef.current;
        const desiredCount: 1 | 2 =
          featureFlags?.recallPairEnabled !== false &&
          focusScore >= 65 &&
          exerciseIntensity >= 0.35
            ? 2
            : 1;
        void api
          .requestExerciseForVideo(payload.videoKey, desiredCount)
          .then((res) => {
            const cards =
              res.exercises && res.exercises.length > 0
                ? res.exercises
                : res.exercise
                  ? [res.exercise]
                  : [];
            if (feedEpochRef.current !== scheduledEpoch || cards.length === 0) return;
            const exerciseSlides: FeedSlideItem[] = cards.map((card) => ({
              kind: "exercise",
              id: `exercise:${card.instanceId}`,
              exercise: card,
            }));
            runOrDeferSlideMutation(() => {
              setSlides((current) => {
                const idxNow = activeRef.current;
                const alreadyHasNear = current.some(
                  (s, idx) => idx >= idxNow && idx <= idxNow + 2 && s.kind === "exercise",
                );
                if (alreadyHasNear) return current;
                const insertAt = Math.min(current.length, idxNow + 1);
                const next = [...current];
                next.splice(insertAt, 0, ...exerciseSlides);
                return next;
              });
            }, scheduledEpoch);
          })
          .catch(() => {
            // Silently ignore if long video has no eligible recall cue
          });
      }

      void api
        .recordWatch(requestBody)
        .then((ack) => {
          applyFocusMetaFromResponse({
            focusScore: ack.focusScore,
            focusZone: ack.focusZone,
            focusLanguage: ack.focusLanguage,
            exerciseIntensity: ack.exerciseIntensity,
          });
          scheduleTailRerank();
        })
        .catch(() => {
          // Telemetry failure must never interrupt playback
        });
    },
    [
      applyFocusMetaFromResponse,
      exerciseIntensity,
      featureFlags?.recallPairEnabled,
      focusScore,
      learningMode,
      pruneUpcomingExercises,
      scheduleTailRerank,
    ],
  );

  const openDetails = useCallback(
    (video: WarehouseVideo) => {
      setDetailsVideo(video);
      void api
        .recordDetails(video.key, sessionIdRef.current)
        .then(() => {
          scheduleTailRerank();
        })
        .catch(() => {
          // Ignore telemetry error
        });
    },
    [scheduleTailRerank],
  );

  const toggleComments = useCallback((video: WarehouseVideo, source: CommentSource) => {
    setCommentsState((current) =>
      current && current.video.key === video.key && current.source === source
        ? null
        : { video, source },
    );
  }, []);

  const toggleCreatorComments = useCallback(
    (video: WarehouseVideo) => toggleComments(video, "creator"),
    [toggleComments],
  );

  const closeComments = useCallback(() => setCommentsState(null), []);

  const handleCommentCountChange = useCallback((videoKey: string, totalCount: number) => {
    setCommentCounts((prev) => {
      const current = prev[videoKey] ?? 0;
      if (current === totalCount) return prev;
      if (totalCount <= 0) {
        const next = { ...prev };
        delete next[videoKey];
        return next;
      }
      return { ...prev, [videoKey]: totalCount };
    });
  }, []);

  const handleCreatorActiveVideoChange = useCallback((video: WarehouseVideo | null) => {
    setCommentsState((current) => {
      if (!current || current.source !== "creator") return current;
      if (!video) return null;
      return current.video.key === video.key ? current : { video, source: "creator" };
    });
  }, []);

  const openCreatorFromVideo = useCallback(
    (video: WarehouseVideo) => {
      setDetailsVideo(null);
      setCommentsState(null);
      setActiveCreator({
        id: video.creatorId,
        displayName: video.creator,
        platform: video.platform,
      });
      void api
        .recordCreatorVisit(video.key, sessionIdRef.current)
        .then(() => {
          scheduleTailRerank();
        })
        .catch(() => {
          // Ignore telemetry error
        });
    },
    [scheduleTailRerank],
  );

  const handleExternalOpen = useCallback(
    (video: WarehouseVideo) => {
      void api
        .recordExternalOpen(video.key, sessionIdRef.current)
        .then(() => {
          scheduleTailRerank();
        })
        .catch(() => {
          // Ignore telemetry error
        });
    },
    [scheduleTailRerank],
  );

  const openCreatorById = useCallback(
    (creatorId: string, displayName?: string, creatorPlatform?: Platform) => {
      setCommentsState(null);
      setActiveCreator({ id: creatorId, displayName, platform: creatorPlatform });
    },
    [],
  );

  const playVideoFromProfile = useCallback(
    (videoKey: string, creatorId: string, creatorName?: string, creatorPlatform?: Platform) => {
      setCommentsState(null);
      setActiveCreator({
        id: creatorId,
        displayName: creatorName,
        platform: creatorPlatform,
        initialPlayVideoKey: videoKey,
      });
    },
    [],
  );

  const loadMore = useCallback(async () => {
    if (feedSource !== "feed" || nextCursor === null || busy) return;
    const epoch = feedEpochRef.current;
    const lastDecision = itemsRef.current.at(-1)?.decisionId;
    setBusy(true);
    setLoadMoreFailed(false);
    try {
      const page =
        sort === "recommended"
          ? await api.feedNext({
              topic,
              platform,
              format: mediaFormat,
              durationTier: durationTier !== "all" ? durationTier : undefined,
              focusLanguage: focusLanguageRef.current ?? undefined,
              q: searchQuery || undefined,
              limit: 12,
              sessionId: sessionIdRef.current,
              ...feedContinuation(itemsRef.current),
              includeExercises: true,
            })
          : await api.feed({
              topic,
              platform,
              format: mediaFormat,
              durationTier: durationTier !== "all" ? durationTier : undefined,
              focusLanguage: focusLanguageRef.current ?? undefined,
              q: searchQuery || undefined,
              sort,
              seed,
              cursor: nextCursor,
              limit: 12,
            });
      if (epoch !== feedEpochRef.current) return;
      if (sort === "recommended" && lastDecision !== itemsRef.current.at(-1)?.decisionId) return;
      applyFocusMetaFromResponse(page);
      const incomingSlides = buildSlidesFromFeedResponse(page);
      setSlides((current) => {
        const seenVideos = new Set(extractVideosFromSlides(current).map((v) => v.key));
        const seenIds = new Set(current.map((s) => s.id));
        const unique = incomingSlides.filter((s) => {
          if (seenIds.has(s.id)) return false;
          if (s.kind === "video") return !seenVideos.has(s.video.key);
          return true;
        });
        return [...current, ...unique];
      });
      setNextCursor(page.nextCursor);
    } catch {
      if (epoch !== feedEpochRef.current) return;
      setLoadMoreFailed(true);
      setNotice("Không tải thêm được video. Hãy thử lại.");
    } finally {
      if (epoch === feedEpochRef.current) setBusy(false);
    }
  }, [applyFocusMetaFromResponse, busy, durationTier, feedSource, mediaFormat, nextCursor, platform, searchQuery, seed, sort, topic]);

  // Prefetch next page early (within 5 slides of end) so lookahead preloader always has upcoming items
  useEffect(() => {
    if (
      viewMode !== "feed" ||
      feedSource !== "feed" ||
      nextCursor === null ||
      busy ||
      loadMoreFailed ||
      slides.length === 0
    ) {
      return;
    }
    if (active >= slides.length - 5) {
      void loadMore();
    }
  }, [active, busy, feedSource, loadMore, loadMoreFailed, nextCursor, slides.length, viewMode]);

  const hasFeedScroller = !loading && !error && slides.length > 0;
  const hasMorePages = feedSource === "feed" && nextCursor !== null;

  const slideDescriptors = useMemo(
    () =>
      slides.map((slide) =>
        slide.kind === "exercise"
          ? ({ kind: "exercise", id: slide.id } as const)
          : ({ kind: "video", key: slide.video.key, id: slide.id } as const),
      ),
    [slides],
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

  const moveRef = useRef<(delta: number, options?: { fromAutoNext?: boolean; queueIfBlocked?: boolean }) => void>(
    () => {},
  );

  const handleDemandNextLoad = useCallback(() => {
    requestAbrWarmupForUpcoming(itemsRef.current, activeVideoIdx, false);
    if (
      feedSource === "feed" &&
      nextCursor !== null &&
      !busy &&
      (loadMoreFailed || activeRef.current >= slidesRef.current.length - 2)
    ) {
      void loadMore();
    }
  }, [activeVideoIdx, busy, feedSource, loadMore, loadMoreFailed, nextCursor]);

  const handleAutoAdvanceReady = useCallback(() => {
    moveRef.current(1, { fromAutoNext: pendingAutoNextRef.current });
  }, []);

  const scrollGate = useFeedScrollGate({
    slides: slideDescriptors,
    active,
    hasMorePages,
    primeSecondHls,
    gestureEnabled: !isFeedPaused && !detailsOpen && !isTabHidden,
    scrollerRef: scroller,
    scrollerActive: hasFeedScroller,
    resetKey: scrollGateEpoch,
    isIndexSyncSuppressed: isScrollIndexSyncSuppressed,
    onDemandNextLoad: handleDemandNextLoad,
    onAutoAdvanceReady: handleAutoAdvanceReady,
    onSettledIndex: activateSlideIndex,
  });

  isScrollActiveRef.current = scrollGate.isScrollActive;

  // Defer expired-exercise pruning, queued tail/exercise slide updates, settledActive flip & ABR warmup
  // until scroll deceleration stops so iOS WebKit's scroll-snap animation is never disrupted mid-flight.
  useEffect(() => {
    if (scrollGate.isScrollActive) return;
    if (pendingSlideMutationsRef.current.length > 0) {
      const queued = pendingSlideMutationsRef.current;
      pendingSlideMutationsRef.current = [];
      for (const mutate of queued) {
        mutate();
      }
    }
    if (isFeedPaused) return;
    setSlides((current) => {
      const pruned = pruneExpiredExercisesAfterIndex(current, active);
      return pruned.prunedCount > 0 ? pruned.slides : current;
    });
    setSettledActive(active);
    const settleTimer = window.setTimeout(() => {
      requestAbrWarmupForUpcoming(itemsRef.current, activeVideoIdx, saveData);
    }, 40);
    return () => {
      window.clearTimeout(settleTimer);
    };
  }, [active, activeVideoIdx, isFeedPaused, saveData, scrollGate.isScrollActive]);

  const getFeedFullscreenTarget = useCallback(() => feedColumnRef.current, []);

  // Exit feed fullscreen if opening Creator Account or Personal Profile overlays outside .feed-column
  useEffect(() => {
    if (!isFeedPaused) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    }
  }, [isFeedPaused]);

  // Keep vertical snap position aligned to the active slide across fullscreen & resize transitions
  useEffect(() => {
    if (!hasFeedScroller) return;
    const element = scroller.current;
    if (!element) return;

    const syncState = scrollSyncRef.current;
    if (element.clientHeight > 0 && syncState.lastClientHeight <= 0) {
      syncState.lastClientHeight = element.clientHeight;
    }

    let rafId = 0;
    const alignForResize = () => {
      const res = realignFeedScroller(syncState, {
        clientHeight: element.clientHeight,
        scrollTop: element.scrollTop,
        activeIndex: activeRef.current,
        nowMs: performance.now(),
      });
      if (res.shouldScroll) {
        element.scrollTo({ top: res.targetScrollTop, behavior: "instant" });
      }
    };

    const alignForFullscreen = () => {
      const run = () => {
        const res = forceRealignFeedScroller(syncState, {
          clientHeight: element.clientHeight,
          scrollTop: element.scrollTop,
          activeIndex: activeRef.current,
          nowMs: performance.now(),
        });
        if (res.shouldScroll) {
          element.scrollTo({ top: res.targetScrollTop, behavior: "instant" });
        }
      };
      run();
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(run);
    };

    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(alignForResize) : null;
    observer?.observe(element);
    document.addEventListener("fullscreenchange", alignForFullscreen);
    window.addEventListener("resize", alignForResize);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      document.removeEventListener("fullscreenchange", alignForFullscreen);
      window.removeEventListener("resize", alignForResize);
    };
  }, [hasFeedScroller]);

  const move = useCallback(
    (delta: number, options?: { fromAutoNext?: boolean; queueIfBlocked?: boolean }) => {
      const element = scroller.current;
      if (!element || element.clientHeight <= 0) return;
      if (delta > 0) {
        if (scrollGate.gate.isNextGated) {
          if (options?.fromAutoNext) {
            pendingAutoNextRef.current = true;
          }
          scrollGate.triggerBlockedScrollDown({
            queueAutoAdvance: Boolean(options?.fromAutoNext || options?.queueIfBlocked),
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
        delta > 0 ? scrollGate.gate.maxScrollableIndex : Math.max(0, slides.length - 1);
      const target = Math.max(0, Math.min(maxTarget, active + delta));
      const slideHeight = element.getBoundingClientRect().height || element.clientHeight;
      const targetTop = target * slideHeight;
      if (target === active && Math.abs(element.scrollTop - targetTop) <= 1.5) {
        return;
      }
      scrollGate.beginProgrammaticScroll();
      element.scrollTo({
        top: targetTop,
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
      });
    },
    [
      active,
      scrollGate.beginProgrammaticScroll,
      scrollGate.clearQueuedAutoAdvance,
      scrollGate.gate.canScrollDown,
      scrollGate.gate.hasNextSlide,
      scrollGate.gate.isNextGated,
      scrollGate.gate.maxScrollableIndex,
      scrollGate.isScrollActive,
      scrollGate.queueAutoAdvance,
      scrollGate.triggerBlockedScrollDown,
      slides.length,
    ],
  );
  moveRef.current = move;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        detailsOpen ||
        isFeedPaused ||
        document.querySelector(".od-settings-backdrop, .mobile-sheet-backdrop, .mid-video-check-overlay") !== null ||
        (event.target as HTMLElement | null)?.closest(
          'input, textarea, select, [contenteditable="true"], [role="slider"], dialog, [role="dialog"]',
        )
      ) {
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        move(event.key === "ArrowDown" ? 1 : -1);
      } else if ((event.key === "i" || event.key === "I") && activeVideo) {
        event.preventDefault();
        openDetails(activeVideo);
      } else if ((event.key === "l" || event.key === "L") && activeVideo) {
        event.preventDefault();
        toggleLike(activeVideo.key);
      } else if ((event.key === "s" || event.key === "S") && activeVideo) {
        event.preventDefault();
        toggleSave(activeVideo.key);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeVideo, detailsOpen, isFeedPaused, move, openDetails, toggleLike, toggleSave]);

  useEffect(() => {
    const onSidebarKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && isSidebarOverlay) {
        event.preventDefault();
        setSidebarDrawerOpen(false);
        return;
      }
      if (
        event.key !== "[" ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        detailsOpen ||
        document.querySelector(".od-settings-backdrop, .mobile-sheet-backdrop") !== null ||
        (event.target as HTMLElement | null)?.closest(
          'input, textarea, select, [contenteditable="true"], [role="slider"], dialog, [role="dialog"]',
        )
      ) {
        return;
      }
      if (
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia(MOBILE_LAYOUT_MEDIA).matches
      ) {
        return;
      }
      event.preventDefault();
      handleToggleSidebar();
    };
    window.addEventListener("keydown", onSidebarKeyDown);
    return () => window.removeEventListener("keydown", onSidebarKeyDown);
  }, [detailsOpen, handleToggleSidebar, isSidebarOverlay]);

  const openSavedView = () => {
    setActiveCreator(null);
    setFeedSource("saved");
    setViewMode("saved");
  };

  const openProfileView = () => {
    setActiveCreator(null);
    setViewMode("profile");
  };

  const selectTopic = (nextTopic?: string) => {
    setActiveCreator(null);
    setFeedSource("feed");
    setViewMode("feed");
    setDurationTier("all");
    setTopic(nextTopic);
    if (!nextTopic && sort === "random") {
      setSeed(null);
      setSort("recommended");
    }
  };

  const resetHomeFilters = () => {
    setActiveCreator(null);
    setFeedSource("feed");
    setViewMode("feed");
    setTopic(undefined);
    setPlatform(undefined);
    setMediaFormat(undefined);
    setDurationTier("all");
    setSearchInput("");
    setSearchQuery("");
    if (sort === "random") {
      setSeed(null);
      setSort("recommended");
    }
  };

  const openLongListeningView = () => {
    setActiveCreator(null);
    setFeedSource("feed");
    setViewMode("feed");
    setTopic(undefined);
    setMediaFormat(undefined);
    setDurationTier("long");
    setSort("recommended");
  };

  const handleSortChange = (nextSort: SortMode) => {
    if (nextSort === "random") {
      setSeed(Math.max(1, Math.floor(Math.random() * 2147483647)));
    } else {
      setSeed(null);
    }
    setSort(nextSort);
    if (nextSort === "random" && sort === "random") {
      setReload((v) => v + 1);
    }
  };

  return (
    <SubtitleSettingsProvider userId={user?.userId}>
      <div
        className={`app-shell${isSidebarCollapsed ? " sidebar-collapsed" : ""}${commentsOpen ? " has-comments-open" : ""}`}
      >
      <FeedSidebar
        collapsed={isSidebarCollapsed}
        isOverlay={isSidebarOverlay}
        onToggleCollapsed={handleToggleSidebar}
        onExpandSidebar={handleExpandSidebar}
        onCloseOverlay={handleCloseSidebarOverlay}
        viewMode={viewMode}
        topic={topic}
        platform={platform}
        mediaFormat={mediaFormat}
        durationTier={durationTier}
        sort={sort}
        topicsData={topicsData}
        savedCount={savedKeys.length}
        user={user}
        onResetHome={resetHomeFilters}
        onSelectTopic={selectTopic}
        onOpenLongListening={openLongListeningView}
        onOpenProfile={openProfileView}
        onOpenSaved={openSavedView}
        onSelectRandom={() => {
          setActiveCreator(null);
          setFeedSource("feed");
          setViewMode("feed");
          handleSortChange("random");
        }}
        onSelectPlatform={(nextPlatform) => {
          setActiveCreator(null);
          setFeedSource("feed");
          setViewMode("feed");
          setPlatform(nextPlatform);
        }}
        onSelectMediaFormat={(nextFormat) => {
          setActiveCreator(null);
          setFeedSource("feed");
          setViewMode("feed");
          setMediaFormat(nextFormat);
        }}
      />

      <main className="main-area">
        {viewMode === "profile" && (
          <Suspense fallback={null}>
            <PersonalProfileView
              authUser={user}
              authRequired={authRequired}
              isLoopback={isLoopback}
              accountCount={accountCount}
              onSwitchAccount={switchAccount}
              onLogout={logout}
              onOpenCreator={openCreatorById}
              onOpenSaved={openSavedView}
              onPlayVideo={playVideoFromProfile}
            />
          </Suspense>
        )}

        <FeedHeader
          hidden={viewMode === "profile"}
          showLearningModes={viewMode === "feed"}
          learningMode={learningMode}
          learningModeSource={learningModeSource}
          modeReasonVi={modeReasonVi}
          onSelectLearningMode={handleLearningModeChange}
          focusScore={focusScore}
          focusLanguage={focusLanguage}
          availableFocusLanguages={availableFocusLanguages}
          exerciseIntensity={exerciseIntensity}
          midVideoMuted={midVideoMuted}
          onSelectFocusScore={handleFocusScoreChange}
          onSelectFocusLanguage={handleFocusLanguageChange}
          onToggleMidVideoMute={handleToggleMidVideoMute}
          onResetFocusAnchor={handleResetFocusAnchor}
          searchInput={searchInput}
          onSearchInputChange={(nextValue) => {
            setActiveCreator(null);
            setFeedSource("feed");
            setViewMode("feed");
            setSearchInput(nextValue);
          }}
          onClearSearch={() => {
            setSearchInput("");
            setSearchQuery("");
          }}
          activeIndex={active}
          totalCount={totalCount}
        />

        <div className="feed-stage" hidden={viewMode === "profile"}>
          <section
            ref={feedColumnRef}
            className={`feed-column${commentsOpen ? " has-comments-open" : ""}`}
            aria-label="Feed video tự kho"
          >
            {loading ? (
              <div className="empty-state" role="status">
                <span className="loading-mark" />
                <h1>Đang tải video từ kho…</h1>
              </div>
            ) : error ? (
              <div className="empty-state">
                <h1>Chưa kết nối được kho video.</h1>
                <p role="alert">{error}</p>
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => setReload((value) => value + 1)}
                >
                  Thử lại
                </button>
              </div>
            ) : slides.length === 0 ? (
              <div className="empty-state">
                <Compass size={38} />
                <h1>
                  {feedSource === "saved"
                    ? "Bạn chưa lưu video nào"
                    : "Không tìm thấy video phù hợp"}
                </h1>
                <p>
                  {feedSource === "saved"
                    ? "Nhấn nút Lưu trên thẻ video khi lướt để xem lại bất kỳ lúc nào."
                    : "Thử đổi chủ đề, nền tảng hoặc xóa từ khóa tìm kiếm."}
                </p>
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => {
                    setFeedSource("feed");
                    setViewMode("feed");
                    setTopic(undefined);
                    setPlatform(undefined);
                    setMediaFormat(undefined);
                    setDurationTier("all");
                    setSearchInput("");
                    setSearchQuery("");
                  }}
                >
                  Xem toàn bộ kho
                </button>
              </div>
            ) : (
              <>
                <section
                  ref={scroller}
                  className="feed-scroller"
                  aria-label="Cuộn hoặc dùng phím lên xuống để chuyển video"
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
                    const element = event.currentTarget;
                    const action = resolveFeedScrollIndex(scrollSyncRef.current, {
                      clientHeight: element.clientHeight,
                      scrollTop: element.scrollTop,
                      itemCount: slides.length,
                      activeIndex: activeRef.current,
                      nowMs: performance.now(),
                      maxScrollableIndex: scrollGate.gate.maxScrollableIndex,
                    });
                    if (action.kind === "ignore") return;
                    if (action.kind === "realign") {
                      element.scrollTo({ top: action.targetScrollTop, behavior: "instant" });
                      return;
                    }
                    scrollGate.handleScrollerScroll();
                    activateSlideIndex(action.nextIndex);
                  }}
                >
                  {(() => {
                    const { prevVideoIndex, nextVideoIndex } = adjacentVideoIndices;
                    const allowMidVideoChecks =
                      sort === "recommended" &&
                      featureFlags?.midVideoCheckEnabled !== false &&
                      focusScore >= 55 &&
                      !midVideoMuted &&
                      exerciseIntensity >= 0.25;
                    return slides.map((slide, index) => {
                      if (index > scrollGate.gate.maxScrollableIndex) return null;
                      // Reserve snap positions without mounting distant players or posters.
                      if (index < active - 8 || (index > active + 2 && index !== nextVideoIndex)) {
                        return <div className="feed-slide" key={slide.id} inert />;
                      }
                      if (slide.kind === "exercise") {
                        return (
                          <div
                            className="feed-slide"
                            key={slide.id}
                            inert={!scrollGate.isScrollActive && active !== index}
                          >
                            <ClozeExerciseCard
                              exercise={slide.exercise}
                              active={active === index && !isFeedPaused}
                              isCurrentSlide={active === index}
                              muted={effectiveMuted}
                              volume={effectiveVolume}
                              onAnswered={(res) => {
                                applyFocusMetaFromResponse({
                                  focusScore: res.focusScore,
                                  focusZone: res.focusZone,
                                  exerciseIntensity: res.exerciseIntensity,
                                  midVideoMuted: res.midVideoMuted,
                                });
                              }}
                              onSkipped={(res) => {
                                if (res) {
                                  applyFocusMetaFromResponse({
                                    focusScore: res.focusScore,
                                    focusZone: res.focusZone,
                                    exerciseIntensity: res.exerciseIntensity,
                                    midVideoMuted: res.midVideoMuted,
                                  });
                                }
                                pruneUpcomingExercises();
                              }}
                              onContinue={
                                index < slides.length - 1 || hasMorePages
                                  ? () => move(1, { queueIfBlocked: true })
                                  : undefined
                              }
                            />
                          </div>
                        );
                      }
                      const video = slide.video;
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
                          canWarmEarly && decoderReady && !isFeedPaused && !isTabHidden && index === active + 1
                        ),
                        saveData,
                        prevVideoIndex,
                        nextVideoIndex,
                      });
                      return (
                      <div
                        className="feed-slide"
                        key={slide.id}
                        inert={!scrollGate.isScrollActive && active !== index}
                      >
                        <VideoCard
                          video={video}
                          active={active === index && !isFeedPaused}
                          preloadMode={preloadMode}
                          rapidSwipe={rapid && index === active}
                          previewOnSwipe={index === active + 1 && scrollGate.previewNext && !saveData}
                          muted={effectiveMuted}
                          onMutedChange={handleMutedChange}
                          volume={effectiveVolume}
                          onVolumeChange={handleVolumeChange}
                          systemVolumeSynced={systemVolumeSynced}
                          systemVolumeSource={systemVolumeSource}
                          hardwareVolumeOnly={hardwareVolumeOnly}
                          canConnectLocalBridge={canConnectLocalBridge}
                          onConnectLocalBridge={handleConnectLocalBridge}
                          externalVolumeChange={externalVolumeChange}
                          captionsEnabled={captionsEnabled}
                          onCaptionsChange={setCaptionsEnabled}
                          playbackRate={playbackRate}
                          onPlaybackRateChange={setPlaybackRate}
                          autoNext={autoNext}
                          onAutoNextChange={setAutoNext}
                          cleanView={cleanView}
                          onCleanViewChange={setCleanView}
                          liked={likedSet.has(video.key)}
                          onToggleLike={() => toggleLike(video.key)}
                          saved={savedSet.has(video.key)}
                          onToggleSave={() => toggleSave(video.key)}
                          commentCount={commentCounts[video.key] ?? 0}
                          commentsOpen={
                            commentsState?.source === "feed" &&
                            commentsState.video.key === video.key
                          }
                          onComments={() => toggleComments(video, "feed")}
                          index={index}
                          onDetails={() => openDetails(video)}
                          onOpenCreator={openCreatorFromVideo}
                          onExternalOpen={handleExternalOpen}
                          onPrev={index > 0 ? () => move(-1) : undefined}
                          onNext={
                            index < slides.length - 1 || hasMorePages
                              ? () => move(1, { fromAutoNext: true })
                              : undefined
                          }
                          onReady={() => markVideoReady(video.key)}
                          onPlayableChange={(playable) =>
                            handleVideoPlayableChange(video.key, playable)
                          }
                          onBufferHealthChange={
                            active === index && !isFeedPaused
                              ? (healthy, buffering, prime) =>
                                  handleActiveBufferHealthChange(video.key, healthy, buffering, prime)
                              : undefined
                          }
                          onDispose={() => unmarkVideoReady(video.key)}
                          onWatchCommit={handleWatchCommit}
                          navigationTracker={navigationTracker}
                          getFullscreenTarget={getFeedFullscreenTarget}
                          midVideoEnabled={allowMidVideoChecks}
                          onMidVideoExerciseResult={(res) => {
                            applyFocusMetaFromResponse({
                              focusScore: res.focusScore,
                              focusZone: res.focusZone,
                              exerciseIntensity: res.exerciseIntensity,
                              midVideoMuted: res.midVideoMuted,
                            });
                            if (res.midVideoMuted) {
                              setNotice("Đã tạm tắt hỏi giữa video trong phiên này.");
                            }
                          }}
                          onMuteMidVideoForSession={() => {
                            void handleToggleMidVideoMute(true);
                          }}
                        />
                      </div>
                    );
                  });
                  })()}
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
                        <span>
                          {loadMoreFailed
                            ? "Mạng yếu · Đang thử tải lại…"
                            : "Đang tải video tiếp theo…"}
                        </span>
                      </div>
                    )}
                    {scrollGate.showLoadingBar && (
                      <div className="feed-next-loading-bar" aria-hidden="true" />
                    )}
                  </div>
                )}

                <div className="feed-nav-arrows" aria-label="Điều hướng video">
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
                    title={
                      scrollGate.showLoadingBar ? "Đang tải video tiếp theo…" : "Video tiếp theo"
                    }
                    aria-busy={scrollGate.showLoadingBar || undefined}
                    disabled={!scrollGate.gate.hasNextSlide}
                    onClick={() => move(1)}
                  >
                    <ChevronDown size={20} />
                  </button>
                </div>

                {loadMoreFailed && nextCursor !== null && (
                  <button
                    className="feed-load-more text-button"
                    type="button"
                    disabled={busy}
                    onClick={() => void loadMore()}
                  >
                    Tải thêm video
                  </button>
                )}
              </>
            )}
          </section>
        </div>
        {activeCreator && (
          <CreatorAccountView
            creatorId={activeCreator.id}
            fallbackName={activeCreator.displayName}
            fallbackPlatform={activeCreator.platform}
            initialPlayVideoKey={activeCreator.initialPlayVideoKey}
            onClose={() => {
              setCommentsState((current) => (current?.source === "creator" ? null : current));
              setActiveCreator(null);
            }}
            muted={effectiveMuted}
            onMutedChange={handleMutedChange}
            volume={effectiveVolume}
            onVolumeChange={handleVolumeChange}
            systemVolumeSynced={systemVolumeSynced}
            systemVolumeSource={systemVolumeSource}
            hardwareVolumeOnly={hardwareVolumeOnly}
            canConnectLocalBridge={canConnectLocalBridge}
            onConnectLocalBridge={handleConnectLocalBridge}
            externalVolumeChange={externalVolumeChange}
            captionsEnabled={captionsEnabled}
            onCaptionsChange={setCaptionsEnabled}
            playbackRate={playbackRate}
            onPlaybackRateChange={setPlaybackRate}
            autoNext={autoNext}
            onAutoNextChange={setAutoNext}
            cleanView={cleanView}
            onCleanViewChange={setCleanView}
            likedSet={likedSet}
            savedSet={savedSet}
            commentCounts={commentCounts}
            commentsVideoKey={
              commentsState?.source === "creator" ? commentsState.video.key : null
            }
            onToggleLike={toggleLike}
            onToggleSave={toggleSave}
            onComments={toggleCreatorComments}
            onActiveVideoChange={handleCreatorActiveVideoChange}
            onDetails={openDetails}
            onExternalOpen={handleExternalOpen}
            onWatchCommit={handleWatchCommit}
          />
        )}
      </main>

      <nav className="mobile-nav" aria-label="Điều hướng mobile">
        <button
          type="button"
          className={viewMode === "feed" && !topic && !platform ? "active" : ""}
          onClick={() => {
            setActiveCreator(null);
            setFeedSource("feed");
            setViewMode("feed");
            setTopic(undefined);
            setPlatform(undefined);
          }}
        >
          <Home size={20} fill={viewMode === "feed" && !topic && !platform ? "currentColor" : "none"} />
          <span>Khám phá</span>
        </button>
        <button
          type="button"
          className={viewMode === "feed" && platform === "tiktok" ? "active" : ""}
          onClick={() => {
            setActiveCreator(null);
            setFeedSource("feed");
            setViewMode("feed");
            setPlatform(platform === "tiktok" ? undefined : "tiktok");
          }}
        >
          <Compass size={20} />
          <span>TikTok</span>
        </button>
        <button
          type="button"
          className={viewMode === "feed" && platform === "douyin" ? "active" : ""}
          onClick={() => {
            setActiveCreator(null);
            setFeedSource("feed");
            setViewMode("feed");
            setPlatform(platform === "douyin" ? undefined : "douyin");
          }}
        >
          <Sparkles size={20} />
          <span>Douyin</span>
        </button>
        <button
          type="button"
          className={viewMode === "saved" ? "active" : ""}
          onClick={openSavedView}
        >
          <Bookmark size={20} fill={viewMode === "saved" ? "currentColor" : "none"} />
          <span>Đã lưu</span>
        </button>
        <button
          type="button"
          className={viewMode === "profile" ? "active" : ""}
          onClick={openProfileView}
        >
          <User size={20} fill={viewMode === "profile" ? "currentColor" : "none"} />
          <span>Hồ sơ</span>
        </button>
      </nav>

      {notice && (
        <div className="toast" role="status">
          {notice}
          <button type="button" onClick={() => setNotice("")} aria-label="Đóng thông báo">
            <X size={16} />
          </button>
        </div>
      )}

      {commentsState && (
        <Suspense fallback={null}>
          <VideoCommentsDrawer
            video={commentsState.video}
            source={commentsState.source}
            initialCount={commentCounts[commentsState.video.key] ?? 0}
            currentUserDisplayName={user?.displayName || "Bạn"}
            onClose={closeComments}
            onCountChange={handleCommentCountChange}
          />
        </Suspense>
      )}

      {detailsVideo && (
        <Suspense fallback={null}>
          <VideoDetailsDialog
            video={detailsVideo}
            onClose={() => setDetailsVideo(null)}
            onOpenCreator={() => openCreatorFromVideo(detailsVideo)}
          />
        </Suspense>
      )}
    </div>
    </SubtitleSettingsProvider>
  );
}
