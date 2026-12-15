/* eslint-disable no-restricted-globals */
/**
 * Rub Warehouse Progressive 2-Tier Media Prefetch Service Worker (v10)
 *
 * Design principles (zero-config across desktop & mobile, zero-ReadableStream):
 * 1. Two-tier cache:
 *    - Hot RAM LRU (32 MiB desktop / 16 MiB mobile) for <1ms synchronous hits.
 *    - Persistent Disk Cache API (`rub-media-prefetch-v2`, 250 MiB desktop / 96 MiB mobile)
 *      so prefetched HLS segments & chunked MP4 blocks survive browser SW termination
 *      while the user switches tabs, returning in ~2-5ms from SSD on return.
 * 2. Zero overhead on cache misses: once the lightweight key-only disk index hydrates
 *    (0 body reads on wake), uncached requests return synchronously (`return;`) so the
 *    browser streams natively via C++ HTTP/2 without JS/IPC interception.
 * 3. Progressive multi-wave sequential warmup (`WARM_PROGRESSIVE_QUEUE`), strictly ONE fetch
 *    at a time wrapped in `event.waitUntil(...)`:
 *    - Wave 1: quick ~6s head across the 5-video lookahead window (+ active continuation).
 *    - Wave 2: deepen pinned slides (`active` and `active+1`, immune to feed reranking).
 *    - Wave 3..N: continuous round-robin deepening across the window until every short clip
 *      is 100% cached or long videos hit their per-video cap, matching the active HLS tier.
 * 4. Logout or HTTP 401 wipes RAM, Disk Prefetch Cache, and Static Poster Cache completely.
 */

const SW_VERSION = "rub-media-sw-v10";
const STATIC_CACHE_NAME = "rub-static-media-v1";
const DISK_PREFETCH_CACHE_NAME = "rub-media-prefetch-v2";
const STATIC_CACHE_MAX_ENTRIES = 320;
const MAX_SINGLE_CHUNK_BYTES = 4 * 1024 * 1024; // Hard cap 4 MiB per individual MP4 chunk fetch
const DEFAULT_HLS_SEG_SEC = 2.0;

let ramBudgetBytes = 32 * 1024 * 1024; // 32 MiB RAM LRU (adaptive via CONFIGURE_BUDGET)
let diskBudgetBytes = 250 * 1024 * 1024; // 250 MiB Disk Cache API LRU (adaptive via CONFIGURE_BUDGET)

const MEDIA_RANGE_PATH_RE =
  /^\/api\/v1\/media\/[^/]+\/[^/]+\/(?:video|audio|slides\/\d+\/video)$/;
const MEDIA_HLS_PATH_RE =
  /^\/api\/v1\/media\/[^/]+\/[^/]+\/hls\/(?:[a-f0-9]{12}\/)?(?:master\.m3u8|v(?:540p|1080p|1440p)\.m3u8|v(?:540p|1080p|1440p)_seg_\d{4}\.ts)$/;
const MEDIA_STATIC_PATH_RE =
  /^\/api\/v1\/media\/[^/]+\/[^/]+\/(?:poster(?:\.jpg)?|slides\/\d+\/image)$/;

/**
 * RAM chunk cache: key = `${canonicalKey}|${start}-${end}`
 * @type {Map<string, { canonicalKey: string, start: number, end: number, totalSize: number, data: Uint8Array, contentType: string, etag: string }>}
 */
const ramMp4Chunks = new Map();
/** @type {Map<string, Set<string>>} */
const ramMp4ByCanonical = new Map();
/** @type {Map<string, { data: Uint8Array, contentType: string, etag: string }>} */
const ramHlsCache = new Map();
let ramBytesUsed = 0;

// Persistent Disk Cache API lightweight key index (rebuilt via cache.keys() with 0 body reads)
let diskIndexLoaded = false;
/** @type {Promise<void> | null} */
let diskIndexPromise = null;
/** @type {Map<string, { cacheUrl: string, size: number }>} */
const diskHlsIndex = new Map();
/** @type {Map<string, Array<{ cacheUrl: string, start: number, end: number, totalSize: number }>>} */
const diskMp4Index = new Map();
/** @type {Map<string, { kind: "hls" | "mp4", ownerKey: string, size: number }>} */
const diskLruOrder = new Map();
let diskBytesUsed = 0;

let activeCanonicalKey = "";
let allowBackgroundWarm = false;
let warmSerial = 0;
/** @type {AbortController | null} */
let currentWarmAbort = null;
/** @type {AbortController | null} */
let immediateWarmAbort = null;
let immediateWarmBasePath = "";
let persistentPruneRunning = false;

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter(
            (name) =>
              name.startsWith("rub-") &&
              name !== STATIC_CACHE_NAME &&
              name !== DISK_PREFETCH_CACHE_NAME,
          )
          .map((name) => caches.delete(name)),
      );
      await ensureDiskIndex();
      await self.clients.claim();
    })(),
  );
});

function canonicalizeMediaUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl, self.location.origin);
    if (parsed.origin !== self.location.origin) return null;
    const v = parsed.searchParams.get("v");
    return v ? `${parsed.pathname}?v=${encodeURIComponent(v)}` : parsed.pathname;
  } catch {
    return null;
  }
}

function getActiveHlsPrefix() {
  if (!activeCanonicalKey) return "";
  const basePath = activeCanonicalKey.split("?")[0] || activeCanonicalKey;
  return basePath.replace(/\/video$/, "/hls/");
}

function parseContentRangeHeader(headerValue) {
  if (!headerValue) return null;
  const match = headerValue.match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
  if (!match) return null;
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: Number(match[3]),
  };
}

function parseClientRangeHeader(headerValue) {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed.startsWith("bytes=")) return null;
  const spec = trimmed.slice(6).split(",")[0]?.trim();
  if (!spec || !spec.includes("-")) return null;
  const [rawStart, rawEnd] = spec.split("-", 2);
  if (rawStart === "") {
    if (!/^\d+$/.test(rawEnd)) return null;
    return { kind: "suffix", suffix: Number(rawEnd) };
  }
  if (!/^\d+$/.test(rawStart)) return null;
  const start = Number(rawStart);
  if (rawEnd === "") {
    return { kind: "open", start };
  }
  if (!/^\d+$/.test(rawEnd)) return null;
  const end = Number(rawEnd);
  if (end < start) return null;
  return { kind: "explicit", start, end };
}

function makeRamChunkKey(canonicalKey, start, end) {
  return `${canonicalKey}|${start}-${end}`;
}

function buildDiskHlsCacheUrl(pathname, byteLength) {
  const u = new URL(pathname, self.location.origin);
  u.searchParams.set("__rub_sz", String(byteLength));
  return u.href;
}

function buildDiskMp4CacheUrl(canonicalKey, start, end, totalSize) {
  const u = new URL(canonicalKey, self.location.origin);
  u.searchParams.set("__rub_b", `${start}-${end}`);
  u.searchParams.set("__rub_t", String(totalSize));
  return u.href;
}

