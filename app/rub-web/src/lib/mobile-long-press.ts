export const MOBILE_SETTINGS_LONG_PRESS_MS = 450;
export const MOBILE_SETTINGS_LONG_PRESS_SLOP_PX = 10;
export const MOBILE_SETTINGS_VIEWPORT_MAX_PX = 650;
export const MOBILE_HOLD_SPEED_RATES = [1.5, 2, 3, 5] as const;
export type MobileHoldSpeedRate = (typeof MOBILE_HOLD_SPEED_RATES)[number];
export const MOBILE_HOLD_SPEED_DEFAULT_INDEX = 1;
export const MOBILE_HOLD_SPEED_RATE: MobileHoldSpeedRate =
  MOBILE_HOLD_SPEED_RATES[MOBILE_HOLD_SPEED_DEFAULT_INDEX];
export const MOBILE_HOLD_SPEED_DELAY_MS = 280;
export const MOBILE_HOLD_EDGE_ZONE_RATIO = 0.3;
export const MOBILE_HOLD_SPEED_STEP_PX = 28;
export const MOBILE_HOLD_SPEED_MIN_STEP_PX = 16;
export const MOBILE_HOLD_SPEED_EDGE_INSET_PX = 6;
export const MOBILE_HOLD_SPEED_HYSTERESIS_PX = 6;
export const MOBILE_HOLD_SPEED_ANCHOR_CUSHION_PX = 20;

const MOBILE_HOLD_REVERSED_RATES: readonly MobileHoldSpeedRate[] = [
  ...MOBILE_HOLD_SPEED_RATES,
].reverse();

export type MobileLongPressZone = "left" | "center" | "right";
export type MobileHoldSeekDirection = "rewind" | "forward";

export const LONG_PRESS_IGNORED_SELECTOR = [
  "button",
  "a",
  "summary",
  "input",
  "select",
  "textarea",
  "[role='slider']",
  "[role='dialog']",
  "dialog",
  ".od-subtitle-overlay",
  ".od-cue-stack",
  ".od-subtitle-list-panel",
  ".od-mobile-sub-rail",
  ".douyin-action-rail",
  ".video-caption",
  ".playback-seek-slot",
  ".mobile-playback-sheet",
].join(", ");

export interface LongPressEligibilityInput {
  pointerType: string;
  viewportWidth: number;
  coarsePointer?: boolean;
}

/**
 * Enables TikTok-style press-and-hold settings on mobile viewports (<= 650px)
 * and touch pointers on compact/touch devices, without interfering with desktop
 * mouse clicks on wide screens.
 */
export function shouldEnableMobileLongPress(input: LongPressEligibilityInput): boolean {
  if (input.viewportWidth <= MOBILE_SETTINGS_VIEWPORT_MAX_PX) {
    return true;
  }
  if (input.pointerType === "touch") {
    return input.viewportWidth <= 900 || Boolean(input.coarsePointer);
  }
  return false;
}

export function isLongPressEligibleNow(pointerType: string): boolean {
  if (typeof window === "undefined") return false;
  const coarsePointer =
    typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  return shouldEnableMobileLongPress({
    pointerType,
    viewportWidth: window.innerWidth,
    coarsePointer,
  });
}

export function exceededMobileLongPressSlop(input: {
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  slopPx?: number;
}): boolean {
  const limit = input.slopPx ?? MOBILE_SETTINGS_LONG_PRESS_SLOP_PX;
  return Math.hypot(input.clientX - input.startX, input.clientY - input.startY) > limit;
}

export function isInteractiveLongPressTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== "function") return false;
  return (target as Element).closest(LONG_PRESS_IGNORED_SELECTOR) !== null;
}

/**
 * Splits the active video viewport into three horizontal press-and-hold zones:
 * - left edge (<= 30%): 2x rewind
 * - center (30%..70%): TikTok-style playback settings sheet
 * - right edge (>= 70%): 2x fast-forward
 * When rotated 90deg clockwise in portrait landscape-fullscreen, maps along `clientY`.
 */
export function resolveMobileLongPressZone(input: {
  clientX: number;
  clientY: number;
  rect: { left: number; top: number; width: number; height: number };
  rotated90?: boolean;
  edgeRatio?: number;
}): MobileLongPressZone {
  const { clientX, clientY, rect, rotated90 = false } = input;
  const edge = Math.max(0.05, Math.min(0.45, input.edgeRatio ?? MOBILE_HOLD_EDGE_ZONE_RATIO));
  const span = rotated90 ? rect.height : rect.width;
  if (!Number.isFinite(span) || span <= 0) return "center";
  const raw = rotated90 ? (clientY - rect.top) / span : (clientX - rect.left) / span;
  const ratio = Math.max(0, Math.min(1, raw));
  if (ratio <= edge) return "left";
  if (ratio >= 1 - edge) return "right";
  return "center";
}

