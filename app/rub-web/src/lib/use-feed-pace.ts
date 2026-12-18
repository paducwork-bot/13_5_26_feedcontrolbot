import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { earlyPreview, mediaLink, subscribeMediaLink } from "./media-network";
import { syncAcceleratorBudgetToSw } from "./video-accelerator";

export function isRapidAdvance(previous: number, current: number, elapsed: number) {
  return current === previous + 1 && elapsed > 0 && elapsed <= 700;
}

export function useFeedPace(index: number, epoch: string | number) {
  const link = useSyncExternalStore(subscribeMediaLink, mediaLink, mediaLink);
  const timing = useSyncExternalStore(subscribeMediaLink, earlyPreview, earlyPreview);
  // Decoding an already cached off-screen HLS opening can block WebKit's
  // scroll animation. Warm bytes immediately and start the new decoder near
  // the end of the snap. An explicit drag always takes priority.
  const [decoderIndex, setDecoderIndex] = useState(index);
  const deferDecoder =
    typeof window !== "undefined" &&
    "ManagedMediaSource" in window &&
    !!navigator.serviceWorker?.controller;
  useEffect(() => {
    if (!deferDecoder || decoderIndex === index) return;
    const timer = setTimeout(() => setDecoderIndex(index), 125);
    return () => clearTimeout(timer);
  }, [decoderIndex, deferDecoder, index]);
  const last = useRef({ index, epoch, at: 0 });
  const [pace, setPace] = useState<"idle" | "forward" | "rapid">("idle");
  useEffect(() => {
    const now = performance.now();
    const prev = last.current;
    const forward = epoch === prev.epoch && index === prev.index + 1;
    last.current = { index, epoch, at: forward ? now : 0 };
    const fast = forward && prev.at > 0 && isRapidAdvance(prev.index, index, now - prev.at);
    setPace(fast ? "rapid" : forward ? "forward" : "idle");
    if (!forward) return;
    const timer = setTimeout(() => setPace("idle"), 750);
    return () => clearTimeout(timer);
  }, [index, epoch]);
  useEffect(() => {
    syncAcceleratorBudgetToSw();
  }, [link]);
  return {
    decoderReady: !deferDecoder || decoderIndex === index,
    saveData: link === "save",
    rapid: pace === "rapid" && (link === "normal" || timing !== "settled"),
    advancePreview: timing === "high-latency" || (pace !== "idle" && timing === "forward"),
    highLatency: timing === "high-latency",
    limited: link === "limited",
  };
}
