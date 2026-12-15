import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import {
  type DesktopOs,
  SYSTEM_VOLUME_BRIDGE_PORT,
  systemVolumeUpdateSchema,
} from "../shared/contracts.js";
import {
  createHostSystemVolumeAdapter,
  type SystemVolumeAdapter,
  WINDOWS_COREAUDIO_CSHARP,
} from "./system-volume.js";

const MAX_BODY_BYTES = 4096;

export interface BridgeScriptArtifact {
  filename: string;
  contentType: string;
  body: string;
}

export function sanitizeAllowedOrigins(origins: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of origins) {
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
      if (
        parsed.protocol === "http:" &&
        parsed.hostname !== "127.0.0.1" &&
        parsed.hostname !== "localhost" &&
        parsed.hostname !== "[::1]"
      ) {
        continue;
      }
      unique.add(parsed.origin);
    } catch {
      // Ignore malformed origins
    }
  }
  unique.add("http://127.0.0.1:3220");
  unique.add("http://localhost:3220");
  return [...unique];
}

function escapeCSharpString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildWindowsBridgeCmd(allowedOrigins: readonly string[], port: number): string {
  const originsArray = allowedOrigins.map((o) => `"${escapeCSharpString(o)}"`).join(", ");

  const csharpServer = String.raw`
namespace RubAudio {
  using System;
  using System.Collections.Generic;
  using System.Globalization;
  using System.IO;
  using System.Net;
  using System.Net.Sockets;
  using System.Text;
  using System.Text.RegularExpressions;
  using System.Threading;

  public static class LoopbackBridge {
    private static readonly HashSet<string> AllowedOrigins = new HashSet<string>(
      new string[] { ${originsArray} },
      StringComparer.OrdinalIgnoreCase
    );
    private static readonly Regex VolumeRegex = new Regex("\"volume\"\\s*:\\s*([0-9]+(?:\\.[0-9]+)?)", RegexOptions.IgnoreCase);
    private static readonly Regex MutedRegex = new Regex("\"muted\"\\s*:\\s*(true|false)", RegexOptions.IgnoreCase);

    public static void Run(int port) {
      TcpListener listener = new TcpListener(IPAddress.Loopback, port);
      listener.Start();
      Console.WriteLine("[rub-volume-sync] Ready on http://127.0.0.1:" + port.ToString(CultureInfo.InvariantCulture) + " (Windows CoreAudio)");
      while (true) {
        TcpClient client = listener.AcceptTcpClient();
        ThreadPool.QueueUserWorkItem(new WaitCallback(HandleClient), client);
      }
    }

    private static void HandleClient(object state) {
      TcpClient client = (TcpClient)state;
      try {
        client.ReceiveTimeout = 2500;
        client.SendTimeout = 2500;
        using (NetworkStream stream = client.GetStream()) {
          byte[] buf = new byte[8192];
          int total = 0;
          int headerEnd = -1;
          while (total < buf.Length) {
            int n = stream.Read(buf, total, buf.Length - total);
            if (n <= 0) break;
            total += n;
            headerEnd = FindHeaderEnd(buf, total);
            if (headerEnd >= 0) break;
          }
          if (headerEnd < 0) return;

          string headerText = Encoding.ASCII.GetString(buf, 0, headerEnd);
          string[] lines = headerText.Split(new string[] { "\r\n" }, StringSplitOptions.None);
          if (lines.Length == 0) return;
          string[] reqLine = lines[0].Split(' ');
          if (reqLine.Length < 2) return;
          string method = reqLine[0].ToUpperInvariant();
          string path = reqLine[1];
          int qIdx = path.IndexOf('?');
          if (qIdx >= 0) path = path.Substring(0, qIdx);

          string origin = "";
          int contentLength = 0;
          for (int i = 1; i < lines.Length; i++) {
            int colon = lines[i].IndexOf(':');
            if (colon <= 0) continue;
            string name = lines[i].Substring(0, colon).Trim().ToLowerInvariant();
            string val = lines[i].Substring(colon + 1).Trim();
            if (name == "origin") origin = val;
            else if (name == "content-length") {
              int parsedLen;
              if (int.TryParse(val, out parsedLen) && parsedLen > 0) {
                contentLength = Math.Min(parsedLen, 4096);
              }
            }
          }

          bool hasOrigin = !string.IsNullOrEmpty(origin);
          bool originAllowed = hasOrigin && AllowedOrigins.Contains(origin);
          string corsOrigin = originAllowed ? origin : "";

          if (method == "OPTIONS") {
            if (!originAllowed) {
              WriteResponse(stream, "403 Forbidden", "", "{\"error\":\"FORBIDDEN_ORIGIN\"}");
              return;
            }
            WriteResponse(stream, "204 No Content", corsOrigin, "");
            return;
          }

          if (hasOrigin && !originAllowed) {
            WriteResponse(stream, "403 Forbidden", "", "{\"error\":\"FORBIDDEN_ORIGIN\"}");
            return;
          }

          if (path != "/volume" && path != "/health") {
            WriteResponse(stream, "404 Not Found", corsOrigin, "{\"error\":\"NOT_FOUND\"}");
            return;
          }

          if (path == "/health") {
            WriteResponse(stream, "200 OK", corsOrigin, "{\"ok\":true,\"source\":\"windows\"}");
            return;
          }

          if (method == "GET") {
            int pct;
            bool muted;
            bool ok = MasterVolume.TryRead(out pct, out muted);
            WriteResponse(stream, "200 OK", corsOrigin, BuildStateJson(ok, pct, muted));
            return;
          }

          if (method == "PUT") {
            if (!originAllowed) {
              WriteResponse(stream, "403 Forbidden", "", "{\"error\":\"ORIGIN_REQUIRED\"}");
              return;
            }
            int bodyStart = headerEnd + 4;
            int bodyHave = Math.Max(0, total - bodyStart);
            byte[] bodyBytes = new byte[contentLength];
            if (contentLength > 0) {
              int copy = Math.Min(bodyHave, contentLength);
              if (copy > 0) {
                Buffer.BlockCopy(buf, bodyStart, bodyBytes, 0, copy);
              }
              int offset = copy;
              while (offset < contentLength) {
                int r = stream.Read(bodyBytes, offset, contentLength - offset);
                if (r <= 0) break;
                offset += r;
              }
            }
            string bodyText = Encoding.UTF8.GetString(bodyBytes);
            int setPct = -1;
            int setMute = -1;
            Match vm = VolumeRegex.Match(bodyText);
            if (vm.Success) {
              double v;
              if (double.TryParse(vm.Groups[1].Value, NumberStyles.Float, CultureInfo.InvariantCulture, out v)) {
                if (v < 0.0) v = 0.0;
                if (v > 1.0) v = 1.0;
                setPct = (int)Math.Round(v * 100.0);
              }
            }
            Match mm = MutedRegex.Match(bodyText);
            if (mm.Success) {
              setMute = string.Equals(mm.Groups[1].Value, "true", StringComparison.OrdinalIgnoreCase) ? 1 : 0;
            } else if (setPct >= 0) {
              setMute = setPct <= 0 ? 1 : 0;
            }
            if (setPct < 0 && setMute < 0) {
              WriteResponse(stream, "400 Bad Request", corsOrigin, "{\"error\":\"INVALID_VOLUME\"}");
              return;
            }
            int pct;
            bool muted;
            bool ok = MasterVolume.TryWrite(setPct, setMute, out pct, out muted);
            WriteResponse(stream, "200 OK", corsOrigin, BuildStateJson(ok, pct, muted));
            return;
          }

          WriteResponse(stream, "405 Method Not Allowed", corsOrigin, "{\"error\":\"METHOD_NOT_ALLOWED\"}");
        }
      } catch {
        // Ignore disconnected socket errors
      } finally {
        try { client.Close(); } catch { }
      }
    }

    private static int FindHeaderEnd(byte[] buf, int length) {
      for (int i = 0; i <= length - 4; i++) {
        if (buf[i] == 13 && buf[i + 1] == 10 && buf[i + 2] == 13 && buf[i + 3] == 10) {
          return i;
        }
      }
      return -1;
    }

    private static string BuildStateJson(bool ok, int pct, bool muted) {
      if (!ok) {
        return "{\"supported\":false,\"volume\":1,\"muted\":false,\"source\":\"browser\"}";
      }
      double vol = Math.Max(0.0, Math.Min(1.0, pct / 100.0));
      return "{\"supported\":true,\"volume\":" + vol.ToString("0.00", CultureInfo.InvariantCulture) +
        ",\"muted\":" + (muted ? "true" : "false") + ",\"source\":\"windows\"}";
    }

    private static void WriteResponse(NetworkStream stream, string status, string corsOrigin, string jsonBody) {
      byte[] body = Encoding.UTF8.GetBytes(jsonBody);
      StringBuilder sb = new StringBuilder();
      sb.Append("HTTP/1.1 ").Append(status).Append("\r\n");
      sb.Append("Cache-Control: no-store\r\n");
      sb.Append("Vary: Origin\r\n");
      if (!string.IsNullOrEmpty(corsOrigin)) {
        sb.Append("Access-Control-Allow-Origin: ").Append(corsOrigin).Append("\r\n");
        sb.Append("Access-Control-Allow-Methods: GET, PUT, OPTIONS\r\n");
        sb.Append("Access-Control-Allow-Headers: Content-Type\r\n");
        sb.Append("Access-Control-Allow-Private-Network: true\r\n");
      }
      if (body.Length > 0) {
        sb.Append("Content-Type: application/json; charset=utf-8\r\n");
      }
      sb.Append("Content-Length: ").Append(body.Length.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
      sb.Append("Connection: close\r\n\r\n");
      byte[] head = Encoding.ASCII.GetBytes(sb.ToString());
      stream.Write(head, 0, head.Length);
      if (body.Length > 0) {
        stream.Write(body, 0, body.Length);
      }
    }
  }
}
`;

  const lines = [
    "@echo off",
    "chcp 65001 >nul",
    "title Rub Volume Sync (Windows)",
    `echo [rub-volume-sync] Dang khoi dong dong bo am luong 2 chieu voi Windows CoreAudio (http://127.0.0.1:${port}) ...`,
    "echo [rub-volume-sync] Giu cua so nay mo khi xem Rub. Nhan Ctrl+C de dung.",
    'set "RUB_BRIDGE_FILE=%~f0"',
    `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$raw = Get-Content -LiteralPath $env:RUB_BRIDGE_FILE -Raw -Encoding UTF8; $marker = '(?m)^#RUB_' + 'PS_START\\r?$'; $parts = $raw -split $marker, 2; Invoke-Expression $parts[1]"`,
    "pause",
    "exit /b",
    "#RUB_PS_START",
    "$ErrorActionPreference = 'Stop'",
    "$src = @'",
    WINDOWS_COREAUDIO_CSHARP,
    csharpServer,
    "'@",
    "Add-Type -TypeDefinition $src -Language CSharp",
    `[RubAudio.LoopbackBridge]::Run(${port})`,
  ];

  return `${lines.join("\n").replace(/\r?\n/g, "\r\n")}\r\n`;
}

