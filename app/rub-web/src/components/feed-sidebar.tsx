import {
  Bookmark,
  Compass,
  FolderOpen,
  Headphones,
  Home,
  PanelLeftClose,
  PanelLeftOpen,
  Shuffle,
  SlidersHorizontal,
  Sparkles,
  User,
} from "lucide-react";
import type {
  AuthUser,
  FeedDurationTier,
  MediaFormatFilter,
  Platform,
  SortMode,
  TopicsResponse,
} from "../../shared/contracts";
import { getInitials, platformName } from "../lib/format";

export type SidebarViewMode = "feed" | "saved" | "profile";

export interface FeedSidebarProps {
  collapsed: boolean;
  isOverlay: boolean;
  onToggleCollapsed: () => void;
  onExpandSidebar: () => void;
  onCloseOverlay: () => void;
  viewMode: SidebarViewMode;
  topic: string | undefined;
  platform: Platform | undefined;
  mediaFormat: MediaFormatFilter | undefined;
  durationTier: FeedDurationTier;
  sort: SortMode;
  topicsData: TopicsResponse | null;
  savedCount: number;
  user: AuthUser | null;
  onResetHome: () => void;
  onSelectTopic: (topicId?: string) => void;
  onOpenLongListening: () => void;
  onOpenProfile: () => void;
  onOpenSaved: () => void;
  onSelectRandom: () => void;
  onSelectPlatform: (platform?: Platform) => void;
  onSelectMediaFormat: (format?: MediaFormatFilter) => void;
}

