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
import {
  exceededMobileLongPressSlop,
  isInteractiveLongPressTarget,
  MOBILE_SETTINGS_LONG_PRESS_MS,
  shouldEnableMobileLongPress,
  triggerMobileHaptic,
} from "../src/lib/mobile-long-press.js";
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
});