function addDiskMp4Record(canonicalKey, record) {
  let list = diskMp4Index.get(canonicalKey);
  if (!list) {
    list = [];
    diskMp4Index.set(canonicalKey, list);
  }
  const existingIdx = list.findIndex((item) => item.cacheUrl === record.cacheUrl);
  if (existingIdx >= 0) {
    list[existingIdx] = record;
  } else {
    list.push(record);
    list.sort((a, b) => a.start - b.start);
  }
}

function removeDiskMp4Record(canonicalKey, cacheUrl) {
  const list = diskMp4Index.get(canonicalKey);
  if (!list) return;
  const next = list.filter((item) => item.cacheUrl !== cacheUrl);
  if (next.length === 0) {
    diskMp4Index.delete(canonicalKey);
  } else {
    diskMp4Index.set(canonicalKey, next);
  }
}

async function ensureDiskIndex() {
  if (diskIndexLoaded) return;
  if (diskIndexPromise) return diskIndexPromise;
  diskIndexPromise = (async () => {
    try {
      const cache = await caches.open(DISK_PREFETCH_CACHE_NAME);
      const keys = await cache.keys();
      diskHlsIndex.clear();
      diskMp4Index.clear();
      diskLruOrder.clear();
      diskBytesUsed = 0;

      for (const keyItem of keys) {
        const rawUrl = typeof keyItem === "string" ? keyItem : keyItem.url;
        if (!rawUrl) continue;
        let parsed;
        try {
          parsed = new URL(rawUrl, self.location.origin);
        } catch {
          continue;
        }
        if (parsed.origin !== self.location.origin) continue;

        if (MEDIA_HLS_PATH_RE.test(parsed.pathname)) {
          const size = Math.max(0, Number(parsed.searchParams.get("__rub_sz") || "0"));
          const prev = diskHlsIndex.get(parsed.pathname);
          if (prev && prev.cacheUrl !== rawUrl) {
            diskLruOrder.delete(prev.cacheUrl);
            diskBytesUsed = Math.max(0, diskBytesUsed - prev.size);
          }
          diskHlsIndex.set(parsed.pathname, { cacheUrl: rawUrl, size });
          diskLruOrder.set(rawUrl, { kind: "hls", ownerKey: parsed.pathname, size });
          diskBytesUsed += size;
          continue;
        }

        if (MEDIA_RANGE_PATH_RE.test(parsed.pathname)) {
          const bParam = parsed.searchParams.get("__rub_b") || "";
          const match = bParam.match(/^(\d+)-(\d+)$/);
          const totalSize = Number(parsed.searchParams.get("__rub_t") || "0");
          if (!match || !(totalSize > 0)) continue;
          const start = Number(match[1]);
          const end = Number(match[2]);
          if (end < start) continue;
          const size = end - start + 1;
          const v = parsed.searchParams.get("v");
          const canonicalKey = v ? `${parsed.pathname}?v=${encodeURIComponent(v)}` : parsed.pathname;
          addDiskMp4Record(canonicalKey, { cacheUrl: rawUrl, start, end, totalSize });
          diskLruOrder.set(rawUrl, { kind: "mp4", ownerKey: canonicalKey, size });
          diskBytesUsed += size;
        }
      }
    } catch {
      // Cache API unavailable (e.g., private browsing restriction) — RAM tier still works
    } finally {
      diskIndexLoaded = true;
      diskIndexPromise = null;
    }
  })();
  return diskIndexPromise;
}

function touchDiskLru(cacheUrl) {
  const meta = diskLruOrder.get(cacheUrl);
  if (!meta) return;
  diskLruOrder.delete(cacheUrl);
  diskLruOrder.set(cacheUrl, meta);
}

async function evictDiskToBudget(neededBytes, cacheInstance = null) {
  if (diskBudgetBytes <= 0) return;
  if (diskBytesUsed + neededBytes <= diskBudgetBytes) return;
  const cache = cacheInstance ?? (await caches.open(DISK_PREFETCH_CACHE_NAME));
  const activeHlsPrefix = getActiveHlsPrefix();

  // Pass 1: evict non-active entries oldest-first; Pass 2 (if still over budget): evict oldest anyway
  for (let pass = 0; pass < 2; pass += 1) {
    for (const [cacheUrl, meta] of Array.from(diskLruOrder.entries())) {
      if (diskBytesUsed + neededBytes <= diskBudgetBytes) return;
      if (pass === 0) {
        if (meta.kind === "mp4" && meta.ownerKey === activeCanonicalKey) continue;
        if (meta.kind === "hls" && activeHlsPrefix && meta.ownerKey.startsWith(activeHlsPrefix)) {
          continue;
        }
      }
      diskLruOrder.delete(cacheUrl);
      diskBytesUsed = Math.max(0, diskBytesUsed - meta.size);
      if (meta.kind === "hls") {
        const cur = diskHlsIndex.get(meta.ownerKey);
        if (cur && cur.cacheUrl === cacheUrl) diskHlsIndex.delete(meta.ownerKey);
      } else {
        removeDiskMp4Record(meta.ownerKey, cacheUrl);
      }
      await cache.delete(cacheUrl).catch(() => {});
    }
  }
}

async function putDiskHls(pathname, entry) {
  if (diskBudgetBytes <= 0 || !entry?.data || entry.data.byteLength === 0) return;
  await ensureDiskIndex();
  try {
    const cache = await caches.open(DISK_PREFETCH_CACHE_NAME);
    const prev = diskHlsIndex.get(pathname);
    const cacheUrl = buildDiskHlsCacheUrl(pathname, entry.data.byteLength);
    if (prev && prev.cacheUrl !== cacheUrl) {
      diskLruOrder.delete(prev.cacheUrl);
      diskBytesUsed = Math.max(0, diskBytesUsed - prev.size);
      await cache.delete(prev.cacheUrl).catch(() => {});
    } else if (prev && prev.cacheUrl === cacheUrl) {
      touchDiskLru(cacheUrl);
      return;
    }

    await evictDiskToBudget(entry.data.byteLength, cache);
    const headers = new Headers({
      "Content-Type": entry.contentType || "application/octet-stream",
      "Content-Length": String(entry.data.byteLength),
    });
    if (entry.etag) headers.set("ETag", entry.etag);

    await cache.put(cacheUrl, new Response(entry.data, { status: 200, headers }));
    diskHlsIndex.set(pathname, { cacheUrl, size: entry.data.byteLength });
    diskLruOrder.set(cacheUrl, { kind: "hls", ownerKey: pathname, size: entry.data.byteLength });
    diskBytesUsed += entry.data.byteLength;
  } catch {
    // QuotaExceededError or transient Cache API error: free 25% disk cache and continue on RAM tier
    if (diskBytesUsed > 0) {
      void evictDiskToBudget(Math.ceil(diskBudgetBytes * 0.25)).catch(() => {});
    }
  }
}

