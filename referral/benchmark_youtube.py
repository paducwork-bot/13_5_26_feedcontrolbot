"""Sequential two-backend live benchmark; writes only local runtime evidence."""

from __future__ import annotations

import argparse
import json
import os
import signal
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "app/feedcrawler-runner/data/_benchmarks/20261122_youtube_compare"
SAMPLES = [
    ("long_js", "DHjqpvDnNGE", 156, "JavaScript in 100 Seconds"),
    ("long_python", "x7X9w_GIm1s", 143, "Python in 100 Seconds"),
    ("long_docker", "Gjnup-PuquQ", 127, "Docker in 100 Seconds"),
    ("short_astronaut", "k5Z7sFwFF7Q", 64, "Become a NASA Astronaut!"),
    ("short_moon", "-62C9R_41Sc", 39, "From the Moon to the 50-Yard Line"),
    ("short_eclipse", "myZ9kn9MIWQ", 93, "2026 Solar Eclipse @ 50,000 Feet"),
]
METHODS = ["yt_dlp", "youtube_dl"]


def validate(output, expected):
    rows = []
    for file in output.rglob("*"):
        if file.suffix.lower() not in {".mp4", ".mkv", ".webm"}:
            continue
        result = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type,codec_name,width,height,r_frame_rate:format=duration,size",
                "-of",
                "json",
                str(file),
            ],
            capture_output=True,
            check=False,
            timeout=30,
        )
        if result.returncode:
            rows.append({"file": str(file.relative_to(output)), "valid": False})
            continue
        info = json.loads(result.stdout)
        streams = info.get("streams", [])
        kinds = {s.get("codec_type") for s in streams}
        duration = float(info.get("format", {}).get("duration", 0))
        valid = {"video", "audio"}.issubset(kinds) and abs(duration - expected) <= max(
            2, expected * 0.02
        )
        decode_ok = False
        if valid:
            decoded = subprocess.run(
                [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-xerror",
                    "-i",
                    str(file),
                    "-f",
                    "null",
                    "-",
                ],
                capture_output=True,
                check=False,
                timeout=90,
            )
            decode_ok = decoded.returncode == 0
        rows.append(
            {
                "file": str(file.relative_to(output)),
                "valid": valid and decode_ok,
                "decode_ok": decode_ok,
                "duration": duration,
                "bytes": file.stat().st_size,
                "streams": streams,
            }
        )
    return rows


def trial(method, sample, output):
    name, video_id, duration, title = sample
    url = (
        f"https://www.youtube.com/shorts/{video_id}"
        if name.startswith("short")
        else f"https://www.youtube.com/watch?v={video_id}"
    )
    output.mkdir(parents=True, exist_ok=False)
    worker = ROOT / "referral/benchmark_youtube_worker.py"
    python = BASE / "venv/bin/python"
    command = [str(python), str(worker), method, url, str(output)]
    env = dict(os.environ)
    begin = time.monotonic()
    process = subprocess.Popen(
        command,
        cwd=ROOT,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    timed_out = False
    try:
        process.communicate(timeout=180)
    except subprocess.TimeoutExpired:
        timed_out = True
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate()
    elapsed = time.monotonic() - begin
    result_file = output / "method.json"
    row = (
        json.loads(result_file.read_text())
        if result_file.exists()
        else {"success": False, "error_type": "Timeout" if timed_out else "WorkerExit"}
    )
    row.update(
        method=method,
        sample=name,
        url=url,
        expected_duration=duration,
        title=title,
        process_seconds=elapsed,
        timed_out=timed_out,
        process_exit=process.returncode,
    )
    checks = validate(output, duration)
    row["validation"] = checks
    row["success"] = bool(
        row["success"] and not timed_out and any(c["valid"] for c in checks)
    )
    (output / "result.json").write_text(
        json.dumps(row, ensure_ascii=False, indent=2) + "\n"
    )
    return row


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--run", default="run01")
    parser.add_argument("--methods", nargs="+", default=METHODS, choices=METHODS)
    parser.add_argument("--samples", nargs="+", default=[s[0] for s in SAMPLES])
    args = parser.parse_args()
    run = BASE / args.run
    run.mkdir(parents=True, exist_ok=True)
    results = []
    for index, sample in enumerate(SAMPLES):
        if sample[0] not in args.samples:
            continue
        order = METHODS[index % len(METHODS) :] + METHODS[: index % len(METHODS)]
        for method in order:
            if method not in args.methods:
                continue
            output = run / sample[0] / method
            if (output / "result.json").exists():
                results.append(json.loads((output / "result.json").read_text()))
                continue
            print(f"START {sample[0]} {method}", flush=True)
            row = trial(method, sample, output)
            results.append(row)
            (run / "results.json").write_text(
                json.dumps(results, ensure_ascii=False, indent=2) + "\n"
            )
            print(
                json.dumps(
                    {
                        k: row.get(k)
                        for k in (
                            "sample",
                            "method",
                            "success",
                            "process_seconds",
                            "failed_stage",
                            "error_type",
                        )
                    }
                ),
                flush=True,
            )
    (run / "results.json").write_text(
        json.dumps(results, ensure_ascii=False, indent=2) + "\n"
    )


if __name__ == "__main__":
    main()
