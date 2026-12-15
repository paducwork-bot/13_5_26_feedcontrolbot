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

const SAVED_STORAGE_KEY_PREFIX = "rub:saved-video-keys:v2:";

function savedStorageKey(userId?: string | null): string {
  const safeId = userId?.trim() || "owner";
  return `${SAVED_STORAGE_KEY_PREFIX}${safeId}`;
}

export function loadSavedKeys(userId?: string | null): string[] {
  try {
    const raw =
      window.localStorage.getItem(savedStorageKey(userId)) ??
      (userId === "owner" || !userId
        ? window.localStorage.getItem("rub:saved-video-keys:v1")
        : null);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

export function persistSavedKeys(keys: readonly string[], userId?: string | null): void {
  try {
    window.localStorage.setItem(savedStorageKey(userId), JSON.stringify(keys));
  } catch {
    // Ignore private-mode storage quota errors
  }
}

export function formatRelativeTimeVi(isoString: string | null | undefined): string {
  if (!isoString) return "Chưa có hoạt động";
  const ts = Date.parse(isoString);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "vừa xong";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} giờ trước`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} ngày trước`;
  return new Date(ts).toLocaleDateString("vi-VN");
}

export function formatSignedScore(score: number): string {
  if (!Number.isFinite(score)) return "0.00";
  return score > 0 ? `+${score.toFixed(2)}` : score.toFixed(2);
}

export function getInitials(name: string): string {
  const cleaned = name.trim().replace(/^@+/, "");
  if (!cleaned) return "R";
  const withoutParens = cleaned.replace(/\s*[([][^)\]]*[)\]]/g, " ").trim();
  const base = withoutParens || cleaned;
  const words = base
    .split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter(Boolean);
  if (words.length >= 2) {
    const first = Array.from(words[0]!)[0] ?? "";
    const last = Array.from(words[words.length - 1]!)[0] ?? "";
    return `${first}${last}`.toUpperCase();
  }
  const single = words[0] ?? cleaned.replace(/[^\p{L}\p{N}]+/gu, "");
  if (!single) return "R";
  return Array.from(single).slice(0, 2).join("").toUpperCase();
}
