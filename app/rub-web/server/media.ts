import fs from "node:fs";
import path from "node:path";

export const INITIAL_OPEN_RANGE_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB for fast first-frame & preload
export const DEFAULT_OPEN_RANGE_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB for steady streaming

export type ByteRangeResult =
  | { kind: "full" }
  | { kind: "partial"; start: number; end: number }
  | { kind: "invalid" };

export function parseByteRange(
  rangeHeader: string | undefined,
  fileSize: number,
  openChunkBytes = DEFAULT_OPEN_RANGE_CHUNK_BYTES,
  initialChunkBytes = INITIAL_OPEN_RANGE_CHUNK_BYTES,
): ByteRangeResult {
  if (!rangeHeader) return { kind: "full" };
  if (fileSize <= 0) return { kind: "invalid" };

  const trimmed = rangeHeader.trim();
  if (!trimmed.startsWith("bytes=")) return { kind: "invalid" };

  const spec = trimmed.slice("bytes=".length).split(",")[0]?.trim();
  if (!spec || !spec.includes("-")) return { kind: "invalid" };

  const [rawStart, rawEnd] = spec.split("-", 2);
  if (rawStart === undefined || rawEnd === undefined) return { kind: "invalid" };

  // Suffix range: bytes=-500 (last 500 bytes)
  if (rawStart === "") {
    if (!/^\d+$/.test(rawEnd)) return { kind: "invalid" };
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "invalid" };
    const start = Math.max(0, fileSize - suffix);
    return { kind: "partial", start, end: fileSize - 1 };
  }

  if (!/^\d+$/.test(rawStart)) return { kind: "invalid" };
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= fileSize) {
    return { kind: "invalid" };
  }

  // Open-ended range: bytes=start- (use smaller initial chunk at start=0 for instant playback & preloading)
  if (rawEnd === "") {
    const chunkLimit = start === 0 ? Math.min(openChunkBytes, initialChunkBytes) : openChunkBytes;
    const end = Math.min(fileSize - 1, start + chunkLimit - 1);
    return { kind: "partial", start, end };
  }

  if (!/^\d+$/.test(rawEnd)) return { kind: "invalid" };
  const requestedEnd = Number(rawEnd);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return { kind: "invalid" };
  }

  return { kind: "partial", start, end: Math.min(fileSize - 1, requestedEnd) };
}

const warehouseRootRealpathCache = new Map<string, string>();

async function resolveWarehouseRootRealpathAsync(warehouseDir: string): Promise<string | null> {
  const resolved = path.resolve(warehouseDir);
  const cached = warehouseRootRealpathCache.get(resolved);
  if (cached) return cached;
  try {
    const real = await fs.promises.realpath(resolved);
    warehouseRootRealpathCache.set(resolved, real);
    return real;
  } catch {
    return null;
  }
}

export interface ResolvedWarehouseFile {
  filePath: string;
  size: number;
}

export async function resolveWarehouseFileAsync(
  warehouseDir: string,
  relpath: string,
): Promise<ResolvedWarehouseFile | null> {
  if (!relpath || path.isAbsolute(relpath) || relpath.includes("\0")) {
    return null;
  }
  const normalizedRoot = await resolveWarehouseRootRealpathAsync(warehouseDir);
  if (!normalizedRoot) return null;
  const candidate = path.resolve(normalizedRoot, relpath);
  const rootPrefix = normalizedRoot.endsWith(path.sep)
    ? normalizedRoot
    : normalizedRoot + path.sep;
  if (!candidate.startsWith(rootPrefix)) {
    return null;
  }
  try {
    const realCandidate = await fs.promises.realpath(candidate);
    if (!realCandidate.startsWith(rootPrefix)) {
      return null;
    }
    const stat = await fs.promises.stat(realCandidate);
    if (!stat.isFile()) return null;
    return { filePath: realCandidate, size: stat.size };
  } catch {
    return null;
  }
}

