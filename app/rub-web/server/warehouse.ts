import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type FeedQuery,
  type FeedResponse,
  MEDIA_FORMAT_FILTER_LABELS,
  MEDIA_KIND_LABELS,
  type MediaFormatFilter,
  type MediaKind,
  type MediaSlide,
  type Orientation,
  type Platform,
  type SubtitleTrack,
  type TopicsResponse,
  type TopicSummary,
  type VideoDetails,
  type WarehouseVideo,
} from "../shared/contracts.js";
import {
  type ImageDimensions,
  parseSlideStemKey,
  parseSubtitleMeta,
  readImageDimensions,
  resolveWarehouseFile,
} from "./media.js";
import { TaxonomyLookup } from "./taxonomy.js";

interface DbVideoRow {
  video_key: string;
  platform: string;
  post_id: string;
  bundle_relpath: string;
  account_handle: string | null;
  profile_url: string | null;
  post_url: string | null;
  title: string | null;
  has_video: number;
  has_transcript: number;
  duration_sec: number | null;
  width: number | null;
  height: number | null;
  video_codec: string | null;
  audio_type: string | null;
  content_format: string | null;
  has_vocals?: number | null;
  lyrics_status?: string | null;
  song_title?: string | null;
  song_artist?: string | null;
  primary_topic: string | null;
  labels_json: string | null;
  video_language: string | null;
  quality_grade: string | null;
  quality_score: number | null;
  selection_score: number | null;
  views: number | null;
  likes: number | null;
  saves: number | null;
  comments: number | null;
  published_at: string | null;
  ingested_at: string;
  updated_at: string;
}

interface DbAssetRow {
  video_key: string;
  role: string;
  relpath: string;
  sha256: string;
  size_bytes: number;
  media_type: string | null;
}

interface BundleMetaCacheEntry {
  updatedAt: string;
  author: string | null;
  caption: string | null;
  summaryVi: string | null;
}

interface AssessmentJson {
  summary_vi?: string;
  visual_observation?: string;
  content_structure?: {
    hook?: string | null;
    development?: string | null;
    close?: string | null;
  };
  quality?: {
    reasoning_vi?: string;
    dimensions?: Record<string, number>;
  };
  cautions?: unknown[];
}

export interface SubtitleAsset {
  index: number;
  lang: string;
  label: string;
  relpath: string;
  isSrt: boolean;
  sha256: string;
}

export interface IndexedSlide {
  index: number;
  kind: "image" | "live_photo" | "video";
  imageRelpath: string | null;
  imageSha256: string | null;
  imageMediaType: string | null;
  videoRelpath: string | null;
  videoSha256: string | null;
  videoMediaType: string | null;
  width: number | null;
  height: number | null;
  durationSec: number | null;
}

export interface IndexedVideo {
  video: WarehouseVideo;
  bundleRelpath: string;
  videoAssetRelpath: string | null;
  videoAssetSha256: string | null;
  videoAssetMediaType: string | null;
  audioAssetRelpath: string | null;
  audioAssetSha256: string | null;
  audioAssetMediaType: string | null;
  posterAssetRelpath: string | null;
  posterAssetSha256: string | null;
  posterAssetMediaType: string | null;
  slides: IndexedSlide[];
  assessmentRelpath: string | null;
  scriptRelpath: string | null;
  subtitles: SubtitleAsset[];
  audioType: string | null;
  contentFormat: string | null;
  hideSubtitles: boolean;
  lyricsStatus: string | null;
  songTitle: string | null;
  songArtist: string | null;
  searchHaystack: string;
}

const VALID_PLATFORMS = new Set<Platform>(["tiktok", "douyin", "youtube", "bilibili"]);
const STAT_CHECK_INTERVAL_MS = 3000;
const DISK_AUDIO_EXTS = new Set([".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".flac"]);

function isValidPlatform(value: string): value is Platform {
  return VALID_PLATFORMS.has(value as Platform);
}

function parseJsonStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  } catch {
    return [];
  }
}

function normalizePositiveInt(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

function normalizeNonNegativeInt(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function resolveOrientation(
  width: number | null,
  height: number | null,
  platform: Platform,
): Orientation {
  if (width && height) {
    return width > height ? "landscape" : "portrait";
  }
  return platform === "youtube" || platform === "bilibili" ? "landscape" : "portrait";
}

function isGenericPlatformTitle(title: string | null): boolean {
  if (!title) return true;
  const trimmed = title.trim();
  if (!trimmed) return true;
  return /\s+(trên|on)\s+tiktok$/i.test(trimmed) || /^tiktok\s*-/i.test(trimmed);
}

function readTextFileTrimmed(filePath: string | null, maxBytes = 64 * 1024): string | null {
  if (!filePath) return null;
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const stat = fs.fstatSync(fd);
      const length = Math.min(stat.size, maxBytes);
      if (length <= 0) return null;
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, 0);
      const text = buf.toString("utf8").replace(/^\uFEFF/, "").trim();
      return text || null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function parseAuthorFromMetadataTxt(text: string | null): string | null {
  if (!text) return null;
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^(?:Author|Profile Name|Channel)\s*:\s*(.+)$/i);
    if (match?.[1]) {
      const value = match[1].trim();
      if (value && value.toLowerCase() !== "unknown") return value;
    }
  }
  return null;
}

