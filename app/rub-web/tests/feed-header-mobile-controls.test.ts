import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LEARNING_MODE_LABELS, type WarehouseVideo } from "../shared/contracts.js";
import { CreatorFeedPlayer } from "../src/components/creator-feed-player.js";
import { FeedHeader, type FeedHeaderProps } from "../src/components/feed-header.js";
import {
  MobilePlaybackSheet,
  type MobilePlaybackSheetProps,
} from "../src/components/mobile-playback-sheet.js";
import { VideoCard } from "../src/components/video-card.js";
import { VolumeControl } from "../src/components/volume-control.js";
import {
  computeHoldRewindTime,
  computeHoldSpeedOutwardStep,
  computeHoldStepTime,
  exceededMobileLongPressSlop,
  getOrderedHoldSpeedRates,
  isInteractiveLongPressTarget,
  MOBILE_HOLD_SPEED_DEFAULT_INDEX,
  MOBILE_HOLD_SPEED_DELAY_MS,
  MOBILE_HOLD_SPEED_MIN_STEP_PX,
  MOBILE_HOLD_SPEED_RATE,
  MOBILE_HOLD_SPEED_RATES,
  MOBILE_HOLD_SPEED_STEP_PX,
  MOBILE_SETTINGS_LONG_PRESS_MS,
  resolveHoldSeekHlsBufferSeconds,
  resolveHoldSeekSpeed,
  resolveMobileLongPressZone,
  shouldEnableMobileLongPress,
  triggerMobileHaptic,
} from "../src/lib/mobile-long-press.js";
import {
  clampSeekTime,
  resolveScrubberKeyboardTarget,
  resolveScrubberTimeFromPoint,
  resolveSeekableDuration,
} from "../src/lib/playback-scrubber.js";
import { SubtitleSettingsProvider } from "../src/lib/subtitle-settings-context.js";

function makeHeaderProps(overrides: Partial<FeedHeaderProps> = {}): FeedHeaderProps {
  return {
    hidden: false,
    showLearningModes: true,
    learningMode: "balanced",
    learningModeSource: "auto",
    modeReasonVi: "Nhịp xem cân bằng",
    onSelectLearningMode: () => undefined,
    searchInput: "",
    onSearchInputChange: () => undefined,
    onClearSearch: () => undefined,
    activeIndex: 2,
    totalCount: 120,
    ...overrides,
  };
}

function makeSheetProps(
  overrides: Partial<MobilePlaybackSheetProps> = {},
): MobilePlaybackSheetProps {
  return {
    open: true,
    onClose: () => undefined,
    creatorName: "nhathao",
    cleanView: false,
    onCleanViewChange: () => undefined,
    autoNext: false,
    onAutoNextChange: () => undefined,
    hasAudio: true,
    muted: false,
    onToggleMute: () => undefined,
    canFullscreen: true,
    isFullscreen: false,
    onToggleFullscreen: () => undefined,
    playbackRate: 1,
    playbackReady: true,
    onSelectPlaybackRate: () => undefined,
    hasHls: true,
    qualityMode: "auto",
    activeUseHls: true,
    hlsActiveHeight: 1080,
    onSelectQualityMode: () => undefined,
    hasSubtitles: true,
    subtitlesOn: true,
    subtitleTrackLabel: "Tiếng Trung",
    subtitleTrackIndex: 0,
    subtitleTrackCount: 2,
    showSubtitleList: true,
    subtitleListOpen: false,
    onToggleSubtitles: () => undefined,
    onCycleSubtitleTrack: () => undefined,
    onToggleSubtitleList: () => undefined,
    onOpenSubtitleSettings: () => undefined,
    onOpenDetails: () => undefined,
    onOpenCreator: () => undefined,
    disablePortal: true,
    ...overrides,
  };
}

