#!/usr/bin/env python3

from __future__ import annotations

import argparse
import datetime
import hmac
import html
import json
import os
import secrets
import signal
import socket
import subprocess
import sys
import urllib.error
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

RUNNER_ROOT = Path(__file__).resolve().parents[1]
if str(RUNNER_ROOT) not in sys.path:
    sys.path.insert(0, str(RUNNER_ROOT))

from feedcrawler import sync_cloud
from feedcrawler.config import runner_chrome_profile_dir, runner_data_dir

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8787
DEFAULT_CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
CSRF_TOKEN = secrets.token_urlsafe(24)


def is_loopback_host(host_header: str) -> bool:
    raw = (host_header or "").strip().lower()
    if not raw:
        return False
    parsed = urllib.parse.urlsplit(f"http://{raw}")
    return (parsed.hostname or "").lower() in LOOPBACK_HOSTS


def is_valid_origin(origin_header: str) -> bool:
    raw = (origin_header or "").strip()
    if not raw:
        return True
    parsed = urllib.parse.urlsplit(raw)
    return parsed.scheme in {"http", "https"} and (parsed.hostname or "").lower() in LOOPBACK_HOSTS


def verify_csrf_form_token(body: bytes, expected_token: str) -> bool:
    try:
        parsed = urllib.parse.parse_qs(body.decode("utf-8"), keep_blank_values=True)
    except UnicodeDecodeError:
        return False
    supplied = (parsed.get("csrf_token") or [""])[0]
    return bool(expected_token) and hmac.compare_digest(supplied, expected_token)


def load_env_file(path: Path) -> None:
    if not path.exists():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip("\"'")
        if key and key not in os.environ:
            os.environ[key] = value


load_env_file(RUNNER_ROOT / ".env")


def now_text() -> str:
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def read_json(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}


def file_mtime(path: Path) -> str:
    try:
        return datetime.datetime.fromtimestamp(path.stat().st_mtime).astimezone().isoformat(timespec="seconds")
    except OSError:
        return ""


def run_dirs(data_dir: Path) -> list[Path]:
    root = data_dir / "_runs"
    if not root.exists():
        return []
    return sorted((path for path in root.iterdir() if path.is_dir()), key=lambda path: path.name, reverse=True)


def collect_local_runs(data_dir: Path) -> dict:
    runs = []
    sent_by_id = {}
    failed_by_id = {}
    crawled_count = 0
    timeout_count = 0
    no_new_count = 0

    for run_dir in run_dirs(data_dir):
        delivery = read_json(run_dir / "delivery_results.json")
        crawl = read_json(run_dir / "crawl_results.json")
        cloud = read_json(run_dir / "cloud_sync.json")
        sent = list(delivery.get("sent") or [])
        failed = list(delivery.get("failed") or [])
        records = list(crawl.get("records") or [])
        items = list(crawl.get("items") or [])

        for item in sent:
            video_id = str(item.get("video_id") or "")
            if video_id:
                sent_by_id[video_id] = {**item, "run_id": run_dir.name}
        for item in failed:
            video_id = str(item.get("video_id") or "")
            if video_id:
                failed_by_id[video_id] = {**item, "run_id": run_dir.name}
        crawled_count += len(items)
        timeout_count += sum(1 for record in records if record.get("timed_out"))
        no_new_count += sum(
            1 for record in records if record.get("error") == "No new targets after scan/dedupe"
        )

        runs.append(
            {
                "run_id": run_dir.name,
                "mtime": file_mtime(run_dir),
                "targets": len(cloud.get("targets") or []),
                "history": len(cloud.get("history_ids") or []),
                "crawl_items": len(items),
                "sent": len(sent),
                "failed": len(failed),
                "timeouts": sum(1 for record in records if record.get("timed_out")),
                "path": str(run_dir),
            }
        )

    sent_items = sorted(sent_by_id.values(), key=lambda item: str(item.get("run_id", "")), reverse=True)
    failed_items = sorted(failed_by_id.values(), key=lambda item: str(item.get("run_id", "")), reverse=True)
    return {
        "runs": runs,
        "sent_items": sent_items,
        "failed_items": failed_items,
        "totals": {
            "runs": len(runs),
            "sent_unique": len(sent_by_id),
            "failed_unique": len(failed_by_id),
            "crawled_items": crawled_count,
            "timeout_records": timeout_count,
            "no_new_records": no_new_count,
        },
    }