/**
 * Returns hold-speed tiers ordered left-to-right so they match thumb movement:
 * - forward (right side): 1.5x -> 2x -> 3x -> 5x (slide right = faster, left = slower)
 * - rewind (left side):   5x -> 3x -> 2x -> 1.5x (slide left = faster, right = slower)
 */
export function getOrderedHoldSpeedRates(
  direction: MobileHoldSeekDirection,
): readonly MobileHoldSpeedRate[] {
  return direction === "forward" ? MOBILE_HOLD_SPEED_RATES : MOBILE_HOLD_REVERSED_RATES;
}

/**
 * Computes the outward pixel distance per speed step above the default 2x tier,
 * compressing gently when the finger starts close to the held screen edge while
 * keeping a minimum floor to prevent micro-jitter between tiers.
 */
export function computeHoldSpeedOutwardStep(input: {
  anchorPos: number;
  edgeMin: number;
  edgeMax: number;
  direction: MobileHoldSeekDirection;
  stepPx?: number;
  minStepPx?: number;
  edgeInsetPx?: number;
}): number {
  const stepPx = input.stepPx ?? MOBILE_HOLD_SPEED_STEP_PX;
  const minStepPx = Math.min(stepPx, input.minStepPx ?? MOBILE_HOLD_SPEED_MIN_STEP_PX);
  const edgeInsetPx = Math.max(0, input.edgeInsetPx ?? MOBILE_HOLD_SPEED_EDGE_INSET_PX);
  const { anchorPos, edgeMin, edgeMax, direction } = input;
  const outwardSteps = MOBILE_HOLD_SPEED_RATES.length - 1 - MOBILE_HOLD_SPEED_DEFAULT_INDEX;
  if (
    outwardSteps <= 0 ||
    !Number.isFinite(anchorPos) ||
    !Number.isFinite(edgeMin) ||
    !Number.isFinite(edgeMax) ||
    edgeMax <= edgeMin
  ) {
    return stepPx;
  }
  const rawRoom = direction === "forward" ? edgeMax - anchorPos : anchorPos - edgeMin;
  const usableRoom = Math.max(0, rawRoom - edgeInsetPx);
  return Math.max(minStepPx, Math.min(stepPx, usableRoom / outwardSteps));
}

export interface HoldSeekSpeedState {
  index: number;
  rate: MobileHoldSpeedRate;
  anchorPos: number;
  stepOut: number;
}

/**
 * Resolves the active hold-seek speed tier from horizontal (or rotated-90 vertical)
 * pointer drag with mirror symmetry across left/right edges, hysteresis against jitter,
 * and soft anchor follow past the outer stops (1.5x / 5x) so reversing feels immediate
 * even when the hold began right next to the bezel.
 */
export function resolveHoldSeekSpeed(input: {
  currentIndex: number;
  anchorPos: number;
  pointerPos: number;
  edgeMin: number;
  edgeMax: number;
  direction: MobileHoldSeekDirection;
  stepOut?: number;
  stepIn?: number;
  hysteresisPx?: number;
  cushionPx?: number;
}): HoldSeekSpeedState {
  const maxIndex = MOBILE_HOLD_SPEED_RATES.length - 1;
  const clampedIndex = Math.max(
    0,
    Math.min(maxIndex, Math.round(Number.isFinite(input.currentIndex) ? input.currentIndex : 1)),
  );
  const stepIn = Math.max(
    MOBILE_HOLD_SPEED_MIN_STEP_PX,
    input.stepIn ?? MOBILE_HOLD_SPEED_STEP_PX,
  );
  const stepOut =
    input.stepOut !== undefined && Number.isFinite(input.stepOut) && input.stepOut > 0
      ? input.stepOut
      : computeHoldSpeedOutwardStep(input);

  if (!Number.isFinite(input.pointerPos) || !Number.isFinite(input.anchorPos)) {
    return {
      index: clampedIndex,
      rate: MOBILE_HOLD_SPEED_RATES[clampedIndex] ?? MOBILE_HOLD_SPEED_RATE,
      anchorPos: input.anchorPos,
      stepOut,
    };
  }

  const sign = input.direction === "forward" ? 1 : -1;
  const outwardDelta = (input.pointerPos - input.anchorPos) * sign;
  const baseHysteresis = Math.max(0, input.hysteresisPx ?? MOBILE_HOLD_SPEED_HYSTERESIS_PX);
  const hIn = Math.min(baseHysteresis, stepIn * 0.25);
  const hOut = Math.min(baseHysteresis, stepOut * 0.25);
  const boundary = (lowerIdx: number): number =>
    (lowerIdx + 1 - MOBILE_HOLD_SPEED_DEFAULT_INDEX) *
    (lowerIdx < MOBILE_HOLD_SPEED_DEFAULT_INDEX ? stepIn : stepOut);
  const deadband = (lowerIdx: number): number =>
    lowerIdx < MOBILE_HOLD_SPEED_DEFAULT_INDEX ? hIn : hOut;

  let nextIndex = clampedIndex;
  while (nextIndex < maxIndex) {
    const b = boundary(nextIndex);
    const upThreshold = nextIndex < MOBILE_HOLD_SPEED_DEFAULT_INDEX ? b + deadband(nextIndex) : b;
    if (outwardDelta >= upThreshold) {
      nextIndex += 1;
    } else {
      break;
    }
  }
  while (nextIndex > 0) {
    const lower = nextIndex - 1;
    const b = boundary(lower);
    const downThreshold = lower < MOBILE_HOLD_SPEED_DEFAULT_INDEX ? b : b - deadband(lower);
    if (outwardDelta <= downThreshold) {
      nextIndex -= 1;
    } else {
      break;
    }
  }

  const cushion = Math.max(0, input.cushionPx ?? MOBILE_HOLD_SPEED_ANCHOR_CUSHION_PX);
  const minDelta = -(MOBILE_HOLD_SPEED_DEFAULT_INDEX * stepIn + cushion);
  const maxDelta = (maxIndex - MOBILE_HOLD_SPEED_DEFAULT_INDEX) * stepOut + cushion;
  let nextAnchor = input.anchorPos;
  let nextStepOut = stepOut;
  if (outwardDelta < minDelta) {
    nextAnchor = input.pointerPos - sign * minDelta;
    if (nextIndex === 0) {
      nextStepOut = computeHoldSpeedOutwardStep({
        anchorPos: nextAnchor,
        edgeMin: input.edgeMin,
        edgeMax: input.edgeMax,
        direction: input.direction,
      });
    }
  } else if (outwardDelta > maxDelta) {
    nextAnchor = input.pointerPos - sign * maxDelta;
  }

  return {
    index: nextIndex,
    rate: MOBILE_HOLD_SPEED_RATES[nextIndex] ?? MOBILE_HOLD_SPEED_RATE,
    anchorPos: nextAnchor,
    stepOut: nextStepOut,
  };
}

