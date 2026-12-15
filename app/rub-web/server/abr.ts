import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ABR_PROFILE_VERSION = "v1";
export const ABR_ULTRA_PROFILE_VERSION = "v2";
export const ABR_ULTRA_MIN_SHORT_SIDE = 1280; // >= 1280p (iPhone Pro Max / 2K / 4K) gets a 1440p ABR tier
export const DEFAULT_ABR_CACHE_MAX_GB = 40;
export const DEFAULT_ABR_SEGMENT_SEC = 2;
export const ABR_MIN_SIZE_BYTES = 6 * 1024 * 1024; // >= 6 MiB benefits from segmented HLS ABR
export const ABR_MIN_BITRATE_BPS = 2_000_000; // >= 2.0 Mbps benefits from adaptive 540p/1080p/1440p ladder
export const ABR_MAX_DIRECT_SHORT_SIDE = 1080; // > 1080p (2K/4K) always benefits from ABR
const UNIVERSAL_DIRECT_CODECS = new Set(["h264", "avc1", "hevc", "h265", "hvc1"]);

export type AbrTierName = "540p" | "1080p" | "1440p";

export interface AbrSourceDimensions {
  width?: number | null;
  height?: number | null;
}

export const HLS_FILE_NAME_RE =
  /^(?:master\.m3u8|v(?:540p|1080p|1440p)\.m3u8|v(?:540p|1080p|1440p)_seg_\d{4}\.ts)$/;

export interface AbrEligibilityInput {
  sizeBytes: number | null;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
}

/**
 * Determines whether a warehouse video benefits from HLS Adaptive Bitrate transcoding.
 * Lightweight 720p/1080p clips (<6 MiB and <2 Mbps in H.264/HEVC) already start in <200ms
 * directly and do not need to consume ABR cache space.
 */
export function isEligibleForAbr(input: AbrEligibilityInput): boolean {
  const size = input.sizeBytes ?? 0;
  if (size <= 0) return false;
  if (size >= ABR_MIN_SIZE_BYTES) return true;

  const dur = input.durationSec ?? 0;
  if (dur > 0 && (size * 8) / dur >= ABR_MIN_BITRATE_BPS) {
    return true;
  }

  if (input.width && input.height && Math.min(input.width, input.height) > ABR_MAX_DIRECT_SHORT_SIDE) {
    return true;
  }

  const codec = input.videoCodec?.trim().toLowerCase() ?? "";
  if (codec && !UNIVERSAL_DIRECT_CODECS.has(codec)) {
    return true;
  }

  return false;
}

export function resolveAbrTiersForSource(
  width: number | null | undefined,
  height: number | null | undefined,
): AbrTierName[] {
  const shortSide = width && height ? Math.min(width, height) : 1080;
  if (shortSide <= 640) return ["540p"];
  if (shortSide >= ABR_ULTRA_MIN_SHORT_SIDE) return ["540p", "1080p", "1440p"];
  return ["540p", "1080p"];
}

export function resolveAbrProfileVersion(dims?: AbrSourceDimensions | null): string {
  if (dims?.width && dims?.height && Math.min(dims.width, dims.height) >= ABR_ULTRA_MIN_SHORT_SIDE) {
    return ABR_ULTRA_PROFILE_VERSION;
  }
  return ABR_PROFILE_VERSION;
}

export function buildAbrCacheKey(sha256: string, version: string = ABR_PROFILE_VERSION): string {
  const clean = sha256.trim().toLowerCase().replace(/[^a-f0-9]/g, "");
  const hash =
    clean.length >= 16
      ? clean.slice(0, 16)
      : crypto.createHash("sha256").update(sha256).digest("hex").slice(0, 16);
  return `${hash}_${version}`;
}

export function buildAbrCacheKeyForSource(
  sha256: string,
  dims?: AbrSourceDimensions | null,
): string {
  return buildAbrCacheKey(sha256, resolveAbrProfileVersion(dims));
}

export function hlsContentType(filename: string): string {
  if (filename.endsWith(".m3u8")) return "application/vnd.apple.mpegurl; charset=utf-8";
  if (filename.endsWith(".ts")) return "video/mp2t";
  return "application/octet-stream";
}

