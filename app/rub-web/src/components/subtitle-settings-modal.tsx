import { Layers, RotateCcw, Sparkles, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  getBaseLanguageCode,
  getTransliterationDisplayName,
  getVideoSubtitleLanguageLabel,
  resolveVideoTargetLanguage,
  type SubtitleSettings,
  type SubtitleSettingsPatch,
} from "../../shared/contracts";
import { resolveSubtitleLineBackground } from "../lib/subtitle-position";

function SettingsSwitch({
  checked,
  label,
  disabled = false,
  onChange,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className={`od-switch-wrap ${disabled ? "is-disabled" : ""}`}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={label}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="od-switch-track-ui" aria-hidden="true" />
    </label>
  );
}

function SettingsToggleRow({
  label,
  description,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className={`od-settings-row od-settings-toggle-row ${disabled ? "is-disabled" : ""}`}>
      <span className="od-settings-row-text">
        <strong>{label}</strong>
        {description && <small>{description}</small>}
      </span>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="od-switch-track-ui" aria-hidden="true" />
    </label>
  );
}

export interface SubtitleSettingsModalProps {
  open: boolean;
  onClose: () => void;
  settings: SubtitleSettings;
  onUpdate: (patch: SubtitleSettingsPatch) => void;
  onReset: () => void;
  sourceLanguage?: string;
  transliterationKind?: string | null;
  availableTranslations?: readonly string[];
  sampleCue?: {
    text: string;
    pronunciation?: string;
    translation?: string;
  };
}