/**
 * Temporarily widens the hls.js forward buffer during hold fast-forward so
 * 2x–5x consumption does not starve a short default buffer window.
 */
export function resolveHoldSeekHlsBufferSeconds(
  rate: number,
  baseSeconds: number,
  maxSeconds = 24,
): number {
  const safeBase = Number.isFinite(baseSeconds) && baseSeconds > 0 ? baseSeconds : 8;
  const safeRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
  return Math.max(safeBase, Math.min(maxSeconds, Math.ceil(safeRate * 6)));
}

/**
 * Advances a virtual stepped-seek clock backward (rewind) or forward (trick-play)
 * at the requested speed while clamping large frame stalls and media bounds.
 */
export function computeHoldStepTime(input: {
  currentSec: number;
  elapsedMs: number;
  direction: MobileHoldSeekDirection;
  rate?: number;
  durationSec?: number;
  maxElapsedMs?: number;
}): number {
  const base = Number.isFinite(input.currentSec) ? input.currentSec : 0;
  const rate = input.rate ?? MOBILE_HOLD_SPEED_RATE;
  const maxMs = input.maxElapsedMs ?? 150;
  const dtSec = Math.max(0, Math.min(maxMs, input.elapsedMs)) / 1000;
  if (input.direction === "rewind") {
    return Math.max(0, base - dtSec * rate);
  }
  const upper =
    input.durationSec !== undefined && Number.isFinite(input.durationSec) && input.durationSec > 0
      ? input.durationSec
      : Number.POSITIVE_INFINITY;
  return Math.max(0, Math.min(upper, base + dtSec * rate));
}

/**
 * Advances the virtual rewind clock backwards at the requested speed while clamping
 * large frame stalls so backgrounding/jitter never jumps unexpectedly far back.
 */
export function computeHoldRewindTime(input: {
  currentSec: number;
  elapsedMs: number;
  rate?: number;
  maxElapsedMs?: number;
}): number {
  return computeHoldStepTime({ ...input, direction: "rewind" });
}

interface RubMobileWindow extends Window {
  ReactNativeWebView?: {
    postMessage?: (message: string) => void;
  };
}

/**
 * Triggers a subtle haptic tap when the TikTok long-press sheet pops open:
 * - Native Expo Haptics via RubWebShell bridge inside `app/rub-mobile`
 * - Vibration API fallback on mobile browsers that support it
 */
export function triggerMobileHaptic(style: "light" | "medium" | "success" = "medium"): void {
  if (typeof window !== "undefined") {
    const bridge = (window as RubMobileWindow).ReactNativeWebView;
    if (typeof bridge?.postMessage === "function") {
      try {
        bridge.postMessage(JSON.stringify({ type: "rub:haptic", style }));
        return;
      } catch {
        // Ignore bridge post errors
      }
    }
  }
  if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
    try {
      navigator.vibrate(style === "light" ? 10 : 16);
    } catch {
      // Ignore unsupported vibration
    }
  }
}