function buildPythonPosixBridgeScript(
  osKind: "macos" | "linux",
  allowedOrigins: readonly string[],
  port: number,
): string {
  const originsLiteral = JSON.stringify(allowedOrigins);
  const title = osKind === "macos" ? "macOS CoreAudio" : "Linux PipeWire/PulseAudio/ALSA";

  const pyBody = `import json, re, subprocess, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

ALLOWED_ORIGINS = set(${originsLiteral})
OS_KIND = ${JSON.stringify(osKind)}
PORT = ${port}

def fallback():
    return {"supported": False, "volume": 1.0, "muted": False, "source": "browser"}

def read_macos():
    try:
        out = subprocess.check_output(["/usr/bin/osascript", "-e", "get volume settings"], text=True, timeout=2)
    except Exception:
        return fallback()
    vm = re.search(r"output\\s+volume\\s*:\\s*([^,\\r\\n]+)", out, re.I)
    mm = re.search(r"output\\s+muted\\s*:\\s*(true|false)", out, re.I)
    if not vm or "missing value" in vm.group(1).lower():
        return fallback()
    vol = round(max(0.0, min(1.0, float(vm.group(1).strip()) / 100.0)), 2)
    muted = (mm.group(1).lower() == "true") if mm else (vol <= 0.0)
    return {"supported": True, "volume": vol, "muted": muted, "source": "macos"}

def write_macos(volume, muted):
    args = ["/usr/bin/osascript"]
    if volume is not None:
        pct = int(round(max(0.0, min(1.0, float(volume))) * 100))
        args += ["-e", f"set volume output volume {pct}"]
        if muted is None:
            muted = pct <= 0
    if muted is not None:
        args += ["-e", "set volume with output muted" if muted else "set volume without output muted"]
    args += ["-e", "get volume settings"]
    try:
        out = subprocess.check_output(args, text=True, timeout=2)
        vm = re.search(r"output\\s+volume\\s*:\\s*([^,\\r\\n]+)", out, re.I)
        mm = re.search(r"output\\s+muted\\s*:\\s*(true|false)", out, re.I)
        if not vm or "missing value" in vm.group(1).lower():
            return fallback()
        vol = round(max(0.0, min(1.0, float(vm.group(1).strip()) / 100.0)), 2)
        is_muted = (mm.group(1).lower() == "true") if mm else (vol <= 0.0)
        return {"supported": True, "volume": vol, "muted": is_muted, "source": "macos"}
    except Exception:
        return read_macos()

LINUX_BACKEND = None

def detect_linux_backend():
    global LINUX_BACKEND
    if LINUX_BACKEND is not None:
        return LINUX_BACKEND
    for name, cmd in (
        ("wpctl", ["wpctl", "get-volume", "@DEFAULT_AUDIO_SINK@"]),
        ("pactl", ["pactl", "get-sink-volume", "@DEFAULT_SINK@"]),
        ("amixer", ["amixer", "sget", "Master"]),
    ):
        try:
            subprocess.check_output(cmd, text=True, timeout=2, stderr=subprocess.DEVNULL)
            LINUX_BACKEND = name
            return name
        except Exception:
            continue
    LINUX_BACKEND = "none"
    return "none"

def read_linux():
    backend = detect_linux_backend()
    try:
        if backend == "wpctl":
            out = subprocess.check_output(["wpctl", "get-volume", "@DEFAULT_AUDIO_SINK@"], text=True, timeout=2)
            m = re.search(r"Volume:\\s*([0-9]+(?:\\.[0-9]+)?)", out, re.I)
            if not m:
                return fallback()
            return {"supported": True, "volume": round(max(0.0, min(1.0, float(m.group(1)))), 2), "muted": "[MUTED]" in out.upper(), "source": "linux"}
        if backend == "pactl":
            vout = subprocess.check_output(["pactl", "get-sink-volume", "@DEFAULT_SINK@"], text=True, timeout=2)
            mout = subprocess.check_output(["pactl", "get-sink-mute", "@DEFAULT_SINK@"], text=True, timeout=2)
            m = re.search(r"(\\d+)%", vout)
            if not m:
                return fallback()
            return {"supported": True, "volume": round(max(0.0, min(1.0, float(m.group(1)) / 100.0)), 2), "muted": bool(re.search(r"Mute:\\s*yes", mout, re.I)), "source": "linux"}
        if backend == "amixer":
            out = subprocess.check_output(["amixer", "sget", "Master"], text=True, timeout=2)
            m = re.search(r"\\[(\\d+)%\\]", out)
            if not m:
                return fallback()
            vol = round(max(0.0, min(1.0, float(m.group(1)) / 100.0)), 2)
            om = re.search(r"\\[(on|off)\\]", out, re.I)
            return {"supported": True, "volume": vol, "muted": (om.group(1).lower() == "off") if om else (vol <= 0.0), "source": "linux"}
    except Exception:
        pass
    return fallback()

def write_linux(volume, muted):
    backend = detect_linux_backend()
    pct = int(round(max(0.0, min(1.0, float(volume))) * 100)) if volume is not None else None
    if muted is None and pct is not None:
        muted = pct <= 0
    try:
        if backend == "wpctl":
            if pct is not None:
                subprocess.check_call(["wpctl", "set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", f"{pct / 100.0:.2f}"], timeout=2)
            if muted is not None:
                subprocess.check_call(["wpctl", "set-mute", "@DEFAULT_AUDIO_SINK@", "1" if muted else "0"], timeout=2)
        elif backend == "pactl":
            if pct is not None:
                subprocess.check_call(["pactl", "set-sink-volume", "@DEFAULT_SINK@", f"{pct}%"], timeout=2)
            if muted is not None:
                subprocess.check_call(["pactl", "set-sink-mute", "@DEFAULT_SINK@", "1" if muted else "0"], timeout=2)
        elif backend == "amixer":
            cmd = ["amixer", "sset", "Master"]
            if pct is not None:
                cmd.append(f"{pct}%")
            if muted is not None:
                cmd.append("mute" if muted else "unmute")
            if len(cmd) > 3:
                subprocess.check_call(cmd, timeout=2, stdout=subprocess.DEVNULL)
    except Exception:
        pass
    return read_linux()

def read_state():
    return read_macos() if OS_KIND == "macos" else read_linux()

def write_state(volume, muted):
    return write_macos(volume, muted) if OS_KIND == "macos" else write_linux(volume, muted)

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return

    def _cors_origin(self):
        origin = self.headers.get("Origin", "").strip()
        if not origin:
            return None, True
        return (origin, True) if origin in ALLOWED_ORIGINS else (None, False)

    def _send(self, code, payload, origin):
        body = json.dumps(payload).encode("utf-8") if payload is not None else b""
        self.send_response(code)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Vary", "Origin")
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Methods", "GET, PUT, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")
        if body:
            self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_OPTIONS(self):
        origin, ok = self._cors_origin()
        if not origin or not ok:
            self._send(403, {"error": "FORBIDDEN_ORIGIN"}, None)
            return
        self._send(204, None, origin)

    def do_GET(self):
        origin, ok = self._cors_origin()
        if not ok:
            self._send(403, {"error": "FORBIDDEN_ORIGIN"}, None)
            return
        path = urlsplit(self.path).path
        if path == "/health":
            self._send(200, {"ok": True, "source": OS_KIND}, origin)
            return
        if path != "/volume":
            self._send(404, {"error": "NOT_FOUND"}, origin)
            return
        self._send(200, read_state(), origin)

    def do_PUT(self):
        origin, ok = self._cors_origin()
        if not origin or not ok:
            self._send(403, {"error": "ORIGIN_REQUIRED"}, None)
            return
        if urlsplit(self.path).path != "/volume":
            self._send(404, {"error": "NOT_FOUND"}, origin)
            return
        try:
            length = max(0, min(int(self.headers.get("Content-Length", "0") or 0), 4096))
        except ValueError:
            self._send(400, {"error": "INVALID_CONTENT_LENGTH"}, origin)
            return
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception:
            self._send(400, {"error": "INVALID_JSON"}, origin)
            return
        vol = data.get("volume")
        muted = data.get("muted")
        if vol is not None and (not isinstance(vol, (int, float)) or isinstance(vol, bool) or vol < 0 or vol > 1):
            self._send(400, {"error": "INVALID_VOLUME"}, origin)
            return
        if muted is not None and not isinstance(muted, bool):
            self._send(400, {"error": "INVALID_MUTED"}, origin)
            return
        if vol is None and muted is None:
            self._send(400, {"error": "EMPTY_UPDATE"}, origin)
            return
        self._send(200, write_state(vol, muted), origin)

if __name__ == "__main__":
    print(f"[rub-volume-sync] Ready on http://127.0.0.1:{PORT} (${title})", flush=True)
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
`;

  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `echo "[rub-volume-sync] Starting 2-way ${title} volume sync on http://127.0.0.1:${port} ..."`,
    'echo "[rub-volume-sync] Keep this terminal open while watching Rub. Press Ctrl+C to stop."',
    "exec python3 - <<'RUB_PY_EOF'",
    pyBody,
    "RUB_PY_EOF",
    "",
  ].join("\n");
}

