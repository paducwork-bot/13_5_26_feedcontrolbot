import { useCallback, useEffect, useRef, useState } from "react";
import {
  type DesktopOs,
  SYSTEM_VOLUME_BRIDGE_PORT,
  type SystemVolumeSource,
  type SystemVolumeState,
  systemVolumeStateSchema,
  type SystemVolumeUpdate,
} from "../../shared/contracts";
import { api } from "./api";
import { peekBootstrapData } from "./video-accelerator";

const POLL_INTERVAL_MS = 2500;
const WRITE_THROTTLE_MS = 65;
const LOCAL_LOCK_MS = 950;
const BRIDGE_BASE_URL = `http://127.0.0.1:${SYSTEM_VOLUME_BRIDGE_PORT}`;
const BRIDGE_PREF_KEY = "rub_prefer_local_volume_bridge";

type VolumeTransport = "none" | "server" | "bridge";

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * Detect mobile phones & tablets (including iPadOS 13+ which reports a macOS desktop User-Agent
 * alongside `maxTouchPoints > 1`). On mobile/tablet devices, `<video>.volume` stays locked at 1.0
 * so the device's physical Volume Up/Down hardware buttons control loudness 100% natively.
 */
export function isMobileOrTabletBrowser(
  userAgent?: string,
  maxTouchPoints?: number,
): boolean {
  const ua =
    userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent || "" : "");
  if (!ua) return false;
  if (/iPhone|iPad|iPod|Android|Mobile/i.test(ua)) return true;
  const touches =
    typeof maxTouchPoints === "number"
      ? maxTouchPoints
      : typeof navigator !== "undefined"
        ? navigator.maxTouchPoints || 0
        : 0;
  return /Macintosh|Mac OS X/i.test(ua) && touches > 1;
}

/**
 * Detect desktop OS in the browser (returns null on phones/tablets including iPadOS).
 */
export function detectBrowserDesktopOs(
  userAgent?: string,
  maxTouchPoints?: number,
): DesktopOs | null {
  const ua =
    userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent || "" : "");
  if (!ua || isMobileOrTabletBrowser(ua, maxTouchPoints)) return null;
  if (/Macintosh|Mac OS X/i.test(ua)) return "macos";
  if (/Windows NT|Win64|Win32|WOW64/i.test(ua)) return "windows";
  if (/Linux|X11|CrOS/i.test(ua)) return "linux";
  return null;
}

/**
 * Perceptual loudness curve (~dB-linear) for browser-only HTML5 `<video>.volume` fallback,
 * matching how OS master mixers (macOS CoreAudio / Windows WASAPI / PipeWire) feel to human ears.
 * When 2-way OS sync is active, `<video>.volume` stays at 1.0 so the OS handles attenuation once.
 */
export function toPerceptualGain(uiVolume: number): number {
  const clamped = clamp01(uiVolume);
  if (clamped <= 0.005) return 0;
  return Number(Math.pow(clamped, 1.8).toFixed(4));
}

