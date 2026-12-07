from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from feedcrawler.warehouse import connect_db, enrich_warehouse_videos, init_warehouse


class WarehouseEnrichTest(unittest.TestCase):
    def test_enrich_skips_classify_cleanly_without_llm_key_and_runs_with_mocks(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = init_warehouse(warehouse_dir=Path(tmp) / "warehouse")
            with mock.patch.dict(os.environ, {"LLM_API_KEY": ""}, clear=False):
                res = enrich_warehouse_videos(
                    warehouse_dir=root,
                    run_extract_audio=False,
                    run_backfill_metrics=False,
                    run_published_at=False,
                    run_transcribe=False,
                    run_classify=True,
                    run_engagement=True,
                )
            self.assertEqual(res["classify"]["skipped_reason"], "missing_llm_api_key")
            self.assertIsNotNone(res["score_engagement"])

    def test_enrich_filters_video_keys_to_pending_transcript_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = init_warehouse(warehouse_dir=Path(tmp) / "warehouse")
            with connect_db(root) as conn:
                conn.execute(
                    """
                    INSERT INTO videos (
                      video_key, platform, post_id, bundle_relpath, source_status,
                      has_video, has_transcript, audio_gate_status, classification_status,
                      ingested_at, updated_at
                    ) VALUES (
                      'tiktok:999', 'tiktok', '999', 'videos/tiktok/999', 'complete',
                      1, 1, 'transcript_ready', 'unclassified',
                      '2026-12-06T00:00:00Z', '2026-12-06T00:00:00Z'
                    )
                    """
                )
                conn.commit()

            transcribe_called = []

            def fake_transcribe(path: Path, model: str):
                transcribe_called.append(path)
                return {"text": "hi", "segments": []}

            with mock.patch.dict(os.environ, {"LLM_API_KEY": ""}, clear=False):
                res = enrich_warehouse_videos(
                    warehouse_dir=root,
                    video_keys=["tiktok:999"],
                    run_extract_audio=False,
                    run_backfill_metrics=False,
                    run_published_at=False,
                    run_transcribe=True,
                    run_classify=True,
                    run_engagement=False,
                    transcribe_fn=fake_transcribe,
                )
            self.assertEqual(transcribe_called, [])
            self.assertEqual(res["transcribe"]["transcribed"], 0)


if __name__ == "__main__":
    unittest.main()
