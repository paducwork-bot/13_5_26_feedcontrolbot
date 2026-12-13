/* eslint-disable no-restricted-globals */
/**
 * Rub Warehouse Lightweight Head-Cache Service Worker (v7 — HLS + MP4 Sequential Head Warmup)
 *
 * Design principles (zero-lag, zero-ReadableStream):
 * 1. Ongoing video/audio streaming & cache misses are NEVER intercepted (`return;` -> Chrome/Safari's
 *    native C++ HTTP/2 media pipeline & hls.js stream straight from origin with zero JS/IPC overhead).
 * 2. Background sequential warmup (`WARM_HEAD_QUEUE`) downloads strictly ONE AT A TIME into a bounded
 *    24 MiB RAM LRU map:
 *    - For HLS-ready videos: warms `master.m3u8` + `v540p.m3u8` + `v540p_seg_0000.ts` (~220 KiB total!)
 *    - For direct MP4 videos: warms ONLY the first 3-5 seconds (`512 KiB .. 2 MiB`)
 *    and immediately aborts the moment the user swipes or the active video starts buffering.
 * 3. When the user swipes to a pre-warmed slide, the initial HLS manifest + first 2s segment (or MP4
 *    head range) returns synchronously from RAM in <1ms; all subsequent segments/ranges bypass this SW.
 * 4. Static poster/slide images are cached in `rub-static-media-v1`; logout or HTTP 401 wipes everything.
 */

const SW_VERSION = "rub-media-sw-v8";
const STATIC_CACHE_NAME = "rub-static-media-v1";
const STATIC_CACHE_MAX_ENTRIES = 320;
const RAM_HEAD_BUDGET_BYTES = 24 * 1024 * 1024; // 24 MiB RAM LRU (zero disk writes for video!)
const MAX_SINGLE_HEAD_BYTES = 2.5 * 1024 * 1024; // Hard cap 2.5 MiB per pre-warmed MP4 head

const MEDIA_RANGE_PATH_RE =
  /^\/api\/v1\/media\/[^/]+\/[^/]+\/(?:video|audio|slides\/\d+\/video)$/;
const MEDIA_HLS_PATH_RE =
  /^\/api\/v1\/media\/[^/]+\/[^/]+\/hls\/(?:master\.m3u8|v(?:540p|1080p)\.m3u8|v(?:540p|1080p)_seg_\d{4}\.ts)$/;
const MEDIA_STATIC_PATH_RE =
  /^\/api\/v1\/media\/[^/]+\/[^/]+\/(?:poster(?:\.jpg)?|slides\/\d+\/image)$/;

/** @type {Map<string, { data: Uint8Array, totalSize: number, contentType: string, etag: string }>} */
const ramHeadCache = new Map();
let ramHeadBytes = 0;

/** @type {Map<string, { data: Uint8Array, contentType: string, etag: string }>} */
const ramHlsCache = new Map();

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
          .filter((name) => name.startsWith("rub-") && name !== STATIC_CACHE_NAME)
          .map((name) => caches.delete(name)),
      );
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

function evictRamToBudget(neededBytes) {
  while (ramHeadBytes + neededBytes > RAM_HEAD_BUDGET_BYTES && (ramHeadCache.size > 0 || ramHlsCache.size > 0)) {
    // Prefer evicting oldest MP4 head first (larger), then oldest HLS object
    let victimKey = undefined;
    for (const candidate of ramHeadCache.keys()) {
      if (candidate !== activeCanonicalKey) {
        victimKey = candidate;
        break;
      }
    }
    if (victimKey !== undefined) {
      const victim = ramHeadCache.get(victimKey);
      ramHeadCache.delete(victimKey);
      if (victim) ramHeadBytes = Math.max(0, ramHeadBytes - victim.data.byteLength);
      continue;
    }
    const oldestHls = ramHlsCache.keys().next().value;
    if (oldestHls !== undefined) {
      const victim = ramHlsCache.get(oldestHls);
      ramHlsCache.delete(oldestHls);
      if (victim) ramHeadBytes = Math.max(0, ramHeadBytes - victim.data.byteLength);
      continue;
    }
    break;
  }
}

