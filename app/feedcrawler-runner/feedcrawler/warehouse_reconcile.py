"""Telegram replica reconciliation and WAL-safe online SQLite backups for Video Warehouse."""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from feedcrawler.config import runner_data_dir
from feedcrawler.warehouse import (
    checksum,
    connect_db,
    init_warehouse,
    utc_now_iso,
    warehouse_db_path,
    warehouse_root,
)

VERIFIED_FIDELITIES = {"warehouse_v2", "verified_manifest", "verified_cloud"}


def _parse_message_ids(raw: Any) -> list[int]:
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return []
    if not isinstance(raw, list):
        return []
    out: list[int] = []
    for item in raw:
        try:
            num = int(item)
        except (TypeError, ValueError):
            continue
        if num > 0 and num not in out:
            out.append(num)
    return out


def _collect_manifest_deliveries(data_dir: Path) -> tuple[int, dict[str, dict[str, Any]]]:
    """Scan DATA_DIR/_runs/*/delivery_results.json for verified sent Telegram deliveries."""
    runs_dir = data_dir / "_runs"
    if not runs_dir.is_dir():
        return 0, {}

    manifests_scanned = 0
    deliveries: dict[str, dict[str, Any]] = {}
    for manifest_path in sorted(runs_dir.glob("*/delivery_results.json")):
        manifests_scanned += 1
        try:
            payload = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        sent_items = payload.get("sent")
        if not isinstance(sent_items, list):
            continue
        for item in sent_items:
            if not isinstance(item, dict):
                continue
            video_key = str(item.get("video_id") or item.get("video_key") or "").strip()
            if not video_key:
                platform = str(item.get("platform") or "").strip().lower()
                post_id = str(item.get("post_id") or "").strip()
                if platform and post_id:
                    video_key = f"{platform}:{post_id}"
            if not video_key:
                continue
            msg_ids = _parse_message_ids(item.get("telegram_message_ids"))
            if not msg_ids:
                continue
            existing = deliveries.get(video_key)
            merged_ids = sorted(set((existing or {}).get("message_ids", [])) | set(msg_ids))
            deliveries[video_key] = {
                "profile_url": str(
                    item.get("profile_url") or (existing or {}).get("profile_url") or ""
                ),
                "message_ids": merged_ids,
                "run_id": str(payload.get("run_id") or manifest_path.parent.name),
            }
    return manifests_scanned, deliveries


