import {
  EXERCISE_MAX_RESPONSE_MS,
  type FeedResponse,
  type FeedSlideItem,
  type FocusLanguage,
  type WarehouseVideo,
} from "../../shared/contracts";

const EXERCISE_EXPIRY_SAFETY_BUFFER_MS = 60_000;

export function clampExerciseResponseMs(elapsedMs: number): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
  return Math.min(EXERCISE_MAX_RESPONSE_MS, Math.trunc(elapsedMs));
}

export function isExerciseCardExpired(
  exercise: { expiresAt?: string | null },
  nowMs = Date.now(),
  safetyBufferMs = EXERCISE_EXPIRY_SAFETY_BUFFER_MS,
): boolean {
  if (!exercise.expiresAt) return false;
  const expiresAtMs = Date.parse(exercise.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return false;
  return nowMs + safetyBufferMs >= expiresAtMs;
}

export function pruneExpiredExercisesAfterIndex(
  slides: readonly FeedSlideItem[],
  activeIndex: number,
  nowMs = Date.now(),
): { slides: FeedSlideItem[]; prunedCount: number } {
  let prunedCount = 0;
  const next: FeedSlideItem[] = [];
  for (let i = 0; i < slides.length; i += 1) {
    const slide = slides[i]!;
    if (i > activeIndex && slide.kind === "exercise" && isExerciseCardExpired(slide.exercise, nowMs)) {
      prunedCount += 1;
      continue;
    }
    next.push(slide);
  }
  return { slides: prunedCount > 0 ? next : [...slides], prunedCount };
}

export function buildSlidesFromFeedResponse(feed: Pick<FeedResponse, "items" | "slides">): FeedSlideItem[] {
  if (Array.isArray(feed.slides) && feed.slides.length > 0) {
    return feed.slides;
  }
  return feed.items.map((video) => ({
    kind: "video" as const,
    id: `video:${video.key}`,
    video,
  }));
}

export function extractVideosFromSlides(slides: readonly FeedSlideItem[]): WarehouseVideo[] {
  const out: WarehouseVideo[] = [];
  for (const slide of slides) {
    if (slide.kind === "video") {
      out.push(slide.video);
    }
  }
  return out;
}

// A queued Cloze can extend the locked prefix but never occupies a video slot.
export function feedContinuation(videos: readonly WarehouseVideo[]) {
  return {
    previousDecisionId: videos.at(-1)?.decisionId,
    planOffset: videos.length,
    recentKeys: videos.slice(-6).map((v) => v.key),
    excludeKeys: videos.slice(-600).map((v) => v.key),
  };
}

export function mapSlideIndexToVideoIndex(
  slides: readonly FeedSlideItem[],
  slideIndex: number,
): number {
  let videoIdx = -1;
  const clamped = Math.max(0, Math.min(slides.length - 1, slideIndex));
  for (let i = 0; i <= clamped; i += 1) {
    if (slides[i]?.kind === "video") {
      videoIdx += 1;
    }
  }
  return Math.max(0, videoIdx);
}

/**
 * Contract 4.3: Client-side Pre-Fetch Queue Cooldown Pruner.
 * Immediately strips all buffered upcoming `exercise` slides strictly AFTER `activeIndex`
 * when the viewer skips an exercise or enters a rapid-skip aversion/relief phase,
 * without disturbing `activeIndex` or past slides (preserving vertical scroll alignment).
 */
export function pruneBufferedExercisesAfterIndex(
  slides: readonly FeedSlideItem[],
  activeIndex: number,
  options?: { groupId?: string | null },
): { slides: FeedSlideItem[]; prunedCount: number } {
  let prunedCount = 0;
  const next: FeedSlideItem[] = [];
  for (let i = 0; i < slides.length; i += 1) {
    const slide = slides[i]!;
    if (i > activeIndex && slide.kind === "exercise") {
      if (!options?.groupId || slide.exercise.exerciseGroupId === options.groupId) {
        prunedCount += 1;
        continue;
      }
    }
    next.push(slide);
  }
  return { slides: prunedCount > 0 ? next : [...slides], prunedCount };
}

function resolveSlideLanguage(slide: FeedSlideItem): string | null {
  if (slide.kind === "exercise") {
    return slide.exercise.language;
  }
  const badgeLang = slide.video.learningBadge?.language;
  if (badgeLang) return badgeLang;
  const raw = (slide.video.videoLanguage ?? "").trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return raw.length >= 2 ? raw : null;
}

/**
 * ADR-0014 End-to-End Single-Language Lock:
 * Immediately purges all buffered upcoming slides (strictly AFTER `activeIndex`)
 * whose language does not match `focusLanguage`, keeping the active slide & scroll stable.
 */
export function pruneMismatchedLanguageSlidesAfterIndex(
  slides: readonly FeedSlideItem[],
  activeIndex: number,
  focusLanguage: FocusLanguage,
): { slides: FeedSlideItem[]; prunedCount: number } {
  let prunedCount = 0;
  const next: FeedSlideItem[] = [];
  for (let i = 0; i < slides.length; i += 1) {
    const slide = slides[i]!;
    if (i > activeIndex) {
      const lang = resolveSlideLanguage(slide);
      if (lang !== focusLanguage) {
        prunedCount += 1;
        continue;
      }
    }
    next.push(slide);
  }
  return { slides: prunedCount > 0 ? next : [...slides], prunedCount };
}

/**
 * Merges a background tail-rerank response into the current slides queue WITHOUT ever
 * erasing or pushing away an upcoming `exercise` slide (or its 2-slide recall pair!)
 * that is already scheduled ahead of `activeIndex`.
 */
export function mergeTailRerankSlides(
  latestSlides: readonly FeedSlideItem[],
  freshSlides: readonly FeedSlideItem[],
  activeIndex: number,
  minKeepCount: number,
  nowMs = Date.now(),
  options?: { strictFocusLanguage?: FocusLanguage | null },
): FeedSlideItem[] {
  let safeKeep = Math.min(latestSlides.length, Math.max(minKeepCount, activeIndex + 2));

  // Lock through the LAST unexpired exercise slide in the active/upcoming recall group
  // so tail-rerank NEVER slices off Slide 2/2 of a 2-Slide Rapid Recall Pair!
  let lastProtectedExIdx = -1;
  const firstExIdx = latestSlides.findIndex(
    (s, idx) =>
      idx >= activeIndex &&
      s.kind === "exercise" &&
      (idx === activeIndex || !isExerciseCardExpired(s.exercise, nowMs)),
  );
  if (firstExIdx >= 0) {
    lastProtectedExIdx = firstExIdx;
    const firstSlide = latestSlides[firstExIdx]!;
    const groupId = firstSlide.kind === "exercise" ? firstSlide.exercise.exerciseGroupId : null;
    for (let i = firstExIdx + 1; i < latestSlides.length; i += 1) {
      const s = latestSlides[i]!;
      if (s.kind !== "exercise" || isExerciseCardExpired(s.exercise, nowMs)) break;
      if (groupId && s.exercise.exerciseGroupId !== groupId) break;
      lastProtectedExIdx = i;
    }
    safeKeep = Math.min(latestSlides.length, Math.max(safeKeep, lastProtectedExIdx + 1));
  }

  const strictLang = options?.strictFocusLanguage ?? null;
  const lockedHead = latestSlides.slice(0, safeKeep).filter((s, idx) => {
    if (idx <= activeIndex) return true;
    if (s.kind === "exercise" && isExerciseCardExpired(s.exercise, nowMs)) return false;
    if (strictLang && resolveSlideLanguage(s) !== strictLang) return false;
    return true;
  });
  const lockedVideoKeys = new Set(extractVideosFromSlides(lockedHead).map((v) => v.key));
  const lockedHasUpcomingExercise = lockedHead.some(
    (s, idx) =>
      idx >= activeIndex &&
      s.kind === "exercise" &&
      (idx === activeIndex || !isExerciseCardExpired(s.exercise, nowMs)),
  );

  const nextTail = freshSlides.filter((s) => {
    if (strictLang && resolveSlideLanguage(s) !== strictLang) return false;
    if (s.kind === "video") return !lockedVideoKeys.has(s.video.key);
    if (lockedHasUpcomingExercise) return false;
    if (isExerciseCardExpired(s.exercise, nowMs)) return false;
    return !lockedVideoKeys.has(s.exercise.sourceVideoKey);
  });

  return [...lockedHead, ...nextTail];
}

export function createWatchEventId(videoKey: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  const cleanKey = videoKey.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40);
  return `w_${cleanKey}_${rand}`.slice(0, 96);
}

