import type { FeedSlideItem, WarehouseVideo } from "../../shared/contracts";

interface RubWindow extends Window {
  __RUB_NATIVE_CACHE__?: boolean;
  ReactNativeWebView?: { postMessage: (data: string) => void };
}

const checkpointKey = "rub:ios:resume:v1";
const ownerKey = "rub:ios:owner:v1";
export const IOS_HISTORY = 10;
export const IOS_DISK_BYTES = 960 * 1024 * 1024;

export function hasIosCache(): boolean {
  return typeof window !== "undefined" && !!(window as RubWindow).__RUB_NATIVE_CACHE__;
}

function post(type: string, fields: Record<string, unknown> = {}) {
  if (!hasIosCache()) return;
  (window as RubWindow).ReactNativeWebView?.postMessage(JSON.stringify({ type, ...fields }));
}

let epoch = 0;
let nextId = 0;
let pulling = false;
let owner = "";
let pendingSeek: { key: string; time: number } | null = null;

export function resetIosMedia() {
  if (!hasIosCache()) return;
  epoch++;
  owner = "";
  pendingSeek = null;
  post("rub:cache:clear");
  try {
    localStorage.removeItem(checkpointKey);
    localStorage.removeItem(ownerKey);
  } catch {
    /* Storage can be unavailable under iOS quota pressure. */
  }
}

export function bindIosViewer(userId: string, clear: () => void) {
  if (!hasIosCache()) return;
  try {
    const previous = owner || localStorage.getItem(ownerKey);
    if (!userId || (previous && previous !== userId)) clear();
    if (userId) localStorage.setItem(ownerKey, userId);
  } catch {
    /* Keep the session in memory. */
  }
  owner = userId;
}

export function saveIosPosition(items: readonly WarehouseVideo[], index: number, time: number) {
  const video = items[index];
  if (!owner || !video?.videoVersion || !Number.isFinite(time)) return;
  const keys = items.slice(Math.max(0, index - IOS_HISTORY), index + 1).map((item) => item.key);
  try {
    localStorage.setItem(
      checkpointKey,
      JSON.stringify({
        owner,
        keys,
        time,
        version: video.videoVersion,
        at: Date.now(),
      }),
    );
  } catch {
    /* Returning to a live WebView still preserves playback. */
  }
}

export async function recoverIosFeed(
  fetchVideos: (keys: string[], signal: AbortSignal) => Promise<WarehouseVideo[]>,
): Promise<WarehouseVideo[]> {
  if (!owner) return [];
  pendingSeek = null;
  const current = epoch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1800);
  try {
    const saved = JSON.parse(localStorage.getItem(checkpointKey) || "null");
    if (
      !saved ||
      saved.owner !== owner ||
      !Number.isFinite(saved.at) ||
      Math.abs(Date.now() - saved.at) > 6 * 3600_000 ||
      !Number.isFinite(saved.time) ||
      saved.time < 0 ||
      !Array.isArray(saved.keys) ||
      !saved.keys.length ||
      saved.keys.length > IOS_HISTORY + 1 ||
      !saved.keys.every(
        (key: unknown) =>
          typeof key === "string" &&
          /^(tiktok|douyin|youtube|bilibili):[A-Za-z0-9_-]{1,128}$/.test(key),
      )
    )
      return [];
    // Never trust local metadata or resurrect media removed from the catalog.
    const videos = await fetchVideos(saved.keys, controller.signal);
    if (current !== epoch || controller.signal.aborted || saved.owner !== owner) return [];
    const byKey = new Map(videos.map((item) => [item.key, item]));
    const active = byKey.get(saved.keys.at(-1));
    if (!active?.videoVersion || active.videoVersion !== saved.version) return [];
    pendingSeek = { key: active.key, time: saved.time };
    const previous = new Set<string>(saved.keys);
    previous.delete(active.key);
    return [...Array.from(previous).flatMap((key) => byKey.get(key) ?? []), active];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export function prependIosHistory(slides: FeedSlideItem[], history: WarehouseVideo[]) {
  const keys = new Set(history.map((video) => video.key));
  return [
    ...history.map((video) => ({ kind: "video" as const, id: "video:" + video.key, video })),
    ...slides.filter((slide) => slide.kind !== "video" || !keys.has(slide.video.key)),
  ];
}

export function takeIosSeek(key: string): number | null {
  if (pendingSeek?.key !== key) return null;
  const time = pendingSeek.time;
  pendingSeek = null;
  return time;
}

function workerRequest(message: object, transfer: Transferable[] = []): Promise<unknown> {
  const worker = navigator.serviceWorker?.controller;
  if (!worker) return Promise.resolve(null);
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const finish = (value: unknown) => {
      clearTimeout(timeout);
      port1.close();
      resolve(value);
    };
    const timeout = setTimeout(() => finish(null), 3000);
    port1.onmessage = ({ data }) => finish(data);
    try {
      worker.postMessage(message, [port2, ...transfer]);
    } catch {
      finish(null);
    }
  });
}

let planRevision = 0;
export async function armIosDownloads(plan: unknown) {
  if (!hasIosCache() || !owner) return;
  const revision = ++planRevision;
  const current = epoch;
  const jobs = plan ? await workerRequest({ type: "PLAN_IOS_MEDIA", plan }) : [];
  if (current === epoch && revision === planRevision && Array.isArray(jobs)) {
    post("rub:cache:prepare", { jobs });
  }
}

type Staged = { path: string; start: number; end: number; total: number; body: string };

function pull(): Promise<Staged | null> {
  return new Promise((resolve) => {
    const id = ++nextId;
    const finish = (result: Staged | null) => {
      window.removeEventListener("rub:cache:result", receive);
      clearTimeout(timeout);
      resolve(result);
    };
    const receive = (event: Event) => {
      const { detail } = event as CustomEvent;
      if (detail?.id === id) finish(detail.result);
    };
    const timeout = setTimeout(() => finish(null), 3000);
    window.addEventListener("rub:cache:result", receive);
    post("rub:cache:take", { id });
  });
}

// Backpressure: do not ask the bridge for another file until Cache.put finishes.
export async function drainIosMedia() {
  if (!owner || pulling || document.hidden || !navigator.serviceWorker?.controller) return;
  pulling = true;
  const current = epoch;
  try {
    for (let i = 0; i < 18 && !document.hidden && current === epoch; i++) {
      const result = await pull();
      if (!result || current !== epoch || result.body.length > 5_592_408) break;
      const { body, ...job } = result;
      const bytes = atob(body);
      const data = new Uint8Array(bytes.length);
      for (let n = 0; n < data.length; n++) data[n] = bytes.charCodeAt(n);
      await workerRequest({ type: "IMPORT_IOS_MEDIA", job: { ...job, data } }, [data.buffer]);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } catch {
    /* A bad or evicted entry falls back to the normal stream. */
  } finally {
    pulling = false;
  }
}