def reconcile_telegram_replicas(
    warehouse_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    *,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Reconcile warehouse.sqlite3 telegram_replicas against local delivery manifests."""
    resolved_data_dir = runner_data_dir(data_dir)
    root = init_warehouse(warehouse_dir=warehouse_dir, data_dir=resolved_data_dir)
    manifests_scanned, deliveries = _collect_manifest_deliveries(resolved_data_dir)

    inserted = 0
    upgraded = 0
    already_verified = 0
    now = utc_now_iso()

    with connect_db(root) as conn:
        video_rows = conn.execute("SELECT video_key, profile_url FROM videos").fetchall()
        video_map = {str(r["video_key"]): str(r["profile_url"] or "") for r in video_rows}

        replica_rows = conn.execute(
            "SELECT replica_id, video_key, profile_url, message_ids_json, fidelity "
            "FROM telegram_replicas"
        ).fetchall()
        replicas_by_video: dict[str, list[dict[str, Any]]] = {}
        for row in replica_rows:
            replicas_by_video.setdefault(str(row["video_key"]), []).append(dict(row))

        for video_key, delivery in deliveries.items():
            if video_key not in video_map:
                continue
            existing_list = replicas_by_video.get(video_key, [])
            msg_json = json.dumps(delivery["message_ids"])
            profile_url = delivery["profile_url"] or video_map[video_key]

            if not existing_list:
                inserted += 1
                if not dry_run:
                    conn.execute(
                        """
                        INSERT OR REPLACE INTO telegram_replicas
                          (replica_id, video_key, profile_url, message_ids_json, fidelity,
                           recorded_at)
                        VALUES (?, ?, ?, ?, 'verified_manifest', ?)
                        """,
                        (f"tg:{video_key}", video_key, profile_url, msg_json, now),
                    )
                replicas_by_video[video_key] = [
                    {
                        "replica_id": f"tg:{video_key}",
                        "video_key": video_key,
                        "profile_url": profile_url,
                        "message_ids_json": msg_json,
                        "fidelity": "verified_manifest",
                    }
                ]
                continue

            if any(str(r.get("fidelity") or "") in VERIFIED_FIDELITIES for r in existing_list):
                already_verified += 1
                continue

            target = existing_list[0]
            merged_ids = sorted(
                set(_parse_message_ids(target.get("message_ids_json")))
                | set(delivery["message_ids"])
            )
            upgraded += 1
            if not dry_run:
                conn.execute(
                    """
                    UPDATE telegram_replicas
                    SET profile_url = COALESCE(NULLIF(?, ''), profile_url),
                        message_ids_json = ?,
                        fidelity = 'verified_manifest',
                        recorded_at = ?
                    WHERE replica_id = ?
                    """,
                    (profile_url, json.dumps(merged_ids), now, target["replica_id"]),
                )
            target["fidelity"] = "verified_manifest"

        still_missing = 0
        still_unverified = 0
        for video_key in video_map:
            reps = replicas_by_video.get(video_key, [])
            if not reps:
                still_missing += 1
            elif not any(str(r.get("fidelity") or "") in VERIFIED_FIDELITIES for r in reps):
                still_unverified += 1

    return {
        "dry_run": dry_run,
        "total_videos": len(video_map),
        "manifests_scanned": manifests_scanned,
        "manifest_deliveries_found": len(deliveries),
        "inserted": inserted,
        "upgraded": upgraded,
        "already_verified": already_verified,
        "still_missing_replica": still_missing,
        "still_unverified": still_unverified,
    }


def rub_reco_db_path(root: Path) -> Path:
    override = os.environ.get("RUB_RECO_DB", "").strip()
    if override:
        return Path(override).expanduser().resolve()
    return root.parent / "rub-web" / "rub_reco.sqlite3"


def backup_sqlite_databases(
    *,
    data_dir: str | Path | None = None,
    warehouse_dir: str | Path | None = None,
    backup_dir: str | Path | None = None,
    keep_last: int = 7,
) -> dict[str, Any]:
    """Create WAL-safe online hot backups of warehouse.sqlite3 and rub_reco.sqlite3."""
    resolved_data_dir = runner_data_dir(data_dir)
    root = warehouse_root(warehouse_dir=warehouse_dir, data_dir=resolved_data_dir)
    if not warehouse_db_path(root).is_file():
        raise FileNotFoundError("warehouse_db_missing")
    target_root = (
        Path(backup_dir).expanduser().resolve()
        if backup_dir
        else (resolved_data_dir / "backups" / "sqlite").resolve()
    )
    target_root.mkdir(parents=True, exist_ok=True)
    # Always include fractions. Reusing a pruned whole-second name can make
    # the newest snapshot sort before an older one from the same second.
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S.%fZ")
    snapshot_dir = target_root / stamp
    tmp_snapshot_dir = target_root / f".{stamp}.{os.getpid()}.tmp"
    tmp_snapshot_dir.mkdir()

    reco_path = rub_reco_db_path(root)
    missing = []
    candidates = [
        ("warehouse.sqlite3", warehouse_db_path(root)),
        ("rub_reco.sqlite3", reco_path),
    ]
    backed_up: list[dict[str, Any]] = []

    try:
        for label, src_path in candidates:
            if not src_path.is_file():
                missing.append(label)
                continue
            dst_path = tmp_snapshot_dir / label
            src_conn = sqlite3.connect(f"file:{src_path}?mode=ro", uri=True, timeout=30.0)
            dst_conn = sqlite3.connect(str(dst_path), timeout=30.0)
            try:
                src_conn.execute("PRAGMA busy_timeout = 30000")
                dst_conn.execute("PRAGMA busy_timeout = 30000")
                src_conn.backup(dst_conn, pages=256, sleep=0.05)
                check_row = dst_conn.execute("PRAGMA quick_check(1)").fetchone()
                check_ok = bool(check_row and str(check_row[0]).lower() == "ok")
                if not check_ok:
                    raise RuntimeError(f"backup_quick_check_failed:{label}:{check_row}")
            finally:
                dst_conn.close()
                src_conn.close()
            backed_up.append(
                {
                    "name": label,
                    "size_bytes": dst_path.stat().st_size,
                    "sha256": checksum(dst_path),
                    "integrity": "ok",
                }
            )

        manifest = {
            "created_at": utc_now_iso(),
            "snapshot_dir": str(snapshot_dir),
            "databases": backed_up,
            "missing": missing,
        }
        (tmp_snapshot_dir / "manifest.json").write_text(
            json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        tmp_snapshot_dir.rename(snapshot_dir)
    except Exception:
        shutil.rmtree(tmp_snapshot_dir, ignore_errors=True)
        raise

    pruned: list[str] = []
    keep = max(1, int(keep_last))
    # Partial backups must never evict the last complete recovery set.
    existing_snapshots = []
    for candidate in target_root.iterdir():
        if (
            candidate.is_symlink()
            or not candidate.is_dir()
            or not re.fullmatch(r"\d{8}T\d{6}(?:\.\d{6})?Z", candidate.name)
        ):
            continue
        try:
            meta = json.loads((candidate / "manifest.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(meta, dict) and bool(meta.get("missing")) == bool(missing):
            existing_snapshots.append(candidate)
    existing_snapshots.sort(key=lambda folder: folder.name.rstrip("Z"))
    for old_dir in existing_snapshots[:-keep]:
        if old_dir == snapshot_dir:
            continue
        shutil.rmtree(old_dir)
        pruned.append(old_dir.name)

    return {
        "snapshot_dir": str(snapshot_dir),
        "databases": backed_up,
        "pruned_snapshots": pruned,
        "missing": missing,
        "retained_snapshots": len(existing_snapshots) - len(pruned),
    }