const SAMPLE_VIDEO: WarehouseVideo = {
  key: "tiktok:7450011223344",
  platform: "tiktok",
  postId: "7450011223344",
  mediaKind: "video",
  orientation: "portrait",
  width: 720,
  height: 1280,
  durationSec: 42,
  title: "Luyện nghe tiếng Trung thực tế",
  creator: "xiaoli",
  creatorId: "tiktok:xiaoli",
  accountHandle: "@xiaoli",
  profileUrl: "https://www.tiktok.com/@xiaoli",
  postUrl: "https://www.tiktok.com/@xiaoli/video/7450011223344",
  primaryTopic: "language",
  primaryTopicLabel: "Ngoại ngữ",
  bigTopic: "education",
  bigTopicLabel: "Giáo dục",
  labels: ["zh"],
  videoLanguage: "zh",
  qualityGrade: "A",
  qualityScore: 92,
  selectionScore: 90,
  views: 15400,
  likes: 1280,
  saves: 310,
  comments: 42,
  summaryVi: "Đoạn hội thoại ngắn hằng ngày.",
  publishedAt: "2026-12-10T10:00:00Z",
  ingestedAt: "2026-12-11T10:00:00Z",
  videoCodec: "h264",
  hasPoster: true,
  hasTranscript: true,
  videoUrl: "/api/v1/media/tiktok/7450011223344/video",
  hlsUrl: "/api/v1/media/tiktok/7450011223344/hls/master.m3u8",
  hlsReady: true,
  posterUrl: "/api/v1/media/tiktok/7450011223344/poster",
  audioUrl: null,
  slides: [],
  slideCount: 0,
  hasLivePhoto: false,
  subtitles: [
    {
      index: 0,
      lang: "zh",
      label: "Tiếng Trung",
      url: "/api/v1/media/tiktok/7450011223344/subtitles/0",
    },
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("FeedHeader", () => {
  it("keeps only Chill / Balanced / Focus modes plus desktop search & counter, removing topic tabs and sort dropdown", () => {
    const html = renderToStaticMarkup(createElement(FeedHeader, makeHeaderProps()));

    expect(html).toContain(LEARNING_MODE_LABELS.chill);
    expect(html).toContain(LEARNING_MODE_LABELS.balanced);
    expect(html).toContain(LEARNING_MODE_LABELS.focus);
    expect(html).toContain("Tìm video, kênh, chủ đề");
    expect(html).toContain("3 / 120");
    expect(html).toContain('is-mode-balanced is-active" aria-pressed="true"');

    // Removed header clutter
    expect(html).not.toContain("Dành cho bạn");
    expect(html).not.toContain("Luyện nghe dài");
    expect(html).not.toContain("topic-tabs");
    expect(html).not.toContain("<select");
    expect(html).not.toContain("Đề xuất");
  });

  it("hides learning modes outside the feed view and supports hidden state in profile view", () => {
    const savedHtml = renderToStaticMarkup(
      createElement(FeedHeader, makeHeaderProps({ showLearningModes: false })),
    );
    expect(savedHtml).not.toContain("learning-mode-segment");

    const profileHtml = renderToStaticMarkup(
      createElement(FeedHeader, makeHeaderProps({ hidden: true })),
    );
    expect(profileHtml).toContain("hidden");
  });
});

describe("mobile long-press helpers", () => {
  it("enables long-press on mobile viewports and touch devices, but not wide desktop mouse", () => {
    expect(MOBILE_SETTINGS_LONG_PRESS_MS).toBe(450);
    expect(shouldEnableMobileLongPress({ pointerType: "touch", viewportWidth: 390 })).toBe(true);
    expect(shouldEnableMobileLongPress({ pointerType: "mouse", viewportWidth: 390 })).toBe(true);
    expect(
      shouldEnableMobileLongPress({ pointerType: "touch", viewportWidth: 820, coarsePointer: true }),
    ).toBe(true);
    expect(
      shouldEnableMobileLongPress({
        pointerType: "mouse",
        viewportWidth: 1280,
        coarsePointer: false,
      }),
    ).toBe(false);
  });

  it("cancels long-press once finger movement exceeds slop threshold", () => {
    expect(
      exceededMobileLongPressSlop({ startX: 100, startY: 200, clientX: 105, clientY: 206 }),
    ).toBe(false);
    expect(
      exceededMobileLongPressSlop({ startX: 100, startY: 200, clientX: 100, clientY: 214 }),
    ).toBe(true);
    expect(
      exceededMobileLongPressSlop({ startX: 100, startY: 200, clientX: 88, clientY: 200 }),
    ).toBe(true);
  });

  it("ignores interactive controls and subtitle stack targets", () => {
    const fakeBtn = { closest: (sel: string) => (sel.includes("button") ? {} : null) };
    const fakeVideo = { closest: () => null };
    expect(isInteractiveLongPressTarget(fakeBtn as unknown as EventTarget)).toBe(true);
    expect(isInteractiveLongPressTarget(fakeVideo as unknown as EventTarget)).toBe(false);
    expect(isInteractiveLongPressTarget(null)).toBe(false);
  });

  it("dispatches native RubWebShell haptic message first and falls back to navigator.vibrate", () => {
    const postMessage = vi.fn();
    const vibrate = vi.fn();
    vi.stubGlobal("window", { ReactNativeWebView: { postMessage } });
    vi.stubGlobal("navigator", { vibrate });

    triggerMobileHaptic("medium");
    expect(postMessage).toHaveBeenCalledWith(
      JSON.stringify({ type: "rub:haptic", style: "medium" }),
    );
    expect(vibrate).not.toHaveBeenCalled();

    vi.stubGlobal("window", {});
    triggerMobileHaptic("light");
    expect(vibrate).toHaveBeenCalledWith(10);
  });

  it("splits viewport long-press into left/center/right zones in portrait and rotated landscape fullscreen", () => {
    expect(MOBILE_HOLD_SPEED_RATE).toBe(2);
    expect(MOBILE_HOLD_SPEED_DELAY_MS).toBeLessThan(MOBILE_SETTINGS_LONG_PRESS_MS);

    const portraitRect = { left: 0, top: 0, width: 390, height: 844 };
    expect(resolveMobileLongPressZone({ clientX: 60, clientY: 400, rect: portraitRect })).toBe(
      "left",
    );
    expect(resolveMobileLongPressZone({ clientX: 195, clientY: 400, rect: portraitRect })).toBe(
      "center",
    );
    expect(resolveMobileLongPressZone({ clientX: 330, clientY: 400, rect: portraitRect })).toBe(
      "right",
    );
    expect(
      resolveMobileLongPressZone({
        clientX: 100,
        clientY: 100,
        rect: { left: 0, top: 0, width: 0, height: 0 },
      }),
    ).toBe("center");

    const rotatedRect = { left: 0, top: 0, width: 390, height: 800 };
    expect(
      resolveMobileLongPressZone({ clientX: 200, clientY: 120, rect: rotatedRect, rotated90: true }),
    ).toBe("left");
    expect(
      resolveMobileLongPressZone({ clientX: 200, clientY: 400, rect: rotatedRect, rotated90: true }),
    ).toBe("center");
    expect(
      resolveMobileLongPressZone({ clientX: 200, clientY: 680, rect: rotatedRect, rotated90: true }),
    ).toBe("right");
  });

  it("steps 2x hold-rewind clock smoothly while clamping stalls and zero floor", () => {
    expect(computeHoldRewindTime({ currentSec: 10, elapsedMs: 100 })).toBeCloseTo(9.8, 5);
    expect(computeHoldRewindTime({ currentSec: 10, elapsedMs: 5000 })).toBeCloseTo(9.7, 5);
    expect(computeHoldRewindTime({ currentSec: 0.1, elapsedMs: 100 })).toBe(0);
    expect(computeHoldRewindTime({ currentSec: 5, elapsedMs: -25 })).toBe(5);
    expect(
      computeHoldStepTime({
        currentSec: 10,
        elapsedMs: 200,
        direction: "forward",
        rate: 5,
        durationSec: 10.5,
        maxElapsedMs: 250,
      }),
    ).toBeCloseTo(10.5, 5);
    expect(
      computeHoldStepTime({
        currentSec: 10,
        elapsedMs: 200,
        direction: "rewind",
        rate: 3,
        maxElapsedMs: 250,
      }),
    ).toBeCloseTo(9.4, 5);
  });

  it("orders hold-speed tiers symmetrically and resolves mirror drag gestures on right and left edges", () => {
    expect(MOBILE_HOLD_SPEED_RATES).toEqual([1.5, 2, 3, 5]);
    expect(MOBILE_HOLD_SPEED_DEFAULT_INDEX).toBe(1);
    expect(getOrderedHoldSpeedRates("forward")).toEqual([1.5, 2, 3, 5]);
    expect(getOrderedHoldSpeedRates("rewind")).toEqual([5, 3, 2, 1.5]);

    const edgeMin = 0;
    const edgeMax = 390;

    // Right edge (forward): right increases (2 -> 3 -> 5), left decreases (2 -> 1.5)
    const rightUp3 = resolveHoldSeekSpeed({
      currentIndex: 1,
      anchorPos: 310,
      pointerPos: 338,
      edgeMin,
      edgeMax,
      direction: "forward",
    });
    expect(rightUp3.rate).toBe(3);
    const rightUp5 = resolveHoldSeekSpeed({
      currentIndex: rightUp3.index,
      anchorPos: rightUp3.anchorPos,
      pointerPos: 366,
      edgeMin,
      edgeMax,
      direction: "forward",
      stepOut: rightUp3.stepOut,
    });
    expect(rightUp5.rate).toBe(5);
    const rightDown15 = resolveHoldSeekSpeed({
      currentIndex: 1,
      anchorPos: 310,
      pointerPos: 282,
      edgeMin,
      edgeMax,
      direction: "forward",
    });
    expect(rightDown15.rate).toBe(1.5);

    // Left edge (rewind): exact mirror — left increases (2 -> 3 -> 5), right decreases (2 -> 1.5)
    const leftUp3 = resolveHoldSeekSpeed({
      currentIndex: 1,
      anchorPos: 80,
      pointerPos: 52,
      edgeMin,
      edgeMax,
      direction: "rewind",
    });
    expect(leftUp3.rate).toBe(3);
    const leftUp5 = resolveHoldSeekSpeed({
      currentIndex: leftUp3.index,
      anchorPos: leftUp3.anchorPos,
      pointerPos: 24,
      edgeMin,
      edgeMax,
      direction: "rewind",
      stepOut: leftUp3.stepOut,
    });
    expect(leftUp5.rate).toBe(5);
    const leftDown15 = resolveHoldSeekSpeed({
      currentIndex: 1,
      anchorPos: 80,
      pointerPos: 108,
      edgeMin,
      edgeMax,
      direction: "rewind",
    });
    expect(leftDown15.rate).toBe(1.5);
  });

  it("applies hysteresis, edge-aware outward compression, and soft anchor follow past 1.5x", () => {
    // Hysteresis prevents flicker when pulling back slightly from 3x (338 -> 334 stays 3x; 331 drops to 2x)
    expect(
      resolveHoldSeekSpeed({
        currentIndex: 2,
        anchorPos: 310,
        pointerPos: 334,
        edgeMin: 0,
        edgeMax: 390,
        direction: "forward",
      }).rate,
    ).toBe(3);
    expect(
      resolveHoldSeekSpeed({
        currentIndex: 2,
        anchorPos: 310,
        pointerPos: 331,
        edgeMin: 0,
        edgeMax: 390,
        direction: "forward",
      }).rate,
    ).toBe(2);

    // Compresses outward step when starting close to bezel, keeping a minimum jitter floor
    const nearEdgeStep = computeHoldSpeedOutwardStep({
      anchorPos: 344,
      edgeMin: 0,
      edgeMax: 390,
      direction: "forward",
    });
    expect(nearEdgeStep).toBe(20);
    expect(nearEdgeStep).toBeLessThan(MOBILE_HOLD_SPEED_STEP_PX);
    expect(
      computeHoldSpeedOutwardStep({
        anchorPos: 382,
        edgeMin: 0,
        edgeMax: 390,
        direction: "forward",
      }),
    ).toBe(MOBILE_HOLD_SPEED_MIN_STEP_PX);

    // Soft-follow anchor lets a hold started near the bezel reach 3x/5x after sliding inward then back out
    const slidIn = resolveHoldSeekSpeed({
      currentIndex: 1,
      anchorPos: 380,
      pointerPos: 290,
      edgeMin: 0,
      edgeMax: 390,
      direction: "forward",
    });
    expect(slidIn.rate).toBe(1.5);
    expect(slidIn.anchorPos).toBe(338);
    // Idempotent for identical coordinates (e.g., duplicate pointermove + touchmove)
    expect(
      resolveHoldSeekSpeed({
        currentIndex: slidIn.index,
        anchorPos: slidIn.anchorPos,
        pointerPos: 290,
        edgeMin: 0,
        edgeMax: 390,
        direction: "forward",
        stepOut: slidIn.stepOut,
      }),
    ).toEqual(slidIn);
    expect(
      resolveHoldSeekSpeed({
        currentIndex: slidIn.index,
        anchorPos: slidIn.anchorPos,
        pointerPos: 385,
        edgeMin: 0,
        edgeMax: 390,
        direction: "forward",
        stepOut: slidIn.stepOut,
      }).rate,
    ).toBe(5);

    // Scales HLS forward buffer safely during hold fast-forward
    expect(resolveHoldSeekHlsBufferSeconds(1.5, 8)).toBe(9);
    expect(resolveHoldSeekHlsBufferSeconds(2, 8)).toBe(12);
    expect(resolveHoldSeekHlsBufferSeconds(3, 8)).toBe(18);
    expect(resolveHoldSeekHlsBufferSeconds(5, 8)).toBe(24);
  });
});

describe("playback scrubber helpers", () => {
  it("clamps seek targets and resolves safe seekable durations for native HLS edge cases", () => {
    expect(clampSeekTime(-4, 40)).toBe(0);
    expect(clampSeekTime(55, 40)).toBe(40);
    expect(clampSeekTime(Number.NaN, 40)).toBe(0);
    expect(clampSeekTime(10, 0)).toBe(0);

    const makeRanges = (end: number) => ({ length: 1, end: () => end });
    expect(resolveSeekableDuration({ duration: 42, seekable: makeRanges(41.96) }, 42, 42)).toBe(
      41.96,
    );
    // Keep full duration if browser only reports an early partial seekable range
    expect(resolveSeekableDuration({ duration: 42, seekable: makeRanges(4) }, 42, 42)).toBe(42);
    // Handle native HLS Infinity duration before VOD endlist finishes parsing
    expect(
      resolveSeekableDuration({ duration: Number.POSITIVE_INFINITY, seekable: makeRanges(63.5) }),
    ).toBe(63.5);
    // Fall back gracefully when metadata or seekable getter throws
    expect(
      resolveSeekableDuration(
        {
          duration: Number.NaN,
          seekable: {
            length: 1,
            end: () => {
              throw new RangeError("IndexSizeError");
            },
          },
        },
        0,
        30,
      ),
    ).toBe(30);
    expect(resolveSeekableDuration(null, 0, null)).toBe(0);
  });

  it("maps tap/drag coordinates to timestamps across standard and rotated 90deg bars", () => {
    const rect = { left: 20, top: 700, width: 300, height: 36 };
    expect(resolveScrubberTimeFromPoint({ clientX: 20, clientY: 718, rect, duration: 60 })).toBe(0);
    expect(resolveScrubberTimeFromPoint({ clientX: 170, clientY: 710, rect, duration: 60 })).toBe(
      30,
    );
    expect(resolveScrubberTimeFromPoint({ clientX: 400, clientY: 718, rect, duration: 60 })).toBe(
      60,
    );
    expect(resolveScrubberTimeFromPoint({ clientX: -10, clientY: 718, rect, duration: 60 })).toBe(
      0,
    );

    const rotated = { left: 10, top: 40, width: 32, height: 600 };
    expect(
      resolveScrubberTimeFromPoint({
        clientX: 25,
        clientY: 190,
        rect: rotated,
        duration: 100,
        rotated90: true,
      }),
    ).toBe(25);
    expect(
      resolveScrubberTimeFromPoint({
        clientX: 25,
        clientY: 40,
        rect: { left: 0, top: 0, width: 0, height: 0 },
        duration: 100,
        fallbackSec: 12,
      }),
    ).toBe(12);
  });

  it("computes keyboard slider seek targets", () => {
    expect(resolveScrubberKeyboardTarget({ key: "ArrowRight", currentSec: 10, duration: 60 })).toBe(
      15,
    );
    expect(resolveScrubberKeyboardTarget({ key: "ArrowLeft", currentSec: 2, duration: 60 })).toBe(
      0,
    );
    expect(resolveScrubberKeyboardTarget({ key: "PageUp", currentSec: 10, duration: 200 })).toBe(
      30,
    );
    expect(resolveScrubberKeyboardTarget({ key: "Home", currentSec: 25, duration: 60 })).toBe(0);
    expect(resolveScrubberKeyboardTarget({ key: "End", currentSec: 25, duration: 60 })).toBe(60);
    expect(resolveScrubberKeyboardTarget({ key: "Enter", currentSec: 25, duration: 60 })).toBeNull();
  });
});

describe("MobilePlaybackSheet", () => {
  it("renders TikTok-style bottom sheet controls for video playback, quality, subtitles, and profile", () => {
    const html = renderToStaticMarkup(createElement(MobilePlaybackSheet, makeSheetProps()));

    expect(html).toContain('role="dialog"');
    expect(html).toContain("Cài đặt phát");
    expect(html).toContain("Xem sạch");
    expect(html).toContain("Tự cuộn");
    expect(html).toContain("Tắt tiếng");
    expect(html).toContain("Toàn màn hình");
    expect(html).toContain("0.75x");
    expect(html).toContain("2x");
    expect(html).toContain("Tự động · 1080p");
    expect(html).toContain("Bản gốc");
    expect(html).toContain("Hiển thị phụ đề");
    expect(html).toContain("Danh sách phụ đề");
    expect(html).toContain("Cài đặt phụ đề");
    expect(html).toContain("Đổi track phụ đề");
    expect(html).toContain("Xem hồ sơ kênh @nhathao");
    expect(html).toContain("Chi tiết &amp; bản chép lời");
    expect(html).toContain("Giữ giữa: cài đặt · Trái/phải: tua (trượt 1.5x–5x)");
  });

  it("renders carousel toggles and hides video speed/quality when used in carousel player", () => {
    const html = renderToStaticMarkup(
      createElement(
        MobilePlaybackSheet,
        makeSheetProps({
          playbackRate: undefined,
          onSelectPlaybackRate: undefined,
          hasHls: false,
          onSelectQualityMode: undefined,
          hasSubtitles: false,
          isCarousel: true,
          autoSlide: true,
          onAutoSlideChange: () => undefined,
          hasLivePhoto: true,
          liveMotionEnabled: true,
          onLiveMotionChange: () => undefined,
        }),
      ),
    );

    expect(html).toContain("Tự lướt ảnh");
    expect(html).toContain("Ảnh Live");
    expect(html).not.toContain("Tốc độ phát");
    expect(html).not.toContain("Chất lượng");
    expect(html).not.toContain("Phụ đề học ngôn ngữ");
  });

  it("renders nothing when closed", () => {
    const html = renderToStaticMarkup(
      createElement(MobilePlaybackSheet, makeSheetProps({ open: false })),
    );
    expect(html).toBe("");
  });
});

describe("VideoCard avatar-to-profile & clean view controls", () => {
  it("renders creator avatar button on right rail and @creator button when onOpenCreator is provided", () => {
    const html = renderToStaticMarkup(
      createElement(
        SubtitleSettingsProvider,
        { userId: "owner" },
        createElement(VideoCard, {
          video: SAMPLE_VIDEO,
          active: true,
          preloadMode: "active",
          muted: false,
          onMutedChange: () => undefined,
          captionsEnabled: true,
          onCaptionsChange: () => undefined,
          playbackRate: 1,
          onPlaybackRateChange: () => undefined,
          autoNext: false,
          onAutoNextChange: () => undefined,
          cleanView: false,
          onCleanViewChange: () => undefined,
          liked: false,
          onToggleLike: () => undefined,
          saved: false,
          onToggleSave: () => undefined,
          index: 0,
          onDetails: () => undefined,
          onOpenCreator: () => undefined,
        }),
      ),
    );

    expect(html).toContain('class="rail-avatar-btn"');
    expect(html).toContain('aria-label="Mở hồ sơ kênh @xiaoli"');
    expect(html).toContain('class="creator-name creator-name-btn"');
    expect(html).toContain('class="od-mobile-sub-rail"');
    // Compact CC toggle only — Sub list & full settings moved to TikTok long-press sheet
    expect(html).not.toContain("Mở danh sách phụ đề");
    expect(html).not.toContain("Mở cài đặt phụ đề");
  });

  it("renders creator avatar button inside CreatorFeedPlayer so tapping avatar returns to creator profile", () => {
    const html = renderToStaticMarkup(
      createElement(
        SubtitleSettingsProvider,
        { userId: "owner" },
        createElement(CreatorFeedPlayer, {
          creatorName: "xiaoli",
          items: [SAMPLE_VIDEO],
          initialIndex: 0,
          onBack: () => undefined,
          muted: false,
          onMutedChange: () => undefined,
          volume: 1,
          onVolumeChange: () => undefined,
          captionsEnabled: true,
          onCaptionsChange: () => undefined,
          playbackRate: 1,
          onPlaybackRateChange: () => undefined,
          autoNext: false,
          onAutoNextChange: () => undefined,
          cleanView: false,
          onCleanViewChange: () => undefined,
          likedSet: new Set<string>(),
          savedSet: new Set<string>(),
          onToggleLike: () => undefined,
          onToggleSave: () => undefined,
          onDetails: () => undefined,
          onWatchCommit: () => undefined,
        }),
      ),
    );

    expect(html).toContain('class="rail-avatar-btn"');
    expect(html).toContain('aria-label="Mở hồ sơ kênh @xiaoli"');
    expect(html).toContain('class="creator-name creator-name-btn"');
  });

  it("shows restore-UI control and hides mobile sub rail in clean view", () => {
    const html = renderToStaticMarkup(
      createElement(
        SubtitleSettingsProvider,
        { userId: "owner" },
        createElement(VideoCard, {
          video: SAMPLE_VIDEO,
          active: true,
          preloadMode: "active",
          muted: false,
          onMutedChange: () => undefined,
          captionsEnabled: true,
          onCaptionsChange: () => undefined,
          playbackRate: 1,
          onPlaybackRateChange: () => undefined,
          autoNext: false,
          onAutoNextChange: () => undefined,
          cleanView: true,
          onCleanViewChange: () => undefined,
          liked: false,
          onToggleLike: () => undefined,
          saved: false,
          onToggleSave: () => undefined,
          index: 0,
          onDetails: () => undefined,
          onOpenCreator: () => undefined,
        }),
      ),
    );

    expect(html).toContain("Hiện giao diện");
    expect(html).not.toContain('class="od-mobile-sub-rail"');
  });

  it("keeps the actual machine volume level on VolumeControl while browser autoplay is blocked", () => {
    const html = renderToStaticMarkup(
      createElement(VolumeControl, {
        displayedVolume: 0.39,
        autoplayBlocked: true,
        systemSynced: true,
        systemSource: "macos",
        onToggleMute: () => undefined,
        onChangeVolume: () => undefined,
      }),
    );

    expect(html).toContain(">39%<");
    expect(html).toContain('aria-valuenow="39"');
    expect(html).toContain(">Mac<");
    expect(html).toContain('aria-label="Mở âm thanh (trình duyệt đang tạm chặn tự phát)"');
  });
});
