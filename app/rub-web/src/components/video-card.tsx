import {
  ArrowUpRight,
  Bookmark,
  CircleDot,
  Eye,
  FileText,
  GraduationCap,
  Heart,
  Image as ImageIcon,
  Images,
  Music,
  Subtitles,
} from "lucide-react";
import { type CSSProperties, lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  type ExerciseAttemptResponse,
  MEDIA_KIND_LABELS,
  type Orientation,
  type SystemVolumeSource,
  type WarehouseVideo,
} from "../../shared/contracts";
import {
  formatCompactCount,
  getInitials,
  platformName,
  resolveVideoAspectRatio,
} from "../lib/format";
import { resolveFullscreenTargetElement } from "../lib/feed-scroller";
import type { SlidePreloadMode } from "../lib/preload";
import { shouldHideMobileVideoCaption } from "../lib/subtitle-position";
import { useSubtitleSettings } from "../lib/subtitle-settings-context";
import type { HardwareVolumeChangeEvent } from "../lib/use-system-volume";
import { resolvePosterImageUrl } from "../lib/video-accelerator";
const MediaCarouselPlayer = lazy(() =>
  import("./media-carousel-player").then((mod) => ({ default: mod.MediaCarouselPlayer })),
);
import {
  type SlideNavigationTracker,
  VideoPlayer,
  type WatchTelemetryPayload,
} from "./video-player";

