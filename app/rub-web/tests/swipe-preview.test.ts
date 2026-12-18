import { afterEach, describe, expect, it, vi } from "vitest";
import { incomingSlidePhase } from "../src/lib/feed-scroller";
import { alignHlsPreview, startSwipePreview } from "../src/lib/swipe-preview";

function clip(overrides: Partial<HTMLVideoElement> = {}) {
  return {
    ownerDocument: Object.assign(new EventTarget(), { hidden: false }),
    paused: true,
    muted: true,
    readyState: 3,
    currentTime: 0,
    buffered: { length: 1, start: () => 0.048, end: () => 2.048 },
    play: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn(),
    ...overrides,
  } as HTMLVideoElement;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("incoming HLS preview", () => {
  it("preloads at 10%, starts muted at 20% and yields on reversal or activation", () => {
    expect(incomingSlidePhase(-0.3, false)).toBeNull();
    expect(incomingSlidePhase(0.09, true)).toBeNull();
    expect(incomingSlidePhase(0.1, true)).toBe("preload");
    expect(incomingSlidePhase(0.2, true)).toBe("preview");
    expect(incomingSlidePhase(0.42, false)).toBe("preload");
    expect(incomingSlidePhase(0.5, true)).toBeNull();
  });

  it("aligns only the short initial HLS gap before playback", () => {
    const video = clip();
    alignHlsPreview(video);
    expect(video.currentTime).toBeCloseTo(0.049);
    for (const other of [
      clip({ paused: false }),
      clip({ muted: false }),
      clip({ seeking: true }),
      clip({ buffered: { length: 0 } as TimeRanges }),
      clip({ buffered: { length: 1, start: () => 8, end: () => 10 } }),
    ]) {
      alignHlsPreview(other);
      expect(other.currentTime).toBe(0);
    }
  });

  it("preserves the position when backing out of a partial swipe", () => {
    const video = clip({ currentTime: 8.5 });
    alignHlsPreview(video);
    const cancel = startSwipePreview(video, () => false);
    expect(video.play).toHaveBeenCalledOnce();
    video.currentTime = 8.6;
    cancel?.();
    expect(video.pause).toHaveBeenCalledOnce();
    expect(video.currentTime).toBe(8.5);
    expect(video.muted).toBe(true);
  });

  it("keeps playing across activation even after the old preview expires", () => {
    vi.useFakeTimers();
    let active = false;
    const video = clip();
    const cancel = startSwipePreview(video, () => active);
    active = true;
    video.currentTime = 0.12;
    cancel?.();
    vi.advanceTimersByTime(500);
    expect(video.pause).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(0.12);
  });

  it("stops on hide, a long hold or blocked autoplay and releases listeners", async () => {
    vi.useFakeTimers();
    for (const cause of ["hidden", "hold", "denied"]) {
      const video = clip();
      if (cause === "denied") vi.mocked(video.play).mockRejectedValue(new Error("denied"));
      startSwipePreview(video, () => false);
      if (cause === "hidden") video.ownerDocument.dispatchEvent(new Event("visibilitychange"));
      if (cause === "hold") vi.advanceTimersByTime(300);
      await Promise.resolve();
      expect(video.pause).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("skips active, unmuted, unbuffered, ended and hidden videos", () => {
    for (const video of [clip({ muted: false }), clip({ readyState: 2 }), clip({ ended: true })]) {
      expect(startSwipePreview(video, () => false)).toBeUndefined();
      expect(video.play).not.toHaveBeenCalled();
    }
    const video = clip();
    expect(startSwipePreview(video, () => true)).toBeUndefined();
    Object.assign(video.ownerDocument, { hidden: true });
    expect(startSwipePreview(video, () => false)).toBeUndefined();
    expect(video.play).not.toHaveBeenCalled();
  });
});