function firstMeaningfulLine(text: string | null, maxLen = 180): string | null {
  if (!text) return null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/\s+/g, " ");
    if (line.length >= 4) {
      return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
    }
  }
  return null;
}

function pickBestAssessment(relpaths: string[]): string | null {
  if (relpaths.length === 0) return null;
  const score = (rel: string): number => {
    const base = path.basename(rel).toLowerCase();
    if (base.startsWith("auto_v3")) return 40;
    if (base.startsWith("auto_v2")) return 30;
    if (base.startsWith("auto_v1")) return 20;
    return 10;
  };
  return [...relpaths].sort((a, b) => score(b) - score(a) || b.localeCompare(a))[0] ?? null;
}

function pickBestPoster(frames: DbAssetRow[], images: DbAssetRow[]): DbAssetRow | null {
  if (frames.length > 0) {
    const score = (rel: string): number => {
      const base = path.basename(rel).toLowerCase();
      if (base.includes("middle")) return 30;
      if (base.includes("start")) return 20;
      if (base.includes("end")) return 10;
      return 5;
    };
    return [...frames].sort((a, b) => score(b.relpath) - score(a.relpath))[0] ?? null;
  }
  return images[0] ?? null;
}

function subtitleTrackPriority(relpath: string): number {
  const base = path.basename(relpath).toLowerCase();
  if (base.startsWith("lyrics_verified")) return 0;
  if (!base.startsWith("asr_")) return 1;
  return 2;
}

function deduplicateSubtitles(rawSubs: DbAssetRow[]): SubtitleAsset[] {
  const byStem = new Map<string, DbAssetRow>();
  for (const asset of rawSubs) {
    const ext = path.extname(asset.relpath).toLowerCase();
    if (ext !== ".vtt" && ext !== ".srt") continue;
    const stem = asset.relpath.slice(0, -ext.length).toLowerCase();
    const existing = byStem.get(stem);
    if (!existing || (ext === ".vtt" && existing.relpath.toLowerCase().endsWith(".srt"))) {
      byStem.set(stem, asset);
    }
  }
  const sorted = [...byStem.values()].sort(
    (a, b) =>
      subtitleTrackPriority(a.relpath) - subtitleTrackPriority(b.relpath) ||
      a.relpath.localeCompare(b.relpath),
  );
  const seenLabels = new Map<string, number>();

  return sorted.map((asset, index) => {
    const { lang, label } = parseSubtitleMeta(asset.relpath);
    const seen = seenLabels.get(label) ?? 0;
    seenLabels.set(label, seen + 1);
    return {
      index,
      lang,
      label: seen === 0 ? label : `${label} (${seen + 1})`,
      relpath: asset.relpath,
      isSrt: asset.relpath.toLowerCase().endsWith(".srt"),
      sha256: asset.sha256,
    };
  });
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const result = [...items];
  const rand = mulberry32(seed);
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = result[i]!;
    result[i] = result[j]!;
    result[j] = tmp;
  }
  return result;
}

function matchesMediaFormatFilter(kind: MediaKind, filter: MediaFormatFilter): boolean {
  if (filter === "video") return kind === "video";
  if (filter === "photo") return kind === "photo" || kind === "photo_carousel";
  return kind === "live_photo" || kind === "live_photo_carousel";
}

function legacyVideoSlideKey(relpath: string): string | null {
  const stem = path.basename(relpath, path.extname(relpath)).trim().toLowerCase();
  if (stem === "video") return "idx:1";
  const match = stem.match(/^video[_-]?(\d+)$/);
  if (match?.[1]) return `idx:${Number.parseInt(match[1], 10)}`;
  return null;
}

function sortAssetsBySlideOrder(assets: DbAssetRow[]): DbAssetRow[] {
  return [...assets].sort((a, b) => {
    const ka = parseSlideStemKey(a.relpath);
    const kb = parseSlideStemKey(b.relpath);
    if (ka.order !== kb.order) return ka.order - kb.order;
    return a.relpath.localeCompare(b.relpath);
  });
}

export class WarehouseStore {
  readonly warehouseDir: string;
  readonly dbPath: string;
  private readonly taxonomy: TaxonomyLookup;
  private readonly bundleMetaCache = new Map<string, BundleMetaCacheEntry>();
  private readonly imageDimsCache = new Map<string, ImageDimensions | null>();
  private catalog: IndexedVideo[] = [];
  private catalogByKey = new Map<string, IndexedVideo>();
  private lastSignature = "";
  private lastCheckedAt = 0;

  constructor(options: { warehouseDir: string; taxonomy?: TaxonomyLookup }) {
    this.warehouseDir = path.resolve(options.warehouseDir);
    this.dbPath = path.join(this.warehouseDir, "warehouse.sqlite3");
    this.taxonomy = options.taxonomy ?? new TaxonomyLookup();
  }

