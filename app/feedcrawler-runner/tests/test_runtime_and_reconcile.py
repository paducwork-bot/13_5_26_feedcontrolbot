"""Unit tests for shared runtime locking, SQLite WAL safety, replica reconciliation, and backups."""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from feedcrawler import runtime, warehouse, warehouse_reconcile


class RuntimeHelpersTest(unittest.TestCase):
    def test_safe_error_summary_redacts_secrets_and_preserves_context(self):
        err = RuntimeError(
            "Telegram failed at https://api.telegram.org/bot123456:ABCDEF_ghijklmnop1234567890/send"
            "?api_key=mysecret123 with Authorization: Bearer supersecret_token_xyz"
        )
        summary = runtime.safe_error_summary(err)
        self.assertTrue(summary.startswith("RuntimeError:"))
        self.assertNotIn("ABCDEF_ghijklmnop", summary)
        self.assertNotIn("mysecret123", summary)
        self.assertNotIn("supersecret_token_xyz", summary)
        self.assertIn("bot<redacted>", summary)
        self.assertIn("?<redacted>", summary)
        self.assertIn("Authorization: <redacted>", summary)

    def test_concurrent_stale_lock_waiters_have_one_winner(self):
        from concurrent.futures import ThreadPoolExecutor

        with tempfile.TemporaryDirectory() as tmp:
            lock = Path(tmp) / "test.lock"
            lock.mkdir()
            (lock / "pid").write_text("")
            self.assertFalse(runtime.acquire_lock(lock))
            (lock / "pid").write_text("99999999")
            with ThreadPoolExecutor(max_workers=8) as pool:
                wins = list(pool.map(runtime.acquire_lock, [lock] * 16))
            self.assertEqual(sum(wins), 1)
            runtime.release_lock(lock)

    def test_acquire_lock_recovers_stale_missing_pid_and_respects_held_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            lock_dir = Path(tmp) / "feedcrawler-runner.lock"
            lock_dir.mkdir()
            old = time.time() - 120
            os.utime(lock_dir, (old, old))

            self.assertTrue(runtime.acquire_lock(lock_dir, stale_without_pid_seconds=60))
            self.assertTrue((lock_dir / "pid").is_file())
            self.assertFalse(runtime.acquire_lock(lock_dir, stale_without_pid_seconds=60))

            with (
                mock.patch.dict(os.environ, {"FEEDCONTROL_LOCK_HELD": "1"}),
                runtime.runner_lock(lock_dir) as acquired,
            ):
                self.assertTrue(acquired)

            runtime.release_lock(lock_dir)
            self.assertFalse(lock_dir.exists())