async function putDiskMp4Chunk(chunk) {
  if (diskBudgetBytes <= 0 || !chunk?.data || chunk.data.byteLength === 0) return;
  await ensureDiskIndex();
  try {
    const cache = await caches.open(DISK_PREFETCH_CACHE_NAME);
    const cacheUrl = buildDiskMp4CacheUrl(
      chunk.canonicalKey,
      chunk.start,
      chunk.end,
      chunk.totalSize,
    );
    if (diskLruOrder.has(cacheUrl)) {
      touchDiskLru(cacheUrl);
      return;
    }

    await evictDiskToBudget(chunk.data.byteLength, cache);
    const headers = new Headers({
      "Content-Type": chunk.contentType || "video/mp4",
      "Content-Length": String(chunk.data.byteLength),
      "X-Media-Size": String(chunk.totalSize),
      "X-Rub-Chunk-Start": String(chunk.start),
      "X-Rub-Chunk-End": String(chunk.end),
    });
    if (chunk.etag) headers.set("ETag", chunk.etag);

    // Store as HTTP 200 inside Cache API (Fetch spec forbids Cache.put on HTTP 206!)
    await cache.put(cacheUrl, new Response(chunk.data, { status: 200, headers }));
    addDiskMp4Record(chunk.canonicalKey, {
      cacheUrl,
      start: chunk.start,
      end: chunk.end,
      totalSize: chunk.totalSize,
    });
    diskLruOrder.set(cacheUrl, {
      kind: "mp4",
      ownerKey: chunk.canonicalKey,
      size: chunk.data.byteLength,
    });
    diskBytesUsed += chunk.data.byteLength;
  } catch {
    if (diskBytesUsed > 0) {
      void evictDiskToBudget(Math.ceil(diskBudgetBytes * 0.25)).catch(() => {});
    }
  }
}

function evictRamToBudget(neededBytes) {
  const activeHlsPrefix = getActiveHlsPrefix();
  for (let pass = 0; pass < 2; pass += 1) {
    while (ramBytesUsed + neededBytes > ramBudgetBytes && (ramMp4Chunks.size > 0 || ramHlsCache.size > 0)) {
      let victimKey = undefined;
      for (const [k, chunk] of ramMp4Chunks.entries()) {
        if (pass === 0 && chunk.canonicalKey === activeCanonicalKey) continue;
        victimKey = k;
        break;
      }
      if (victimKey !== undefined) {
        const victim = ramMp4Chunks.get(victimKey);
        ramMp4Chunks.delete(victimKey);
        if (victim) {
          ramBytesUsed = Math.max(0, ramBytesUsed - victim.data.byteLength);
          const set = ramMp4ByCanonical.get(victim.canonicalKey);
          if (set) {
            set.delete(victimKey);
            if (set.size === 0) ramMp4ByCanonical.delete(victim.canonicalKey);
          }
        }
        continue;
      }

      let victimHls = undefined;
      for (const k of ramHlsCache.keys()) {
        if (pass === 0 && activeHlsPrefix && k.startsWith(activeHlsPrefix)) continue;
        victimHls = k;
        break;
      }
      if (victimHls !== undefined) {
        const victim = ramHlsCache.get(victimHls);
        ramHlsCache.delete(victimHls);
        if (victim) ramBytesUsed = Math.max(0, ramBytesUsed - victim.data.byteLength);
        continue;
      }
      break;
    }
  }
}

function putRamMp4Chunk(chunk) {
  if (!chunk || !chunk.data || chunk.data.byteLength === 0 || !(chunk.totalSize > 0)) return;
  if (chunk.data.byteLength > MAX_SINGLE_CHUNK_BYTES) return;
  const key = makeRamChunkKey(chunk.canonicalKey, chunk.start, chunk.end);
  const existing = ramMp4Chunks.get(key);
  if (existing) {
    ramBytesUsed = Math.max(0, ramBytesUsed - existing.data.byteLength);
    ramMp4Chunks.delete(key);
  }
  evictRamToBudget(chunk.data.byteLength);
  ramMp4Chunks.set(key, chunk);
  let set = ramMp4ByCanonical.get(chunk.canonicalKey);
  if (!set) {
    set = new Set();
    ramMp4ByCanonical.set(chunk.canonicalKey, set);
  }
  set.add(key);
  ramBytesUsed += chunk.data.byteLength;
}

function findCoveringRamMp4Chunk(canonicalKey, parsedRange) {
  const keys = ramMp4ByCanonical.get(canonicalKey);
  if (!keys || keys.size === 0) return null;
  let bestKey = null;
  let bestChunk = null;
  for (const key of keys) {
    const chunk = ramMp4Chunks.get(key);
    if (!chunk) continue;
    if (parsedRange.start < chunk.start || parsedRange.start > chunk.end) continue;
    if (parsedRange.kind === "explicit" && parsedRange.end > chunk.end) continue;
    if (!bestChunk || chunk.end > bestChunk.end) {
      bestKey = key;
      bestChunk = chunk;
    }
  }
  if (bestKey && bestChunk) {
    ramMp4Chunks.delete(bestKey);
    ramMp4Chunks.set(bestKey, bestChunk);
    return bestChunk;
  }
  return null;
}

function findCoveringDiskMp4Record(canonicalKey, parsedRange) {
  const list = diskMp4Index.get(canonicalKey);
  if (!list || list.length === 0) return null;
  let best = null;
  for (const rec of list) {
    if (parsedRange.start < rec.start || parsedRange.start > rec.end) continue;
    if (parsedRange.kind === "explicit" && parsedRange.end > rec.end) continue;
    if (!best || rec.end > best.end) {
      best = rec;
    }
  }
  return best;
}

function hasMp4ByteRangeCached(canonicalKey, start, end) {
  const keys = ramMp4ByCanonical.get(canonicalKey);
  if (keys) {
    for (const key of keys) {
      const chunk = ramMp4Chunks.get(key);
      if (chunk && chunk.start <= start && chunk.end >= end) {
        return { covered: true, totalSize: chunk.totalSize };
      }
    }
  }
  const diskList = diskMp4Index.get(canonicalKey);
  if (diskList) {
    for (const rec of diskList) {
      if (rec.start <= start && rec.end >= end) {
        return { covered: true, totalSize: rec.totalSize };
      }
    }
  }
  return { covered: false, totalSize: 0 };
}

function getRamHls(pathname) {
  const entry = ramHlsCache.get(pathname);
  if (!entry) return null;
  ramHlsCache.delete(pathname);
  ramHlsCache.set(pathname, entry);
  return entry;
}

function putRamHls(pathname, entry) {
  if (!entry || !entry.data || entry.data.byteLength === 0) return;
  if (entry.data.byteLength > MAX_SINGLE_CHUNK_BYTES) return;
  const existing = ramHlsCache.get(pathname);
  if (existing) {
    ramBytesUsed = Math.max(0, ramBytesUsed - existing.data.byteLength);
    ramHlsCache.delete(pathname);
  }
  evictRamToBudget(entry.data.byteLength);
  ramHlsCache.set(pathname, entry);
  ramBytesUsed += entry.data.byteLength;
}