export function SubtitleSettingsModal({
  open,
  onClose,
  settings,
  onUpdate,
  onReset,
  sourceLanguage,
  transliterationKind,
  availableTranslations = [],
  sampleCue,
}: SubtitleSettingsModalProps) {
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [portalTarget, setPortalTarget] = useState<Element>(
    () => (typeof document !== "undefined" && document.fullscreenElement) || document.body,
  );

  useEffect(() => {
    if (!open) return;
    const syncPortal = () => {
      setPortalTarget(document.fullscreenElement || document.body);
    };
    syncPortal();
    document.addEventListener("fullscreenchange", syncPortal);
    return () => document.removeEventListener("fullscreenchange", syncPortal);
  }, [open]);

  // Freeze preview cue snapshot when opening so live video playback never causes layout jitter
  const [frozenSample, setFrozenSample] = useState<SubtitleSettingsModalProps["sampleCue"]>(sampleCue);
  const prevOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) return;

    if (justOpened) {
      setFrozenSample(sampleCue);
      closeBtnRef.current?.focus({ preventScroll: true });
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
    // Intentionally depend ONLY on `open` so parent timeupdate re-renders never steal focus
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const readyTargetOptions = useMemo(() => {
    const codes = new Set<string>(["vi"]);
    for (const lang of availableTranslations) {
      const base = getBaseLanguageCode(lang);
      if (base && base !== "auto") codes.add(base);
    }
    return Array.from(codes).map((code) => ({
      code,
      label: getVideoSubtitleLanguageLabel(code),
    }));
  }, [availableTranslations]);

  if (!open || typeof document === "undefined") return null;

  const resolvedTarget = resolveVideoTargetLanguage(settings);
  const selectedTargetValue = readyTargetOptions.some((opt) => opt.code === resolvedTarget)
    ? resolvedTarget
    : "vi";
  const readingLabel = getTransliterationDisplayName(transliterationKind);
  const activeSample = frozenSample ?? sampleCue;
  const isSameSourceTarget =
    Boolean(sourceLanguage) &&
    getBaseLanguageCode(sourceLanguage) !== "auto" &&
    getBaseLanguageCode(sourceLanguage) === getBaseLanguageCode(selectedTargetValue);
  const useLiveSample = Boolean(
    activeSample?.text && (activeSample.translation || activeSample.pronunciation),
  );
  const previewOriginal = useLiveSample ? activeSample!.text : "为何生命最终都会走向死亡";
  const previewPronunciation = useLiveSample
    ? activeSample?.pronunciation ?? null
    : "Wèihé shēngmìng zuìzhōng dūhuì zǒuxiàng sǐwáng";
  const previewTranslation = useLiveSample
    ? activeSample?.translation ?? null
    : "Tại sao sự sống cuối cùng đều đi đến cái chết";
  const previewBg = resolveSubtitleLineBackground(settings.videoSubtitleBackgroundOpacity);
  const hasPretranslatedTarget = availableTranslations.includes(selectedTargetValue);

  const modal = (
    <div
      className="od-settings-backdrop"
      role="presentation"
      onPointerDown={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
      onClick={(event) => event.stopPropagation()}
    >
      <section
        className="od-settings-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="od-subtitle-settings-title"
      >
        <div className="od-sheet-grabber" aria-hidden="true" />
        <header className="od-settings-header">
          <div className="od-settings-title-wrap">
            <Layers size={18} className="od-settings-title-icon" aria-hidden="true" />
            <div>
              <h2 id="od-subtitle-settings-title">Cài đặt phụ đề video</h2>
              <p className="od-settings-subtitle">
                Chuẩn OnlyDict · Đồng bộ máy tính &amp; điện thoại
              </p>
            </div>
          </div>
          <div className="od-settings-header-actions">
            <button
              type="button"
              className="od-settings-reset-btn"
              title="Đặt lại mặc định"
              onClick={onReset}
            >
              <RotateCcw size={14} />
              <span>Mặc định</span>
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              className="od-settings-close-btn"
              aria-label="Đóng cài đặt phụ đề"
              onClick={onClose}
            >
              <X size={20} />
            </button>
          </div>
        </header>

        {/* Live Subtitle Preview Strip */}
        <div className="od-settings-preview" aria-label="Xem trước hiển thị phụ đề">
          <div className="od-settings-preview-meta">
            <span>
              <Sparkles size={12} aria-hidden="true" /> Xem trước trực tiếp
            </span>
            {sourceLanguage && (
              <span className="od-settings-lang-pill">
                {isSameSourceTarget
                  ? `Dịch sang: ${getVideoSubtitleLanguageLabel(selectedTargetValue)} · Video đã cùng ngôn ngữ`
                  : `${getVideoSubtitleLanguageLabel(sourceLanguage)} → ${getVideoSubtitleLanguageLabel(selectedTargetValue)}${hasPretranslatedTarget ? " · Sẵn có" : " · Tự động"}`}
              </span>
            )}
          </div>
          <div
            className={`od-preview-stack ${settings.videoSpoilSub ? "is-spoiler" : ""}`}
            style={{ fontSize: `${Math.min(22, Math.max(13, settings.videoSubtitleFontSize * 0.82))}px` }}
          >
            {settings.videoShowPronunciation && previewPronunciation && (
              <span className="od-preview-line is-pronunciation" style={{ background: previewBg }}>
                {previewPronunciation}
              </span>
            )}
            {settings.videoShowOriginal && (
              <span className="od-preview-line is-original" style={{ background: previewBg }}>
                {previewOriginal}
              </span>
            )}
            {settings.videoShowTranslation && previewTranslation && (
              <span className="od-preview-line is-translation" style={{ background: previewBg }}>
                {previewTranslation}
              </span>
            )}
            {(!settings.videoShowPronunciation || !previewPronunciation) &&
              !settings.videoShowOriginal &&
              (!settings.videoShowTranslation || !previewTranslation) && (
                <span className="od-preview-empty">Đang ẩn toàn bộ dòng phụ đề</span>
              )}
          </div>
        </div>

        {/* Mobile Quick Chips for 1-Tap Ergonomics */}
        <div className="od-mobile-quick-chips" role="group" aria-label="Bật nhanh dòng phụ đề">
          <button
            type="button"
            className={`od-quick-chip ${settings.enableVideoLearning ? "is-on" : ""}`}
            aria-pressed={settings.enableVideoLearning}
            onClick={() => onUpdate({ enableVideoLearning: !settings.enableVideoLearning })}
          >
            Phụ đề: {settings.enableVideoLearning ? "BẬT" : "TẮT"}
          </button>
          <button
            type="button"
            className={`od-quick-chip ${settings.videoShowOriginal ? "is-on" : ""}`}
            aria-pressed={settings.videoShowOriginal}
            onClick={() => onUpdate({ videoShowOriginal: !settings.videoShowOriginal })}
          >
            Gốc
          </button>
          <button
            type="button"
            className={`od-quick-chip ${settings.videoShowPronunciation ? "is-on" : ""}`}
            aria-pressed={settings.videoShowPronunciation}
            onClick={() => onUpdate({ videoShowPronunciation: !settings.videoShowPronunciation })}
          >
            {readingLabel}
          </button>
          <button
            type="button"
            className={`od-quick-chip ${settings.videoShowTranslation ? "is-on" : ""}`}
            aria-pressed={settings.videoShowTranslation}
            onClick={() => onUpdate({ videoShowTranslation: !settings.videoShowTranslation })}
          >
            Dịch
          </button>
          <button
            type="button"
            className={`od-quick-chip ${settings.videoSpoilSub ? "is-on" : ""}`}
            aria-pressed={settings.videoSpoilSub}
            onClick={() => onUpdate({ videoSpoilSub: !settings.videoSpoilSub })}
          >
            Spoil sub
          </button>
          <button
            type="button"
            className={`od-quick-chip ${settings.videoPauseAfterSubtitle ? "is-on" : ""}`}
            aria-pressed={settings.videoPauseAfterSubtitle}
            onClick={() =>
              onUpdate({ videoPauseAfterSubtitle: !settings.videoPauseAfterSubtitle })
            }
          >
            Dừng câu
          </button>
        </div>

        <div className="od-settings-scroll">
          {/* Section 1: Languages (Exact OnlyDict InlineSettingsModal order) */}
          <div className="od-settings-group">
            <SettingsToggleRow
              label="Bật phụ đề học ngôn ngữ"
              description="Hiển thị lớp phụ đề song ngữ, phiên âm và tra từ trên video"
              checked={settings.enableVideoLearning}
              onChange={(enableVideoLearning) => onUpdate({ enableVideoLearning })}
            />

            <label className="od-settings-row od-settings-select-row">
              <span className="od-settings-row-text">
                <strong>Ngôn ngữ dịch</strong>
                <small>
                  Hiện mới chuẩn bị sẵn Tiếng Việt · Các ngôn ngữ khác sẽ mở thêm sau
                </small>
              </span>
              <select
                value={selectedTargetValue}
                onChange={(event) => onUpdate({ videoTargetLanguage: event.target.value })}
              >
                {readyTargetOptions.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label}
                  </option>
                ))}
                <option value="__more__" disabled>
                  — Thêm ngôn ngữ khác (sắp có) —
                </option>
              </select>
            </label>
          </div>

          {/* Section 2: Display Matrix Table (Exact OnlyDict Video | Sidebar matrix) */}
          <div className="od-settings-group">
            <SettingsToggleRow
              label="Hiện phụ đề gốc ở video"
              checked={settings.videoShowOriginal}
              onChange={(videoShowOriginal) => onUpdate({ videoShowOriginal })}
            />

            <div
              className="od-display-matrix"
              role="group"
              aria-label="Hiển thị phụ đề nâng cao"
            >
              <div className="od-display-matrix-head" aria-hidden="true">
                <span />
                <span>Video</span>
                <span>Danh sách</span>
              </div>
              <div className="od-display-matrix-row">
                <span className="od-settings-row-text">
                  <strong>Pinyin / Cách đọc</strong>
                  <small>Tự hiện cho ngôn ngữ không dùng chữ ABC (Trung, Nhật, Hàn, Nga…)</small>
                </span>
                <div className="od-matrix-cell">
                  <SettingsSwitch
                    checked={settings.videoShowPronunciation}
                    label="Hiện phiên âm trên Video"
                    onChange={(videoShowPronunciation) => onUpdate({ videoShowPronunciation })}
                  />
                </div>
                <div className="od-matrix-cell">
                  <SettingsSwitch
                    checked={settings.videoSubtitleListShowPronunciation}
                    label="Hiện phiên âm ở Danh sách phụ đề"
                    onChange={(videoSubtitleListShowPronunciation) =>
                      onUpdate({ videoSubtitleListShowPronunciation })
                    }
                  />
                </div>
              </div>
              <div className="od-display-matrix-row">
                <span className="od-settings-row-text">
                  <strong>Phụ đề dịch</strong>
                  <small>Bản dịch sang ngôn ngữ đích đã chọn</small>
                </span>
                <div className="od-matrix-cell">
                  <SettingsSwitch
                    checked={settings.videoShowTranslation}
                    label="Hiện phụ đề dịch trên Video"
                    onChange={(videoShowTranslation) => onUpdate({ videoShowTranslation })}
                  />
                </div>
                <div className="od-matrix-cell">
                  <SettingsSwitch
                    checked={settings.videoSubtitleListShowTranslation}
                    label="Hiện phụ đề dịch ở Danh sách phụ đề"
                    onChange={(videoSubtitleListShowTranslation) =>
                      onUpdate({ videoSubtitleListShowTranslation })
                    }
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Section 3: Learning & Playback Controls (Exact OnlyDict toggles) */}
          <div className="od-settings-group">
            <SettingsToggleRow
              label="Spoil sub — che phụ đề để luyện nghe"
              description="Rê chuột (máy tính) hoặc chạm vào phụ đề (điện thoại) để xem"
              checked={settings.videoSpoilSub}
              onChange={(videoSpoilSub) => onUpdate({ videoSpoilSub })}
            />
            <SettingsToggleRow
              label="Tự động dừng sau mỗi câu phụ đề"
              description="Dừng ở cuối mỗi câu để luyện shadowing / nghe chép chính tả"
              checked={settings.videoPauseAfterSubtitle}
              onChange={(videoPauseAfterSubtitle) => onUpdate({ videoPauseAfterSubtitle })}
            />
            <SettingsToggleRow
              label="Tạm dừng khi click / chạm phụ đề"
              checked={settings.videoPauseOnClick}
              onChange={(videoPauseOnClick) => onUpdate({ videoPauseOnClick })}
            />
            <SettingsToggleRow
              label="Hiện thanh điều khiển phụ đề"
              description="Nút tua câu trước/sau, lặp lại câu, kéo vị trí & bật dừng câu (máy tính)"
              checked={settings.videoShowSubtitleControls}
              onChange={(videoShowSubtitleControls) => onUpdate({ videoShowSubtitleControls })}
            />
            <SettingsToggleRow
              label="Hiện danh sách phụ đề"
              description="Bảng toàn bộ phụ đề bên phải (máy tính) hoặc ngăn kéo dưới (điện thoại)"
              checked={settings.videoShowSubtitleList}
              onChange={(videoShowSubtitleList) => onUpdate({ videoShowSubtitleList })}
            />
            <SettingsToggleRow
              label="Hiện từ điển mini khi tra từ"
              description="Rê chuột hoặc chạm vào từng từ trong phụ đề để xem nghĩa & cách đọc"
              checked={settings.videoShowMiniDictionary}
              onChange={(videoShowMiniDictionary) => onUpdate({ videoShowMiniDictionary })}
            />
            <SettingsToggleRow
              label="Tạm dừng khi hover phụ đề"
              description="Dành cho máy tính dùng chuột"
              checked={settings.videoPauseOnHover}
              onChange={(videoPauseOnHover) => onUpdate({ videoPauseOnHover })}
            />
            <SettingsToggleRow
              label="Phát tiếp sau hover"
              description="Tự phát lại khi rời chuột khỏi dòng phụ đề"
              checked={settings.videoResumeAfterHover}
              onChange={(videoResumeAfterHover) => onUpdate({ videoResumeAfterHover })}
            />
          </div>

          {/* Section 4: Appearance & Timing Sliders */}
          <div className="od-settings-group">
            <label className="od-settings-row od-settings-range-row">
              <span className="od-settings-row-text">
                <strong>Cỡ chữ phụ đề</strong>
                <small>{settings.videoSubtitleFontSize}px</small>
              </span>
              <input
                type="range"
                min={14}
                max={34}
                step={1}
                value={settings.videoSubtitleFontSize}
                onChange={(event) =>
                  onUpdate({ videoSubtitleFontSize: Number(event.target.value) })
                }
              />
            </label>

            <label className="od-settings-row od-settings-range-row">
              <span className="od-settings-row-text">
                <strong>Độ mờ nền phụ đề</strong>
                <small>
                  {settings.videoSubtitleBackgroundOpacity <= 0.02
                    ? "0% · Chữ trắng viền đen (không nền)"
                    : `${Math.round(settings.videoSubtitleBackgroundOpacity * 100)}% · Nền xám mờ + viền đen`}
                </small>
              </span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.04}
                value={settings.videoSubtitleBackgroundOpacity}
                onChange={(event) =>
                  onUpdate({
                    videoSubtitleBackgroundOpacity: Number(
                      Number(event.target.value).toFixed(2),
                    ),
                  })
                }
              />
            </label>

            <label className="od-settings-row od-settings-range-row">
              <span className="od-settings-row-text">
                <strong>Vị trí dọc phụ đề</strong>
                <small>
                  {Math.round(settings.videoSubtitlePosition)}% · Nhấn giữ vào phụ đề để kéo lên/xuống
                </small>
              </span>
              <input
                type="range"
                min={0}
                max={100}
                step={2}
                value={settings.videoSubtitlePosition}
                onChange={(event) =>
                  onUpdate({ videoSubtitlePosition: Number(event.target.value) })
                }
              />
            </label>

            <label className="od-settings-row od-settings-range-row">
              <span className="od-settings-row-text">
                <strong>Độ lệch thời gian (Offset)</strong>
                <small>
                  {settings.videoSubtitleOffset > 0
                    ? `+${settings.videoSubtitleOffset.toFixed(1)}s`
                    : `${settings.videoSubtitleOffset.toFixed(1)}s`}
                </small>
              </span>
              <input
                type="range"
                min={-5}
                max={5}
                step={0.1}
                value={settings.videoSubtitleOffset}
                onChange={(event) =>
                  onUpdate({
                    videoSubtitleOffset: Number(Number(event.target.value).toFixed(1)),
                  })
                }
              />
            </label>
          </div>
        </div>
      </section>
    </div>
  );

  return createPortal(modal, portalTarget);
}
