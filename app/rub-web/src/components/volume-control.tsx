import { Monitor, Volume1, Volume2, VolumeX } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { SystemVolumeSource } from "../../shared/contracts";

export interface VolumeControlProps {
  /** Displayed volume 0..1 (0 when muted; stays at actual level while autoplay-blocked) */
  displayedVolume: number;
  /** True when sound is unmuted at `displayedVolume`, but browser autoplay blocked output until first gesture */
  autoplayBlocked?: boolean;
  /** Whether the player audio is ready */
  disabled?: boolean;
  /** True when synchronized 2-way with host/local OS master volume (macOS, Windows, or Linux) */
  systemSynced?: boolean;
  /** Active OS source ("macos" | "windows" | "linux" | "browser") */
  systemSource?: SystemVolumeSource;
  /** True on phones/tablets (iOS/iPadOS/Android): speaker toggles mute only, hardware buttons control loudness */
  hardwareVolumeOnly?: boolean;
  /** Show 1-click PC sync button inside popover when on a remote desktop computer */
  canConnectLocalBridge?: boolean;
  /** Connect to local desktop bridge or download the 1-click OS sync script */
  onConnectLocalBridge?: () => void;
  /** Toggle mute/unmute when clicking the speaker icon */
  onToggleMute: () => void;
  /** Called continuously while dragging (immediate=false) and on release/click/key/wheel (immediate=true) */
  onChangeVolume: (nextVolume: number, meta: { immediate: boolean; countGesture: boolean }) => void;
  /** Called when a pointer drag begins on the vertical track */
  onDragStart?: () => void;
  /** Called when a pointer drag ends on the vertical track */
  onDragEnd?: () => void;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function formatSourceShortBadge(source: SystemVolumeSource): string {
  if (source === "macos") return "Mac";
  if (source === "windows") return "Win";
  if (source === "linux") return "Linux";
  return "PC";
}

function formatSourceDisplayName(source: SystemVolumeSource): string {
  if (source === "macos") return "máy Mac";
  if (source === "windows") return "Windows";
  if (source === "linux") return "Linux";
  return "máy tính";
}

export function VolumeControl({
  displayedVolume,
  autoplayBlocked = false,
  disabled = false,
  systemSynced = false,
  systemSource = "browser",
  hardwareVolumeOnly = false,
  canConnectLocalBridge = false,
  onConnectLocalBridge,
  onToggleMute,
  onChangeVolume,
  onDragStart,
  onDragEnd,
}: VolumeControlProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const [dragging, setDragging] = useState(false);

  const pct = Math.round(clamp01(displayedVolume) * 100);
  const sourceBadge = formatSourceShortBadge(systemSource);
  const sourceName = formatSourceDisplayName(systemSource);

  const volumeFromClientY = useCallback(
    (clientY: number): number => {
      const track = trackRef.current;
      if (!track) return clamp01(displayedVolume);
      const rect = track.getBoundingClientRect();
      if (rect.height <= 0) return clamp01(displayedVolume);
      const raw = (rect.bottom - clientY) / rect.height;
      return Number(clamp01(raw).toFixed(2));
    },
    [displayedVolume],
  );

  const handleTrackPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || event.button > 0) return;
    event.preventDefault();
    event.stopPropagation();
    draggingRef.current = true;
    setDragging(true);
    onDragStart?.();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events
    }
    const next = volumeFromClientY(event.clientY);
    onChangeVolume(next, { immediate: false, countGesture: false });
  };

  const handleTrackPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    event.preventDefault();
    const next = volumeFromClientY(event.clientY);
    onChangeVolume(next, { immediate: false, countGesture: false });
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore release errors
    }
    const finalVol = volumeFromClientY(event.clientY);
    onChangeVolume(finalVol, { immediate: true, countGesture: false });
    onDragEnd?.();
  };

  const handleSliderKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    let delta = 0;
    if (event.key === "ArrowUp" || event.key === "ArrowRight") delta = 0.05;
    else if (event.key === "ArrowDown" || event.key === "ArrowLeft") delta = -0.05;
    else if (event.key === "PageUp") delta = 0.15;
    else if (event.key === "PageDown") delta = -0.15;
    else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      onChangeVolume(0, { immediate: true, countGesture: true });
      return;
    } else if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      onChangeVolume(1, { immediate: true, countGesture: true });
      return;
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    onChangeVolume(clamp01(displayedVolume + delta), { immediate: true, countGesture: true });
  };

  // Allow gentle mouse-wheel / trackpad volume adjustment when hovering over the speaker or popover
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || disabled || hardwareVolumeOnly) return;
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) < 2) return;
      event.preventDefault();
      event.stopPropagation();
      const step = event.deltaY < 0 ? 0.05 : -0.05;
      onChangeVolume(clamp01(displayedVolume + step), { immediate: true, countGesture: true });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [disabled, displayedVolume, hardwareVolumeOnly, onChangeVolume]);

  return (
    <div
      ref={wrapRef}
      className={`toolbar-volume-wrap ${dragging ? "is-dragging" : ""} ${systemSynced ? "is-system-synced" : ""} ${hardwareVolumeOnly ? "is-hardware-only" : ""}`}
    >
      {!hardwareVolumeOnly && (
        <div
          className="volume-popover"
          role="group"
          aria-label={systemSynced ? `Âm lượng ${sourceName}` : "Âm lượng"}
        >
          {systemSynced && (
            <span
              className="volume-sync-tag"
              title={`Đang đồng bộ 2 chiều với âm lượng hệ thống ${sourceName}`}
            >
              {sourceBadge}
            </span>
          )}
          <span className="volume-pct">{pct}%</span>
          <div
            ref={trackRef}
            className="volume-vtrack"
            role="slider"
            tabIndex={disabled ? -1 : 0}
            aria-orientation="vertical"
            aria-label={systemSynced ? `Điều chỉnh âm lượng ${sourceName}` : "Điều chỉnh âm lượng"}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            aria-valuetext={`${pct}%`}
            onPointerDown={handleTrackPointerDown}
            onPointerMove={handleTrackPointerMove}
            onPointerUp={finishDrag}
            onPointerCancel={finishDrag}
            onKeyDown={handleSliderKeyDown}
          >
            <div className="volume-vtrack-bar">
              <div
                className="volume-vtrack-fill"
                style={{ "--vol-pct": `${pct}%` } as CSSProperties}
              />
              <span
                className="volume-vtrack-thumb"
                style={{ "--vol-pct": `${pct}%` } as CSSProperties}
              />
            </div>
          </div>
          {!systemSynced && canConnectLocalBridge && onConnectLocalBridge && (
            <button
              type="button"
              className="volume-bridge-btn"
              aria-label="Đồng bộ 2 chiều với âm lượng máy tính này"
              title="Đồng bộ 2 chiều với loa máy tính (Windows / Mac / Linux)"
              onClick={(event) => {
                event.stopPropagation();
                onConnectLocalBridge();
              }}
            >
              <Monitor size={10} aria-hidden="true" />
              <span>PC</span>
            </button>
          )}
        </div>
      )}
      <button
        type="button"
        className="toolbar-audio"
        disabled={disabled}
        aria-label={
          autoplayBlocked
            ? "Mở âm thanh (trình duyệt đang tạm chặn tự phát)"
            : pct <= 0
              ? "Bật âm thanh"
              : "Tắt âm thanh"
        }
        title={
          autoplayBlocked
            ? hardwareVolumeOnly
              ? "Trình duyệt tạm chặn tự phát tiếng · Bấm để mở tiếng"
              : systemSynced
                ? `Âm lượng ${sourceName} ${pct}% · Trình duyệt tạm chặn tự phát tiếng, bấm để mở`
                : `Âm lượng ${pct}% · Trình duyệt tạm chặn tự phát tiếng, bấm để mở`
            : hardwareVolumeOnly
              ? pct <= 0
                ? "Bật âm thanh (dùng nút âm lượng trên máy để chỉnh to/nhỏ)"
                : "Tắt âm thanh (đang theo âm lượng phần cứng của điện thoại)"
              : systemSynced
                ? `Âm lượng ${sourceName} ${pct}% · Đồng bộ 2 chiều (Phím M / - / + hoặc phím loa máy tính)`
                : `Âm lượng ${pct}% (Phím M / - / +)`
        }
        onClick={onToggleMute}
      >
        {autoplayBlocked || pct <= 0 ? (
          <VolumeX size={18} />
        ) : hardwareVolumeOnly || pct >= 50 ? (
          <Volume2 size={18} />
        ) : (
          <Volume1 size={18} />
        )}
      </button>
    </div>
  );
}