async function deleteMediaEverywhere(canonicalKey) {
  // Evict MP4 RAM chunks
  const ramSet = ramMp4ByCanonical.get(canonicalKey);
  if (ramSet) {
    for (const key of ramSet) {
      const hit = ramMp4Chunks.get(key);
      ramMp4Chunks.delete(key);
      if (hit) ramBytesUsed = Math.max(0, ramBytesUsed - hit.data.byteLength);
    }
    ramMp4ByCanonical.delete(canonicalKey);
  }

  // Evict HLS RAM entries
  const basePath = canonicalKey.split("?")[0] || canonicalKey;
  const hlsPrefix = basePath.replace(/\/video$/, "/hls/");
  for (const key of Array.from(ramHlsCache.keys())) {
    if (key.startsWith(hlsPrefix)) {
      const hit = ramHlsCache.get(key);
      ramHlsCache.delete(key);
      if (hit) ramBytesUsed = Math.max(0, ramBytesUsed - hit.data.byteLength);
    }
  }

  // Evict Disk Cache API entries
  try {
    await ensureDiskIndex();
    const cache = await caches.open(DISK_PREFETCH_CACHE_NAME);
    const mp4Recs = diskMp4Index.get(canonicalKey);
    if (mp4Recs) {
      for (const rec of mp4Recs) {
        const meta = diskLruOrder.get(rec.cacheUrl);
        if (meta) {
          diskLruOrder.delete(rec.cacheUrl);
          diskBytesUsed = Math.max(0, diskBytesUsed - meta.size);
        }
        await cache.delete(rec.cacheUrl).catch(() => {});
      }
      diskMp4Index.delete(canonicalKey);
    }
    for (const [hlsPath, rec] of Array.from(diskHlsIndex.entries())) {
      if (hlsPath.startsWith(hlsPrefix)) {
        diskHlsIndex.delete(hlsPath);
        const meta = diskLruOrder.get(rec.cacheUrl);
        if (meta) {
          diskLruOrder.delete(rec.cacheUrl);
          diskBytesUsed = Math.max(0, diskBytesUsed - meta.size);
        }
        await cache.delete(rec.cacheUrl).catch(() => {});
      }
    }
  } catch {
    // Ignore disk cleanup failure
  }
}

function cancelImmediateWarm() {
  immediateWarmBasePath = "";
  if (immediateWarmAbort) {
    immediateWarmAbort.abort();
    immediateWarmAbort = null;
  }
}

function cancelWarmQueue() {
  warmSerial += 1;
  if (currentWarmAbort) {
    currentWarmAbort.abort();
    currentWarmAbort = null;
  }
}

async function clearAllCaches() {
  cancelImmediateWarm();
  cancelWarmQueue();
  ramMp4Chunks.clear();
  ramMp4ByCanonical.clear();
  ramHlsCache.clear();
  ramBytesUsed = 0;
  diskHlsIndex.clear();
  diskMp4Index.clear();
  diskLruOrder.clear();
  diskBytesUsed = 0;
  diskIndexLoaded = true;
  activeCanonicalKey = "";
  allowBackgroundWarm = false;
  await Promise.allSettled([
    caches.delete(STATIC_CACHE_NAME),
    caches.delete(DISK_PREFETCH_CACHE_NAME),
  ]);
}

function build206FromChunk(chunk, parsedRange, accelTag) {
  const start = parsedRange.start;
  const end = Math.min(
    chunk.totalSize - 1,
    chunk.end,
    parsedRange.kind === "explicit" ? parsedRange.end : chunk.end,
  );
  if (end < start) return null;
  const relStart = start - chunk.start;
  const relEnd = end - chunk.start + 1;
  if (relStart < 0 || relEnd > chunk.data.byteLength) return null;

  const slice = chunk.data.subarray(relStart, relEnd);
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Content-Type": chunk.contentType || "video/mp4",
    "Content-Range": `bytes ${start}-${end}/${chunk.totalSize}`,
    "Content-Length": String(slice.byteLength),
    "X-Media-Size": String(chunk.totalSize),
    "X-Rub-Accel": `${SW_VERSION}:${accelTag}`,
  });
  if (chunk.etag) headers.set("ETag", chunk.etag);
  return new Response(slice, { status: 206, headers });
}

function buildHlsResponse(entry, accelTag) {
  const headers = new Headers({
    "Content-Type": entry.contentType || "application/octet-stream",
    "Content-Length": String(entry.data.byteLength),
    "X-Rub-Accel": `${SW_VERSION}:${accelTag}`,
  });
  if (entry.etag) headers.set("ETag", entry.etag);
  return new Response(entry.data, { status: 200, headers });
}

async function readDiskHlsEntry(pathname) {
  await ensureDiskIndex();
  const rec = diskHlsIndex.get(pathname);
  if (!rec) return null;
  try {
    const cache = await caches.open(DISK_PREFETCH_CACHE_NAME);
    const resp = await cache.match(rec.cacheUrl);
    if (!resp) {
      diskHlsIndex.delete(pathname);
      const meta = diskLruOrder.get(rec.cacheUrl);
      if (meta) {
        diskLruOrder.delete(rec.cacheUrl);
        diskBytesUsed = Math.max(0, diskBytesUsed - meta.size);
      }
      return null;
    }
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength === 0) return null;
    touchDiskLru(rec.cacheUrl);
    const entry = {
      data: buf,
      contentType: resp.headers.get("Content-Type") || "application/octet-stream",
      etag: resp.headers.get("ETag") || "",
    };
    putRamHls(pathname, entry);
    return entry;
  } catch {
    return null;
  }
}

async function readDiskMp4Chunk(canonicalKey, rec) {
  try {
    const cache = await caches.open(DISK_PREFETCH_CACHE_NAME);
    const resp = await cache.match(rec.cacheUrl);
    if (!resp) {
      removeDiskMp4Record(canonicalKey, rec.cacheUrl);
      const meta = diskLruOrder.get(rec.cacheUrl);
      if (meta) {
        diskLruOrder.delete(rec.cacheUrl);
        diskBytesUsed = Math.max(0, diskBytesUsed - meta.size);
      }
      return null;
    }
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength === 0) return null;
    touchDiskLru(rec.cacheUrl);
    const chunk = {
      canonicalKey,
      start: rec.start,
      end: rec.end,
      totalSize: rec.totalSize,
      data: buf,
      contentType: resp.headers.get("Content-Type") || "video/mp4",
      etag: resp.headers.get("ETag") || "",
    };
    putRamMp4Chunk(chunk);
    return chunk;
  } catch {
    return null;
  }
}

