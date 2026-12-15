import {
  Activity,
  ArrowRightLeft,
  Bookmark,
  Brain,
  Calendar,
  ChevronRight,
  Clock,
  Compass,
  ExternalLink,
  Eye,
  EyeOff,
  Flame,
  Gauge,
  Heart,
  KeyRound,
  LogOut,
  Play,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  TrendingDown,
  UserCog,
  Zap,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import {
  type AuthUser,
  type Gender,
  LEARNING_MODE_LABELS,
  type PersonalProfileResponse,
  type Platform,
  type ProfileAffinityItem,
  type RecoPhase,
  type RecoSlotType,
} from "../../shared/contracts";
import { ApiError, api } from "../lib/api";
import { LearningProfilePanel } from "./learning-profile-panel";
import {
  formatPlaybackTime,
  formatRelativeTimeVi,
  formatSignedScore,
  getInitials,
  platformName,
} from "../lib/format";

export interface PersonalProfileViewProps {
  authUser: AuthUser | null;
  authRequired: boolean;
  isLoopback: boolean;
  accountCount: number;
  onSwitchAccount: (user: AuthUser) => void;
  onLogout: () => Promise<void>;
  onOpenCreator: (creatorId: string, fallbackName?: string, fallbackPlatform?: Platform) => void;
  onOpenSaved: () => void;
  onPlayVideo: (
    videoKey: string,
    creatorId: string,
    creatorName?: string,
    platform?: Platform,
  ) => void;
}

const SLOT_META: Record<RecoSlotType, { label: string; className: string }> = {
  exploit: { label: "Bám gu", className: "slot-exploit" },
  relief: { label: "Đổi vị", className: "slot-relief" },
  explore: { label: "Khám phá", className: "slot-explore" },
  fresh: { label: "Mới nạp", className: "slot-fresh" },
};

const PHASE_TONE: Record<RecoPhase, string> = {
  cold_start: "phase-cold",
  balanced: "phase-balanced",
  relief_needed: "phase-relief",
  mood_pivot: "phase-pivot",
  focus_flow: "phase-flow",
  hedonic_drift: "phase-hedonic",
  study_aversion: "phase-aversion",
  confidence_boost: "phase-confidence",
};

const TIMEZONE_OPTIONS = [
  { value: "Asia/Ho_Chi_Minh", label: "Việt Nam (UTC+7)" },
  { value: "Asia/Bangkok", label: "Thái Lan (UTC+7)" },
  { value: "Asia/Singapore", label: "Singapore (UTC+8)" },
  { value: "Asia/Shanghai", label: "Trung Quốc (UTC+8)" },
  { value: "Asia/Tokyo", label: "Nhật Bản (UTC+9)" },
  { value: "Asia/Seoul", label: "Hàn Quốc (UTC+9)" },
  { value: "Europe/Berlin", label: "Đức / Châu Âu (CET)" },
  { value: "Europe/London", label: "Anh (GMT/BST)" },
  { value: "America/New_York", label: "Mỹ Đông (EST/EDT)" },
  { value: "America/Los_Angeles", label: "Mỹ Tây (PST/PDT)" },
  { value: "UTC", label: "UTC" },
] as const;

const EVENT_META: Record<
  PersonalProfileResponse["recentEvents"][number]["eventType"],
  { label: string; tone: string }
> = {
  watch: { label: "Xem", tone: "neutral" },
  like: { label: "Thích", tone: "pos" },
  unlike: { label: "Bỏ thích", tone: "warn" },
  save: { label: "Lưu", tone: "accent" },
  unsave: { label: "Bỏ lưu", tone: "warn" },
  details: { label: "Chi tiết", tone: "neutral" },
  creator_visit: { label: "Vào kênh", tone: "pos" },
  external_open: { label: "Mở nguồn", tone: "accent" },
};

function formatWatchMicroTags(
  ev: PersonalProfileResponse["recentEvents"][number],
): string[] {
  const sig = ev.signals;
  if (!sig) return [];
  const tags: string[] = [];
  if (sig.returnedFromNext) tags.push("↩ Quay lại");
  if (sig.pauseCount && sig.pauseCount > 0) {
    tags.push(
      sig.pauseSec && sig.pauseSec >= 1
        ? `⏸${sig.pauseCount} (${Math.round(sig.pauseSec)}s)`
        : `⏸${sig.pauseCount}`,
    );
  }
  if (sig.seekBackCount && sig.seekBackCount > 0) tags.push(`⏪${sig.seekBackCount}`);
  if (sig.unmuteCount && sig.unmuteCount > 0) tags.push("🔊 Mở tiếng");
  if (sig.volumeUpCount && sig.volumeUpCount > 0) tags.push("🔊+");
  if (sig.volumeDownCount && sig.volumeDownCount > 0) tags.push("🔉-");
  if (sig.muteCount && sig.muteCount > 0) tags.push("🔇");
  if (sig.fullscreenEntered) tags.push("⛶ Toàn màn hình");
  if (sig.slowdownUsed) tags.push("🐢 Chậm");
  if (sig.subtitleInteractions && sig.subtitleInteractions > 0) {
    tags.push(`Sub×${sig.subtitleInteractions}`);
  }
  if (sig.carouselSwipes && sig.carouselSwipes > 0) tags.push(`Lướt ${sig.carouselSwipes} ảnh`);
  if (sig.livePhotoHolds && sig.livePhotoHolds > 0) tags.push("Live giữ");
  if (sig.exitDirection === "prev" && (sig.dwellSec ?? ev.watchSec) < 2.2) {
    tags.push("Lướt lố quay lại");
  }
  return tags;
}

function AffinityBarList({
  items,
  emptyText,
  onSelectCreator,
}: {
  items: readonly ProfileAffinityItem[];
  emptyText: string;
  onSelectCreator?: (item: ProfileAffinityItem) => void;
}) {
  if (items.length === 0) {
    return <p className="profile-muted-empty">{emptyText}</p>;
  }
  return (
    <div className="affinity-bars">
      {items.map((item) => {
        const pct = Math.min(100, Math.round((Math.abs(item.score) / 1.2) * 100));
        const isPos = item.score >= 0;
        const clickable = Boolean(onSelectCreator && item.creatorId);
        return (
          <div key={`${item.value}`} className="affinity-bar-row">
            <div className="affinity-bar-head">
              {clickable ? (
                <button
                  type="button"
                  className="affinity-creator-link"
                  onClick={() => onSelectCreator?.(item)}
                >
                  <span>@{item.label}</span>
                  {item.platform && (
                    <em className="affinity-plat-mini">{platformName(item.platform)}</em>
                  )}
                  <ChevronRight size={13} />
                </button>
              ) : (
                <span className="affinity-bar-label" title={item.value}>
                  {item.label}
                  {typeof item.positives === "number" && typeof item.negatives === "number" && (
                    <em className="affinity-counts">
                      ({item.positives}+ / {item.negatives}-)
                    </em>
                  )}
                </span>
              )}
              <span className={`affinity-score ${isPos ? "is-pos" : "is-neg"}`}>
                {formatSignedScore(item.score)}
              </span>
            </div>
            <div className="affinity-bar-track" aria-hidden="true">
              <div
                className={`affinity-bar-fill ${isPos ? "is-pos" : "is-neg"}`}
                style={{ width: `${Math.max(4, pct)}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function PersonalProfileView({
  authUser,
  authRequired,
  isLoopback,
  accountCount,
  onSwitchAccount,
  onLogout,
  onOpenCreator,
  onOpenSaved,
  onPlayVideo,
}: PersonalProfileViewProps) {
  const [data, setData] = useState<PersonalProfileResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");

  const [tasteTab, setTasteTab] = useState<"core" | "details">("core");
  const [showFormulaNumbers, setShowFormulaNumbers] = useState(false);

  const [editOpen, setEditOpen] = useState(false);
  const [birthDateInput, setBirthDateInput] = useState("");
  const [genderInput, setGenderInput] = useState<Gender>("unspecified");
  const [timezoneInput, setTimezoneInput] = useState("Asia/Ho_Chi_Minh");
  const [learnVsFunInput, setLearnVsFunInput] = useState(0);
  const [exploreAppetiteInput, setExploreAppetiteInput] = useState(0);
  const [energyLevelInput, setEnergyLevelInput] = useState(0);
  const [showBirthFunCardInput, setShowBirthFunCardInput] = useState(true);
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [saveSuccess, setSaveSuccess] = useState("");

  const [switchOpen, setSwitchOpen] = useState(false);
  const [passkey, setPasskey] = useState("");
  const [showPasskey, setShowPasskey] = useState(false);
  const [switchBusy, setSwitchBusy] = useState(false);
  const [switchError, setSwitchError] = useState("");
  const [loggingOut, setLoggingOut] = useState(false);

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  const hydrateEditForm = useCallback((res: PersonalProfileResponse) => {
    setBirthDateInput(res.profile.birthDate ?? "");
    setGenderInput(res.profile.gender);
    setTimezoneInput(res.profile.timezone || "Asia/Ho_Chi_Minh");
    setLearnVsFunInput(res.profile.tastePrefs.learnVsFun);
    setExploreAppetiteInput(res.profile.tastePrefs.exploreAppetite);
    setEnergyLevelInput(res.profile.tastePrefs.energyLevel);
    setShowBirthFunCardInput(res.profile.tastePrefs.showBirthFunCard);
  }, []);

  const fetchProfile = useCallback(
    async (isManualRefresh = false, signal?: AbortSignal) => {
      if (isManualRefresh) setRefreshing(true);
      else setLoading(true);
      setError("");
      try {
        const res = await api.personalProfile(signal);
        if (!signal?.aborted) {
          setData(res);
          hydrateEditForm(res);
        }
      } catch (err) {
        if (!signal?.aborted) {
          setError(err instanceof Error ? err.message : "Không tải được phân tích tài khoản.");
        }
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [hydrateEditForm],
  );

  useEffect(() => {
    const controller = new AbortController();
    void fetchProfile(false, controller.signal);
    let lastAutoRefreshAt = Date.now();
    const handleVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastAutoRefreshAt < 20_000) return;
      lastAutoRefreshAt = Date.now();
      void fetchProfile(true);
    };
    document.addEventListener("visibilitychange", handleVisible);
    return () => {
      controller.abort();
      document.removeEventListener("visibilitychange", handleVisible);
    };
  }, [authUser?.userId, fetchProfile]);

  const handleProfileSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaveBusy(true);
    setSaveError("");
    setSaveSuccess("");
    try {
      const updated = await api.updatePersonalProfile({
        birthDate: birthDateInput.trim() ? birthDateInput.trim() : null,
        gender: genderInput,
        timezone: timezoneInput,
        tastePrefs: {
          learnVsFun: Number(learnVsFunInput.toFixed(2)),
          exploreAppetite: Number(exploreAppetiteInput.toFixed(2)),
          energyLevel: Number(energyLevelInput.toFixed(2)),
          showBirthFunCard: showBirthFunCardInput,
        },
      });
      setData(updated);
      hydrateEditForm(updated);
      setSaveSuccess("Đã lưu hồ sơ & cập nhật thuật toán gợi ý!");
      window.setTimeout(() => setSaveSuccess(""), 3200);
    } catch (err) {
      setSaveError(
        err instanceof ApiError ? err.message : "Không lưu được hồ sơ. Vui lòng thử lại.",
      );
    } finally {
      setSaveBusy(false);
    }
  };

  const handleSwitchSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = passkey.trim();
    if (!trimmed) {
      setSwitchError("Vui lòng nhập mã truy cập của tài khoản muốn chuyển.");
      return;
    }
    setSwitchBusy(true);
    setSwitchError("");
    try {
      const res = await api.login(trimmed);
      setPasskey("");
      setSwitchOpen(false);
      if (res.user) {
        onSwitchAccount(res.user);
      }
    } catch (err) {
      setSwitchError(
        err instanceof ApiError ? err.message : "Không thể chuyển tài khoản. Vui lòng thử lại.",
      );
    } finally {
      setSwitchBusy(false);
    }
  };

  const handleLogoutClick = async () => {
    setLoggingOut(true);
    try {
      await onLogout();
    } finally {
      setLoggingOut(false);
    }
  };

  const handleDeleteAccountSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (deleteConfirmText.trim() !== "DELETE") {
      setDeleteError("Vui lòng nhập chính xác DELETE để xác nhận xóa dữ liệu.");
      return;
    }
    setDeleteBusy(true);
    setDeleteError("");
    try {
      await api.deleteAccount();
      setDeleteConfirmText("");
      setDeleteOpen(false);
      await onLogout();
    } catch (err) {
      setDeleteError(
        err instanceof ApiError
          ? err.message
          : "Không thể xóa dữ liệu tài khoản lúc này. Vui lòng thử lại.",
      );
    } finally {
      setDeleteBusy(false);
    }
  };

  const profile = data?.profile;
  const runtime = data?.runtime;
  const psychology = runtime?.psychology;
  const demographics = data?.demographics;
  const sessionMood = data?.sessionMood;
  const longTerm = data?.longTermAffinities;

  const displayName = profile?.displayName ?? authUser?.displayName ?? "Tài khoản";
  const userId = profile?.userId ?? authUser?.userId ?? "owner";
  const description = profile?.description ?? authUser?.description ?? "";
  const watchMinutes = profile ? (profile.totalWatchSec / 60).toFixed(1) : "0.0";
  const coveragePct =
    runtime && runtime.totalWarehouseVideos > 0
      ? Math.min(100, Math.round(((profile?.watchedVideos ?? 0) / runtime.totalWarehouseVideos) * 100))
      : 0;
  const fatiguePct = psychology ? Math.round(psychology.cognitiveFatigue * 100) : 0;
  const targetLoadPct = psychology ? Math.round(psychology.targetCognitiveLoad * 100) : 50;

  return (
    <div className="profile-view-scroll" aria-label="Hồ sơ cá nhân và phân tích AI đề xuất">
      <div className="profile-view-container">
        <section className="profile-header-card">
          <div className="profile-identity-row">
            <div className="profile-avatar-circle" aria-hidden="true">
              <span>{getInitials(displayName)}</span>
              {runtime?.sessionActive && <i className="profile-live-dot" title="Phiên đang hoạt động" />}
            </div>

            <div className="profile-identity-text">
              <div className="profile-name-line">
                <h1>{displayName}</h1>
                <span className="profile-uid-chip">@{userId}</span>
              </div>
              {description && <p className="profile-desc">{description}</p>}
              <div className="profile-status-badges">
                {runtime && (
                  <span className={`stage-badge stage-${runtime.stage}`}>
                    <Sparkles size={12} />
                    {runtime.stageLabel}
                  </span>
                )}
                {psychology && (
                  <span className={`phase-badge ${PHASE_TONE[psychology.phase]}`}>
                    <Gauge size={12} />
                    {psychology.phaseLabel}
                  </span>
                )}
                {demographics?.age !== null && demographics?.age !== undefined && (
                  <span className="profile-meta-pill">
                    <Calendar size={12} />
                    {demographics.generation ? `${demographics.generation} · ` : ""}
                    {demographics.age} tuổi
                  </span>
                )}
                {profile?.lastEventAt && (
                  <span className="profile-meta-pill">
                    <Clock size={12} />
                    Hoạt động {formatRelativeTimeVi(profile.lastEventAt)}
                  </span>
                )}
              </div>
            </div>

            <div className="profile-header-actions">
              <button
                type="button"
                className={`secondary-button profile-action-btn ${editOpen ? "is-active-btn" : ""}`}
                onClick={() => {
                  setEditOpen((prev) => !prev);
                  setSaveError("");
                  setSaveSuccess("");
                }}
              >
                <UserCog size={15} />
                <span>Nhân khẩu & Gu</span>
              </button>
              <button
                type="button"
                className="secondary-button profile-action-btn"
                onClick={() => void fetchProfile(true)}
                disabled={refreshing}
                aria-label="Làm mới phân tích AI"
              >
                <RefreshCw size={15} className={refreshing ? "is-spinning" : ""} />
                <span>Làm mới</span>
              </button>
              {authRequired && (
                <>
                  <button
                    type="button"
                    className="secondary-button profile-action-btn"
                    onClick={() => {
                      setSwitchOpen((prev) => !prev);
                      setSwitchError("");
                    }}
                  >
                    <ArrowRightLeft size={15} />
                    <span>Đổi tài khoản</span>
                  </button>
                  <button
                    type="button"
                    className="secondary-button profile-action-btn profile-logout-btn"
                    onClick={() => void handleLogoutClick()}
                    disabled={loggingOut}
                  >
                    <LogOut size={15} />
                    <span>{isLoopback ? "Về mặc định" : "Đăng xuất"}</span>
                  </button>
                </>
              )}
            </div>
          </div>

          {editOpen && (
            <form className="profile-edit-panel" onSubmit={handleProfileSave}>
              <div className="account-switch-head">
                <UserCog size={15} />
                <strong>Hồ sơ nhân khẩu học & định hướng khởi động lạnh (Phương án A)</strong>
              </div>
              <p className="account-switch-help">
                Ngày sinh & giới tính chỉ giúp AI gợi ý chuẩn hơn theo độ tuổi/giai đoạn sống lúc mới
                bắt đầu rồi tự giảm ảnh hưởng về 0% khi hành vi xem đủ nhiều. Cung hoàng đạo & thần số
                học chỉ để so sánh vui (0% tác động xếp hạng).
              </p>

              <div className="profile-form-grid">
                <label className="profile-field">
                  <span>Ngày sinh (tùy chọn)</span>
                  <div className="profile-date-row">
                    <input
                      type="date"
                      className="profile-input"
                      value={birthDateInput}
                      onChange={(e) => setBirthDateInput(e.target.value)}
                      max={new Date().toISOString().slice(0, 10)}
                      disabled={saveBusy}
                    />
                    {birthDateInput && (
                      <button
                        type="button"
                        className="secondary-button profile-clear-btn"
                        onClick={() => setBirthDateInput("")}
                        disabled={saveBusy}
                      >
                        Xóa
                      </button>
                    )}
                  </div>
                </label>

                <label className="profile-field">
                  <span>Giới tính (tùy chọn)</span>
                  <select
                    className="profile-input"
                    value={genderInput}
                    onChange={(e) => setGenderInput(e.target.value as Gender)}
                    disabled={saveBusy}
                  >
                    <option value="unspecified">Chưa khai báo</option>
                    <option value="male">Nam</option>
                    <option value="female">Nữ</option>
                    <option value="other">Khác</option>
                  </select>
                </label>

                <label className="profile-field">
                  <span>Múi giờ (nhịp sinh học)</span>
                  <select
                    className="profile-input"
                    value={timezoneInput}
                    onChange={(e) => setTimezoneInput(e.target.value)}
                    disabled={saveBusy}
                  >
                    {!TIMEZONE_OPTIONS.some((o) => o.value === timezoneInput) && (
                      <option value={timezoneInput}>{timezoneInput}</option>
                    )}
                    {TIMEZONE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="profile-sliders-grid">
                <label className="profile-slider-field">
                  <div className="slider-head">
                    <span>Giải trí nhẹ</span>
                    <strong>
                      {learnVsFunInput === 0
                        ? "Tự động cân bằng"
                        : learnVsFunInput > 0
                          ? `Thiên học sâu (+${Math.round(learnVsFunInput * 100)}%)`
                          : `Thiên giải trí (${Math.round(learnVsFunInput * 100)}%)`}
                    </strong>
                    <span>Học sâu</span>
                  </div>
                  <input
                    type="range"
                    min={-1}
                    max={1}
                    step={0.1}
                    value={learnVsFunInput}
                    onChange={(e) => setLearnVsFunInput(Number(e.target.value))}
                    disabled={saveBusy}
                  />
                </label>

                <label className="profile-slider-field">
                  <div className="slider-head">
                    <span>Kênh quen</span>
                    <strong>
                      {exploreAppetiteInput === 0
                        ? "Khám phá vừa phải"
                        : exploreAppetiteInput > 0
                          ? `Ưa khám phá (+${Math.round(exploreAppetiteInput * 100)}%)`
                          : `Bám gu quen (${Math.round(exploreAppetiteInput * 100)}%)`}
                    </strong>
                    <span>Khám phá mới</span>
                  </div>
                  <input
                    type="range"
                    min={-1}
                    max={1}
                    step={0.1}
                    value={exploreAppetiteInput}
                    onChange={(e) => setExploreAppetiteInput(Number(e.target.value))}
                    disabled={saveBusy}
                  />
                </label>

                <label className="profile-slider-field">
                  <div className="slider-head">
                    <span>Dịu nhẹ chill</span>
                    <strong>
                      {energyLevelInput === 0
                        ? "Năng lượng cân bằng"
                        : energyLevelInput > 0
                          ? `Sôi động (+${Math.round(energyLevelInput * 100)}%)`
                          : `Êm dịu (${Math.round(energyLevelInput * 100)}%)`}
                    </strong>
                    <span>Sôi động</span>
                  </div>
                  <input
                    type="range"
                    min={-1}
                    max={1}
                    step={0.1}
                    value={energyLevelInput}
                    onChange={(e) => setEnergyLevelInput(Number(e.target.value))}
                    disabled={saveBusy}
                  />
                </label>
              </div>

              <div className="profile-edit-footer">
                <label className="profile-checkbox-row">
                  <input
                    type="checkbox"
                    checked={showBirthFunCardInput}
                    onChange={(e) => setShowBirthFunCardInput(e.target.checked)}
                    disabled={saveBusy}
                  />
                  <span>Hiện góc so sánh vui &ldquo;Ngày sinh vs. Hành vi thật&rdquo;</span>
                </label>

                <div className="profile-edit-buttons">
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => {
                      setLearnVsFunInput(0);
                      setExploreAppetiteInput(0);
                      setEnergyLevelInput(0);
                    }}
                    disabled={saveBusy}
                  >
                    Đặt lại thanh trượt
                  </button>
                  <button type="submit" className="primary-button" disabled={saveBusy}>
                    {saveBusy ? "Đang lưu…" : "Lưu hồ sơ"}
                  </button>
                </div>
              </div>

              {saveError && (
                <p className="auth-error" role="alert">
                  {saveError}
                </p>
              )}
              {saveSuccess && (
                <p className="profile-save-ok" role="status">
                  {saveSuccess}
                </p>
              )}
            </form>
          )}

          {switchOpen && authRequired && (
            <form className="account-switch-panel" onSubmit={handleSwitchSubmit}>
              <div className="account-switch-head">
                <KeyRound size={15} />
                <strong>Chuyển tài khoản bằng mã truy cập (.env)</strong>
                {accountCount > 1 && (
                  <span className="account-count-note">Hiện có {accountCount} tài khoản</span>
                )}
              </div>
              <p className="account-switch-help">
                Nhập passkey của tài khoản khác — mỗi passkey có lịch sử xem và thuật toán AI gợi ý
                độc lập.
              </p>
              <div className="account-switch-controls">
                <div className="auth-field">
                  <input
                    type={showPasskey ? "text" : "password"}
                    className="auth-input"
                    value={passkey}
                    onChange={(event) => setPasskey(event.target.value)}
                    placeholder="Nhập mã truy cập tài khoản khác…"
                    autoComplete="off"
                    disabled={switchBusy}
                    autoFocus
                  />
                  <button
                    type="button"
                    className="auth-toggle"
                    onClick={() => setShowPasskey((prev) => !prev)}
                    aria-label={showPasskey ? "Ẩn mã truy cập" : "Hiện mã truy cập"}
                  >
                    {showPasskey ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
                <button type="submit" className="primary-button" disabled={switchBusy}>
                  {switchBusy ? "Đang chuyển…" : "Chuyển ngay"}
                </button>
              </div>
              {switchError && (
                <p className="auth-error" role="alert">
                  {switchError}
                </p>
              )}
            </form>
          )}

          {profile && (
            <div className="profile-kpi-grid">
              <div className="profile-kpi-card">
                <span className="kpi-label">
                  <Eye size={13} /> Đã xem
                </span>
                <strong>{profile.watchedVideos}</strong>
              </div>
              <div className="profile-kpi-card">
                <span className="kpi-label">
                  <Heart size={13} /> Đã thích
                </span>
                <strong>{profile.likedCount}</strong>
              </div>
              <button
                type="button"
                className="profile-kpi-card is-clickable"
                onClick={onOpenSaved}
                aria-label={`Mở ${profile.savedCount} video đã lưu`}
              >
                <span className="kpi-label">
                  <Bookmark size={13} /> Đã lưu
                </span>
                <strong>{profile.savedCount}</strong>
              </button>
              <div className="profile-kpi-card">
                <span className="kpi-label">
                  <Clock size={13} /> Thời lượng
                </span>
                <strong>{watchMinutes}p</strong>
              </div>
            </div>
          )}
        </section>

        {loading && !data ? (
          <div className="profile-loading-card" role="status" aria-busy="true">
            <span className="loading-mark" />
            <p>Đang đọc trạng thái AI đề xuất của @{userId}…</p>
          </div>
        ) : error && !data ? (
          <div className="profile-error-card" role="alert">
            <p>{error}</p>
            <button type="button" className="primary-button" onClick={() => void fetchProfile(true)}>
              Thử lại
            </button>
          </div>
        ) : data && runtime && psychology && demographics && sessionMood && longTerm ? (
          <>
            <LearningProfilePanel
              profiles={data.profile.learningProfiles ?? []}
              onlydictSync={data.onlydictSync ?? null}
              onSaved={(updated) => {
                setData(updated);
                hydrateEditForm(updated);
              }}
              onRefreshProfile={async () => {
                await fetchProfile(true);
              }}
            />

            <section className="profile-panel">
              <div className="profile-panel-head">
                <h2>
                  <Activity size={17} /> Tài khoản này đang chạy như thế nào
                </h2>
                <span className="formula-tag">{runtime.formulaVersion}</span>
              </div>

              <p className="ai-narrative-box">{runtime.aiSummaryVi}</p>

              <div className="runtime-metrics-row">
                <div className="runtime-chip">
                  <span>Phủ kho video</span>
                  <strong>
                    {data.profile.watchedVideos} / {runtime.totalWarehouseVideos} ({coveragePct}%)
                  </strong>
                </div>
                <div className="runtime-chip">
                  <span>Còn chưa xem</span>
                  <strong>{runtime.unwatchedRemaining} video</strong>
                </div>
                <div className="runtime-chip">
                  <span>Tỷ lệ xem trọn</span>
                  <strong>
                    {runtime.completionRate !== null
                      ? `${Math.round(runtime.completionRate * 100)}%`
                      : "—"}
                  </strong>
                </div>
                <div className="runtime-chip">
                  <span>Lướt qua nhanh</span>
                  <strong>
                    {runtime.skipRate !== null ? `${Math.round(runtime.skipRate * 100)}%` : "—"}
                  </strong>
                </div>
                <div className="runtime-chip">
                  <span>Reward TB gần đây</span>
                  <strong
                    className={
                      runtime.avgRecentReward === null
                        ? ""
                        : runtime.avgRecentReward >= 0
                          ? "is-pos"
                          : "is-neg"
                    }
                  >
                    {runtime.avgRecentReward !== null
                      ? formatSignedScore(runtime.avgRecentReward)
                      : "—"}
                  </strong>
                </div>
              </div>

              <div className="slot-mix-block">
                <div className="slot-mix-legend">
                  <span>Tỷ lệ trộn luồng đề xuất (co giãn theo mood phiên)</span>
                  <div className="slot-mix-pills">
                    <span className="mix-dot exploit">{runtime.slotMix.exploit}% Bám gu</span>
                    <span className="mix-dot relief">{runtime.slotMix.relief}% Đổi vị</span>
                    <span className="mix-dot explore">{runtime.slotMix.explore}% Khám phá</span>
                    <span className="mix-dot fresh">{runtime.slotMix.fresh}% Mới nạp</span>
                  </div>
                </div>
                <div className="slot-mix-bar" aria-hidden="true">
                  <div className="mix-seg exploit" style={{ width: `${runtime.slotMix.exploit}%` }} />
                  {runtime.slotMix.relief > 0 && (
                    <div className="mix-seg relief" style={{ width: `${runtime.slotMix.relief}%` }} />
                  )}
                  <div className="mix-seg explore" style={{ width: `${runtime.slotMix.explore}%` }} />
                  <div className="mix-seg fresh" style={{ width: `${runtime.slotMix.fresh}%` }} />
                </div>
                <div className="formula-weights-line">
                  <span>Trọng số hiện tại:</span>
                  <span>Phiên {Math.round(runtime.weights.session * 100)}%</span>
                  <span>·</span>
                  <span>Dài hạn {Math.round(runtime.weights.longTerm * 100)}%</span>
                  <span>·</span>
                  <span>Khung giờ {Math.round(runtime.weights.circadian * 100)}%</span>
                  <span>·</span>
                  <span>Điều nhịp {Math.round(runtime.weights.pacing * 100)}%</span>
                  {runtime.weights.demoPrior > 0 && (
                    <>
                      <span>·</span>
                      <span>Hồ sơ {Math.round(runtime.weights.demoPrior * 100)}%</span>
                    </>
                  )}
                  <span>·</span>
                  <span>Chất lượng {Math.round(runtime.weights.prior * 100)}%</span>
                  <span>·</span>
                  <span>Mới {Math.round(runtime.weights.freshness * 100)}%</span>
                  <span>·</span>
                  <span>Khám phá {Math.round(runtime.weights.explore * 100)}%</span>
                </div>
              </div>
            </section>

            <section className="profile-panel">
              <div className="profile-panel-head">
                <h2>
                  <Gauge size={17} /> Nhịp não, Đổi mood tự động & Khung giờ
                </h2>
                <span className={`phase-badge ${PHASE_TONE[psychology.phase]}`}>
                  {psychology.phaseLabel}
                </span>
              </div>

              <p className="psychology-reason-line">{psychology.phaseReasonVi}</p>
              {psychology.scienceNoteVi && (
                <p className="psychology-science-note">
                  <strong>Cơ sở tâm lý học:</strong> {psychology.scienceNoteVi}
                </p>
              )}

              <div className="psych-meters-grid">
                <div className="psych-meter-card">
                  <div className="psych-meter-head">
                    <span>Tải nhận thức phiên hiện tại</span>
                    <strong className={fatiguePct >= 62 ? "is-neg" : fatiguePct >= 42 ? "" : "is-pos"}>
                      {fatiguePct}%
                    </strong>
                  </div>
                  <div className="psych-meter-track" aria-hidden="true">
                    <div
                      className={`psych-meter-fill ${fatiguePct >= 62 ? "is-high" : fatiguePct >= 42 ? "is-mid" : "is-low"}`}
                      style={{ width: `${Math.max(4, fatiguePct)}%` }}
                    />
                  </div>
                  <small>
                    Tăng khi xem liên tục video học/chiều sâu; tự xả nhanh khi xen kẽ nhảy/nhạc/giải
                    trí hoặc nghỉ ngơi.
                  </small>
                </div>

                <div className="psych-meter-card">
                  <div className="psych-meter-head">
                    <span>Mức tải mục tiêu cho video tới</span>
                    <strong>{targetLoadPct}%</strong>
                  </div>
                  <div className="psych-meter-track" aria-hidden="true">
                    <div
                      className="psych-meter-fill is-target"
                      style={{ width: `${Math.max(4, targetLoadPct)}%` }}
                    />
                  </div>
                  <small>
                    {targetLoadPct <= 30
                      ? "Đang ưu tiên video xả não nhẹ đầu (nhảy, nhạc, hài, thú cưng)."
                      : targetLoadPct >= 65
                        ? "Đang thuận lợi cho nội dung kiến thức, ngoại ngữ & chiều sâu."
                        : "Đang giữ nhịp cân bằng giữa thông tin vừa phải và giải trí."}
                  </small>
                </div>
              </div>

              <div className="psych-signals-strip">
                <span className="psych-signal-chip">
                  <Sun size={12} /> {psychology.currentTimeBucketLabel}
                </span>
                {psychology.learningMode && (
                  <span className="psych-signal-chip is-mode">
                    Nhịp hiện tại:{" "}
                    <strong>{LEARNING_MODE_LABELS[psychology.learningMode]}</strong>
                    {psychology.learningModeSource === "user_nudge"
                      ? " · Bạn vừa gợi ý"
                      : " · AI tự chuyển"}
                  </span>
                )}
                {typeof psychology.focusMomentum === "number" && (
                  <span className="psych-signal-chip">
                    Đà tập trung: <strong>{Math.round(psychology.focusMomentum * 100)}%</strong>
                  </span>
                )}
                {(psychology.deepLearningStreak ?? 0) >= 2 && (
                  <span className="psych-signal-chip is-flow">
                    Chuỗi học sâu: <strong>{psychology.deepLearningStreak}</strong> video
                  </span>
                )}
                {(psychology.hedonicStreak ?? 0) >= 2 && (
                  <span className="psych-signal-chip is-hedonic">
                    Chuỗi xả não: <strong>{psychology.hedonicStreak}</strong> clip
                  </span>
                )}
                {(psychology.motivationBridgeCooldown ?? 0) > 0 && (
                  <span className="psych-signal-chip">
                    Nghỉ động lực: <strong>{psychology.motivationBridgeCooldown}</strong> slide
                  </span>
                )}
                {(psychology.confidenceBoostRemaining ?? 0) > 0 && (
                  <span className="psych-signal-chip is-confidence">
                    Hạ bậc tự tin ({psychology.effectiveBandShift ?? -0.8}): còn{" "}
                    <strong>{psychology.confidenceBoostRemaining}</strong> slide
                  </span>
                )}
                <span
                  className={`psych-signal-chip ${psychology.inTasteSkipCount >= 2 ? "is-alert" : ""}`}
                >
                  Lướt nhanh gu quen: <strong>{psychology.inTasteSkipCount}</strong> lượt
                </span>
                {psychology.flowLock && (
                  <span className="psych-signal-chip is-flow">
                    FlowLock bật · Tôn trọng mạch học sâu
                  </span>
                )}
                {psychology.satiatedTopics.map((topic) => (
                  <span key={topic.value} className="psych-signal-chip is-satiated">
                    Đang xoay vòng: {topic.label}
                  </span>
                ))}
              </div>

              <div className="circadian-block">
                <h3>Gu theo 4 khung giờ trong ngày ({data.profile.timezone})</h3>
                <div className="circadian-grid">
                  {data.circadianProfile.map((slot) => (
                    <div
                      key={slot.bucket}
                      className={`circadian-card ${slot.isCurrent ? "is-current" : ""}`}
                    >
                      <div className="circadian-card-head">
                        <strong>{slot.label}</strong>
                        <span>{slot.hoursLabel}</span>
                      </div>
                      <div className="circadian-tier-line">
                        <span className={`tier-pill tier-${slot.dominantTier}`}>
                          {slot.dominantTierLabel}
                        </span>
                        <em>{slot.exposures > 0 ? `${slot.exposures} lượt` : "Mặc định"}</em>
                      </div>
                      {slot.topTopics.length > 0 ? (
                        <div className="circadian-topics">
                          {slot.topTopics.map((t) => (
                            <span key={t.value} className="circadian-topic-tag">
                              {t.label}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <p className="circadian-empty">Chưa đủ mẫu khung giờ này</p>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </section>

            <section className="profile-panel">
              <div className="profile-panel-head">
                <h2>
                  <Calendar size={17} /> Chân dung Nhân khẩu học & Tâm lý Hành vi
                </h2>
                <span className="panel-sub-badge">
                  Prior khởi động: {demographics.priorWeightPct}%
                </span>
              </div>

              <div className="demo-summary-box">
                <div className="demo-facts-row">
                  <div className="runtime-chip">
                    <span>Độ tuổi / Thế hệ</span>
                    <strong>
                      {demographics.age !== null
                        ? `${demographics.age} tuổi${demographics.generation ? ` · ${demographics.generation}` : ""}`
                        : "Chưa nhập ngày sinh"}
                    </strong>
                  </div>
                  <div className="runtime-chip">
                    <span>Giai đoạn sống</span>
                    <strong>{demographics.lifeStageLabel ?? "Chưa xác định"}</strong>
                  </div>
                  <div className="runtime-chip">
                    <span>Giới tính</span>
                    <strong>{demographics.genderLabel}</strong>
                  </div>
                </div>
                <p className="demo-prior-note">{demographics.priorStatusVi}</p>
                {!data.profile.birthDate && (
                  <button
                    type="button"
                    className="secondary-button demo-cta-btn"
                    onClick={() => setEditOpen(true)}
                  >
                    <UserCog size={14} />
                    <span>Nhập ngày sinh & giới tính để cá nhân hóa khởi đầu</span>
                  </button>
                )}
              </div>

              {data.behavioralTraits.length > 0 && (
                <div className="traits-block">
                  <h3>Tâm lý hành vi suy ra từ dữ liệu xem thật (OCEAN-inspired)</h3>
                  <div className="traits-grid">
                    {data.behavioralTraits.map((trait) => (
                      <div key={trait.key} className="trait-card">
                        <div className="trait-head">
                          <strong>{trait.label}</strong>
                          <span>{trait.score}%</span>
                        </div>
                        <div className="affinity-bar-track" aria-hidden="true">
                          <div
                            className="affinity-bar-fill is-pos"
                            style={{ width: `${Math.max(6, trait.score)}%` }}
                          />
                        </div>
                        <p>{trait.summaryVi}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {demographics.birthFunCard && (
                <div className="birth-fun-card">
                  <div className="birth-fun-head">
                    <span className="birth-fun-symbol" aria-hidden="true">
                      {demographics.birthFunCard.zodiacSymbol}
                    </span>
                    <div>
                      <strong>
                        Góc vui: {demographics.birthFunCard.zodiacName} (
                        {demographics.birthFunCard.zodiacElement}) · Số chủ đạo{" "}
                        {demographics.birthFunCard.lifePathNumber}
                      </strong>
                      <p>{demographics.birthFunCard.lifePathTitle}</p>
                    </div>
                  </div>
                  <p className="birth-fun-reality">{demographics.birthFunCard.realityComparisonVi}</p>
                  <span className="birth-fun-note">{demographics.birthFunCard.rankingImpactNote}</span>
                </div>
              )}
            </section>

            <section className="profile-panel">
              <div className="profile-panel-head">
                <h2>
                  <Zap size={17} /> Mood phiên gần nhất (2 giờ qua)
                </h2>
                <span className="panel-sub-badge">{sessionMood.eventCount} tín hiệu</span>
              </div>

              {sessionMood.eventCount === 0 ? (
                <p className="profile-muted-empty">
                  Chưa có lượt xem/thích nào trong 2 giờ qua — hệ thống đang dựa vào gu dài hạn, nhịp
                  khung giờ và điểm chất lượng.
                </p>
              ) : (
                <div className="taste-grid-2">
                  <div className="taste-subbox">
                    <h3>Chủ đề đang cuốn</h3>
                    <AffinityBarList
                      items={sessionMood.topTopics}
                      emptyText="Chưa có tín hiệu chủ đề trong phiên"
                    />
                  </div>
                  <div className="taste-subbox">
                    <h3>Kênh đang hút xem</h3>
                    <AffinityBarList
                      items={sessionMood.topCreators}
                      emptyText="Chưa có tín hiệu kênh trong phiên"
                      onSelectCreator={(item) => {
                        if (item.creatorId) {
                          onOpenCreator(item.creatorId, item.label, item.platform ?? undefined);
                        }
                      }}
                    />
                  </div>
                </div>
              )}

              {sessionMood.topKeywords.length > 0 && (
                <div className="keyword-cloud-block">
                  <h3>Từ khóa nổi bật trong phiên</h3>
                  <div className="keyword-chips">
                    {sessionMood.topKeywords.map((kw) => (
                      <span
                        key={kw.value}
                        className={`keyword-chip ${kw.score >= 0 ? "is-pos" : "is-neg"}`}
                      >
                        #{kw.label} <em>{formatSignedScore(kw.score)}</em>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {(sessionMood.cooledTopics.length > 0 || sessionMood.cooledCreators.length > 0) && (
                <div className="cooled-block">
                  <h3>
                    <TrendingDown size={14} /> Đang tạm hạ nhiệt (do lướt qua nhanh)
                  </h3>
                  <div className="keyword-chips">
                    {sessionMood.cooledTopics.map((t) => (
                      <span key={t.value} className="cooled-chip">
                        Chủ đề: {t.label}
                      </span>
                    ))}
                    {sessionMood.cooledCreators.map((c) => (
                      <span key={c.value} className="cooled-chip">
                        Kênh: @{c.label}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </section>

            <section className="profile-panel">
              <div className="profile-panel-head">
                <h2>
                  <Brain size={17} /> Tài khoản này đang thích gì (Gu dài hạn 14 ngày)
                </h2>
                <div className="mini-tab-switch" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tasteTab === "core"}
                    className={tasteTab === "core" ? "active" : ""}
                    onClick={() => setTasteTab("core")}
                  >
                    Chủ đề & Kênh
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tasteTab === "details"}
                    className={tasteTab === "details" ? "active" : ""}
                    onClick={() => setTasteTab("details")}
                  >
                    Từ khóa & Gu xem
                  </button>
                </div>
              </div>

              {tasteTab === "core" ? (
                <div className="taste-grid-2">
                  <div className="taste-subbox">
                    <h3>Chủ đề yêu thích</h3>
                    <AffinityBarList
                      items={longTerm.primary_topic}
                      emptyText="Lướt thêm vài video để AI ghi nhận chủ đề yêu thích"
                    />
                  </div>
                  <div className="taste-subbox">
                    <h3>Kênh hợp gu (chạm để xem kênh)</h3>
                    <AffinityBarList
                      items={longTerm.creator}
                      emptyText="Chưa có kênh nổi bật — hãy thả tim hoặc xem hết video bạn thích"
                      onSelectCreator={(item) => {
                        if (item.creatorId) {
                          onOpenCreator(item.creatorId, item.label, item.platform ?? undefined);
                        }
                      }}
                    />
                  </div>
                </div>
              ) : (
                <div className="taste-grid-2">
                  <div className="taste-subbox">
                    <h3>Từ khóa & Hashtag</h3>
                    <AffinityBarList
                      items={longTerm.keyword}
                      emptyText="Chưa có tín hiệu từ khóa"
                    />
                  </div>
                  <div className="taste-subbox">
                    <h3>Nhóm chủ đề lớn & Thời lượng</h3>
                    <AffinityBarList
                      items={[
                        ...longTerm.big_topic.slice(0, 4),
                        ...longTerm.duration_bucket.slice(0, 3),
                        ...longTerm.language.slice(0, 3),
                        ...longTerm.platform.slice(0, 3),
                      ]}
                      emptyText="Chưa đủ dữ liệu định dạng & ngôn ngữ"
                    />
                  </div>
                </div>
              )}
            </section>

            <section className="profile-panel">
              <div className="profile-panel-head">
                <h2>
                  <Compass size={17} /> AI sắp đề xuất video gì tiếp theo ({data.topNext.length})
                </h2>
                <button
                  type="button"
                  className={`detail-toggle-chip ${showFormulaNumbers ? "active" : ""}`}
                  onClick={() => setShowFormulaNumbers((prev) => !prev)}
                >
                  <SlidersHorizontal size={13} />
                  <span>{showFormulaNumbers ? "Ẩn điểm thành phần" : "Soi điểm công thức"}</span>
                </button>
              </div>

              {data.topNext.length === 0 ? (
                <p className="profile-muted-empty">Chưa có video nào trong kho để đề xuất.</p>
              ) : (
                <div className="reco-queue-list">
                  {data.topNext.map((item) => {
                    const slotInfo = SLOT_META[item.breakdown.slot];
                    return (
                      <article key={item.videoKey} className="reco-queue-card">
                        <button
                          type="button"
                          className="reco-queue-thumb"
                          onClick={() =>
                            onPlayVideo(item.videoKey, item.creatorId, item.creator, item.platform)
                          }
                          aria-label={`Xem ngay ${item.title}`}
                        >
                          {item.posterUrl ? (
                            <img src={item.posterUrl} alt="" loading="lazy" decoding="async" />
                          ) : (
                            <span className="reco-thumb-fallback">#{item.rank}</span>
                          )}
                          <span className="reco-thumb-rank">#{item.rank}</span>
                          <span className="reco-thumb-play" aria-hidden="true">
                            <Play size={14} fill="currentColor" />
                          </span>
                        </button>

                        <div className="reco-queue-body">
                          <div className="reco-queue-top">
                            <span className={`slot-pill ${slotInfo.className}`}>
                              {slotInfo.label}
                            </span>
                            <span className="reco-reason-text">{item.breakdown.reason}</span>
                            <span className="reco-total-score">
                              {formatSignedScore(item.breakdown.total)}
                            </span>
                          </div>

                          <button
                            type="button"
                            className="reco-queue-title"
                            onClick={() =>
                              onPlayVideo(
                                item.videoKey,
                                item.creatorId,
                                item.creator,
                                item.platform,
                              )
                            }
                          >
                            {item.title}
                          </button>

                          <div className="reco-queue-meta">
                            <button
                              type="button"
                              className="reco-creator-inline"
                              onClick={() =>
                                onOpenCreator(item.creatorId, item.creator, item.platform)
                              }
                            >
                              @{item.creator}
                            </button>
                            <span>· {platformName(item.platform)}</span>
                            {item.primaryTopicLabel && <span>· {item.primaryTopicLabel}</span>}
                            {item.qualityGrade && <span>· Hạng {item.qualityGrade}</span>}
                            {item.durationSec !== null && item.durationSec > 0 && (
                              <span>· {formatPlaybackTime(item.durationSec)}</span>
                            )}
                          </div>

                          {showFormulaNumbers && (
                            <div className="reco-breakdown-strip">
                              <span>Phiên {formatSignedScore(item.breakdown.session)}</span>
                              <span>Dài hạn {formatSignedScore(item.breakdown.longTerm)}</span>
                              <span>Khung giờ {formatSignedScore(item.breakdown.circadian)}</span>
                              <span>Điều nhịp {formatSignedScore(item.breakdown.pacing)}</span>
                              {item.breakdown.demoPrior !== 0 && (
                                <span>Hồ sơ {formatSignedScore(item.breakdown.demoPrior)}</span>
                              )}
                              <span>Chất lượng {item.breakdown.prior.toFixed(2)}</span>
                              <span>Mới {item.breakdown.freshness.toFixed(2)}</span>
                              <span>Khám phá {item.breakdown.explore.toFixed(2)}</span>
                              <span>Tải não {Math.round(item.breakdown.cognitiveLoad * 100)}%</span>
                              {item.breakdown.satiationPenalty > 0 && (
                                <span className="is-neg">
                                  Bão hòa -{item.breakdown.satiationPenalty.toFixed(2)}
                                </span>
                              )}
                              {item.breakdown.seenPenalty > 0 && (
                                <span className="is-neg">
                                  Đã xem -{item.breakdown.seenPenalty.toFixed(2)}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="profile-panel">
              <div className="profile-panel-head">
                <h2>
                  <Flame size={17} /> Nhật ký tín hiệu gần đây ({data.recentEvents.length})
                </h2>
              </div>

              {data.recentEvents.length === 0 ? (
                <p className="profile-muted-empty">
                  Chưa có hành vi nào được ghi nhận — hãy lướt vài video rồi quay lại xem AI cập
                  nhật ngay lập tức!
                </p>
              ) : (
                <div className="recent-events-list">
                  {data.recentEvents.slice(0, 15).map((ev) => {
                    const meta = EVENT_META[ev.eventType];
                    const isPos = ev.reward > 0;
                    const isNeg = ev.reward < 0;
                    const watchDetail =
                      ev.eventType === "watch"
                        ? `${ev.watchSec.toFixed(1)}s${ev.durationSec ? `/${Math.round(ev.durationSec)}s` : ""} (${Math.round(ev.watchRatio * 100)}%)${ev.replays > 0 ? ` · ↻${ev.replays}` : ""}`
                        : null;
                    const microTags = ev.eventType === "watch" ? formatWatchMicroTags(ev) : [];
                    return (
                      <div key={ev.id} className="event-row-item">
                        <span className={`event-badge tone-${meta.tone}`}>{meta.label}</span>
                        <div className="event-row-main">
                          <div className="event-row-title">{ev.title ?? ev.videoKey}</div>
                          <div className="event-row-sub">
                            {ev.creator && ev.creatorId ? (
                              <button
                                type="button"
                                className="reco-creator-inline"
                                onClick={() => onOpenCreator(ev.creatorId!, ev.creator!)}
                              >
                                @{ev.creator}
                              </button>
                            ) : ev.creator ? (
                              <span>@{ev.creator}</span>
                            ) : null}
                            {ev.primaryTopicLabel && <span>· {ev.primaryTopicLabel}</span>}
                            {watchDetail && <span>· {watchDetail}</span>}
                            {microTags.length > 0 && <span>· {microTags.join(" · ")}</span>}
                            <span>· {formatRelativeTimeVi(ev.createdAt)}</span>
                          </div>
                        </div>
                        <span
                          className={`event-reward ${isPos ? "is-pos" : isNeg ? "is-neg" : ""}`}
                        >
                          {formatSignedScore(ev.reward)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="profile-panel account-compliance-panel">
              <div className="profile-panel-head">
                <h2>
                  <ShieldCheck size={17} /> Quyền riêng tư &amp; Quản lý dữ liệu tài khoản
                </h2>
              </div>

              <p className="profile-muted-empty">
                Rub sử dụng tài khoản hệ sinh thái OnlyDict để đồng bộ từ vựng &amp; tiến độ học tập
                và không theo dõi quảng cáo bên thứ ba. Bạn có thể xem chính sách hoặc xóa toàn bộ
                dữ liệu cá nhân trên Rub bất kỳ lúc nào.
              </p>

              <div className="account-legal-links">
                <a className="secondary-button account-legal-chip" href="/privacy" target="_blank" rel="noreferrer">
                  Chính sách quyền riêng tư <ExternalLink size={12} />
                </a>
                <a className="secondary-button account-legal-chip" href="/terms" target="_blank" rel="noreferrer">
                  Điều khoản sử dụng <ExternalLink size={12} />
                </a>
                <a className="secondary-button account-legal-chip" href="/support" target="_blank" rel="noreferrer">
                  Hỗ trợ <ExternalLink size={12} />
                </a>
                <a
                  className="secondary-button account-legal-chip"
                  href={`${(data.onlydictSync?.onlydictPublicUrl ?? "https://onlydict.com").replace(/\/+$/, "")}/settings`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Quản lý tài khoản OnlyDict <ExternalLink size={12} />
                </a>
              </div>

              <div className="account-danger-box">
                <div className="account-danger-head">
                  <div>
                    <strong>Xóa dữ liệu &amp; Tài khoản trên Rub</strong>
                    <p>
                      Xóa vĩnh viễn lịch sử xem, video đã lưu/thích, cài đặt phụ đề, hồ sơ học tập,
                      bài tập Cloze và hủy liên kết OnlyDict trên Rub. Để xóa luôn tài khoản gốc
                      OnlyDict, mở mục <em>Quản lý tài khoản OnlyDict</em> ở trên.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="account-danger-toggle"
                    onClick={() => {
                      setDeleteOpen((prev) => !prev);
                      setDeleteError("");
                      setDeleteConfirmText("");
                    }}
                  >
                    <Trash2 size={14} />
                    <span>{deleteOpen ? "Đóng" : "Xóa dữ liệu & Tài khoản"}</span>
                  </button>
                </div>

                {deleteOpen && (
                  <form className="account-danger-form" onSubmit={handleDeleteAccountSubmit}>
                    <label className="profile-field">
                      <span>
                        Nhập <code>DELETE</code> để xác nhận xóa vĩnh viễn toàn bộ dữ liệu Rub của{" "}
                        <strong>{displayName}</strong>:
                      </span>
                      <input
                        type="text"
                        className="profile-input"
                        value={deleteConfirmText}
                        onChange={(e) => setDeleteConfirmText(e.target.value)}
                        placeholder="Nhập DELETE"
                        autoComplete="off"
                        disabled={deleteBusy}
                      />
                    </label>
                    {deleteError ? (
                      <p className="account-danger-error" role="alert">
                        {deleteError}
                      </p>
                    ) : null}
                    <div className="account-danger-actions">
                      <button
                        type="submit"
                        className="account-danger-submit"
                        disabled={deleteBusy || deleteConfirmText.trim() !== "DELETE"}
                      >
                        <Trash2 size={14} />
                        <span>{deleteBusy ? "Đang xóa dữ liệu…" : "Xác nhận xóa vĩnh viễn"}</span>
                      </button>
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={deleteBusy}
                        onClick={() => {
                          setDeleteOpen(false);
                          setDeleteConfirmText("");
                          setDeleteError("");
                        }}
                      >
                        Hủy
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </section>
          </>
        ) : null}
      </div>
    </div>
  );
}
