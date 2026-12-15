import {
  ArrowUpRight,
  BookOpen,
  Check,
  CircleDot,
  Copy,
  Download,
  FileText,
  Music,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  MEDIA_KIND_LABELS,
  type VideoDetails,
  type WarehouseVideo,
} from "../../shared/contracts";
import { api } from "../lib/api";
import { formatCompactCount, formatPlaybackTime, platformName } from "../lib/format";

export function VideoDetailsDialog({
  video,
  onClose,
  onOpenCreator,
}: {
  video: WarehouseVideo;
  onClose: () => void;
  onOpenCreator?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [details, setDetails] = useState<VideoDetails | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    api
      .videoDetails(video.platform, video.postId, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setDetails(data);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Không tải được chi tiết video.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [video.platform, video.postId]);

  const copyTranscript = async () => {
    if (!details?.transcript) return;
    try {
      await navigator.clipboard.writeText(details.transcript);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard may be unavailable outside secure context
    }
  };

  return (
    <dialog
      ref={dialog}
      className="learning-dialog"
      onCancel={onClose}
      aria-labelledby="notes-title"
    >
      <header>
        <h2 id="notes-title">
          <BookOpen size={19} /> Chi tiết kho video
        </h2>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Đóng chi tiết">
          <X size={19} />
        </button>
      </header>

      <div className="notes-scroll">
        <div className="notes-content">
          <span className="eyebrow">
            {onOpenCreator ? (
              <button
                type="button"
                className="eyebrow-creator-btn"
                onClick={onOpenCreator}
                aria-label={`Mở hồ sơ kênh @${video.creator}`}
              >
                @{video.creator}
              </button>
            ) : (
              `@${video.creator}`
            )}{" "}
            · {platformName(video.platform)}
            {video.primaryTopicLabel ? ` · ${video.primaryTopicLabel}` : ""}
          </span>
          <h3>{video.title}</h3>

          <div className="metrics-grid">
            <div className="metric-box">
              <strong>{formatCompactCount(video.views)}</strong>
              <span>Lượt xem</span>
            </div>
            <div className="metric-box">
              <strong>{formatCompactCount(video.likes)}</strong>
              <span>Lượt thích</span>
            </div>
            <div className="metric-box">
              <strong>{formatCompactCount(video.saves)}</strong>
              <span>Lượt lưu</span>
            </div>
            {video.mediaKind === "video" ? (
              <div className="metric-box">
                <strong>
                  {video.durationSec !== null ? formatPlaybackTime(video.durationSec) : "—"}
                </strong>
                <span>Thời lượng</span>
              </div>
            ) : (
              <div className="metric-box">
                <strong>
                  {video.slideCount} {video.hasLivePhoto ? "slide" : "ảnh"}
                </strong>
                <span>{MEDIA_KIND_LABELS[video.mediaKind]}</span>
              </div>
            )}
            {video.qualityGrade && (
              <div className="metric-box">
                <strong>
                  {video.qualityGrade}
                  {video.qualityScore !== null ? ` (${Math.round(video.qualityScore)})` : ""}
                </strong>
                <span>Chất lượng AI</span>
              </div>
            )}
            {video.width && video.height && (
              <div className="metric-box">
                <strong>
                  {video.width}×{video.height}
                </strong>
                <span>Độ phân giải</span>
              </div>
            )}
          </div>

          {loading ? (
            <div className="detail-loading" role="status">
              <span className="loading-mark" />
              <span>Đang đọc hồ sơ phân tích & bản chép lời từ kho…</span>
            </div>
          ) : error ? (
            <p role="alert">{error}</p>
          ) : (
            details && (
              <>
                {details.summaryVi && (
                  <section className="takeaway">
                    <h4>Tóm tắt nội dung (AI)</h4>
                    <p>{details.summaryVi}</p>
                  </section>
                )}

                {details.contentStructure &&
                  (details.contentStructure.hook ||
                    details.contentStructure.development ||
                    details.contentStructure.close) && (
                    <section className="detail-section">
                      <h4>Cấu trúc video</h4>
                      <div className="structure-list">
                        {details.contentStructure.hook && (
                          <div className="structure-row">
                            <strong>Mở đầu (Hook)</strong>
                            {details.contentStructure.hook}
                          </div>
                        )}
                        {details.contentStructure.development && (
                          <div className="structure-row">
                            <strong>Triển khai</strong>
                            {details.contentStructure.development}
                          </div>
                        )}
                        {details.contentStructure.close && (
                          <div className="structure-row">
                            <strong>Kết luận</strong>
                            {details.contentStructure.close}
                          </div>
                        )}
                      </div>
                    </section>
                  )}

                {details.qualityReasoningVi && (
                  <section className="detail-section">
                    <h4>Nhận xét đánh giá</h4>
                    <p>{details.qualityReasoningVi}</p>
                  </section>
                )}

                {details.cautions.length > 0 && (
                  <section className="detail-section">
                    <h4>Lưu ý</h4>
                    <ul className="caution-list">
                      {details.cautions.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </section>
                )}

                {details.caption && details.caption !== video.title && (
                  <section className="detail-section">
                    <h4>Mô tả gốc</h4>
                    <p>{details.caption}</p>
                  </section>
                )}

                {details.transcript && (
                  <section className="detail-section">
                    <div className="transcript-header">
                      <h4>
                        <FileText size={13} style={{ verticalAlign: "-2px", marginRight: 5 }} />
                        {details.lyricsStatus === "verified"
                          ? "Lời bài hát (đã xác minh)"
                          : "Bản chép lời (Transcript)"}
                      </h4>
                      <button
                        type="button"
                        className="secondary-button"
                        style={{ padding: "5px 10px", fontSize: 12 }}
                        onClick={() => void copyTranscript()}
                      >
                        {copied ? <Check size={14} /> : <Copy size={14} />}
                        {copied ? "Đã chép" : "Sao chép"}
                      </button>
                    </div>
                    {details.songTitle && (
                      <p style={{ margin: "0 0 8px", fontSize: 13, opacity: 0.85 }}>
                        🎵 {details.songTitle}
                        {details.songArtist ? ` — ${details.songArtist}` : ""}
                      </p>
                    )}
                    <div className="transcript-box">{details.transcript}</div>
                  </section>
                )}
              </>
            )
          )}

          {video.slides.length > 0 && (
            <section className="detail-section">
              <h4>
                Bộ sưu tập ({video.slides.length} {video.hasLivePhoto ? "slide" : "ảnh"})
              </h4>
              <div className="detail-slides-grid">
                {video.slides.map((slide) => (
                  <div className="detail-slide-card" key={slide.index}>
                    <div className="detail-slide-thumb">
                      {slide.imageUrl ? (
                        <img
                          src={slide.imageUrl}
                          alt={`Slide ${slide.index + 1}`}
                          loading="lazy"
                        />
                      ) : (
                        <span className="detail-slide-fallback">Slide {slide.index + 1}</span>
                      )}
                      <span className="detail-slide-index">#{slide.index + 1}</span>
                      {slide.videoUrl && (
                        <span className="detail-slide-live">
                          <CircleDot size={10} /> LIVE
                        </span>
                      )}
                    </div>
                    <div className="detail-slide-links">
                      {slide.imageUrl && (
                        <a
                          href={slide.imageUrl}
                          download={`${video.platform}_${video.postId}_slide_${slide.index + 1}.jpg`}
                        >
                          Ảnh
                        </a>
                      )}
                      {slide.videoUrl && (
                        <a
                          href={slide.videoUrl}
                          download={`${video.platform}_${video.postId}_live_${slide.index + 1}.mp4`}
                        >
                          Clip Live
                        </a>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          <div className="detail-actions">
            {video.videoUrl && (
              <a
                className="secondary-button"
                href={video.videoUrl}
                download={`${video.platform}_${video.postId}.mp4`}
              >
                <Download size={15} /> Tải tệp MP4
              </a>
            )}
            {!video.videoUrl && video.slides[0]?.imageUrl && (
              <a
                className="secondary-button"
                href={video.slides[0].imageUrl}
                download={`${video.platform}_${video.postId}_01.jpg`}
              >
                <Download size={15} /> Tải ảnh gốc
              </a>
            )}
            {video.audioUrl && (
              <a className="secondary-button" href={video.audioUrl} download>
                <Music size={15} /> Tải nhạc nền
              </a>
            )}
            {video.postUrl && (
              <a
                className="secondary-button"
                href={video.postUrl}
                target="_blank"
                rel="noreferrer"
              >
                Mở trên {platformName(video.platform)} <ArrowUpRight size={15} />
              </a>
            )}
          </div>
        </div>
      </div>
    </dialog>
  );
}
