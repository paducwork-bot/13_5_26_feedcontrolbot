import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  convertSrtToVtt,
  INITIAL_OPEN_RANGE_CHUNK_BYTES,
  LARGE_INITIAL_OPEN_RANGE_CHUNK_BYTES,
  LARGE_OPEN_RANGE_CHUNK_BYTES,
  matchesIfRange,
  mediaContentType,
  MediaHeadCache,
  parseByteRange,
  parseImageDimensionsBuffer,
  parseSlideStemKey,
  parseSubtitleMeta,
  resolveWarehouseFile,
} from "../server/media.js";

describe("parseByteRange", () => {
  it("returns full when no range header is provided", () => {
    expect(parseByteRange(undefined, 1000)).toEqual({ kind: "full" });
  });

  it("honors exact explicit Safari probe range bytes=0-1", () => {
    expect(parseByteRange("bytes=0-1", 1000)).toEqual({ kind: "partial", start: 0, end: 1 });
  });

  it("caps open-ended ranges with smaller initial chunk at start=0 and larger steady chunks", () => {
    expect(parseByteRange("bytes=0-", 10_000, 4096, 1024)).toEqual({
      kind: "partial",
      start: 0,
      end: 1023,
    });
    expect(parseByteRange("bytes=1024-", 10_000, 4096, 1024)).toEqual({
      kind: "partial",
      start: 1024,
      end: 5119,
    });
    expect(parseByteRange("bytes=9500-", 10_000, 4096, 1024)).toEqual({
      kind: "partial",
      start: 9500,
      end: 9999,
    });
  });

  it("adapts open-ended initial and steady chunk sizes for normal vs large (>30 MiB) MP4 files", () => {
    const smallFile = 10 * 1024 * 1024;
    expect(parseByteRange("bytes=0-", smallFile)).toEqual({
      kind: "partial",
      start: 0,
      end: INITIAL_OPEN_RANGE_CHUNK_BYTES - 1,
    });

    const largeFile = 140 * 1024 * 1024;
    expect(parseByteRange("bytes=0-", largeFile)).toEqual({
      kind: "partial",
      start: 0,
      end: LARGE_INITIAL_OPEN_RANGE_CHUNK_BYTES - 1,
    });
    expect(parseByteRange(`bytes=${LARGE_INITIAL_OPEN_RANGE_CHUNK_BYTES}-`, largeFile)).toEqual({
      kind: "partial",
      start: LARGE_INITIAL_OPEN_RANGE_CHUNK_BYTES,
      end: LARGE_INITIAL_OPEN_RANGE_CHUNK_BYTES + LARGE_OPEN_RANGE_CHUNK_BYTES - 1,
    });
  });

  it("clamps explicit end past EOF and handles suffix ranges", () => {
    expect(parseByteRange("bytes=500-99999", 1000)).toEqual({
      kind: "partial",
      start: 500,
      end: 999,
    });
    expect(parseByteRange("bytes=-250", 1000)).toEqual({
      kind: "partial",
      start: 750,
      end: 999,
    });
  });

  it("rejects out-of-bounds or malformed ranges", () => {
    expect(parseByteRange("bytes=1000-", 1000)).toEqual({ kind: "invalid" });
    expect(parseByteRange("bytes=50-20", 1000)).toEqual({ kind: "invalid" });
    expect(parseByteRange("items=0-10", 1000)).toEqual({ kind: "invalid" });
    expect(parseByteRange("bytes=0-1", 0)).toEqual({ kind: "invalid" });
  });
});

describe("convertSrtToVtt", () => {
  it("converts SRT cue numbers and comma timestamps into WebVTT", () => {
    const srt = "\uFEFF1\r\n00:00:01,250 --> 00:00:03,500\r\nXin chào!\r\n\r\n2\r\n00:00:04,000 --> 00:00:06,120\r\nDòng hai\r\n";
    expect(convertSrtToVtt(srt)).toBe(
      "WEBVTT\n\n00:00:01.250 --> 00:00:03.500\nXin chào!\n\n00:00:04.000 --> 00:00:06.120\nDòng hai\n",
    );
  });
});

