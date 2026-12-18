import { afterEach, expect, it, vi } from "vitest";
import {
  classifyLink,
  autoLevelCap,
  initialBandwidth,
  mediaLink,
  earlyPreview,
  previewTiming,
  reportSegment,
  smoothBandwidth,
  subscribeMediaLink,
} from "../src/lib/media-network";
import { isRapidAdvance } from "../src/lib/use-feed-pace";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("detects consecutive forward swipes only", () => {
  expect(isRapidAdvance(2, 3, 400)).toBe(true);
  expect(isRapidAdvance(2, 3, 701)).toBe(false);
  expect(isRapidAdvance(2, 2, 10)).toBe(false);
  expect(isRapidAdvance(2, 1, 50)).toBe(false);
  expect(isRapidAdvance(2, 5, 10)).toBe(false);
});

it("moves the preview earlier only with sufficient measured throughput", () => {
  expect(previewTiming(undefined, null, 400)).toBe("settled");
  expect(previewTiming(undefined, 2e6, 400)).toBe("settled");
  expect(previewTiming({ saveData: true }, 9e6, 400)).toBe("settled");
  expect(previewTiming({ effectiveType: "3g" }, 9e6, 400)).toBe("settled");
  expect(previewTiming({ downlink: 1.5 }, 4e6, 210)).toBe("forward");
  expect(previewTiming({ downlink: 1.5 }, 4e6, 350)).toBe("high-latency");
  expect(previewTiming(undefined, 4e6, 60)).toBe("settled");
  expect(previewTiming(undefined, 7e6, 60)).toBe("forward");
  expect(previewTiming(undefined, 4e6, 210, 500)).toBe("high-latency");
  expect(previewTiming(undefined, 2.5e6, 600, 800)).toBe("high-latency");
  expect(previewTiming(undefined, 2.5e6, 300, 800)).toBe("settled");
  expect(previewTiming(undefined, 2.1e6, 950, 980)).toBe("settled");
});

it("reacts to first-byte delay independently of quality and resets on changing networks", () => {
  vi.useFakeTimers();
  const connection = Object.assign(new EventTarget(), { effectiveType: "4g", downlink: 1.5 });
  vi.stubGlobal("navigator", { connection });
  const change = vi.fn();
  const unsubscribe = subscribeMediaLink(change);
  reportSegment(260000, 500, 345);
  expect(earlyPreview()).toBe("high-latency");
  expect(mediaLink()).toBe("limited");
  expect(change).toHaveBeenCalledOnce();
  reportSegment(100, 2000, 1500);
  expect(earlyPreview()).toBe("high-latency");
  connection.dispatchEvent(new Event("change"));
  expect(earlyPreview()).toBe("settled");
  unsubscribe();
});

it("bootstraps from a joined opening without treating later queue delays as congestion", () => {
  vi.useFakeTimers();
  reportSegment(250000, 150, 30, 350);
  expect(initialBandwidth()).toBe(4e6);
  expect(earlyPreview()).toBe("high-latency");
  reportSegment(250000, 20, 10, 1100);
  expect(earlyPreview()).toBe("high-latency");
  reportSegment(250000, 900, 50, 100);
  expect(earlyPreview()).toBe("settled");
  expect(mediaLink()).toBe("limited");
  vi.advanceTimersByTime(31000);
});

it("uses small previews on 3G, skips Save-Data and leaves manual playback alone", () => {
  expect(classifyLink({ effectiveType: "3g" }, 9e6)).toBe("limited");
  expect(classifyLink({ effectiveType: "2g" }, 9e6)).toBe("save");
  expect(classifyLink({ saveData: true }, null)).toBe("save");
  expect(classifyLink({ downlink: 2 }, null)).toBe("limited");
  expect(autoLevelCap("auto", "limited")).toBe(0);
  expect(autoLevelCap("auto", "normal")).toBe(-1);
  expect(autoLevelCap("auto", "normal", true)).toBe(0);
  expect(autoLevelCap("1080p", "normal", true)).toBe(-1);
  expect(autoLevelCap("1440p", "limited")).toBe(-1);
  expect(autoLevelCap("original", "save")).toBe(-1);
});

it("reacts immediately to drops and recovers gradually without boosting on tiny transfers", () => {
  expect(smoothBandwidth(null, 100_000, 8)).toBeNull();
  expect(smoothBandwidth(1e6, 1024, 100)).toBe(1e6);
  expect(smoothBandwidth(8e6, 125000, 1000)).toBe(1e6);
  expect(smoothBandwidth(1e6, 500000, 1000)).toBe(1.6e6);
});

it("propagates changes to active players, discards stale estimates and unsubscribes", () => {
  vi.useFakeTimers();
  const connection = Object.assign(new EventTarget(), {
    effectiveType: "4g",
    downlink: 9,
    saveData: false,
  });
  vi.stubGlobal("navigator", { connection });
  const change = vi.fn();
  const unsubscribe = subscribeMediaLink(change);
  expect(initialBandwidth()).toBe(8e6);
  reportSegment(125000, 1000);
  expect(mediaLink()).toBe("limited");
  expect(initialBandwidth()).toBe(1e6);
  expect(change).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(31000);
  expect(change).toHaveBeenCalledTimes(2);
  expect(mediaLink()).toBe("normal");
  connection.saveData = true;
  connection.dispatchEvent(new Event("change"));
  expect(mediaLink()).toBe("save");
  expect(initialBandwidth()).toBe(750000);
  unsubscribe();
  change.mockClear();
  connection.dispatchEvent(new Event("change"));
  expect(change).not.toHaveBeenCalled();
});
