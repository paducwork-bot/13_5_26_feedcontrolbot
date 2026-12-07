"""Content-addressed local retention helper (relative-path safe, warehouse-compatible)."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import tempfile
from pathlib import Path

from feedcrawler.config import runner_data_dir


def checksum(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _resolve_blob_path(root: Path, data: dict) -> Path | None:
    relpath = data.get("relpath")
    if relpath:
        candidate = (root / relpath).resolve()
        if candidate.is_file():
            return candidate
    raw_path = data.get("path")
    if raw_path:
        candidate = Path(raw_path)
        if not candidate.is_absolute():
            candidate = (root / candidate).resolve()
        if candidate.is_file():
            return candidate
    digest = str(data.get("sha256") or "")
    if len(digest) >= 2:
        matches = list((root / digest[:2]).glob(f"{digest}.*"))
        if matches:
            return matches[0].resolve()
    return None


def retain_delivery(result, data_dir=None):
    data = runner_data_dir(data_dir)
    root = Path(os.environ.get("MEDIA_ARCHIVE_DIR") or data / "_archive").resolve()
    root.mkdir(parents=True, exist_ok=True)
    retained = []
    for post in result.get("sent", []):
        for raw in post.get("media_paths", []):
            source = Path(raw)
            if not source.is_absolute():
                source = data / source
            source = source.resolve()
            if not source.is_relative_to(data.resolve()) or source.is_relative_to(root):
                raise ValueError("archive_source_outside_staging")
            if not source.is_file():
                raise FileNotFoundError("archive_source_missing")
            digest = checksum(source)
            relpath = f"{digest[:2]}/{digest}{source.suffix.lower()}"
            target = root / relpath
            target.parent.mkdir(parents=True, exist_ok=True)
            if not target.exists():
                if shutil.disk_usage(root).free < source.stat().st_size + 1024**3:
                    raise OSError("archive_disk_reserve_below_1GiB")
                fd, tmp = tempfile.mkstemp(prefix=".copy-", dir=target.parent)
                try:
                    with os.fdopen(fd, "wb") as destination, source.open("rb") as origin:
                        shutil.copyfileobj(origin, destination)
                        destination.flush()
                        os.fsync(destination.fileno())
                    if checksum(tmp) != digest:
                        raise OSError("archive_checksum_mismatch")
                    Path(tmp).replace(target)
                finally:
                    Path(tmp).unlink(missing_ok=True)
            if checksum(target) != digest:
                raise OSError("archive_checksum_mismatch")
            stored_record = {
                "sha256": digest,
                "size_bytes": source.stat().st_size,
                "relpath": relpath,
                "history_id": post.get("video_id"),
                "profile_url": post.get("profile_url"),
                "telegram_message_ids": post.get("telegram_message_ids", []),
                "telegram_fidelity": "unverified",
            }
            # Each delivery keeps its own references even when bytes are shared.
            ref = hashlib.sha256(json.dumps(stored_record, sort_keys=True).encode()).hexdigest()
            meta = root / "records" / f"{ref}.json"
            meta.parent.mkdir(exist_ok=True)
            with meta.open("w", encoding="utf-8") as file:
                json.dump(stored_record, file, indent=2)
                file.flush()
                os.fsync(file.fileno())
            runtime_record = dict(stored_record)
            runtime_record["path"] = str(target)
            retained.append(runtime_record)
    return retained


def verify_archive(root):
    archive_root = Path(root).resolve()
    errors = []
    for record in (archive_root / "records").glob("*.json"):
        data = json.loads(record.read_text(encoding="utf-8"))
        path = _resolve_blob_path(archive_root, data)
        if not path or not path.is_file():
            errors.append({"record": str(record), "status": "missing"})
        elif path.stat().st_size != data["size_bytes"] or checksum(path) != data["sha256"]:
            errors.append({"record": str(record), "status": "corrupt"})
    return errors


def restore(record_path, destination):
    rec = Path(record_path).resolve()
    archive_root = rec.parent.parent
    data = json.loads(rec.read_text(encoding="utf-8"))
    source = _resolve_blob_path(archive_root, data)
    if not source or not source.is_file():
        raise FileNotFoundError("archive_blob_missing")
    if checksum(source) != data["sha256"]:
        raise OSError("archive_checksum_mismatch")
    # Exclusive creation prevents an operator restore from overwriting another file.
    with Path(destination).open("xb") as output, source.open("rb") as input_file:
        shutil.copyfileobj(input_file, output)
    if checksum(destination) != data["sha256"]:
        raise OSError("restore_checksum_mismatch")
