export const SUBTITLE_LONG_PRESS_DELAY_MS = 220;
export const SUBTITLE_LONG_PRESS_SLOP_PX = 8;
export const SUBTITLE_DRAG_START_PX = 10;

export interface MobileCaptionVisibilityInput {
  isSlidePost: boolean;
  subtitleCount: number;
  enableVideoLearning: boolean;
  showOriginal: boolean;
  showPronunciation: boolean;
  showTranslation: boolean;
}

/**
 * On mobile viewports, hide the bottom video metadata block whenever the active
 * video actually displays custom subtitles so the subtitle stack owns the clean
 * lower viewport without competing with badges, title, tags, or notices.
 */
export function shouldHideMobileVideoCaption(input: MobileCaptionVisibilityInput): boolean {
  if (input.isSlidePost) return false;
  if (input.subtitleCount <= 0) return false;
  if (!input.enableVideoLearning) return false;
  return input.showOriginal || input.showPronunciation || input.showTranslation;
}

/**
 * Maps user background opacity [0..1] to a softer smoky-gray translucent backdrop
 * that blends smoothly into video footage, or pure transparent (`0`) for
 * outline-only white text with black stroke.
 */
export function resolveSubtitleLineBackground(opacity: number): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(opacity) ? opacity : 0.72));
  if (clamped <= 0.02) return "transparent";
  const effectiveAlpha = Number((clamped * 0.56).toFixed(2));
  return `rgba(38, 42, 50, ${effectiveAlpha})`;
}

export function exceededLongPressSlop(input: {
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  slopPx?: number;
}): boolean {
  const slop = input.slopPx ?? SUBTITLE_LONG_PRESS_SLOP_PX;
  return Math.hypot(input.clientX - input.startX, input.clientY - input.startY) > slop;
}

export type PendingDragIntent = "wait" | "arm" | "cancel";

/**
 * Decides what to do when movement occurs while waiting for the hold timer:
 * - Small jitter (<10px): keep waiting for the hold timer.
 * - Vertical motion on touch (or strongly vertical on desktop mouse): arm drag immediately
 *   so dragging the subtitle never leaks into video scrolling.
 * - Strongly horizontal motion: cancel so desktop text selection still works cleanly.
 */
export function resolvePendingDragIntent(input: {
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  mode: "touch" | "pointer";
  rotated90?: boolean;
  thresholdPx?: number;
}): PendingDragIntent {
  const threshold = input.thresholdPx ?? SUBTITLE_DRAG_START_PX;
  const rawDx = Math.abs(input.clientX - input.startX);
  const rawDy = Math.abs(input.clientY - input.startY);
  const verticalDelta = input.rotated90 ? rawDx : rawDy;
  const horizontalDelta = input.rotated90 ? rawDy : rawDx;

  if (Math.hypot(rawDx, rawDy) < threshold) {
    return "wait";
  }
  if (input.mode === "touch") {
    return verticalDelta >= horizontalDelta * 0.85 ? "arm" : "cancel";
  }
  return verticalDelta > horizontalDelta * 1.4 ? "arm" : "cancel";
}

export interface SubtitleDragPositionInput {
  startPos: number;
  startClientX: number;
  startClientY: number;
  clientX: number;
  clientY: number;
  containerWidth: number;
  containerHeight: number;
  posScale: number;
  rotated90?: boolean;
}

/**
 * Computes the next clamped [0, 100] subtitle vertical position percentage so
 * finger / pointer dragging tracks 1:1 with the CSS `--od-pos-scale` travel range,
 * including CSS 90-degree rotated landscape fullscreen on portrait phones.
 */
export function computeSubtitleDragPosition(input: SubtitleDragPositionInput): number {
  const scale = Number.isFinite(input.posScale) && input.posScale > 0 ? input.posScale : 0.64;
  const axisSize = input.rotated90 ? input.containerWidth : input.containerHeight;
  const usableTravel = Math.max(120, axisSize * scale);
  // Portrait/normal: upward drag decreases clientY -> increases bottom %.
  // Rotated 90deg clockwise: visual "up" points toward +clientX.
  const upwardDelta = input.rotated90
    ? input.clientX - input.startClientX
    : input.startClientY - input.clientY;
  const next = input.startPos + (upwardDelta / usableTravel) * 100;
  return Math.round(Math.max(0, Math.min(100, next)));
}
