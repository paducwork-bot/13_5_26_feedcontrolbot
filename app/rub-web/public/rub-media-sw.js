/* eslint-disable no-restricted-globals */
/**
 * Rub Warehouse Progressive 2-Tier Media Prefetch Service Worker (v11)
 *
 * Design principles (desktop and mobile):
 * 1. Two-tier cache:
 *    - Hot RAM LRU (32 MiB desktop / 16 MiB mobile) for <1ms synchronous hits.
 *    - Persistent Disk Cache API (`rub-media-prefetch-v2`, 250 MiB desktop / 96 MiB mobile)
 *      so watched & prefetched HLS segments and MP4 blocks survive browser SW termination
 *      while the user switches tabs, returning in ~2-5ms from SSD on return.
 * 2. Window-aware LRU eviction (`SET_CACHE_WINDOW`):
 *    - Evicts out-of-window entries (older than -3 or displaced by rerank) first, then the
 *      pinned outer window (-3..-1 watched & +2..+5 upcoming), then +1, then active (0).
 * 3. Write-through playback caching:
 *    - Cached hits serve directly from RAM/Disk; bounded cache misses (HLS <= 4 MiB, MP4
 *      ranges 64 KiB..4 MiB or EOF when disk budget > 0) return `fetch(req)` immediately
 *      and persist `resp.clone()` asynchronously via `event.waitUntil(...)`.
 *    - Explicit MP4 byte ranges crossing contiguous cached chunk boundaries are stitched
 *      into a single HTTP 206 response without hitting the network.
 *    - Larger versioned ranges with a cached prefix stream missing bytes on demand.
 *    - `?sw=0`, suffix ranges, tiny probes, and Save-Data (`diskBudgetBytes === 0`) still
 *      return synchronously without interception.
 * 4. Progressive warmup (`WARM_PROGRESSIVE_QUEUE`) normally visits one clip at a time.
 *    A versioned HLS opening can fetch its playlists and one segment together.
 *    Rapid swipes or high latency can overlap two previews.
 *    - Wave 1: short preview across the 5-video lookahead window (+ active when hidden).
 *    - Wave 2..N: deepen active playback up to its cap while
 *      keeping `+1..+5` capped at their opening seconds so watched videos stay cached.
 * 5. Logout or HTTP 401 wipes RAM, Disk Prefetch Cache, and Static Poster Cache completely.
 */

const SW_VERSION = "rub-media-sw-v11";
const STATIC_CACHE_NAME = "rub-static-media-v1";
const DISK_PREFETCH_CACHE_NAME = "rub-media-prefetch-v2";
const STATIC_CACHE_MAX_ENTRIES = 320;
const MAX_SINGLE_CHUNK_BYTES = 4 * 1024 * 1024; // Hard cap 4 MiB per individual MP4/HLS chunk
const MIN_WRITE_THROUGH_MP4_BYTES = 64 * 1024; // Skip tiny Range probes (e.g. Safari bytes=0-1)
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
/** @type {Set<string>} */
let pinnedPrevKeys = new Set();
/** @type {Set<string>} */
let pinnedPrevHlsPrefixes = new Set();
let pinnedNextKey = "";
let pinnedNextHlsPrefix = "";
/** @type {Set<string>} */
let pinnedUpcomingKeys = new Set();
/** @type {Set<string>} */
let pinnedUpcomingHlsPrefixes = new Set();
let cacheEpoch = 0;
const pendingHls = new Map();
const mp4Streams = new Set();
let allowBackgroundWarm = false;
let warmSerial = 0;
let currentPlanKey = "";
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

function extractHlsPrefixFromKey(canonicalKey) {
  if (!canonicalKey) return "";
  const basePath = canonicalKey.split("?")[0] || canonicalKey;
  if (basePath.endsWith("/video")) {
    return `${basePath.slice(0, -"/video".length)}/hls/`;
  }
  const hlsIdx = basePath.indexOf("/hls/");
  if (hlsIdx >= 0) {
    return basePath.slice(0, hlsIdx + "/hls/".length);
  }
  return "";
}

function getActiveHlsPrefix() {
  return extractHlsPrefixFromKey(activeCanonicalKey);
}