describe("parseSubtitleMeta", () => {
  it("extracts language codes and readable labels from warehouse filenames", () => {
    expect(parseSubtitleMeta("videos/tiktok/123/transcripts/subtitle_01_vi.vtt")).toEqual({
      lang: "vi",
      label: "Tiếng Việt",
    });
    expect(parseSubtitleMeta("videos/youtube/abc/transcripts/video.en.vtt")).toEqual({
      lang: "en",
      label: "English",
    });
    expect(parseSubtitleMeta("videos/douyin/999/transcripts/subtitle_02_zh-Hans.srt")).toEqual({
      lang: "zh",
      label: "中文 (Giản thể)",
    });
    expect(parseSubtitleMeta("videos/youtube/999/transcripts/subtitle_01_zh-Hant.vtt")).toEqual({
      lang: "zh",
      label: "中文 (Giản thể)",
    });
    expect(parseSubtitleMeta("videos/tiktok/123/transcripts/lyrics_verified_vi.srt")).toEqual({
      lang: "vi",
      label: "🎵 Lời bài hát (Tiếng Việt)",
    });
    expect(parseSubtitleMeta("videos/douyin/999/transcripts/lyrics_verified_und.srt")).toEqual({
      lang: "vi",
      label: "🎵 Lời bài hát",
    });
  });
});

describe("resolveWarehouseFile", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows files inside warehouse and blocks traversal or escaping symlinks", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rub-media-test-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rub-outside-test-"));
    tempDirs.push(root, outside);

    const insideFile = path.join(root, "videos", "tiktok", "1", "media", "video.mp4");
    fs.mkdirSync(path.dirname(insideFile), { recursive: true });
    fs.writeFileSync(insideFile, "mp4-bytes");

    const secretFile = path.join(outside, "secret.txt");
    fs.writeFileSync(secretFile, "top-secret");

    const escapingLink = path.join(root, "videos", "escape.mp4");
    fs.symlinkSync(secretFile, escapingLink);

    const escapingDirLink = path.join(root, "videos", "escape-dir");
    fs.symlinkSync(outside, escapingDirLink);

    expect(resolveWarehouseFile(root, "videos/tiktok/1/media/video.mp4")).toBe(
      fs.realpathSync(insideFile),
    );
    expect(resolveWarehouseFile(root, "../outside/secret.txt")).toBeNull();
    expect(resolveWarehouseFile(root, secretFile)).toBeNull();
    expect(resolveWarehouseFile(root, "videos/escape.mp4")).toBeNull();
    expect(resolveWarehouseFile(root, "videos/escape-dir/secret.txt")).toBeNull();
  });
});

describe("parseImageDimensionsBuffer", () => {
  it("extracts width and height from PNG, GIF, WebP (VP8X/VP8L), and JPEG SOF0 headers", () => {
    // PNG IHDR: 1080 x 1440
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(1080, 16);
    png.writeUInt32BE(1440, 20);
    expect(parseImageDimensionsBuffer(png)).toEqual({ width: 1080, height: 1440 });

    // GIF89a: 640 x 480
    const gif = Buffer.alloc(10);
    gif.write("GIF89a", 0, "ascii");
    gif.writeUInt16LE(640, 6);
    gif.writeUInt16LE(480, 8);
    expect(parseImageDimensionsBuffer(gif)).toEqual({ width: 640, height: 480 });

    // WebP VP8X: 720 x 1280
    const webp = Buffer.alloc(30);
    webp.write("RIFF", 0, "ascii");
    webp.write("WEBP", 8, "ascii");
    webp.write("VP8X", 12, "ascii");
    const wMinus1 = 720 - 1;
    const hMinus1 = 1280 - 1;
    webp[24] = wMinus1 & 0xff;
    webp[25] = (wMinus1 >> 8) & 0xff;
    webp[26] = (wMinus1 >> 16) & 0xff;
    webp[27] = hMinus1 & 0xff;
    webp[28] = (hMinus1 >> 8) & 0xff;
    webp[29] = (hMinus1 >> 16) & 0xff;
    expect(parseImageDimensionsBuffer(webp)).toEqual({ width: 720, height: 1280 });

    // JPEG SOF0: 1920 x 1080
    const jpg = Buffer.from([
      0xff, 0xd8, // SOI
      0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 (length 4)
      0xff, 0xc0, 0x00, 0x0b, 0x08, // SOF0
      0x04, 0x38, // height = 1080
      0x07, 0x80, // width = 1920
      0x03, 0x01, 0x11, 0x00,
    ]);
    expect(parseImageDimensionsBuffer(jpg)).toEqual({ width: 1920, height: 1080 });
  });
});