/**
 * Generate a self-contained, zero-Node-dependency local loopback bridge script for a viewer's PC.
 */
export function buildBridgeScript(
  osKind: DesktopOs,
  origins: readonly string[],
  port: number = SYSTEM_VOLUME_BRIDGE_PORT,
): BridgeScriptArtifact {
  const safeOrigins = sanitizeAllowedOrigins(origins);
  const safePort = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : SYSTEM_VOLUME_BRIDGE_PORT;

  if (osKind === "windows") {
    return {
      filename: "rub-volume-sync-windows.cmd",
      contentType: "text/plain; charset=utf-8",
      body: buildWindowsBridgeCmd(safeOrigins, safePort),
    };
  }
  if (osKind === "macos") {
    return {
      filename: "rub-volume-sync-macos.command",
      contentType: "text/plain; charset=utf-8",
      body: buildPythonPosixBridgeScript("macos", safeOrigins, safePort),
    };
  }
  return {
    filename: "rub-volume-sync-linux.sh",
    contentType: "text/plain; charset=utf-8",
    body: buildPythonPosixBridgeScript("linux", safeOrigins, safePort),
  };
}

export interface VolumeBridgeServerOptions {
  adapter?: SystemVolumeAdapter;
  allowedOrigins?: readonly string[];
  port?: number;
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown | null,
  corsOrigin: string | null,
): void {
  const headers: Record<string, string> = {
    "Cache-Control": "no-store",
    Vary: "Origin",
  };
  if (corsOrigin) {
    headers["Access-Control-Allow-Origin"] = corsOrigin;
    headers["Access-Control-Allow-Methods"] = "GET, PUT, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type";
    headers["Access-Control-Allow-Private-Network"] = "true";
  }
  if (payload === null) {
    res.writeHead(statusCode, headers);
    res.end();
    return;
  }
  const body = JSON.stringify(payload);
  headers["Content-Type"] = "application/json; charset=utf-8";
  headers["Content-Length"] = String(Buffer.byteLength(body));
  res.writeHead(statusCode, headers);
  res.end(body);
}

