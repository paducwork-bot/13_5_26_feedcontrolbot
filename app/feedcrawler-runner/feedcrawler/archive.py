"""Content-addressed local retention before delivered staging files are removed."""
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
            target = root / digest[:2] / (digest + source.suffix.lower())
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
            record = {"sha256": digest, "size_bytes": source.stat().st_size, "path": str(target), "history_id": post.get("video_id"), "profile_url": post.get("profile_url"), "telegram_message_ids": post.get("telegram_message_ids", []), "telegram_fidelity": "unverified"}
            # Each delivery keeps its own references even when bytes are shared.
            ref = hashlib.sha256(json.dumps(record, sort_keys=True).encode()).hexdigest()
            meta = root / "records" / f"{ref}.json"
            meta.parent.mkdir(exist_ok=True)
            with meta.open("w") as file:
                json.dump(record, file, indent=2)
                file.flush()
                os.fsync(file.fileno())
            retained.append(record)
    return retained


def verify_archive(root):
    errors = []
    for record in (Path(root) / "records").glob("*.json"):
        data = json.loads(record.read_text())
        path = Path(data["path"])
        if not path.is_file():
            errors.append({"record": str(record), "status": "missing"})
        elif path.stat().st_size != data["size_bytes"] or checksum(path) != data["sha256"]:
            errors.append({"record": str(record), "status": "corrupt"})
    return errors


def restore(record_path, destination):
    data = json.loads(Path(record_path).read_text())
    source = Path(data["path"])
    if checksum(source) != data["sha256"]:
        raise OSError("archive_checksum_mismatch")
    # Exclusive creation prevents an operator restore from overwriting another file.
    with Path(destination).open("xb") as output, source.open("rb") as input_file:
        shutil.copyfileobj(input_file, output)
    if checksum(destination) != data["sha256"]:
        raise OSError("restore_checksum_mismatch")
