#!/usr/bin/env python3
"""Offline checks for first-party documentation and repository hygiene."""

from __future__ import annotations

import re
import subprocess
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
BOOTSTRAP_LIMITS = {
    "AGENTS.md": 80,
    "project-os/current-state.md": 80,
    "project-os/README.md": 100,
}
RUNTIME_EXCLUDED_PARTS = {
    "node_modules",
    ".venv",
    ".git",
    "__pycache__",
    ".wrangler",
    ".wrangler-config",
    "data",
    "logs",
    "archive",
    "backups",
    ".pyrogram",
    ".chrome-feedcontrol-profile",
    ".chrome-profile-run",
    ".chrome-profile-shared",
    "reports",
}
DOC_EXCLUDED_PARTS = RUNTIME_EXCLUDED_PARTS | {"_vendor"}
LINK = re.compile(r"(?<!!)\[[^\]\n]*\]\((<[^>]+>|[^\s)]+)(?:\s+\"[^\"]*\")?\)")


def git_paths(*args: str) -> list[str]:
    result = subprocess.run(
        ["git", "ls-files", "-z", *args], cwd=ROOT, check=True, capture_output=True
    )
    return result.stdout.decode().strip("\0").split("\0") if result.stdout else []


def main() -> int:
    errors = []
    for name, limit in BOOTSTRAP_LIMITS.items():
        path = ROOT / name
        if not path.is_file():
            errors.append(f"{name}: missing bootstrap document")
            continue
        count = len(path.read_text(encoding="utf-8").splitlines())
        if count > limit:
            errors.append(f"{name}: {count} lines exceeds {limit}")

    # Use Git's inventory, not a recursive scan of credentials or runtime data.
    tracked = git_paths("--cached")
    for name in tracked:
        path = Path(name)
        if not (ROOT / path).exists():
            continue
        if (
            set(path.parts) & RUNTIME_EXCLUDED_PARTS
            or path.suffix in {".pyc", ".pyo", ".log", ".sqlite", ".sqlite3", ".session"}
            or path.name in {".DS_Store", ".env", ".dev.vars"}
        ):
            errors.append(f"{name}: runtime/secret artifact is tracked")

    candidates = sorted(set(tracked + git_paths("--others", "--exclude-standard")))
    docs = [
        ROOT / name
        for name in candidates
        if name.endswith(".md")
        and not set(Path(name).parts) & DOC_EXCLUDED_PARTS
        and (ROOT / name).is_file()
    ]
    links = 0
    for path in docs:
        fenced = False
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if line.lstrip().startswith(("```", "~~~")):
                fenced = not fenced
                continue
            if fenced:
                continue
            for match in LINK.finditer(line):
                target = match.group(1).strip("<>")
                parsed = urlsplit(target)
                if parsed.scheme or parsed.netloc or not parsed.path:
                    continue
                links += 1
                destination = path.parent / unquote(parsed.path)
                if not destination.exists():
                    errors.append(f"{path.relative_to(ROOT)}:{number}: missing link {target}")

    for error in errors:
        print(f"ERROR: {error}")
    print(
        f"{len(docs)} Markdown files; {links} local file links; "
        f"{len(BOOTSTRAP_LIMITS)} bootstrap limits; {len(errors)} errors"
    )
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
