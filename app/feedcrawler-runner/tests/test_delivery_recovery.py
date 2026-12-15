"""Offline delivery receipts, incremental history and retry boundaries."""

import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from feedcrawler import channel_baseline, delivery, sync_cloud, warehouse


class DeliveryRecoveryTest(unittest.TestCase):
    def test_prefers_sendable_and_deduplicates_across_targets(self):
        item = {"video_id": "youtube:x", "media_paths": ["x.mp4"]}
        result = delivery.deliver_crawl_results(
            {"items": [dict(item, media_paths=[]), item, dict(item, thread_id=2)]},
            sender=lambda items: {"sent": items},
        )
        self.assertEqual(result["sent"], [item])
        self.assertFalse(result["failed"])

    def test_interrupted_send_persists_first_receipt_before_second_item(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run = root / "_runs" / "interrupted"
            items = [{"video_id": "youtube:" + k, "media_paths": [k + ".mp4"]} for k in ("a", "b")]
            for item in items:
                (root / item["media_paths"][0]).write_bytes(b"media")
            with (
                patch.object(delivery, "telegram_upload_backend", return_value="bot_api"),
                patch.object(delivery, "Bot"),
                patch.object(delivery, "required_env", return_value="unused"),
                patch.object(
                    delivery, "send_post_with_retry", side_effect=[[77], asyncio.CancelledError()]
                ),
            ):
                with self.assertRaises(asyncio.CancelledError):
                    delivery.deliver_crawl_results({"items": items}, run_dir=run)
            record = json.loads((run / "delivery_pending.jsonl").read_text())
            self.assertEqual(record["telegram_message_ids"], [77])
            self.assertEqual(record["video_id"], "youtube:a")
            with (
                patch.object(warehouse, "retain_delivery_to_warehouse", return_value=[{}]),
                patch.object(
                    sync_cloud, "api_request", return_value={"ok": True, "sent_synced": 1}
                ) as api,
                patch.object(delivery, "deliver_items_to_telegram") as send,
            ):
                self.assertEqual(delivery.recover_pending_deliveries(root), {"youtube:a"})
                synced = api.call_args.args[2]["sent"][0]
                self.assertNotIn("staging_identity", synced)
                self.assertNotIn("media_paths", synced)
                self.assertEqual(synced["telegram_message_ids"], [77])
                self.assertTrue((run / "delivery_receipts.jsonl").exists())
                send.assert_not_called()

    def test_replay_retains_only_outstanding_items_without_resending_or_cleaning(self):
        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp)
            run = data / "_runs" / "example"
            sent = [
                {"video_id": "youtube:" + key, "status": "sent", "telegram_message_ids": [i]}
                for i, key in enumerate(("a", "b"), 1)
            ]
            for record in sent:
                delivery._checkpoint(run, record)
            with (
                patch.object(
                    warehouse,
                    "retain_delivery_to_warehouse",
                    side_effect=[[{}], OSError("disk busy"), [{}]],
                ) as retain,
                patch.object(delivery, "sync_delivery_status", return_value={"ok": True}) as sync,
                patch.object(delivery, "cleanup_delivered_media", return_value={}) as cleanup,
                patch.object(delivery, "deliver_items_to_telegram") as send,
            ):
                result = delivery.sync_and_cleanup_delivery(
                    {"sent": sent, "_checkpoint_dir": run}, data
                )
                self.assertEqual(result["retention_pending"], 1)
                self.assertEqual(cleanup.call_args.args[0]["sent"], [sent[0]])
                self.assertEqual(
                    delivery.recover_pending_deliveries(data), {"youtube:a", "youtube:b"}
                )
                self.assertEqual(retain.call_count, 3)
                self.assertEqual(retain.call_args.args[0]["sent"], [sent[1]])
                sync.assert_called_once()
                cleanup.assert_called_once()
                send.assert_not_called()
                self.assertEqual(delivery.recover_pending_deliveries(data), set())

    def test_replay_rejects_replaced_media_but_preserves_sent_status(self):
        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp)
            run = data / "_runs" / "retry"
            media = data / "video.mp4"
            media.write_bytes(b"original")
            item = {"status": "sent", "video_id": "youtube:x", "media_paths": [media.name]}
            item["staging_identity"] = delivery._staging_identity(item, data)
            delivery._checkpoint(run, item)
            media.write_bytes(b"new upload")
            with (
                patch.object(warehouse, "retain_delivery_to_warehouse") as retain,
                patch.object(delivery, "sync_delivery_status", return_value={"ok": True}) as sync,
            ):
                self.assertEqual(delivery.recover_pending_deliveries(data), {"youtube:x"})
                retain.assert_not_called()
                sync.assert_called_once()
                self.assertTrue((run / "delivery_pending.jsonl").exists())
                self.assertEqual(media.read_bytes(), b"new upload")

    def test_damaged_receipt_is_preserved_and_stops_automatic_resend(self):
        with tempfile.TemporaryDirectory() as tmp:
            run = Path(tmp) / "_runs" / "damaged"
            run.mkdir(parents=True)
            ledger = run / "delivery_pending.jsonl"
            ledger.write_bytes(b'{"status":"sent"')
            with self.assertRaisesRegex(ValueError, "damaged_delivery_receipt:damaged:1"):
                delivery.recover_pending_deliveries(Path(tmp))
            self.assertEqual(ledger.read_bytes(), b'{"status":"sent"')

    def test_sync_chunks_and_rejects_partial_ack(self):
        items = [{"video_id": f"youtube:{i}"} for i in range(1001)]

        def fake_api(method, path, payload):
            self.assertLessEqual(len(payload["sent"]), 500)
            return {"ok": True, "sent_synced": len(payload["sent"])}

        with patch.object(sync_cloud, "api_request", side_effect=fake_api) as call:
            result = sync_cloud.sync_delivery_status(items, [items[0]])
            self.assertEqual(result["sent_synced"], 1001)
            self.assertEqual(call.call_count, 3)
        with patch.object(sync_cloud, "api_request", return_value={"ok": True, "sent_synced": 0}):
            with self.assertRaises(RuntimeError):
                sync_cloud.sync_delivery_status(items[:1])

    def test_failed_second_batch_resumes_from_last_ack(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run = root / "_runs" / "example"
            failures = [{"status": "failed", "video_id": f"youtube:{i}"} for i in range(501)]
            run.mkdir(parents=True)
            (run / "delivery_pending.jsonl").write_text(
                "".join(json.dumps(row) + "\n" for row in failures), encoding="utf-8"
            )
            with patch.object(
                sync_cloud,
                "api_request",
                side_effect=[
                    {"ok": True, "failed_synced": 500},
                    TimeoutError,
                    {"ok": True, "failed_synced": 1},
                ],
            ) as api:
                with self.assertRaises(TimeoutError):
                    delivery.recover_pending_deliveries(root)
                delivery.recover_pending_deliveries(root)
                self.assertEqual(api.call_count, 3)
                self.assertEqual(api.call_args.args[2]["failed"], failures[-1:])

    def test_incremental_history_uses_inclusive_watermark_and_repairs_drift(self):
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.dict(os.environ, {"CLOUDFLARE_API_URL": "https://example.invalid"}),
        ):
            path = Path(tmp) / "cache.json"
            meta = {"count": 1, "latest": "2026-12-14 06:00:00"}
            with patch.object(
                sync_cloud,
                "api_request",
                side_effect=[meta, ["a"], dict(meta, count=2), ["a", "b"], meta, [], ["b"]],
            ) as api:
                self.assertEqual(sync_cloud.fetch_history(path, 1), ["a"])
                self.assertEqual(sync_cloud.fetch_history(path, 1), ["a", "b"])
                self.assertIn("?since=", api.call_args.args[1])
                self.assertEqual(sync_cloud.fetch_history(path, 1), ["b"])
                self.assertEqual(api.call_args.args[1], "/api/history")

    def test_history_skips_only_assets_present_and_scoped(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = warehouse.init_warehouse(data_dir=tmp)
            with warehouse.connect_db(root) as conn:
                conn.execute("""INSERT INTO videos
                    (video_key,platform,post_id,bundle_relpath,ingested_at,updated_at)
                    VALUES ('tiktok:1','tiktok','1','videos/tiktok/1','now','now')""")
                conn.execute("""INSERT INTO assets
                    (asset_id,video_key,role,relpath,size_bytes,sha256,verified_at)
                    VALUES ('x','tiktok:1','image','test.jpg',3,'fake','now')""")
            self.assertFalse(channel_baseline.load_warehouse_video_ids(tmp))
            (root / "test.jpg").write_bytes(b"abc")
            self.assertEqual(channel_baseline.load_warehouse_video_ids(tmp), {"tiktok:1"})