class WarehouseConcurrencyAndReconcileTest(unittest.TestCase):
    def test_connect_db_caches_schema_init_and_sets_busy_timeout(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "warehouse"
            warehouse.init_warehouse(warehouse_dir=root)
            db_path = warehouse.warehouse_db_path(root)

            with (
                mock.patch.object(
                    warehouse,
                    "_ensure_schema_migrations",
                    wraps=warehouse._ensure_schema_migrations,
                ) as spy,
                warehouse.connect_db(root) as conn,
            ):
                busy = conn.execute("PRAGMA busy_timeout").fetchone()[0]
                self.assertGreaterEqual(busy, 30000)
                self.assertEqual(spy.call_count, 0)

            before_mtime = db_path.stat().st_mtime_ns
            with warehouse.connect_db_readonly(root) as ro_conn:
                self.assertEqual(ro_conn.execute("SELECT COUNT(*) FROM videos").fetchone()[0], 0)
                with self.assertRaises(sqlite3.OperationalError):
                    ro_conn.execute("DELETE FROM videos")
            self.assertEqual(db_path.stat().st_mtime_ns, before_mtime)

    def test_reconcile_telegram_replicas_inserts_missing_and_upgrades_unverified(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            wh_dir = data_dir / "warehouse"
            warehouse.init_warehouse(warehouse_dir=wh_dir)

            now = warehouse.utc_now_iso()
            with warehouse.connect_db(wh_dir) as conn:
                for key, post_id in [
                    ("tiktok:101", "101"),
                    ("tiktok:102", "102"),
                    ("tiktok:103", "103"),
                    ("tiktok:104", "104"),
                ]:
                    conn.execute(
                        """
                        INSERT INTO videos
                          (video_key, platform, post_id, bundle_relpath, profile_url,
                           ingested_at, updated_at)
                        VALUES (?, 'tiktok', ?, ?, 'https://www.tiktok.com/@demo', ?, ?)
                        """,
                        (key, post_id, f"videos/tiktok/{post_id}", now, now),
                    )
                conn.execute(
                    """
                    INSERT INTO telegram_replicas
                      (replica_id, video_key, profile_url, message_ids_json, fidelity, recorded_at)
                    VALUES ('legacy:102', 'tiktok:102', '', '[]', 'unverified', ?)
                    """,
                    (now,),
                )
                conn.execute(
                    """
                    INSERT INTO telegram_replicas
                      (replica_id, video_key, profile_url, message_ids_json, fidelity, recorded_at)
                    VALUES ('v2:103', 'tiktok:103', '', '[301]', 'warehouse_v2', ?)
                    """,
                    (now,),
                )

            run_dir = data_dir / "_runs" / "20261207T060000Z"
            run_dir.mkdir(parents=True)
            (run_dir / "delivery_results.json").write_text(
                json.dumps(
                    {
                        "run_id": "20261207T060000Z",
                        "sent": [
                            {
                                "video_id": "tiktok:101",
                                "profile_url": "https://www.tiktok.com/@demo",
                                "telegram_message_ids": [1001, 1002],
                            },
                            {
                                "video_id": "tiktok:102",
                                "profile_url": "https://www.tiktok.com/@demo",
                                "telegram_message_ids": [2001],
                            },
                            {
                                "video_id": "tiktok:103",
                                "profile_url": "https://www.tiktok.com/@demo",
                                "telegram_message_ids": [301],
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )

            dry = warehouse_reconcile.reconcile_telegram_replicas(
                warehouse_dir=wh_dir, data_dir=data_dir, dry_run=True
            )
            self.assertEqual(dry["inserted"], 1)
            self.assertEqual(dry["upgraded"], 1)
            self.assertEqual(dry["already_verified"], 1)
            self.assertEqual(dry["still_missing_replica"], 1)

            applied = warehouse_reconcile.reconcile_telegram_replicas(
                warehouse_dir=wh_dir, data_dir=data_dir, dry_run=False
            )
            self.assertEqual(applied["inserted"], 1)
            self.assertEqual(applied["upgraded"], 1)
            self.assertEqual(applied["still_missing_replica"], 1)
            self.assertEqual(applied["still_unverified"], 0)

            with warehouse.connect_db_readonly(wh_dir) as conn:
                rows = {
                    r["video_key"]: (r["fidelity"], json.loads(r["message_ids_json"]))
                    for r in conn.execute(
                        "SELECT video_key, fidelity, message_ids_json FROM telegram_replicas"
                    ).fetchall()
                }
            self.assertEqual(rows["tiktok:101"], ("verified_manifest", [1001, 1002]))
            self.assertEqual(rows["tiktok:102"], ("verified_manifest", [2001]))
            self.assertEqual(rows["tiktok:103"], ("warehouse_v2", [301]))
            with warehouse.connect_db(wh_dir) as conn:
                stale = dict(
                    conn.execute("SELECT * FROM videos WHERE video_key='tiktok:101'").fetchone()
                )
                stale["telegram_replicas"] = [
                    {"telegram_message_ids": [1001, 1002], "fidelity": "unverified"}
                ]
                warehouse._sync_manifest_to_db(conn, wh_dir, stale)
                self.assertEqual(
                    [
                        r[0]
                        for r in conn.execute(
                            "SELECT fidelity FROM telegram_replicas WHERE video_key='tiktok:101'"
                        )
                    ],
                    ["verified_manifest"],
                )

    def test_custom_backup_and_missing_reco(self):
        with tempfile.TemporaryDirectory() as tmp:
            warehouse.init_warehouse(data_dir=tmp)
            db = Path(tmp) / "custom.sqlite3"
            with mock.patch.dict(os.environ, {"RUB_RECO_DB": str(db)}):
                result = warehouse_reconcile.backup_sqlite_databases(data_dir=tmp)
                self.assertEqual(result["missing"], ["rub_reco.sqlite3"])
                conn = sqlite3.connect(db)
                conn.execute("CREATE TABLE demo (x)")
                conn.close()
                result = warehouse_reconcile.backup_sqlite_databases(data_dir=tmp)
                self.assertEqual(result["missing"], [])
                self.assertEqual(len(result["databases"]), 2)
                complete = Path(result["snapshot_dir"])
                db.rename(db.with_suffix(".offline"))
                for _ in range(2):
                    incomplete = warehouse_reconcile.backup_sqlite_databases(
                        data_dir=tmp, keep_last=1
                    )
                    self.assertEqual(incomplete["missing"], ["rub_reco.sqlite3"])
                self.assertTrue((complete / "rub_reco.sqlite3").is_file())
                self.assertEqual(incomplete["retained_snapshots"], 1)

    def test_backup_sqlite_databases_creates_verified_snapshots_and_rotates(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            wh_dir = data_dir / "warehouse"
            warehouse.init_warehouse(warehouse_dir=wh_dir)

            reco_dir = data_dir / "rub-web"
            reco_dir.mkdir(parents=True)
            reco_db = reco_dir / "rub_reco.sqlite3"
            rc = sqlite3.connect(str(reco_db))
            rc.execute("CREATE TABLE demo (id INTEGER PRIMARY KEY)")
            rc.execute("INSERT INTO demo VALUES (42)")
            rc.commit()
            rc.close()

            backup_root = data_dir / "backups" / "sqlite"
            for old_stamp in ("20261201T000000Z", "20261202T000000Z"):
                d = backup_root / old_stamp
                d.mkdir(parents=True)
                (d / "manifest.json").write_text("{}", encoding="utf-8")

            summary = warehouse_reconcile.backup_sqlite_databases(
                data_dir=data_dir,
                warehouse_dir=wh_dir,
                backup_dir=backup_root,
                keep_last=2,
            )
            names = {entry["name"] for entry in summary["databases"]}
            self.assertEqual(names, {"warehouse.sqlite3", "rub_reco.sqlite3"})
            self.assertEqual(summary["retained_snapshots"], 2)
            self.assertEqual(summary["pruned_snapshots"], ["20261201T000000Z"])
            snap = Path(summary["snapshot_dir"])
            self.assertTrue((snap / "manifest.json").is_file())

            restored = sqlite3.connect(str(snap / "rub_reco.sqlite3"))
            self.assertEqual(restored.execute("SELECT id FROM demo").fetchone()[0], 42)
            restored.close()

    def test_delivery_retry_after_raises_on_final_attempt_and_history_file_supported(self):
        import asyncio

        from feedcrawler import delivery, ingestion

        with tempfile.TemporaryDirectory() as tmp:
            hist_file = Path(tmp) / "history.txt"
            hist_file.write_text("tiktok:111\nyoutube:222\n", encoding="utf-8")
            parsed = ingestion.history_ids_from_env({"CRAWLER_HISTORY_FILE": str(hist_file)})
            self.assertEqual(parsed, {"tiktok:111", "youtube:222"})

        async def always_retry_after():
            raise delivery.RetryAfter(0)

        with (
            mock.patch.object(delivery.asyncio, "sleep", new=mock.AsyncMock()),
            self.assertRaises(delivery.RetryAfter),
        ):
            asyncio.run(delivery.telegram_call_with_retry(always_retry_after))

    def test_connect_db_persists_user_version_and_replica_index(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "warehouse"
            warehouse.init_warehouse(warehouse_dir=root)
            with warehouse.connect_db_readonly(root) as ro:
                ver = ro.execute("PRAGMA user_version").fetchone()[0]
                self.assertEqual(ver, warehouse.SCHEMA_USER_VERSION)
                indexes = {
                    r[1] for r in ro.execute("PRAGMA index_list(telegram_replicas)").fetchall()
                }
                self.assertIn("idx_telegram_replicas_video_fidelity", indexes)


if __name__ == "__main__":
    unittest.main()
