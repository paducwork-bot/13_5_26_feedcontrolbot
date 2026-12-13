from __future__ import annotations

import os
from pathlib import Path

RUNNER_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = RUNNER_ROOT.parents[1]
DEFAULT_DATA_DIR = RUNNER_ROOT / "data"
CHROME_PROFILE_NAME = "feedcontrolbot"
LEGACY_CHROME_PROFILE_DIR = RUNNER_ROOT / ".chrome-feedcontrol-profile"
CHROME_COPY_PROFILE_MODES = {"copy", "temp", "runtime"}


def factory_root() -> Path | None:
    env_root = os.environ.get("SF_ROOT", "").strip()
    if env_root:
        return Path(env_root).expanduser().resolve()
    for parent in REPO_ROOT.parents:
        if (parent / "shared" / "chrome-profiles").is_dir():
            return parent.resolve()
    return None


def factory_chrome_profiles_root() -> Path | None:
    root = factory_root()
    if root is not None:
        return (root / "shared" / "chrome-profiles").resolve()
    return None


def _routed_profile_name(sf_root: Path) -> str:
    factory_yaml = sf_root / "factory.yaml"
    if not factory_yaml.is_file():
        return CHROME_PROFILE_NAME
    in_shared = False
    in_chrome = False
    in_routes = False
    for raw_line in factory_yaml.read_text(encoding="utf-8", errors="ignore").splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(raw_line) - len(raw_line.lstrip(" "))
        if indent == 0:
            in_shared = stripped.rstrip(":") == "shared"
            in_chrome = False
            in_routes = False
            continue
        if not in_shared:
            continue
        if indent == 2:
            in_chrome = stripped.rstrip(":") == "chrome_profiles"
            in_routes = False
            continue
        if not in_chrome:
            continue
        if indent == 4:
            in_routes = stripped.rstrip(":") == "project_routes"
            continue
        if in_routes and indent >= 6 and ":" in stripped:
            key, _, val = stripped.partition(":")
            key = key.strip().strip("\"'")
            val = val.strip().strip("\"'")
            if key == CHROME_PROFILE_NAME and val:
                return val
    return CHROME_PROFILE_NAME


def default_chrome_profile_dir() -> Path:
    profiles_root = factory_chrome_profiles_root()
    if profiles_root is not None:
        routed = _routed_profile_name(profiles_root.parents[1])
        return (profiles_root / routed).resolve()
    return LEGACY_CHROME_PROFILE_DIR.resolve()


DEFAULT_CHROME_PROFILE_DIR = default_chrome_profile_dir()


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
    return default_chrome_profile_dir()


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