async function fetchHlsObjectToCache(urlStr, signal, persistDisk = true) {
  const parsed = new URL(urlStr, self.location.origin);
  const pathKey = parsed.pathname;
  const ramHit = getRamHls(pathKey);
  if (ramHit) return ramHit;

  if (persistDisk) {
    const diskHit = await readDiskHlsEntry(pathKey);
    if (diskHit) return diskHit;
  }

  const resp = await fetch(parsed.href, {
    method: "GET",
    credentials: "same-origin",
    cache: "default",
    signal,
  });
  if (resp.status === 401) {
    void clearAllCaches();
    return null;
  }
  if (resp.status !== 200) {
    if (resp.body) void resp.body.cancel().catch(() => {});
    return null;
  }
  const buf = new Uint8Array(await resp.arrayBuffer());
  if (buf.byteLength === 0) return null;
  const entry = {
    data: buf,
    contentType: resp.headers.get("Content-Type") || "application/octet-stream",
    etag: resp.headers.get("ETag") || "",
  };
  putRamHls(pathKey, entry);
  if (persistDisk) {
    await putDiskHls(pathKey, entry);
  }
  return entry;
}

function parseMasterVariants(m3u8Text) {
  const variants = [];
  let pendingInfo = "";
  for (const raw of m3u8Text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      pendingInfo = line;
      continue;
    }
    if (line.startsWith("#")) continue;

    let bandwidth = 0;
    let shortSide = 0;
    const bwMatch = pendingInfo.match(/BANDWIDTH=(\d+)/i);
    if (bwMatch) bandwidth = Number(bwMatch[1]);
    const resMatch = pendingInfo.match(/RESOLUTION=(\d+)x(\d+)/i);
    if (resMatch) {
      shortSide = Math.min(Number(resMatch[1]), Number(resMatch[2]));
    }
    let tier = "";
    if (shortSide > 0) {
      tier = shortSide >= 1200 ? "1440p" : shortSide >= 720 ? "1080p" : "540p";
    } else if (/1440p/i.test(line)) {
      tier = "1440p";
    } else if (/1080p/i.test(line)) {
      tier = "1080p";
    } else if (/540p/i.test(line)) {
      tier = "540p";
    }
    variants.push({ uri: line, bandwidth, shortSide, tier });
    pendingInfo = "";
  }
  return variants;
}

function normalizeHlsTier(raw) {
  if (raw === "1440p" || raw === "1080p") return raw;
  return "540p";
}

function selectVariantForTier(variants, desiredTier) {
  if (variants.length === 0) return null;
  if (variants.length === 1) return variants[0];
  const exact = variants.find((v) => v.tier === desiredTier);
  if (exact) return exact;
  const sorted = [...variants].sort(
    (a, b) => a.shortSide - b.shortSide || a.bandwidth - b.bandwidth,
  );
  const target = desiredTier === "1440p" ? 1440 : desiredTier === "1080p" ? 1080 : 540;
  let best = null;
  for (const v of sorted) {
    if (v.shortSide > 0 && v.shortSide <= target + 40) best = v;
  }
  if (best) return best;
  if (desiredTier === "1440p") return sorted[sorted.length - 1];
  if (desiredTier === "1080p") {
    return sorted.length >= 3 ? sorted[sorted.length - 2] : sorted[sorted.length - 1];
  }
  return sorted[0];
}

function parseVariantSegments(m3u8Text) {
  const segments = [];
  let pendingDur = DEFAULT_HLS_SEG_SEC;
  let cursorSec = 0;
  for (const raw of m3u8Text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      const m = line.match(/^#EXTINF:([\d.]+)/);
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed) && parsed > 0) pendingDur = parsed;
      }
      continue;
    }
    if (line.startsWith("#")) continue;
    segments.push({ uri: line, startSec: cursorSec, durationSec: pendingDur });
    cursorSec += pendingDur;
    pendingDur = DEFAULT_HLS_SEG_SEC;
  }
  return { segments, totalDurationSec: cursorSec };
}

async function warmHlsWindow(hlsMasterUrl, tier, fromSec, toSec, controller, isStillAllowed) {
  const masterEntry = await fetchHlsObjectToCache(hlsMasterUrl, controller.signal, true);
  if (!masterEntry || !isStillAllowed()) return { reachedEnd: true, totalDurationSec: 0 };

  const decoder = new TextDecoder();
  const variants = parseMasterVariants(decoder.decode(masterEntry.data));
  const selected = selectVariantForTier(variants, tier);
  if (!selected) return { reachedEnd: true, totalDurationSec: 0 };

  const variantUrl = new URL(selected.uri, new URL(hlsMasterUrl, self.location.origin)).href;
  const variantEntry = await fetchHlsObjectToCache(variantUrl, controller.signal, true);
  if (!variantEntry || !isStillAllowed()) return { reachedEnd: true, totalDurationSec: 0 };

  const { segments, totalDurationSec } = parseVariantSegments(decoder.decode(variantEntry.data));
  if (segments.length === 0) return { reachedEnd: true, totalDurationSec: 0 };

  for (const seg of segments) {
    if (!isStillAllowed()) return { reachedEnd: false, totalDurationSec };
    if (seg.startSec + seg.durationSec <= fromSec) continue;
    if (seg.startSec >= toSec) break;
    const segUrl = new URL(seg.uri, variantUrl).href;
    const segPath = new URL(segUrl).pathname;
    if (ramHlsCache.has(segPath) || diskHlsIndex.has(segPath)) {
      continue;
    }
    await fetchHlsObjectToCache(segUrl, controller.signal, true);
  }

  return {
    reachedEnd: toSec >= totalDurationSec - 0.05,
    totalDurationSec,
  };
}