  private getCachedImageDimensions(asset: DbAssetRow, resolvedPath: string): ImageDimensions | null {
    const cacheKey = `${asset.relpath}:${asset.sha256}`;
    if (this.imageDimsCache.has(cacheKey)) {
      return this.imageDimsCache.get(cacheKey) ?? null;
    }
    const dims = readImageDimensions(resolvedPath);
    this.imageDimsCache.set(cacheKey, dims);
    return dims;
  }

  private openDb(): DatabaseSync {
    try {
      return new DatabaseSync(this.dbPath, { readOnly: true });
    } catch {
      const db = new DatabaseSync(this.dbPath);
      db.exec("PRAGMA query_only = ON;");
      return db;
    }
  }

  private computeDbSignature(): string {
    const parts: string[] = [];
    for (const suffix of ["", "-wal"]) {
      const target = `${this.dbPath}${suffix}`;
      try {
        const stat = fs.statSync(target);
        parts.push(`${stat.size}:${Math.trunc(stat.mtimeMs)}`);
      } catch {
        parts.push("missing");
      }
    }
    return parts.join("|");
  }

  private ensureFresh(force = false): void {
    const now = Date.now();
    if (!force && this.catalog.length > 0 && now - this.lastCheckedAt < STAT_CHECK_INTERVAL_MS) {
      return;
    }
    this.lastCheckedAt = now;
    const signature = this.computeDbSignature();
    if (!force && signature === this.lastSignature && this.catalog.length > 0) {
      return;
    }
    this.reloadCatalog(signature);
  }

