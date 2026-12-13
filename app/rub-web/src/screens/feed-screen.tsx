import {
  Bookmark,
  ChevronDown,
  ChevronUp,
  Compass,
  FolderOpen,
  Home,
  Search,
  Shuffle,
  Sparkles,
  User,
  X,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type MediaFormatFilter,
  type Platform,
  SORT_LABELS,
  type SortMode,
  type TopicsResponse,
  type WarehouseVideo,
  type WatchExitDirection,
} from "../../shared/contracts";
import { useAuthSession } from "../components/auth-gate";
import { VideoCard } from "../components/video-card";
import type { SlideNavigationTracker, WatchTelemetryPayload } from "../components/video-player";

const CreatorAccountView = lazy(() =>
  import("../components/creator-account-view").then((mod) => ({ default: mod.CreatorAccountView })),
);
const PersonalProfileView = lazy(() =>
  import("../components/personal-profile-view").then((mod) => ({ default: mod.PersonalProfileView })),
);
const VideoDetailsDialog = lazy(() =>
  import("../components/video-details-dialog").then((mod) => ({ default: mod.VideoDetailsDialog })),
);
import { api } from "../lib/api";
import {
  clearFeedScrollSuppression,
  createFeedScrollSyncState,
  forceRealignFeedScroller,
  realignFeedScroller,
  resolveFeedScrollIndex,
} from "../lib/feed-scroller";
import { getInitials, loadSavedKeys, persistSavedKeys, platformName } from "../lib/format";
import { isSaveDataConnection, resolveSlidePreloadMode } from "../lib/preload";
import { SubtitleSettingsProvider } from "../lib/subtitle-settings-context";
import { usePlaybackPreferences } from "../lib/use-playback-preferences";
import { useSystemVolume } from "../lib/use-system-volume";
import {
  cancelUpcomingPrefetch,
  consumeInitialBootstrapFeed,
  getInitialSessionId,
  peekBootstrapData,
  registerVideosMeta,
  requestAbrWarmupForUpcoming,
  resolvePosterImageUrl,
  scheduleUpcomingPrefetch,
  setActiveBufferHealth,
  setActiveMediaVideo,
} from "../lib/video-accelerator";