function getRamHead(canonicalKey) {
  const entry = ramHeadCache.get(canonicalKey);
  if (!entry) return null;
  ramHeadCache.delete(canonicalKey);
  ramHeadCache.set(canonicalKey, entry);
  return entry;
}

function putRamHead(canonicalKey, entry) {
  if (!entry || !entry.data || entry.data.byteLength === 0 || !(entry.totalSize > 0)) return;
  if (entry.data.byteLength > MAX_SINGLE_HEAD_BYTES || entry.data.byteLength > entry.totalSize) return;

  const existing = ramHeadCache.get(canonicalKey);
  if (existing && existing.data.byteLength >= entry.data.byteLength) {
    ramHeadCache.delete(canonicalKey);
    ramHeadCache.set(canonicalKey, existing);
    return;
  }
  if (existing) {
    ramHeadBytes = Math.max(0, ramHeadBytes - existing.data.byteLength);
    ramHeadCache.delete(canonicalKey);
  }
  evictRamToBudget(entry.data.byteLength);
  ramHeadCache.set(canonicalKey, entry);
  ramHeadBytes += entry.data.byteLength;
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
  if (entry.data.byteLength > MAX_SINGLE_HEAD_BYTES) return;
  const existing = ramHlsCache.get(pathname);
  if (existing) {
    ramHeadBytes = Math.max(0, ramHeadBytes - existing.data.byteLength);
    ramHlsCache.delete(pathname);
  }
  evictRamToBudget(entry.data.byteLength);
  ramHlsCache.set(pathname, entry);
  ramHeadBytes += entry.data.byteLength;
}

