export type SlidePreloadMode = "active" | "auto" | "metadata" | "none";

export interface PreloadWindowInput {
  index: number;
  active: number;
  settledActive: number;
  activeReady: boolean;
  next1Ready: boolean;
  saveData: boolean;
}

/**
 * Computes the preload state for each slide in the vertical feed.
 *
 * Strategy:
 * - Active slide always plays immediately ("active").
 * - Previous slide (active - 1) stays mounted paused ("metadata") so swiping up is instant.
 * - Upcoming slides only begin preloading after scrolling settles AND the active video is ready
 *   (so background preloads never compete with the currently playing video's first frame):
 *     - active + 1: "auto" (pre-buffers initial ~2 MiB chunk + decodes first frame)
 *     - active + 2: "metadata" immediately, upgrades to "auto" once active + 1 is buffered
 *     - active + 3: "metadata" once active + 1 is buffered
 * - Data-saver / 2G connections restrict lookahead to active + 1 metadata only.
 * - Slides outside [active - 1, active + 3] unmount ("none") to cap decoder & memory usage.
 */
export function resolveSlidePreloadMode({
  index,
  active,
  settledActive,
  activeReady,
  next1Ready,
  saveData,
}: PreloadWindowInput): SlidePreloadMode {
  if (index === active) return "active";

  const delta = index - active;
  if (delta === -1) return "metadata";

  // Wait until fling/rapid scrolling settles before kicking off forward preloads
  if (active !== settledActive) return "none";

  // Never compete with the active video before it has buffered enough to play
  if (!activeReady) return "none";

  if (saveData) {
    return delta === 1 ? "metadata" : "none";
  }

  if (delta === 1) return "auto";
  if (delta === 2) return next1Ready ? "auto" : "metadata";
  if (delta === 3) return next1Ready ? "metadata" : "none";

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
