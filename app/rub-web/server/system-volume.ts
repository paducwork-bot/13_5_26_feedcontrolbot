import { type ChildProcessByStdio, execFile, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import type { DesktopOs, SystemVolumeState, SystemVolumeUpdate } from "../shared/contracts.js";

const execFileAsync = promisify(execFile);

const OSASCRIPT_BIN = "/usr/bin/osascript";
const READ_CACHE_MS = 250;
const EXEC_TIMEOUT_MS = 1800;
const WINDOWS_INIT_TIMEOUT_MS = 6000;
const WINDOWS_CMD_TIMEOUT_MS = 1500;

export const BROWSER_FALLBACK_VOLUME: SystemVolumeState = Object.freeze({
  supported: false,
  volume: 1,
  muted: false,
  source: "browser",
});

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * Check whether the User-Agent indicates a mobile phone or tablet.
 */
export function isMobileUserAgent(userAgent: string | undefined): boolean {
  if (!userAgent) return false;
  return /iPhone|iPad|iPod|Android|Mobile/i.test(userAgent);
}

/**
 * Identify the desktop OS from a browser User-Agent string (explicitly excluding mobile devices).
 */
export function detectDesktopClientOs(userAgent: string | undefined): DesktopOs | null {
  if (!userAgent || isMobileUserAgent(userAgent)) return null;
  if (/Macintosh|Mac OS X/i.test(userAgent)) return "macos";
  if (/Windows NT|Win64|Win32|WOW64/i.test(userAgent)) return "windows";
  if (/Linux|X11|CrOS/i.test(userAgent)) return "linux";
  return null;
}

/**
 * Check whether the browser User-Agent belongs to a macOS desktop client.
 */
export function isMacDesktopUserAgent(userAgent: string | undefined): boolean {
  return detectDesktopClientOs(userAgent) === "macos";
}

/**
 * Map Node.js `process.platform` to our desktop volume OS identifier.
 */
export function hostPlatformToDesktopOs(
  platform: NodeJS.Platform = process.platform,
): DesktopOs | null {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  return null;
}

/**
 * Parse AppleScript `get volume settings` output, e.g.:
 * `output volume:56, input volume:50, alert volume:100, output muted:false`
 */
export function parseMacOsVolumeSettings(raw: string): SystemVolumeState {
  const volMatch = /output\s+volume\s*:\s*([^,\r\n]+)/i.exec(raw);
  const muteMatch = /output\s+muted\s*:\s*(true|false)/i.exec(raw);
  if (!volMatch) return { ...BROWSER_FALLBACK_VOLUME };
  const rawVol = volMatch[1]?.trim() ?? "";
  if (!rawVol || /missing\s+value/i.test(rawVol)) return { ...BROWSER_FALLBACK_VOLUME };
  const parsedPct = Number(rawVol);
  if (!Number.isFinite(parsedPct)) return { ...BROWSER_FALLBACK_VOLUME };
  const volume = Number(clamp01(parsedPct / 100).toFixed(2));
  const muted = muteMatch ? muteMatch[1]?.toLowerCase() === "true" : volume <= 0;
  return { supported: true, volume, muted, source: "macos" };
}

/**
 * Parse Windows PowerShell CoreAudio worker output line, e.g.:
 * `VOL:56,MUTED:0` or `UNSUPPORTED`
 */
export function parseWindowsVolumeLine(raw: string): SystemVolumeState {
  const match = /VOL:(-?\d+(?:\.\d+)?),MUTED:(0|1)/i.exec(raw.trim());
  if (!match) return { ...BROWSER_FALLBACK_VOLUME };
  const pct = Number(match[1]);
  if (!Number.isFinite(pct)) return { ...BROWSER_FALLBACK_VOLUME };
  const volume = Number(clamp01(pct / 100).toFixed(2));
  const muted = match[2] === "1";
  return { supported: true, volume, muted, source: "windows" };
}

/**
 * Parse Linux PipeWire `wpctl get-volume @DEFAULT_AUDIO_SINK@` output, e.g.:
 * `Volume: 0.65` or `Volume: 0.65 [MUTED]`
 */
export function parseWpctlVolumeOutput(raw: string): SystemVolumeState {
  const match = /Volume:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(raw);
  if (!match) return { ...BROWSER_FALLBACK_VOLUME };
  const scalar = Number(match[1]);
  if (!Number.isFinite(scalar)) return { ...BROWSER_FALLBACK_VOLUME };
  const volume = Number(clamp01(scalar).toFixed(2));
  const muted = /\[MUTED\]/i.test(raw);
  return { supported: true, volume, muted, source: "linux" };
}

/**
 * Parse Linux PulseAudio `pactl get-sink-volume` + `pactl get-sink-mute` outputs.
 */
export function parsePactlVolumeOutput(volRaw: string, muteRaw: string): SystemVolumeState {
  const pctMatch = /(\d+)%/.exec(volRaw);
  if (!pctMatch) return { ...BROWSER_FALLBACK_VOLUME };
  const pct = Number(pctMatch[1]);
  if (!Number.isFinite(pct)) return { ...BROWSER_FALLBACK_VOLUME };
  const volume = Number(clamp01(pct / 100).toFixed(2));
  const muted = /Mute:\s*yes/i.test(muteRaw);
  return { supported: true, volume, muted, source: "linux" };
}

/**
 * Parse Linux ALSA `amixer sget Master` output, e.g.:
 * `Front Left: Playback 42 [65%] [-16.50dB] [on]`
 */
export function parseAmixerVolumeOutput(raw: string): SystemVolumeState {
  const pctMatch = /\[(\d+)%\]/.exec(raw);
  if (!pctMatch) return { ...BROWSER_FALLBACK_VOLUME };
  const pct = Number(pctMatch[1]);
  if (!Number.isFinite(pct)) return { ...BROWSER_FALLBACK_VOLUME };
  const volume = Number(clamp01(pct / 100).toFixed(2));
  const offMatch = /\[(off|on)\]/i.exec(raw);
  const muted = offMatch ? offMatch[1]?.toLowerCase() === "off" : volume <= 0;
  return { supported: true, volume, muted, source: "linux" };
}

export interface SystemVolumeAdapter {
  read(): Promise<SystemVolumeState>;
  write(update: SystemVolumeUpdate): Promise<SystemVolumeState>;
  close?(): Promise<void> | void;
}

/**
 * Shared read-cache + latest-wins write serializer so rapid slider drags never queue up stale writes.
 */
abstract class SerializedSystemVolumeAdapter implements SystemVolumeAdapter {
  private cached: { state: SystemVolumeState; fetchedAtMs: number } | null = null;
  private readInFlight: Promise<SystemVolumeState> | null = null;
  private writeRunning = false;
  private pendingWrite: SystemVolumeUpdate | null = null;
  private pendingResolvers: Array<(state: SystemVolumeState) => void> = [];

  protected abstract isHostSupported(): boolean;
  protected abstract execRead(): Promise<SystemVolumeState>;
  protected abstract execWrite(update: SystemVolumeUpdate): Promise<SystemVolumeState>;

  async read(): Promise<SystemVolumeState> {
    if (!this.isHostSupported()) return { ...BROWSER_FALLBACK_VOLUME };
    const now = Date.now();
    if (this.cached && now - this.cached.fetchedAtMs < READ_CACHE_MS) {
      return this.cached.state;
    }
    if (this.readInFlight) return this.readInFlight;
    this.readInFlight = this.execRead()
      .then((state) => {
        this.cached = { state, fetchedAtMs: Date.now() };
        return state;
      })
      .catch(() => {
        const fallback = { ...BROWSER_FALLBACK_VOLUME };
        this.cached = { state: fallback, fetchedAtMs: Date.now() };
        return fallback;
      })
      .finally(() => {
        this.readInFlight = null;
      });
    return this.readInFlight;
  }

  async write(update: SystemVolumeUpdate): Promise<SystemVolumeState> {
    if (!this.isHostSupported()) return { ...BROWSER_FALLBACK_VOLUME };
    this.pendingWrite = {
      ...(this.pendingWrite ?? {}),
      ...update,
    };
    return new Promise<SystemVolumeState>((resolve) => {
      this.pendingResolvers.push(resolve);
      if (!this.writeRunning) {
        void this.drainWrites();
      }
    });
  }

  private async drainWrites(): Promise<void> {
    this.writeRunning = true;
    try {
      while (this.pendingWrite) {
        const nextUpdate = this.pendingWrite;
        const batchResolvers = this.pendingResolvers;
        this.pendingWrite = null;
        this.pendingResolvers = [];

        let state: SystemVolumeState;
        try {
          state = await this.execWrite(nextUpdate);
        } catch {
          state = await this.execRead().catch(() => ({ ...BROWSER_FALLBACK_VOLUME }));
        }
        this.cached = { state, fetchedAtMs: Date.now() };
        for (const resolve of batchResolvers) {
          resolve(state);
        }
      }
    } finally {
      this.writeRunning = false;
      if (this.pendingWrite) {
        void this.drainWrites();
      }
    }
  }

  close(): void {
    // Subclasses with persistent child processes override this
  }
}

/**
 * macOS CoreAudio controller backed by `/usr/bin/osascript` (never uses shell interpolation).
 */
export class MacOsSystemVolumeAdapter extends SerializedSystemVolumeAdapter {
  protected isHostSupported(): boolean {
    return process.platform === "darwin";
  }

  protected async execRead(): Promise<SystemVolumeState> {
    const { stdout } = await execFileAsync(OSASCRIPT_BIN, ["-e", "get volume settings"], {
      timeout: EXEC_TIMEOUT_MS,
    });
    return parseMacOsVolumeSettings(stdout);
  }

  protected async execWrite(update: SystemVolumeUpdate): Promise<SystemVolumeState> {
    const args: string[] = [];
    let volPct: number | undefined;

    if (typeof update.volume === "number" && Number.isFinite(update.volume)) {
      volPct = Math.round(clamp01(update.volume) * 100);
      args.push("-e", `set volume output volume ${volPct}`);
    }

    if (typeof update.muted === "boolean") {
      args.push(
        "-e",
        update.muted ? "set volume with output muted" : "set volume without output muted",
      );
    } else if (volPct !== undefined) {
      args.push(
        "-e",
        volPct <= 0 ? "set volume with output muted" : "set volume without output muted",
      );
    }

    if (args.length === 0) return this.execRead();
    args.push("-e", "get volume settings");

    const { stdout } = await execFileAsync(OSASCRIPT_BIN, args, {
      timeout: EXEC_TIMEOUT_MS,
    });
    return parseMacOsVolumeSettings(stdout);
  }
}

/**
 * C# 5.0 CoreAudio COM helper (compatible with built-in Windows PowerShell 5.1 & PowerShell 7+).
 * Re-queries the default render endpoint on each call so plugging in headphones/BT speakers works live.
 */
export const WINDOWS_COREAUDIO_CSHARP = String.raw`
using System;
using System.Globalization;
using System.Runtime.InteropServices;

namespace RubAudio {
  [ComImport]
  [Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  internal class MMDeviceEnumeratorComObject { }

  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
  }

  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IMMDevice {
    int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object interfacePointer);
  }

  [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IAudioEndpointVolume {
    int RegisterControlChangeNotify(IntPtr pNotify);
    int UnregisterControlChangeNotify(IntPtr pNotify);
    int GetChannelCount(out uint pnChannelCount);
    int SetMasterVolumeLevel(float fLevelDB, ref Guid pguidEventContext);
    int SetMasterVolumeLevelScalar(float fLevel, ref Guid pguidEventContext);
    int GetMasterVolumeLevel(out float pfLevelDB);
    int GetMasterVolumeLevelScalar(out float pfLevel);
    int SetChannelVolumeLevel(uint nChannel, float fLevelDB, ref Guid pguidEventContext);
    int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, ref Guid pguidEventContext);
    int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
    int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid pguidEventContext);
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
  }

  public static class MasterVolume {
    private static readonly object SyncRoot = new object();
    private static Guid IidEndpointVolume = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");

    public static bool TryRead(out int pct, out bool muted) {
      pct = 100;
      muted = false;
      lock (SyncRoot) {
        IMMDeviceEnumerator enumerator = null;
        IMMDevice device = null;
        IAudioEndpointVolume vol = null;
        try {
          enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
          int hr = enumerator.GetDefaultAudioEndpoint(0, 1, out device);
          if (hr != 0 || device == null) return false;
          object obj;
          Guid iid = IidEndpointVolume;
          hr = device.Activate(ref iid, 23, IntPtr.Zero, out obj);
          if (hr != 0 || obj == null) return false;
          vol = (IAudioEndpointVolume)obj;
          float scalar;
          bool isMuted;
          if (vol.GetMasterVolumeLevelScalar(out scalar) != 0) return false;
          if (vol.GetMute(out isMuted) != 0) return false;
          if (scalar < 0f) scalar = 0f;
          if (scalar > 1f) scalar = 1f;
          pct = (int)Math.Round(scalar * 100f);
          muted = isMuted;
          return true;
        } catch {
          return false;
        } finally {
          if (vol != null) Marshal.ReleaseComObject(vol);
          if (device != null) Marshal.ReleaseComObject(device);
          if (enumerator != null) Marshal.ReleaseComObject(enumerator);
        }
      }
    }

    public static bool TryWrite(int setPct, int setMute, out int pct, out bool muted) {
      pct = 100;
      muted = false;
      lock (SyncRoot) {
        IMMDeviceEnumerator enumerator = null;
        IMMDevice device = null;
        IAudioEndpointVolume vol = null;
        try {
          enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
          int hr = enumerator.GetDefaultAudioEndpoint(0, 1, out device);
          if (hr != 0 || device == null) return false;
          object obj;
          Guid iid = IidEndpointVolume;
          hr = device.Activate(ref iid, 23, IntPtr.Zero, out obj);
          if (hr != 0 || obj == null) return false;
          vol = (IAudioEndpointVolume)obj;
          Guid ctx = Guid.Empty;
          if (setPct >= 0) {
            float scalar = Math.Max(0f, Math.Min(1f, setPct / 100f));
            vol.SetMasterVolumeLevelScalar(scalar, ref ctx);
          }
          if (setMute == 0 || setMute == 1) {
            vol.SetMute(setMute == 1, ref ctx);
          }
          float curScalar;
          bool curMuted;
          if (vol.GetMasterVolumeLevelScalar(out curScalar) != 0) return false;
          if (vol.GetMute(out curMuted) != 0) return false;
          pct = (int)Math.Round(Math.Max(0f, Math.Min(1f, curScalar)) * 100f);
          muted = curMuted;
          return true;
        } catch {
          return false;
        } finally {
          if (vol != null) Marshal.ReleaseComObject(vol);
          if (device != null) Marshal.ReleaseComObject(device);
          if (enumerator != null) Marshal.ReleaseComObject(enumerator);
        }
      }
    }

    public static string FormatLine(bool ok, int pct, bool muted) {
      if (!ok) return "UNSUPPORTED";
      return "VOL:" + pct.ToString(CultureInfo.InvariantCulture) + ",MUTED:" + (muted ? "1" : "0");
    }
  }
}
`;

const WINDOWS_WORKER_SCRIPT = [
  `$ErrorActionPreference = 'Stop'`,
  `Add-Type -TypeDefinition @'`,
  WINDOWS_COREAUDIO_CSHARP,
  `'@ -Language CSharp`,
  `[Console]::Out.WriteLine('READY')`,
  `[Console]::Out.Flush()`,
  `while (($line = [Console]::In.ReadLine()) -ne $null) {`,
  `  $cmd = $line.Trim()`,
  `  if ($cmd -eq 'QUIT') { break }`,
  `  $pct = 0; $muted = $false`,
  `  if ($cmd -eq 'GET') {`,
  `    $ok = [RubAudio.MasterVolume]::TryRead([ref]$pct, [ref]$muted)`,
  `    [Console]::Out.WriteLine([RubAudio.MasterVolume]::FormatLine($ok, $pct, $muted))`,
  `    [Console]::Out.Flush()`,
  `  } elseif ($cmd -match '^SET (-?\d+) (-?\d+)$') {`,
  `    $ok = [RubAudio.MasterVolume]::TryWrite([int]$Matches[1], [int]$Matches[2], [ref]$pct, [ref]$muted)`,
  `    [Console]::Out.WriteLine([RubAudio.MasterVolume]::FormatLine($ok, $pct, $muted))`,
  `    [Console]::Out.Flush()`,
  `  } else {`,
  `    [Console]::Out.WriteLine('UNSUPPORTED')`,
  `    [Console]::Out.Flush()`,
  `  }`,
  `}`,
].join("\n");

/**
 * Windows CoreAudio (`IAudioEndpointVolume`) controller using a single persistent `powershell.exe`
 * process for sub-5ms 2-way reads/writes with zero third-party npm packages.
 */
export class WindowsSystemVolumeAdapter extends SerializedSystemVolumeAdapter {
  private proc: ChildProcessByStdio<Writable, Readable, null> | null = null;
  private stdoutBuf = "";
  private lineQueue: Array<{
    resolve: (line: string) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private commandChain: Promise<void> = Promise.resolve();
  private initPromise: Promise<void> | null = null;

  protected isHostSupported(): boolean {
    return process.platform === "win32";
  }

  private ensureWorker(): Promise<void> {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.initPromise ?? Promise.resolve();
    }
    this.initPromise = new Promise<void>((resolve, reject) => {
      const encoded = Buffer.from(WINDOWS_WORKER_SCRIPT, "utf16le").toString("base64");
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
      );
      this.proc = child;
      this.stdoutBuf = "";

      const handleData = (chunk: Buffer) => {
        this.stdoutBuf += chunk.toString("utf8");
        let idx = this.stdoutBuf.indexOf("\n");
        while (idx !== -1) {
          const line = this.stdoutBuf.slice(0, idx).replace(/\r$/, "");
          this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
          const waiter = this.lineQueue.shift();
          if (waiter) {
            clearTimeout(waiter.timer);
            waiter.resolve(line);
          }
          idx = this.stdoutBuf.indexOf("\n");
        }
      };

      const failAll = (reason: string) => {
        if (this.proc === child) this.proc = null;
        this.initPromise = null;
        while (this.lineQueue.length > 0) {
          const waiter = this.lineQueue.shift();
          if (waiter) {
            clearTimeout(waiter.timer);
            waiter.reject(new Error(reason));
          }
        }
      };

      child.stdout.on("data", handleData);
      child.on("error", () => failAll("windows volume worker spawn failed"));
      child.on("exit", () => failAll("windows volume worker exited"));

      this.waitNextLine(WINDOWS_INIT_TIMEOUT_MS)
        .then((line) => {
          if (line.trim() === "READY") resolve();
          else reject(new Error(`unexpected worker handshake: ${line}`));
        })
        .catch((err) => {
          this.close();
          reject(err);
        });
    });
    return this.initPromise;
  }

  private waitNextLine(timeoutMs: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.lineQueue.indexOf(entry);
          if (idx !== -1) this.lineQueue.splice(idx, 1);
          reject(new Error("windows volume worker timeout"));
        }, timeoutMs),
      };
      this.lineQueue.push(entry);
    });
  }

  private sendCommand(command: string): Promise<string> {
    let resultResolve!: (line: string) => void;
    let resultReject!: (err: Error) => void;
    const resultPromise = new Promise<string>((resolve, reject) => {
      resultResolve = resolve;
      resultReject = reject;
    });

    this.commandChain = this.commandChain
      .then(async () => {
        await this.ensureWorker();
        if (!this.proc || !this.proc.stdin.writable) {
          throw new Error("windows volume worker unavailable");
        }
        const responsePromise = this.waitNextLine(WINDOWS_CMD_TIMEOUT_MS);
        this.proc.stdin.write(`${command}\n`);
        const line = await responsePromise;
        resultResolve(line);
      })
      .catch((err) => {
        resultReject(err instanceof Error ? err : new Error(String(err)));
      });

    return resultPromise;
  }

  protected async execRead(): Promise<SystemVolumeState> {
    const line = await this.sendCommand("GET");
    return parseWindowsVolumeLine(line);
  }

  protected async execWrite(update: SystemVolumeUpdate): Promise<SystemVolumeState> {
    const pctArg =
      typeof update.volume === "number" && Number.isFinite(update.volume)
        ? Math.round(clamp01(update.volume) * 100)
        : -1;
    let muteArg = -1;
    if (typeof update.muted === "boolean") {
      muteArg = update.muted ? 1 : 0;
    } else if (pctArg >= 0) {
      muteArg = pctArg <= 0 ? 1 : 0;
    }
    if (pctArg < 0 && muteArg < 0) return this.execRead();
    const line = await this.sendCommand(`SET ${pctArg} ${muteArg}`);
    return parseWindowsVolumeLine(line);
  }

  override close(): void {
    const child = this.proc;
    this.proc = null;
    this.initPromise = null;
    if (child && !child.killed) {
      try {
        child.stdin.write("QUIT\n");
        child.stdin.end();
      } catch {
        // Ignore write-after-close
      }
      child.kill();
    }
  }
}