async function warmMp4RangeChunk(canonicalKey, start, end, knownSizeBytes, controller, isStillAllowed) {
  await ensureDiskIndex();
  const clampedEnd = knownSizeBytes > 0 ? Math.min(knownSizeBytes - 1, end) : end;
  if (clampedEnd < start) return { totalSize: knownSizeBytes, reachedEnd: true };
  if (clampedEnd - start + 1 > MAX_SINGLE_CHUNK_BYTES) {
    return { totalSize: knownSizeBytes, reachedEnd: false };
  }

  const cachedCheck = hasMp4ByteRangeCached(canonicalKey, start, clampedEnd);
  if (cachedCheck.covered) {
    const total = cachedCheck.totalSize || knownSizeBytes;
    return { totalSize: total, reachedEnd: total > 0 && clampedEnd >= total - 1 };
  }

  try {
    const resp = await fetch(canonicalKey, {
      method: "GET",
      credentials: "same-origin",
      cache: "default",
      headers: { Range: `bytes=${start}-${clampedEnd}` },
      signal: controller.signal,
    });

    if (resp.status === 401) {
      void clearAllCaches();
      return { totalSize: 0, reachedEnd: true };
    }
    if (resp.status !== 206 && resp.status !== 200) {
      if (resp.body) void resp.body.cancel().catch(() => {});
      return { totalSize: knownSizeBytes, reachedEnd: true };
    }

    const cr = parseContentRangeHeader(resp.headers.get("Content-Range"));
    const xSize = Number(resp.headers.get("X-Media-Size") || "0");
    const cl = Number(resp.headers.get("Content-Length") || "0");
    const totalSize = cr ? cr.total : xSize > 0 ? xSize : cl;
    const contentType = resp.headers.get("Content-Type") || "video/mp4";
    const etag = resp.headers.get("ETag") || "";

    if (
      !(totalSize > 0) ||
      (resp.status === 206 && (!cr || cr.start !== start)) ||
      (resp.status === 200 && (start !== 0 || totalSize > MAX_SINGLE_CHUNK_BYTES))
    ) {
      if (resp.body) void resp.body.cancel().catch(() => {});
      return { totalSize, reachedEnd: true };
    }

    const buf = new Uint8Array(await resp.arrayBuffer());
    if (!isStillAllowed()) return { totalSize, reachedEnd: false };

    const actualStart = resp.status === 206 && cr ? cr.start : 0;
    const actualEnd = resp.status === 206 && cr ? cr.end : totalSize - 1;
    const expectedLen = actualEnd - actualStart + 1;

    if (buf.byteLength > 0 && buf.byteLength === expectedLen) {
      const chunk = {
        canonicalKey,
        start: actualStart,
        end: actualEnd,
        totalSize,
        data: buf,
        contentType,
        etag,
      };
      putRamMp4Chunk(chunk);
      await putDiskMp4Chunk(chunk);
    }

    return {
      totalSize,
      reachedEnd: actualEnd >= totalSize - 1,
      failed: false,
    };
  } catch {
    return { totalSize: knownSizeBytes, reachedEnd: false, failed: true };
  }
}

async function runImmediateHeadWarm(item) {
  if (!item || typeof item !== "object") return;
  cancelImmediateWarm();
  const controller = new AbortController();
  immediateWarmAbort = controller;

  const isAllowed = () => !controller.signal.aborted;

  try {
    if (item.kind === "hls" && typeof item.hlsUrl === "string") {
      const canonical = canonicalizeMediaUrl(item.hlsUrl);
      if (!canonical) return;
      immediateWarmBasePath = canonical.split("?")[0].replace(/\/hls\/(?:[a-f0-9]{12}\/)?[^/]+$/, "");
      const tier = normalizeHlsTier(item.startupTier);
      const targetSec = Number(item.wave1Sec) > 0 ? Number(item.wave1Sec) : DEFAULT_HLS_SEG_SEC;
      await warmHlsWindow(item.hlsUrl, tier, 0, targetSec, controller, isAllowed);
      return;
    }

    if (typeof item.url === "string") {
      const canonical = canonicalizeMediaUrl(item.url);
      if (!canonical) return;
      immediateWarmBasePath = canonical.split("?")[0].replace(/\/video$/, "");
      const sizeBytes = Number(item.sizeBytes) > 0 ? Number(item.sizeBytes) : 0;
      const rawTarget = Number(item.targetBytes) > 0 ? Number(item.targetBytes) : 1024 * 1024;
      const capped = Math.max(256 * 1024, Math.min(MAX_SINGLE_CHUNK_BYTES, rawTarget));
      const end = sizeBytes > 0 ? Math.min(sizeBytes - 1, capped - 1) : capped - 1;
      await warmMp4RangeChunk(canonical, 0, end, sizeBytes, controller, isAllowed);
    }
  } finally {
    if (immediateWarmAbort === controller) {
      immediateWarmAbort = null;
    }
  }
}

// Legacy single-wave sequential queue (kept backward-compatible with older clients & tests)
async function runSequentialHeadWarmQueue(queue, serial) {
  await ensureDiskIndex();
  const isAllowed = (controller) =>
    serial === warmSerial && allowBackgroundWarm && !controller.signal.aborted;

  for (const item of queue) {
    if (serial !== warmSerial || !allowBackgroundWarm) return;
    if (!item || typeof item !== "object") continue;

    const controller = new AbortController();
    currentWarmAbort = controller;
    try {
      if (item.kind === "hls" && typeof item.hlsUrl === "string") {
        await warmHlsWindow(
          item.hlsUrl,
          normalizeHlsTier(item.startupTier),
          0,
          Number(item.wave1Sec) > 0 ? Number(item.wave1Sec) : DEFAULT_HLS_SEG_SEC,
          controller,
          () => isAllowed(controller),
        );
        continue;
      }

      if (typeof item.url !== "string") continue;
      const canonicalKey = canonicalizeMediaUrl(item.url);
      if (!canonicalKey || canonicalKey === activeCanonicalKey) continue;

      const sizeBytes = Number(item.sizeBytes) > 0 ? Number(item.sizeBytes) : 0;
      const rawTarget = Number(item.targetBytes) > 0 ? Number(item.targetBytes) : 1024 * 1024;
      const capped = Math.max(256 * 1024, Math.min(MAX_SINGLE_CHUNK_BYTES, rawTarget));
      const end = sizeBytes > 0 ? Math.min(sizeBytes - 1, capped - 1) : capped - 1;
      await warmMp4RangeChunk(canonicalKey, 0, end, sizeBytes, controller, () =>
        isAllowed(controller),
      );
    } finally {
      if (currentWarmAbort === controller) {
        currentWarmAbort = null;
      }
    }
  }
}

/**
 * Progressive multi-wave sequential warmup:
 *  - Wave 1: fast 5-6s coverage across all items in the 5-video window (+ active continuation).
 *  - Wave 2: deepen pinned items (active & active+1, immune to feed rerank).
 *  - Wave 3..N: continuous round-robin deepening across the window until every video reaches
 *    EOF (100% cached for short clips) or its per-video cap.
 */