type ViewMode = "feed" | "saved" | "profile";
type FeedSourceMode = "feed" | "saved";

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
  const [sort, setSort] = useState<SortMode>("recommended");
  const [seed, setSeed] = useState<number | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  const initialBootRef = useRef(consumeInitialBootstrapFeed());
  const initialBoot = initialBootRef.current;

  const [topicsData, setTopicsData] = useState<TopicsResponse | null>(
    () => initialBoot?.topics ?? peekBootstrapData()?.topics ?? null,
  );
  const [items, setItems] = useState<WarehouseVideo[]>(() => initialBoot?.feed?.items ?? []);
  const [totalCount, setTotalCount] = useState(() => initialBoot?.feed?.total ?? 0);
  const [active, setActive] = useState(0);
  const [nextCursor, setNextCursor] = useState<number | null>(
    () => initialBoot?.feed?.nextCursor ?? null,
  );
  const [loading, setLoading] = useState(() => !initialBoot?.feed);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  const [detailsVideo, setDetailsVideo] = useState<WarehouseVideo | null>(null);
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
  const [notice, setNotice] = useState("");
  const [settledActive, setSettledActive] = useState(0);
  const [readyKeys, setReadyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [activeBufferState, setActiveBufferState] = useState<{
    key: string;
    healthy: boolean;
    buffering: boolean;
  }>({ key: "", healthy: false, buffering: false });
  const feedColumnRef = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLElement>(null);
  const scrollSyncRef = useRef(createFeedScrollSyncState());
  const prefetchedPostersRef = useRef<Set<string>>(new Set());
  const sessionIdRef = useRef<string>(getInitialSessionId());
  const usedInitialFeedBootRef = useRef(Boolean(initialBoot?.feed));
  const usedInitialTopicsBootRef = useRef(Boolean(initialBoot?.topics));
  const usedInitialInteractionsBootRef = useRef(Boolean(initialBoot?.interactions));
  const feedEpochRef = useRef(0);
  const activeRef = useRef(0);
  activeRef.current = active;
  const itemsRef = useRef<WarehouseVideo[]>([]);
  itemsRef.current = items;
  const tailRefreshTimerRef = useRef<number | null>(null);
  const tailRefreshInFlightRef = useRef(false);
  const tailRefreshPendingRef = useRef(false);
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
  const visitedSlidesRef = useRef<Set<number>>(new Set([0]));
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

  const saveData = useMemo(() => isSaveDataConnection(), []);
  const likedSet = useMemo(() => new Set(likedKeys), [likedKeys]);
  const savedSet = useMemo(() => new Set(savedKeys), [savedKeys]);
  const detailsOpen = detailsVideo !== null;
  const isFeedPaused = viewMode === "profile" || activeCreator !== null;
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

  const markVideoReady = useCallback((key: string) => {
    setReadyKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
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
  }, []);

  const handleActiveBufferHealthChange = useCallback(
    (videoKey: string, healthy: boolean, buffering: boolean) => {
      setActiveBufferState((prev) =>
        prev.key === videoKey && prev.healthy === healthy && prev.buffering === buffering
          ? prev
          : { key: videoKey, healthy, buffering },
      );
    },
    [],
  );

  // Register video sizes with SW accelerator whenever feed items update
  useEffect(() => {
    if (items.length > 0) {
      registerVideosMeta(items);
    }
  }, [items]);

  // Keep SW focused on the active video & ask server to warm HLS ABR for upcoming heavy slides
  useEffect(() => {
    if (isFeedPaused) return;
    setActiveMediaVideo(activeVideo);
    const settleTimer = window.setTimeout(() => {
      setSettledActive(active);
      requestAbrWarmupForUpcoming(itemsRef.current, active, saveData);
    }, 90);
    return () => {
      window.clearTimeout(settleTimer);
    };
  }, [active, activeVideo?.key, isFeedPaused, saveData]);

  // Sequential preload waterfall: active (>=5s buffer) -> active+1 (<video preload="auto">) -> active+2..+4 head bytes in SW RAM
  useEffect(() => {
    if (
      viewMode !== "feed" ||
      isFeedPaused ||
      active !== settledActive ||
      !activeReady ||
      activeBuffering
    ) {
      setActiveBufferHealth(false);
      cancelUpcomingPrefetch();
      return;
    }
    setActiveBufferHealth(true);
    scheduleUpcomingPrefetch(items, active, saveData, { next1Ready });
  }, [
    active,
    activeBuffering,
    activeReady,
    isFeedPaused,
    items,
    next1Ready,
    saveData,
    settledActive,
    viewMode,
  ]);

  // Warm poster thumbnails & first carousel slide for the next 4 upcoming items ONLY after active video is healthy
  useEffect(() => {
    if (saveData || items.length === 0 || !activeReady || activeBuffering) return;
    for (let offset = 1; offset <= 4; offset += 1) {
      const upcoming = items[active + offset];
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
  }, [active, activeBuffering, activeReady, items, saveData]);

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
      sort === "recommended" &&
      !searchQuery &&
      reload === 0
    ) {
      usedInitialFeedBootRef.current = false;
      return;
    }
    const controller = new AbortController();
    feedEpochRef.current += 1;
    if (tailRefreshTimerRef.current !== null) {
      window.clearTimeout(tailRefreshTimerRef.current);
      tailRefreshTimerRef.current = null;
    }
    tailRefreshPendingRef.current = false;
    setLoading(true);
    setError("");
    setLoadMoreFailed(false);
    setItems([]);
    setActive(0);
    setSettledActive(0);
    setReadyKeys(new Set());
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
            setItems(videos);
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

    api
      .feed(
        {
          topic,
          platform,
          format: mediaFormat,
          q: searchQuery || undefined,
          sort,
          seed: requestSeed,
          sessionId: sessionIdRef.current,
          cursor: 0,
          limit: 12,
        },
        controller.signal,
      )
      .then((feed) => {
        if (!controller.signal.aborted) {
          setItems(feed.items);
          setTotalCount(feed.total);
          setNextCursor(feed.nextCursor);
          if (feed.seed !== null) setSeed(feed.seed);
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
  }, [feedSource, topic, platform, mediaFormat, sort, searchQuery, reload]);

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
      const currentItems = itemsRef.current;
      const keepCount = Math.min(currentItems.length, activeRef.current + 2);
      if (keepCount <= 0) return;
      const head = currentItems.slice(0, keepCount);
      const excludeKeys = head.slice(-600).map((v) => v.key);
      const recentKeys = head.slice(-6).map((v) => v.key);

      tailRefreshInFlightRef.current = true;
      tailRefreshPendingRef.current = false;
      api
        .feedNext({
          topic,
          platform,
          format: mediaFormat,
          q: searchQuery || undefined,
          limit: 12,
          sessionId: sessionIdRef.current,
          excludeKeys,
          recentKeys,
        })
        .then((fresh) => {
          if (feedEpochRef.current !== scheduledEpoch) return;
          setItems((latest) => {
            const safeKeep = Math.min(latest.length, Math.max(keepCount, activeRef.current + 2));
            const lockedHead = latest.slice(0, safeKeep);
            const lockedSet = new Set(lockedHead.map((v) => v.key));
            const nextTail = fresh.items.filter((v) => !lockedSet.has(v.key));
            return [...lockedHead, ...nextTail];
          });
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
  }, [feedSource, mediaFormat, platform, searchQuery, sort, topic]);

  const toggleLike = useCallback(
    (videoKey: string) => {
      const nextLiked = !likedSet.has(videoKey);
      setLikedKeys((current) => {
        const exists = current.includes(videoKey);
        if (nextLiked && !exists) return [videoKey, ...current];
        if (!nextLiked && exists) return current.filter((item) => item !== videoKey);
        return current;
      });
      setNotice(nextLiked ? "Đã thích video." : "Đã bỏ thích video.");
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
        videoKey: payload.videoKey,
        sessionId: sessionIdRef.current,
        watchSec: payload.watchSec,
        durationSec: payload.durationSec,
        maxProgress: payload.maxProgress,
        replays: payload.replays,
        signals: payload.signals,
      };
      if (payload.isBeacon) {
        api.sendWatchBeacon(requestBody);
        return;
      }
      void api
        .recordWatch(requestBody)
        .then(() => {
          scheduleTailRerank();
        })
        .catch(() => {
          // Telemetry failure must never interrupt playback
        });
    },
    [scheduleTailRerank],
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

  const openCreatorFromVideo = useCallback(
    (video: WarehouseVideo) => {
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
      setActiveCreator({ id: creatorId, displayName, platform: creatorPlatform });
    },
    [],
  );

  const playVideoFromProfile = useCallback(
    (videoKey: string, creatorId: string, creatorName?: string, creatorPlatform?: Platform) => {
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
    setBusy(true);
    setLoadMoreFailed(false);
    try {
      const page =
        sort === "recommended"
          ? await api.feedNext({
              topic,
              platform,
              format: mediaFormat,
              q: searchQuery || undefined,
              limit: 12,
              sessionId: sessionIdRef.current,
              excludeKeys: itemsRef.current.slice(-600).map((v) => v.key),
              recentKeys: itemsRef.current.slice(-6).map((v) => v.key),
            })
          : await api.feed({
              topic,
              platform,
              format: mediaFormat,
              q: searchQuery || undefined,
              sort,
              seed,
              cursor: nextCursor,
              limit: 12,
            });
      setItems((current) => {
        const seen = new Set(current.map((item) => item.key));
        const unique = page.items.filter((item) => !seen.has(item.key));
        return [...current, ...unique];
      });
      setNextCursor(page.nextCursor);
    } catch {
      setLoadMoreFailed(true);
      setNotice("Không tải thêm được video. Hãy thử lại.");
    } finally {
      setBusy(false);
    }
  }, [busy, feedSource, mediaFormat, nextCursor, platform, searchQuery, seed, sort, topic]);

  // Prefetch next page early (within 5 slides of end) so lookahead preloader always has upcoming items
  useEffect(() => {
    if (
      viewMode !== "feed" ||
      feedSource !== "feed" ||
      nextCursor === null ||
      busy ||
      loadMoreFailed ||
      items.length === 0
    ) {
      return;
    }
    if (active >= items.length - 5) {
      void loadMore();
    }
  }, [active, busy, feedSource, items.length, loadMore, loadMoreFailed, nextCursor, viewMode]);

  const hasFeedScroller = !loading && !error && items.length > 0;

  const getFeedFullscreenTarget = useCallback(() => feedColumnRef.current, []);

  // Exit feed fullscreen if opening Creator Account or Personal Profile overlays outside .feed-column
  useEffect(() => {
    if (!isFeedPaused) return;
    if (feedColumnRef.current && document.fullscreenElement === feedColumnRef.current) {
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
    (delta: number) => {
      const element = scroller.current;
      if (!element || element.clientHeight <= 0) return;
      clearFeedScrollSuppression(scrollSyncRef.current);
      const target = Math.max(0, Math.min(items.length - 1, active + delta));
      element.scrollTo({
        top: target * element.clientHeight,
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
        detailsOpen ||
        isFeedPaused ||
        document.querySelector(".od-settings-backdrop") !== null ||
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
    setTopic(nextTopic);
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

  const headerTopics = useMemo(() => {
    const all = topicsData?.topics ?? [];
    return all.filter((entry) => entry.kind !== "unclassified").slice(0, 5);
  }, [topicsData]);

  const sidebarTopics = useMemo(() => topicsData?.topics ?? [], [topicsData]);

  return (
    <SubtitleSettingsProvider userId={user?.userId}>
      <div className="app-shell">
      <aside className="sidebar" aria-label="Điều hướng kho video">
        <a
          href="/"
          className="brand"
          aria-label="Rub trang chủ"
          onClick={(event) => {
            event.preventDefault();
            setActiveCreator(null);
            setFeedSource("feed");
            setViewMode("feed");
            setTopic(undefined);
            setPlatform(undefined);
            setMediaFormat(undefined);
            setSearchInput("");
            setSearchQuery("");
          }}
        >
          <span className="brand-icon">r/</span>
          <span>rub</span>
        </a>

        <div className="sidebar-scroll">
          <nav className="desktop-nav">
            <button
              type="button"
              className={`nav-item ${viewMode === "feed" && !topic ? "selected" : ""}`}
              onClick={() => selectTopic(undefined)}
            >
              <Home size={19} />
              <span>Dành cho bạn</span>
              {topicsData && <span className="nav-count">{topicsData.totalVideos}</span>}
            </button>

            <button
              type="button"
              className={`nav-item ${viewMode === "profile" ? "selected" : ""}`}
              onClick={openProfileView}
            >
              <User size={19} />
              <span>Hồ sơ & AI</span>
              {user && <span className="nav-count">@{user.userId}</span>}
            </button>

            <button
              type="button"
              className={`nav-item ${viewMode === "saved" ? "selected" : ""}`}
              onClick={openSavedView}
            >
              <Bookmark size={19} />
              <span>Đã lưu</span>
              <span className="nav-count">{savedKeys.length}</span>
            </button>

            <button
              type="button"
              className={`nav-item ${viewMode === "feed" && sort === "random" ? "selected" : ""}`}
              onClick={() => {
                setActiveCreator(null);
                setFeedSource("feed");
                setViewMode("feed");
                handleSortChange("random");
              }}
            >
              <Shuffle size={19} />
              <span>Lướt ngẫu nhiên</span>
            </button>
          </nav>

          {topicsData && topicsData.platforms.length > 0 && (
            <>
              <div className="sidebar-section-label">Nền tảng gốc</div>
              <div className="platform-filter-grid">
                <button
                  type="button"
                  className={`platform-chip ${!platform ? "active" : ""}`}
                  onClick={() => {
                    setActiveCreator(null);
                    setFeedSource("feed");
                    setViewMode("feed");
                    setPlatform(undefined);
                  }}
                >
                  Tất cả
                </button>
                {topicsData.platforms.map((entry) => (
                  <button
                    key={entry.platform}
                    type="button"
                    className={`platform-chip ${platform === entry.platform ? "active" : ""}`}
                    onClick={() => {
                      setActiveCreator(null);
                      setFeedSource("feed");
                      setViewMode("feed");
                      setPlatform(platform === entry.platform ? undefined : entry.platform);
                    }}
                  >
                    {platformName(entry.platform)} ({entry.count})
                  </button>
                ))}
              </div>
            </>
          )}

          {topicsData && topicsData.formats.length > 1 && (
            <>
              <div className="sidebar-section-label">Định dạng bài đăng</div>
              <div className="platform-filter-grid">
                <button
                  type="button"
                  className={`platform-chip ${!mediaFormat ? "active" : ""}`}
                  onClick={() => {
                    setActiveCreator(null);
                    setFeedSource("feed");
                    setViewMode("feed");
                    setMediaFormat(undefined);
                  }}
                >
                  Tất cả
                </button>
                {topicsData.formats.map((entry) => (
                  <button
                    key={entry.format}
                    type="button"
                    className={`platform-chip ${mediaFormat === entry.format ? "active" : ""}`}
                    onClick={() => {
                      setActiveCreator(null);
                      setFeedSource("feed");
                      setViewMode("feed");
                      setMediaFormat(mediaFormat === entry.format ? undefined : entry.format);
                    }}
                  >
                    {entry.label} ({entry.count})
                  </button>
                ))}
              </div>
            </>
          )}

          {sidebarTopics.length > 0 && (
            <>
              <div className="sidebar-section-label">Chủ đề trong kho</div>
              <nav className="desktop-nav">
                {sidebarTopics.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    className={`nav-item ${viewMode === "feed" && topic === entry.id ? "selected" : ""}`}
                    onClick={() => selectTopic(entry.id)}
                  >
                    {entry.kind === "topic" ? (
                      <Sparkles size={16} />
                    ) : entry.kind === "unclassified" ? (
                      <FolderOpen size={16} />
                    ) : (
                      <Compass size={16} />
                    )}
                    <span>{entry.label}</span>
                    <span className="nav-count">{entry.count}</span>
                  </button>
                ))}
              </nav>
            </>
          )}
        </div>

        <div className="sidebar-footer">
          {user && (
            <button
              type="button"
              className="sidebar-account-pill"
              onClick={openProfileView}
              aria-label={`Mở hồ sơ ${user.displayName}`}
            >
              <span className="sidebar-account-avatar">{getInitials(user.displayName)}</span>
              <span className="sidebar-account-meta">
                <strong>{user.displayName}</strong>
                <em>@{user.userId} · Xem AI gu</em>
              </span>
            </button>
          )}
          <span>rub.mexxai.com · {topicsData ? `${topicsData.totalVideos} video` : "Đang kết nối"}</span>
        </div>
      </aside>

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

        <header className="feed-header" hidden={viewMode === "profile"}>
          <fieldset className="topic-tabs" aria-label="Chủ đề nhanh">
            <button
              type="button"
              aria-pressed={viewMode === "feed" && !topic}
              className={viewMode === "feed" && !topic ? "active" : ""}
              onClick={() => selectTopic(undefined)}
            >
              Dành cho bạn
            </button>
            {headerTopics.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={viewMode === "feed" && topic === item.id}
                className={viewMode === "feed" && topic === item.id ? "active" : ""}
                onClick={() => selectTopic(item.id)}
              >
                {item.label}
              </button>
            ))}
          </fieldset>

          <div className="header-search">
            <Search size={14} className="header-search-icon" aria-hidden="true" />
            <input
              type="search"
              value={searchInput}
              onChange={(event) => {
                setActiveCreator(null);
                setFeedSource("feed");
                setViewMode("feed");
                setSearchInput(event.target.value);
              }}
              placeholder="Tìm video, kênh, chủ đề…"
              aria-label="Tìm kiếm trong kho video"
            />
            {searchInput && (
              <button
                type="button"
                className="header-search-clear"
                aria-label="Xóa tìm kiếm"
                onClick={() => {
                  setSearchInput("");
                  setSearchQuery("");
                }}
              >
                <X size={13} />
              </button>
            )}
          </div>

          <div className="header-controls">
            {viewMode === "feed" && topicsData && topicsData.formats.length > 1 && (
              <select
                className="sort-select mobile-format-select"
                aria-label="Lọc định dạng bài đăng"
                value={mediaFormat ?? ""}
                onChange={(event) => {
                  const val = event.target.value;
                  setMediaFormat(val ? (val as MediaFormatFilter) : undefined);
                }}
              >
                <option value="">Tất cả dạng</option>
                {topicsData.formats.map((entry) => (
                  <option key={entry.format} value={entry.format}>
                    {entry.label} ({entry.count})
                  </option>
                ))}
              </select>
            )}
            {viewMode === "feed" && (
              <select
                className="sort-select"
                aria-label="Sắp xếp video"
                value={sort}
                onChange={(event) => handleSortChange(event.target.value as SortMode)}
              >
                {(Object.keys(SORT_LABELS) as SortMode[]).map((mode) => (
                  <option key={mode} value={mode}>
                    {SORT_LABELS[mode]}
                  </option>
                ))}
              </select>
            )}
            <span className="header-status">
              <span className="status-dot" />
              {totalCount > 0 ? `${active + 1} / ${totalCount}` : "Warehouse"}
            </span>
          </div>
        </header>

        <div className="feed-stage" hidden={viewMode === "profile"}>
          <section ref={feedColumnRef} className="feed-column" aria-label="Feed video tự kho">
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
            ) : items.length === 0 ? (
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
                  onWheel={() => clearFeedScrollSuppression(scrollSyncRef.current)}
                  onTouchStart={() => clearFeedScrollSuppression(scrollSyncRef.current)}
                  onScroll={(event) => {
                    const element = event.currentTarget;
                    const action = resolveFeedScrollIndex(scrollSyncRef.current, {
                      clientHeight: element.clientHeight,
                      scrollTop: element.scrollTop,
                      itemCount: items.length,
                      activeIndex: activeRef.current,
                      nowMs: performance.now(),
                    });
                    if (action.kind === "ignore") return;
                    if (action.kind === "realign") {
                      element.scrollTo({ top: action.targetScrollTop, behavior: "instant" });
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
                    // Window far-offscreen slides to lightweight height-preserving placeholders.
                    if (Math.abs(index - active) > 8) {
                      return <div className="feed-slide" key={video.key} inert />;
                    }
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
                          active={active === index && !isFeedPaused}
                          preloadMode={preloadMode}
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
                          index={index}
                          onDetails={() => openDetails(video)}
                          onOpenCreator={openCreatorFromVideo}
                          onExternalOpen={handleExternalOpen}
                          onPrev={index > 0 ? () => move(-1) : undefined}
                          onNext={
                            index < items.length - 1
                              ? () => {
                                  pendingAutoNextRef.current = true;
                                  move(1);
                                }
                              : undefined
                          }
                          onReady={() => markVideoReady(video.key)}
                          onBufferHealthChange={
                            active === index && !isFeedPaused
                              ? (healthy, buffering) =>
                                  handleActiveBufferHealthChange(video.key, healthy, buffering)
                              : undefined
                          }
                          onDispose={() => unmarkVideoReady(video.key)}
                          onWatchCommit={handleWatchCommit}
                          navigationTracker={navigationTracker}
                          getFullscreenTarget={getFeedFullscreenTarget}
                        />
                      </div>
                    );
                  })}
                </section>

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
                    className="feed-nav-btn"
                    aria-label="Video tiếp theo"
                    disabled={active >= items.length - 1}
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
          <Suspense fallback={null}>
            <CreatorAccountView
              creatorId={activeCreator.id}
              fallbackName={activeCreator.displayName}
              fallbackPlatform={activeCreator.platform}
              initialPlayVideoKey={activeCreator.initialPlayVideoKey}
              onClose={() => setActiveCreator(null)}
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
              onToggleLike={toggleLike}
              onToggleSave={toggleSave}
              onDetails={openDetails}
              onExternalOpen={handleExternalOpen}
              onWatchCommit={handleWatchCommit}
            />
          </Suspense>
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

      {detailsVideo && (
        <Suspense fallback={null}>
          <VideoDetailsDialog video={detailsVideo} onClose={() => setDetailsVideo(null)} />
        </Suspense>
      )}
    </div>
    </SubtitleSettingsProvider>
  );
}
