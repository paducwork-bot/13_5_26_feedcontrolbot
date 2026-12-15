import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TopicsResponse } from "../shared/contracts.js";
import { FeedSidebar, type FeedSidebarProps } from "../src/components/feed-sidebar.js";

const SAMPLE_TOPICS: TopicsResponse = {
  totalVideos: 4352,
  topics: [
    { id: "nhay", label: "Nhảy", count: 812, kind: "topic" },
    { id: "skits", label: "Skits", count: 540, kind: "topic" },
  ],
  platforms: [
    { platform: "tiktok", count: 2263 },
    { platform: "douyin", count: 2038 },
    { platform: "youtube", count: 51 },
  ],
  formats: [
    { format: "video", label: "Video", count: 4086 },
    { format: "carousel", label: "Ảnh lướt", count: 204 },
    { format: "live_photo", label: "Ảnh Live", count: 62 },
  ],
};

function makeProps(overrides: Partial<FeedSidebarProps> = {}): FeedSidebarProps {
  return {
    collapsed: false,
    isOverlay: false,
    onToggleCollapsed: () => undefined,
    onExpandSidebar: () => undefined,
    onCloseOverlay: () => undefined,
    viewMode: "feed",
    topic: undefined,
    platform: undefined,
    mediaFormat: undefined,
    durationTier: "all",
    sort: "recommended",
    topicsData: SAMPLE_TOPICS,
    savedCount: 14,
    user: {
      userId: "owner",
      displayName: "Anh Đức (Chính)",
      role: "owner",
    },
    onResetHome: () => undefined,
    onSelectTopic: () => undefined,
    onOpenLongListening: () => undefined,
    onOpenProfile: () => undefined,
    onOpenSaved: () => undefined,
    onSelectRandom: () => undefined,
    onSelectPlatform: () => undefined,
    onSelectMediaFormat: () => undefined,
    ...overrides,
  };
}

describe("FeedSidebar", () => {
  it("renders expanded navigation with full labels, counts, clean initials, and collapse button", () => {
    const html = renderToStaticMarkup(createElement(FeedSidebar, makeProps()));

    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-label="Thu gọn thanh bên"');
    expect(html).toContain("Dành cho bạn");
    expect(html).toContain(">4352<");
    expect(html).toContain("Luyện nghe dài");
    expect(html).toContain(">≥3p<");
    expect(html).toContain("Hồ sơ &amp; AI");
    expect(html).toContain(">@owner<");
    expect(html).toContain("Đã lưu");
    expect(html).toContain(">14<");
    expect(html).toContain("Nhảy");
    expect(html).toContain(">812<");
    expect(html).toContain("Skits");
    expect(html).toContain(">540<");
    expect(html).toContain("Anh Đức (Chính)");
    expect(html).toContain(">AĐ<");
    expect(html).not.toContain(">A(<");
    expect(html).toContain("rub.onlydict.com · 4352 video");
    expect(html).not.toContain("sidebar-backdrop");
  });

  it("renders collapsed rail with expand toggle, descriptive labels, filter indicator, and compact avatar", () => {
    const html = renderToStaticMarkup(
      createElement(FeedSidebar, makeProps({ collapsed: true, platform: "tiktok" })),
    );

    expect(html).toContain("sidebar is-collapsed");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Mở rộng thanh bên"');
    expect(html).toContain('title="Dành cho bạn (4352)"');
    expect(html).toContain('title="Đã lưu (14)"');
    expect(html).toContain("sidebar-filter-dot");
    expect(html).toContain("đang lọc: TikTok");
    expect(html).toContain("sidebar-account-pill is-compact");
    expect(html).not.toContain("Nền tảng gốc");
  });

  it("renders overlay backdrop when open in compact overlay mode", () => {
    const html = renderToStaticMarkup(
      createElement(FeedSidebar, makeProps({ collapsed: false, isOverlay: true })),
    );

    expect(html).toContain("sidebar-backdrop");
    expect(html).toContain("sidebar is-overlay");
  });
});
