export const MOBILE_SETTINGS_LONG_PRESS_MS = 450;
export const MOBILE_SETTINGS_LONG_PRESS_SLOP_PX = 10;
export const MOBILE_SETTINGS_VIEWPORT_MAX_PX = 650;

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