/**
 * Node.js cross-platform local loopback volume bridge server (`127.0.0.1:3221`),
 * usable via `npm run volume-bridge` on macOS, Windows, or Linux.
 */
export function createVolumeBridgeServer(options: VolumeBridgeServerOptions = {}): {
  server: http.Server;
  adapter: SystemVolumeAdapter;
  allowedOrigins: Set<string>;
  handleRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
} {
  const ownsAdapter = !options.adapter;
  const adapter = options.adapter ?? createHostSystemVolumeAdapter();
  const allowedOrigins = new Set(
    sanitizeAllowedOrigins(
      options.allowedOrigins ?? [
        process.env.PUBLIC_APP_URL ?? "https://rub.onlydict.com",
        "http://127.0.0.1:3220",
        "http://localhost:3220",
      ],
    ),
  );

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const rawOrigin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    const originAllowed = rawOrigin.length > 0 && allowedOrigins.has(rawOrigin);
    const corsOrigin = originAllowed ? rawOrigin : null;

    if (method === "OPTIONS") {
      if (!originAllowed) {
        writeJson(res, 403, { error: "FORBIDDEN_ORIGIN" }, null);
        return;
      }
      writeJson(res, 204, null, corsOrigin);
      return;
    }

    if (rawOrigin.length > 0 && !originAllowed) {
      writeJson(res, 403, { error: "FORBIDDEN_ORIGIN" }, null);
      return;
    }

    if (pathname === "/health" && method === "GET") {
      const state = await adapter.read();
      writeJson(res, 200, { ok: true, supported: state.supported, source: state.source }, corsOrigin);
      return;
    }

    if (pathname !== "/volume") {
      writeJson(res, 404, { error: "NOT_FOUND" }, corsOrigin);
      return;
    }

    if (method === "GET") {
      const state = await adapter.read();
      writeJson(res, 200, state, corsOrigin);
      return;
    }

    if (method === "PUT") {
      if (!originAllowed) {
        writeJson(res, 403, { error: "ORIGIN_REQUIRED" }, null);
        return;
      }
      let rawBody: string;
      try {
        rawBody = await readRequestBody(req);
      } catch {
        writeJson(res, 413, { error: "BODY_TOO_LARGE" }, corsOrigin);
        return;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody || "{}");
      } catch {
        writeJson(res, 400, { error: "INVALID_JSON" }, corsOrigin);
        return;
      }
      const parsed = systemVolumeUpdateSchema.safeParse(parsedJson);
      if (!parsed.success) {
        writeJson(res, 400, { error: "INVALID_VOLUME" }, corsOrigin);
        return;
      }
      const state = await adapter.write(parsed.data);
      writeJson(res, 200, state, corsOrigin);
      return;
    }

    writeJson(res, 405, { error: "METHOD_NOT_ALLOWED" }, corsOrigin);
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  if (ownsAdapter) {
    server.on("close", () => {
      void adapter.close?.();
    });
  }

  return { server, adapter, allowedOrigins, handleRequest };
}

// Direct CLI execution: `node dist/server/server/volume-bridge.js`
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number(process.env.RUB_VOLUME_BRIDGE_PORT || SYSTEM_VOLUME_BRIDGE_PORT);
  const { server, allowedOrigins } = createVolumeBridgeServer({ port });
  server.listen(port, "127.0.0.1", () => {
    console.log(
      `[rub-volume-bridge] Listening on http://127.0.0.1:${port} (origins: ${[...allowedOrigins].join(", ")})`,
    );
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
