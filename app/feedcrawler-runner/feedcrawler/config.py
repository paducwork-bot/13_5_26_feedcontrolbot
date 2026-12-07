from __future__ import annotations

import os
from pathlib import Path

RUNNER_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = RUNNER_ROOT.parents[1]
DEFAULT_DATA_DIR = RUNNER_ROOT / "data"
DEFAULT_CHROME_PROFILE_DIR = RUNNER_ROOT / ".chrome-feedcontrol-profile"
CHROME_COPY_PROFILE_MODES = {"copy", "temp", "runtime"}


def runner_path(value: str | os.PathLike[str], base: Path = RUNNER_ROOT) -> Path:
    path = Path(value).expanduser()
    if not path.is_absolute():
        path = base / path
    return path.resolve()


def runner_data_dir(value: str | os.PathLike[str] | None = None) -> Path:
    raw_value = value if value not in {None, ""} else os.environ.get("DATA_DIR", "")
    if raw_value:
        return runner_path(raw_value)
    return DEFAULT_DATA_DIR.resolve()


def runner_chrome_profile_dir(value: str | os.PathLike[str] | None = None) -> Path:
    raw_value = value if value not in {None, ""} else os.environ.get("CHROME_PROFILE_DIR", "")
    if raw_value:
        return runner_path(raw_value, base=REPO_ROOT)
    return DEFAULT_CHROME_PROFILE_DIR.resolve()


def ensure_chrome_profile_dir(value: str | os.PathLike[str] | None = None) -> Path:
    profile_dir = runner_chrome_profile_dir(value)
    profile_dir.mkdir(parents=True, exist_ok=True)
    return profile_dir


def runner_chrome_profile_mode(value: str | None = None) -> str:
    raw_value = (
        value if value not in {None, ""} else os.environ.get("CHROME_PROFILE_MODE", "original")
    )
    mode = str(raw_value or "original").strip().lower()
    return "copy" if mode in CHROME_COPY_PROFILE_MODES else "original"


def use_runtime_chrome_profile(value: str | None = None) -> bool:
    return runner_chrome_profile_mode(value) == "copy"