function deleteRamMedia(canonicalKey) {
  const existing = ramHeadCache.get(canonicalKey);
  if (existing) {
    ramHeadBytes = Math.max(0, ramHeadBytes - existing.data.byteLength);
    ramHeadCache.delete(canonicalKey);
  }
  const basePath = canonicalKey.split("?")[0] || canonicalKey;
  const hlsPrefix = basePath.replace(/\/video$/, "/hls/");
  for (const key of Array.from(ramHlsCache.keys())) {
    if (key.startsWith(hlsPrefix)) {
      const hit = ramHlsCache.get(key);
      ramHlsCache.delete(key);
      if (hit) ramHeadBytes = Math.max(0, ramHeadBytes - hit.data.byteLength);
    }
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
  ramHeadCache.clear();
  ramHlsCache.clear();
  ramHeadBytes = 0;
  activeCanonicalKey = "";
  allowBackgroundWarm = false;
  await caches.delete(STATIC_CACHE_NAME).catch(() => {});
}

async function fetchHlsObjectToRam(urlStr, signal) {
  const parsed = new URL(urlStr, self.location.origin);
  const pathKey = parsed.pathname;
  if (ramHlsCache.has(pathKey)) {
    return ramHlsCache.get(pathKey);
  }
  const resp = await fetch(parsed.href, {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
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
  return entry;
}

function pickFirstPlaylistUri(m3u8Text) {
  for (const raw of m3u8Text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    return line;
  }
  return null;
}

async function warmSingleHlsHead(hlsMasterUrl, serial, immediateController = null) {
  const controller = immediateController ?? new AbortController();
  if (!immediateController) {
    currentWarmAbort = controller;
  }
  const stillAllowed = () =>
    immediateController
      ? !controller.signal.aborted
      : serial === warmSerial && allowBackgroundWarm && !controller.signal.aborted;
  try {
    const masterEntry = await fetchHlsObjectToRam(hlsMasterUrl, controller.signal);
    if (!masterEntry || !stillAllowed()) return;

    const decoder = new TextDecoder();
    const masterText = decoder.decode(masterEntry.data);
    const firstVariantRel = pickFirstPlaylistUri(masterText);
    if (!firstVariantRel) return;

    const variantUrl = new URL(firstVariantRel, new URL(hlsMasterUrl, self.location.origin)).href;
    const variantEntry = await fetchHlsObjectToRam(variantUrl, controller.signal);
    if (!variantEntry || !stillAllowed()) return;

    const variantText = decoder.decode(variantEntry.data);
    const firstSegRel = pickFirstPlaylistUri(variantText);
    if (!firstSegRel) return;

    const firstSegUrl = new URL(firstSegRel, variantUrl).href;
    await fetchHlsObjectToRam(firstSegUrl, controller.signal);
  } catch {
    // Aborted or transient failure — safely skip
  } finally {
    if (!immediateController && currentWarmAbort === controller) {
      currentWarmAbort = null;
    }
    if (immediateController && immediateWarmAbort === controller) {
      immediateWarmAbort = null;
    }
  }
}

async function warmSingleMp4Head(item, controller, isStillAllowed) {
  if (typeof item.url !== "string") return;
  const canonicalKey = canonicalizeMediaUrl(item.url);
  if (!canonicalKey) return;

  const sizeBytes = Number(item.sizeBytes) > 0 ? Number(item.sizeBytes) : 0;
  const rawTarget = Number(item.targetBytes) > 0 ? Number(item.targetBytes) : 1024 * 1024;
  const cappedTarget = Math.max(256 * 1024, Math.min(MAX_SINGLE_HEAD_BYTES, rawTarget));
  const effectiveTarget = sizeBytes > 0 ? Math.min(sizeBytes, cappedTarget) : cappedTarget;

  const existing = getRamHead(canonicalKey);
  if (existing && existing.data.byteLength >= effectiveTarget) {
    return;
  }

  try {
    const resp = await fetch(canonicalKey, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Range: `bytes=0-${effectiveTarget - 1}` },
      signal: controller.signal,
    });

    if (resp.status === 401) {
      void clearAllCaches();
      return;
    }
    if (resp.status !== 206 && resp.status !== 200) {
      if (resp.body) void resp.body.cancel().catch(() => {});
      return;
    }

    const cr = parseContentRangeHeader(resp.headers.get("Content-Range"));
    const xSize = Number(resp.headers.get("X-Media-Size") || "0");
    const cl = Number(resp.headers.get("Content-Length") || "0");
    const totalSize = cr ? cr.total : xSize > 0 ? xSize : cl;
    const contentType = resp.headers.get("Content-Type") || "video/mp4";
    const etag = resp.headers.get("ETag") || "";

    if (
      !(totalSize > 0) ||
      (resp.status === 206 && (!cr || cr.start !== 0)) ||
      (resp.status === 200 && totalSize > MAX_SINGLE_HEAD_BYTES)
    ) {
      if (resp.body) void resp.body.cancel().catch(() => {});
      return;
    }

    const buf = new Uint8Array(await resp.arrayBuffer());
    if (!isStillAllowed()) return;

    const expectedLen = resp.status === 206 && cr ? cr.end - cr.start + 1 : totalSize;
    if (buf.byteLength > 0 && buf.byteLength === expectedLen) {
      putRamHead(canonicalKey, {
        data: buf,
        totalSize,
        contentType,
        etag,
      });
    }
  } catch {
    // Aborted or transient failure — safely skip
  }
}

async function runImmediateHeadWarm(item) {
  if (!item || typeof item !== "object") return;
  cancelImmediateWarm();
  const controller = new AbortController();
  immediateWarmAbort = controller;

  if (item.kind === "hls" && typeof item.hlsUrl === "string") {
    const canonical = canonicalizeMediaUrl(item.hlsUrl);
    if (!canonical) return;
    immediateWarmBasePath = canonical.split("?")[0].replace(/\/hls\/[^/]+$/, "");
    await warmSingleHlsHead(item.hlsUrl, warmSerial, controller);
    return;
  }

  if (typeof item.url === "string") {
    const canonical = canonicalizeMediaUrl(item.url);
    if (!canonical) return;
    immediateWarmBasePath = canonical.split("?")[0].replace(/\/video$/, "");
    try {
      await warmSingleMp4Head(item, controller, () => !controller.signal.aborted);
    } finally {
      if (immediateWarmAbort === controller) {
        immediateWarmAbort = null;
      }
    }
  }
}

async function runSequentialHeadWarmQueue(queue, serial) {
  for (const item of queue) {
    if (serial !== warmSerial || !allowBackgroundWarm) return;
    if (!item || typeof item !== "object") continue;

    if (item.kind === "hls" && typeof item.hlsUrl === "string") {
      await warmSingleHlsHead(item.hlsUrl, serial);
      continue;
    }

    if (typeof item.url !== "string") continue;
    const canonicalKey = canonicalizeMediaUrl(item.url);
    if (!canonicalKey || canonicalKey === activeCanonicalKey) continue;

    const controller = new AbortController();
    currentWarmAbort = controller;
    try {
      await warmSingleMp4Head(
        item,
        controller,
        () => serial === warmSerial && allowBackgroundWarm && !controller.signal.aborted,
      );
    } finally {
      if (currentWarmAbort === controller) {
        currentWarmAbort = null;
      }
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

  // Instant (<1ms) RAM hit for pre-warmed HLS manifest + first 540p segment; misses pass straight through!
  if (MEDIA_HLS_PATH_RE.test(parsed.pathname)) {
    const hlsHit = getRamHls(parsed.pathname);
    if (!hlsHit) return;
    const headers = new Headers({
      "Content-Type": hlsHit.contentType,
      "Content-Length": String(hlsHit.data.byteLength),
      "X-Rub-Accel": `${SW_VERSION}:hls-hit`,
    });
    if (hlsHit.etag) headers.set("ETag", hlsHit.etag);
    event.respondWith(new Response(hlsHit.data, { status: 200, headers }));
    return;
  }

  if (MEDIA_RANGE_PATH_RE.test(parsed.pathname)) {
    const canonicalKey = canonicalizeMediaUrl(req.url);
    if (!canonicalKey) return;

    const head = getRamHead(canonicalKey);
    if (!head) return;

    const parsedRange = parseClientRangeHeader(req.headers.get("Range"));
    if (
      !parsedRange ||
      parsedRange.kind === "suffix" ||
      parsedRange.start >= head.data.byteLength
    ) {
      return;
    }

    const start = parsedRange.start;
    const end = Math.min(
      head.totalSize - 1,
      head.data.byteLength - 1,
      parsedRange.kind === "explicit" ? parsedRange.end : head.data.byteLength - 1,
    );
    if (end < start) return;

    const slice = head.data.subarray(start, end + 1);
    const headers = new Headers({
      "Accept-Ranges": "bytes",
      "Content-Type": head.contentType || "video/mp4",
      "Content-Range": `bytes ${start}-${end}/${head.totalSize}`,
      "Content-Length": String(slice.byteLength),
      "X-Media-Size": String(head.totalSize),
      "X-Rub-Accel": `${SW_VERSION}:head-hit`,
    });
    if (head.etag) headers.set("ETag", head.etag);

    event.respondWith(new Response(slice, { status: 206, headers }));
    return;
  }

  if (MEDIA_STATIC_PATH_RE.test(parsed.pathname)) {
    const canonicalKey = canonicalizeMediaUrl(req.url);
    if (!canonicalKey) return;
    event.respondWith(handleStaticMediaRequest(req, canonicalKey));
  }
});

self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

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
    void runImmediateHeadWarm(msg.item);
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

  if (msg.type === "WARM_HEAD_QUEUE" && Array.isArray(msg.queue)) {
    if (!allowBackgroundWarm) return;
    cancelWarmQueue();
    const mySerial = warmSerial;
    void runSequentialHeadWarmQueue(msg.queue, mySerial);
    return;
  }

  if (msg.type === "CANCEL_WARM_QUEUE") {
    cancelWarmQueue();
    return;
  }

  if (msg.type === "INVALIDATE_MEDIA_URL" && msg.url) {
    const canonicalKey = canonicalizeMediaUrl(msg.url);
    if (canonicalKey) deleteRamMedia(canonicalKey);
    return;
  }

  if (msg.type === "GET_STATS" && event.ports?.[0]) {
    event.ports[0].postMessage({
      version: SW_VERSION,
      ramHeadBytes,
      ramHeadCount: ramHeadCache.size,
      ramHlsCount: ramHlsCache.size,
      activeCanonicalKey,
      allowBackgroundWarm,
    });
    return;
  }

  if (msg.type === "CLEAR_MEDIA_CACHE") {
    void clearAllCaches();
  }
});
