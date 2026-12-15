from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from feedcrawler.subtitle_translate import (
    SCHEMA_VERSION,
    AgyCliSubtitleTranslator,
    GoogleTranslateWebClient,
    HybridSubtitleTranslator,
    OpenAICompatibleBatchTranslator,
    RateLimitError,
    build_subtitle_pack_for_video,
    build_webvtt,
    choose_primary_subtitle_asset,
    detect_script_language,
    parse_subtitle_cues,
    resolve_transliteration_info,
    translate_warehouse_subtitles,
)
from feedcrawler.warehouse import connect_db, init_warehouse


class SubtitleTranslateTest(unittest.TestCase):
    def test_parse_youtube_rolling_vtt_deduplicates_cleanly(self) -> None:
        raw_vtt = """WEBVTT
Kind: captions
Language: en

00:00:00.000 --> 00:00:01.790 align:start position:0%
 
Sam<00:00:00.200><c> Altman</c><00:00:00.700><c> said</c>

00:00:01.790 --> 00:00:01.800 align:start position:0%
Sam Altman said
 

00:00:01.800 --> 00:00:03.890 align:start position:0%
Sam Altman said
&gt;&gt; we<00:00:02.300><c> build</c><00:00:02.700><c> AI</c>

00:00:03.890 --> 00:00:03.900 align:start position:0%
&gt;&gt; we build AI
"""
        cues = parse_subtitle_cues(raw_vtt)
        self.assertEqual(len(cues), 2)
        self.assertEqual(cues[0].text, "Sam Altman said")
        self.assertEqual(cues[1].text, ">> we build AI")
        self.assertAlmostEqual(cues[0].start, 0.0, places=2)
        self.assertAlmostEqual(cues[0].end, 1.8, places=2)

    def test_parse_youtube_rolling_vtt_tightens_early_start_safely(self) -> None:
        raw_vtt = """WEBVTT
Kind: captions
Language: en

00:00:03.000 --> 00:00:07.500 align:start position:0%
<00:00:05.400><c>Hello</c><00:00:05.900><c> world</c>

00:00:48.720 --> 00:00:50.210 align:start position:0%
do <00:00:50.168><c>next?”</c>

00:03:13.890 --> 00:03:15.680 align:start position:0%
information.<00:03:14.992><c> It's</c><00:03:15.192><c> just</c>
"""
        cues = parse_subtitle_cues(raw_vtt)
        self.assertEqual(len(cues), 3)
        # Empty lead before <00:00:05.400> -> snaps to 5.40 - 0.12 = 5.28
        self.assertAlmostEqual(cues[0].start, 5.28, places=2)
        # Short unpunctuated lead "do" with 1.448s gap -> advances past dead air (~49.74)
        self.assertGreater(cues[1].start, 49.5)
        self.assertLess(cues[1].start, 49.95)
        # Punctuated lead "information." -> preserved at 193.89 so word is never clipped
        self.assertAlmostEqual(cues[2].start, 193.89, places=2)

    def test_script_detection_and_transliteration_kinds(self) -> None:
        self.assertEqual(detect_script_language("为何生命最终都会走向死亡"), "zh")
        self.assertEqual(detect_script_language("アーニャさんの母です"), "ja")
        self.assertEqual(detect_script_language("안녕하세요 여러분"), "ko")
        self.assertEqual(detect_script_language("Привет мир сегодня"), "ru")
        self.assertEqual(detect_script_language("Xin chào các bạn nhé"), "vi")

        self.assertEqual(resolve_transliteration_info("zh", "你好世界"), (True, "pinyin"))
        self.assertEqual(resolve_transliteration_info("ja", "こんにちは"), (True, "romaji"))
        self.assertEqual(resolve_transliteration_info("ko", "안녕하세요"), (True, "romanization"))
        self.assertEqual(resolve_transliteration_info("ru", "Привет"), (True, "transliteration"))
        self.assertEqual(resolve_transliteration_info("en", "Hello world"), (False, None))

    def test_build_pack_preserves_existing_languages_and_adds_new_language(self) -> None:
        srt = (
            "1\n00:00:00,240 --> 00:00:04,440\n你好世界\n\n2\n00:00:04,500 --> 00:00:07,000\n谢谢\n"
        )

        def fake_translate(lines, sl, tl, want_rm):
            trans = [f"[{tl}] {ln}" for ln in lines]
            rms = [f"pinyin({ln})" for ln in lines] if want_rm else [None for _ in lines]
            return trans, rms, "zh"

        pack_vi, changed_vi = build_subtitle_pack_for_video(
            video_key="douyin:1",
            source_relpath="videos/douyin/1/transcripts/asr_mlx_whisper.srt",
            source_sha256="abc123",
            raw_subtitle_text=srt,
            source_language="zh",
            target_langs=["vi"],
            translate_fn=fake_translate,
        )
        self.assertTrue(changed_vi)
        self.assertEqual(pack_vi["schema_version"], SCHEMA_VERSION)
        self.assertTrue(pack_vi["needs_transliteration"])
        self.assertEqual(pack_vi["transliteration_kind"], "pinyin")
        self.assertEqual(pack_vi["cues"][0]["sourceTransliteration"], "pinyin(你好世界)")
        self.assertEqual(pack_vi["translations"]["vi"]["cues"], ["[vi] 你好世界", "[vi] 谢谢"])

        # Second pass requesting vi again should be a no-op
        _, changed_repeat = build_subtitle_pack_for_video(
            video_key="douyin:1",
            source_relpath="videos/douyin/1/transcripts/asr_mlx_whisper.srt",
            source_sha256="abc123",
            raw_subtitle_text=srt,
            source_language="zh",
            target_langs=["vi"],
            existing_pack=pack_vi,
            translate_fn=fake_translate,
        )
        self.assertFalse(changed_repeat)

        # Third pass requesting English should keep vi and add en without re-translating vi
        pack_multi, changed_en = build_subtitle_pack_for_video(
            video_key="douyin:1",
            source_relpath="videos/douyin/1/transcripts/asr_mlx_whisper.srt",
            source_sha256="abc123",
            raw_subtitle_text=srt,
            source_language="zh",
            target_langs=["vi", "en"],
            existing_pack=pack_vi,
            translate_fn=fake_translate,
        )
        self.assertTrue(changed_en)
        self.assertIn("vi", pack_multi["translations"])
        self.assertIn("en", pack_multi["translations"])
        self.assertEqual(pack_multi["translations"]["en"]["cues"], ["[en] 你好世界", "[en] 谢谢"])

    def test_choose_primary_subtitle_asset_prioritizes_lyrics_and_ignores_translated(self) -> None:
        assets = [
            {"relpath": "videos/d/1/transcripts/asr_mlx_whisper.srt", "size_bytes": 120},
            {"relpath": "videos/d/1/transcripts/sub_translated_vi.vtt", "size_bytes": 200},
            {"relpath": "videos/d/1/transcripts/lyrics_verified_zh.srt", "size_bytes": 110},
        ]
        chosen = choose_primary_subtitle_asset(assets, video_language="zh")
        self.assertIsNotNone(chosen)
        self.assertEqual(chosen["relpath"], "videos/d/1/transcripts/lyrics_verified_zh.srt")

    def test_choose_primary_subtitle_asset_skips_platform_translated_even_with_poisoned_lang(
        self,
    ) -> None:
        assets = [
            {"relpath": "videos/tiktok/9/transcripts/subtitle_01_vi.vtt", "size_bytes": 3000},
            {"relpath": "videos/tiktok/9/transcripts/subtitle_02_en.vtt", "size_bytes": 1900},
        ]
        chosen = choose_primary_subtitle_asset(
            assets,
            video_language="vi",
            transcript_sources={
                "videos/tiktok/9/transcripts/subtitle_01_vi.vtt": "platform_translated",
                "videos/tiktok/9/transcripts/subtitle_02_en.vtt": "platform_automatic",
            },
        )
        self.assertIsNotNone(chosen)
        self.assertEqual(chosen["relpath"], "videos/tiktok/9/transcripts/subtitle_02_en.vtt")

        chosen_by_name = choose_primary_subtitle_asset(
            assets,
            video_language="vi",
            translated_names={"subtitle_01_vi.vtt"},
        )
        self.assertIsNotNone(chosen_by_name)
        self.assertEqual(
            chosen_by_name["relpath"], "videos/tiktok/9/transcripts/subtitle_02_en.vtt"
        )

    def test_translate_warehouse_subtitles_rebuilds_pack_from_original_over_translated(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = init_warehouse(warehouse_dir=Path(tmp) / "warehouse")
            bundle = root / "videos" / "tiktok" / "901"
            meta_dir = bundle / "metadata"
            tr_dir = bundle / "transcripts"
            meta_dir.mkdir(parents=True, exist_ok=True)
            tr_dir.mkdir(parents=True, exist_ok=True)

            vi_vtt = "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nĐây là bài toán Hilbert.\n"
            en_vtt = "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nThis is the Hilbert problem.\n"
            (tr_dir / "subtitle_01_vi.vtt").write_text(vi_vtt, encoding="utf-8")
            (tr_dir / "subtitle_02_en.vtt").write_text(en_vtt, encoding="utf-8")
            (meta_dir / "subtitles.json").write_text(
                json.dumps(
                    {
                        "status": "downloaded",
                        "track_count": 2,
                        "tracks": [
                            {
                                "language": "vi",
                                "source": "translated",
                                "status": "downloaded",
                                "files": ["subtitle_01_vi.vtt"],
                            },
                            {
                                "language": "en",
                                "source": "automatic",
                                "status": "downloaded",
                                "files": ["subtitle_02_en.vtt"],
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )
            rel_vi = "videos/tiktok/901/transcripts/subtitle_01_vi.vtt"
            rel_en = "videos/tiktok/901/transcripts/subtitle_02_en.vtt"
            # Pre-seed a broken sub_pack.json pointing to the translated vi track
            (tr_dir / "sub_pack.json").write_text(
                json.dumps(
                    {
                        "schema_version": SCHEMA_VERSION,
                        "video_key": "tiktok:901",
                        "source_relpath": rel_vi,
                        "source_sha256": "shavi",
                        "source_language": "vi",
                        "needs_transliteration": False,
                        "transliteration_kind": None,
                        "cues": [
                            {
                                "id": "c0",
                                "start": 0.0,
                                "end": 2.0,
                                "text": "Đây là bài toán Hilbert.",
                            }
                        ],
                        "translations": {},
                    }
                ),
                encoding="utf-8",
            )
            with connect_db(root) as conn:
                conn.execute(
                    """
                    INSERT INTO videos (
                      video_key, platform, post_id, bundle_relpath, source_status,
                      has_video, has_transcript, video_language, audio_gate_status,
                      classification_status, ingested_at, updated_at
                    ) VALUES (
                      'tiktok:901', 'tiktok', '901', 'videos/tiktok/901', 'complete',
                      1, 1, 'vi', 'transcript_ready',
                      'classified', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z'
                    )
                    """
                )
                for aid, rel, sha, raw in (
                    ("a1", rel_vi, "shavi", vi_vtt),
                    ("a2", rel_en, "shaen", en_vtt),
                ):
                    conn.execute(
                        """
                        INSERT INTO assets (
                          asset_id, video_key, role, relpath, sha256,
                          size_bytes, media_type, verified_at
                        ) VALUES (
                          ?, 'tiktok:901', 'subtitle', ?, ?, ?, 'text/vtt', '2026-12-08T00:00:00Z'
                        )
                        """,
                        (aid, rel, sha, len(raw.encode("utf-8"))),
                    )
                conn.commit()

            def fake_en_to_vi(lines, sl, tl, want_rm):
                return ([f"[vi] {ln}" for ln in lines], [None for _ in lines], "en")

            res = translate_warehouse_subtitles(
                warehouse_dir=root,
                target_langs=["vi"],
                concurrency=1,
                translate_fn=fake_en_to_vi,
            )
            self.assertEqual(res["processed"], 1)
            self.assertEqual(res["translated_videos"], 1)
            rebuilt = json.loads((tr_dir / "sub_pack.json").read_text(encoding="utf-8"))
            self.assertEqual(rebuilt["source_relpath"], rel_en)
            self.assertEqual(rebuilt["source_language"], "en")
            self.assertEqual(rebuilt["cues"][0]["text"], "This is the Hilbert problem.")
            self.assertEqual(
                rebuilt["translations"]["vi"]["cues"],
                ["[vi] This is the Hilbert problem."],
            )

    def test_translate_warehouse_subtitles_writes_pack_vtt_and_updates_db(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = init_warehouse(warehouse_dir=Path(tmp) / "warehouse")
            bundle = root / "videos" / "douyin" / "777"
            tr_dir = bundle / "transcripts"
            tr_dir.mkdir(parents=True, exist_ok=True)
            srt_path = tr_dir / "asr_mlx_whisper.srt"
            srt_content = "1\n00:00:00,500 --> 00:00:03,000\n为何生命最终都会走向死亡\n"
            srt_path.write_text(srt_content, encoding="utf-8")
            rel = "videos/douyin/777/transcripts/asr_mlx_whisper.srt"
            manifest = {
                "video_key": "douyin:777",
                "platform": "douyin",
                "post_id": "777",
                "bundle_relpath": "videos/douyin/777",
                "source_status": "complete",
                "ingested_at": "2026-12-08T00:00:00Z",
                "updated_at": "2026-12-08T00:00:00Z",
                "assets": [
                    {
                        "role": "subtitle",
                        "relpath": rel,
                        "sha256": "deadbeef",
                        "size_bytes": len(srt_content.encode("utf-8")),
                        "media_type": "text/plain",
                        "verified_at": "2026-12-08T00:00:00Z",
                    }
                ],
                "transcripts": [
                    {
                        "source": "local_asr",
                        "language": "zh",
                        "coverage": "full",
                        "relpath": rel,
                        "char_count": 12,
                    }
                ],
            }
            (bundle / "manifest.json").write_text(
                json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            with connect_db(root) as conn:
                conn.execute(
                    """
                    INSERT INTO videos (
                      video_key, platform, post_id, bundle_relpath, source_status,
                      has_video, has_transcript, video_language, audio_gate_status,
                      classification_status, ingested_at, updated_at
                    ) VALUES (
                      'douyin:777', 'douyin', '777', 'videos/douyin/777', 'complete',
                      1, 1, 'zh', 'transcript_ready',
                      'classified', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z'
                    )
                    """
                )
                conn.execute(
                    """
                    INSERT INTO assets (
                      asset_id, video_key, role, relpath, sha256,
                      size_bytes, media_type, verified_at
                    )
                    VALUES (
                      'a1', 'douyin:777', 'subtitle', ?, 'deadbeef',
                      ?, 'text/plain', '2026-12-08T00:00:00Z'
                    )
                    """,
                    (rel, len(srt_content.encode("utf-8"))),
                )
                conn.commit()

            def fake_batch(lines, sl, tl, want_rm):
                return (
                    ["Tại sao sự sống cuối cùng đều đi đến cái chết" for _ in lines],
                    ["Wèihé shēngmìng zuìzhōng dūhuì zǒuxiàng sǐwáng" for _ in lines],
                    "zh-CN",
                )

            res = translate_warehouse_subtitles(
                warehouse_dir=root,
                target_langs=["vi"],
                concurrency=1,
                translate_fn=fake_batch,
            )
            self.assertEqual(res["processed"], 1)
            self.assertEqual(res["translated_videos"], 1)
            self.assertEqual(res["transliterated_videos"], 1)
            self.assertEqual(res["failed"], [])

            pack_file = tr_dir / "sub_pack.json"
            vtt_file = tr_dir / "sub_translated_vi.vtt"
            self.assertTrue(pack_file.is_file())
            self.assertTrue(vtt_file.is_file())
            self.assertIn("WEBVTT", vtt_file.read_text(encoding="utf-8"))
            pack_data = json.loads(pack_file.read_text(encoding="utf-8"))
            self.assertEqual(
                pack_data["translations"]["vi"]["cues"][0],
                "Tại sao sự sống cuối cùng đều đi đến cái chết",
            )
            self.assertEqual(
                pack_data["cues"][0]["sourceTransliteration"],
                "Wèihé shēngmìng zuìzhōng dūhuì zǒuxiàng sǐwáng",
            )

            with connect_db(root) as conn:
                roles = {
                    r["role"]
                    for r in conn.execute(
                        "SELECT role FROM assets WHERE video_key = 'douyin:777'"
                    ).fetchall()
                }
            self.assertIn("subtitle_pack", roles)
            self.assertIn("subtitle_translation", roles)

            # Re-running must skip cleanly
            res2 = translate_warehouse_subtitles(
                warehouse_dir=root,
                target_langs=["vi"],
                concurrency=1,
                translate_fn=fake_batch,
            )
            self.assertEqual(res2["selected"], 0)
            self.assertEqual(res2["skipped_already_done"], 1)

            vtt_file.unlink()
            with connect_db(root) as conn:
                conn.execute("DELETE FROM assets WHERE role='subtitle_pack'")
            repaired = translate_warehouse_subtitles(
                warehouse_dir=root,
                target_langs=["vi"],
                concurrency=1,
                translate_fn=lambda *_: self.fail("repair must reuse existing translations"),
            )
            self.assertEqual(repaired["failed"], [])
            self.assertTrue(vtt_file.is_file())
            with connect_db(root) as conn:
                self.assertIsNotNone(
                    conn.execute("SELECT 1 FROM assets WHERE role='subtitle_pack'").fetchone()
                )

    def test_build_webvtt_formats_timestamps(self) -> None:
        cues = parse_subtitle_cues("1\n00:01:02,340 --> 00:01:05,000\nHello\n")
        vtt = build_webvtt(cues, ["Xin chào"], "vi")
        self.assertIn("00:01:02.340 --> 00:01:05.000", vtt)
        self.assertIn("Xin chào", vtt)

    def test_hybrid_translator_fails_over_to_llm_on_google_rate_limit(self) -> None:
        class FakeGoogle(GoogleTranslateWebClient):
            def __init__(self) -> None:
                super().__init__()
                self.calls = 0

            def translate_batch(
                self, lines, source_lang, target_lang, *, need_transliteration=False
            ):
                self.calls += 1
                self._cooldown_until = 1e18
                raise RateLimitError("google_translate_http_429")

        class FakeLlm(OpenAICompatibleBatchTranslator):
            def __init__(self) -> None:
                super().__init__(api_key="k", base_url="http://localhost", model="m")
                self.calls = 0

            def translate_batch(
                self, lines, source_lang, target_lang, *, need_transliteration=False
            ):
                self.calls += 1
                return (
                    [f"vi:{ln}" for ln in lines],
                    ["pīnyīn" if need_transliteration else None for _ in lines],
                    None,
                )

        g = FakeGoogle()
        llm = FakeLlm()
        hybrid = HybridSubtitleTranslator(provider="auto", google_client=g, llm_client=llm)

        t1, r1, _ = hybrid.translate_batch(["你好"], "zh-CN", "vi", need_transliteration=True)
        self.assertEqual(t1, ["vi:你好"])
        self.assertEqual(r1, ["pīnyīn"])
        self.assertEqual(hybrid.last_provider, "llm_batch")
        self.assertEqual(g.calls, 1)
        self.assertEqual(llm.calls, 1)

        # Second call during Google cooldown skips Google and goes straight to LLM
        t2, r2, _ = hybrid.translate_batch(["谢谢"], "zh-CN", "vi", need_transliteration=True)
        self.assertEqual(t2, ["vi:谢谢"])
        self.assertEqual(r2, ["pīnyīn"])
        self.assertEqual(g.calls, 1)
        self.assertEqual(llm.calls, 2)

    def test_openai_batch_translator_bisects_on_length_mismatch(self) -> None:
        class BisectingLlm(OpenAICompatibleBatchTranslator):
            def __init__(self) -> None:
                super().__init__(api_key="k", base_url="http://localhost", model="m")
                self.calls = 0

            def _call_json(self, lines, source_lang, target_lang, need_transliteration):
                self.calls += 1
                if len(lines) > 1:
                    # Simulate misaligned count to force bisection
                    return ["merged"], ["merged_rm"]
                return [f"vi:{lines[0]}"], [f"rm:{lines[0]}"]

        llm = BisectingLlm()
        t_out, r_out, _ = llm.translate_batch(
            ["你好", "世界"], "zh-CN", "vi", need_transliteration=True
        )
        self.assertEqual(t_out, ["vi:你好", "vi:世界"])
        self.assertEqual(r_out, ["rm:你好", "rm:世界"])
        self.assertEqual(llm.calls, 3)

    def test_hybrid_translator_fails_over_to_agy_when_google_and_llm_fail(self) -> None:
        class FailingGoogle(GoogleTranslateWebClient):
            def translate_batch(
                self, lines, source_lang, target_lang, *, need_transliteration=False
            ):
                self._cooldown_until = 1e18
                raise RateLimitError("google_translate_http_429")

        class FailingLlm(OpenAICompatibleBatchTranslator):
            def __init__(self) -> None:
                super().__init__(api_key="k", base_url="http://localhost", model="m")
                self.calls = 0

            def translate_batch(
                self, lines, source_lang, target_lang, *, need_transliteration=False
            ):
                self.calls += 1
                self._cooldown_until = 1e18
                raise RuntimeError("llm_translate_failed: llm_http_503")

        class FakeAgy(AgyCliSubtitleTranslator):
            def __init__(self) -> None:
                super().__init__(agy_bin="/usr/bin/agy", model="gemini-4-hydrogen-low")
                self.calls = 0

            def translate_batch(
                self, lines, source_lang, target_lang, *, need_transliteration=False
            ):
                self.calls += 1
                return (
                    [f"agy:{ln}" for ln in lines],
                    ["pīnyīn" if need_transliteration else None for _ in lines],
                    None,
                )

        llm = FailingLlm()
        agy = FakeAgy()
        hybrid = HybridSubtitleTranslator(
            provider="auto", google_client=FailingGoogle(), llm_client=llm, agy_client=agy
        )
        t1, r1, _ = hybrid.translate_batch(["你好"], "zh-CN", "vi", need_transliteration=True)
        self.assertEqual(t1, ["agy:你好"])
        self.assertEqual(r1, ["pīnyīn"])
        self.assertEqual(hybrid.last_provider, "agy_cli")
        self.assertEqual(llm.calls, 1)
        self.assertEqual(agy.calls, 1)

        # Second call skips cooled-down Google & HTTP LLM directly to agy
        t2, _, _ = hybrid.translate_batch(["谢谢"], "zh-CN", "vi", need_transliteration=False)
        self.assertEqual(t2, ["agy:谢谢"])
        self.assertEqual(llm.calls, 1)
        self.assertEqual(agy.calls, 2)

    def test_traditional_chinese_is_converted_to_simplified_in_subtitle_pack(self) -> None:
        from feedcrawler.zh_simplified import is_chinese_context, to_simplified_chinese

        self.assertEqual(
            to_simplified_chinese(
                "著名的乾隆皇帝在瞭望台上看著乾淨的天空，頭髮被風吹亂了，這件事給了他很大的慰藉。"
            ),
            "著名的乾隆皇帝在瞭望台上看着干净的天空，头发被风吹乱了，这件事给了他很大的慰藉。",
        )
        self.assertEqual(
            to_simplified_chinese("以文艺矫情著称的人，为什么这么重要？"),
            "以文艺矫情著称的人，为什么这么重要？",
        )
        self.assertTrue(is_chinese_context("zh-Hant", "為何生命最終都會走向死亡"))
        self.assertFalse(is_chinese_context("ja", "経済学の勉強をしています"))
        self.assertFalse(is_chinese_context("auto", "経済学の勉強をしています"))

        srt = "1\n00:00:00,000 --> 00:00:03,000\n很顯然剛才這段畫面\n"

        def fake_translate(lines, sl, tl, want_rm):
            return ([f"[vi] {ln}" for ln in lines], ["Hěn xiǎnrán" for _ in lines], "zh-CN")

        pack, changed = build_subtitle_pack_for_video(
            video_key="douyin:tw1",
            source_relpath="videos/douyin/tw1/transcripts/asr_mlx_whisper.srt",
            source_sha256="shatw1",
            raw_subtitle_text=srt,
            source_language="zh-Hant",
            target_langs=["vi"],
            translate_fn=fake_translate,
        )
        self.assertTrue(changed)
        self.assertEqual(pack["source_language"], "zh-Hans")
        self.assertEqual(pack["cues"][0]["text"], "很显然刚才这段画面")

    def test_backfills_only_missing_non_latin_pinyin_and_clears_bogus_latin_flag(self) -> None:
        existing_zh_pack = {
            "schema_version": SCHEMA_VERSION,
            "video_key": "douyin:p1",
            "source_relpath": "videos/douyin/p1/transcripts/asr_mlx_whisper.srt",
            "source_sha256": "shap1",
            "source_language": "zh",
            "needs_transliteration": True,
            "transliteration_kind": "pinyin",
            "cues": [
                {
                    "id": "c0",
                    "start": 0.0,
                    "end": 2.0,
                    "text": "你好",
                    "sourceTransliteration": "Nǐ hǎo",
                },
                {"id": "c1", "start": 2.0, "end": 4.0, "text": "ADC"},
                {"id": "c2", "start": 4.0, "end": 6.0, "text": "世界"},
            ],
            "translations": {
                "vi": {
                    "provider": "llm_batch",
                    "generated_at": "2026-12-12T00:00:00Z",
                    "cues": ["Xin chào", "ADC", "Thế giới"],
                }
            },
        }
        called_lines: list[list[str]] = []

        def fake_translate(lines, sl, tl, want_rm):
            called_lines.append(list(lines))
            return ([f"[{tl}] {ln}" for ln in lines], [f"py({ln})" for ln in lines], "zh-CN")

        pack, changed = build_subtitle_pack_for_video(
            video_key="douyin:p1",
            source_relpath="videos/douyin/p1/transcripts/asr_mlx_whisper.srt",
            source_sha256="shap1",
            raw_subtitle_text="",
            source_language="zh",
            target_langs=["vi"],
            existing_pack=existing_zh_pack,
            translate_fn=fake_translate,
        )
        self.assertTrue(changed)
        # Only the missing Chinese cue "世界" is queried — not "你好" or pure-Latin "ADC"
        self.assertEqual(called_lines, [["世界"]])
        self.assertEqual(pack["cues"][0]["sourceTransliteration"], "Nǐ hǎo")
        self.assertNotIn("sourceTransliteration", pack["cues"][1])
        self.assertEqual(pack["cues"][2]["sourceTransliteration"], "py(世界)")
        # Existing Vietnamese translations must be preserved untouched
        self.assertEqual(pack["translations"]["vi"]["cues"], ["Xin chào", "ADC", "Thế giới"])

        # Second call with all non-Latin cues having Pinyin must be a 0-API no-op (ignores "ADC")
        called_lines.clear()
        _, changed2 = build_subtitle_pack_for_video(
            video_key="douyin:p1",
            source_relpath="videos/douyin/p1/transcripts/asr_mlx_whisper.srt",
            source_sha256="shap1",
            raw_subtitle_text="",
            source_language="zh",
            target_langs=["vi"],
            existing_pack=pack,
            translate_fn=fake_translate,
        )
        self.assertFalse(changed2)
        self.assertEqual(called_lines, [])

        # Pure-English pack wrongly flagged needs_transliteration=True gets cleared with 0 API calls
        bogus_en_pack = {
            "schema_version": SCHEMA_VERSION,
            "video_key": "tiktok:en1",
            "source_relpath": "videos/tiktok/en1/transcripts/asr_mlx_whisper.srt",
            "source_sha256": "shaen1",
            "source_language": "en",
            "needs_transliteration": True,
            "transliteration_kind": "transliteration",
            "cues": [{"id": "c0", "start": 0.0, "end": 2.0, "text": "Hello world"}],
            "translations": {
                "vi": {
                    "provider": "llm_batch",
                    "generated_at": "2026-12-12T00:00:00Z",
                    "cues": ["Xin chào thế giới"],
                }
            },
        }
        fixed_en, en_changed = build_subtitle_pack_for_video(
            video_key="tiktok:en1",
            source_relpath="videos/tiktok/en1/transcripts/asr_mlx_whisper.srt",
            source_sha256="shaen1",
            raw_subtitle_text="",
            source_language="en",
            target_langs=["vi"],
            existing_pack=bogus_en_pack,
            translate_fn=fake_translate,
        )
        self.assertTrue(en_changed)
        self.assertFalse(fixed_en["needs_transliteration"])
        self.assertIsNone(fixed_en["transliteration_kind"])
        self.assertEqual(called_lines, [])


if __name__ == "__main__":
    unittest.main()
