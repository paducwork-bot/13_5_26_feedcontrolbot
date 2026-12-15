import { Globe, RotateCcw, Search, SlidersHorizontal, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type FocusLanguage,
  LEARNING_MODE_LABELS,
  type LearningMode,
  type LearningModeSource,
} from "../../shared/contracts";

export interface FeedHeaderProps {
  hidden?: boolean;
  showLearningModes: boolean;
  learningMode: LearningMode;
  learningModeSource: LearningModeSource;
  modeReasonVi: string;
  onSelectLearningMode: (mode: LearningMode) => void;
  focusScore?: number;
  focusLanguage?: FocusLanguage | null;
  availableFocusLanguages?: readonly FocusLanguage[];
  exerciseIntensity?: number;
  midVideoMuted?: boolean;
  onSelectFocusScore?: (score: number) => void;
  onSelectFocusLanguage?: (lang: FocusLanguage) => void;
  onToggleMidVideoMute?: (muted: boolean) => void;
  onResetFocusAnchor?: () => void;
  searchInput: string;
  onSearchInputChange: (value: string) => void;
  onClearSearch: () => void;
  activeIndex: number;
  totalCount: number;
}

const LEARNING_MODES: readonly LearningMode[] = ["chill", "balanced", "focus"];

const LEARNING_MODE_TITLES: Record<LearningMode, string> = {
  chill: "Thư giãn (0–30): clip ngắn nhẹ đầu, đa ngôn ngữ tự do, tạm nghỉ bài tập",
  balanced:
    "Hòa hợp (30–70): chuyển tiếp mượt từ video 3p → 5p+, nghiêng dần về ngôn ngữ học",
  focus:
    "Tập trung (70–100): khóa 1 ngôn ngữ, ưu tiên video 10p+, hỏi nhanh & luyện sâu",
};

const FOCUS_PRESETS: ReadonlyArray<{ score: number; label: string; hint: string }> = [
  { score: 15, label: "15", hint: "Ngắn" },
  { score: 34, label: "34", hint: "~3p" },
  { score: 50, label: "50", hint: "5p+" },
  { score: 75, label: "75", hint: "10p+" },
  { score: 90, label: "90", hint: "Sâu" },
];

const FOCUS_LANG_LABELS: Record<FocusLanguage, string> = {
  en: "EN",
  zh: "ZH",
};