export function VideoCard({
  video,
  active,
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
  cleanView,
  onCleanViewChange,
  liked,
  onToggleLike,
  saved,
  onToggleSave,
  index,
  onDetails,
  onOpenCreator,
  onExternalOpen,
  onPrev,
  onNext,
  onReady,
  onPlayableChange,
  onBufferHealthChange,
  onDispose,
  preloadDemandTick = 0,
  onWatchCommit,
  navigationTracker,
  getFullscreenTarget,
  midVideoEnabled = false,
  onMidVideoExerciseResult,
  onMuteMidVideoForSession,
}: {
  video: WarehouseVideo;
  active: boolean;
  preloadMode: SlidePreloadMode;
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
  cleanView: boolean;
  onCleanViewChange: (value: boolean) => void;
  liked: boolean;
  onToggleLike: () => void;
  saved: boolean;
  onToggleSave: () => void;
  index: number;
  onDetails: () => void;
  onOpenCreator?: (video: WarehouseVideo) => void;
  onExternalOpen?: (video: WarehouseVideo) => void;
  onPrev?: () => void;
  onNext?: () => void;
  onReady?: () => void;
  onPlayableChange?: (playable: boolean) => void;
  onBufferHealthChange?: (healthy: boolean, buffering: boolean, primeNextHls: boolean) => void;
  onDispose?: () => void;
  preloadDemandTick?: number;
  onWatchCommit?: (payload: WatchTelemetryPayload) => void;
  navigationTracker?: SlideNavigationTracker;
  getFullscreenTarget?: () => HTMLElement | null;
  midVideoEnabled?: boolean;
  onMidVideoExerciseResult?: (res: ExerciseAttemptResponse) => void;
  onMuteMidVideoForSession?: () => void;
}) {
  const [retry, setRetry] = useState(0);
  const [landscapeFullscreen, setLandscapeFullscreen] = useState(false);
  const [avatarImgFailed, setAvatarImgFailed] = useState(false);
  const [intrinsicSize, setIntrinsicSize] = useState<{ width: number; height: number } | null>(
    null,
  );
  const card = useRef<HTMLElement>(null);
  const [progressTarget, setProgressTarget] = useState<HTMLDivElement | null>(null);
  const { settings: subtitleSettings } = useSubtitleSettings();

  useEffect(() => {
    setIntrinsicSize(null);
    setLandscapeFullscreen(false);
    setAvatarImgFailed(false);
  }, [video.key]);

  useEffect(() => {
    if (!active) setLandscapeFullscreen(false);
  }, [active]);

  const handleIntrinsicSize = useCallback((width: number, height: number) => {
    setIntrinsicSize((prev) =>
      prev && prev.width === width && prev.height === height ? prev : { width, height },
    );
  }, []);

  const resolveFullscreenTarget = useCallback(
    () => resolveFullscreenTargetElement(getFullscreenTarget?.(), card.current),
    [getFullscreenTarget],
  );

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
  const subtitlesVisible = shouldHideMobileVideoCaption({
    isSlidePost,
    subtitleCount: video.subtitles.length,
    enableVideoLearning: subtitleSettings.enableVideoLearning,
    showOriginal: subtitleSettings.videoShowOriginal,
    showPronunciation: subtitleSettings.videoShowPronunciation,
    showTranslation: subtitleSettings.videoShowTranslation,
  });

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
      data-subtitles-visible={subtitlesVisible}
      data-preload={preloadMode}
      aria-label={video.title}
    >
      <div className="player-frame">
        {preloadMode !== "none" ? (
          isSlidePost ? (
            <Suspense fallback={<div className="player-placeholder" />}>
              <MediaCarouselPlayer
                key={`${video.key}-${retry}`}
                video={video}
                active={active}
                slideIndex={index}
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
                autoNext={autoNext}
                onAutoNextChange={onAutoNextChange}
                progressTarget={progressTarget}
                onPrev={onPrev}
                onNext={onNext}
                onReady={onReady}
                onPlayableChange={onPlayableChange}
                onDispose={onDispose}
                onWatchCommit={onWatchCommit}
                navigationTracker={navigationTracker}
                onIntrinsicSize={handleIntrinsicSize}
                cleanView={cleanView}
                onCleanViewChange={onCleanViewChange}
                onDetails={onDetails}
                onOpenCreator={onOpenCreator ? () => onOpenCreator(video) : undefined}
                getFullscreenTarget={resolveFullscreenTarget}
              />
            </Suspense>
          ) : (
            <VideoPlayer
              key={`${video.key}-${retry}`}
              video={video}
              active={active}
              slideIndex={index}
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
              progressTarget={progressTarget}
              onRetry={() => setRetry((value) => value + 1)}
              onPrev={onPrev}
              onNext={onNext}
              onReady={onReady}
              onPlayableChange={onPlayableChange}
              onBufferHealthChange={onBufferHealthChange}
              onDispose={onDispose}
              preloadDemandTick={preloadDemandTick}
              onWatchCommit={onWatchCommit}
              navigationTracker={navigationTracker}
              onIntrinsicSize={handleIntrinsicSize}
              effectiveOrientation={effectiveOrientation}
              landscapeFullscreen={landscapeFullscreen}
              onLandscapeFullscreenChange={setLandscapeFullscreen}
              cleanView={cleanView}
              onCleanViewChange={onCleanViewChange}
              onDetails={onDetails}
              onOpenCreator={onOpenCreator ? () => onOpenCreator(video) : undefined}
              getFullscreenTarget={resolveFullscreenTarget}
              midVideoEnabled={midVideoEnabled}
              onMidVideoExerciseResult={onMidVideoExerciseResult}
              onMuteMidVideoForSession={onMuteMidVideoForSession}
            />
          )
        ) : (
          <div className="player-placeholder">
            {(resolvePosterImageUrl(video) || video.slides[0]?.imageUrl) && (
              <img
                className="placeholder-poster-img"
                src={resolvePosterImageUrl(video) ?? video.slides[0]?.imageUrl ?? undefined}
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
          {video.learningBadge && (
            <span
              className={`meta-pill learning-badge-pill arch-${video.learningBadge.archetype}`}
              title={`Học ngôn ngữ · ${video.learningBadge.badgeVi}`}
            >
              <GraduationCap size={11} /> {video.learningBadge.badgeVi}
            </span>
          )}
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
          {video.subtitles.length > 0 && (
            <span className="meta-pill">
              <Subtitles size={11} /> {video.subtitles.length} phụ đề
            </span>
          )}
        </div>

        <div className="creator-row">
          <div className="creator-identity">
            {onOpenCreator ? (
              <button
                type="button"
                className="creator-name creator-name-btn"
                onPointerDown={(event) => event.stopPropagation()}
                onTouchStart={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenCreator(video);
                }}
                aria-label={`Xem trang kênh @${video.creator}`}
              >
                <span>@{video.creator}</span>
              </button>
            ) : (
              <span className="creator-name">@{video.creator}</span>
            )}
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

      <aside
        className="douyin-action-rail"
        aria-label="Tương tác video"
        onPointerDown={(event) => event.stopPropagation()}
        onTouchStart={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        {onOpenCreator && (
          <button
            type="button"
            className="rail-avatar-btn"
            onClick={() => onOpenCreator(video)}
            aria-label={`Mở hồ sơ kênh @${video.creator}`}
            title={`Mở hồ sơ kênh @${video.creator}`}
          >
            {!avatarImgFailed && (resolvePosterImageUrl(video) || video.slides[0]?.imageUrl) ? (
              <img
                className="rail-avatar-img"
                src={resolvePosterImageUrl(video) ?? video.slides[0]?.imageUrl ?? undefined}
                alt=""
                loading="lazy"
                decoding="async"
                onError={() => setAvatarImgFailed(true)}
              />
            ) : (
              <span className="rail-avatar-initials" aria-hidden="true">
                {getInitials(video.creator)}
              </span>
            )}
            <span className={`rail-avatar-badge plat-${video.platform}`} aria-hidden="true">
              +
            </span>
          </button>
        )}

        <button
          type="button"
          className={`rail-action-btn rail-like ${liked ? "is-active" : ""}`}
          aria-pressed={liked}
          aria-label={liked ? "Bỏ thích video" : "Thích video"}
          title={liked ? "Bỏ thích (Phím L)" : "Thích (Phím L)"}
          onClick={onToggleLike}
        >
          <span className="rail-icon-wrap">
            <Heart size={27} fill={liked ? "currentColor" : "none"} strokeWidth={2.1} />
          </span>
          <span className="rail-count">
            {video.likes !== null
              ? formatCompactCount(video.likes + (liked ? 1 : 0))
              : liked
                ? "Đã thích"
                : "Thích"}
          </span>
        </button>

        <button
          type="button"
          className={`rail-action-btn rail-save ${saved ? "is-active" : ""}`}
          aria-pressed={saved}
          aria-label={saved ? "Bỏ lưu video" : "Lưu video"}
          title={saved ? "Bỏ lưu (Phím S)" : "Lưu video (Phím S)"}
          onClick={onToggleSave}
        >
          <span className="rail-icon-wrap">
            <Bookmark size={25} fill={saved ? "currentColor" : "none"} strokeWidth={2.1} />
          </span>
          <span className="rail-count">
            {video.saves !== null
              ? formatCompactCount(video.saves + (saved ? 1 : 0))
              : saved
                ? "Đã lưu"
                : "Lưu"}
          </span>
        </button>

        <button
          type="button"
          className="rail-action-btn rail-details"
          aria-label="Xem tóm tắt và bản chép lời video"
          title="Chi tiết & bản chép lời (Phím I)"
          onClick={onDetails}
        >
          <span className="rail-icon-wrap">
            <FileText size={23} strokeWidth={2} />
          </span>
          <span className="rail-count">Chi tiết</span>
        </button>

        {video.postUrl && (
          <a
            className="rail-action-btn rail-external"
            href={video.postUrl}
            target="_blank"
            rel="noreferrer"
            aria-label={`Mở bài đăng gốc trên ${platformName(video.platform)}`}
            title={`Mở nguồn trên ${platformName(video.platform)}`}
            onClick={() => onExternalOpen?.(video)}
          >
            <span className="rail-icon-wrap">
              <ArrowUpRight size={22} strokeWidth={2.1} />
            </span>
            <span className="rail-count">Nguồn</span>
          </a>
        )}
      </aside>

      <div className="playback-seek-slot" ref={setProgressTarget} />

      {cleanView && (
        <div className="clean-source">
          <button type="button" onClick={() => onCleanViewChange(false)}>
            Hiện giao diện
          </button>
          <button type="button" onClick={onDetails}>
            Chi tiết video
          </button>
          {video.postUrl && (
            <a
              href={video.postUrl}
              target="_blank"
              rel="noreferrer"
              onClick={() => onExternalOpen?.(video)}
            >
              Nguồn {platformName(video.platform)}
            </a>
          )}
        </div>
      )}
    </article>
  );
}