export interface AbrJobInput {
  videoKey: string;
  sha256: string;
  sourcePath: string;
  sizeBytes: number;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  hasAudioStream: boolean | null;
}

export interface AbrCacheEntryMeta {
  cacheKey: string;
  videoKey: string;
  sha256: string;
  tiers: string[];
  sizeBytes: number;
  createdAtMs: number;
  lastAccessedMs: number;
}

export interface AbrCacheStats {
  enabled: boolean;
  cacheDir: string;
  maxBytes: number;
  usedBytes: number;
  entryCount: number;
  activeJobs: number;
  queuedHigh: number;
  queuedBackground: number;
  completedSessionJobs: number;
  failedSessionJobs: number;
}

export type AbrTranscodeFn = (
  job: AbrJobInput,
  tmpDir: string,
  signal: AbortSignal,
) => Promise<{ tiers: string[] }>;

export interface AbrCacheManagerOptions {
  cacheDir: string;
  enabled?: boolean;
  maxBytes?: number;
  ffmpegBin?: string;
  ffprobeBin?: string;
  transcodeFn?: AbrTranscodeFn;
}

const META_FILENAME = "abr-meta.json";
const TOUCH_THROTTLE_MS = 5 * 60 * 1000;
const FAILURE_COOLDOWN_MS = 30 * 60 * 1000;
const MAX_HIGH_QUEUE = 24;
const MAX_BG_QUEUE = 120;

function dirSizeSync(dirPath: string): number {
  let total = 0;
  try {
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, ent.name);
      if (ent.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // Ignore racing file
        }
      }
    }
  } catch {
    return 0;
  }
  return total;
}

async function probeHasAudioStream(ffprobeBin: string, filePath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(
      ffprobeBin,
      [
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=index",
        "-of",
        "csv=p=0",
        filePath,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", () => resolve(false));
    child.on("close", () => {
      resolve(out.trim().length > 0);
    });
  });
}

interface AbrTierProfile {
  maxShortSide: number;
  scaleFlags: "bilinear" | "bicubic";
  h264Profile: "main" | "high";
  bitrate: string;
  maxrate: string;
  bufsize: string;
}

const ABR_TIER_PROFILES: Record<AbrTierName, AbrTierProfile> = {
  "540p": {
    maxShortSide: 540,
    scaleFlags: "bilinear",
    h264Profile: "main",
    bitrate: "900k",
    maxrate: "1350k",
    bufsize: "1800k",
  },
  "1080p": {
    maxShortSide: 1080,
    scaleFlags: "bicubic",
    h264Profile: "high",
    bitrate: "2400k",
    maxrate: "3600k",
    bufsize: "4800k",
  },
  "1440p": {
    maxShortSide: 1440,
    scaleFlags: "bicubic",
    h264Profile: "high",
    bitrate: "5000k",
    maxrate: "7500k",
    bufsize: "10000k",
  },
};

function buildScaleExpr(profile: AbrTierProfile): string {
  const n = profile.maxShortSide;
  return `scale='if(gt(iw,ih),-2,min(${n},iw))':'if(gt(iw,ih),min(${n},ih),-2)':flags=${profile.scaleFlags}`;
}