async function fetchLocalBridgeVolume(timeoutMs = 500): Promise<SystemVolumeState | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${BRIDGE_BASE_URL}/volume`, {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const parsed = systemVolumeStateSchema.safeParse(await res.json());
    if (!parsed.success || !parsed.data.supported || parsed.data.source === "browser") {
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

async function writeLocalBridgeVolume(update: SystemVolumeUpdate): Promise<SystemVolumeState | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 1400);
  try {
    const res = await fetch(`${BRIDGE_BASE_URL}/volume`, {
      method: "PUT",
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(update),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const parsed = systemVolumeStateSchema.safeParse(await res.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

function readPreferBridgeFlag(): boolean {
  try {
    return window.localStorage.getItem(BRIDGE_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

function writePreferBridgeFlag(enabled: boolean): void {
  try {
    if (enabled) window.localStorage.setItem(BRIDGE_PREF_KEY, "1");
    else window.localStorage.removeItem(BRIDGE_PREF_KEY);
  } catch {
    // Ignore storage errors
  }
}

export interface HardwareVolumeChangeEvent {
  seq: number;
  prevEffective: number;
  nextEffective: number;
  prevMuted: boolean;
  nextMuted: boolean;
}

export interface ConnectLocalBridgeResult {
  status: "connected" | "downloaded" | "unsupported";
  os: DesktopOs | null;
  filename?: string;
}

export interface UseSystemVolumeResult {
  /** True when 2-way OS master volume sync is active (macOS, Windows, or Linux) */
  synced: boolean;
  /** Active OS audio source ("macos" | "windows" | "linux" | "browser") */
  source: SystemVolumeSource;
  /** True on phones & tablets (iOS/iPadOS/Android): keep `<video>.volume = 1.0` for native hardware buttons */
  hardwareVolumeOnly: boolean;
  /** Desktop OS detected in the browser, if any */
  clientDesktopOs: DesktopOs | null;
  /** Current OS output volume 0..1 */
  volume: number;
  /** Current OS output muted flag */
  muted: boolean;
  /** Increments whenever hardware volume keys or OS mixer change volume externally */
  externalChange: HardwareVolumeChangeEvent | null;
  /** Push a new volume level (0..1) to the OS mixer (throttled smoothly during drags) */
  setSystemVolume: (nextVolume: number, immediate?: boolean) => void;
  /** Push a muted toggle to the OS mixer immediately */
  setSystemMuted: (nextMuted: boolean, restoreVolume?: number) => void;
  /** Try connecting to a local desktop bridge, or download the 1-click bridge script for this OS */
  connectLocalBridge: () => Promise<ConnectLocalBridgeResult>;
}

export function resolveInitialSystemVolume(input: {
  hardwareVolumeOnly: boolean;
  preferBridge: boolean;
  bootSystemVolume?: SystemVolumeState | null;
}): {
  synced: boolean;
  source: SystemVolumeSource;
  volume: number;
  muted: boolean;
} {
  const boot = input.bootSystemVolume;
  if (
    !input.hardwareVolumeOnly &&
    !input.preferBridge &&
    boot &&
    boot.supported &&
    boot.source !== "browser"
  ) {
    return {
      synced: true,
      source: boot.source,
      volume: clamp01(boot.volume),
      muted: boot.muted,
    };
  }
  return { synced: false, source: "browser", volume: 1, muted: false };
}

export function useSystemVolume(userId?: string | null): UseSystemVolumeResult {
  const hardwareVolumeOnly = isMobileOrTabletBrowser();
  const clientDesktopOs = detectBrowserDesktopOs();
  const initialRef = useRef<ReturnType<typeof resolveInitialSystemVolume> | null>(null);
  if (initialRef.current === null) {
    const preferBridge = clientDesktopOs !== null && readPreferBridgeFlag();
    const boot = peekBootstrapData();
    const bootSystemVolume =
      boot && (!userId || !boot.auth.user?.userId || boot.auth.user.userId === userId)
        ? boot.systemVolume
        : undefined;
    initialRef.current = resolveInitialSystemVolume({
      hardwareVolumeOnly,
      preferBridge,
      bootSystemVolume,
    });
  }
  const initial = initialRef.current;
  const [synced, setSynced] = useState(initial.synced);
  const [source, setSource] = useState<SystemVolumeSource>(initial.source);
  const [volume, setVolume] = useState(initial.volume);
  const [muted, setMuted] = useState(initial.muted);
  const [externalChange, setExternalChange] = useState<HardwareVolumeChangeEvent | null>(null);

  const syncedRef = useRef(initial.synced);
  const transportRef = useRef<VolumeTransport>(initial.synced ? "server" : "none");
  const volumeRef = useRef(initial.volume);
  const mutedRef = useRef(initial.muted);
  const bootSeededRef = useRef(initial.synced);
  const localLockUntilRef = useRef(0);
  const pendingWriteRef = useRef<SystemVolumeUpdate | null>(null);
  const writeTimerRef = useRef<number | null>(null);
  const writeInFlightRef = useRef(false);
  const seqRef = useRef(0);
  const awaitingBridgeFocusRef = useRef(false);
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const flushPendingWrite = useCallback(() => {
    if (writeTimerRef.current !== null) {
      window.clearTimeout(writeTimerRef.current);
      writeTimerRef.current = null;
    }
    const transport = transportRef.current;
    if (writeInFlightRef.current || !pendingWriteRef.current || transport === "none") return;
    const payload = pendingWriteRef.current;
    pendingWriteRef.current = null;
    writeInFlightRef.current = true;
    localLockUntilRef.current = Date.now() + LOCAL_LOCK_MS;

    const req =
      transport === "bridge"
        ? writeLocalBridgeVolume(payload)
        : api.setSystemVolume(payload).catch(() => null);

    void req
      .then((res) => {
        if (!res) return;
        if (!res.supported || res.source === "browser") {
          syncedRef.current = false;
          transportRef.current = "none";
          setSynced(false);
          setSource("browser");
          return;
        }
        // Only adopt readback if no newer local drag happened while this write was in flight
        if (!pendingWriteRef.current) {
          volumeRef.current = res.volume;
          mutedRef.current = res.muted;
          setVolume(res.volume);
          setMuted(res.muted);
          setSource(res.source);
        }
      })
      .finally(() => {
        writeInFlightRef.current = false;
        localLockUntilRef.current = Date.now() + 450;
        if (pendingWriteRef.current) {
          flushPendingWrite();
        }
      });
  }, []);

  const setSystemVolume = useCallback(
    (nextRaw: number, immediate = false) => {
      if (!syncedRef.current || transportRef.current === "none") return;
      const clamped = Number(clamp01(nextRaw).toFixed(2));
      const nextMuted = clamped <= 0.005;
      volumeRef.current = clamped;
      mutedRef.current = nextMuted;
      setVolume(clamped);
      setMuted(nextMuted);
      localLockUntilRef.current = Date.now() + LOCAL_LOCK_MS;
      pendingWriteRef.current = { volume: clamped, muted: nextMuted };
      if (immediate) {
        flushPendingWrite();
        return;
      }
      if (writeTimerRef.current === null && !writeInFlightRef.current) {
        writeTimerRef.current = window.setTimeout(flushPendingWrite, WRITE_THROTTLE_MS);
      }
    },
    [flushPendingWrite],
  );

  const setSystemMuted = useCallback(
    (nextMuted: boolean, restoreVolume?: number) => {
      if (!syncedRef.current || transportRef.current === "none") return;
      const targetVol =
        !nextMuted && typeof restoreVolume === "number"
          ? Number(clamp01(restoreVolume).toFixed(2))
          : undefined;
      if (targetVol !== undefined) {
        volumeRef.current = targetVol;
        setVolume(targetVol);
      }
      mutedRef.current = nextMuted;
      setMuted(nextMuted);
      localLockUntilRef.current = Date.now() + LOCAL_LOCK_MS;
      pendingWriteRef.current =
        targetVol !== undefined ? { volume: targetVol, muted: nextMuted } : { muted: nextMuted };
      flushPendingWrite();
    },
    [flushPendingWrite],
  );

  const connectLocalBridge = useCallback(async (): Promise<ConnectLocalBridgeResult> => {
    const os = detectBrowserDesktopOs();
    if (!os) {
      return { status: "unsupported", os: null };
    }
    // Check if the bridge is already running on 127.0.0.1:3221 first
    const live = await fetchLocalBridgeVolume(550);
    if (live && live.supported && live.source !== "browser") {
      writePreferBridgeFlag(true);
      awaitingBridgeFocusRef.current = false;
      transportRef.current = "bridge";
      syncedRef.current = true;
      volumeRef.current = live.volume;
      mutedRef.current = live.muted;
      setSynced(true);
      setSource(live.source);
      setVolume(live.volume);
      setMuted(live.muted);
      setReconnectNonce((n) => n + 1);
      return { status: "connected", os };
    }

    // Trigger 1-click download of the OS-specific bridge script and auto-connect on window focus
    writePreferBridgeFlag(true);
    awaitingBridgeFocusRef.current = true;
    const filename =
      os === "windows"
        ? "rub-volume-sync-windows.cmd"
        : os === "macos"
          ? "rub-volume-sync-macos.command"
          : "rub-volume-sync-linux.sh";
    const link = document.createElement("a");
    link.href = `/api/v1/system/volume-bridge/download?os=${encodeURIComponent(os)}`;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    return { status: "downloaded", os, filename };
  }, []);

  useEffect(() => {
    if (hardwareVolumeOnly) {
      syncedRef.current = false;
      transportRef.current = "none";
      setSynced(false);
      setSource("browser");
      return undefined;
    }

    let active = true;
    let pollTimer: number | null = null;
    let inFlight = false;
    let initialized = false;
    let consecutiveFailures = 0;

    const scheduleNext = () => {
      if (!active || !syncedRef.current || transportRef.current === "none") return;
      if (document.visibilityState !== "visible") return;
      if (pollTimer !== null) window.clearTimeout(pollTimer);
      pollTimer = window.setTimeout(() => {
        void pollOnce();
      }, POLL_INTERVAL_MS);
    };

    const adoptState = (res: SystemVolumeState, transport: VolumeTransport) => {
      if (!initialized || transportRef.current !== transport) {
        initialized = true;
        transportRef.current = transport;
        syncedRef.current = true;
        volumeRef.current = res.volume;
        mutedRef.current = res.muted;
        setSynced(true);
        setSource(res.source);
        setVolume(res.volume);
        setMuted(res.muted);
        return;
      }

      // Skip poll updates while user is actively dragging / clicking the web slider
      if (
        Date.now() < localLockUntilRef.current ||
        writeInFlightRef.current ||
        pendingWriteRef.current
      ) {
        return;
      }

      const prevVol = volumeRef.current;
      const prevMuted = mutedRef.current;
      const prevEff = prevMuted ? 0 : prevVol;
      const nextEff = res.muted ? 0 : res.volume;

      const volChanged = Math.abs(res.volume - prevVol) >= 0.015;
      const muteChanged = res.muted !== prevMuted;

      if (volChanged || muteChanged) {
        volumeRef.current = res.volume;
        mutedRef.current = res.muted;
        setVolume(res.volume);
        setMuted(res.muted);
        setSource(res.source);
        seqRef.current += 1;
        setExternalChange({
          seq: seqRef.current,
          prevEffective: prevEff,
          nextEffective: nextEff,
          prevMuted,
          nextMuted: res.muted,
        });
      }
    };

    const discoverTransport = async (): Promise<void> => {
      const preferBridge = clientDesktopOs !== null && readPreferBridgeFlag();

      if (preferBridge) {
        const bridgeRes = await fetchLocalBridgeVolume(450);
        if (!active) return;
        if (bridgeRes) {
          consecutiveFailures = 0;
          awaitingBridgeFocusRef.current = false;
          adoptState(bridgeRes, "bridge");
          return;
        }
      }

      // Check direct host OS endpoint (works automatically on Mac/Windows/Linux host machine)
      try {
        const serverRes = await api.systemVolume();
        if (!active) return;
        if (serverRes.supported && serverRes.source !== "browser") {
          consecutiveFailures = 0;
          adoptState(serverRes, "server");
          return;
        }
      } catch {
        // Continue to optional desktop local bridge probe
      }

      // Remote desktop PC (e.g. Windows/Linux laptop visiting a Mac-hosted server): probe local bridge once
      if (clientDesktopOs !== null && !preferBridge) {
        const bridgeRes = await fetchLocalBridgeVolume(450);
        if (!active) return;
        if (bridgeRes) {
          writePreferBridgeFlag(true);
          consecutiveFailures = 0;
          awaitingBridgeFocusRef.current = false;
          adoptState(bridgeRes, "bridge");
          return;
        }
      }

      syncedRef.current = false;
      transportRef.current = "none";
      setSynced(false);
      setSource("browser");
    };

    const pollOnce = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      try {
        const currentTransport = transportRef.current;
        if (currentTransport === "none") {
          await discoverTransport();
          return;
        }

        const res =
          currentTransport === "bridge"
            ? await fetchLocalBridgeVolume(650)
            : await api.systemVolume().catch(() => null);
        if (!active) return;

        if (!res || !res.supported || res.source === "browser") {
          consecutiveFailures += 1;
          if (currentTransport === "server" || consecutiveFailures >= 3) {
            syncedRef.current = false;
            transportRef.current = "none";
            setSynced(false);
            setSource("browser");
          }
          return;
        }

        consecutiveFailures = 0;
        adoptState(res, currentTransport);
      } finally {
        inFlight = false;
        scheduleNext();
      }
    };

    const onVisibilityOrFocus = () => {
      if (!active) return;
      if (document.visibilityState === "hidden") {
        if (pollTimer !== null) {
          window.clearTimeout(pollTimer);
          pollTimer = null;
        }
        return;
      }
      if (syncedRef.current || awaitingBridgeFocusRef.current) {
        void pollOnce();
      }
    };

    if (bootSeededRef.current && transportRef.current === "server") {
      bootSeededRef.current = false;
      initialized = true;
      scheduleNext();
    } else {
      void pollOnce();
    }
    document.addEventListener("visibilitychange", onVisibilityOrFocus);
    window.addEventListener("focus", onVisibilityOrFocus);

    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisibilityOrFocus);
      window.removeEventListener("focus", onVisibilityOrFocus);
      if (pollTimer !== null) window.clearTimeout(pollTimer);
      if (writeTimerRef.current !== null) {
        window.clearTimeout(writeTimerRef.current);
        writeTimerRef.current = null;
      }
    };
  }, [clientDesktopOs, hardwareVolumeOnly, reconnectNonce, userId]);

  return {
    synced,
    source,
    hardwareVolumeOnly,
    clientDesktopOs,
    volume,
    muted,
    externalChange,
    setSystemVolume,
    setSystemMuted,
    connectLocalBridge,
  };
}