async function runProgressiveWarmQueue(plan, serial) {
  await ensureDiskIndex();
  if (!plan || !Array.isArray(plan.items) || plan.items.length === 0) return;

  const controller = new AbortController();
  currentWarmAbort = controller;
  const isAllowed = () => serial === warmSerial && allowBackgroundWarm && !controller.signal.aborted;

  // Per-item runtime cursor state
  const states = [];
  for (const raw of plan.items) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.kind === "hls" && typeof raw.hlsUrl === "string") {
      const startSec = Math.max(0, Number(raw.startSec) || 0);
      const wave1Sec = Math.max(DEFAULT_HLS_SEG_SEC, Number(raw.wave1Sec) || 6);
      const maxSec = Math.max(startSec + wave1Sec, Number(raw.maxSec) || startSec + 90);
      const stepSec = Math.max(4, Number(raw.stepSec) || 12);
      states.push({
        kind: "hls",
        rankOffset: Number(raw.rankOffset) || 0,
        hlsUrl: raw.hlsUrl,
        startupTier: normalizeHlsTier(raw.startupTier),
        deepTier: normalizeHlsTier(raw.deepTier),
        startSec,
        wave1Sec,
        maxSec,
        stepSec,
        skipWave1: Boolean(raw.skipWave1),
        cursorSec: startSec,
        done: false,
      });
    } else if (raw.kind === "mp4" && typeof raw.url === "string") {
      const canonicalKey = canonicalizeMediaUrl(raw.url);
      if (!canonicalKey) continue;
      const sizeBytes = Math.max(0, Number(raw.sizeBytes) || 0);
      const chunkBytes = Math.max(
        512 * 1024,
        Math.min(MAX_SINGLE_CHUNK_BYTES, Number(raw.chunkBytes) || 2 * 1024 * 1024),
      );
      const startByte = Math.max(0, Number(raw.startByte) || 0);
      const wave1Bytes = Math.max(
        256 * 1024,
        Math.min(chunkBytes, Number(raw.wave1Bytes) || chunkBytes),
      );
      const maxBytes = Math.max(
        startByte + wave1Bytes,
        Number(raw.maxBytes) || startByte + 30 * 1024 * 1024,
      );
      states.push({
        kind: "mp4",
        rankOffset: Number(raw.rankOffset) || 0,
        canonicalKey,
        sizeBytes,
        chunkBytes,
        startByte,
        wave1Bytes,
        maxBytes: sizeBytes > 0 ? Math.min(sizeBytes, maxBytes) : maxBytes,
        skipWave1: Boolean(raw.skipWave1),
        cursorByte: startByte,
        done: sizeBytes > 0 && startByte >= sizeBytes,
      });
    }
  }

  const advanceItemTo = async (st, targetDeltaOrBound, isWave1) => {
    if (!isAllowed() || st.done) return false;

    if (st.kind === "hls") {
      const targetSec = Math.min(st.maxSec, targetDeltaOrBound);
      if (targetSec <= st.cursorSec + 0.05) {
        if (st.cursorSec >= st.maxSec - 0.05) st.done = true;
        return false;
      }
      const tier = isWave1 ? st.startupTier : st.deepTier;
      const res = await warmHlsWindow(
        st.hlsUrl,
        tier,
        st.cursorSec,
        targetSec,
        controller,
        isAllowed,
      );
      // In Wave 1, if ABR is expected to step up from 540p -> 1080p, also warm the 1080p handoff segment
      if (isWave1 && isAllowed() && st.deepTier !== st.startupTier && !res.reachedEnd) {
        const handoffStart = Math.min(st.startSec + DEFAULT_HLS_SEG_SEC, targetSec);
        await warmHlsWindow(
          st.hlsUrl,
          st.deepTier,
          handoffStart,
          targetSec,
          controller,
          isAllowed,
        );
      }
      st.cursorSec = targetSec;
      if (res.reachedEnd || st.cursorSec >= st.maxSec - 0.05) {
        st.done = true;
      }
      return true;
    }

    // MP4 chunked progression
    const effectiveMax = st.sizeBytes > 0 ? Math.min(st.sizeBytes, st.maxBytes) : st.maxBytes;
    const goalByte = Math.min(effectiveMax, targetDeltaOrBound);
    if (goalByte <= st.cursorByte) {
      if (st.cursorByte >= effectiveMax) st.done = true;
      return false;
    }

    let progressed = false;
    while (st.cursorByte < goalByte && !st.done && isAllowed()) {
      const stepSize = isWave1 && st.cursorByte === st.startByte ? st.wave1Bytes : st.chunkBytes;
      const chunkEnd = Math.min(goalByte - 1, st.cursorByte + stepSize - 1);
      const res = await warmMp4RangeChunk(
        st.canonicalKey,
        st.cursorByte,
        chunkEnd,
        st.sizeBytes,
        controller,
        isAllowed,
      );
      if (res.failed) {
        st.done = true;
        break;
      }
      if (res.totalSize > 0) {
        st.sizeBytes = res.totalSize;
        st.maxBytes = Math.min(st.maxBytes, res.totalSize);
      }
      st.cursorByte = chunkEnd + 1;
      progressed = true;
      if (res.reachedEnd || st.cursorByte >= st.maxBytes) {
        st.done = true;
      }
    }
    return progressed;
  };

  try {
    // WAVE 1: Quick ~5-6s coverage across the entire 5-video window (and active continuation)
    for (const st of states) {
      if (!isAllowed()) return;
      if (st.skipWave1) {
        if (st.kind === "hls") {
          st.cursorSec = Math.min(st.maxSec, st.startSec + st.wave1Sec);
        } else {
          st.cursorByte = Math.min(st.maxBytes, st.startByte + st.wave1Bytes);
        }
        continue;
      }
      if (st.kind === "hls") {
        await advanceItemTo(st, st.startSec + st.wave1Sec, true);
      } else {
        await advanceItemTo(st, st.startByte + st.wave1Bytes, true);
      }
    }

    // WAVE 2: Pinned deepening on active (0) and active+1 (1), immune to feed reranking
    for (const st of states) {
      if (!isAllowed()) return;
      if (st.rankOffset > 1 || st.done) continue;
      if (st.kind === "hls") {
        const pinnedTarget = st.startSec + (st.rankOffset === 0 ? 30 : 24);
        await advanceItemTo(st, pinnedTarget, false);
      } else {
        const pinnedBytes = st.startByte + (st.rankOffset === 0 ? 3 : 2) * st.chunkBytes;
        await advanceItemTo(st, pinnedBytes, false);
      }
    }

    // WAVE 3..N: Continuous round-robin deepening across the window until every video reaches EOF/cap
    let guardRounds = 0;
    const MAX_ROUNDS = 40;
    while (isAllowed() && guardRounds < MAX_ROUNDS) {
      guardRounds += 1;
      let anyProgress = false;
      for (const st of states) {
        if (!isAllowed()) return;
        if (st.done) continue;
        const nextGoal =
          st.kind === "hls" ? st.cursorSec + st.stepSec : st.cursorByte + st.chunkBytes;
        const didWork = await advanceItemTo(st, nextGoal, false);
        if (didWork) anyProgress = true;
      }
      if (!anyProgress) break;
    }
  } finally {
    if (currentWarmAbort === controller) {
      currentWarmAbort = null;
    }
  }
}

async function pruneStaticCache() {
  if (persistentPruneRunning) return;
  persistentPruneRunning = true;
  try {
    const cache = await caches.open(STATIC_CACHE_NAME);
    const keys = await cache.keys();
    if (keys.length > STATIC_CACHE_MAX_ENTRIES) {
      const dropCount = keys.length - STATIC_CACHE_MAX_ENTRIES;
      for (let i = 0; i < dropCount; i += 1) {
        await cache.delete(keys[i]);
      }
    }
  } catch {
    // Ignore prune errors
  } finally {
    persistentPruneRunning = false;
  }
}

async function handleStaticMediaRequest(request, canonicalKey) {
  try {
    const cache = await caches.open(STATIC_CACHE_NAME);
    const cached = await cache.match(canonicalKey);
    if (cached) return cached;

    const resp = await fetch(request);
    if (resp.status === 401) {
      void clearAllCaches();
      return resp;
    }
    if (resp.ok) {
      await cache.put(canonicalKey, resp.clone());
      void pruneStaticCache();
    }
    return resp;
  } catch {
    return fetch(request);
  }
}