export function buildFfmpegAbrArgs(options: {
  sourcePath: string;
  outDir: string;
  tiers: readonly AbrTierName[];
  hasAudio: boolean;
  useMacHwDecode: boolean;
  useMacHwEncode: boolean;
}): string[] {
  const { sourcePath, outDir, hasAudio, useMacHwDecode, useMacHwEncode } = options;
  const tiers: readonly AbrTierName[] = options.tiers.length > 0 ? options.tiers : ["540p"];
  const args: string[] = ["-y", "-hide_banner", "-loglevel", "error"];
  if (useMacHwDecode) {
    args.push("-hwaccel", "videotoolbox");
  }
  args.push("-i", sourcePath);

  if (tiers.length > 1) {
    const splitLabels = tiers.map((_, idx) => `[v${idx}]`).join("");
    const scaleChains = tiers.map(
      (tier, idx) => `[v${idx}]${buildScaleExpr(ABR_TIER_PROFILES[tier])}[out_${tier}]`,
    );
    args.push("-filter_complex", `[0:v]split=${tiers.length}${splitLabels};${scaleChains.join(";")}`);
    for (const tier of tiers) {
      args.push("-map", `[out_${tier}]`);
      if (hasAudio) args.push("-map", "0:a:0");
    }
  } else {
    // Low-resolution source (<=640px short side): single 540p-capped tier, never upscales
    const single = tiers[0]!;
    args.push("-vf", buildScaleExpr(ABR_TIER_PROFILES[single]), "-map", "0:v:0");
    if (hasAudio) args.push("-map", "0:a:0");
  }

  tiers.forEach((tier, idx) => {
    const profile = ABR_TIER_PROFILES[tier];
    if (useMacHwEncode) {
      args.push(`-c:v:${idx}`, "h264_videotoolbox");
    } else {
      args.push(`-c:v:${idx}`, "libx264", `-preset:v:${idx}`, "veryfast");
    }
    args.push(
      `-profile:v:${idx}`,
      profile.h264Profile,
      `-b:v:${idx}`,
      profile.bitrate,
      `-maxrate:v:${idx}`,
      profile.maxrate,
      `-bufsize:v:${idx}`,
      profile.bufsize,
    );
  });

  args.push(
    "-pix_fmt",
    "yuv420p",
    "-force_key_frames",
    `expr:gte(t,n_forced*${DEFAULT_ABR_SEGMENT_SEC})`,
  );

  if (hasAudio) {
    args.push("-c:a", useMacHwEncode ? "aac_at" : "aac", "-b:a", "96k", "-ac", "2", "-ar", "44100");
  }

  const varStreamMap = tiers
    .map((tier, idx) => (hasAudio ? `v:${idx},a:${idx},name:${tier}` : `v:${idx},name:${tier}`))
    .join(" ");

  args.push(
    "-f",
    "hls",
    "-hls_time",
    String(DEFAULT_ABR_SEGMENT_SEC),
    "-hls_playlist_type",
    "vod",
    "-hls_flags",
    "independent_segments",
    "-hls_segment_filename",
    path.join(outDir, "v%v_seg_%04d.ts"),
    "-master_pl_name",
    "master.m3u8",
    "-var_stream_map",
    varStreamMap,
    path.join(outDir, "v%v.m3u8"),
  );

  return args;
}

function runFfmpegOnce(
  ffmpegBin: string,
  args: string[],
  signal: AbortSignal,
  registerChild: (child: ChildProcess | null) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("ABR transcode aborted"));
      return;
    }
    const child = spawn(ffmpegBin, args, {
      stdio: ["ignore", "ignore", "pipe"],
    });
    registerChild(child);

    // Run transcode at slightly lowered OS priority so active playback & UI stay 60fps
    if (child.pid) {
      try {
        os.setPriority(child.pid, 10);
      } catch {
        // Ignore priority permission errors
      }
    }

    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1024);
    });

    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill race
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      registerChild(null);
      reject(err);
    });
    child.on("close", (code) => {
      signal.removeEventListener("abort", onAbort);
      registerChild(null);
      if (signal.aborted) {
        reject(new Error("ABR transcode aborted"));
        return;
      }
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`ffmpeg exited with code ${code}: ${stderrTail.trim()}`));
      }
    });
  });
}

export class AbrCacheManager {
  readonly cacheDir: string;
  readonly enabled: boolean;
  readonly maxBytes: number;
  private readonly ffmpegBin: string;
  private readonly ffprobeBin: string;
  private readonly transcodeFn?: AbrTranscodeFn;

  private readonly entries = new Map<string, AbrCacheEntryMeta>();
  private readonly lastDiskTouchMs = new Map<string, number>();
  private readonly highQueue: AbrJobInput[] = [];
  private readonly bgQueue: AbrJobInput[] = [];
  private readonly queuedKeys = new Set<string>();
  private readonly inFlightKeys = new Set<string>();
  private readonly failedUntilMs = new Map<string, number>();
  private readonly activeChildren = new Set<ChildProcess>();

  private usedBytes = 0;
  private pumpRunning = false;
  private closed = false;
  private shutdownAbort = new AbortController();
  private completedSessionJobs = 0;
  private failedSessionJobs = 0;

