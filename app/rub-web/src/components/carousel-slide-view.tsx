import { useEffect, useRef, useState } from "react";
import type { MediaSlide } from "../../shared/contracts";

export function CarouselSlideView({
  slide,
  title,
  isCurrent,
  isNearby,
  active,
  liveMotionActive,
  muted,
  volume = 1,
  loopLive,
  onReady,
  onPlayableReady,
  onIntrinsicSize,
  onLiveProgress,
  onLiveEnded,
}: {
  slide: MediaSlide;
  title: string;
  isCurrent: boolean;
  isNearby: boolean;
  active: boolean;
  liveMotionActive: boolean;
  muted: boolean;
  volume?: number;
  loopLive: boolean;
  onReady?: () => void;
  onPlayableReady?: () => void;
  onIntrinsicSize?: (width: number, height: number) => void;
  onLiveProgress?: (ratio: number) => void;
  onLiveEnded?: () => void;
}) {
  const imgRef = useRef<HTMLImageElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [liveReady, setLiveReady] = useState(false);
  const [liveError, setLiveError] = useState(false);

  const hasLiveClip = Boolean(slide.videoUrl);
  const shouldMountVideo = hasLiveClip && isNearby;
  const shouldPlayVideo = hasLiveClip && isCurrent && active && liveMotionActive && !liveError;

  useEffect(() => {
    if (!isCurrent) return;
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      onIntrinsicSize?.(img.naturalWidth, img.naturalHeight);
      onReady?.();
      onPlayableReady?.();
    }
  }, [isCurrent, onIntrinsicSize, onPlayableReady, onReady, slide.imageUrl]);

  useEffect(() => {
    setLiveReady(false);
    setLiveError(false);
  }, [slide.videoUrl]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    return () => {
      el.pause();
      el.removeAttribute("src");
      el.load();
    };
  }, [shouldMountVideo, slide.videoUrl]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;

    if (!shouldPlayVideo) {
      el.pause();
      if (!isCurrent) {
        try {
          el.currentTime = 0;
        } catch {
          // Ignore seek errors before metadata loads
        }
      }
      return;
    }

    el.muted = muted;
    el.volume = Math.max(0, Math.min(1, volume));
    if (el.ended) {
      el.currentTime = 0;
    }
    void el.play().catch(() => {
      // Autoplay fallback: still photo remains cleanly visible
    });
  }, [isCurrent, muted, shouldPlayVideo, volume]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !shouldPlayVideo) return;
    el.muted = muted;
    el.volume = Math.max(0, Math.min(1, volume));
  }, [muted, shouldPlayVideo, volume]);

  const showLiveLayer = shouldPlayVideo && (liveReady || !slide.imageUrl);

  return (
    <div className="carousel-slide-item" data-slide-kind={slide.kind}>
      {slide.imageUrl && isNearby && (
        <img
          className="carousel-backdrop"
          src={slide.imageUrl}
          alt=""
          aria-hidden="true"
          decoding="async"
          draggable={false}
        />
      )}

      <div className="carousel-media-stage">
        {slide.imageUrl && isNearby && (
          <img
            ref={imgRef}
            className="carousel-photo"
            src={slide.imageUrl}
            alt={`${title} — slide ${slide.index + 1}`}
            decoding="async"
            loading={isCurrent ? "eager" : "lazy"}
            draggable={false}
            onLoad={(event) => {
              const img = event.currentTarget;
              if (isCurrent && img.naturalWidth > 0 && img.naturalHeight > 0) {
                onIntrinsicSize?.(img.naturalWidth, img.naturalHeight);
              }
              if (isCurrent) {
                onReady?.();
                onPlayableReady?.();
              }
            }}
            onError={() => {
              if (isCurrent) {
                onReady?.();
                onPlayableReady?.();
              }
            }}
          />
        )}

        {shouldMountVideo && slide.videoUrl && (
          <video
            ref={videoRef}
            className={`carousel-live-video ${showLiveLayer ? "is-visible" : ""}`}
            src={slide.videoUrl}
            poster={slide.imageUrl ?? undefined}
            playsInline
            preload={isCurrent ? "auto" : "metadata"}
            loop={loopLive}
            muted={!shouldPlayVideo || muted}
            onLoadedMetadata={(event) => {
              const el = event.currentTarget;
              if (isCurrent && !slide.imageUrl && el.videoWidth > 0 && el.videoHeight > 0) {
                onIntrinsicSize?.(el.videoWidth, el.videoHeight);
              }
              if (isCurrent) onReady?.();
            }}
            onCanPlay={() => {
              setLiveReady(true);
              if (isCurrent) {
                onReady?.();
                onPlayableReady?.();
              }
            }}
            onPlaying={() => {
              setLiveReady(true);
              if (isCurrent) {
                onReady?.();
                onPlayableReady?.();
              }
            }}
            onTimeUpdate={(event) => {
              if (!isCurrent || !shouldPlayVideo) return;
              const el = event.currentTarget;
              if (Number.isFinite(el.duration) && el.duration > 0) {
                onLiveProgress?.(Math.min(1, el.currentTime / el.duration));
              }
            }}
            onEnded={() => {
              if (isCurrent && shouldPlayVideo) {
                onLiveProgress?.(1);
                onLiveEnded?.();
              }
            }}
            onError={() => {
              setLiveError(true);
              if (isCurrent) {
                onReady?.();
                onPlayableReady?.();
              }
            }}
          />
        )}
      </div>
    </div>
  );
}
