import {
  ArrowLeft,
  ArrowUpRight,
  Bookmark,
  CircleDot,
  Film,
  Grid3X3,
  Heart,
  Image as ImageIcon,
  Images,
  Play,
  Sparkles,
} from "lucide-react";
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import type {
  CreatorAccountResponse,
  CreatorSortMode,
  MediaFormatFilter,
  Platform,
  SystemVolumeSource,
  WarehouseVideo,
} from "../../shared/contracts";
import { api } from "../lib/api";
import {
  formatCompactCount,
  formatPlaybackTime,
  formatSignedScore,
  getInitials,
  platformName,
} from "../lib/format";
import { CreatorFeedPlayer } from "./creator-feed-player";
import type { HardwareVolumeChangeEvent } from "../lib/use-system-volume";
import type { WatchTelemetryPayload } from "./video-player";

export interface CreatorAccountViewProps {
  creatorId: string;
  fallbackName?: string;
  fallbackPlatform?: Platform;
  initialPlayVideoKey?: string | null;
  onClose: () => void;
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

const CREATOR_SORT_LABELS: Record<CreatorSortMode, string> = {
  newest: "Mới nhất",
  popular: "Phổ biến",
  recommended: "Điểm cao",
};

export function CreatorAccountView({
  creatorId,
  fallbackName,
  fallbackPlatform,
  initialPlayVideoKey,
  onClose,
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
}: CreatorAccountViewProps) {
  const [sort, setSort] = useState<CreatorSortMode>("newest");
  const [formatFilter, setFormatFilter] = useState<MediaFormatFilter | undefined>();
  const [data, setData] = useState<CreatorAccountResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [playingIndex, setPlayingIndex] = useState<number | null>(null);
  const [dragBackPx, setDragBackPx] = useState(0);
  const initialVideoConsumedRef = useRef<string | null>(null);

  const sheetRef = useRef<HTMLDivElement>(null);
  const backSwipeRef = useRef<{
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

  useEffect(() => {
    setFormatFilter(undefined);
    setSort("newest");
    setPlayingIndex(null);
    initialVideoConsumedRef.current = null;
  }, [creatorId, initialPlayVideoKey]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    api
      .creatorAccount({ id: creatorId, sort, format: formatFilter }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setData(res);
          if (initialPlayVideoKey && initialVideoConsumedRef.current !== initialPlayVideoKey) {
            const matchIdx = res.items.findIndex((item) => item.key === initialPlayVideoKey);
            if (matchIdx >= 0) {
              initialVideoConsumedRef.current = initialPlayVideoKey;
              setPlayingIndex(matchIdx);
            }
          }
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Không tải được thông tin kênh.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [creatorId, formatFilter, reload, sort]);

  useEffect(() => {
    if (playingIndex !== null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.target as HTMLElement | null)?.closest(
          'input, textarea, select, [contenteditable="true"], dialog',
        )
      ) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, playingIndex]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (playingIndex !== null || event.button > 0) return;
    if ((event.target as HTMLElement | null)?.closest("button, a, select, input")) return;
    backSwipeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: performance.now(),
      axis: "none",
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const st = backSwipeRef.current;
    if (st.pointerId !== event.pointerId || playingIndex !== null) return;
    const dx = event.clientX - st.startX;
    const dy = event.clientY - st.startY;

    if (st.axis === "none") {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      if (dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.25) {
        st.axis = "horizontal";
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Ignore pointer capture failure
        }
      } else {
        st.axis = "vertical";
        return;
      }
    }

    if (st.axis === "horizontal") {
      setDragBackPx(Math.max(0, dx));
    }
  };

  const finishBackSwipe = (event: ReactPointerEvent<HTMLDivElement>) => {
    const st = backSwipeRef.current;
    if (st.pointerId !== event.pointerId) return;
    const dx = event.clientX - st.startX;
    const dt = Math.max(1, performance.now() - st.startTime);
    const wasHorizontal = st.axis === "horizontal";

    st.pointerId = null;
    st.axis = "none";

    if (wasHorizontal) {
      const width = sheetRef.current?.clientWidth || 360;
      const threshold = Math.min(110, width * 0.25);
      const fastFlick = dx > 38 && dx / dt > 0.45;
      if (dx >= threshold || fastFlick) {
        onClose();
        return;
      }
    }
    setDragBackPx(0);
  };

  const creator = data?.creator;
  const items = data?.items ?? [];
  const headerName = creator?.displayName ?? fallbackName ?? "Tài khoản";
  const headerPlatform = creator?.platform ?? fallbackPlatform;
  const hasMixedFormats = Boolean(
    creator && creator.stats.pureVideoCount > 0 && creator.stats.photoCount > 0,
  );
  const showViewsStat = Boolean(creator?.stats.totalViews && creator.stats.totalViews > 0);
  const affinity = creator?.viewerAffinity;
  const hasViewerAffinity = Boolean(
    affinity &&
      (affinity.watchedCount > 0 ||
        affinity.likedCount > 0 ||
        affinity.savedCount > 0 ||
        affinity.longTermScore !== null ||
        affinity.sessionScore !== null),
  );

  return (
    <div
      ref={sheetRef}
      className={`creator-sheet-overlay ${dragBackPx > 0 ? "is-swiping-back" : ""}`}
      style={
        dragBackPx > 0
          ? ({ transform: `translate3d(${dragBackPx}px, 0, 0)` } as CSSProperties)
          : undefined
      }
      role="dialog"
      aria-modal="true"
      aria-label={`Trang tài khoản ${headerName}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishBackSwipe}
      onPointerCancel={finishBackSwipe}
    >
      {playingIndex !== null && items.length > 0 ? (
        <CreatorFeedPlayer
          creatorName={headerName}
          items={items}
          initialIndex={playingIndex}
          onBack={() => {
            setPlayingIndex(null);
            onActiveVideoChange?.(null);
          }}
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
          likedSet={likedSet}
          savedSet={savedSet}
          commentCounts={commentCounts}
          commentsVideoKey={commentsVideoKey}
          onToggleLike={onToggleLike}
          onToggleSave={onToggleSave}
          onComments={onComments}
          onActiveVideoChange={onActiveVideoChange}
          onDetails={onDetails}
          onExternalOpen={onExternalOpen}
          onWatchCommit={onWatchCommit}
        />
      ) : (
        <div className="creator-sheet-scroll">
          <header className="creator-topbar">
            <button
              type="button"
              className="icon-button"
              onClick={onClose}
              aria-label="Quay lại video đang xem"
            >
              <ArrowLeft size={20} />
            </button>
            <div className="creator-topbar-title">
              <strong>{headerName}</strong>
              {headerPlatform && <span>{platformName(headerPlatform)}</span>}
            </div>
            {creator?.profileUrl ? (
              <a
                className="icon-button"
                href={creator.profileUrl}
                target="_blank"
                rel="noreferrer"
                aria-label="Mở kênh gốc"
                title="Mở kênh gốc"
              >
                <ArrowUpRight size={19} />
              </a>
            ) : (
              <span className="topbar-spacer" aria-hidden="true" />
            )}
          </header>

          {loading && !data ? (
            <div className="creator-skeleton" role="status" aria-busy="true">
              <div className="creator-skeleton-avatar" />
              <div className="creator-skeleton-line wide" />
              <div className="creator-skeleton-line narrow" />
              <div className="creator-grid">
                {Array.from({ length: 6 }).map((_, idx) => (
                  <div key={idx} className="creator-tile skeleton-tile" />
                ))}
              </div>
            </div>
          ) : error && !data ? (
            <div className="creator-error-state" role="alert">
              <p>{error}</p>
              <button
                type="button"
                className="primary-button"
                onClick={() => setReload((v) => v + 1)}
              >
                Thử lại
              </button>
            </div>
          ) : creator ? (
            <>
              <section className="creator-hero">
                <div className="creator-avatar-wrap">
                  {creator.avatarPosterUrl ? (
                    <img
                      className="creator-avatar-img"
                      src={creator.avatarPosterUrl}
                      alt={creator.displayName}
                    />
                  ) : (
                    <span className="creator-avatar-fallback" aria-hidden="true">
                      {getInitials(creator.displayName)}
                    </span>
                  )}
                  <span className={`creator-platform-tag plat-${creator.platform}`}>
                    {platformName(creator.platform)}
                  </span>
                </div>

                <h1 className="creator-display-name">{creator.displayName}</h1>
                {creator.handle &&
                  creator.handle.replace(/^@+/, "").toLowerCase() !==
                    creator.displayName.replace(/^@+/, "").toLowerCase() && (
                    <p className="creator-handle-sub">{creator.handle}</p>
                  )}

                <div className="creator-stats-strip">
                  <div className="creator-stat-cell">
                    <strong>{creator.stats.videoCount}</strong>
                    <span>Bài trong kho</span>
                  </div>
                  <div className="creator-stat-divider" aria-hidden="true" />
                  <div className="creator-stat-cell">
                    <strong>{formatCompactCount(creator.stats.totalLikes)}</strong>
                    <span>Tổng thích</span>
                  </div>
                  <div className="creator-stat-divider" aria-hidden="true" />
                  <div className="creator-stat-cell">
                    <strong>
                      {showViewsStat
                        ? formatCompactCount(creator.stats.totalViews)
                        : creator.stats.avgSelectionScore !== null
                          ? creator.stats.avgSelectionScore.toFixed(1)
                          : "—"}
                    </strong>
                    <span>{showViewsStat ? "Tổng xem" : "Điểm TB"}</span>
                  </div>
                </div>

                {creator.topics.length > 0 && (
                  <div className="creator-topic-pills">
                    {creator.topics.map((t) => (
                      <span key={t.id} className="creator-topic-pill">
                        #{t.label}
                      </span>
                    ))}
                    {creator.stats.topGrade && (
                      <span className="creator-topic-pill grade-pill">
                        Hạng {creator.stats.topGrade}
                      </span>
                    )}
                  </div>
                )}

                {hasViewerAffinity && affinity && (
                  <div className="creator-affinity-banner">
                    <Sparkles size={14} aria-hidden="true" />
                    <span>
                      Đã xem {affinity.watchedCount}/{creator.stats.videoCount}
                      {affinity.likedCount > 0 ? ` · ❤️ ${affinity.likedCount}` : ""}
                      {affinity.savedCount > 0 ? ` · 🔖 ${affinity.savedCount}` : ""}
                      {affinity.longTermScore !== null
                        ? ` · Gu dài hạn ${formatSignedScore(affinity.longTermScore)}`
                        : affinity.sessionScore !== null
                          ? ` · Mood phiên ${formatSignedScore(affinity.sessionScore)}`
                          : ""}
                    </span>
                  </div>
                )}
              </section>

              <div className="creator-controls-bar">
                <div className="creator-format-tabs" role="tablist" aria-label="Loại bài đăng">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={!formatFilter}
                    className={!formatFilter ? "active" : ""}
                    onClick={() => setFormatFilter(undefined)}
                  >
                    <Grid3X3 size={15} />
                    <span>Tất cả ({creator.stats.videoCount})</span>
                  </button>
                  {hasMixedFormats && (
                    <>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={formatFilter === "video"}
                        className={formatFilter === "video" ? "active" : ""}
                        onClick={() => setFormatFilter("video")}
                      >
                        <Film size={15} />
                        <span>Video ({creator.stats.pureVideoCount})</span>
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={formatFilter === "photo"}
                        className={formatFilter === "photo" ? "active" : ""}
                        onClick={() => setFormatFilter("photo")}
                      >
                        <ImageIcon size={15} />
                        <span>Ảnh ({creator.stats.photoCount})</span>
                      </button>
                    </>
                  )}
                </div>

                <div className="creator-sort-pills" role="group" aria-label="Sắp xếp bài đăng">
                  {(["newest", "popular", "recommended"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      className={sort === mode ? "active" : ""}
                      onClick={() => setSort(mode)}
                    >
                      {CREATOR_SORT_LABELS[mode]}
                    </button>
                  ))}
                </div>
              </div>

              {items.length === 0 ? (
                <div className="creator-empty-grid">
                  <p>Không có bài đăng nào ở mục này.</p>
                </div>
              ) : (
                <div className="creator-grid" role="list">
                  {items.map((item, idx) => {
                    const thumb = item.posterUrl ?? item.slides[0]?.imageUrl ?? null;
                    const isLiked = likedSet.has(item.key);
                    const isSaved = savedSet.has(item.key);
                    const isCarousel = item.slideCount > 1;
                    const isLive = item.hasLivePhoto;
                    const statText =
                      item.views !== null && item.views > 0
                        ? formatCompactCount(item.views)
                        : item.likes !== null
                          ? formatCompactCount(item.likes)
                          : null;
                    const statIsViews = item.views !== null && item.views > 0;

                    return (
                      <button
                        key={item.key}
                        type="button"
                        role="listitem"
                        className="creator-tile"
                        onClick={() => setPlayingIndex(idx)}
                        aria-label={`Xem ${item.title}`}
                      >
                        {thumb ? (
                          <img src={thumb} alt="" loading="lazy" decoding="async" />
                        ) : (
                          <div className="creator-tile-fallback">
                            <span>{item.title}</span>
                          </div>
                        )}

                        <div className="creator-tile-top">
                          <div className="creator-tile-marks">
                            {isLiked && (
                              <span className="tile-mark liked" aria-label="Đã thích">
                                <Heart size={10} fill="currentColor" />
                              </span>
                            )}
                            {isSaved && (
                              <span className="tile-mark saved" aria-label="Đã lưu">
                                <Bookmark size={10} fill="currentColor" />
                              </span>
                            )}
                          </div>
                          {isLive ? (
                            <span className="tile-badge live">
                              <CircleDot size={10} /> LIVE
                            </span>
                          ) : isCarousel ? (
                            <span className="tile-badge">
                              <Images size={10} /> {item.slideCount}
                            </span>
                          ) : item.qualityGrade === "A" ? (
                            <span className="tile-badge grade-a">A</span>
                          ) : null}
                        </div>

                        <div className="creator-tile-bottom">
                          {statText && (
                            <span className="tile-metric">
                              {statIsViews ? (
                                <Play size={11} fill="currentColor" />
                              ) : (
                                <Heart size={11} />
                              )}
                              {statText}
                            </span>
                          )}
                          {item.durationSec !== null && item.durationSec > 0 && (
                            <span className="tile-duration">
                              {formatPlaybackTime(item.durationSec)}
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              <p className="creator-swipe-back-note">
                Vuốt sang phải hoặc nhấn ← để quay lại video đang xem
              </p>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
