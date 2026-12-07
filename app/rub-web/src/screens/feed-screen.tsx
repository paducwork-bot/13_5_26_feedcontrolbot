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
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type MediaFormatFilter,
  type Platform,
  SORT_LABELS,
  type SortMode,
  type TopicsResponse,
  type WarehouseVideo,
} from "../../shared/contracts";
import { VideoCard } from "../components/video-card";
import { VideoDetailsDialog } from "../components/video-details-dialog";
import type { WatchTelemetryPayload } from "../components/video-player";
import { api } from "../lib/api";
import { loadSavedKeys, persistSavedKeys, platformName } from "../lib/format";
import { isSaveDataConnection, resolveSlidePreloadMode } from "../lib/preload";

type ViewMode = "feed" | "saved";

export function FeedScreen() {
  const [viewMode, setViewMode] = useState<ViewMode>("feed");
  const [topic, setTopic] = useState<string | undefined>();
  const [platform, setPlatform] = useState<Platform | undefined>();
  const [mediaFormat, setMediaFormat] = useState<MediaFormatFilter | undefined>();
  const [sort, setSort] = useState<SortMode>("recommended");
  const [seed, setSeed] = useState<number | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  const [topicsData, setTopicsData] = useState<TopicsResponse | null>(null);
  const [items, setItems] = useState<WarehouseVideo[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [active, setActive] = useState(0);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);

  const [muted, setMuted] = useState(true);
  const [captionsEnabled, setCaptionsEnabled] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [autoNext, setAutoNext] = useState(false);
  const [cleanView, setCleanView] = useState(false);

  const [likedKeys, setLikedKeys] = useState<string[]>([]);
  const [savedKeys, setSavedKeys] = useState<string[]>(() => loadSavedKeys());
  const [notice, setNotice] = useState("");
  const [settledActive, setSettledActive] = useState(0);
  const [readyKeys, setReadyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [preloadFallbackReady, setPreloadFallbackReady] = useState(false);
  const scroller = useRef<HTMLElement>(null);
  const prefetchedPostersRef = useRef<Set<string>>(new Set());
  const sessionIdRef = useRef<string>(
    `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
  );
  const feedEpochRef = useRef(0);
  const activeRef = useRef(0);
  activeRef.current = active;
  const itemsRef = useRef<WarehouseVideo[]>([]);
  itemsRef.current = items;
  const tailRefreshTimerRef = useRef<number | null>(null);
  const tailRefreshInFlightRef = useRef(false);

  const saveData = useMemo(() => isSaveDataConnection(), []);
  const likedSet = useMemo(() => new Set(likedKeys), [likedKeys]);
  const savedSet = useMemo(() => new Set(savedKeys), [savedKeys]);
  const activeVideo = items[active];
  const next1Video = items[active + 1];
  const activeReady = Boolean(
    preloadFallbackReady || (activeVideo && readyKeys.has(activeVideo.key)),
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

  // Debounce preload anchor during rapid fling scrolling so skipped videos don't waste bandwidth
  useEffect(() => {
    setPreloadFallbackReady(false);
    const settleTimer = window.setTimeout(() => {
      setSettledActive(active);
    }, 180);
    // Safety fallback so a slow/blocked active video doesn't stall lookahead forever
    const fallbackTimer = window.setTimeout(() => {
      setPreloadFallbackReady(true);
    }, 1500);
    return () => {
      window.clearTimeout(settleTimer);
      window.clearTimeout(fallbackTimer);
    };
  }, [active]);

  // Warm poster thumbnails & first carousel slide for the next 4 upcoming items
  useEffect(() => {
    if (saveData || items.length === 0) return;
    for (let offset = 1; offset <= 4; offset += 1) {
      const upcoming = items[active + offset];
      if (!upcoming) continue;
      const urls = [upcoming.posterUrl, upcoming.slides[0]?.imageUrl];
      for (const imgUrl of urls) {
        if (!imgUrl || prefetchedPostersRef.current.has(imgUrl)) continue;
        prefetchedPostersRef.current.add(imgUrl);
        const img = new Image();
        img.decoding = "async";
        img.src = imgUrl;
      }
    }
  }, [active, items, saveData]);

  // Debounce search input
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearchQuery(searchInput.trim());
    }, 280);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  // Load dynamic warehouse topics & platform counts
  useEffect(() => {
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
    const controller = new AbortController();
    api
      .interactionsState(controller.signal)
      .then((state) => {
        if (controller.signal.aborted) return;
        setLikedKeys(state.likedKeys);
        setSavedKeys(state.savedKeys);
        persistSavedKeys(state.savedKeys);
      })
      .catch(() => {
        // Fallback to localStorage savedKeys when offline
      });
    return () => controller.abort();
  }, [reload]);

  // Load feed or saved videos
  useEffect(() => {
    const controller = new AbortController();
    feedEpochRef.current += 1;
    if (tailRefreshTimerRef.current !== null) {
      window.clearTimeout(tailRefreshTimerRef.current);
      tailRefreshTimerRef.current = null;
    }
    setLoading(true);
    setError("");
    setLoadMoreFailed(false);
    setItems([]);
    setActive(0);
    setSettledActive(0);
    setReadyKeys(new Set());
    setNextCursor(null);
    setDetailsOpen(false);

    if (viewMode === "saved") {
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
  }, [viewMode, topic, platform, mediaFormat, sort, searchQuery, reload]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Smoothly re-rank slides beyond active + 1 so active playback & next-slide preload stay untouched
  const scheduleTailRerank = useCallback(() => {
    if (viewMode !== "feed" || sort !== "recommended") return;
    if (tailRefreshTimerRef.current !== null) {
      window.clearTimeout(tailRefreshTimerRef.current);
    }
    const scheduledEpoch = feedEpochRef.current;
    tailRefreshTimerRef.current = window.setTimeout(() => {
      tailRefreshTimerRef.current = null;
      if (tailRefreshInFlightRef.current || feedEpochRef.current !== scheduledEpoch) return;
      const currentItems = itemsRef.current;
      const keepCount = Math.min(currentItems.length, activeRef.current + 2);
      if (keepCount <= 0) return;
      const head = currentItems.slice(0, keepCount);
      const excludeKeys = head.map((v) => v.key);
      const recentKeys = head.slice(-6).map((v) => v.key);

      tailRefreshInFlightRef.current = true;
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
        });
    }, 260);
  }, [mediaFormat, platform, searchQuery, sort, topic, viewMode]);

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
        persistSavedKeys(next);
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
    [savedSet, scheduleTailRerank],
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
    (videoKey: string) => {
      setDetailsOpen(true);
      void api
        .recordDetails(videoKey, sessionIdRef.current)
        .then(() => {
          scheduleTailRerank();
        })
        .catch(() => {
          // Ignore telemetry error
        });
    },
    [scheduleTailRerank],
  );

  const loadMore = useCallback(async () => {
    if (viewMode !== "feed" || nextCursor === null || busy) return;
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
              excludeKeys: itemsRef.current.map((v) => v.key),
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
  }, [busy, mediaFormat, nextCursor, platform, searchQuery, seed, sort, topic, viewMode]);

  // Prefetch next page early (within 5 slides of end) so lookahead preloader always has upcoming items
  useEffect(() => {
    if (viewMode !== "feed" || nextCursor === null || busy || loadMoreFailed || items.length === 0) {
      return;
    }
    if (active >= items.length - 5) {
      void loadMore();
    }
  }, [active, busy, items.length, loadMore, loadMoreFailed, nextCursor, viewMode]);

  const move = useCallback(
    (delta: number) => {
      const element = scroller.current;
      if (!element || element.clientHeight <= 0) return;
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
        (event.target as HTMLElement | null)?.closest(
          'input, textarea, select, [contenteditable="true"], [role="slider"], dialog',
        )
      ) {
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        move(event.key === "ArrowDown" ? 1 : -1);
      } else if ((event.key === "i" || event.key === "I") && activeVideo) {
        event.preventDefault();
        openDetails(activeVideo.key);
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
  }, [activeVideo, detailsOpen, move, openDetails, toggleLike, toggleSave]);

  const selectTopic = (nextTopic?: string) => {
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
    <div className="app-shell">
      <aside className="sidebar" aria-label="Điều hướng kho video">
        <a
          href="/"
          className="brand"
          aria-label="Rub trang chủ"
          onClick={(event) => {
            event.preventDefault();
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

        <div className="sidebar-search">
          <Search size={15} className="sidebar-search-icon" aria-hidden="true" />
          <input
            type="search"
            value={searchInput}
            onChange={(event) => {
              setViewMode("feed");
              setSearchInput(event.target.value);
            }}
            placeholder="Tìm video, kênh, chủ đề…"
            aria-label="Tìm kiếm trong kho video"
          />
          {searchInput && (
            <button
              type="button"
              className="sidebar-search-clear"
              aria-label="Xóa tìm kiếm"
              onClick={() => {
                setSearchInput("");
                setSearchQuery("");
              }}
            >
              <X size={14} />
            </button>
          )}
        </div>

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
              className={`nav-item ${viewMode === "saved" ? "selected" : ""}`}
              onClick={() => setViewMode("saved")}
            >
              <Bookmark size={19} />
              <span>Đã lưu</span>
              <span className="nav-count">{savedKeys.length}</span>
            </button>

            <button
              type="button"
              className={`nav-item ${viewMode === "feed" && sort === "random" ? "selected" : ""}`}
              onClick={() => {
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
          <span>Lướt thẳng từ Video Warehouse</span>
          <span>rub.mexxai.com · {topicsData ? `${topicsData.totalVideos} video` : "Đang kết nối"}</span>
        </div>
      </aside>

      <main className="main-area">
        <header className="feed-header">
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

        <div className="feed-stage">
          <section className="feed-column" aria-label="Feed video tự kho">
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
                  {viewMode === "saved"
                    ? "Bạn chưa lưu video nào"
                    : "Không tìm thấy video phù hợp"}
                </h1>
                <p>
                  {viewMode === "saved"
                    ? "Nhấn nút Lưu trên thẻ video khi lướt để xem lại bất kỳ lúc nào."
                    : "Thử đổi chủ đề, nền tảng hoặc xóa từ khóa tìm kiếm."}
                </p>
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => {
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
                  onScroll={(event) => {
                    const element = event.currentTarget;
                    if (element.clientHeight <= 0) return;
                    const nextIndex = Math.max(
                      0,
                      Math.min(
                        items.length - 1,
                        Math.round(element.scrollTop / element.clientHeight),
                      ),
                    );
                    setActive((prev) => (prev === nextIndex ? prev : nextIndex));
                  }}
                >
                  {items.map((video, index) => {
                    const preloadMode = resolveSlidePreloadMode({
                      index,
                      active,
                      settledActive,
                      activeReady,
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
                          onMutedChange={setMuted}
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
                          onDetails={() => openDetails(video.key)}
                          onNext={index < items.length - 1 ? () => move(1) : undefined}
                          onReady={() => markVideoReady(video.key)}
                          onDispose={() => unmarkVideoReady(video.key)}
                          onWatchCommit={handleWatchCommit}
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
                    <ChevronUp size={22} />
                  </button>
                  <button
                    type="button"
                    className="feed-nav-btn"
                    aria-label="Video tiếp theo"
                    disabled={active >= items.length - 1}
                    onClick={() => move(1)}
                  >
                    <ChevronDown size={22} />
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
      </main>

      <nav className="mobile-nav" aria-label="Điều hướng mobile">
        <button
          type="button"
          className={viewMode === "feed" && !topic && !platform ? "active" : ""}
          onClick={() => {
            setViewMode("feed");
            setTopic(undefined);
            setPlatform(undefined);
          }}
        >
          <Home size={20} fill={viewMode === "feed" && !topic ? "currentColor" : "none"} />
          <span>Khám phá</span>
        </button>
        <button
          type="button"
          className={viewMode === "feed" && platform === "tiktok" ? "active" : ""}
          onClick={() => {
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
            setViewMode("feed");
            setPlatform(platform === "douyin" ? undefined : "douyin");
          }}
        >
          <Sparkles size={20} />
          <span>Douyin</span>
        </button>
        <button
          type="button"
          className={viewMode === "feed" && sort === "random" ? "active" : ""}
          onClick={() => {
            setViewMode("feed");
            handleSortChange("random");
          }}
        >
          <Shuffle size={20} />
          <span>Ngẫu nhiên</span>
        </button>
        <button
          type="button"
          className={viewMode === "saved" ? "active" : ""}
          onClick={() => setViewMode("saved")}
        >
          <Bookmark size={20} fill={viewMode === "saved" ? "currentColor" : "none"} />
          <span>Đã lưu</span>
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

      {detailsOpen && activeVideo && (
        <VideoDetailsDialog video={activeVideo} onClose={() => setDetailsOpen(false)} />
      )}
    </div>
  );
}
