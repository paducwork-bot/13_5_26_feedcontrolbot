import {
  ArrowUpRight,
  Bookmark,
  CircleDot,
  Eye,
  Heart,
  Image as ImageIcon,
  Images,
  Music,
  Subtitles,
} from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import {
  MEDIA_KIND_LABELS,
  type Orientation,
  type WarehouseVideo,
} from "../../shared/contracts";
import { formatCompactCount, platformName, resolveVideoAspectRatio } from "../lib/format";
import type { SlidePreloadMode } from "../lib/preload";
import { MediaCarouselPlayer } from "./media-carousel-player";
import { VideoPlayer, type WatchTelemetryPayload } from "./video-player";

export function VideoCard({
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
  cleanView,
  onCleanViewChange,
  liked,
  onToggleLike,
  saved,
  onToggleSave,
  index,
  onDetails,
  onNext,
  onReady,
  onDispose,
  onWatchCommit,
}: {
  video: WarehouseVideo;
  active: boolean;
  preloadMode: SlidePreloadMode;
  muted: boolean;
  onMutedChange: (muted: boolean) => void;
  captionsEnabled: boolean;
  onCaptionsChange: (enabled: boolean) => void;
  playbackRate: number;
  onPlaybackRateChange: (rate: number) => void;
  autoNext: boolean;
  onAutoNextChange: (autoNext: boolean) => void;
  cleanView: boolean;
  onCleanViewChange: (value: boolean) => void;
  liked: boolean;
  onToggleLike: () => void;
  saved: boolean;
  onToggleSave: () => void;
  index: number;
  onDetails: () => void;
  onNext?: () => void;
  onReady?: () => void;
  onDispose?: () => void;
  onWatchCommit?: (payload: WatchTelemetryPayload) => void;
}) {
  const [retry, setRetry] = useState(0);
  const [landscapeFullscreen, setLandscapeFullscreen] = useState(false);
  const [intrinsicSize, setIntrinsicSize] = useState<{ width: number; height: number } | null>(
    null,
  );
  const card = useRef<HTMLElement>(null);
  const [progressTarget, setProgressTarget] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    setIntrinsicSize(null);
    setLandscapeFullscreen(false);
  }, [video.key]);

  useEffect(() => {
    if (!active) setLandscapeFullscreen(false);
  }, [active]);

  const handleIntrinsicSize = useCallback((width: number, height: number) => {
    setIntrinsicSize((prev) =>
      prev && prev.width === width && prev.height === height ? prev : { width, height },
    );
  }, []);

  const effectiveWidth = intrinsicSize?.width ?? video.width;
  const effectiveHeight = intrinsicSize?.height ?? video.height;
  const effectiveOrientation: Orientation =
    effectiveWidth && effectiveHeight
      ? effectiveWidth > effectiveHeight
        ? "landscape"
        : "portrait"
      : video.orientation;
  const videoAspect = resolveVideoAspectRatio(
    effectiveWidth,
    effectiveHeight,
    effectiveOrientation,
  );

  const toneClass = video.bigTopic ? `tone-${video.bigTopic}` : "tone-default";
  const gradeClass =
    video.qualityGrade === "A"
      ? "grade-a"
      : video.qualityGrade === "B"
        ? "grade-b"
        : "";

  const resolutionLabel =
    effectiveWidth && effectiveHeight ? `${Math.min(effectiveWidth, effectiveHeight)}p` : null;
  const isSlidePost = video.mediaKind !== "video" && video.slides.length > 0;
  const isLivePost =
    video.mediaKind === "live_photo" || video.mediaKind === "live_photo_carousel";

  return (
    <article
      ref={card}
      className={`video-card ${toneClass}`}
      style={{ "--video-aspect": String(videoAspect) } as CSSProperties}
      data-orientation={effectiveOrientation}
      data-media-kind={video.mediaKind}
      data-landscape-fullscreen={landscapeFullscreen}
      data-platform={video.platform}
      data-clean-view={cleanView}
      data-preload={preloadMode}
      aria-label={video.title}
    >
      <div className="player-frame">
        {preloadMode !== "none" ? (
          isSlidePost ? (
            <MediaCarouselPlayer
              key={`${video.key}-${retry}`}
              video={video}
              active={active}
              preloadMode={preloadMode}
              muted={muted}
              onMutedChange={onMutedChange}
              autoNext={autoNext}
              onAutoNextChange={onAutoNextChange}
              progressTarget={progressTarget}
              onNext={onNext}
              onReady={onReady}
              onDispose={onDispose}
              onWatchCommit={onWatchCommit}
              onIntrinsicSize={handleIntrinsicSize}
              cleanView={cleanView}
              onCleanViewChange={onCleanViewChange}
              getFullscreenTarget={() => card.current}
            />
          ) : (
            <VideoPlayer
              key={`${video.key}-${retry}`}
              video={video}
              active={active}
              preloadMode={preloadMode}
              muted={muted}
              onMutedChange={onMutedChange}
              captionsEnabled={captionsEnabled}
              onCaptionsChange={onCaptionsChange}
              playbackRate={playbackRate}
              onPlaybackRateChange={onPlaybackRateChange}
              autoNext={autoNext}
              onAutoNextChange={onAutoNextChange}
              progressTarget={progressTarget}
              onRetry={() => setRetry((value) => value + 1)}
              onNext={onNext}
              onReady={onReady}
              onDispose={onDispose}
              onWatchCommit={onWatchCommit}
              onIntrinsicSize={handleIntrinsicSize}
              effectiveOrientation={effectiveOrientation}
              landscapeFullscreen={landscapeFullscreen}
              onLandscapeFullscreenChange={setLandscapeFullscreen}
              cleanView={cleanView}
              onCleanViewChange={onCleanViewChange}
              getFullscreenTarget={() => card.current}
            />
          )
        ) : (
          <div className="player-placeholder">
            {(video.posterUrl || video.slides[0]?.imageUrl) && (
              <img
                className="placeholder-poster-img"
                src={video.posterUrl ?? video.slides[0]?.imageUrl ?? undefined}
                alt=""
                loading="lazy"
                aria-hidden="true"
              />
            )}
            <span className="poster-index" aria-hidden="true">
              {String(index + 1).padStart(2, "0")}
            </span>
            <span className="poster-kicker">
              RUB WAREHOUSE · {video.primaryTopicLabel ?? platformName(video.platform)}
              {isSlidePost ? ` · ${MEDIA_KIND_LABELS[video.mediaKind]}` : ""}
            </span>
            <h2>{video.title}</h2>
          </div>
        )}
      </div>

      <div className="video-caption">
        <div className="video-badges">
          <span className="meta-pill">{platformName(video.platform)}</span>
          {video.mediaKind === "photo_carousel" && (
            <span className="meta-pill format-photo">
              <Images size={11} /> Ảnh lướt · {video.slideCount} ảnh
            </span>
          )}
          {video.mediaKind === "photo" && (
            <span className="meta-pill format-photo">
              <ImageIcon size={11} /> Ảnh
            </span>
          )}
          {video.mediaKind === "live_photo_carousel" && (
            <span className="meta-pill format-live">
              <CircleDot size={11} /> Ảnh Live · {video.slideCount} slide
            </span>
          )}
          {video.mediaKind === "live_photo" && (
            <span className="meta-pill format-live">
              <CircleDot size={11} /> Ảnh Live
            </span>
          )}
          {video.audioUrl && isSlidePost && (
            <span className="meta-pill">
              <Music size={11} /> Nhạc nền
            </span>
          )}
          {video.qualityGrade && (
            <span className={`meta-pill ${gradeClass}`}>
              Hạng {video.qualityGrade}
              {video.selectionScore !== null ? ` · ${video.selectionScore.toFixed(1)}` : ""}
            </span>
          )}
          {video.views !== null && (
            <span className="meta-pill">
              <Eye size={11} /> {formatCompactCount(video.views)}
            </span>
          )}
          {video.likes !== null && (
            <span className="meta-pill">
              <Heart size={11} /> {formatCompactCount(video.likes)}
            </span>
          )}
          {video.subtitles.length > 0 && (
            <span className="meta-pill">
              <Subtitles size={11} /> {video.subtitles.length} phụ đề
            </span>
          )}
        </div>

        <div className="creator-row">
          {video.postUrl ? (
            <a className="creator-name" href={video.postUrl} target="_blank" rel="noreferrer">
              @{video.creator} <ArrowUpRight size={14} />
            </a>
          ) : (
            <span className="creator-name">@{video.creator}</span>
          )}
          <div className="creator-actions">
            <button
              type="button"
              className={`like-chip ${liked ? "liked" : ""}`}
              aria-pressed={liked}
              aria-label={liked ? "Bỏ thích video" : "Thích video"}
              onClick={onToggleLike}
            >
              <Heart size={13} fill={liked ? "currentColor" : "none"} />
              {liked ? "Đã thích" : "Thích"}
            </button>
            <button
              type="button"
              className={`save-chip ${saved ? "saved" : ""}`}
              aria-pressed={saved}
              aria-label={saved ? "Bỏ lưu video" : "Lưu video"}
              onClick={onToggleSave}
            >
              <Bookmark size={13} fill={saved ? "currentColor" : "none"} />
              {saved ? "Đã lưu" : "Lưu"}
            </button>
          </div>
        </div>

        <button
          type="button"
          className="caption-details"
          onClick={onDetails}
          aria-label="Xem tóm tắt và bản chép lời video"
        >
          <span>{video.title}</span>
          <b>chi tiết</b>
        </button>

        {video.summaryVi && video.summaryVi !== video.title && (
          <p className="video-summary-preview">{video.summaryVi}</p>
        )}

        <div className="video-tags">
          {video.primaryTopicLabel ? `#${video.primaryTopicLabel.replace(/\s+/g, "")} ` : ""}
          #{video.platform} #warehouse
        </div>

        <p className="warehouse-notice">
          {isSlidePost ? (
            <>
              Hiển thị trực tiếp từ kho cục bộ · {MEDIA_KIND_LABELS[video.mediaKind]}
              {video.slideCount > 1 ? ` (${video.slideCount} slide)` : ""}
              {isLivePost ? " · Live Photo" : ""}
              {resolutionLabel ? ` · ${resolutionLabel}` : ""}
            </>
          ) : (
            <>
              Phát trực tiếp từ kho cục bộ
              {resolutionLabel ? ` · ${resolutionLabel}` : ""}
              {video.videoCodec ? ` · ${video.videoCodec.toUpperCase()}` : ""}
            </>
          )}
        </p>
      </div>

      <div className="playback-seek-slot" ref={setProgressTarget} />

      {cleanView && (
        <div className="clean-source">
          <button type="button" onClick={onDetails}>
            Chi tiết video
          </button>
          {video.postUrl && (
            <a href={video.postUrl} target="_blank" rel="noreferrer">
              Nguồn {platformName(video.platform)}
            </a>
          )}
        </div>
      )}
    </article>
  );
}