/**
 * Detects a quick-skip aversion burst (>= 3 fast skips under 3.0s within 20s window)
 * so buffered exercises are pruned immediately before the viewer reaches them.
 */
export function recordQuickSkipAndCheckAversion(
  timestamps: number[],
  watchSec: number,
  nowMs = Date.now(),
): { timestamps: number[]; aversionTriggered: boolean } {
  const fresh = timestamps.filter((t) => nowMs - t <= 20_000);
  if (watchSec >= 3.0) {
    return { timestamps: fresh, aversionTriggered: false };
  }
  fresh.push(nowMs);
  return {
    timestamps: fresh.slice(-6),
    aversionTriggered: fresh.length >= 3,
  };
}

export function createExerciseSubmissionId(instanceId: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `sub_${instanceId}_${rand}`;
}

export async function retryOnTransientError<T>(
  fn: () => Promise<T>,
  options: {
    maxRetries?: number;
    retryDelayMs?: number;
    shouldRetry: (err: unknown) => boolean;
  },
): Promise<T> {
  const maxRetries = Math.max(0, Math.trunc(options.maxRetries ?? 1));
  const retryDelayMs = Math.max(0, Math.trunc(options.retryDelayMs ?? 450));
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries || !options.shouldRetry(err)) {
        throw err;
      }
      attempt += 1;
      if (retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }
}