async function serveDiskOrNetworkHls(req, pathname) {
  const diskHit = await readDiskHlsEntry(pathname);
  if (diskHit) {
    return buildHlsResponse(diskHit, "disk-hls-hit");
  }
  return fetch(req);
}

async function serveDiskOrNetworkMp4(req, canonicalKey, parsedRange, knownRec = null) {
  await ensureDiskIndex();
  const rec = knownRec ?? findCoveringDiskMp4Record(canonicalKey, parsedRange);
  if (rec) {
    const chunk = await readDiskMp4Chunk(canonicalKey, rec);
    if (chunk) {
      const resp = build206FromChunk(chunk, parsedRange, "disk-chunk-hit");
      if (resp) return resp;
    }
  }
  return fetch(req);
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  let parsed;
  try {
    parsed = new URL(req.url);
  } catch {
    return;
  }
  if (parsed.origin !== self.location.origin) return;
  if (parsed.searchParams.get("sw") === "0") return;

  // HLS manifests & segments: RAM (<1ms) -> Disk Cache API (~2-5ms) -> Zero-overhead pass-through on miss
  if (MEDIA_HLS_PATH_RE.test(parsed.pathname)) {
    const hlsHit = getRamHls(parsed.pathname);
    if (hlsHit) {
      event.respondWith(buildHlsResponse(hlsHit, "hls-hit"));
      return;
    }
    if (diskIndexLoaded) {
      if (!diskHlsIndex.has(parsed.pathname)) return;
      event.respondWith(serveDiskOrNetworkHls(req, parsed.pathname));
      return;
    }
    // Cold SW wake before disk index finished hydrating: check disk once so return-from-sleep hits SSD!
    event.respondWith(serveDiskOrNetworkHls(req, parsed.pathname));
    return;
  }

  // MP4 / audio range requests: RAM chunk (<1ms) -> Disk chunk (~2-5ms) -> Zero-overhead pass-through on miss
  if (MEDIA_RANGE_PATH_RE.test(parsed.pathname)) {
    const canonicalKey = canonicalizeMediaUrl(req.url);
    if (!canonicalKey) return;

    const parsedRange = parseClientRangeHeader(req.headers.get("Range"));
    if (!parsedRange || parsedRange.kind === "suffix") {
      return;
    }

    const ramChunk = findCoveringRamMp4Chunk(canonicalKey, parsedRange);
    if (ramChunk) {
      const resp = build206FromChunk(ramChunk, parsedRange, "head-hit");
      if (resp) {
        event.respondWith(resp);
        return;
      }
    }

    if (diskIndexLoaded) {
      const diskRec = findCoveringDiskMp4Record(canonicalKey, parsedRange);
      if (!diskRec) return;
      event.respondWith(serveDiskOrNetworkMp4(req, canonicalKey, parsedRange, diskRec));
      return;
    }

    event.respondWith(serveDiskOrNetworkMp4(req, canonicalKey, parsedRange, null));
    return;
  }

  if (MEDIA_STATIC_PATH_RE.test(parsed.pathname)) {
    const canonicalKey = canonicalizeMediaUrl(req.url);
    if (!canonicalKey) return;
    event.respondWith(handleStaticMediaRequest(req, canonicalKey));
  }
});

function extendMessageLifetime(event, promise) {
  if (event && typeof event.waitUntil === "function") {
    event.waitUntil(promise.catch(() => {}));
  }
}

self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "CONFIGURE_BUDGET") {
    if (Number(msg.ramBudgetBytes) >= 4 * 1024 * 1024) {
      ramBudgetBytes = Math.min(64 * 1024 * 1024, Number(msg.ramBudgetBytes));
      evictRamToBudget(0);
    }
    if (Number(msg.diskBudgetBytes) >= 0) {
      diskBudgetBytes = Math.min(512 * 1024 * 1024, Number(msg.diskBudgetBytes));
      extendMessageLifetime(event, evictDiskToBudget(0));
    }
    return;
  }

  if (msg.type === "SET_ACTIVE_MEDIA") {
    const nextKey = msg.url ? canonicalizeMediaUrl(msg.url) || "" : "";
    if (nextKey !== activeCanonicalKey) {
      activeCanonicalKey = nextKey;
      allowBackgroundWarm = false;
      cancelWarmQueue();
      const nextBase = nextKey ? nextKey.split("?")[0].replace(/\/video$/, "") : "";
      if (immediateWarmBasePath && nextBase !== immediateWarmBasePath) {
        cancelImmediateWarm();
      }
    }
    return;
  }

  if (msg.type === "WARM_IMMEDIATE_HEAD" && msg.item) {
    extendMessageLifetime(event, runImmediateHeadWarm(msg.item));
    return;
  }

  if (msg.type === "SET_ACTIVE_BUFFER_HEALTH") {
    const healthy = Boolean(msg.healthy);
    allowBackgroundWarm = healthy;
    if (!healthy) {
      cancelWarmQueue();
    }
    return;
  }

  if (msg.type === "WARM_PROGRESSIVE_QUEUE" && msg.plan) {
    if (msg.forceAllow === true) {
      allowBackgroundWarm = true;
    }
    if (!allowBackgroundWarm) return;
    cancelWarmQueue();
    const mySerial = warmSerial;
    extendMessageLifetime(event, runProgressiveWarmQueue(msg.plan, mySerial));
    return;
  }

  if (msg.type === "WARM_HEAD_QUEUE" && Array.isArray(msg.queue)) {
    if (!allowBackgroundWarm) return;
    cancelWarmQueue();
    const mySerial = warmSerial;
    extendMessageLifetime(event, runSequentialHeadWarmQueue(msg.queue, mySerial));
    return;
  }

  if (msg.type === "CANCEL_WARM_QUEUE") {
    cancelWarmQueue();
    return;
  }

  if (msg.type === "INVALIDATE_MEDIA_URL" && msg.url) {
    const canonicalKey = canonicalizeMediaUrl(msg.url);
    if (canonicalKey) {
      extendMessageLifetime(event, deleteMediaEverywhere(canonicalKey));
    }
    return;
  }

  if (msg.type === "GET_STATS" && event.ports?.[0]) {
    event.ports[0].postMessage({
      version: SW_VERSION,
      ramHeadBytes: ramBytesUsed,
      ramHeadCount: ramMp4Chunks.size,
      ramHlsCount: ramHlsCache.size,
      diskBytesUsed,
      diskHlsCount: diskHlsIndex.size,
      diskMp4Count: diskMp4Index.size,
      ramBudgetBytes,
      diskBudgetBytes,
      activeCanonicalKey,
      allowBackgroundWarm,
    });
    return;
  }

  if (msg.type === "CLEAR_MEDIA_CACHE") {
    extendMessageLifetime(event, clearAllCaches());
  }
});

// Hydrate key-only disk index immediately on SW startup/wake (0 cached body reads)
void ensureDiskIndex();