function matchesAnyPrefix(value, prefixes) {
  for (const prefix of prefixes) {
    if (prefix && value.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Eviction priority tier (lower is evicted first):
 *   0 = unpinned (outside the window or displaced by feed rerank)
 *   1 = outer pinned window (3 watched on web, up to 10 on iOS, plus +2..+5 heads)
 *   2 = immediate next video (+1)
 *   3 = active video (0)
 */
function getEvictionTier(kind, ownerKey, activeHlsPrefix) {
  if (kind === "mp4") {
    if (activeCanonicalKey && ownerKey === activeCanonicalKey) return 3;
    if (pinnedNextKey && ownerKey === pinnedNextKey) return 2;
    if (pinnedPrevKeys.has(ownerKey) || pinnedUpcomingKeys.has(ownerKey)) return 1;
    return 0;
  }
  if (activeHlsPrefix && ownerKey.startsWith(activeHlsPrefix)) return 3;
  if (pinnedNextHlsPrefix && ownerKey.startsWith(pinnedNextHlsPrefix)) return 2;
  if (
    matchesAnyPrefix(ownerKey, pinnedPrevHlsPrefixes) ||
    matchesAnyPrefix(ownerKey, pinnedUpcomingHlsPrefixes)
  ) {
    return 1;
  }
  return 0;
}

function updatePinnedCacheWindow(previousUrls, upcomingUrls) {
  const nextPrevKeys = new Set();
  const nextPrevPrefixes = new Set();
  if (Array.isArray(previousUrls)) {
    for (const raw of previousUrls.slice(0, 10)) {
      if (typeof raw !== "string") continue;
      const canonical = canonicalizeMediaUrl(raw);
      if (!canonical) continue;
      const basePath = canonical.split("?")[0] || canonical;
      if (MEDIA_RANGE_PATH_RE.test(basePath)) nextPrevKeys.add(canonical);
      const prefix = extractHlsPrefixFromKey(canonical);
      if (prefix) nextPrevPrefixes.add(prefix);
    }
  }

  let nextImmediateKey = "";
  let nextImmediatePrefix = "";
  const nextUpKeys = new Set();
  const nextUpPrefixes = new Set();
  if (Array.isArray(upcomingUrls)) {
    let assignedImmediate = false;
    for (const raw of upcomingUrls.slice(0, 12)) {
      if (typeof raw !== "string") continue;
      const canonical = canonicalizeMediaUrl(raw);
      if (!canonical) continue;
      const basePath = canonical.split("?")[0] || canonical;
      const isRange = MEDIA_RANGE_PATH_RE.test(basePath);
      const prefix = extractHlsPrefixFromKey(canonical);
      if (!isRange && !prefix) continue;
      if (!assignedImmediate) {
        assignedImmediate = true;
        if (isRange) nextImmediateKey = canonical;
        if (prefix) nextImmediatePrefix = prefix;
      } else {
        if (isRange) nextUpKeys.add(canonical);
        if (prefix) nextUpPrefixes.add(prefix);
      }
    }
  }

  pinnedPrevKeys = nextPrevKeys;
  pinnedPrevHlsPrefixes = nextPrevPrefixes;
  pinnedNextKey = nextImmediateKey;
  pinnedNextHlsPrefix = nextImmediatePrefix;
  pinnedUpcomingKeys = nextUpKeys;
  pinnedUpcomingHlsPrefixes = nextUpPrefixes;
  // A rerank or reverse swipe may displace a pending handoff. Never abort a
  // transfer that still has a player or a live queue waiting for it.
  for (const [path, flight] of pendingHls) {
    if (!flight.users && getEvictionTier("hls", path, getActiveHlsPrefix()) < 2) {
      flight.controller.abort();
    }
  }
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
  if (trimmed.includes(",")) return null;
  const spec = trimmed.slice(6).trim();
  if (!spec || !spec.includes("-")) return null;
  const [rawStart, rawEnd] = spec.split("-", 2);
  if (rawStart === "") {
    if (!/^\d+$/.test(rawEnd)) return null;
    return { kind: "suffix", suffix: Number(rawEnd) };
  }
  if (!/^\d+$/.test(rawStart)) return null;
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start)) return null;
  if (rawEnd === "") {
    return { kind: "open", start };
  }
  if (!/^\d+$/.test(rawEnd)) return null;
  const end = Number(rawEnd);
  if (!Number.isSafeInteger(end) || end < start) return null;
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
  const epoch = cacheEpoch;
  diskIndexPromise = (async () => {
    try {
      const cache = await caches.open(DISK_PREFETCH_CACHE_NAME);
      const keys = await cache.keys();
      if (epoch !== cacheEpoch) return;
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

  // Evict oldest-first by protection tier: unpinned (0) -> outer window (1) -> next1 (2) -> active (3)
  for (let pass = 0; pass <= 3; pass += 1) {
    for (const [cacheUrl, meta] of Array.from(diskLruOrder.entries())) {
      if (diskBytesUsed + neededBytes <= diskBudgetBytes) return;
      if (getEvictionTier(meta.kind, meta.ownerKey, activeHlsPrefix) > pass) continue;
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

async function putDiskHls(pathname, entry, expectedEpoch = cacheEpoch) {
  if (
    diskBudgetBytes <= 0 ||
    !entry?.data ||
    entry.data.byteLength === 0 ||
    entry.data.byteLength > diskBudgetBytes
  ) {
    return;
  }
  await ensureDiskIndex();
  if (expectedEpoch !== cacheEpoch) return;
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
    if (expectedEpoch !== cacheEpoch || entry.data.byteLength > diskBudgetBytes) return;
    const headers = new Headers({
      "Content-Type": entry.contentType || "application/octet-stream",
      "Content-Length": String(entry.data.byteLength),
    });
    if (entry.etag) headers.set("ETag", entry.etag);

    await cache.put(cacheUrl, new Response(entry.data, { status: 200, headers }));
    if (expectedEpoch !== cacheEpoch) {
      await cache.delete(cacheUrl).catch(() => {});
      return;
    }
    diskHlsIndex.set(pathname, { cacheUrl, size: entry.data.byteLength });
    diskLruOrder.set(cacheUrl, { kind: "hls", ownerKey: pathname, size: entry.data.byteLength });
    diskBytesUsed += entry.data.byteLength;
  } catch {
    // QuotaExceededError or transient Cache API error: free 25% disk cache and continue on RAM tier
    if (diskBytesUsed > 0 && expectedEpoch === cacheEpoch) {
      void evictDiskToBudget(Math.ceil(diskBudgetBytes * 0.25)).catch(() => {});
    }
  }
}

async function putDiskMp4Chunk(chunk, expectedEpoch = cacheEpoch) {
  if (
    diskBudgetBytes <= 0 ||
    !chunk?.data ||
    chunk.data.byteLength === 0 ||
    chunk.data.byteLength > diskBudgetBytes
  ) {
    return;
  }
  await ensureDiskIndex();
  if (expectedEpoch !== cacheEpoch) return;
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
    if (expectedEpoch !== cacheEpoch || chunk.data.byteLength > diskBudgetBytes) return;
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
    if (expectedEpoch !== cacheEpoch) {
      await cache.delete(cacheUrl).catch(() => {});
      return;
    }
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
    if (diskBytesUsed > 0 && expectedEpoch === cacheEpoch) {
      void evictDiskToBudget(Math.ceil(diskBudgetBytes * 0.25)).catch(() => {});
    }
  }
}

function evictRamToBudget(neededBytes) {
  const activeHlsPrefix = getActiveHlsPrefix();
  for (let pass = 0; pass <= 3; pass += 1) {
    while (ramBytesUsed + neededBytes > ramBudgetBytes && (ramMp4Chunks.size > 0 || ramHlsCache.size > 0)) {
      let victimKey = undefined;
      for (const [k, chunk] of ramMp4Chunks.entries()) {
        if (getEvictionTier("mp4", chunk.canonicalKey, activeHlsPrefix) > pass) continue;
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
        if (getEvictionTier("hls", k, activeHlsPrefix) > pass) continue;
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
  if (chunk.data.byteLength > MAX_SINGLE_CHUNK_BYTES || chunk.data.byteLength > ramBudgetBytes) return;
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
    if (parsedRange.kind === "explicit") {
      const clampedEnd = Math.min(parsedRange.end, chunk.totalSize - 1);
      if (clampedEnd > chunk.end) continue;
    }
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
    if (parsedRange.kind === "explicit") {
      const clampedEnd = Math.min(parsedRange.end, rec.totalSize - 1);
      if (clampedEnd > rec.end) continue;
    }
    if (!best || rec.end > best.end) {
      best = rec;
    }
  }
  return best;
}

/**
 * Resolves a minimal sequence of contiguous/overlapping cached MP4 segments covering an
 * explicit byte range (e.g. when a browser request crosses a 1-2 MiB chunk boundary).
 */
function findCoveringMp4Span(canonicalKey, parsedRange, ramOnly = false) {
  if (!parsedRange || parsedRange.kind !== "explicit") return null;
  const descriptors = [];
  const ramKeys = ramMp4ByCanonical.get(canonicalKey);
  if (ramKeys) {
    for (const key of ramKeys) {
      const chunk = ramMp4Chunks.get(key);
      if (chunk && chunk.totalSize > 0) {
        descriptors.push({
          source: "ram",
          ramKey: key,
          chunk,
          start: chunk.start,
          end: chunk.end,
          totalSize: chunk.totalSize,
        });
      }
    }
  }
  if (!ramOnly) {
    const diskList = diskMp4Index.get(canonicalKey);
    if (diskList) {
      for (const rec of diskList) {
        if (rec.totalSize > 0) {
          descriptors.push({
            source: "disk",
            rec,
            start: rec.start,
            end: rec.end,
            totalSize: rec.totalSize,
          });
        }
      }
    }
  }
  if (descriptors.length === 0) return null;

  descriptors.sort((a, b) => a.start - b.start || b.end - a.end || (a.source === "ram" ? -1 : 1));

  const picked = [];
  let cursor = parsedRange.start;
  let totalSize = 0;
  let targetEnd = parsedRange.end;

  while (cursor <= targetEnd) {
    let best = null;
    for (const desc of descriptors) {
      if (desc.start > cursor) break;
      if (desc.end < cursor) continue;
      if (totalSize > 0 && desc.totalSize !== totalSize) continue;
      if (!best || desc.end > best.end || (desc.end === best.end && desc.source === "ram" && best.source !== "ram")) {
        best = desc;
      }
    }
    if (!best) return null;
    if (totalSize === 0) {
      totalSize = best.totalSize;
      targetEnd = Math.min(parsedRange.end, totalSize - 1);
      if (targetEnd < parsedRange.start) return null;
      if (targetEnd - parsedRange.start + 1 > MAX_SINGLE_CHUNK_BYTES) return null;
    }
    picked.push(best);
    cursor = best.end + 1;
  }

  return picked.length > 0 ? { start: parsedRange.start, end: targetEnd, totalSize, parts: picked } : null;
}

function advancePastCachedMp4Prefix(canonicalKey, start, end) {
  let cursor = start;
  let knownTotal = 0;
  while (cursor <= end) {
    const ramHit = findCoveringRamMp4Chunk(canonicalKey, { kind: "open", start: cursor });
    const diskHit = findCoveringDiskMp4Record(canonicalKey, { kind: "open", start: cursor });
    let bestEnd = -1;
    let bestTotal = 0;
    if (ramHit && ramHit.end > bestEnd) {
      bestEnd = ramHit.end;
      bestTotal = ramHit.totalSize;
    }
    if (diskHit && diskHit.end > bestEnd) {
      bestEnd = diskHit.end;
      bestTotal = diskHit.totalSize;
    }
    if (bestEnd < cursor) break;
    if (bestTotal > 0) knownTotal = bestTotal;
    cursor = bestEnd + 1;
  }
  return { nextStart: cursor, totalSize: knownTotal };
}

function hasMp4ByteRangeCached(canonicalKey, start, end) {
  const { nextStart, totalSize } = advancePastCachedMp4Prefix(canonicalKey, start, end);
  if (nextStart > end) {
    return { covered: true, totalSize };
  }
  return { covered: false, totalSize };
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
  if (entry.data.byteLength > MAX_SINGLE_CHUNK_BYTES || entry.data.byteLength > ramBudgetBytes) return;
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
  for (const [key, flight] of pendingHls) {
    if (key.startsWith(hlsPrefix)) {
      flight.controller.abort();
      pendingHls.delete(key);
    }
  }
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
  currentPlanKey = "";
  if (currentWarmAbort) {
    currentWarmAbort.abort();
    currentWarmAbort = null;
  }
}

async function clearAllCaches() {
  cacheEpoch += 1;
  for (const flight of pendingHls.values()) flight.controller.abort();
  pendingHls.clear();
  for (const controller of mp4Streams) controller.abort();
  mp4Streams.clear();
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
  pinnedPrevKeys.clear();
  pinnedPrevHlsPrefixes.clear();
  pinnedNextKey = "";
  pinnedNextHlsPrefix = "";
  pinnedUpcomingKeys.clear();
  pinnedUpcomingHlsPrefixes.clear();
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
  const epoch = cacheEpoch;
  await ensureDiskIndex();
  const rec = diskHlsIndex.get(pathname);
  if (!rec) return null;
  try {
    const cache = await caches.open(DISK_PREFETCH_CACHE_NAME);
    const resp = await cache.match(rec.cacheUrl);
    if (epoch !== cacheEpoch) return null;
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
    if (epoch !== cacheEpoch || buf.byteLength === 0) return null;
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
  const epoch = cacheEpoch;
  try {
    const cache = await caches.open(DISK_PREFETCH_CACHE_NAME);
    const resp = await cache.match(rec.cacheUrl);
    if (epoch !== cacheEpoch) return null;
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
    if (epoch !== cacheEpoch || buf.byteLength !== rec.end - rec.start + 1) return null;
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

// The player, startup warmup and swipe queue can request the same immutable
// object in one frame. Give each player a streaming branch and cache only once.
function joinHlsFetch(path, input, signal) {
  let flight = pendingHls.get(path);
  if (!flight || flight.controller.signal.aborted) {
    const epoch = cacheEpoch;
    const controller = new AbortController();
    const response = fetch(input, { signal: controller.signal });
    flight = { controller, response, users: 0, startedAt: Date.now() };
    pendingHls.set(path, flight);
    flight.done = response.then(async (resp) => {
      if (epoch !== cacheEpoch || controller.signal.aborted) return null;
      if (resp.status === 401) {
        pendingHls.delete(path);
        void clearAllCaches();
        return null;
      }
      const size = Number(resp.headers.get("Content-Length") || 0);
      if (resp.status !== 200 || resp.type === "opaque" || size > MAX_SINGLE_CHUNK_BYTES) return null;
      const data = new Uint8Array(await resp.clone().arrayBuffer());
      if (epoch !== cacheEpoch || controller.signal.aborted || !data.length ||
          data.length > MAX_SINGLE_CHUNK_BYTES || (size > 0 && data.length !== size)) return null;
      const entry = {
        data,
        contentType: resp.headers.get("Content-Type") || "application/octet-stream",
        etag: resp.headers.get("ETag") || "",
      };
      putRamHls(path, entry);
      await putDiskHls(path, entry, epoch);
      return entry;
    }).catch(() => null).finally(() => {
      if (pendingHls.get(path) === flight) pendingHls.delete(path);
      // Release the original branch after all streaming consumers took clones.
      void response.then((resp) => resp.body?.cancel()).catch(() => {});
    });
  }
  flight.users++;
  const leave = () => {
    if (--flight.users !== 0 || pendingHls.get(path) !== flight) return;
    // Keep the opening triplet during the +1 to active handoff. Further
    // previews may be dropped when a new gesture changes the window.
    if (diskBudgetBytes &&
        (path.endsWith(".m3u8") || path.endsWith("_seg_0000.ts")) &&
        (getEvictionTier("hls", path, getActiveHlsPrefix()) >= 2 ||
          (pinnedNextHlsPrefix === getActiveHlsPrefix() &&
            matchesAnyPrefix(path, pinnedUpcomingHlsPrefixes)))) return;
    flight.controller.abort();
  };
  if (signal.aborted) leave();
  else signal.addEventListener("abort", leave, { once: true });
  void flight.done.then(() => signal.removeEventListener("abort", leave));
  return flight;
}

async function fetchHlsObjectToCache(urlStr, signal) {
  const parsed = new URL(urlStr, self.location.origin);
  const path = parsed.pathname;
  if (parsed.origin !== self.location.origin || !MEDIA_HLS_PATH_RE.test(path)) return null;
  const hit = getRamHls(path) || await readDiskHlsEntry(path);
  if (hit || signal.aborted) return hit;
  return joinHlsFetch(path, parsed.href, signal).done;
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

async function warmHlsWindow(hlsMasterUrl, tier, fromSec, toSec, controller, isStillAllowed, parallel = false) {
  if (toSec <= fromSec) return { reachedEnd: false, totalDurationSec: 0 };
  // server/abr.ts guarantees tier 540p and segment 0000 for every versioned
  // warehouse rendition. Overlap the two tiny playlists with the first segment.
  // Playback still parses both playlists and retries missing objects normally.
  if (parallel && tier === "540p" && fromSec === 0 && toSec <= DEFAULT_HLS_SEG_SEC) {
    const master = new URL(hlsMasterUrl, self.location.origin);
    if (master.origin === self.location.origin && MEDIA_HLS_PATH_RE.test(master.pathname) &&
        /\/hls\/[a-f0-9]{12}\/master\.m3u8$/.test(master.pathname)) {
      await Promise.all([
        fetchHlsObjectToCache(master.href, controller.signal),
        fetchHlsObjectToCache(new URL("v540p.m3u8", master).href, controller.signal),
        fetchHlsObjectToCache(new URL("v540p_seg_0000.ts", master).href, controller.signal),
      ]);
      return { reachedEnd: false, totalDurationSec: 0 };
    }
  }
  const masterEntry = await fetchHlsObjectToCache(hlsMasterUrl, controller.signal);
  if (!masterEntry || !isStillAllowed()) return { reachedEnd: true, totalDurationSec: 0 };

  const decoder = new TextDecoder();
  const variants = parseMasterVariants(decoder.decode(masterEntry.data));
  const selected = selectVariantForTier(variants, tier);
  if (!selected) return { reachedEnd: true, totalDurationSec: 0 };

  const variantUrl = new URL(selected.uri, new URL(hlsMasterUrl, self.location.origin)).href;
  const variantEntry = await fetchHlsObjectToCache(variantUrl, controller.signal);
  if (!variantEntry || !isStillAllowed()) return { reachedEnd: true, totalDurationSec: 0 };

  const { segments, totalDurationSec } = parseVariantSegments(decoder.decode(variantEntry.data));
  const previewOnly = fromSec === 0 && toSec <= DEFAULT_HLS_SEG_SEC;
  if (segments.length === 0) return { reachedEnd: true, totalDurationSec: 0 };

  for (const seg of segments) {
    if (!isStillAllowed()) return { reachedEnd: false, totalDurationSec };
    if (seg.startSec + seg.durationSec <= fromSec) continue;
    // Encoders can round the first segment to e.g. 1.96s. A preview
    // should never fetch another whole segment to cover that small gap.
    if (seg.startSec >= toSec || (previewOnly && seg !== segments[0])) break;
    const segUrl = new URL(seg.uri, variantUrl).href;
    const segPath = new URL(segUrl).pathname;
    if (ramHlsCache.has(segPath) || diskHlsIndex.has(segPath)) {
      continue;
    }
    await fetchHlsObjectToCache(segUrl, controller.signal);
  }

  return {
    reachedEnd: toSec >= totalDurationSec - 0.05,
    totalDurationSec,
  };
}

async function warmMp4RangeChunk(canonicalKey, start, end, knownSizeBytes, controller, isStillAllowed) {
  const myEpoch = cacheEpoch;
  await ensureDiskIndex();
  const clampedEnd = knownSizeBytes > 0 ? Math.min(knownSizeBytes - 1, end) : end;
  if (clampedEnd < start) return { totalSize: knownSizeBytes, reachedEnd: true };
  if (clampedEnd - start + 1 > MAX_SINGLE_CHUNK_BYTES) {
    return { totalSize: knownSizeBytes, reachedEnd: false };
  }

  const prefix = advancePastCachedMp4Prefix(canonicalKey, start, clampedEnd);
  const effectiveTotal = prefix.totalSize || knownSizeBytes;
  const effectiveEnd = effectiveTotal > 0 ? Math.min(clampedEnd, effectiveTotal - 1) : clampedEnd;
  if (prefix.nextStart > effectiveEnd || (effectiveTotal > 0 && prefix.nextStart >= effectiveTotal)) {
    return { totalSize: effectiveTotal, reachedEnd: effectiveTotal > 0 && effectiveEnd >= effectiveTotal - 1 };
  }
  const fetchStart = prefix.nextStart;

  try {
    const resp = await fetch(canonicalKey, {
      method: "GET",
      credentials: "same-origin",
      cache: "default",
      headers: { Range: `bytes=${fetchStart}-${effectiveEnd}` },
      signal: controller.signal,
    });

    if (resp.status === 401) {
      if (myEpoch === cacheEpoch) void clearAllCaches();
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
      (resp.status === 206 && (!cr || cr.start !== fetchStart)) ||
      (resp.status === 200 && (fetchStart !== 0 || totalSize > MAX_SINGLE_CHUNK_BYTES))
    ) {
      if (resp.body) void resp.body.cancel().catch(() => {});
      return { totalSize, reachedEnd: true };
    }

    const buf = new Uint8Array(await resp.arrayBuffer());
    if (!isStillAllowed() || myEpoch !== cacheEpoch) return { totalSize, reachedEnd: false };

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
      await putDiskMp4Chunk(chunk, myEpoch);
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
      await warmHlsWindow(item.hlsUrl, tier, 0, targetSec, controller, isAllowed, item.parallel);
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
 * Progressive multi-wave warmup:
 *  - Wave 1: short previews for upcoming videos (+ active continuation when hidden).
 *  - Wave 2: deepen active playback if requested by the planner.
 *  - Wave 3..N: continuous round-robin deepening across the window until every video reaches
 *    EOF (100% cached for short clips) or its per-video cap.
 */
async function runProgressiveWarmQueue(plan, serial) {
  await ensureDiskIndex();
  if (serial !== warmSerial || !plan || !Array.isArray(plan.items) || plan.items.length === 0) return;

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
        isWave1 && plan.mode === "foreground" && (st.rankOffset === 1 || (plan.rapid && st.rankOffset === 2)),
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
    // Overlap the two short openings while the active clip can play.
    if (plan.rapid && plan.mode === "foreground" && states.length === 2 &&
        states.every((st, i) => st.kind === "hls" && st.rankOffset === i + 1)) {
      await Promise.allSettled(states.map((st) => advanceItemTo(st, DEFAULT_HLS_SEG_SEC, true)));
      return;
    }
    // WAVE 1: Short previews across the entire 5-video window (and active when hidden)
    for (const st of states) {
      if (!isAllowed()) return;
      if (plan.mode === "foreground" && st.rankOffset === 0) {
        // Active is already streaming on DOM (+ write-through); warm +1..+5 heads first,
        // then deepen active from startSec in Wave 2 (skipping already-cached segments).
        continue;
      }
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

    // WAVE 2: Continue pinned items only when the plan allows more than the opening range.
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

function shouldWriteThroughMp4Range(parsedRange) {
  if (diskBudgetBytes <= 0 || !parsedRange) return false;
  if (parsedRange.kind === "explicit") {
    const requestedLen = parsedRange.end - parsedRange.start + 1;
    if (requestedLen < MIN_WRITE_THROUGH_MP4_BYTES) return false;
    if (requestedLen > MAX_SINGLE_CHUNK_BYTES) return false;
  }
  return true;
}

function attachCloneAbortGuard(req, clone) {
  const signal = req?.signal;
  if (!signal) return () => {};
  const onAbort = () => {
    if (clone.body) void clone.body.cancel().catch(() => {});
  };
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => {
    signal.removeEventListener("abort", onAbort);
  };
}

function build206FromBytes(bytes, start, end, totalSize, contentType, etag, accelTag) {
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Content-Type": contentType || "video/mp4",
    "Content-Range": `bytes ${start}-${end}/${totalSize}`,
    "Content-Length": String(bytes.byteLength),
    "X-Media-Size": String(totalSize),
    "X-Rub-Accel": `${SW_VERSION}:${accelTag}`,
  });
  if (etag) headers.set("ETag", etag);
  return new Response(bytes, { status: 206, headers });
}

function build206FromRamSpan(span) {
  const out = new Uint8Array(span.end - span.start + 1);
  let cursor = span.start;
  let contentType = "video/mp4";
  let etag = "";
  for (const part of span.parts) {
    if (part.source !== "ram" || !part.chunk) return null;
    const chunk = part.chunk;
    const copyStart = cursor;
    const copyEnd = Math.min(span.end, chunk.end);
    if (copyEnd < copyStart) continue;
    const relStart = copyStart - chunk.start;
    const relEnd = copyEnd - chunk.start + 1;
    if (relStart < 0 || relEnd > chunk.data.byteLength) return null;
    out.set(chunk.data.subarray(relStart, relEnd), copyStart - span.start);
    if (chunk.contentType) contentType = chunk.contentType;
    if (chunk.etag && !etag) etag = chunk.etag;
    if (part.ramKey && ramMp4Chunks.has(part.ramKey)) {
      ramMp4Chunks.delete(part.ramKey);
      ramMp4Chunks.set(part.ramKey, chunk);
    }
    cursor = copyEnd + 1;
  }
  if (cursor <= span.end) return null;
  return build206FromBytes(out, span.start, span.end, span.totalSize, contentType, etag, "span-hit");
}

async function readMp4SpanResponse(canonicalKey, span) {
  const out = new Uint8Array(span.end - span.start + 1);
  let cursor = span.start;
  let contentType = "video/mp4";
  let etag = "";
  for (const part of span.parts) {
    let chunk = part.source === "ram" ? part.chunk : null;
    if (!chunk && part.rec) {
      chunk = await readDiskMp4Chunk(canonicalKey, part.rec);
    }
    if (!chunk) return null;
    const copyStart = cursor;
    const copyEnd = Math.min(span.end, chunk.end);
    if (copyEnd < copyStart) continue;
    const relStart = copyStart - chunk.start;
    const relEnd = copyEnd - chunk.start + 1;
    if (relStart < 0 || relEnd > chunk.data.byteLength) return null;
    out.set(chunk.data.subarray(relStart, relEnd), copyStart - span.start);
    if (chunk.contentType) contentType = chunk.contentType;
    if (chunk.etag && !etag) etag = chunk.etag;
    cursor = copyEnd + 1;
  }
  if (cursor <= span.end) return null;
  return build206FromBytes(out, span.start, span.end, span.totalSize, contentType, etag, "span-hit");
}

async function fetchAndCacheHls(req, pathname, event) {
  const hit = getRamHls(pathname);
  if (hit) return buildHlsResponse(hit, "hls-hit");
  const flight = joinHlsFetch(pathname, req, req.signal);
  extendMessageLifetime(event, flight.done);
  const joinedMs = Date.now() - flight.startedAt;
  const response = (await flight.response).clone();
  // An XHR joining a prefetch only times the remaining bytes. Carry the
  // missing elapsed time on this branch only, never on RAM or disk hits.
  if (joinedMs > 0 && response.status === 200 && pathname.endsWith(".ts")) {
    const headers = new Headers(response.headers);
    headers.set("X-Rub-Join-Ms", String(joinedMs));
    return new Response(response.body, { headers });
  }
  return response;
}

async function fetchAndCacheMp4(req, canonicalKey, parsedRange, event) {
  const myEpoch = cacheEpoch;
  const resp = await fetch(req);
  if (resp.status === 401) {
    if (myEpoch === cacheEpoch) void clearAllCaches();
    return resp;
  }
  if (
    !shouldWriteThroughMp4Range(parsedRange) ||
    resp.type === "opaque" ||
    myEpoch !== cacheEpoch ||
    (resp.status !== 206 && resp.status !== 200)
  ) {
    return resp;
  }
  const cr = parseContentRangeHeader(resp.headers.get("Content-Range"));
  if (resp.status === 206 && !cr) return resp;
  const xSize = Number(resp.headers.get("X-Media-Size") || "0");
  const cl = Number(resp.headers.get("Content-Length") || "0");
  const totalSize = cr ? cr.total : xSize > 0 ? xSize : cl;
  if (!(totalSize > 0)) return resp;
  const actualStart = resp.status === 206 && cr ? cr.start : 0;
  const actualEnd = resp.status === 206 && cr ? cr.end : totalSize - 1;
  if (actualEnd < actualStart) return resp;
  const expectedLen = actualEnd - actualStart + 1;
  if (expectedLen > MAX_SINGLE_CHUNK_BYTES || expectedLen > diskBudgetBytes) return resp;
  if (cl > 0 && cl !== expectedLen) return resp;
  if (expectedLen < MIN_WRITE_THROUGH_MP4_BYTES && actualEnd < totalSize - 1) return resp;
  if (hasMp4ByteRangeCached(canonicalKey, actualStart, actualEnd).covered) return resp;

  try {
    const clone = resp.clone();
    const detachAbort = attachCloneAbortGuard(req, clone);
    const contentType = resp.headers.get("Content-Type") || "video/mp4";
    const etag = resp.headers.get("ETag") || "";
    const writePromise = clone
      .arrayBuffer()
      .then(async (ab) => {
        if (req?.signal?.aborted || myEpoch !== cacheEpoch || diskBudgetBytes <= 0) return;
        const buf = new Uint8Array(ab);
        if (buf.byteLength !== expectedLen) return;
        if (hasMp4ByteRangeCached(canonicalKey, actualStart, actualEnd).covered) return;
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
        await putDiskMp4Chunk(chunk, myEpoch);
      })
      .catch(() => {})
      .finally(detachAbort);
    extendMessageLifetime(event, writePromise);
  } catch {
    // Ignore clone failures and still serve original network response
  }
  return resp;
}

async function serveNativeHlsRange(req, path) {
  const epoch = cacheEpoch;
  let entry = getRamHls(path) || await readDiskHlsEntry(path);
  if (!entry) entry = getRamHls(path) || await pendingHls.get(path)?.done;
  if (epoch !== cacheEpoch || req.signal.aborted) return Response.error();
  if (!entry) return fetch(req);
  const size = entry.data.byteLength;
  return build206FromBytes(entry.data, 0, size - 1, size, entry.contentType, entry.etag, "hls-range-hit");
}

async function serveDiskOrNetworkHls(req, pathname, event) {
  const epoch = cacheEpoch;
  const diskHit = await readDiskHlsEntry(pathname);
  if (epoch !== cacheEpoch) return Response.error();
  if (diskHit) {
    return buildHlsResponse(diskHit, "disk-hls-hit");
  }
  if (diskBudgetBytes <= 0) return fetch(req);
  return fetchAndCacheHls(req, pathname, event);
}

// WebKit often asks for bytes=0-(fileSize-1) after probing 0-1. Returning
// only the cached prefix would truncate an explicit range. Stream it first,
// then fetch just the gaps, validating every piece against the media version.
async function streamMp4Prefix(req, key, range) {
  const version = key.match(/\/video\?v=([a-f0-9]{12})$/)?.[1];
  if (!version || !diskBudgetBytes || range.kind !== "explicit" ||
      typeof ReadableStream === "undefined") return null;
  const epoch = cacheEpoch;
  const findChunk = async (start) => {
    const query = { kind: "open", start };
    const chunk = findCoveringRamMp4Chunk(key, query);
    if (chunk) return chunk;
    const rec = findCoveringDiskMp4Record(key, query);
    return rec ? readDiskMp4Chunk(key, rec) : null;
  };
  const first = await findChunk(range.start);
  if (!first || epoch !== cacheEpoch) return null;
  const total = first.totalSize;
  const end = Math.min(range.end, total - 1);
  const matchesVersion = (tag) => /^"[a-f0-9]{24}"$/.test(tag) && tag.slice(1, 13) === version;
  // Native imports have no ETag and were checked against the version by Swift.
  if ((first.etag && !matchesVersion(first.etag)) || first.end >= end) return null;
  let cursor = range.start;
  let validator = first.etag;
  const controller = new AbortController();
  mp4Streams.add(controller);
  const cancel = () => {
    mp4Streams.delete(controller);
    req.signal.removeEventListener("abort", cancel);
    controller.abort();
  };
  req.signal.addEventListener("abort", cancel, { once: true });
  const check = () => {
    if (epoch !== cacheEpoch || req.signal.aborted || controller.signal.aborted) {
      throw new Error("Media request cancelled");
    }
  };
  let reader;
  let remaining = 0;
  let block;
  let filled = 0;
  const stream = new ReadableStream({
    async pull(sink) {
      try {
        check();
        const chunk = reader ? null : cursor === range.start ? first : await findChunk(cursor);
        check();
        if (chunk) {
          if (chunk.totalSize !== total || (chunk.etag && (!matchesVersion(chunk.etag) ||
              (validator && chunk.etag !== validator)))) throw new Error("Stale cached media");
          validator ||= chunk.etag;
          const next = Math.min(end, chunk.end) + 1;
          const bytes = chunk.data.slice(cursor - chunk.start, next - chunk.start);
          if (bytes.length !== next - cursor) throw new Error("Invalid cached range");
          sink.enqueue(bytes);
          cursor = next;
        } else {
          if (!reader) {
            // One request per gap. Forward bytes as they arrive and persist
            // small blocks so slow links don't stall waiting for a full range.
            let last = end;
            for (const rec of diskMp4Index.get(key) ?? []) {
              if (rec.start > cursor) last = Math.min(last, rec.start - 1);
            }
            for (const id of ramMp4ByCanonical.get(key) ?? []) {
              const rec = ramMp4Chunks.get(id);
              if (rec?.start > cursor) last = Math.min(last, rec.start - 1);
            }
            // WebKit strips Range when reconstructing a no-cors media Request.
            const resp = await fetch(req.url, {
              mode: "same-origin",
              credentials: "same-origin",
              headers: { Range: "bytes=" + cursor + "-" + last },
              signal: controller.signal,
            });
            check();
            if (resp.status === 401) void clearAllCaches();
            const tag = resp.headers.get("ETag");
            const cr = parseContentRangeHeader(resp.headers.get("Content-Range"));
            remaining = last - cursor + 1;
            if (resp.status !== 206 || !matchesVersion(tag) || (validator && tag !== validator) ||
                !cr || cr.start !== cursor || cr.end !== last || cr.total !== total ||
                Number(resp.headers.get("Content-Length")) !== remaining || !resp.body) {
              throw new Error("Unexpected media range");
            }
            validator = tag;
            reader = resp.body.getReader();
          }
          const { done, value } = await reader.read();
          check();
          if (done || !value || value.length > remaining) throw new Error("Incomplete media range");
          sink.enqueue(value);
          let offset = 0;
          while (offset < value.length) {
            block ??= new Uint8Array(Math.min(remaining, 1024 * 1024));
            const length = Math.min(block.length - filled, value.length - offset);
            block.set(value.subarray(offset, offset + length), filled);
            offset += length;
            cursor += length;
            remaining -= length;
            filled += length;
            if (filled === block.length) {
              const part = { canonicalKey: key, start: cursor - filled, end: cursor - 1, totalSize: total,
                data: block, contentType: first.contentType, etag: validator };
              putRamMp4Chunk(part);
              await putDiskMp4Chunk(part, epoch);
              check();
              block = null;
              filled = 0;
            }
          }
          if (remaining === 0) {
            reader.releaseLock();
            reader = null;
          }
        }
        if (cursor > end) {
          mp4Streams.delete(controller);
          req.signal.removeEventListener("abort", cancel);
          sink.close();
        }
      } catch (err) {
        cancel();
        sink.error(err);
      }
    },
    cancel,
  });
  const headers = new Headers({
    "Content-Type": first.contentType || "video/mp4",
    "Accept-Ranges": "bytes",
    "Content-Length": String(end - range.start + 1),
    "Content-Range": "bytes " + range.start + "-" + end + "/" + total,
    "X-Media-Size": String(total),
    "X-Rub-Accel": SW_VERSION + ":prefix-stream",
    "Cache-Control": "private, no-store",
  });
  if (validator) headers.set("ETag", validator);
  return new Response(stream, { status: 206, headers });
}

async function serveDiskOrNetworkMp4(req, canonicalKey, parsedRange, event, knownRec = null, knownSpan = null) {
  const epoch = cacheEpoch;
  await ensureDiskIndex();
  if (epoch !== cacheEpoch) return Response.error();
  const rec = knownRec ?? findCoveringDiskMp4Record(canonicalKey, parsedRange);
  if (rec) {
    const chunk = await readDiskMp4Chunk(canonicalKey, rec);
    if (epoch !== cacheEpoch) return Response.error();
    if (chunk) {
      const resp = build206FromChunk(chunk, parsedRange, "disk-chunk-hit");
      if (resp) return resp;
    }
  }
  if (parsedRange.kind === "explicit") {
    const span = knownSpan ?? findCoveringMp4Span(canonicalKey, parsedRange, false);
    if (span) {
      const spanResp = await readMp4SpanResponse(canonicalKey, span);
      if (epoch !== cacheEpoch) return Response.error();
      if (spanResp) return spanResp;
    }
  }
  const streamed = await streamMp4Prefix(req, canonicalKey, parsedRange);
  if (epoch !== cacheEpoch) return Response.error();
  if (streamed) return streamed;
  return fetchAndCacheMp4(req, canonicalKey, parsedRange, event);
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;

  let parsed;
  try {
    parsed = new URL(req.url);
  } catch {
    return;
  }
  if (parsed.origin !== self.location.origin) return;
  if (parsed.searchParams.get("sw") === "0" || req.headers.has("Authorization") ||
      req.headers.has("X-Rub-Token") || req.headers.has("If-Range") ||
      req.headers.has("If-None-Match") || req.headers.has("If-Match") ||
      req.headers.has("If-Modified-Since") || req.headers.has("If-Unmodified-Since") ||
      req.credentials === "omit") return;

  // HLS manifests & segments: RAM (<1ms) -> Disk Cache API (~2-5ms) -> write-through on miss
  if (MEDIA_HLS_PATH_RE.test(parsed.pathname)) {
    const range = req.headers.get("Range");
    if (range) {
      // Native players often request the whole object with bytes=0-.
      // Only synthesize 206 from a complete object, preserving true seeks.
      if (
        /^bytes=0-$/i.test(range) && /\/hls\/[a-f0-9]{12}\//.test(parsed.pathname) &&
        (ramHlsCache.has(parsed.pathname) || diskHlsIndex.has(parsed.pathname) ||
          !diskIndexLoaded || pendingHls.has(parsed.pathname))
      ) {
        event.respondWith(serveNativeHlsRange(req, parsed.pathname));
      }
      return;
    }
    const hlsHit = getRamHls(parsed.pathname);
    if (hlsHit) {
      event.respondWith(buildHlsResponse(hlsHit, "hls-hit"));
      return;
    }
    if (diskIndexLoaded) {
      if (diskHlsIndex.has(parsed.pathname)) {
        event.respondWith(serveDiskOrNetworkHls(req, parsed.pathname, event));
        return;
      }
      if (diskBudgetBytes <= 0) return;
      event.respondWith(fetchAndCacheHls(req, parsed.pathname, event));
      return;
    }
    // Cold SW wake before disk index finished hydrating: check disk once so return-from-sleep hits SSD!
    event.respondWith(serveDiskOrNetworkHls(req, parsed.pathname, event));
    return;
  }

  // MP4 / audio range requests: RAM (<1ms) -> Disk / stitched span (~2-5ms) -> bounded write-through on miss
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

    if (parsedRange.kind === "explicit") {
      const ramSpan = findCoveringMp4Span(canonicalKey, parsedRange, true);
      if (ramSpan) {
        const resp = build206FromRamSpan(ramSpan);
        if (resp) {
          event.respondWith(resp);
          return;
        }
      }
    }

    if (diskIndexLoaded) {
      const diskRec = findCoveringDiskMp4Record(canonicalKey, parsedRange);
      if (diskRec) {
        event.respondWith(serveDiskOrNetworkMp4(req, canonicalKey, parsedRange, event, diskRec));
        return;
      }
      if (parsedRange.kind === "explicit") {
        const span = findCoveringMp4Span(canonicalKey, parsedRange, false);
        if (span) {
          event.respondWith(serveDiskOrNetworkMp4(req, canonicalKey, parsedRange, event, null, span));
          return;
        }
      }
      if (parsedRange.kind === "explicit" && /\/video\?v=[a-f0-9]{12}$/.test(canonicalKey)) {
        const start = { kind: "open", start: parsedRange.start };
        if (findCoveringRamMp4Chunk(canonicalKey, start) || findCoveringDiskMp4Record(canonicalKey, start)) {
          event.respondWith(serveDiskOrNetworkMp4(req, canonicalKey, parsedRange, event));
          return;
        }
      }
      if (!shouldWriteThroughMp4Range(parsedRange)) return;
      event.respondWith(fetchAndCacheMp4(req, canonicalKey, parsedRange, event));
      return;
    }

    event.respondWith(serveDiskOrNetworkMp4(req, canonicalKey, parsedRange, event, null));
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

// iOS asks while the page is still visible. Resolve missing objects without
// starting any network requests here. URLSession can then run while JS sleeps.
async function nativeMediaJobs(plan) {
  await ensureDiskIndex();
  if (!diskBudgetBytes || !Array.isArray(plan?.items)) return [];
  const jobs = [];
  for (const item of plan.items.slice(0, 6)) {
    const active = item.rankOffset === 0;
    const limit = active ? 12 : 1;
    if (item.kind === "hls") {
      const master = canonicalizeMediaUrl(item.hlsUrl)?.split("?")[0];
      if (!master || !MEDIA_HLS_PATH_RE.test(master) || !/\/hls\/[a-f0-9]{12}\/master\.m3u8$/.test(master)) continue;
      const base = master.slice(0, -"master.m3u8".length);
      const decoder = new TextDecoder();
      const cached = getRamHls(master) || await readDiskHlsEntry(master);
      const tier = normalizeHlsTier(active ? item.deepTier : item.startupTier);
      const variant = cached ? selectVariantForTier(parseMasterVariants(decoder.decode(cached.data)), tier) : null;
      const leaf = variant?.uri ?? `v${tier}.m3u8`;
      if (!/^v(540|1080|1440)p\.m3u8$/.test(leaf)) continue;
      const playlist = getRamHls(base + leaf) || await readDiskHlsEntry(base + leaf);
      const segments = playlist ? parseVariantSegments(decoder.decode(playlist.data)).segments : null;
      // The warehouse encoder uses two-second segments starting at 0000.
      const first = Math.floor(item.startSec / DEFAULT_HLS_SEG_SEC);
      const last = Math.min(10000, Math.ceil(item.maxSec / DEFAULT_HLS_SEG_SEC));
      if (!Number.isFinite(first) || first < 0 || !Number.isFinite(last)) continue;
      let count = 0;
      for (let i = first; i < last && count < limit; i++) {
        if (segments && i >= segments.length) break;
        const segment = segments?.[i]?.uri ?? leaf.replace(".m3u8", `_seg_${String(i).padStart(4, "0")}.ts`);
        if (!/^v(540|1080|1440)p_seg_\d{4}\.ts$/.test(segment)) break;
        const path = base + segment;
        if (!diskHlsIndex.has(path) && !ramHlsCache.has(path)) {
          jobs.push({ path, start: 0, end: 0, total: 0 });
          count++;
        }
        if (!active) break;
      }
    } else if (item.kind === "mp4") {
      const path = canonicalizeMediaUrl(item.url);
      if (!path || !/\/video\?v=[a-f0-9]{12}$/.test(path)) continue;
      const total = item.sizeBytes;
      const last = Math.min(total, item.maxBytes) - 1;
      let cursor = item.startByte;
      if (![total, last, cursor].every(Number.isSafeInteger) || cursor < 0) continue;
      for (let n = 0; n < limit && cursor <= last; n++) {
        const { nextStart: start } = advancePastCachedMp4Prefix(path, cursor, last);
        if (start > last) break;
        const end = Math.min(last, start + 1024 * 1024 - 1);
        jobs.push({ path, start, end, total });
        cursor = end + 1;
      }
    }
  }
  return jobs.slice(0, 18);
}

async function importNativeMedia(job) {
  const epoch = cacheEpoch;
  const { path, start, end, total, data } = job ?? {};
  if (!diskBudgetBytes || typeof path !== "string" || canonicalizeMediaUrl(path) !== path ||
      !(data instanceof Uint8Array) || !data.length || data.length > MAX_SINGLE_CHUNK_BYTES) return false;
  await ensureDiskIndex();
  if (epoch !== cacheEpoch) return false;
  if (MEDIA_HLS_PATH_RE.test(path) && /\/hls\/[a-f0-9]{12}\/v\d+p_seg_\d{4}\.ts$/.test(path)) {
    const entry = { data, contentType: "video/mp2t", etag: "" };
    putRamHls(path, entry);
    await putDiskHls(path, entry, epoch);
  } else if (MEDIA_RANGE_PATH_RE.test(path.split("?")[0]) && /\/video\?v=[a-f0-9]{12}$/.test(path) &&
      [start, end, total].every(Number.isSafeInteger) && start >= 0 && end < total &&
      end - start + 1 === data.length && data.length <= 1024 * 1024) {
    const chunk = { canonicalKey: path, start, end, totalSize: total, data, contentType: "video/mp4", etag: "" };
    putRamMp4Chunk(chunk);
    await putDiskMp4Chunk(chunk, epoch);
  } else return false;
  return epoch === cacheEpoch;
}

self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if ((msg.type === "PLAN_IOS_MEDIA" || msg.type === "IMPORT_IOS_MEDIA") && event.ports?.[0]) {
    const work = msg.type === "PLAN_IOS_MEDIA" ? nativeMediaJobs(msg.plan) : importNativeMedia(msg.job);
    extendMessageLifetime(event, work.catch(() => null).then((value) => event.ports[0].postMessage(value)));
    return;
  }

  if (msg.type === "CONFIGURE_BUDGET") {
    if (Number(msg.ramBudgetBytes) >= 4 * 1024 * 1024) {
      ramBudgetBytes = Math.min(64 * 1024 * 1024, Number(msg.ramBudgetBytes));
      evictRamToBudget(0);
    }
    if (Number(msg.diskBudgetBytes) >= 0) {
      diskBudgetBytes = Math.min(960 * 1024 * 1024, Number(msg.diskBudgetBytes));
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

  if (msg.type === "SET_CACHE_WINDOW") {
    updatePinnedCacheWindow(msg.previousUrls, msg.upcomingUrls);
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
    const key = JSON.stringify(msg.plan);
    if (currentPlanKey === key) return;
    cancelWarmQueue();
    currentPlanKey = key;
    const mySerial = warmSerial;
    extendMessageLifetime(event, runProgressiveWarmQueue(msg.plan, mySerial).finally(() => {
      if (mySerial === warmSerial) currentPlanKey = "";
    }));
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
      pinnedPrevCount: pinnedPrevKeys.size + Math.max(0, pinnedPrevHlsPrefixes.size - pinnedPrevKeys.size),
      pinnedUpcomingCount:
        (pinnedNextKey || pinnedNextHlsPrefix ? 1 : 0) +
        Math.max(pinnedUpcomingKeys.size, pinnedUpcomingHlsPrefixes.size),
    });
    return;
  }

  if (msg.type === "CLEAR_MEDIA_CACHE") {
    extendMessageLifetime(event, clearAllCaches());
  }
});

// Hydrate key-only disk index immediately on SW startup/wake (0 cached body reads)
void ensureDiskIndex();