type LinuxMixerBackend = "wpctl" | "pactl" | "amixer" | "none";

/**
 * Linux audio controller with automatic detection across PipeWire (`wpctl`),
 * PulseAudio (`pactl`), and ALSA (`amixer`).
 */
export class LinuxSystemVolumeAdapter extends SerializedSystemVolumeAdapter {
  private backend: LinuxMixerBackend | null = null;

  protected isHostSupported(): boolean {
    return process.platform === "linux";
  }

  private async detectBackend(): Promise<LinuxMixerBackend> {
    if (this.backend !== null) return this.backend;

    try {
      const { stdout } = await execFileAsync("wpctl", ["get-volume", "@DEFAULT_AUDIO_SINK@"], {
        timeout: EXEC_TIMEOUT_MS,
      });
      if (parseWpctlVolumeOutput(stdout).supported) {
        this.backend = "wpctl";
        return this.backend;
      }
    } catch {
      // Try next backend
    }

    try {
      const [vol, mute] = await Promise.all([
        execFileAsync("pactl", ["get-sink-volume", "@DEFAULT_SINK@"], { timeout: EXEC_TIMEOUT_MS }),
        execFileAsync("pactl", ["get-sink-mute", "@DEFAULT_SINK@"], { timeout: EXEC_TIMEOUT_MS }),
      ]);
      if (parsePactlVolumeOutput(vol.stdout, mute.stdout).supported) {
        this.backend = "pactl";
        return this.backend;
      }
    } catch {
      // Try next backend
    }

    try {
      const { stdout } = await execFileAsync("amixer", ["sget", "Master"], {
        timeout: EXEC_TIMEOUT_MS,
      });
      if (parseAmixerVolumeOutput(stdout).supported) {
        this.backend = "amixer";
        return this.backend;
      }
    } catch {
      // No mixer found
    }

    this.backend = "none";
    return this.backend;
  }

