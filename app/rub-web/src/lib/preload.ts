export type SlidePreloadMode = "active" | "auto" | "metadata" | "none";

export interface PreloadWindowInput {
  index: number;
  active: number;
  settledActive: number;
  activeReady: boolean;
  activeBuffering?: boolean;
  next1Ready: boolean;
  saveData: boolean;
}

/**
 * Computes the preload state for each slide in the vertical feed.
 *
 * Lean, bufferbloat-free strategy:
 * - Active slide always plays immediately ("active") with 100% of upload bandwidth.
 * - Previous slide (active - 1) stays mounted paused ("metadata") so swiping back up is instant.
 * - ONLY the single next slide (active + 1) preloads ("auto", or "metadata" on Save-Data) AFTER
 *   scrolling settles AND the active video has a healthy buffer and is not rebuffering.
 * - Slides at active + 2 and beyond stay unmounted ("none", poster thumbnails pre-warmed via Image)
 *   to keep hardware HEVC decoders <= 3 and avoid background upload congestion.
 */
export function resolveSlidePreloadMode({
  index,
  active,
  settledActive,
  activeReady,
  activeBuffering = false,
  saveData,
}: PreloadWindowInput): SlidePreloadMode {
  if (index === active) return "active";

  const delta = index - active;
  if (delta === -1) return "metadata";

  // Wait until fling/rapid scrolling settles before kicking off forward preloads
  if (active !== settledActive) return "none";

  // Never compete with the active video while it is loading or rebuffering
  if (!activeReady || activeBuffering) return "none";

  if (delta === 1) {
    return saveData ? "metadata" : "auto";
  }

  return "none";
}

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

export function isSaveDataConnection(): boolean {
  if (typeof navigator === "undefined") return false;
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (!conn) return false;
  return Boolean(conn.saveData || conn.effectiveType === "slow-2g" || conn.effectiveType === "2g");
}