export function FeedSidebar({
  collapsed,
  isOverlay,
  onToggleCollapsed,
  onExpandSidebar,
  onCloseOverlay,
  viewMode,
  topic,
  platform,
  mediaFormat,
  durationTier,
  sort,
  topicsData,
  savedCount,
  user,
  onResetHome,
  onSelectTopic,
  onOpenLongListening,
  onOpenProfile,
  onOpenSaved,
  onSelectRandom,
  onSelectPlatform,
  onSelectMediaFormat,
}: FeedSidebarProps) {
  const sidebarTopics = topicsData?.topics ?? [];
  const activeFilters: string[] = [];
  if (platform) activeFilters.push(platformName(platform));
  if (mediaFormat) {
    const matchedFormat = topicsData?.formats.find((entry) => entry.format === mediaFormat);
    activeFilters.push(matchedFormat?.label ?? mediaFormat);
  }
  if (topic) {
    const matchedTopic = sidebarTopics.find((entry) => entry.id === topic);
    activeFilters.push(matchedTopic?.label ?? topic);
  }
  const hasActiveFilters = activeFilters.length > 0;
  const filterRailTitle = hasActiveFilters
    ? `Mở bộ lọc & chủ đề (đang lọc: ${activeFilters.join(", ")})`
    : "Mở bộ lọc nền tảng, định dạng & chủ đề";

  const forYouSelected =
    viewMode === "feed" && !topic && durationTier === "all" && sort !== "random";
  const longListeningSelected = viewMode === "feed" && durationTier === "long";
  const profileSelected = viewMode === "profile";
  const savedSelected = viewMode === "saved";
  const randomSelected = viewMode === "feed" && sort === "random";

  const forYouLabel = topicsData
    ? `Dành cho bạn (${topicsData.totalVideos})`
    : "Dành cho bạn";
  const profileLabel = user ? `Hồ sơ & AI (@${user.userId})` : "Hồ sơ & AI";
  const savedLabel = `Đã lưu (${savedCount})`;

  const runNavAction = (action: () => void) => {
    action();
    if (isOverlay) onCloseOverlay();
  };

  return (
    <>
      {isOverlay && (
        <div
          className="sidebar-backdrop"
          aria-hidden="true"
          onClick={onCloseOverlay}
        />
      )}

      <aside
        id="rub-sidebar"
        className={`sidebar${collapsed ? " is-collapsed" : ""}${isOverlay ? " is-overlay" : ""}`}
        aria-label="Điều hướng kho video"
      >
        <div className="sidebar-header">
          {!collapsed && (
            <a
              href="/"
              className="brand"
              aria-label="Rub trang chủ"
              onClick={(event) => {
                event.preventDefault();
                runNavAction(onResetHome);
              }}
            >
              <span className="brand-icon">r/</span>
              <span className="brand-name">rub</span>
            </a>
          )}
          <button
            type="button"
            className="sidebar-toggle-btn"
            onClick={onToggleCollapsed}
            aria-expanded={!collapsed}
            aria-controls="rub-sidebar"
            aria-label={collapsed ? "Mở rộng thanh bên" : "Thu gọn thanh bên"}
            title={collapsed ? "Mở rộng thanh bên ([)" : "Thu gọn thanh bên ([)"}
          >
            {collapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={17} />}
          </button>
        </div>

        <div className="sidebar-scroll">
          <nav className="desktop-nav" aria-label="Mục chính">
            <button
              type="button"
              className={`nav-item ${forYouSelected ? "selected" : ""}`}
              aria-current={forYouSelected ? "page" : undefined}
              aria-label={forYouLabel}
              title={forYouLabel}
              onClick={() => runNavAction(() => onSelectTopic(undefined))}
            >
              <Home size={18} />
              {!collapsed && (
                <>
                  <span className="nav-item-label">Dành cho bạn</span>
                  {topicsData && (
                    <span className="nav-count">{topicsData.totalVideos}</span>
                  )}
                </>
              )}
            </button>

            <button
              type="button"
              className={`nav-item ${longListeningSelected ? "selected" : ""}`}
              aria-current={longListeningSelected ? "page" : undefined}
              aria-label="Luyện nghe dài (≥3 phút)"
              title="Luyện nghe dài (≥3 phút)"
              onClick={() => runNavAction(onOpenLongListening)}
            >
              <Headphones size={18} />
              {!collapsed && (
                <>
                  <span className="nav-item-label">Luyện nghe dài</span>
                  <span className="nav-count nav-count-accent">≥3p</span>
                </>
              )}
            </button>

            <button
              type="button"
              className={`nav-item ${profileSelected ? "selected" : ""}`}
              aria-current={profileSelected ? "page" : undefined}
              aria-label={profileLabel}
              title={profileLabel}
              onClick={() => runNavAction(onOpenProfile)}
            >
              <User size={18} />
              {!collapsed && (
                <>
                  <span className="nav-item-label">Hồ sơ & AI</span>
                  {user && <span className="nav-count">@{user.userId}</span>}
                </>
              )}
            </button>

            <button
              type="button"
              className={`nav-item ${savedSelected ? "selected" : ""}`}
              aria-current={savedSelected ? "page" : undefined}
              aria-label={savedLabel}
              title={savedLabel}
              onClick={() => runNavAction(onOpenSaved)}
            >
              <Bookmark size={18} />
              {!collapsed && (
                <>
                  <span className="nav-item-label">Đã lưu</span>
                  <span className="nav-count">{savedCount}</span>
                </>
              )}
            </button>

            <button
              type="button"
              className={`nav-item ${randomSelected ? "selected" : ""}`}
              aria-current={randomSelected ? "page" : undefined}
              aria-label="Lướt ngẫu nhiên"
              title="Lướt ngẫu nhiên"
              onClick={() => runNavAction(onSelectRandom)}
            >
              <Shuffle size={18} />
              {!collapsed && <span className="nav-item-label">Lướt ngẫu nhiên</span>}
            </button>
          </nav>

          {collapsed ? (
            <div className="sidebar-rail-extra">
              <div className="sidebar-rail-divider" aria-hidden="true" />
              <button
                type="button"
                className={`nav-item sidebar-rail-filter-btn ${hasActiveFilters ? "has-active-filters" : ""}`}
                aria-label={filterRailTitle}
                title={filterRailTitle}
                onClick={onExpandSidebar}
              >
                <SlidersHorizontal size={18} />
                {hasActiveFilters && (
                  <span className="sidebar-filter-dot" aria-hidden="true" />
                )}
              </button>
            </div>
          ) : (
            <>
              {topicsData && topicsData.platforms.length > 0 && (
                <section className="sidebar-section" aria-label="Nền tảng gốc">
                  <div className="sidebar-section-label">Nền tảng gốc</div>
                  <div className="platform-filter-grid">
                    <button
                      type="button"
                      className={`platform-chip ${!platform ? "active" : ""}`}
                      aria-pressed={!platform}
                      onClick={() => onSelectPlatform(undefined)}
                    >
                      Tất cả
                    </button>
                    {topicsData.platforms.map((entry) => (
                      <button
                        key={entry.platform}
                        type="button"
                        className={`platform-chip ${platform === entry.platform ? "active" : ""}`}
                        aria-pressed={platform === entry.platform}
                        onClick={() =>
                          onSelectPlatform(
                            platform === entry.platform ? undefined : entry.platform,
                          )
                        }
                      >
                        <span>{platformName(entry.platform)}</span>
                        <span className="platform-chip-count">{entry.count}</span>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {topicsData && topicsData.formats.length > 1 && (
                <section className="sidebar-section" aria-label="Định dạng bài đăng">
                  <div className="sidebar-section-label">Định dạng bài đăng</div>
                  <div className="platform-filter-grid">
                    <button
                      type="button"
                      className={`platform-chip ${!mediaFormat ? "active" : ""}`}
                      aria-pressed={!mediaFormat}
                      onClick={() => onSelectMediaFormat(undefined)}
                    >
                      Tất cả
                    </button>
                    {topicsData.formats.map((entry) => (
                      <button
                        key={entry.format}
                        type="button"
                        className={`platform-chip ${mediaFormat === entry.format ? "active" : ""}`}
                        aria-pressed={mediaFormat === entry.format}
                        onClick={() =>
                          onSelectMediaFormat(
                            mediaFormat === entry.format ? undefined : entry.format,
                          )
                        }
                      >
                        <span>{entry.label}</span>
                        <span className="platform-chip-count">{entry.count}</span>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {sidebarTopics.length > 0 && (
                <section className="sidebar-section" aria-label="Chủ đề trong kho">
                  <div className="sidebar-section-label">Chủ đề trong kho</div>
                  <nav className="desktop-nav">
                    {sidebarTopics.map((entry) => {
                      const isTopicSelected = viewMode === "feed" && topic === entry.id;
                      const topicTitle = `${entry.label} (${entry.count})`;
                      return (
                        <button
                          key={entry.id}
                          type="button"
                          className={`nav-item ${isTopicSelected ? "selected" : ""}`}
                          aria-current={isTopicSelected ? "page" : undefined}
                          title={topicTitle}
                          onClick={() => runNavAction(() => onSelectTopic(entry.id))}
                        >
                          {entry.kind === "topic" ? (
                            <Sparkles size={16} />
                          ) : entry.kind === "unclassified" ? (
                            <FolderOpen size={16} />
                          ) : (
                            <Compass size={16} />
                          )}
                          <span className="nav-item-label">{entry.label}</span>
                          <span className="nav-count">{entry.count}</span>
                        </button>
                      );
                    })}
                  </nav>
                </section>
              )}
            </>
          )}
        </div>

        <div className="sidebar-footer">
          {user && (
            <button
              type="button"
              className={`sidebar-account-pill${collapsed ? " is-compact" : ""}`}
              onClick={() => runNavAction(onOpenProfile)}
              aria-label={`Mở hồ sơ ${user.displayName}`}
              title={`${user.displayName} (@${user.userId}) · Xem AI gu`}
            >
              <span className="sidebar-account-avatar">{getInitials(user.displayName)}</span>
              {!collapsed && (
                <span className="sidebar-account-meta">
                  <strong>{user.displayName}</strong>
                  <em>@{user.userId} · Xem AI gu</em>
                </span>
              )}
            </button>
          )}
          {!collapsed && (
            <span className="sidebar-meta-line">
              {typeof window !== "undefined" &&
              window.location.hostname &&
              window.location.hostname !== "127.0.0.1" &&
              window.location.hostname !== "localhost"
                ? window.location.hostname
                : "rub.onlydict.com"}{" "}
              · {topicsData ? `${topicsData.totalVideos} video` : "Đang kết nối"}
            </span>
          )}
        </div>
      </aside>
    </>
  );
}