  protected async execRead(): Promise<SystemVolumeState> {
    const backend = await this.detectBackend();
    if (backend === "wpctl") {
      const { stdout } = await execFileAsync("wpctl", ["get-volume", "@DEFAULT_AUDIO_SINK@"], {
        timeout: EXEC_TIMEOUT_MS,
      });
      return parseWpctlVolumeOutput(stdout);
    }
    if (backend === "pactl") {
      const [vol, mute] = await Promise.all([
        execFileAsync("pactl", ["get-sink-volume", "@DEFAULT_SINK@"], { timeout: EXEC_TIMEOUT_MS }),
        execFileAsync("pactl", ["get-sink-mute", "@DEFAULT_SINK@"], { timeout: EXEC_TIMEOUT_MS }),
      ]);
      return parsePactlVolumeOutput(vol.stdout, mute.stdout);
    }
    if (backend === "amixer") {
      const { stdout } = await execFileAsync("amixer", ["sget", "Master"], {
        timeout: EXEC_TIMEOUT_MS,
      });
      return parseAmixerVolumeOutput(stdout);
    }
    return { ...BROWSER_FALLBACK_VOLUME };
  }

  protected async execWrite(update: SystemVolumeUpdate): Promise<SystemVolumeState> {
    const backend = await this.detectBackend();
    if (backend === "none") return { ...BROWSER_FALLBACK_VOLUME };

    const volPct =
      typeof update.volume === "number" && Number.isFinite(update.volume)
        ? Math.round(clamp01(update.volume) * 100)
        : undefined;
    const muteTarget =
      typeof update.muted === "boolean"
        ? update.muted
        : volPct !== undefined
          ? volPct <= 0
          : undefined;

    if (backend === "wpctl") {
      if (volPct !== undefined) {
        await execFileAsync(
          "wpctl",
          ["set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", (volPct / 100).toFixed(2)],
          { timeout: EXEC_TIMEOUT_MS },
        );
      }
      if (muteTarget !== undefined) {
        await execFileAsync("wpctl", ["set-mute", "@DEFAULT_AUDIO_SINK@", muteTarget ? "1" : "0"], {
          timeout: EXEC_TIMEOUT_MS,
        });
      }
      return this.execRead();
    }

    if (backend === "pactl") {
      if (volPct !== undefined) {
        await execFileAsync("pactl", ["set-sink-volume", "@DEFAULT_SINK@", `${volPct}%`], {
          timeout: EXEC_TIMEOUT_MS,
        });
      }
      if (muteTarget !== undefined) {
        await execFileAsync("pactl", ["set-sink-mute", "@DEFAULT_SINK@", muteTarget ? "1" : "0"], {
          timeout: EXEC_TIMEOUT_MS,
        });
      }
      return this.execRead();
    }

    const args = ["sset", "Master"];
    if (volPct !== undefined) args.push(`${volPct}%`);
    if (muteTarget !== undefined) args.push(muteTarget ? "mute" : "unmute");
    if (args.length > 2) {
      await execFileAsync("amixer", args, { timeout: EXEC_TIMEOUT_MS });
    }
    return this.execRead();
  }
}

class UnsupportedSystemVolumeAdapter implements SystemVolumeAdapter {
  async read(): Promise<SystemVolumeState> {
    return { ...BROWSER_FALLBACK_VOLUME };
  }
  async write(): Promise<SystemVolumeState> {
    return { ...BROWSER_FALLBACK_VOLUME };
  }
}

/**
 * Create the native system-volume adapter matching the current host OS (macOS, Windows, or Linux).
 */
export function createHostSystemVolumeAdapter(
  platform: NodeJS.Platform = process.platform,
): SystemVolumeAdapter {
  if (platform === "darwin") return new MacOsSystemVolumeAdapter();
  if (platform === "win32") return new WindowsSystemVolumeAdapter();
  if (platform === "linux") return new LinuxSystemVolumeAdapter();
  return new UnsupportedSystemVolumeAdapter();
}
