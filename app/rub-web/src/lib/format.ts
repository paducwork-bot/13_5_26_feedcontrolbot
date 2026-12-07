import type { Orientation, Platform } from "../../shared/contracts";
import { PLATFORM_LABELS } from "../../shared/contracts";

const MIN_VIDEO_ASPECT = 0.25;
const MAX_VIDEO_ASPECT = 4;

export function resolveVideoAspectRatio(
  width: number | null | undefined,
  height: number | null | undefined,
  orientation: Orientation,
): number {
  if (
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    const ratio = width / height;
    const clamped = Math.min(MAX_VIDEO_ASPECT, Math.max(MIN_VIDEO_ASPECT, ratio));
    return Number(clamped.toFixed(6));
  }
  return orientation === "portrait" ? Number((9 / 16).toFixed(6)) : Number((16 / 9).toFixed(6));
}

export function formatPlaybackTime(seconds: number): string {
  const value = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const secs = value % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

export function formatCompactCount(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(value);
}

export function platformName(platform: Platform): string {
  return PLATFORM_LABELS[platform] ?? platform;
}

const SAVED_STORAGE_KEY = "rub:saved-video-keys:v1";

export function loadSavedKeys(): string[] {
  try {
    const raw = window.localStorage.getItem(SAVED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

export function persistSavedKeys(keys: readonly string[]): void {
  try {
    window.localStorage.setItem(SAVED_STORAGE_KEY, JSON.stringify(keys));
  } catch {
    // Ignore private-mode storage quota errors
  }
}
