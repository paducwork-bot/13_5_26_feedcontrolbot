export interface ScrubberRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SeekableRangesLike {
  readonly length: number;
  end(index: number): number;
}

export interface SeekableMediaLike {
  readonly duration: number;
  readonly seekable?: SeekableRangesLike | null;
}

export function clampSeekTime(seconds: number, duration: number): number {
  if (!Number.isFinite(seconds) || !Number.isFinite(duration) || duration <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(duration, seconds));
}

/**
 * Resolves the safe seekable duration for a video element, accounting for
 * native HLS manifests where `duration` may momentarily be NaN/Infinity or
 * exceed `seekable.end` by a fraction of a second.
 */
export function resolveSeekableDuration(
  media: SeekableMediaLike | null | undefined,
  playbackDuration?: number | null,
  metadataDuration?: number | null,
): number {
  const mediaDuration =
    media && Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;

  let seekableEnd = 0;
  if (media?.seekable) {
    try {
      const len = media.seekable.length;
      if (len > 0) {
        const end = media.seekable.end(len - 1);
        if (Number.isFinite(end) && end > 0) {
          seekableEnd = end;
        }
      }
    } catch {
      // Ignore IndexSizeError if seekable ranges mutate mid-read
    }
  }

  if (mediaDuration > 0 && seekableEnd > 0) {
    if (seekableEnd < mediaDuration && mediaDuration - seekableEnd <= 1.5) {
      return seekableEnd;
    }
    return mediaDuration;
  }
  if (mediaDuration > 0) return mediaDuration;
  if (seekableEnd > 0) return seekableEnd;
  if (playbackDuration && Number.isFinite(playbackDuration) && playbackDuration > 0) {
    return playbackDuration;
  }
  if (metadataDuration && Number.isFinite(metadataDuration) && metadataDuration > 0) {
    return metadataDuration;
  }
  return 0;
}

/**
 * Maps a viewport pointer/touch coordinate onto a playback timestamp in seconds.
 * When the video card is CSS-rotated 90deg clockwise (mobile portrait landscape-fullscreen),
 * local left-to-right progress maps onto screen top-to-bottom (`clientY`).
 */
export function resolveScrubberTimeFromPoint(input: {
  clientX: number;
  clientY: number;
  rect: ScrubberRect;
  duration: number;
  rotated90?: boolean;
  fallbackSec?: number;
}): number {
  const { clientX, clientY, rect, duration, rotated90 = false, fallbackSec = 0 } = input;
  if (!Number.isFinite(duration) || duration <= 0) {
    return 0;
  }
  const span = rotated90 ? rect.height : rect.width;
  if (!Number.isFinite(span) || span <= 0) {
    return clampSeekTime(fallbackSec, duration);
  }
  const raw = rotated90 ? (clientY - rect.top) / span : (clientX - rect.left) / span;
  const ratio = Math.max(0, Math.min(1, raw));
  return clampSeekTime(Number((ratio * duration).toFixed(2)), duration);
}

export function resolveScrubberKeyboardTarget(input: {
  key: string;
  currentSec: number;
  duration: number;
  stepSec?: number;
  pageStepSec?: number;
}): number | null {
  const { key, currentSec, duration } = input;
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const step = input.stepSec ?? 5;
  const pageStep = input.pageStepSec ?? Math.max(10, Math.round(duration * 0.1));

  if (key === "ArrowLeft" || key === "ArrowDown") {
    return clampSeekTime(currentSec - step, duration);
  }
  if (key === "ArrowRight" || key === "ArrowUp") {
    return clampSeekTime(currentSec + step, duration);
  }
  if (key === "PageDown") {
    return clampSeekTime(currentSec - pageStep, duration);
  }
  if (key === "PageUp") {
    return clampSeekTime(currentSec + pageStep, duration);
  }
  if (key === "Home") {
    return 0;
  }
  if (key === "End") {
    return duration;
  }
  return null;
}

export function isPortraitRotatedLandscapeFullscreen(landscapeFullscreen: boolean): boolean {
  return (
    landscapeFullscreen &&
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(orientation: portrait)").matches
  );
}