export function resolveWarehouseFile(warehouseDir: string, relpath: string): string | null {
  if (!relpath || path.isAbsolute(relpath) || relpath.includes("\0")) {
    return null;
  }
  const normalizedRoot = fs.realpathSync(path.resolve(warehouseDir));
  const candidate = path.resolve(normalizedRoot, relpath);
  const rootPrefix = normalizedRoot.endsWith(path.sep)
    ? normalizedRoot
    : normalizedRoot + path.sep;
  if (!candidate.startsWith(rootPrefix)) {
    return null;
  }
  if (!fs.existsSync(candidate)) {
    return null;
  }
  try {
    const realCandidate = fs.realpathSync(candidate);
    if (!realCandidate.startsWith(rootPrefix)) {
      return null;
    }
    const stat = fs.statSync(realCandidate);
    if (!stat.isFile()) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

export function convertSrtToVtt(srtContent: string): string {
  const normalized = srtContent
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();

  if (!normalized) return "WEBVTT\n\n";
  if (normalized.startsWith("WEBVTT")) return `${normalized}\n`;

  const blocks = normalized.split(/\n{2,}/);
  const cues: string[] = [];

  for (const block of blocks) {
    const lines = block.split("\n");
    if (lines.length === 0) continue;
    // Strip optional numeric sequence index line before timestamp line
    let startIdx = 0;
    if (lines.length >= 2 && /^\d+$/.test(lines[0]!.trim()) && lines[1]!.includes("-->")) {
      startIdx = 1;
    }
    const cueLines = lines.slice(startIdx).map((line, idx) => {
      if (idx === 0 && line.includes("-->")) {
        return line.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
      }
      return line;
    });
    if (cueLines.length > 0) {
      cues.push(cueLines.join("\n"));
    }
  }

  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

const LANGUAGE_LABELS: Record<string, string> = {
  vi: "Tiếng Việt",
  en: "English",
  zh: "中文",
  "zh-hans": "中文 (Giản thể)",
  "zh-hant": "中文 (Phồn thể)",
  "zh-cn": "中文",
  ja: "日本語",
  ko: "한국어",
  fr: "Français",
  es: "Español",
  de: "Deutsch",
};

export function parseSubtitleMeta(relpath: string): { lang: string; label: string } {
  const base = path.basename(relpath).replace(/\.(vtt|srt)$/i, "");
  const isVerifiedLyrics = /^lyrics_verified(?:[._-]|$)/i.test(base);
  // Matches: lyrics_verified_vi, subtitle_01_vi, subtitle_02_zh-Hans, video.en, video.vi-VN
  const match =
    base.match(/(?:^|[._-])(zh-hans|zh-hant|zh-cn|zh-tw|vi|en|zh|ja|ko|fr|es|de)(?:-[A-Za-z0-9]+)?$/i) ??
    base.match(/(?:^|[._-])([a-z]{2})(?:$|[._-])/i);
  const rawLang = (match?.[1] ?? "und").toLowerCase();
  const shortLang = rawLang.startsWith("zh") ? "zh" : rawLang;
  const langLabel = LANGUAGE_LABELS[rawLang] ?? LANGUAGE_LABELS[shortLang] ?? rawLang.toUpperCase();
  if (isVerifiedLyrics) {
    return {
      lang: shortLang === "und" ? "vi" : shortLang,
      label: rawLang === "und" ? "🎵 Lời bài hát" : `🎵 Lời bài hát (${langLabel})`,
    };
  }
  return { lang: shortLang === "und" ? "vi" : shortLang, label: langLabel };
}

export function mediaContentType(filePath: string, dbMediaType?: string | null): string {
  const normalizedDb = dbMediaType?.trim().toLowerCase();
  if (normalizedDb && normalizedDb.includes("/") && normalizedDb !== "application/octet-stream") {
    return dbMediaType!.trim();
  }
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".mp4":
    case ".m4v":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".mov":
      return "video/quicktime";
    case ".mp3":
      return "audio/mpeg";
    case ".m4a":
      return "audio/mp4";
    case ".aac":
      return "audio/aac";
    case ".ogg":
      return "audio/ogg";
    case ".opus":
      return "audio/opus";
    case ".wav":
      return "audio/wav";
    case ".flac":
      return "audio/flac";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".avif":
      return "image/avif";
    case ".vtt":
      return "text/vtt; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

export interface ImageDimensions {
  width: number;
  height: number;
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

export function parseImageDimensionsBuffer(buf: Buffer): ImageDimensions | null {
  if (buf.length < 10) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR at bytes 16..23
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // GIF87a / GIF89a
  if (
    buf.length >= 10 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38
  ) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // WebP: RIFF .... WEBP
  if (
    buf.length >= 30 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }

  // JPEG: FF D8 ... SOF marker
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= buf.length) {
      while (offset < buf.length && buf[offset] !== 0xff) {
        offset += 1;
      }
      while (offset < buf.length && buf[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= buf.length) break;
      const marker = buf[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue; // Standalone markers
      if (offset + 2 > buf.length) break;
      const segmentLength = buf.readUInt16BE(offset);
      if (segmentLength < 2) break;
      if (JPEG_SOF_MARKERS.has(marker)) {
        if (offset + 7 > buf.length) break;
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += segmentLength;
    }
  }

  return null;
}

export function readImageDimensions(filePath: string): ImageDimensions | null {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const stat = fs.fstatSync(fd);
      const readLen = Math.min(stat.size, 65536);
      if (readLen < 10) return null;
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, 0);
      return parseImageDimensionsBuffer(buf);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

const SLIDE_STEM_RE = /^(?:image|img|photo|slide|live)[_-]?(\d+)$/i;

export function parseSlideStemKey(relpath: string): {
  key: string;
  order: number;
  isIndexedSlide: boolean;
} {
  const stem = path.basename(relpath, path.extname(relpath)).trim().toLowerCase();
  const match = stem.match(SLIDE_STEM_RE);
  if (match?.[1]) {
    const num = Number.parseInt(match[1], 10);
    return { key: `idx:${num}`, order: num, isIndexedSlide: true };
  }
  return { key: `stem:${stem}`, order: Number.MAX_SAFE_INTEGER, isIndexedSlide: false };
}