  constructor(options: AbrCacheManagerOptions) {
    this.cacheDir = path.resolve(options.cacheDir);
    this.enabled = options.enabled ?? true;
    this.maxBytes = Math.max(
      16 * 1024 * 1024,
      Math.trunc(options.maxBytes ?? DEFAULT_ABR_CACHE_MAX_GB * 1024 * 1024 * 1024),
    );
    this.ffmpegBin = options.ffmpegBin ?? (process.env.FFMPEG_BIN || "ffmpeg");
    this.ffprobeBin = options.ffprobeBin ?? (process.env.FFPROBE_BIN || "ffprobe");
    this.transcodeFn = options.transcodeFn;

    if (this.enabled) {
      this.initializeCacheDir();
    }
  }

  private initializeCacheDir(): void {
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      const dirEntries = fs.readdirSync(this.cacheDir, { withFileTypes: true });
      for (const ent of dirEntries) {
        if (!ent.isDirectory()) continue;
        const full = path.join(this.cacheDir, ent.name);
        // Clean orphaned temp folders from interrupted runs
        if (ent.name.includes(".tmp-")) {
          try {
            fs.rmSync(full, { recursive: true, force: true });
          } catch {
            // Ignore cleanup failure
          }
          continue;
        }
        const masterPath = path.join(full, "master.m3u8");
        if (!fs.existsSync(masterPath)) {
          try {
            fs.rmSync(full, { recursive: true, force: true });
          } catch {
            // Ignore incomplete cache dir
          }
          continue;
        }

        const stat = fs.statSync(masterPath);
        let meta: AbrCacheEntryMeta | null = null;
        const metaPath = path.join(full, META_FILENAME);
        if (fs.existsSync(metaPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<AbrCacheEntryMeta>;
            if (typeof parsed.cacheKey === "string") {
              const sizeBytes =
                typeof parsed.sizeBytes === "number" &&
                Number.isFinite(parsed.sizeBytes) &&
                parsed.sizeBytes > 0
                  ? Math.trunc(parsed.sizeBytes)
                  : dirSizeSync(full);
              meta = {
                cacheKey: ent.name,
                videoKey: typeof parsed.videoKey === "string" ? parsed.videoKey : "",
                sha256: typeof parsed.sha256 === "string" ? parsed.sha256 : "",
                tiers: Array.isArray(parsed.tiers)
                  ? parsed.tiers.filter((t): t is string => typeof t === "string")
                  : ent.name.endsWith(`_${ABR_ULTRA_PROFILE_VERSION}`)
                    ? ["540p", "1080p", "1440p"]
                    : ["540p", "1080p"],
                sizeBytes,
                createdAtMs: typeof parsed.createdAtMs === "number" ? parsed.createdAtMs : stat.birthtimeMs,
                lastAccessedMs: Math.max(
                  typeof parsed.lastAccessedMs === "number" ? parsed.lastAccessedMs : 0,
                  stat.mtimeMs,
                ),
              };
            }
          } catch {
            // Fallback to filesystem metadata
          }
        }
        if (!meta) {
          const sizeBytes = dirSizeSync(full);
          meta = {
            cacheKey: ent.name,
            videoKey: "",
            sha256: "",
            tiers: ent.name.endsWith(`_${ABR_ULTRA_PROFILE_VERSION}`)
              ? ["540p", "1080p", "1440p"]
              : ["540p", "1080p"],
            sizeBytes,
            createdAtMs: stat.birthtimeMs,
            lastAccessedMs: stat.mtimeMs,
          };
        }
        this.entries.set(ent.name, meta);
        this.usedBytes += meta.sizeBytes;
      }
      this.evictToBudget();
    } catch {
      // If cache dir is unwritable, entries remains empty and direct playback remains unaffected
    }
  }

  private cacheKeyFor(sha256: string, dims?: AbrSourceDimensions | null): string {
    return buildAbrCacheKeyForSource(sha256, dims);
  }

  /**
   * Remove cached HLS directories that are not in ``validCacheKeys`` (orphans from pruned/deleted
   * videos or superseded v1 profiles for >=1280p sources). Refuses to run when ``validCacheKeys``
   * is empty so a transient empty catalog read can never wipe the cache.
   */
  pruneStaleEntries(validCacheKeys: ReadonlySet<string>): {
    removedCount: number;
    freedBytes: number;
  } {
    if (!this.enabled || this.closed || validCacheKeys.size === 0 || this.entries.size === 0) {
      return { removedCount: 0, freedBytes: 0 };
    }
    const rootPrefix = this.cacheDir.endsWith(path.sep) ? this.cacheDir : this.cacheDir + path.sep;
    let removedCount = 0;
    let freedBytes = 0;
    for (const [cacheKey, meta] of [...this.entries.entries()]) {
      if (validCacheKeys.has(cacheKey)) continue;
      if (this.inFlightKeys.has(cacheKey) || this.queuedKeys.has(cacheKey)) continue;
      const victimDir = path.resolve(this.cacheDir, cacheKey);
      if (!victimDir.startsWith(rootPrefix)) continue;
      try {
        fs.rmSync(victimDir, { recursive: true, force: true });
      } catch {
        continue;
      }
      this.entries.delete(cacheKey);
      this.lastDiskTouchMs.delete(cacheKey);
      this.usedBytes = Math.max(0, this.usedBytes - meta.sizeBytes);
      removedCount += 1;
      freedBytes += meta.sizeBytes;
    }
    return { removedCount, freedBytes };
  }

  hasReady(sha256: string | null | undefined, dims?: AbrSourceDimensions | null): boolean {
    if (!this.enabled || !sha256) return false;
    const cacheKey = this.cacheKeyFor(sha256, dims);
    return this.entries.has(cacheKey);
  }

  isEncoding(sha256: string | null | undefined, dims?: AbrSourceDimensions | null): boolean {
    if (!this.enabled || !sha256) return false;
    const cacheKey = this.cacheKeyFor(sha256, dims);
    return this.inFlightKeys.has(cacheKey) || this.queuedKeys.has(cacheKey);
  }

  resolveHlsFile(
    sha256: string | null | undefined,
    filename: string,
    dims?: AbrSourceDimensions | null,
  ): { filePath: string; size: number; cacheKey: string } | null {
    if (!this.enabled || !sha256 || !HLS_FILE_NAME_RE.test(filename)) return null;
    const cacheKey = this.cacheKeyFor(sha256, dims);
    const meta = this.entries.get(cacheKey);
    if (!meta) return null;

    const dirPath = path.resolve(this.cacheDir, cacheKey);
    const filePath = path.resolve(dirPath, filename);
    const dirPrefix = dirPath.endsWith(path.sep) ? dirPath : dirPath + path.sep;
    if (!filePath.startsWith(dirPrefix)) return null;

    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return null;
      this.touchEntry(meta, path.join(dirPath, "master.m3u8"));
      return { filePath, size: stat.size, cacheKey };
    } catch {
      return null;
    }
  }

  private touchEntry(meta: AbrCacheEntryMeta, masterPath: string): void {
    const now = Date.now();
    meta.lastAccessedMs = now;
    const lastDisk = this.lastDiskTouchMs.get(meta.cacheKey) ?? 0;
    if (now - lastDisk >= TOUCH_THROTTLE_MS) {
      this.lastDiskTouchMs.set(meta.cacheKey, now);
      const sec = now / 1000;
      void fs.promises.utimes(masterPath, sec, sec).catch(() => {});
    }
  }

  enqueue(job: AbrJobInput, priority: "high" | "background" = "high"): boolean {
    if (!this.enabled || this.closed) return false;
    if (
      !isEligibleForAbr({
        sizeBytes: job.sizeBytes,
        durationSec: job.durationSec,
        width: job.width,
        height: job.height,
        videoCodec: job.videoCodec,
      })
    ) {
      return false;
    }

    const cacheKey = this.cacheKeyFor(job.sha256, job);
    if (this.entries.has(cacheKey) || this.inFlightKeys.has(cacheKey)) {
      return false;
    }

    const failCooldown = this.failedUntilMs.get(cacheKey) ?? 0;
    if (failCooldown > Date.now()) {
      return false;
    }

    // Background warming pauses gently once cache is >= 90% full so high-priority on-demand playback keeps headroom
    if (priority === "background" && this.usedBytes >= this.maxBytes * 0.9) {
      return false;
    }

    if (this.queuedKeys.has(cacheKey)) {
      if (priority === "high") {
        // Promote from background queue to high-priority front
        const bgIdx = this.bgQueue.findIndex((item) => this.cacheKeyFor(item.sha256, item) === cacheKey);
        if (bgIdx >= 0) {
          const [promoted] = this.bgQueue.splice(bgIdx, 1);
          if (promoted) {
            this.highQueue.unshift(promoted);
          }
        }
      }
      return true;
    }

    if (priority === "high") {
      if (this.highQueue.length >= MAX_HIGH_QUEUE) {
        const dropped = this.highQueue.pop();
        if (dropped) this.queuedKeys.delete(this.cacheKeyFor(dropped.sha256, dropped));
      }
      this.highQueue.push(job);
    } else {
      if (this.bgQueue.length >= MAX_BG_QUEUE) return false;
      this.bgQueue.push(job);
    }
    this.queuedKeys.add(cacheKey);
    this.pump();
    return true;
  }

  getStats(): AbrCacheStats {
    return {
      enabled: this.enabled,
      cacheDir: this.cacheDir,
      maxBytes: this.maxBytes,
      usedBytes: this.usedBytes,
      entryCount: this.entries.size,
      activeJobs: this.inFlightKeys.size,
      queuedHigh: this.highQueue.length,
      queuedBackground: this.bgQueue.length,
      completedSessionJobs: this.completedSessionJobs,
      failedSessionJobs: this.failedSessionJobs,
    };
  }

  async waitForIdle(): Promise<void> {
    while (this.pumpRunning || this.inFlightKeys.size > 0) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.highQueue.length = 0;
    this.bgQueue.length = 0;
    this.queuedKeys.clear();
    this.shutdownAbort.abort();
    for (const child of this.activeChildren) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
    }
    this.activeChildren.clear();
  }

  private pump(): void {
    if (this.pumpRunning || this.closed) return;
    this.pumpRunning = true;
    void this.runWorkerLoop().finally(() => {
      this.pumpRunning = false;
      if (!this.closed && (this.highQueue.length > 0 || this.bgQueue.length > 0)) {
        this.pump();
      }
    });
  }

  private nextJob(): AbrJobInput | null {
    if (this.highQueue.length > 0) {
      return this.highQueue.shift() ?? null;
    }
    if (this.usedBytes >= this.maxBytes * 0.9) {
      // Preserve last 10% for high-priority active requests
      while (this.bgQueue.length > 0) {
        const dropped = this.bgQueue.shift();
        if (dropped) this.queuedKeys.delete(this.cacheKeyFor(dropped.sha256, dropped));
      }
      return null;
    }
    return this.bgQueue.shift() ?? null;
  }

  private async runWorkerLoop(): Promise<void> {
    while (!this.closed) {
      const job = this.nextJob();
      if (!job) break;
      const cacheKey = this.cacheKeyFor(job.sha256, job);
      this.queuedKeys.delete(cacheKey);
      if (this.entries.has(cacheKey)) continue;

      this.inFlightKeys.add(cacheKey);
      try {
        await this.executeJob(job, cacheKey);
        this.completedSessionJobs += 1;
      } catch {
        this.failedSessionJobs += 1;
        this.failedUntilMs.set(cacheKey, Date.now() + FAILURE_COOLDOWN_MS);
      } finally {
        this.inFlightKeys.delete(cacheKey);
      }
    }
  }

  private async executeJob(job: AbrJobInput, cacheKey: string): Promise<void> {
    await fs.promises.mkdir(this.cacheDir, { recursive: true });
    const finalDir = path.join(this.cacheDir, cacheKey);
    const tmpDir = path.join(
      this.cacheDir,
      `${cacheKey}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
    );
    await fs.promises.mkdir(tmpDir, { recursive: true });

    try {
      let tiers: string[];
      if (this.transcodeFn) {
        const res = await this.transcodeFn(job, tmpDir, this.shutdownAbort.signal);
        tiers = res.tiers;
      } else {
        tiers = await this.runHardwareTranscode(job, tmpDir);
      }

      if (this.closed) {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        return;
      }

      const masterPath = path.join(tmpDir, "master.m3u8");
      if (!fs.existsSync(masterPath)) {
        throw new Error("ABR transcode did not produce master.m3u8");
      }

      const now = Date.now();
      const provisionalSize = dirSizeSync(tmpDir);
      const meta: AbrCacheEntryMeta = {
        cacheKey,
        videoKey: job.videoKey,
        sha256: job.sha256,
        tiers,
        sizeBytes: provisionalSize,
        createdAtMs: now,
        lastAccessedMs: now,
      };
      await fs.promises.writeFile(path.join(tmpDir, META_FILENAME), JSON.stringify(meta), "utf8");
      meta.sizeBytes = dirSizeSync(tmpDir);

      // Atomic publish into final cache directory
      if (fs.existsSync(finalDir)) {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        return;
      }
      await fs.promises.rename(tmpDir, finalDir);

      this.entries.set(cacheKey, meta);
      this.usedBytes += meta.sizeBytes;
      if (cacheKey.endsWith(`_${ABR_ULTRA_PROFILE_VERSION}`)) {
        const legacyKey = buildAbrCacheKey(job.sha256, ABR_PROFILE_VERSION);
        const legacyMeta = this.entries.get(legacyKey);
        if (legacyMeta && !this.inFlightKeys.has(legacyKey)) {
          this.entries.delete(legacyKey);
          this.lastDiskTouchMs.delete(legacyKey);
          this.usedBytes = Math.max(0, this.usedBytes - legacyMeta.sizeBytes);
          await fs.promises
            .rm(path.join(this.cacheDir, legacyKey), { recursive: true, force: true })
            .catch(() => {});
        }
      }
      this.evictToBudget(cacheKey);
    } catch (err) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  private async runHardwareTranscode(job: AbrJobInput, tmpDir: string): Promise<string[]> {
    const tiers = resolveAbrTiersForSource(job.width, job.height);
    const hasAudio =
      job.hasAudioStream !== null
        ? job.hasAudioStream
        : await probeHasAudioStream(this.ffprobeBin, job.sourcePath);
    const isMac = process.platform === "darwin";

    const registerChild = (child: ChildProcess | null) => {
      if (child) {
        this.activeChildren.add(child);
        child.once("close", () => this.activeChildren.delete(child));
      }
    };

    const primaryArgs = buildFfmpegAbrArgs({
      sourcePath: job.sourcePath,
      outDir: tmpDir,
      tiers,
      hasAudio,
      useMacHwDecode: isMac,
      useMacHwEncode: isMac,
    });

    try {
      await runFfmpegOnce(this.ffmpegBin, primaryArgs, this.shutdownAbort.signal, registerChild);
    } catch (firstErr) {
      if (this.shutdownAbort.signal.aborted || !isMac) {
        throw firstErr;
      }
      // Clean partial outputs and retry with software decode + VideoToolbox hardware encode
      // (handles exotic 10-bit / VP9 / AV1 inputs where hwaccel decode isn't supported)
      for (const f of await fs.promises.readdir(tmpDir)) {
        await fs.promises.rm(path.join(tmpDir, f), { force: true }).catch(() => {});
      }
      const fallbackArgs = buildFfmpegAbrArgs({
        sourcePath: job.sourcePath,
        outDir: tmpDir,
        tiers,
        hasAudio,
        useMacHwDecode: false,
        useMacHwEncode: true,
      });
      await runFfmpegOnce(this.ffmpegBin, fallbackArgs, this.shutdownAbort.signal, registerChild);
    }

    return [...tiers];
  }

  private evictToBudget(protectCacheKey?: string): void {
    if (this.usedBytes <= this.maxBytes || this.entries.size === 0) return;

    const sorted = [...this.entries.values()].sort((a, b) => a.lastAccessedMs - b.lastAccessedMs);
    for (const victim of sorted) {
      if (this.usedBytes <= this.maxBytes) break;
      if (victim.cacheKey === protectCacheKey) continue;
      if (this.inFlightKeys.has(victim.cacheKey)) continue;

      const victimDir = path.join(this.cacheDir, victim.cacheKey);
      try {
        fs.rmSync(victimDir, { recursive: true, force: true });
      } catch {
        // Ignore removal failure
      }
      this.entries.delete(victim.cacheKey);
      this.lastDiskTouchMs.delete(victim.cacheKey);
      this.usedBytes = Math.max(0, this.usedBytes - victim.sizeBytes);
    }
  }
}
