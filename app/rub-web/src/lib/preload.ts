// Matches the server's nominal HLS segment duration. Playback itself keeps a
// larger buffer, so a slow request for the next segment need not stall viewing.
export const PREVIEW_SECONDS = 2;

export type SlidePreloadMode = "active" | "auto" | "metadata" | "none";

export interface PreloadWindowInput {
  index: number;
  active: number;
  settledActive: number;
  activeReady: boolean;
  activeBuffering?: boolean;
  primeNextHls?: boolean;
  /** Opt in to preparing a second consecutive HLS clip after +1 can play. */
  primeSecondHls?: boolean;
  secondPlayable?: boolean;
  /** Keep the player started at +2 when a forward swipe makes it +1. */
  retainNextHls?: boolean;
  next1Ready: boolean;
  /** True when the next video slide is already mounted and playable; preserves its buffer without extra fetches. */
  next1Playable?: boolean;
  /** The next video is already entering the viewport during a forward drag. */
  forceNextPreload?: boolean;
  saveData: boolean;
  /** Optional video-relative neighbor indices so exercise slides never starve video HLS preload. */
  prevVideoIndex?: number | null;
  nextVideoIndex?: number | null;
}

export interface VideoPlayableCheckInput {
  readyState: number;
  bufferedEnd: number;
  durationSec?: number | null;
  currentTime?: number;
  hasError?: boolean;
}

/**
 * Determines whether a preloaded `<video>` has decoded enough media to start playing
 * immediately. Used for decoder retention, never to restrict scrolling.
 * - `readyState >= 3` (HAVE_FUTURE_DATA / HAVE_ENOUGH_DATA): always immediately playable.
 * - `readyState === 2` (HAVE_CURRENT_DATA): only playable when enough ahead runway is
 *   buffered (>= 1.5s, or >= 50% / near EOF on very short clips), handling Safari/WebKit
 *   paused videos that hold `readyState === 2` even after buffering several seconds.
 */
export function isVideoElementPlayable(input: VideoPlayableCheckInput): boolean {
  if (input.hasError) return false;
  if (input.readyState >= 3) return true;
  if (input.readyState >= 2) {
    const cur = Math.max(0, input.currentTime ?? 0);
    const ahead = Math.max(0, input.bufferedEnd - cur);
    const dur =
      typeof input.durationSec === "number" &&
      Number.isFinite(input.durationSec) &&
      input.durationSec > 0
        ? input.durationSec
        : 0;
    if (dur > 0 && input.bufferedEnd >= dur - 0.35) {
      return true;
    }
    const minAhead = dur > 0 && dur < 3 ? Math.max(0.5, dur * 0.5) : 1.5;
    return ahead >= minAhead;
  }
  return false;
}

/**
 * Computes the preload state for each slide in the vertical feed.
 *
 * - The active slide takes priority over speculative loading.
 * - The previous video stays mounted and paused for a reverse swipe.
 * - The next video slide preloads ("auto", or "metadata" on Save-Data) AFTER
 *   scrolling settles and the active buffer is healthy or eligible for early HLS loading.
 *   A forward drag can promote the incoming video earlier unless Save-Data is on.
 *   Exercise slides placed between videos never consume or displace the next-video preload slot.
 * - A healthy feed can also prepare a second consecutive HLS clip. Other slides
 *   stay unmounted ("none", poster thumbnails pre-warmed via Image).
 */
export function resolveSlidePreloadMode({
  index,
  active,
  settledActive,
  activeReady,
  activeBuffering = false,
  primeNextHls = false,
  primeSecondHls = false,
  secondPlayable = false,
  retainNextHls = false,
  next1Playable = false,
  forceNextPreload = false,
  saveData,
  prevVideoIndex,
  nextVideoIndex,
}: PreloadWindowInput): SlidePreloadMode {
  if (index === active) return "active";

  const isPrevVideo =
    prevVideoIndex !== undefined ? index === prevVideoIndex : index - active === -1;
  if (isPrevVideo) return "metadata";

  const isNextVideo =
    nextVideoIndex !== undefined ? index === nextVideoIndex : index - active === 1;

  if (isNextVideo && forceNextPreload && !saveData) {
    return "auto";
  }

  if (isNextVideo && retainNextHls && !saveData) {
    return activeBuffering ? "metadata" : "auto";
  }

  // A second swipe can reach this video before the first swipe settles.
  // Keep its decoded frame even if the active buffer briefly dips.
  if (!isNextVideo && index === active + 2 && secondPlayable && !saveData) {
    return "metadata";
  }

  // Wait until fling/rapid scrolling settles before kicking off forward preloads,
  // while keeping an already-playable next slide mounted in zero-bandwidth "metadata" mode.
  if (active !== settledActive) {
    return isNextVideo && next1Playable ? "metadata" : "none";
  }

  // Never compete with the active video while it is loading or rebuffering
  if (activeBuffering) {
    return isNextVideo && next1Playable ? "metadata" : "none";
  }
  if (!activeReady && (!primeNextHls || saveData)) {
    return isNextVideo && next1Playable ? "metadata" : "none";
  }

  if (isNextVideo) {
    return saveData ? "metadata" : "auto";
  }

  if (primeSecondHls && index === active + 2 && activeReady && next1Playable && !saveData) {
    return "auto";
  }

  return "none";
}

/**
 * Resolve nearest previous and next real video slide indices around `activeIndex`,
 * skipping over exercise slides so multi-slide recall pairs never starve video HLS preload.
 */
export function findAdjacentVideoSlideIndices(
  slides: ReadonlyArray<{ kind: string }>,
  activeIndex: number,
): { prevVideoIndex: number | null; nextVideoIndex: number | null } {
  let prevVideoIndex: number | null = null;
  for (let i = activeIndex - 1; i >= 0; i -= 1) {
    if (slides[i]?.kind === "video") {
      prevVideoIndex = i;
      break;
    }
  }
  let nextVideoIndex: number | null = null;
  for (let i = activeIndex + 1; i < slides.length; i += 1) {
    if (slides[i]?.kind === "video") {
      nextVideoIndex = i;
      break;
    }
  }
  return { prevVideoIndex, nextVideoIndex };
}

export interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
  downlink?: number;
}

// WebKit generally omits Network Information. Fall back to the player's own
// HAVE_ENOUGH_DATA and measured runway there. The wider SW queue keeps
// its original 5s gate. Hysteresis avoids remounting a player between segments.
export function canPrimeNextHls(
  video: Pick<HTMLVideoElement, "readyState" | "currentTime" | "playbackRate">,
  bufferedEnd: number,
  alreadyPrimed: boolean,
  connection: NetworkInformationLike | undefined = (
    globalThis.navigator as Navigator & { connection?: NetworkInformationLike }
  )?.connection,
): boolean {
  if (connection && !isFastPreloadLink(connection)) return false;
  if (video.readyState < (alreadyPrimed ? 3 : 4)) return false;
  const ahead = bufferedEnd - video.currentTime;
  return ahead >= (alreadyPrimed ? 1 : PREVIEW_SECONDS) * Math.max(1, video.playbackRate);
}

export function isFastPreloadLink(connection: NetworkInformationLike): boolean {
  return !connection.saveData && connection.effectiveType === "4g" && (connection.downlink ?? 0) >= 8;
}

export function isSaveDataConnection(): boolean {
  if (typeof navigator === "undefined") return false;
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (!conn) return false;
  return Boolean(conn.saveData || conn.effectiveType === "slow-2g" || conn.effectiveType === "2g");
}