describe("parseSlideStemKey & mediaContentType", () => {
  it("normalizes indexed slide names across image/live prefixes and numeric order", () => {
    expect(parseSlideStemKey("media/image_01.jpeg")).toEqual({
      key: "idx:1",
      order: 1,
      isIndexedSlide: true,
    });
    expect(parseSlideStemKey("media/image-10.webp")).toEqual({
      key: "idx:10",
      order: 10,
      isIndexedSlide: true,
    });
    expect(parseSlideStemKey("media/live_02.mp4")).toEqual({
      key: "idx:2",
      order: 2,
      isIndexedSlide: true,
    });
    expect(parseSlideStemKey("media/video.mp4").isIndexedSlide).toBe(false);
  });

  it("maps audio and image extensions to expected MIME types", () => {
    expect(mediaContentType("audio/audio.mp3")).toBe("audio/mpeg");
    expect(mediaContentType("audio/audio.mp3", "application/octet-stream")).toBe("audio/mpeg");
    expect(mediaContentType("audio/audio.m4a")).toBe("audio/mp4");
    expect(mediaContentType("audio/audio.opus")).toBe("audio/opus");
    expect(mediaContentType("audio/audio.flac")).toBe("audio/flac");
    expect(mediaContentType("media/image_01.webp")).toBe("image/webp");
    expect(mediaContentType("media/image_01.gif")).toBe("image/gif");
  });
});

describe("matchesIfRange & MediaHeadCache", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("evaluates strong ETag If-Range headers strictly per RFC 7233", () => {
    expect(matchesIfRange(undefined, '"abc123"')).toBe(true);
    expect(matchesIfRange('"abc123"', '"abc123"')).toBe(true);
    expect(matchesIfRange('"other"', '"abc123"')).toBe(false);
    expect(matchesIfRange('W/"abc123"', '"abc123"')).toBe(false);
  });

  it("caches head slices in bounded LRU memory and evicts oldest entries cleanly", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rub-head-cache-"));
    tempDirs.push(dir);
    const f1 = path.join(dir, "a.mp4");
    const f2 = path.join(dir, "b.mp4");
    const f3 = path.join(dir, "c.mp4");
    fs.writeFileSync(f1, Buffer.alloc(1024, 0x41));
    fs.writeFileSync(f2, Buffer.alloc(1024, 0x42));
    fs.writeFileSync(f3, Buffer.alloc(1024, 0x43));

    const cache = new MediaHeadCache(1200);
    const a1 = await cache.getOrLoadHead("k1", f1, 1024, 512);
    expect(a1?.length).toBe(512);
    expect(a1?.[0]).toBe(0x41);
    expect(cache.bytesUsed).toBe(512);

    const b1 = await cache.getOrLoadHead("k2", f2, 1024, 512);
    expect(b1?.length).toBe(512);
    expect(cache.bytesUsed).toBe(1024);

    // Touch k1 so k2 becomes LRU victim
    expect(cache.getSync("k1")?.length).toBe(512);

    const c1 = await cache.getOrLoadHead("k3", f3, 1024, 512);
    expect(c1?.length).toBe(512);
    expect(cache.getSync("k1")).not.toBeNull();
    expect(cache.getSync("k2")).toBeNull();
    expect(cache.bytesUsed).toBe(1024);

    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.bytesUsed).toBe(0);
  });
});
