import {
  Captions,
  ChevronRight,
  CircleDot,
  Eye,
  EyeOff,
  FastForward,
  FileText,
  Gauge,
  Images,
  List,
  Maximize,
  Minimize,
  SlidersHorizontal,
  Sparkles,
  UserRound,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { VideoQualityMode } from "../lib/video-accelerator";

const PLAYBACK_RATE_OPTIONS = [0.75, 1, 1.25, 1.5, 2] as const;

const QUALITY_OPTIONS: ReadonlyArray<{ mode: VideoQualityMode; label: string }> = [
  { mode: "auto", label: "Tự động" },
  { mode: "1440p", label: "2K (1440p)" },
  { mode: "1080p", label: "1080p" },
  { mode: "540p", label: "540p" },
  { mode: "original", label: "Bản gốc" },
];

export interface MobilePlaybackSheetProps {
  open: boolean;
  onClose: () => void;
  creatorName?: string;
  cleanView: boolean;
  onCleanViewChange: (value: boolean) => void;
  autoNext: boolean;
  onAutoNextChange: (value: boolean) => void;
  hasAudio?: boolean;
  muted: boolean;
  audioDisabled?: boolean;
  onToggleMute: () => void;
  canFullscreen: boolean;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  // Video playback controls
  playbackRate?: number;
  playbackReady?: boolean;
  onSelectPlaybackRate?: (rate: number) => void;
  hasHls?: boolean;
  qualityMode?: VideoQualityMode;
  activeUseHls?: boolean;
  hlsActiveHeight?: number | null;
  onSelectQualityMode?: (mode: VideoQualityMode) => void;
  // Subtitle controls
  hasSubtitles?: boolean;
  subtitlesOn?: boolean;
  subtitleTrackLabel?: string;
  subtitleTrackIndex?: number;
  subtitleTrackCount?: number;
  showSubtitleList?: boolean;
  subtitleListOpen?: boolean;
  onToggleSubtitles?: () => void;
  onCycleSubtitleTrack?: () => void;
  onToggleSubtitleList?: () => void;
  onOpenSubtitleSettings?: () => void;
  // Carousel / Live Photo controls
  isCarousel?: boolean;
  autoSlide?: boolean;
  onAutoSlideChange?: (value: boolean) => void;
  hasLivePhoto?: boolean;
  liveMotionEnabled?: boolean;
  onLiveMotionChange?: (value: boolean) => void;
  // Extra actions
  onOpenDetails?: () => void;
  onOpenCreator?: () => void;
  /** Render inline without createPortal (used in SSR/unit tests). */
  disablePortal?: boolean;
}

export function MobilePlaybackSheet({
  open,
  onClose,
  creatorName,
  cleanView,
  onCleanViewChange,
  autoNext,
  onAutoNextChange,
  hasAudio = true,
  muted,
  audioDisabled = false,
  onToggleMute,
  canFullscreen,
  isFullscreen,
  onToggleFullscreen,
  playbackRate,
  playbackReady = true,
  onSelectPlaybackRate,
  hasHls = false,
  qualityMode = "auto",
  activeUseHls = false,
  hlsActiveHeight = null,
  onSelectQualityMode,
  hasSubtitles = false,
  subtitlesOn = false,
  subtitleTrackLabel,
  subtitleTrackIndex = 0,
  subtitleTrackCount = 0,
  showSubtitleList = false,
  subtitleListOpen = false,
  onToggleSubtitles,
  onCycleSubtitleTrack,
  onToggleSubtitleList,
  onOpenSubtitleSettings,
  isCarousel = false,
  autoSlide = true,
  onAutoSlideChange,
  hasLivePhoto = false,
  liveMotionEnabled = true,
  onLiveMotionChange,
  onOpenDetails,
  onOpenCreator,
  disablePortal = false,
}: MobilePlaybackSheetProps) {
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [dragY, setDragY] = useState(0);
  const dragRef = useRef<{ pointerId: number | null; startY: number }>({
    pointerId: null,
    startY: 0,
  });
  const [portalTarget, setPortalTarget] = useState<Element | null>(() =>
    typeof document !== "undefined" ? document.fullscreenElement || document.body : null,
  );

  useEffect(() => {
    if (!open || disablePortal || typeof document === "undefined") return;
    const syncPortal = () => {
      setPortalTarget(document.fullscreenElement || document.body);
    };
    syncPortal();
    document.addEventListener("fullscreenchange", syncPortal);
    return () => document.removeEventListener("fullscreenchange", syncPortal);
  }, [disablePortal, open]);

  useEffect(() => {
    if (!open) {
      setDragY(0);
      dragRef.current.pointerId = null;
      return;
    }
    closeBtnRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  if (!open) return null;
  if (!disablePortal && (typeof document === "undefined" || !portalTarget)) return null;

  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button > 0) return;
    if ((event.target as HTMLElement | null)?.closest("button")) return;
    dragRef.current = { pointerId: event.pointerId, startY: event.clientY };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic event capture errors
    }
  };

  const handleHeaderPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current.pointerId !== event.pointerId) return;
    const dy = Math.max(0, event.clientY - dragRef.current.startY);
    setDragY(dy);
  };

  const handleHeaderPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current.pointerId !== event.pointerId) return;
    const dy = Math.max(0, event.clientY - dragRef.current.startY);
    dragRef.current.pointerId = null;
    if (dy >= 68) {
      setDragY(0);
      onClose();
      return;
    }
    setDragY(0);
  };

  const qualitySummary =
    qualityMode === "auto" && activeUseHls && hlsActiveHeight
      ? `Tự động · ${hlsActiveHeight}p`
      : qualityMode === "original"
        ? "Bản gốc"
        : qualityMode === "auto"
          ? "Tự động"
          : qualityMode === "1440p"
            ? "2K (1440p)"
            : qualityMode;

  const content = (
    <div
      className="mobile-sheet-backdrop"
      role="presentation"
      onPointerDown={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
      onTouchStart={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <section
        className={`mobile-playback-sheet ${dragY > 0 ? "is-dragging" : ""}`}
        style={
          dragY > 0
            ? ({ transform: `translate3d(0, ${dragY}px, 0)` } as CSSProperties)
            : undefined
        }
        role="dialog"
        aria-modal="true"
        aria-labelledby="mobile-playback-sheet-title"
      >
        <div
          className="mobile-sheet-handle-zone"
          onPointerDown={handleHeaderPointerDown}
          onPointerMove={handleHeaderPointerMove}
          onPointerUp={handleHeaderPointerUp}
          onPointerCancel={handleHeaderPointerUp}
        >
          <div className="mobile-sheet-grabber" aria-hidden="true" />
          <header className="mobile-sheet-header">
            <div className="mobile-sheet-title-wrap">
              <h2 id="mobile-playback-sheet-title">Cài đặt phát</h2>
              <p className="mobile-sheet-hint">
                {creatorName ? `@${creatorName} · ` : ""}
                {isCarousel
                  ? "Nhấn giữ bài đăng để mở nhanh"
                  : "Giữ giữa: cài đặt · Trái/phải: tua (trượt 1.5x–5x)"}
              </p>
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              className="mobile-sheet-close"
              aria-label="Đóng cài đặt phát"
              onClick={onClose}
            >
              <X size={18} />
            </button>
          </header>
        </div>

        <div className="mobile-sheet-scroll">
          <div className="mobile-sheet-tiles" role="group" aria-label="Tùy chọn nhanh">
            <button
              type="button"
              className={`mobile-sheet-tile ${cleanView ? "is-active" : ""}`}
              aria-pressed={cleanView}
              onClick={() => {
                onCleanViewChange(!cleanView);
                onClose();
              }}
            >
              <span className="mobile-sheet-tile-icon">
                {cleanView ? <Eye size={20} /> : <EyeOff size={20} />}
              </span>
              <span className="mobile-sheet-tile-label">
                {cleanView ? "Hiện giao diện" : "Xem sạch"}
              </span>
            </button>

            <button
              type="button"
              className={`mobile-sheet-tile ${autoNext ? "is-active" : ""}`}
              aria-pressed={autoNext}
              onClick={() => onAutoNextChange(!autoNext)}
            >
              <span className="mobile-sheet-tile-icon">
                <FastForward size={20} />
              </span>
              <span className="mobile-sheet-tile-label">Tự cuộn</span>
            </button>

            {hasAudio && (
              <button
                type="button"
                className={`mobile-sheet-tile ${!muted ? "is-active" : ""}`}
                aria-pressed={!muted}
                disabled={audioDisabled}
                onClick={onToggleMute}
              >
                <span className="mobile-sheet-tile-icon">
                  {muted ? <VolumeX size={20} /> : <Volume2 size={20} />}
                </span>
                <span className="mobile-sheet-tile-label">
                  {muted ? "Bật tiếng" : "Tắt tiếng"}
                </span>
              </button>
            )}

            {canFullscreen && (
              <button
                type="button"
                className={`mobile-sheet-tile ${isFullscreen ? "is-active" : ""}`}
                aria-pressed={isFullscreen}
                onClick={() => {
                  onClose();
                  onToggleFullscreen();
                }}
              >
                <span className="mobile-sheet-tile-icon">
                  {isFullscreen ? <Minimize size={20} /> : <Maximize size={20} />}
                </span>
                <span className="mobile-sheet-tile-label">
                  {isFullscreen ? "Thu nhỏ" : "Toàn màn hình"}
                </span>
              </button>
            )}

            {isCarousel && onAutoSlideChange && (
              <button
                type="button"
                className={`mobile-sheet-tile ${autoSlide ? "is-active" : ""}`}
                aria-pressed={autoSlide}
                onClick={() => onAutoSlideChange(!autoSlide)}
              >
                <span className="mobile-sheet-tile-icon">
                  <Images size={20} />
                </span>
                <span className="mobile-sheet-tile-label">Tự lướt ảnh</span>
              </button>
            )}

            {hasLivePhoto && onLiveMotionChange && (
              <button
                type="button"
                className={`mobile-sheet-tile ${liveMotionEnabled ? "is-active" : ""}`}
                aria-pressed={liveMotionEnabled}
                onClick={() => onLiveMotionChange(!liveMotionEnabled)}
              >
                <span className="mobile-sheet-tile-icon">
                  <CircleDot size={20} />
                </span>
                <span className="mobile-sheet-tile-label">Ảnh Live</span>
              </button>
            )}
          </div>

          {onSelectPlaybackRate && playbackRate !== undefined && (
            <section className="mobile-sheet-section" aria-label="Tốc độ phát">
              <div className="mobile-sheet-section-head">
                <span>
                  <Gauge size={14} aria-hidden="true" /> Tốc độ phát
                </span>
                <strong>{playbackRate}x</strong>
              </div>
              <div className="mobile-sheet-pills" role="group" aria-label="Chọn tốc độ phát">
                {PLAYBACK_RATE_OPTIONS.map((rate) => (
                  <button
                    key={rate}
                    type="button"
                    className={`mobile-sheet-pill ${playbackRate === rate ? "is-active" : ""}`}
                    aria-pressed={playbackRate === rate}
                    disabled={!playbackReady}
                    onClick={() => onSelectPlaybackRate(rate)}
                  >
                    {rate}x
                  </button>
                ))}
              </div>
            </section>
          )}

          {hasHls && onSelectQualityMode && (
            <section className="mobile-sheet-section" aria-label="Chất lượng video">
              <div className="mobile-sheet-section-head">
                <span>
                  <Sparkles size={14} aria-hidden="true" /> Chất lượng
                </span>
                <strong>{qualitySummary}</strong>
              </div>
              <div className="mobile-sheet-pills" role="group" aria-label="Chọn chất lượng video">
                {QUALITY_OPTIONS.map((opt) => (
                  <button
                    key={opt.mode}
                    type="button"
                    className={`mobile-sheet-pill ${qualityMode === opt.mode ? "is-active" : ""}`}
                    aria-pressed={qualityMode === opt.mode}
                    onClick={() => onSelectQualityMode(opt.mode)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </section>
          )}

          {hasSubtitles && (
            <section className="mobile-sheet-section" aria-label="Phụ đề & học ngôn ngữ">
              <div className="mobile-sheet-section-head">
                <span>
                  <Captions size={14} aria-hidden="true" /> Phụ đề học ngôn ngữ
                </span>
                {subtitleTrackLabel && <strong>{subtitleTrackLabel}</strong>}
              </div>
              <div className="mobile-sheet-list">
                {onToggleSubtitles && (
                  <button
                    type="button"
                    className="mobile-sheet-row"
                    aria-pressed={subtitlesOn}
                    onClick={onToggleSubtitles}
                  >
                    <span className="mobile-sheet-row-left">
                      <Captions size={17} aria-hidden="true" />
                      <span>Hiển thị phụ đề</span>
                    </span>
                    <span className={`mobile-sheet-badge ${subtitlesOn ? "is-on" : ""}`}>
                      {subtitlesOn ? "BẬT" : "TẮT"}
                    </span>
                  </button>
                )}

                {showSubtitleList && onToggleSubtitleList && (
                  <button
                    type="button"
                    className="mobile-sheet-row"
                    onClick={() => {
                      onClose();
                      onToggleSubtitleList();
                    }}
                  >
                    <span className="mobile-sheet-row-left">
                      <List size={17} aria-hidden="true" />
                      <span>{subtitleListOpen ? "Đóng danh sách phụ đề" : "Danh sách phụ đề"}</span>
                    </span>
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                )}

                {onOpenSubtitleSettings && (
                  <button
                    type="button"
                    className="mobile-sheet-row"
                    onClick={() => {
                      onClose();
                      onOpenSubtitleSettings();
                    }}
                  >
                    <span className="mobile-sheet-row-left">
                      <SlidersHorizontal size={17} aria-hidden="true" />
                      <span>Cài đặt phụ đề (Pinyin / Dịch / Cỡ chữ…)</span>
                    </span>
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                )}

                {subtitleTrackCount > 1 && onCycleSubtitleTrack && (
                  <button
                    type="button"
                    className="mobile-sheet-row"
                    onClick={onCycleSubtitleTrack}
                  >
                    <span className="mobile-sheet-row-left">
                      <Captions size={17} aria-hidden="true" />
                      <span>Đổi track phụ đề</span>
                    </span>
                    <span className="mobile-sheet-badge">
                      {subtitleTrackIndex + 1}/{subtitleTrackCount}
                    </span>
                  </button>
                )}
              </div>
            </section>
          )}

          {(onOpenCreator || onOpenDetails) && (
            <section className="mobile-sheet-section" aria-label="Thông tin bài đăng">
              <div className="mobile-sheet-list">
                {onOpenCreator && (
                  <button
                    type="button"
                    className="mobile-sheet-row"
                    onClick={() => {
                      onClose();
                      onOpenCreator();
                    }}
                  >
                    <span className="mobile-sheet-row-left">
                      <UserRound size={17} aria-hidden="true" />
                      <span>Xem hồ sơ kênh {creatorName ? `@${creatorName}` : ""}</span>
                    </span>
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                )}
                {onOpenDetails && (
                  <button
                    type="button"
                    className="mobile-sheet-row"
                    onClick={() => {
                      onClose();
                      onOpenDetails();
                    }}
                  >
                    <span className="mobile-sheet-row-left">
                      <FileText size={17} aria-hidden="true" />
                      <span>Chi tiết &amp; bản chép lời</span>
                    </span>
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                )}
              </div>
            </section>
          )}
        </div>
      </section>
    </div>
  );

  if (disablePortal || !portalTarget) return content;
  return createPortal(content, portalTarget);
}