  private findDiskFallbackAudio(bundleRelpath: string): DbAssetRow | null {
    const audioDirRel = path.posix.join(bundleRelpath.replace(/\\/g, "/"), "audio");
    const candidateDir = path.resolve(this.warehouseDir, audioDirRel);
    const rootPrefix = this.warehouseDir.endsWith(path.sep)
      ? this.warehouseDir
      : this.warehouseDir + path.sep;
    if (!candidateDir.startsWith(rootPrefix) || !fs.existsSync(candidateDir)) {
      return null;
    }
    try {
      const entries = fs.readdirSync(candidateDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!DISK_AUDIO_EXTS.has(ext)) continue;
        const relpath = path.posix.join(audioDirRel, entry.name);
        const resolved = resolveWarehouseFile(this.warehouseDir, relpath);
        if (!resolved) continue;
        const stat = fs.statSync(resolved);
        if (stat.size <= 0) continue;
        return {
          video_key: "",
          role: "audio",
          relpath,
          sha256: `disk-${stat.size}-${Math.trunc(stat.mtimeMs)}`,
          size_bytes: stat.size,
          media_type: null,
        };
      }
    } catch {
      // Ignore unreadable audio directory
    }
    return null;
  }

  private readBundleMeta(
    videoKey: string,
    updatedAt: string,
    bundleRelpath: string,
    assessmentRelpath: string | null,
    needAuthor: boolean,
    needCaption: boolean,
  ): BundleMetaCacheEntry {
    const cached = this.bundleMetaCache.get(videoKey);
    if (cached && cached.updatedAt === updatedAt) {
      return cached;
    }

    let author: string | null = null;
    if (needAuthor) {
      const metaPath = resolveWarehouseFile(
        this.warehouseDir,
        path.join(bundleRelpath, "metadata/metadata.txt"),
      );
      author = parseAuthorFromMetadataTxt(readTextFileTrimmed(metaPath, 8192));
    }

    let caption: string | null = null;
    if (needCaption) {
      const contentPath = resolveWarehouseFile(
        this.warehouseDir,
        path.join(bundleRelpath, "metadata/content.txt"),
      );
      caption = readTextFileTrimmed(contentPath, 8192);
    }

    let summaryVi: string | null = null;
    if (assessmentRelpath) {
      const assessmentPath = resolveWarehouseFile(this.warehouseDir, assessmentRelpath);
      const rawJson = readTextFileTrimmed(assessmentPath, 64 * 1024);
      if (rawJson) {
        try {
          const parsed = JSON.parse(rawJson) as AssessmentJson;
          if (typeof parsed.summary_vi === "string" && parsed.summary_vi.trim()) {
            summaryVi = parsed.summary_vi.trim();
          }
        } catch {
          // Ignore malformed assessment JSON
        }
      }
    }

    const entry: BundleMetaCacheEntry = { updatedAt, author, caption, summaryVi };
    this.bundleMetaCache.set(videoKey, entry);
    return entry;
  }

  private reloadCatalog(signature: string): void {
    if (!fs.existsSync(this.dbPath)) {
      this.catalog = [];
      this.catalogByKey = new Map();
      this.lastSignature = signature;
      return;
    }

    const db = this.openDb();
    try {
      db.exec("PRAGMA busy_timeout = 3000;");
      const existingCols = new Set(
        (db.prepare("PRAGMA table_info(videos)").all() as Array<{ name: string }>).map(
          (col) => col.name,
        ),
      );
      const optionalLyricsCols = [
        existingCols.has("has_vocals") ? "has_vocals" : "NULL AS has_vocals",
        existingCols.has("lyrics_status") ? "lyrics_status" : "NULL AS lyrics_status",
        existingCols.has("song_title") ? "song_title" : "NULL AS song_title",
        existingCols.has("song_artist") ? "song_artist" : "NULL AS song_artist",
      ].join(", ");

      const videoRows = db
        .prepare(
          `SELECT
             video_key, platform, post_id, bundle_relpath, account_handle, profile_url, post_url,
             title, has_video, has_transcript, duration_sec, width, height, video_codec,
             audio_type, content_format, ${optionalLyricsCols}, primary_topic, labels_json, video_language,
             quality_grade, quality_score, selection_score, views, likes, saves, comments,
             published_at, ingested_at, updated_at
           FROM videos
           ORDER BY COALESCE(selection_score, quality_score, -1) DESC,
                    COALESCE(likes, 0) DESC,
                    ingested_at DESC,
                    video_key ASC`,
        )
        .all() as unknown as DbVideoRow[];

      const assetRows = db
        .prepare(
          `SELECT video_key, role, relpath, sha256, size_bytes, media_type
           FROM assets
           WHERE role IN ('video', 'live_video', 'image', 'audio', 'frame', 'subtitle', 'assessment', 'script')
           ORDER BY relpath ASC`,
        )
        .all() as unknown as DbAssetRow[];

      const assetsByVideo = new Map<string, DbAssetRow[]>();
      for (const asset of assetRows) {
        const list = assetsByVideo.get(asset.video_key);
        if (list) list.push(asset);
        else assetsByVideo.set(asset.video_key, [asset]);
      }

      const nextCatalog: IndexedVideo[] = [];
      const nextByKey = new Map<string, IndexedVideo>();

      for (const row of videoRows) {
        if (!isValidPlatform(row.platform)) continue;
        const assets = assetsByVideo.get(row.video_key) ?? [];

        const resolveNonEmpty = (list: DbAssetRow[]) =>
          list
            .filter((a) => a.size_bytes > 0)
            .map((asset) => ({
              asset,
              filePath: resolveWarehouseFile(this.warehouseDir, asset.relpath),
            }))
            .filter((entry): entry is { asset: DbAssetRow; filePath: string } => entry.filePath !== null);

        const validVideos = resolveNonEmpty(assets.filter((a) => a.role === "video"));
        const validLiveVideos = resolveNonEmpty(assets.filter((a) => a.role === "live_video"));
        const validImages = resolveNonEmpty(
          sortAssetsBySlideOrder(assets.filter((a) => a.role === "image")),
        );
        const validAudios = resolveNonEmpty(assets.filter((a) => a.role === "audio"));

        const isPhotoOrLivePost = validImages.length > 0 || validLiveVideos.length > 0;
        const baseMediaUrl = `/api/v1/media/${encodeURIComponent(row.platform)}/${encodeURIComponent(row.post_id)}`;

        let mediaKind: MediaKind = "video";
        let primaryVideo: DbAssetRow | null = null;
        let audioAsset: DbAssetRow | null = null;
        let indexedSlides: IndexedSlide[] = [];

        if (isPhotoOrLivePost) {
          const isPhotoUrl = /\/(?:photo|note)\//i.test(row.post_url ?? "");
          const slideEntries: Array<{
            key: string;
            order: number;
            image: { asset: DbAssetRow; filePath: string } | null;
            video: { asset: DbAssetRow; filePath: string } | null;
          }> = [];
          const slideMap = new Map<string, (typeof slideEntries)[number]>();

          for (const imgEntry of validImages) {
            const parsed = parseSlideStemKey(imgEntry.asset.relpath);
            let slotKey = parsed.key;
            if (slideMap.has(slotKey)) {
              slotKey = `${slotKey}:${imgEntry.asset.relpath}`;
            }
            const entry = {
              key: slotKey,
              order: parsed.order,
              image: imgEntry,
              video: null,
            };
            slideEntries.push(entry);
            slideMap.set(slotKey, entry);
          }

          const pairedClips: Array<{ asset: DbAssetRow; filePath: string; targetKey: string | null }> =
            [];
          for (const lv of validLiveVideos) {
            const parsed = parseSlideStemKey(lv.asset.relpath);
            pairedClips.push({ ...lv, targetKey: parsed.key });
          }
          if (validImages.length > 0) {
            for (const v of validVideos) {
              const parsed = parseSlideStemKey(v.asset.relpath);
              if (parsed.isIndexedSlide || slideMap.has(parsed.key)) {
                pairedClips.push({ ...v, targetKey: parsed.key });
              } else if (isPhotoUrl) {
                pairedClips.push({ ...v, targetKey: legacyVideoSlideKey(v.asset.relpath) });
              }
            }
          }

          for (const clip of pairedClips) {
            const existing = clip.targetKey ? slideMap.get(clip.targetKey) : undefined;
            if (existing && !existing.video) {
              existing.video = { asset: clip.asset, filePath: clip.filePath };
            } else {
              const parsed = parseSlideStemKey(clip.asset.relpath);
              const entry = {
                key: `live:${clip.asset.relpath}`,
                order: parsed.order,
                image: null,
                video: { asset: clip.asset, filePath: clip.filePath },
              };
              slideEntries.push(entry);
            }
          }

          slideEntries.sort((a, b) => a.order - b.order);

          indexedSlides = slideEntries.map((entry, idx) => {
            const dims = entry.image
              ? this.getCachedImageDimensions(entry.image.asset, entry.image.filePath)
              : null;
            const slideKind: IndexedSlide["kind"] =
              entry.image && entry.video
                ? "live_photo"
                : entry.video
                  ? "video"
                  : "image";
            return {
              index: idx,
              kind: slideKind,
              imageRelpath: entry.image?.asset.relpath ?? null,
              imageSha256: entry.image?.asset.sha256 ?? null,
              imageMediaType: entry.image?.asset.media_type ?? null,
              videoRelpath: entry.video?.asset.relpath ?? null,
              videoSha256: entry.video?.asset.sha256 ?? null,
              videoMediaType: entry.video?.asset.media_type ?? null,
              width: dims?.width ?? null,
              height: dims?.height ?? null,
              durationSec: null,
            };
          });

          if (indexedSlides.length === 0) continue;

          const anyLive = indexedSlides.some(
            (slide) => slide.kind === "live_photo" || slide.kind === "video",
          );
          mediaKind = anyLive
            ? indexedSlides.length > 1
              ? "live_photo_carousel"
              : "live_photo"
            : indexedSlides.length > 1
              ? "photo_carousel"
              : "photo";

          audioAsset =
            validAudios[0]?.asset ?? this.findDiskFallbackAudio(row.bundle_relpath);
        } else {
          const pickedVideo = validVideos.reduce<
            { asset: DbAssetRow; filePath: string } | undefined
          >((best, cur) => {
            if (!best) return cur;
            if (cur.asset.size_bytes !== best.asset.size_bytes) {
              return cur.asset.size_bytes > best.asset.size_bytes ? cur : best;
            }
            const curDefault = path.basename(cur.asset.relpath).toLowerCase() === "video.mp4";
            const bestDefault = path.basename(best.asset.relpath).toLowerCase() === "video.mp4";
            if (curDefault !== bestDefault) {
              return curDefault ? cur : best;
            }
            return cur.asset.relpath.localeCompare(best.asset.relpath) < 0 ? cur : best;
          }, undefined);
          if (!pickedVideo) continue;
          primaryVideo = pickedVideo.asset;
          mediaKind = "video";
        }

        const frames = assets.filter((a) => a.role === "frame");
        const imagesForPoster = validImages.map((entry) => entry.asset);
        const posterAsset = pickBestPoster(frames, imagesForPoster);
        const posterExists =
          posterAsset !== null &&
          resolveWarehouseFile(this.warehouseDir, posterAsset.relpath) !== null;

        const lyricsStatus = row.lyrics_status?.trim() || null;
        const hideSubtitles = lyricsStatus === "instrumental" || row.has_vocals === 0;
        const subtitles = hideSubtitles
          ? []
          : deduplicateSubtitles(assets.filter((a) => a.role === "subtitle"));
        const assessmentRelpath = pickBestAssessment(
          assets.filter((a) => a.role === "assessment").map((a) => a.relpath),
        );
        const scriptRelpath = hideSubtitles
          ? null
          : (assets.find((a) => a.role === "script")?.relpath ?? null);

        const handle = row.account_handle?.trim() || null;
        const handleIsNumeric = !handle || /^\d{6,}$/.test(handle);
        const genericTitle = isGenericPlatformTitle(row.title);

        const bundleMeta = this.readBundleMeta(
          row.video_key,
          row.updated_at,
          row.bundle_relpath,
          assessmentRelpath,
          handleIsNumeric,
          genericTitle,
        );

        const creator = (handleIsNumeric ? bundleMeta.author : handle) || handle || row.platform;
        const fallbackLabel = mediaKind === "video" ? "Video" : "Bài đăng";
        const displayTitle =
          (genericTitle
            ? firstMeaningfulLine(bundleMeta.caption) ||
              firstMeaningfulLine(bundleMeta.summaryVi) ||
              row.title?.trim()
            : row.title?.trim()) || `${fallbackLabel} ${row.post_id}`;

        const topicMeta = this.taxonomy.describe(row.primary_topic);
        const labels = parseJsonStringArray(row.labels_json);
        const firstSlide = indexedSlides[0] ?? null;
        const width = normalizePositiveInt(row.width) ?? firstSlide?.width ?? null;
        const height = normalizePositiveInt(row.height) ?? firstSlide?.height ?? null;
        const orientation = resolveOrientation(width, height, row.platform);

        const publicSubtitles: SubtitleTrack[] = subtitles.map((sub) => ({
          index: sub.index,
          lang: sub.lang,
          label: sub.label,
          url: `${baseMediaUrl}/subtitles/${sub.index}`,
        }));

        const publicSlides: MediaSlide[] = indexedSlides.map((slide) => ({
          index: slide.index,
          kind: slide.kind,
          imageUrl: slide.imageRelpath ? `${baseMediaUrl}/slides/${slide.index}/image` : null,
          videoUrl: slide.videoRelpath ? `${baseMediaUrl}/slides/${slide.index}/video` : null,
          width: slide.width,
          height: slide.height,
          durationSec: slide.durationSec,
        }));

        const hasLivePhoto =
          mediaKind === "live_photo" || mediaKind === "live_photo_carousel";

        const video: WarehouseVideo = {
          key: row.video_key,
          platform: row.platform,
          postId: row.post_id,
          mediaKind,
          orientation,
          width,
          height,
          durationSec:
            typeof row.duration_sec === "number" && Number.isFinite(row.duration_sec) && row.duration_sec >= 0
              ? Number(row.duration_sec.toFixed(2))
              : null,
          title: displayTitle.slice(0, 400),
          creator: creator.slice(0, 160),
          accountHandle: handle,
          postUrl: row.post_url?.trim() || null,
          primaryTopic: topicMeta?.id ?? null,
          primaryTopicLabel: topicMeta?.label ?? null,
          bigTopic: topicMeta?.bigTopicSlug ?? null,
          bigTopicLabel: topicMeta?.bigTopicLabel ?? null,
          labels,
          videoLanguage: row.video_language?.trim() || null,
          qualityGrade: row.quality_grade?.trim() || null,
          qualityScore:
            typeof row.quality_score === "number" && Number.isFinite(row.quality_score)
              ? Number(row.quality_score.toFixed(2))
              : null,
          selectionScore:
            typeof row.selection_score === "number" && Number.isFinite(row.selection_score)
              ? Number(row.selection_score.toFixed(2))
              : null,
          views: normalizeNonNegativeInt(row.views),
          likes: normalizeNonNegativeInt(row.likes),
          saves: normalizeNonNegativeInt(row.saves),
          comments: normalizeNonNegativeInt(row.comments),
          summaryVi: bundleMeta.summaryVi,
          publishedAt: row.published_at?.trim() || null,
          ingestedAt: row.ingested_at,
          videoCodec: row.video_codec?.trim() || null,
          hasPoster: posterExists,
          hasTranscript: !hideSubtitles && (row.has_transcript === 1 || scriptRelpath !== null),
          videoUrl: primaryVideo ? `${baseMediaUrl}/video` : null,
          posterUrl: posterExists ? `${baseMediaUrl}/poster.jpg` : null,
          audioUrl: audioAsset ? `${baseMediaUrl}/audio` : null,
          slides: publicSlides,
          slideCount: publicSlides.length,
          hasLivePhoto,
          subtitles: publicSubtitles,
        };

        const searchHaystack = [
          video.title,
          video.creator,
          video.accountHandle ?? "",
          video.primaryTopic ?? "",
          video.primaryTopicLabel ?? "",
          video.bigTopicLabel ?? "",
          video.summaryVi ?? "",
          MEDIA_KIND_LABELS[video.mediaKind],
          ...video.labels,
        ]
          .join(" ")
          .toLowerCase();

        const indexed: IndexedVideo = {
          video,
          bundleRelpath: row.bundle_relpath,
          videoAssetRelpath: primaryVideo?.relpath ?? null,
          videoAssetSha256: primaryVideo?.sha256 ?? null,
          videoAssetMediaType: primaryVideo?.media_type ?? null,
          audioAssetRelpath: audioAsset?.relpath ?? null,
          audioAssetSha256: audioAsset?.sha256 ?? null,
          audioAssetMediaType: audioAsset?.media_type ?? null,
          posterAssetRelpath: posterExists && posterAsset ? posterAsset.relpath : null,
          posterAssetSha256: posterExists && posterAsset ? posterAsset.sha256 : null,
          posterAssetMediaType: posterExists && posterAsset ? posterAsset.media_type : null,
          slides: indexedSlides,
          assessmentRelpath,
          scriptRelpath,
          subtitles,
          audioType: row.audio_type ?? null,
          contentFormat: row.content_format ?? null,
          hideSubtitles,
          lyricsStatus,
          songTitle: row.song_title?.trim() || null,
          songArtist: row.song_artist?.trim() || null,
          searchHaystack,
        };

        nextCatalog.push(indexed);
        nextByKey.set(row.video_key, indexed);
      }

      this.catalog = nextCatalog;
      this.catalogByKey = nextByKey;
      this.lastSignature = signature;
    } finally {
      db.close();
    }
  }

  health(): { totalVideos: number; warehouseDirName: string } {
    this.ensureFresh();
    return {
      totalVideos: this.catalog.length,
      warehouseDirName: path.basename(this.warehouseDir),
    };
  }

  getTopics(): TopicsResponse {
    this.ensureFresh();
    const platformCounts = new Map<Platform, number>();
    const formatCounts: Record<MediaFormatFilter, number> = {
      video: 0,
      photo: 0,
      live_photo: 0,
    };
    const bigTopicCounts = new Map<string, { label: string; count: number }>();
    const smallTopicCounts = new Map<string, { label: string; count: number }>();
    let unclassifiedCount = 0;

    for (const item of this.catalog) {
      const { platform, mediaKind, primaryTopic, primaryTopicLabel, bigTopic, bigTopicLabel } =
        item.video;
      platformCounts.set(platform, (platformCounts.get(platform) ?? 0) + 1);
      if (mediaKind === "video") formatCounts.video += 1;
      else if (mediaKind === "photo" || mediaKind === "photo_carousel") formatCounts.photo += 1;
      else formatCounts.live_photo += 1;

      if (!primaryTopic || !bigTopic || !bigTopicLabel) {
        unclassifiedCount += 1;
        continue;
      }

      const currentBig = bigTopicCounts.get(bigTopic);
      if (currentBig) currentBig.count += 1;
      else bigTopicCounts.set(bigTopic, { label: bigTopicLabel, count: 1 });

      if (primaryTopicLabel) {
        const currentSmall = smallTopicCounts.get(primaryTopic);
        if (currentSmall) currentSmall.count += 1;
        else smallTopicCounts.set(primaryTopic, { label: primaryTopicLabel, count: 1 });
      }
    }

    const platforms = (["tiktok", "douyin", "youtube", "bilibili"] as const)
      .map((platform) => ({ platform, count: platformCounts.get(platform) ?? 0 }))
      .filter((entry) => entry.count > 0);

    const formats = (["video", "photo", "live_photo"] as const)
      .map((format) => ({
        format,
        label: MEDIA_FORMAT_FILTER_LABELS[format],
        count: formatCounts[format],
      }))
      .filter((entry) => entry.count > 0);

    const topics: TopicSummary[] = [];

    // Highlight top specific learning topics first if they have meaningful counts, then big topics
    const featuredSmall = [...smallTopicCounts.entries()]
      .filter(([, meta]) => meta.count >= 5)
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 6);

    for (const [id, meta] of featuredSmall) {
      topics.push({
        id: `topic:${id}`,
        kind: "topic",
        label: meta.label,
        count: meta.count,
      });
    }

    const bigEntries = [...bigTopicCounts.entries()].sort((a, b) => b[1].count - a[1].count);
    for (const [slug, meta] of bigEntries) {
      topics.push({
        id: `big:${slug}`,
        kind: "big_topic",
        label: meta.label,
        count: meta.count,
      });
    }

    if (unclassifiedCount > 0) {
      topics.push({
        id: "unclassified",
        kind: "unclassified",
        label: "Chưa phân loại",
        count: unclassifiedCount,
      });
    }

    return {
      totalVideos: this.catalog.length,
      platforms,
      formats,
      topics,
    };
  }

  getAllIndexedVideos(): readonly IndexedVideo[] {
    this.ensureFresh();
    return this.catalog;
  }

  getIndexedByKey(key: string): IndexedVideo | null {
    this.ensureFresh();
    return this.catalogByKey.get(key) ?? null;
  }

  filterCatalog(filters: {
    platform?: Platform;
    format?: MediaFormatFilter;
    topic?: string;
    q?: string;
  }): IndexedVideo[] {
    this.ensureFresh();

    let filtered = this.catalog;

    if (filters.platform) {
      filtered = filtered.filter((entry) => entry.video.platform === filters.platform);
    }

    if (filters.format) {
      const targetFormat = filters.format;
      filtered = filtered.filter((entry) =>
        matchesMediaFormatFilter(entry.video.mediaKind, targetFormat),
      );
    }

    if (filters.topic) {
      if (filters.topic === "unclassified") {
        filtered = filtered.filter((entry) => !entry.video.primaryTopic);
      } else if (filters.topic.startsWith("big:")) {
        const slug = filters.topic.slice(4);
        filtered = filtered.filter((entry) => entry.video.bigTopic === slug);
      } else {
        const topicId = filters.topic.startsWith("topic:")
          ? filters.topic.slice(6)
          : filters.topic;
        const normalized = this.taxonomy.normalizeTopicId(topicId) ?? topicId;
        filtered = filtered.filter(
          (entry) =>
            entry.video.primaryTopic === normalized || entry.video.labels.includes(normalized),
        );
      }
    }

    if (filters.q) {
      const needle = filters.q.toLowerCase();
      filtered = filtered.filter((entry) => entry.searchHaystack.includes(needle));
    }

    return filtered;
  }

  listFeed(query: FeedQuery): FeedResponse {
    const filtered = this.filterCatalog({
      platform: query.platform,
      format: query.format,
      topic: query.topic,
      q: query.q,
    });

    let ordered: IndexedVideo[];
    let appliedSeed: number | null = null;

    switch (query.sort) {
      case "newest":
        ordered = [...filtered].sort((a, b) => {
          const da = a.video.publishedAt ?? a.video.ingestedAt;
          const db = b.video.publishedAt ?? b.video.ingestedAt;
          return db.localeCompare(da) || b.video.ingestedAt.localeCompare(a.video.ingestedAt);
        });
        break;
      case "popular":
        ordered = [...filtered].sort((a, b) => {
          const likesDiff = (b.video.likes ?? -1) - (a.video.likes ?? -1);
          if (likesDiff !== 0) return likesDiff;
          return (b.video.views ?? -1) - (a.video.views ?? -1);
        });
        break;
      case "random":
        appliedSeed = query.seed ?? Math.max(1, Math.floor(Math.random() * 2147483647));
        ordered = seededShuffle(filtered, appliedSeed);
        break;
      default:
        // catalog is pre-sorted by selection_score -> quality_score -> likes -> ingested_at
        ordered = filtered;
        break;
    }

    const total = ordered.length;
    const slice = ordered.slice(query.cursor, query.cursor + query.limit);
    const nextCursor = query.cursor + slice.length < total ? query.cursor + slice.length : null;

    return {
      items: slice.map((entry) => entry.video),
      total,
      nextCursor,
      sort: query.sort,
      seed: appliedSeed,
    };
  }

  getByKeys(keys: readonly string[]): WarehouseVideo[] {
    this.ensureFresh();
    const results: WarehouseVideo[] = [];
    for (const key of keys) {
      const entry = this.catalogByKey.get(key);
      if (entry) results.push(entry.video);
    }
    return results;
  }

  getVideo(platform: Platform, postId: string): IndexedVideo | null {
    this.ensureFresh();
    return this.catalogByKey.get(`${platform}:${postId}`) ?? null;
  }

  getVideoDetails(platform: Platform, postId: string): VideoDetails | null {
    const entry = this.getVideo(platform, postId);
    if (!entry) return null;

    const captionPath = resolveWarehouseFile(
      this.warehouseDir,
      path.join(entry.bundleRelpath, "metadata/content.txt"),
    );
    const caption = readTextFileTrimmed(captionPath, 32 * 1024);

    const scriptPath = entry.hideSubtitles
      ? null
      : entry.scriptRelpath
        ? resolveWarehouseFile(this.warehouseDir, entry.scriptRelpath)
        : resolveWarehouseFile(
            this.warehouseDir,
            path.join(entry.bundleRelpath, "transcripts/script.txt"),
          );
    const transcript = entry.hideSubtitles ? null : readTextFileTrimmed(scriptPath, 128 * 1024);

    let summaryVi = entry.video.summaryVi;
    let visualObservation: string | null = null;
    let contentStructure: VideoDetails["contentStructure"] = null;
    let qualityReasoningVi: string | null = null;
    let qualityDimensions: Record<string, number> | null = null;
    let cautions: string[] = [];

    if (entry.assessmentRelpath) {
      const assessmentPath = resolveWarehouseFile(this.warehouseDir, entry.assessmentRelpath);
      const rawJson = readTextFileTrimmed(assessmentPath, 128 * 1024);
      if (rawJson) {
        try {
          const parsed = JSON.parse(rawJson) as AssessmentJson;
          if (typeof parsed.summary_vi === "string" && parsed.summary_vi.trim()) {
            summaryVi = parsed.summary_vi.trim();
          }
          if (typeof parsed.visual_observation === "string" && parsed.visual_observation.trim()) {
            visualObservation = parsed.visual_observation.trim();
          }
          if (parsed.content_structure && typeof parsed.content_structure === "object") {
            contentStructure = {
              hook: parsed.content_structure.hook ?? null,
              development: parsed.content_structure.development ?? null,
              close: parsed.content_structure.close ?? null,
            };
          }
          if (parsed.quality && typeof parsed.quality === "object") {
            if (typeof parsed.quality.reasoning_vi === "string" && parsed.quality.reasoning_vi.trim()) {
              qualityReasoningVi = parsed.quality.reasoning_vi.trim();
            }
            if (parsed.quality.dimensions && typeof parsed.quality.dimensions === "object") {
              const cleanDims: Record<string, number> = {};
              for (const [k, v] of Object.entries(parsed.quality.dimensions)) {
                if (typeof v === "number" && Number.isFinite(v)) cleanDims[k] = v;
              }
              if (Object.keys(cleanDims).length > 0) qualityDimensions = cleanDims;
            }
          }
          if (Array.isArray(parsed.cautions)) {
            cautions = parsed.cautions
              .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
              .map((c) => c.trim());
          }
        } catch {
          // Keep partial metadata if assessment JSON cannot be parsed
        }
      }
    }

    return {
      video: entry.video,
      caption,
      summaryVi,
      visualObservation,
      contentStructure,
      qualityReasoningVi,
      qualityDimensions,
      cautions,
      transcript,
      audioType: entry.audioType,
      contentFormat: entry.contentFormat,
      lyricsStatus: entry.lyricsStatus,
      songTitle: entry.songTitle,
      songArtist: entry.songArtist,
    };
  }
}
