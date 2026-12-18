import type { NetworkInformationLike } from "./preload";

type Connection = NetworkInformationLike & EventTarget;

function connection() {
  return (globalThis.navigator as (Navigator & { connection?: Connection }) | undefined)
    ?.connection;
}

export type LinkClass = "normal" | "limited" | "save";
export function classifyLink(
  link: NetworkInformationLike | undefined,
  bps: number | null,
): LinkClass {
  if (link?.saveData || link?.effectiveType === "slow-2g" || link?.effectiveType === "2g")
    return "save";
  if (
    link?.effectiveType === "3g" ||
    (link?.downlink && link.downlink < 3) ||
    (bps !== null && bps < 3_000_000)
  )
    return "limited";
  return "normal";
}

// A cache hit is not a network sample. React only needs to hear about class
// changes. hls.js still handles per-fragment ABR within the current ceiling.
function validSample(bytes: number, elapsedMs: number) {
  return bytes >= 32768 && elapsedMs >= 40 && Number.isFinite(bytes + elapsedMs);
}

export function smoothBandwidth(previous: number | null, bytes: number, elapsedMs: number) {
  if (!validSample(bytes, elapsedMs)) return previous;
  const sample = Math.min(20_000_000, (bytes * 8000) / elapsedMs);
  if (previous === null) return sample;
  return sample < previous ? sample : previous * 0.8 + sample * 0.2;
}

let measured: number | null = null;
let responseDelay = 0;
let segmentTime = 0;

// A browser downlink hint can be stale. Keep its quality ceiling but use
// observed transfers to start previews earlier when a request costs a swipe.
export function previewTiming(
  link: NetworkInformationLike | undefined,
  bps: number | null,
  delayMs: number,
  segmentMs = 0,
) {
  if (classifyLink(link, bps) === "save" || link?.effectiveType === "3g" || bps === null) {
    return "settled";
  }
  // At least twice the measured rate of a typical 540p stream. An
  // overlapping preview is useful only if most time goes to the round trip.
  const latencyBound = delayMs >= 280 && delayMs >= segmentMs * 0.7;
  if (bps < (latencyBound ? 2_400_000 : 3_000_000)) return "settled";
  if (delayMs >= 280 || segmentMs >= 390) return "high-latency";
  return delayMs >= 140 || bps >= 5_000_000 ? "forward" : "settled";
}

export function earlyPreview() {
  return previewTiming(connection(), measured, responseDelay, segmentTime);
}

let expiry: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

export function mediaLink(): LinkClass {
  return classifyLink(connection(), measured);
}

export function initialBandwidth(): number {
  if (mediaLink() === "save") return 750_000;
  const downlink = connection()?.downlink;
  const hint = downlink && downlink > 0 ? downlink * 1_000_000 : 4_000_000;
  return Math.min(mediaLink() === "limited" ? 1_500_000 : 8_000_000, measured ?? hint);
}

function notify() {
  for (const listener of listeners) listener();
}

function onConnectionChange() {
  clearTimeout(expiry);
  measured = null;
  responseDelay = 0;
  segmentTime = 0;
  notify();
}

export function subscribeMediaLink(listener: () => void) {
  if (!listeners.size) connection()?.addEventListener?.("change", onConnectionChange);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) connection()?.removeEventListener?.("change", onConnectionChange);
  };
}

export function reportSegment(bytes: number, requestMs: number, firstByteMs = 0, joinedMs = 0) {
  // A late join can include time queued behind other previews. Use it to
  // bootstrap a cold link, but prefer existing measurements if most of
  // the transfer happened before the player could observe it.
  if (measured !== null && joinedMs > requestMs) return;
  const elapsedMs = requestMs + joinedMs;
  const delayMs = firstByteMs + joinedMs;
  if (!validSample(bytes, elapsedMs)) return;
  const before = mediaLink();
  const early = earlyPreview();
  measured = smoothBandwidth(measured, bytes, elapsedMs);
  segmentTime = Math.max(elapsedMs, segmentTime * 0.8);
  // Only credit latency from this sample. An old long round trip must not
  // be mistaken for a fast transfer after the link becomes saturated.
  responseDelay = delayMs > 0 && delayMs <= elapsedMs ? delayMs : 0;
  clearTimeout(expiry);
  expiry = setTimeout(onConnectionChange, 30_000);
  if (before !== mediaLink() || early !== earlyPreview()) notify();
}

export function autoLevelCap(mode: string, link: LinkClass, preview = false) {
  return mode === "auto" && (preview || link !== "normal") ? 0 : -1;
}