export function FeedHeader({
  hidden = false,
  showLearningModes,
  learningMode,
  learningModeSource,
  modeReasonVi,
  onSelectLearningMode,
  focusScore,
  focusLanguage = null,
  availableFocusLanguages = [],
  exerciseIntensity,
  midVideoMuted = false,
  onSelectFocusScore,
  onSelectFocusLanguage,
  onToggleMidVideoMute,
  onResetFocusAnchor,
  searchInput,
  onSearchInputChange,
  onClearSearch,
  activeIndex,
  totalCount,
}: FeedHeaderProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [draftScore, setDraftScore] = useState<number>(() =>
    Math.round(focusScore ?? (learningMode === "focus" ? 80 : learningMode === "chill" ? 15 : 50)),
  );
  const modeSlotRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (typeof focusScore === "number" && Number.isFinite(focusScore)) {
      setDraftScore(Math.round(focusScore));
    }
  }, [focusScore]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (modeSlotRef.current && target && !modeSlotRef.current.contains(target)) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPopoverOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown, { passive: true });
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [popoverOpen]);

  const roundedScore =
    typeof focusScore === "number" && Number.isFinite(focusScore) ? Math.round(focusScore) : null;
  const showLangSwitcher = availableFocusLanguages.length >= 2 && Boolean(onSelectFocusLanguage);

  return (
    <header className="feed-header" hidden={hidden}>
      <div className="header-mode-slot" ref={modeSlotRef}>
        {showLearningModes && (
          <div className="focus-header-cluster">
            <div
              className={`learning-mode-segment ${learningModeSource === "auto" ? "is-auto-guided" : ""}`}
              role="group"
              aria-label="Chế độ nhịp xem tự động"
              title={
                modeReasonVi ||
                "AI luôn tự chuyển mượt giữa Thư giãn · Hòa hợp · Tập trung theo thang điểm 0–100"
              }
            >
              {LEARNING_MODES.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`learning-mode-btn is-mode-${mode} ${learningMode === mode ? "is-active" : ""}`}
                  aria-pressed={learningMode === mode}
                  onClick={() => onSelectLearningMode(mode)}
                  title={LEARNING_MODE_TITLES[mode]}
                >
                  {LEARNING_MODE_LABELS[mode]}
                </button>
              ))}
              {roundedScore !== null && onSelectFocusScore && (
                <button
                  type="button"
                  className={`focus-score-trigger is-mode-${learningMode} ${popoverOpen ? "is-open" : ""}`}
                  aria-expanded={popoverOpen}
                  aria-label={`Điểm tập trung ${roundedScore} trên 100 — bấm để tinh chỉnh`}
                  title="Tinh chỉnh thang điểm Tập trung 0–100 và câu hỏi giữa video"
                  onClick={() => setPopoverOpen((prev) => !prev)}
                >
                  <span className="focus-score-num">{roundedScore}</span>
                  <SlidersHorizontal size={11} aria-hidden="true" />
                </button>
              )}
            </div>

            {showLangSwitcher && (
              <div
                className={`focus-lang-switch ${learningMode === "focus" ? "is-locked" : ""}`}
                role="group"
                aria-label="Ngôn ngữ ưu tiên phiên học"
                title={
                  learningMode === "focus"
                    ? "Đang khóa đơn ngữ trong Tập trung — chạm để đổi ngay"
                    : "Ngôn ngữ mục tiêu khi chuyển vào Hòa hợp & Tập trung"
                }
              >
                <Globe size={12} className="focus-lang-icon" aria-hidden="true" />
                {availableFocusLanguages.map((lang) => (
                  <button
                    key={lang}
                    type="button"
                    className={`focus-lang-btn ${focusLanguage === lang ? "is-active" : ""}`}
                    aria-pressed={focusLanguage === lang}
                    onClick={() => onSelectFocusLanguage?.(lang)}
                  >
                    {FOCUS_LANG_LABELS[lang]}
                  </button>
                ))}
              </div>
            )}

            {popoverOpen && onSelectFocusScore && (
              <div className="focus-popover" role="dialog" aria-label="Tinh chỉnh thang điểm Tập trung">
                <div className="focus-popover-head">
                  <div>
                    <span className={`focus-zone-tag is-mode-${learningMode}`}>
                      {LEARNING_MODE_LABELS[learningMode]} · {draftScore}/100
                    </span>
                    <span className="focus-source-tag">
                      {learningModeSource === "user_nudge" ? "Neo tay (tự hòa AI)" : "AI tự động"}
                    </span>
                  </div>
                  {onResetFocusAnchor && learningModeSource === "user_nudge" && (
                    <button
                      type="button"
                      className="focus-reset-btn"
                      onClick={() => {
                        onResetFocusAnchor();
                        setPopoverOpen(false);
                      }}
                      title="Trả về tự động hoàn toàn theo AI"
                    >
                      <RotateCcw size={12} /> Tự động
                    </button>
                  )}
                </div>

                {modeReasonVi ? <p className="focus-popover-reason">{modeReasonVi}</p> : null}

                <div className="focus-slider-wrap">
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={draftScore}
                    className="focus-slider"
                    aria-label="Thang điểm Tập trung từ 0 đến 100"
                    onChange={(event) => setDraftScore(Number(event.target.value))}
                    onMouseUp={() => onSelectFocusScore(draftScore)}
                    onTouchEnd={() => onSelectFocusScore(draftScore)}
                    onKeyUp={() => onSelectFocusScore(draftScore)}
                  />
                  <div className="focus-scale-marks">
                    <span>0 Thư giãn</span>
                    <span>30 Hòa hợp</span>
                    <span>70 Tập trung</span>
                    <span>100</span>
                  </div>
                </div>

                <div className="focus-preset-row">
                  {FOCUS_PRESETS.map((preset) => (
                    <button
                      key={preset.score}
                      type="button"
                      className={`focus-preset-chip ${Math.abs(draftScore - preset.score) <= 4 ? "is-active" : ""}`}
                      onClick={() => {
                        setDraftScore(preset.score);
                        onSelectFocusScore(preset.score);
                      }}
                    >
                      <strong>{preset.label}</strong>
                      <span>{preset.hint}</span>
                    </button>
                  ))}
                </div>

                <div className="focus-popover-footer">
                  {typeof exerciseIntensity === "number" ? (
                    <span className="focus-intensity-note">
                      Nhịp bài tập: {Math.round(exerciseIntensity * 100)}%
                    </span>
                  ) : null}
                  {onToggleMidVideoMute && (
                    <button
                      type="button"
                      className={`focus-midvideo-toggle ${midVideoMuted ? "is-muted" : "is-on"}`}
                      onClick={() => onToggleMidVideoMute(!midVideoMuted)}
                    >
                      {midVideoMuted ? "Hỏi giữa video: Tắt" : "Hỏi giữa video: Bật"}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="header-controls">
        <div className="header-search">
          <Search size={14} className="header-search-icon" aria-hidden="true" />
          <input
            type="search"
            value={searchInput}
            onChange={(event) => onSearchInputChange(event.target.value)}
            placeholder="Tìm video, kênh, chủ đề…"
            aria-label="Tìm kiếm trong kho video"
          />
          {searchInput && (
            <button
              type="button"
              className="header-search-clear"
              aria-label="Xóa tìm kiếm"
              onClick={onClearSearch}
            >
              <X size={13} />
            </button>
          )}
        </div>

        <span className="header-status">
          <span className="status-dot" />
          {totalCount > 0 ? `${activeIndex + 1} / ${totalCount}` : "Warehouse"}
        </span>
      </div>
    </header>
  );
}
