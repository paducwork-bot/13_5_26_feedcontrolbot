from __future__ import annotations

import hashlib
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from feedcrawler.script_profiler import (
    LINGUISTICS_DB_FILENAME,
    PROFILER_VERSION,
    detect_script_languages,
    load_lexical_dictionaries,
    profile_cues,
    profile_warehouse_scripts,
)
from feedcrawler.warehouse import connect_db, init_warehouse


class ScriptProfilerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.dicts = load_lexical_dictionaries(allow_external=False)

    def test_english_easy_vs_advanced_band_and_patterns(self) -> None:
        easy_cues = [
            {"id": "c0", "start": 0.0, "end": 4.0, "text": "Hello friend, good morning!"},
            {"id": "c1", "start": 4.2, "end": 8.2, "text": "I eat an apple and drink tea at home."},
            {
                "id": "c2",
                "start": 8.4,
                "end": 12.4,
                "text": "My mother and father love our small cat.",
            },
            {"id": "c3", "start": 12.6, "end": 16.6, "text": "Today is hot, so we walk to school."},
            {
                "id": "c4",
                "start": 16.8,
                "end": 21.0,
                "text": "We read a good book and study together.",
            },
        ]
        adv_cues = [
            {
                "id": "c0",
                "start": 0.0,
                "end": 3.5,
                "text": (
                    "However, algorithmic governance tends to exacerbate structural asymmetry."
                ),
            },
            {
                "id": "c1",
                "start": 3.6,
                "end": 7.0,
                "text": (
                    "Consequently, legislators must figure out empirical accountability frameworks."
                ),
            },
            {
                "id": "c2",
                "start": 7.1,
                "end": 10.6,
                "text": (
                    "Although consensus appears plausible, ubiquitous bureaucracy "
                    "mitigates efficacy."
                ),
            },
            {
                "id": "c3",
                "start": 10.7,
                "end": 14.5,
                "text": (
                    "Furthermore, researchers have shown that corroborated hypotheses "
                    "corroborate nuance."
                ),
            },
            {
                "id": "c4",
                "start": 14.6,
                "end": 18.2,
                "text": (
                    "If institutions would ameliorate opacity, citizen trust might "
                    "flourish significantly."
                ),
            },
        ]

        easy_res = profile_cues(
            video_key="youtube:en_easy",
            cues=easy_cues,
            dicts=self.dicts,
            metadata_language="en",
            pack_language="en",
            duration_sec=22.0,
            audio_type="speech",
            sub_pack_sha256="sha_easy",
        )
        adv_res = profile_cues(
            video_key="youtube:en_adv",
            cues=adv_cues,
            dicts=self.dicts,
            metadata_language="en",
            pack_language="en",
            duration_sec=19.0,
            audio_type="speech",
            sub_pack_sha256="sha_adv",
        )
        assert easy_res is not None and adv_res is not None

        self.assertEqual(easy_res["row"]["scale_id"], "en_cefr")
        self.assertLessEqual(easy_res["row"]["band_index"], 2)
        self.assertGreaterEqual(adv_res["row"]["band_index"], 4)
        self.assertGreater(adv_res["row"]["difficulty_0_1"], easy_res["row"]["difficulty_0_1"])
        self.assertGreater(adv_res["row"]["speech_rate_spm"], easy_res["row"]["speech_rate_spm"])

        adv_pattern_ids = {p["id"] for p in json.loads(adv_res["row"]["patterns_json"])}
        self.assertIn("en:connector_contrast", adv_pattern_ids)
        self.assertIn("en:connector_cause_effect", adv_pattern_ids)
        self.assertIn("en:phrasal_verb_core", adv_pattern_ids)
        self.assertIn("en:academic_hedging", adv_pattern_ids)
        self.assertEqual(adv_res["row"]["cloze_eligible"], 1)

    def test_chinese_hsk_separation_simplified_and_patterns(self) -> None:
        easy_zh = [
            {"id": "c0", "start": 0.0, "end": 4.0, "text": "你好，我的朋友，今天天气很好。"},
            {
                "id": "c1",
                "start": 4.2,
                "end": 8.4,
                "text": "我喜欢喝茶和吃苹果，我们在学校学习汉语。",
            },
            {"id": "c2", "start": 8.6, "end": 12.8, "text": "明天上午我去北京看爸爸妈妈。"},
            {"id": "c3", "start": 13.0, "end": 17.2, "text": "谢谢老师，再见！"},
        ]
        # Traditional Chinese + HSK5/6 vocabulary + classic patterns
        hard_zh = [
            {
                "id": "c0",
                "start": 0.0,
                "end": 3.5,
                "text": "雖然宏觀經濟形勢嚴峻，但是我們依然堅持可持續發展策略。",
            },
            {
                "id": "c1",
                "start": 3.6,
                "end": 7.0,
                "text": "越深入探討人工智能的潛力，越能體會制度規範的重要性。",
            },
            {
                "id": "c2",
                "start": 7.1,
                "end": 10.6,
                "text": "無論面對什麼危機，只有徹底克服矛盾才能突破瓶頸。",
            },
            {
                "id": "c3",
                "start": 10.7,
                "end": 14.2,
                "text": "這項技術不僅促進效率提升，而且廣泛應用於金融與醫療領域。",
            },
        ]

        easy_res = profile_cues(
            video_key="douyin:zh_easy",
            cues=easy_zh,
            dicts=self.dicts,
            metadata_language="zh",
            pack_language="zh",
            duration_sec=18.0,
            audio_type="speech",
            sub_pack_sha256="sha_zh_easy",
        )
        hard_res = profile_cues(
            video_key="bilibili:zh_hard",
            cues=hard_zh,
            dicts=self.dicts,
            metadata_language="zh",
            pack_language="zh",
            duration_sec=15.0,
            audio_type="speech",
            sub_pack_sha256="sha_zh_hard",
        )
        assert easy_res is not None and hard_res is not None

        self.assertEqual(easy_res["row"]["scale_id"], "zh_hsk")
        self.assertLessEqual(easy_res["row"]["band_index"], 2)
        self.assertGreaterEqual(hard_res["row"]["band_index"], 4)
        self.assertGreater(hard_res["row"]["difficulty_0_1"], easy_res["row"]["difficulty_0_1"])

        hard_patterns = {p["id"] for p in json.loads(hard_res["row"]["patterns_json"])}
        self.assertIn("zh:suiran_danshi", hard_patterns)
        self.assertIn("zh:yue_yue", hard_patterns)
        self.assertIn("zh:zhiyou_cai", hard_patterns)
        self.assertIn("zh:budan_erqie", hard_patterns)

        # Ensure Traditional Chinese was normalized to Simplified in vocab index
        vocab_terms = {r[1] for r in hard_res["vocab_rows"]}
        self.assertIn("经济", vocab_terms)
        self.assertNotIn("經濟", vocab_terms)

    def test_mislabeled_language_and_music_only_gating(self) -> None:
        zh_cues = [
            {"id": "c0", "start": 0.0, "end": 3.0, "text": "坏了，碎了，我的手机掉在地上了"},
            {"id": "c1", "start": 3.2, "end": 6.2, "text": "今天真的太倒霉了，大家帮我想想办法"},
        ]
        lang, sec, bilingual = detect_script_languages(
            zh_cues, metadata_language="en", pack_language="en"
        )
        self.assertEqual(lang, "zh")
        self.assertIsNone(sec)
        self.assertFalse(bilingual)

        music_res = profile_cues(
            video_key="tiktok:music_zh",
            cues=zh_cues * 4,
            dicts=self.dicts,
            metadata_language="zh",
            pack_language="zh",
            duration_sec=28.0,
            audio_type="music_only",
            sub_pack_sha256="sha_music",
        )
        assert music_res is not None
        self.assertEqual(music_res["row"]["cloze_eligible"], 0)
        self.assertLessEqual(music_res["row"]["profiler_confidence"], 0.4)

    def test_long_video_windows_and_incremental_warehouse_profile(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            wdir = Path(tmp) / "warehouse"
            init_warehouse(warehouse_dir=wdir)
            bundle = wdir / "videos" / "youtube" / "long_en_1"
            tr_dir = bundle / "transcripts"
            tr_dir.mkdir(parents=True, exist_ok=True)

            long_cues = []
            for i in range(40):
                start = i * 5.0
                end = start + 4.5
                long_cues.append(
                    {
                        "id": f"c{i}",
                        "start": start,
                        "end": end,
                        "text": (
                            "However, sustainable economy requires significant innovation "
                            "and pragmatic collaboration across global communities."
                        ),
                    }
                )
            pack_path = tr_dir / "sub_pack.json"
            pack_payload = {
                "schema_version": "onlydict.subtitle_pack.v1",
                "video_key": "youtube:long_en_1",
                "source_language": "en",
                "cues": long_cues,
                "translations": {},
            }
            pack_bytes = json.dumps(pack_payload, ensure_ascii=False).encode("utf-8")
            pack_path.write_bytes(pack_bytes)
            sha1 = hashlib.sha256(pack_bytes).hexdigest()

            with connect_db(wdir) as conn:
                conn.execute(
                    """
                    INSERT INTO videos (
                      video_key, platform, post_id, bundle_relpath, title,
                      source_status, has_video, has_transcript, duration_sec,
                      audio_type, video_language, ingested_at, updated_at
                    ) VALUES (
                      ?, ?, ?, ?, ?, 'complete', 1, 1, 210.0, 'speech', 'en',
                      '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z'
                    )
                    """,
                    (
                        "youtube:long_en_1",
                        "youtube",
                        "long_en_1",
                        "videos/youtube/long_en_1",
                        "Sustainable economy explainer",
                    ),
                )
                conn.execute(
                    """
                    INSERT INTO assets (
                      asset_id, video_key, role, relpath, sha256,
                      size_bytes, media_type, verified_at
                    ) VALUES (
                      ?, ?, 'subtitle_pack', ?, ?, ?, 'application/json',
                      '2026-12-13T00:00:00Z'
                    )
                    """,
                    (
                        "a1",
                        "youtube:long_en_1",
                        "videos/youtube/long_en_1/transcripts/sub_pack.json",
                        sha1,
                        len(pack_bytes),
                    ),
                )
                conn.commit()

            first = profile_warehouse_scripts(warehouse_dir=wdir, allow_external_dict=False)
            self.assertEqual(first["profiled"], 1)
            self.assertEqual(first["skipped_unchanged"], 0)
            self.assertEqual(first["total_indexed"], 1)

            # Second run should skip unchanged via (sub_pack_sha256, profiler_version)
            second = profile_warehouse_scripts(warehouse_dir=wdir, allow_external_dict=False)
            self.assertEqual(second["profiled"], 0)
            self.assertEqual(second["skipped_unchanged"], 1)

            ldb = wdir / LINGUISTICS_DB_FILENAME
            self.assertTrue(ldb.is_file())
            conn = sqlite3.connect(str(ldb))
            conn.row_factory = sqlite3.Row
            try:
                row = conn.execute(
                    "SELECT * FROM video_linguistics WHERE video_key = ?",
                    ("youtube:long_en_1",),
                ).fetchone()
                assert row is not None
                self.assertEqual(row["language"], "en")
                self.assertEqual(row["duration_tier"], "long")
                self.assertEqual(row["profiler_version"], PROFILER_VERSION)
                windows = json.loads(row["best_windows_json"])
                self.assertGreaterEqual(len(windows), 1)

                vocab_hit = conn.execute(
                    "SELECT occurrence_count, cue_indices_json FROM video_vocab_index "
                    "WHERE language='en' AND normalized_term='significant' AND video_key=?",
                    ("youtube:long_en_1",),
                ).fetchone()
                assert vocab_hit is not None
                self.assertEqual(vocab_hit["occurrence_count"], 40)
            finally:
                conn.close()


if __name__ == "__main__":
    unittest.main()