def fetch_cloud_summary() -> dict:
    try:
        snapshot = sync_cloud.fetch_cloud_snapshot(run_id="dashboard", timeout=8)
        targets = list(snapshot.get("targets") or [])
        by_platform = {}
        for target in targets:
            platform = str(target.get("platform") or "unknown")
            by_platform[platform] = by_platform.get(platform, 0) + 1
        return {
            "ok": True,
            "targets": len(targets),
            "history": len(snapshot.get("history_ids") or []),
            "by_platform": by_platform,
            "error": "",
        }
    except Exception as error:
        return {"ok": False, "targets": 0, "history": 0, "by_platform": {}, "error": str(error)}


def chrome_profile_processes(profile_dir: Path) -> list[dict]:
    profile_text = str(profile_dir)
    try:
        completed = subprocess.run(
            ["/bin/ps", "-axo", "pid,command"],
            text=True,
            capture_output=True,
            check=True,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    processes = []
    for raw_line in completed.stdout.splitlines()[1:]:
        line = raw_line.strip()
        if profile_text not in line or "--user-data-dir=" not in line:
            continue
        pid_text, _, command = line.partition(" ")
        try:
            pid = int(pid_text)
        except ValueError:
            continue
        processes.append({"pid": pid, "command": command[:500]})
    return processes


def chrome_profile_summary() -> dict:
    profile_dir = runner_chrome_profile_dir()
    default_dir = profile_dir / "Default"
    cookies = default_dir / "Cookies"
    login_data = default_dir / "Login Data"
    preferences = default_dir / "Preferences"
    processes = chrome_profile_processes(profile_dir)
    return {
        "path": str(profile_dir),
        "exists": profile_dir.exists(),
        "preferences": preferences.exists(),
        "cookies": cookies.exists(),
        "login_data": login_data.exists(),
        "mtime": file_mtime(profile_dir),
        "running": bool(processes),
        "processes": processes,
    }


def open_chrome_profile() -> dict:
    profile_dir = runner_chrome_profile_dir()
    profile_dir.mkdir(parents=True, exist_ok=True)
    processes = chrome_profile_processes(profile_dir)
    if processes:
        return {"ok": True, "message": "Chrome profile is already open.", "processes": processes}

    chrome_bin = os.environ.get("CHROME_BIN", DEFAULT_CHROME_BIN)
    debug_port = os.environ.get("CHROME_DEBUG_PORT", "9222")
    args = [
        f"--remote-debugging-port={debug_port}",
        "--remote-debugging-address=127.0.0.1",
        "--profile-directory=Default",
        "--use-mock-keychain",
        "--no-first-run",
        "--no-default-browser-check",
        f"--user-data-dir={profile_dir}",
        "https://www.tiktok.com/",
    ]
    if Path(chrome_bin).exists():
        subprocess.Popen([chrome_bin, *args])
    else:
        subprocess.Popen(["open", "-na", "Google Chrome", "--args", *args])
    return {"ok": True, "message": "Chrome profile opened.", "processes": chrome_profile_processes(profile_dir)}


def close_chrome_profile() -> dict:
    profile_dir = runner_chrome_profile_dir()
    processes = chrome_profile_processes(profile_dir)
    closed = []
    for process in processes:
        pid = int(process["pid"])
        try:
            os.kill(pid, signal.SIGTERM)
            closed.append(pid)
        except OSError:
            pass
    return {"ok": True, "message": f"Closed {len(closed)} Chrome process(es).", "closed": closed}


def dashboard_state() -> dict:
    data_dir = runner_data_dir()
    local = collect_local_runs(data_dir)
    cloud = fetch_cloud_summary()
    profile = chrome_profile_summary()
    latest_run = local["runs"][0] if local["runs"] else {}
    return {
        "generated_at": now_text(),
        "data_dir": str(data_dir),
        "latest_run": latest_run,
        "local": local,
        "cloud": cloud,
        "profile": profile,
    }


def esc(value: object) -> str:
    return html.escape(str(value or ""))


def render_badge(text: str, tone: str = "neutral") -> str:
    return f'<span class="badge {tone}">{esc(text)}</span>'


def render_dashboard(state: dict) -> str:
    totals = state["local"]["totals"]
    cloud = state["cloud"]
    profile = state["profile"]
    runs = state["local"]["runs"][:12]
    sent_items = state["local"]["sent_items"][:30]
    failed_items = state["local"]["failed_items"][:20]
    cloud_badge = render_badge("Cloud OK", "good") if cloud["ok"] else render_badge("Cloud error", "bad")
    profile_badge = render_badge("Profile open", "good") if profile["running"] else render_badge("Profile closed")
    html_runs = "\n".join(
        f"""
        <tr>
          <td>{esc(run['run_id'])}</td>
          <td>{esc(run['crawl_items'])}</td>
          <td>{esc(run['sent'])}</td>
          <td>{esc(run['failed'])}</td>
          <td>{esc(run['timeouts'])}</td>
          <td>{esc(run['history'])}</td>
        </tr>
        """
        for run in runs
    )
    html_sent = "\n".join(
        f"""
        <tr>
          <td>{esc(item.get('video_id'))}</td>
          <td>{esc(item.get('topic_name'))}</td>
          <td>{esc(item.get('thread_id'))}</td>
          <td>{esc(', '.join(str(mid) for mid in item.get('telegram_message_ids', [])))}</td>
          <td><a href="{esc(item.get('post_url'))}" target="_blank" rel="noreferrer">post</a></td>
        </tr>
        """
        for item in sent_items
    )
    html_failed = "\n".join(
        f"""
        <tr>
          <td>{esc(item.get('video_id'))}</td>
          <td>{esc(item.get('topic_name'))}</td>
          <td>{esc(item.get('error'))}</td>
        </tr>
        """
        for item in failed_items
    )
    platform_text = ", ".join(f"{key}: {value}" for key, value in sorted(cloud["by_platform"].items())) or "none"
    return f"""<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>FeedControl Dashboard</title>
  <style>
    :root {{
      color-scheme: light;
      --bg: #f6f7f9;
      --panel: #ffffff;
      --text: #16202a;
      --muted: #687280;
      --line: #dce2ea;
      --good: #0f7a4f;
      --bad: #b3261e;
      --accent: #155eef;
    }}
    * {{ box-sizing: border-box; }}
    body {{
      margin: 0;
      font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--bg);
      color: var(--text);
    }}
    header {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 18px 24px;
      border-bottom: 1px solid var(--line);
      background: var(--panel);
      position: sticky;
      top: 0;
      z-index: 2;
    }}
    h1 {{ margin: 0; font-size: 20px; letter-spacing: 0; }}
    h2 {{ margin: 0 0 12px; font-size: 15px; letter-spacing: 0; }}
    main {{ max-width: 1180px; margin: 0 auto; padding: 20px; }}
    .grid {{ display: grid; gap: 14px; grid-template-columns: repeat(4, minmax(0, 1fr)); }}
    .panel {{
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 14px;
    }}
    .metric {{ font-size: 28px; font-weight: 700; margin-top: 4px; }}
    .muted {{ color: var(--muted); }}
    .row {{ display: flex; align-items: center; justify-content: space-between; gap: 12px; }}
    .stack {{ display: grid; gap: 10px; }}
    .span-2 {{ grid-column: span 2; }}
    .span-4 {{ grid-column: span 4; }}
    .badge {{
      display: inline-flex;
      align-items: center;
      min-height: 24px;
      padding: 2px 8px;
      border-radius: 999px;
      background: #eef2f7;
      color: var(--muted);
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
    }}
    .badge.good {{ background: #e7f6ef; color: var(--good); }}
    .badge.bad {{ background: #fdecea; color: var(--bad); }}
    button, .button {{
      appearance: none;
      border: 1px solid var(--line);
      background: #fff;
      color: var(--text);
      border-radius: 6px;
      padding: 8px 10px;
      font-weight: 650;
      cursor: pointer;
      text-decoration: none;
    }}
    button.primary {{ background: var(--accent); border-color: var(--accent); color: #fff; }}
    table {{ width: 100%; border-collapse: collapse; }}
    th, td {{ padding: 9px 8px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }}
    th {{ color: var(--muted); font-size: 12px; font-weight: 700; }}
    code {{ overflow-wrap: anywhere; }}
    @media (max-width: 860px) {{
      header {{ align-items: flex-start; flex-direction: column; }}
      .grid {{ grid-template-columns: 1fr; }}
      .span-2, .span-4 {{ grid-column: span 1; }}
      table {{ font-size: 13px; }}
    }}
  </style>
</head>
<body>
  <header>
    <div>
      <h1>FeedControl Dashboard</h1>
      <div class="muted">Updated {esc(state['generated_at'])}</div>
    </div>
    <div class="row">
      {cloud_badge}
      {profile_badge}
      <a class="button" href="/">Refresh</a>
    </div>
  </header>
  <main class="grid">
    <section class="panel">
      <div class="muted">Telegram sent videos</div>
      <div class="metric">{esc(totals['sent_unique'])}</div>
    </section>
    <section class="panel">
      <div class="muted">Failed deliveries</div>
      <div class="metric">{esc(totals['failed_unique'])}</div>
    </section>
    <section class="panel">
      <div class="muted">Cloud targets</div>
      <div class="metric">{esc(cloud['targets'])}</div>
    </section>
    <section class="panel">
      <div class="muted">Cloud history</div>
      <div class="metric">{esc(cloud['history'])}</div>
    </section>

    <section class="panel span-2 stack">
      <div class="row"><h2>Chrome Profile</h2>{profile_badge}</div>
      <div><code>{esc(profile['path'])}</code></div>
      <div class="muted">Cookies DB: {esc(profile['cookies'])} · Login DB: {esc(profile['login_data'])}</div>
      <form class="row" method="post" action="/api/profile/open">
        <input type="hidden" name="csrf_token" value="{esc(CSRF_TOKEN)}">
        <button class="primary" type="submit">Open Profile</button>
        <button type="submit" formaction="/api/profile/close">Close Profile</button>
      </form>
    </section>

    <section class="panel span-2 stack">
      <div class="row"><h2>Cloud Snapshot</h2>{cloud_badge}</div>
      <div class="muted">Platforms: {esc(platform_text)}</div>
      <div class="muted">{esc(cloud['error'])}</div>
      <div><code>{esc(state['data_dir'])}</code></div>
    </section>

    <section class="panel span-4">
      <h2>Recent Runs</h2>
      <table>
        <thead><tr><th>Run</th><th>Crawled</th><th>Sent</th><th>Failed</th><th>Timeouts</th><th>History</th></tr></thead>
        <tbody>{html_runs or '<tr><td colspan="6" class="muted">No runs yet.</td></tr>'}</tbody>
      </table>
    </section>

    <section class="panel span-4">
      <h2>Telegram Sent Items</h2>
      <table>
        <thead><tr><th>Video ID</th><th>Topic</th><th>Thread</th><th>Telegram IDs</th><th>Source</th></tr></thead>
        <tbody>{html_sent or '<tr><td colspan="5" class="muted">No sent items yet.</td></tr>'}</tbody>
      </table>
    </section>

    <section class="panel span-4">
      <h2>Failed Items</h2>
      <table>
        <thead><tr><th>Video ID</th><th>Topic</th><th>Error</th></tr></thead>
        <tbody>{html_failed or '<tr><td colspan="3" class="muted">No failed items.</td></tr>'}</tbody>
      </table>
    </section>
  </main>
</body>
</html>"""


class DashboardHandler(BaseHTTPRequestHandler):
    def log_message(self, format_text: str, *args) -> None:
        return

    def send_json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def redirect_home(self) -> None:
        self.send_response(303)
        self.send_header("location", "/")
        self.end_headers()

    def do_GET(self) -> None:
        if self.path == "/api/state":
            self.send_json(dashboard_state())
            return
        if self.path not in {"/", "/index.html"}:
            self.send_error(404)
            return
        body = render_dashboard(dashboard_state()).encode("utf-8")
        self.send_response(200)
        self.send_header("content-type", "text/html; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        if self.path not in {"/api/profile/open", "/api/profile/close"}:
            self.send_error(404)
            return
        if not is_loopback_host(self.headers.get("Host", "")) or not is_valid_origin(
            self.headers.get("Origin", "")
        ):
            self.send_error(403, "Forbidden origin or host")
            return
        try:
            length = min(max(int(self.headers.get("Content-Length", "0")), 0), 8192)
        except ValueError:
            length = 0
        body = self.rfile.read(length) if length > 0 else b""
        if not verify_csrf_form_token(body, CSRF_TOKEN):
            self.send_error(403, "Invalid CSRF token")
            return
        if self.path == "/api/profile/open":
            open_chrome_profile()
            self.redirect_home()
            return
        if self.path == "/api/profile/close":
            close_chrome_profile()
            self.redirect_home()
            return


def port_available(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        try:
            sock.bind((host, int(port)))
        except OSError:
            return False
    return True


def choose_port(host: str, preferred: int) -> int:
    port = int(preferred)
    while not port_available(host, port):
        port += 1
    return port


def main() -> int:
    parser = argparse.ArgumentParser(description="Serve the local FeedControl dashboard.")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    args = parser.parse_args()
    port = choose_port(args.host, args.port)
    server = ThreadingHTTPServer((args.host, port), DashboardHandler)
    print(f"http://{args.host}:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
