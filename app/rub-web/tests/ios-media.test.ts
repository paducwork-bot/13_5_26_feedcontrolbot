import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WarehouseVideo } from "../shared/contracts";
import {
  bindIosViewer,
  hasIosCache,
  IOS_DISK_BYTES,
  prependIosHistory,
  recoverIosFeed,
  resetIosMedia,
  saveIosPosition,
  takeIosSeek,
} from "../src/lib/ios-media";
import { resolvePrefetchBudget } from "../src/lib/video-accelerator";

const clips = Array.from(
  { length: 14 },
  (_, i) => ({ key: "tiktok:" + i, videoVersion: "abcdef012345" }) as WarehouseVideo,
);
const storage = new Map<string, string>();
const postMessage = vi.fn();
beforeEach(() => {
  vi.stubGlobal("window", { __RUB_NATIVE_CACHE__: true, ReactNativeWebView: { postMessage } });
  vi.stubGlobal("localStorage", {
    setItem: (k: string, v: string) => storage.set(k, v),
    getItem: (k: string) => storage.get(k),
    removeItem: (k: string) => storage.delete(k),
  });
  bindIosViewer("a", resetIosMedia);
});
afterEach(() => {
  resetIosMedia();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("resumes only the verified active version, preserves ten predecessors and deduplicates the feed", async () => {
  saveIosPosition(clips, 13, 12.75);
  const history = await recoverIosFeed(async (ids) =>
    clips.filter((v) => ids.includes(v.key)).reverse(),
  );
  expect(history).toEqual(clips.slice(3));
  expect(takeIosSeek("tiktok:12")).toBeNull();
  expect(takeIosSeek("tiktok:13")).toBe(12.75);
  expect(takeIosSeek("tiktok:13")).toBeNull();
  const fresh = clips.map((video) => ({ kind: "video" as const, video, id: "video:" + video.key }));
  expect(prependIosHistory(fresh, history)).toEqual([...fresh.slice(3), ...fresh.slice(0, 3)]);
});

it("keeps the last occurrence active and drops an unconsumed seek after replacement", async () => {
  saveIosPosition([clips[2]!, clips[1]!, clips[2]!], 2, 5);
  expect(await recoverIosFeed(async () => clips)).toEqual([clips[1], clips[2]]);
  expect(await recoverIosFeed(async () => [])).toEqual([]);
  expect(takeIosSeek(clips[2]!.key)).toBeNull();
});

it("drops removed or replaced clips, expired positions and stale responses after account switch", async () => {
  saveIosPosition(clips, 13, 4);
  expect(await recoverIosFeed(async () => clips.slice(0, 13))).toEqual([]);
  expect(await recoverIosFeed(async () => [{ ...clips[13]!, videoVersion: "different" }])).toEqual(
    [],
  );
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 7 * 3600_000);
  const lookup = vi.fn();
  expect(await recoverIosFeed(lookup)).toEqual([]);
  expect(lookup).not.toHaveBeenCalled();
  clock.mockRestore();
  const result = recoverIosFeed(async () => clips);
  bindIosViewer("b", resetIosMedia);
  expect(await result).toEqual([]);
  expect(await recoverIosFeed(lookup)).toEqual([]);
  expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ type: "rub:cache:clear" }));
});

it("limits iOS disk use by free space, Save-Data and bridge availability", () => {
  expect(resolvePrefetchBudget({ isMobileViewport: true }).diskBudgetBytes).toBe(IOS_DISK_BYTES);
  expect(resolvePrefetchBudget({ storageQuotaBytes: 500_000_000 }).diskBudgetBytes).toBe(
    50_000_000,
  );
  expect(resolvePrefetchBudget({ saveData: true }).diskBudgetBytes).toBe(0);
  vi.stubGlobal("window", {});
  expect(hasIosCache()).toBe(false);
  expect(resolvePrefetchBudget({ isMobileViewport: true }).diskBudgetBytes).toBe(96 * 1024 * 1024);
});
