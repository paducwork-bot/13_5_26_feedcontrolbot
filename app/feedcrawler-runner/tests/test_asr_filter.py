"""Offline unit tests for feedcrawler.asr_filter, ASR gating, and clean-subtitles."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

RUNNER_ROOT = Path(__file__).resolve().parents[1]
if str(RUNNER_ROOT) not in sys.path:
    sys.path.insert(0, str(RUNNER_ROOT))

from feedcrawler.asr_filter import (  # noqa: E402
    is_always_hallucination_text,
    is_likely_whisper_hallucination,
    is_non_speech_sfx_cue,
    merge_vad_intervals_to_clip_timestamps,
    refine_asr_segments_with_words,
    sanitize_asr_segments,
    tighten_segments_with_vad,
)
from feedcrawler.subtitle_translate import build_subtitle_pack_for_video  # noqa: E402
from feedcrawler.warehouse import (  # noqa: E402
    _sync_manifest_to_db,
    _write_json_atomic,
    _write_text_atomic,
    checksum,
    clean_warehouse_subtitles,
    connect_db,
    ingest_post,
    init_warehouse,
    relpath_posix,
    segments_to_srt,
    tighten_warehouse_subtitles,
    transcribe_pending,
    utc_now_iso,
    verify_warehouse,
    warehouse_status,
)


class AsrFilterUnitTests(unittest.TestCase):
    def test_detects_multilingual_known_whisper_hallucinations(self) -> None:
        known_bad = [
            "Hãy subscribe cho kênh Ghiền Mì Gõ Để không bỏ lỡ những video hấp dẫn",
            (
                "Chào mừng quý vị đến với bộ phim Hãy subscribe cho kênh Ghiền Mì Gõ "
                "Để không bỏ lỡ những video hấp dẫn"
            ),
            "Hãy subscribe cho kênh La La School Để không bỏ lỡ những video hấp dẫn",
            "请不吝点赞 订阅 转发 打赏支持明镜与点点栏目",
            "优优独播剧场——YoYo Television Series Exclusive",
            "字幕志愿者 李宗盛",
            "中文字幕志愿者 杨茜茜",
            "作词 作曲 李宗盛",
            "中文字幕之舵",
            "Субтитры создавал DimaTorzok",
            "Субтитры сделал DimaTorzok",
            "Музыка",
            "МУЗЫКАЛЬНАЯ ЗАСТАВКА",
            "Subtitles by the Amara.org community",
            "Zither Harp",
            "Outro Music",
            "MBC 뉴스 이덕영입니다",
            "이 시각 세계였습니다.",
            "音楽",
            "Altyazı M.K.",
            "Música",
        ]
        for text in known_bad:
            with self.subTest(text=text):
                self.assertTrue(is_always_hallucination_text(text))

        # Authentic creator speech must NOT be flagged as always-hallucination
        authentic = [
            "và Theo dõi kênh để cập nhật tin AI mỗi ngày",
            "chào các bạn nhân dịp kênh sắp đạt 100.000 người đăng ký",
            "Welcome back everyone to another English podcast episode.",
            "今天我们详读一本投资界的必读书",
            "用AI算法在毫秒间完成上千笔交易",
        ]
        for text in authentic:
            with self.subTest(text=text):
                self.assertFalse(is_always_hallucination_text(text))

    def test_non_speech_sfx_tag_detection(self) -> None:
        for tag in (
            "[musik]",
            "[Music]",
            "[Âm nhạc]",
            "[Nhạc]",
            "[Applause]",
            "[Tiếng cười]",
            "[glocke][musik]",
            "[musik][singen]",
            "♪ ♫",
        ):
            with self.subTest(tag=tag):
                self.assertTrue(is_non_speech_sfx_cue(tag))

        for speech in (
            "Hello [world]",
            "(All the baby just 3rd Coast now baby please)",
            "Đây là bài học tiếng Anh",
            "今天天气很好",
        ):
            with self.subTest(speech=speech):
                self.assertFalse(is_non_speech_sfx_cue(speech))

    def test_prunes_tail_window_ghosts_and_out_of_bounds_segments(self) -> None:
        segs = [
            {"start": 0.0, "end": 4.2, "text": "Hôm nay mình hướng dẫn dùng công cụ AI mới"},
            {"start": 4.2, "end": 8.0, "text": "Các bạn bấm nút tạo để xem kết quả nhé"},
            # Tail 30-second Mel window hallucination starting 0.24s before end
            {
                "start": 58.6,
                "end": 88.58,
                "text": "Các bạn chỉ cần tải hình ảnh sản phẩm của mình lên",
            },
            # Starts after video already ended
            {"start": 60.5, "end": 62.0, "text": "For sure."},
        ]
        res = sanitize_asr_segments(segs, duration_sec=58.84, audio_type="speech")
        self.assertEqual(len(res.segments), 2)
        self.assertEqual(res.reasons.get("tail_window_ghost"), 1)
        self.assertEqual(res.reasons.get("past_duration"), 1)

    def test_removes_runaway_loops_while_preserving_language_drills(self) -> None:
        # 1. Runaway Whisper stutter loop (`code` x 8) inside real speech -> drop loop only
        mixed = [
            {"start": 0.0, "end": 2.4, "text": "公司就是吸血的魔窟"},
            *[{"start": 10.0 + i * 0.2, "end": 10.2 + i * 0.2, "text": "code"} for i in range(8)],
            {"start": 20.0, "end": 22.5, "text": "有一日活得像自己"},
        ]
        res_mixed = sanitize_asr_segments(mixed, duration_sec=30.0, audio_type="speech")
        self.assertEqual(
            [s["text"] for s in res_mixed.segments], ["公司就是吸血的魔窟", "有一日活得像自己"]
        )
        self.assertEqual(res_mixed.reasons.get("consecutive_repeat_loop"), 8)

        # 2. Legitimate 3x-4x language-learning vocabulary drill (~1.5s each) -> MUST PRESERVE
        drill = [
            {"start": 0.0, "end": 1.5, "text": "我的手臂很长"},
            {"start": 1.6, "end": 3.1, "text": "我的手臂很长"},
            {"start": 3.2, "end": 4.7, "text": "我的手臂很长"},
            {"start": 4.8, "end": 6.3, "text": "我的手臂很长"},
        ]
        res_drill = sanitize_asr_segments(drill, duration_sec=10.0, audio_type="speech")
        self.assertEqual(len(res_drill.segments), 4)

    def test_removes_intra_segment_stutter_and_multiscript_gibberish(self) -> None:
        segs = [
            {"start": 0.0, "end": 3.0, "text": "当量化基金用AI算法在毫秒间完成上千笔交易"},
            {"start": 3.0, "end": 6.0, "text": "ぬぬぬぬぬぬぬぬぬぬぬぬぬぬぬぬ"},
            {"start": 6.0, "end": 9.0, "text": "Like a plum plum plum plum plum plum plum"},
            {"start": 9.0, "end": 12.0, "text": "Visit generates endeaires linedób vê мар 항 goo"},
            {"start": 12.0, "end": 15.0, "text": "Że\ufffd도"},
            {
                "start": 15.0,
                "end": 18.0,
                "text": "哈哈哈哈哈哈哈哈",
            },  # Natural 8-char laughter -> keep
        ]
        res = sanitize_asr_segments(segs, duration_sec=20.0, audio_type="speech")
        self.assertEqual(
            [s["text"] for s in res.segments],
            ["当量化基金用AI算法在毫秒间完成上千笔交易", "哈哈哈哈哈哈哈哈"],
        )

    def test_long_english_podcast_not_rejected_by_heaps_law(self) -> None:
        # Simulate a long English podcast whose type-token ratio naturally drops below 0.25
        base_sentence = (
            "Welcome back to the English podcast where we practice natural speaking "
            "and learn how to turn simple ideas into clear fluent sentences every single day."
        )
        segs = [
            {"start": i * 8.0, "end": (i + 1) * 8.0, "text": f"{base_sentence} Example {i % 15}."}
            for i in range(40)
        ]
        self.assertFalse(
            is_likely_whisper_hallucination(segs, duration_sec=350.0, audio_type="speech")
        )

    def test_merge_vad_intervals_to_clip_timestamps(self) -> None:
        clips = merge_vad_intervals_to_clip_timestamps(
            [
                {"start": 1.0, "end": 3.0},
                {"start": 4.0, "end": 6.0},  # gap 1.0s <= 2.0s -> merges with first
                {"start": 15.0, "end": 18.0},
            ],
            duration_sec=18.1,
            pad_sec=0.25,
            merge_gap_sec=2.0,
        )
        self.assertEqual(clips, [0.75, 6.25, 14.75, 18.1])

    def test_transcribe_pending_filters_hallucination_to_no_speech_detected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            wh = base / "warehouse"
            video = base / "clip.mp4"
            video.write_bytes(b"dummy-video")
            fake_probe = {
                "ok": True,
                "has_video": True,
                "has_audio": True,
                "video_codec": "h264",
                "audio_codec": "aac",
                "width": 720,
                "height": 1280,
                "duration_sec": 27.05,
                "subtitle_streams": [],
            }
            with patch("feedcrawler.warehouse.probe_media", return_value=fake_probe):
                ingest_post(
                    warehouse_dir=wh,
                    data_dir=base,
                    history_id="tiktok:7715312749336726802",
                    media_files=[video],
                    extract_audio=False,
                )

            hallucinated_vi = (
                "Hãy subscribe cho kênh Ghiền Mì Gõ Để không bỏ lỡ những video hấp dẫn"
            )

            def fake_hallucinating_asr(_audio_path: Path, _model: str) -> dict:
                return {
                    "language": "vi",
                    "text": hallucinated_vi,
                    "segments": [
                        {
                            "start": 0.0,
                            "end": 29.98,
                            "text": f" {hallucinated_vi}",
                        }
                    ],
                }

            tr_res = transcribe_pending(warehouse_dir=wh, transcribe_fn=fake_hallucinating_asr)
            self.assertEqual(tr_res["transcribed"], 1)
            self.assertEqual(tr_res["no_speech"], 1)
            self.assertEqual(tr_res["filtered_cues"], 1)

            st = warehouse_status(warehouse_dir=wh)
            self.assertEqual(st["by_audio_gate"].get("no_speech_detected"), 1)
            self.assertEqual(st["with_transcript"], 0)
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

            bdir = wh / "videos" / "tiktok" / "7715312749336726802"
            self.assertEqual((bdir / "transcripts" / "asr_mlx_whisper.srt").read_text(), "")
            asr_json = json.loads((bdir / "transcripts" / "asr_mlx_whisper.json").read_text())
            self.assertEqual(asr_json["segments"], [])
            self.assertEqual(asr_json["filter_summary"]["dropped_count"], 1)
            self.assertEqual(len(asr_json["raw_segments_before_filter"]), 1)

    def test_clean_warehouse_subtitles_empties_hallucinated_and_preserves_valid_translations(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as temp:
            wh = Path(temp) / "warehouse"
            root = init_warehouse(warehouse_dir=wh)
            now = utc_now_iso()

            def _seed_bundle(
                post_id: str,
                segs: list[dict],
                pack_cues: list[dict],
                pack_tr_vi: list[str] | None = None,
                source_lang: str = "zh",
                audio_type: str = "speech",
            ) -> Path:
                bdir = root / "videos" / "douyin" / post_id
                (bdir / "media").mkdir(parents=True, exist_ok=True)
                (bdir / "transcripts").mkdir(parents=True, exist_ok=True)
                vfile = bdir / "media" / "video.mp4"
                vfile.write_bytes(b"mp4-bytes")

                srt_text = segments_to_srt(segs)
                srt_path = bdir / "transcripts" / "asr_mlx_whisper.srt"
                srt_sha, srt_size = _write_text_atomic(srt_path, srt_text)
                srt_rel = relpath_posix(root, srt_path)

                aj_path = bdir / "transcripts" / "asr_mlx_whisper.json"
                _write_json_atomic(
                    aj_path,
                    {
                        "model": "test",
                        "language": source_lang,
                        "text": " ".join(s["text"] for s in segs),
                        "segments": segs,
                    },
                )
                pack_path = bdir / "transcripts" / "sub_pack.json"
                pack_obj: dict = {
                    "schema_version": "onlydict.subtitle_pack.v1",
                    "video_key": f"douyin:{post_id}",
                    "source_relpath": srt_rel,
                    "source_sha256": srt_sha,
                    "source_language": source_lang,
                    "needs_transliteration": source_lang == "zh",
                    "transliteration_kind": "pinyin" if source_lang == "zh" else None,
                    "cues": pack_cues,
                    "translations": (
                        {"vi": {"provider": "test", "cues": pack_tr_vi}}
                        if pack_tr_vi is not None
                        else {}
                    ),
                }
                p_sha, p_size = _write_text_atomic(
                    pack_path, json.dumps(pack_obj, ensure_ascii=False) + "\n"
                )

                manifest = {
                    "schema_version": "1",
                    "video_key": f"douyin:{post_id}",
                    "platform": "douyin",
                    "post_id": post_id,
                    "bundle_relpath": f"videos/douyin/{post_id}",
                    "source_status": "complete",
                    "audio_type": audio_type,
                    "media_probe": {
                        "ok": True,
                        "has_video": True,
                        "has_audio": True,
                        "duration_sec": 25.0,
                    },
                    "assets": [
                        {
                            "role": "video",
                            "relpath": relpath_posix(root, vfile),
                            "sha256": checksum(vfile),
                            "size_bytes": vfile.stat().st_size,
                            "media_type": "video/mp4",
                            "verified_at": now,
                        },
                        {
                            "role": "subtitle",
                            "relpath": srt_rel,
                            "sha256": srt_sha,
                            "size_bytes": srt_size,
                            "media_type": "application/x-subrip",
                            "verified_at": now,
                        },
                        {
                            "role": "transcript",
                            "relpath": relpath_posix(root, aj_path),
                            "sha256": checksum(aj_path),
                            "size_bytes": aj_path.stat().st_size,
                            "media_type": "application/json",
                            "verified_at": now,
                        },
                        {
                            "role": "subtitle_pack",
                            "relpath": relpath_posix(root, pack_path),
                            "sha256": p_sha,
                            "size_bytes": p_size,
                            "media_type": "application/json",
                            "verified_at": now,
                        },
                    ],
                    "transcripts": [
                        {
                            "source": "local_asr",
                            "language": source_lang,
                            "coverage": "full",
                            "relpath": srt_rel,
                            "script_relpath": None,
                            "char_count": len(srt_text),
                            "model_version": "test",
                            "created_at": now,
                        }
                    ],
                    "ingested_at": now,
                    "updated_at": now,
                }
                _write_json_atomic(bdir / "manifest.json", manifest)
                with connect_db(root) as conn:
                    _sync_manifest_to_db(conn, root, manifest)
                    conn.commit()
                return bdir

            # Bundle 1: 100% hallucinated Ghiền Mì Gõ
            ghien_text = "Hãy subscribe cho kênh Ghiền Mì Gõ Để không bỏ lỡ những video hấp dẫn"
            b1 = _seed_bundle(
                "1001",
                [
                    {
                        "start": 0.0,
                        "end": 29.98,
                        "text": ghien_text,
                    }
                ],
                [
                    {
                        "id": "c0",
                        "start": 0.0,
                        "end": 29.98,
                        "text": ghien_text,
                    }
                ],
                pack_tr_vi=None,
                source_lang="vi",
                audio_type="music_only",
            )
            # Bundle 2: Real Chinese speech + Mingjing hallucination cue in middle
            b2 = _seed_bundle(
                "1002",
                [
                    {"start": 0.0, "end": 4.0, "text": "今天我们详读一本好书"},
                    {
                        "start": 4.0,
                        "end": 10.0,
                        "text": "请不吝点赞 订阅 转发 打赏支持明镜与点点栏目",
                    },
                    {"start": 10.0, "end": 15.0, "text": "作者是巴菲特的老师"},
                ],
                [
                    {
                        "id": "c0",
                        "start": 0.0,
                        "end": 4.0,
                        "text": "今天我们详读一本好书",
                        "sourceTransliteration": "Jīntiān wǒmen xiángdú yī běn hǎo shū",
                    },
                    {
                        "id": "c1",
                        "start": 4.0,
                        "end": 10.0,
                        "text": "请不吝点赞 订阅 转发 打赏支持明镜与点点栏目",
                        "sourceTransliteration": "Qǐng bù lìn diǎn zàn",
                    },
                    {
                        "id": "c2",
                        "start": 10.0,
                        "end": 15.0,
                        "text": "作者是巴菲特的老师",
                        "sourceTransliteration": "Zuòzhě shì Bāfēitè de lǎoshī",
                    },
                ],
                pack_tr_vi=[
                    "Hôm nay chúng ta đọc kỹ một cuốn sách hay",
                    "Hãy like share...",
                    "Tác giả là thầy của Buffett",
                ],
                source_lang="zh",
                audio_type="speech",
            )

            res = clean_warehouse_subtitles(warehouse_dir=wh, dry_run=False)
            self.assertEqual(res["asr_cleaned_videos"], 2)
            self.assertEqual(res["asr_emptied_videos"], 1)
            self.assertEqual(res["sub_packs_removed"], 1)
            self.assertEqual(res["sub_packs_updated"], 1)
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

            # Bundle 1: empty SRT, removed sub_pack.json, audio_gate=no_speech_detected
            self.assertEqual((b1 / "transcripts" / "asr_mlx_whisper.srt").read_text(), "")
            self.assertFalse((b1 / "transcripts" / "sub_pack.json").exists())

            # Bundle 2 should preserve both valid cues & their Vietnamese translations + Pinyin
            pack2 = json.loads((b2 / "transcripts" / "sub_pack.json").read_text())
            self.assertEqual(
                [c["text"] for c in pack2["cues"]], ["今天我们详读一本好书", "作者是巴菲特的老师"]
            )
            self.assertEqual(
                [c["sourceTransliteration"] for c in pack2["cues"]],
                ["Jīntiān wǒmen xiángdú yī běn hǎo shū", "Zuòzhě shì Bāfēitè de lǎoshī"],
            )
            self.assertEqual(
                pack2["translations"]["vi"]["cues"],
                ["Hôm nay chúng ta đọc kỹ một cuốn sách hay", "Tác giả là thầy của Buffett"],
            )

            # Second run must be a 100% idempotent no-op
            res2 = clean_warehouse_subtitles(warehouse_dir=wh, dry_run=False)
            self.assertEqual(res2["asr_cleaned_videos"], 0)
            self.assertEqual(res2["sub_packs_updated"], 0)

    def test_build_subtitle_pack_skips_hallucinated_asr_and_sfx_tags(self) -> None:
        raw_asr = (
            "1\n00:00:00,000 --> 00:00:29,980\n"
            "Hãy subscribe cho kênh Ghiền Mì Gõ Để không bỏ lỡ những video hấp dẫn\n"
        )
        pack, _ = build_subtitle_pack_for_video(
            video_key="tiktok:1",
            source_relpath="videos/tiktok/1/transcripts/asr_mlx_whisper.srt",
            source_sha256="abc",
            raw_subtitle_text=raw_asr,
            source_language="vi",
            target_langs=["vi"],
            duration_sec=27.0,
            audio_type="music_only",
        )
        self.assertEqual(pack["cues"], [])

        raw_yt = (
            "WEBVTT\n\n"
            "00:00:00.000 --> 00:00:03.000\n[musik]\n\n"
            "00:00:03.000 --> 00:00:06.000\nWillkommen im Weltraum.\n"
        )
        pack_yt, _ = build_subtitle_pack_for_video(
            video_key="youtube:1",
            source_relpath="videos/youtube/1/transcripts/video.de.vtt",
            source_sha256="def",
            raw_subtitle_text=raw_yt,
            source_language="de",
            target_langs=["de"],
        )
        self.assertEqual([c["text"] for c in pack_yt["cues"]], ["Willkommen im Weltraum."])

    def test_refine_asr_segments_with_words_splits_pauses_and_snaps_onset(self) -> None:
        raw_segments = [
            {
                "start": 0.0,
                "end": 9.5,
                "text": "Hello world. Welcome back",
                "avg_logprob": -0.25,
                "no_speech_prob": 0.02,
                "words": [
                    # First word artificially stretched across 1.8s of intro silence
                    {"word": " Hello", "start": 0.0, "end": 2.1},
                    {"word": " world.", "start": 2.15, "end": 2.7},
                    # 2.3s silence pause between sentences -> must split into 2 cues!
                    {"word": " Welcome", "start": 5.0, "end": 5.45},
                    {"word": " back", "start": 5.5, "end": 5.95},
                ],
            }
        ]
        refined = refine_asr_segments_with_words(raw_segments, duration_sec=10.0)
        self.assertEqual(len(refined), 2)
        self.assertEqual(refined[0]["text"], "Hello world.")
        # Stretched first word clamped to end - 0.50 = 1.60, minus 0.10 pre-roll = 1.50
        self.assertAlmostEqual(refined[0]["start"], 1.5, places=2)
        self.assertAlmostEqual(refined[0]["end"], 2.8, places=2)
        self.assertEqual(refined[1]["text"], "Welcome back")
        # 5.0 - 0.10 pre-roll = 4.90, leaving a real silent gap [2.80 .. 4.90]
        self.assertAlmostEqual(refined[1]["start"], 4.9, places=2)
        self.assertAlmostEqual(refined[1]["end"], 6.05, places=2)
        self.assertEqual(refined[1]["avg_logprob"], -0.25)

    def test_tighten_segments_with_vad_trims_silence_carryover_and_is_idempotent(self) -> None:
        segs = [
            {"start": 0.0, "end": 5.0, "text": "Câu một"},
            # Carryover spillover of cue 1 ends at 5.20s, then 1.8s silence until speech at 7.00s
            {"start": 5.0, "end": 12.0, "text": "Câu hai hiện sớm"},
            # Pure leading silence before speech at 14.80s, and trailing silence after 16.50s
            {"start": 12.0, "end": 18.0, "text": "Câu ba có khoảng lặng đầu đuôi"},
            # Quiet cue missed by VAD -> MUST stay completely untouched
            {"start": 18.0, "end": 20.0, "text": "Câu bốn thì thầm"},
        ]
        vad = [
            {"start": 0.05, "end": 5.20},  # spills 0.20s into cue 2
            {"start": 7.00, "end": 11.90},
            {"start": 14.80, "end": 16.50},
        ]
        tightened, stats = tighten_segments_with_vad(segs, vad, duration_sec=21.0)
        self.assertEqual(len(tightened), 4)
        self.assertEqual(stats["adjusted_cues"], 2)
        self.assertEqual(stats["lead_trimmed_cues"], 2)
        self.assertEqual(stats["tail_trimmed_cues"], 1)

        # Cue 1 untouched (speech fills [0.05..5.0])
        self.assertEqual((tightened[0]["start"], tightened[0]["end"]), (0.0, 5.0))
        # Cue 2 ignores 0.20s carryover spillover and snaps to 7.00 - 0.12 = 6.88
        self.assertAlmostEqual(tightened[1]["start"], 6.88, places=2)
        self.assertAlmostEqual(tightened[1]["end"], 12.0, places=2)
        # Cue 3 trims both leading (14.80 - 0.12 = 14.68) and trailing (16.50 + 0.18 = 16.68)
        self.assertAlmostEqual(tightened[2]["start"], 14.68, places=2)
        self.assertAlmostEqual(tightened[2]["end"], 16.68, places=2)
        # Cue 4 untouched
        self.assertEqual((tightened[3]["start"], tightened[3]["end"]), (18.0, 20.0))

        # Second pass must be 100% idempotent
        tightened2, stats2 = tighten_segments_with_vad(tightened, vad, duration_sec=21.0)
        self.assertEqual(stats2["adjusted_cues"], 0)
        self.assertEqual(tightened2, tightened)

    def test_tighten_warehouse_subtitles_preserves_translations_glosses_and_skips_music(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as temp:
            wh = Path(temp) / "warehouse"
            root = init_warehouse(warehouse_dir=wh)
            now = utc_now_iso()

            # Bundle 1: Douyin ASR + sub_pack.json with translations, pinyin & glosses
            b1 = root / "videos" / "douyin" / "2001"
            (b1 / "media").mkdir(parents=True, exist_ok=True)
            (b1 / "transcripts").mkdir(parents=True, exist_ok=True)
            v1 = b1 / "media" / "video.mp4"
            v1.write_bytes(b"mp4-speech")
            asr_segs = [
                {"start": 0.0, "end": 4.0, "text": "第一句话"},
                {"start": 4.0, "end": 10.0, "text": "第二句话等很久"},
            ]
            srt_path = b1 / "transcripts" / "asr_mlx_whisper.srt"
            srt_sha, srt_size = _write_text_atomic(srt_path, segments_to_srt(asr_segs))
            srt_rel = relpath_posix(root, srt_path)
            aj_path = b1 / "transcripts" / "asr_mlx_whisper.json"
            _write_json_atomic(aj_path, {"model": "test", "language": "zh", "segments": asr_segs})
            pack_path = b1 / "transcripts" / "sub_pack.json"
            pack_obj = {
                "schema_version": "onlydict.subtitle_pack.v1",
                "video_key": "douyin:2001",
                "source_relpath": srt_rel,
                "source_sha256": srt_sha,
                "source_language": "zh",
                "needs_transliteration": True,
                "transliteration_kind": "pinyin",
                "cues": [
                    {
                        "id": "c0",
                        "start": 0.0,
                        "end": 4.0,
                        "text": "第一句话",
                        "sourceTransliteration": "Dì yī jù huà",
                    },
                    {
                        "id": "c1",
                        "start": 4.0,
                        "end": 10.0,
                        "text": "第二句话等很久",
                        "sourceTransliteration": "Dì èr jù huà děng hěn jiǔ",
                    },
                ],
                "translations": {
                    "vi": {
                        "provider": "test",
                        "cues": ["Câu thứ nhất", "Câu thứ hai chờ rất lâu"],
                        "glosses": [
                            [{"s": "第一", "m": "thứ nhất"}],
                            [{"s": "很久", "m": "rất lâu"}],
                        ],
                    }
                },
            }
            p_sha, p_size = _write_text_atomic(
                pack_path, json.dumps(pack_obj, ensure_ascii=False) + "\n"
            )
            m1 = {
                "schema_version": "1",
                "video_key": "douyin:2001",
                "platform": "douyin",
                "post_id": "2001",
                "bundle_relpath": "videos/douyin/2001",
                "source_status": "complete",
                "audio_type": "speech",
                "media_probe": {
                    "ok": True,
                    "has_video": True,
                    "has_audio": True,
                    "duration_sec": 12.0,
                },
                "assets": [
                    {
                        "role": "video",
                        "relpath": relpath_posix(root, v1),
                        "sha256": checksum(v1),
                        "size_bytes": v1.stat().st_size,
                        "media_type": "video/mp4",
                        "verified_at": now,
                    },
                    {
                        "role": "subtitle",
                        "relpath": srt_rel,
                        "sha256": srt_sha,
                        "size_bytes": srt_size,
                        "media_type": "application/x-subrip",
                        "verified_at": now,
                    },
                    {
                        "role": "transcript",
                        "relpath": relpath_posix(root, aj_path),
                        "sha256": checksum(aj_path),
                        "size_bytes": aj_path.stat().st_size,
                        "media_type": "application/json",
                        "verified_at": now,
                    },
                    {
                        "role": "subtitle_pack",
                        "relpath": relpath_posix(root, pack_path),
                        "sha256": p_sha,
                        "size_bytes": p_size,
                        "media_type": "application/json",
                        "verified_at": now,
                    },
                ],
                "transcripts": [],
                "ingested_at": now,
                "updated_at": now,
            }
            _write_json_atomic(b1 / "manifest.json", m1)

            # Bundle 2: Music-only with lyrics -> must be skipped
            b2 = root / "videos" / "tiktok" / "2002"
            (b2 / "media").mkdir(parents=True, exist_ok=True)
            (b2 / "transcripts").mkdir(parents=True, exist_ok=True)
            v2 = b2 / "media" / "video.mp4"
            v2.write_bytes(b"mp4-music")
            m2 = {
                "schema_version": "1",
                "video_key": "tiktok:2002",
                "platform": "tiktok",
                "post_id": "2002",
                "bundle_relpath": "videos/tiktok/2002",
                "source_status": "complete",
                "audio_type": "music_only",
                "lyrics_status": "verified",
                "media_probe": {
                    "ok": True,
                    "has_video": True,
                    "has_audio": True,
                    "duration_sec": 12.0,
                },
                "assets": [
                    {
                        "role": "video",
                        "relpath": relpath_posix(root, v2),
                        "sha256": checksum(v2),
                        "size_bytes": v2.stat().st_size,
                        "media_type": "video/mp4",
                        "verified_at": now,
                    }
                ],
                "transcripts": [],
                "ingested_at": now,
                "updated_at": now,
            }
            _write_json_atomic(b2 / "manifest.json", m2)

            with connect_db(root) as conn:
                _sync_manifest_to_db(conn, root, m1)
                _sync_manifest_to_db(conn, root, m2)
                conn.commit()

            def fake_vad(_audio_path: Path):
                return (
                    [{"start": 0.1, "end": 3.8}, {"start": 6.5, "end": 9.1}],
                    {"vad_applied": True, "audio_duration_sec": 12.0},
                )

            res = tighten_warehouse_subtitles(warehouse_dir=wh, vad_fn=fake_vad, dry_run=False)
            self.assertEqual(res["videos_updated"], 1)
            self.assertEqual(res["asr_updated"], 1)
            self.assertEqual(res["sub_packs_updated"], 1)
            self.assertEqual(res["skipped_music_or_silent"], 1)
            self.assertTrue(verify_warehouse(warehouse_dir=wh)["ok"])

            updated_pack = json.loads(pack_path.read_text(encoding="utf-8"))
            self.assertAlmostEqual(updated_pack["cues"][1]["start"], 6.38, places=2)
            self.assertAlmostEqual(updated_pack["cues"][1]["end"], 9.28, places=2)
            # Translations, pinyin, and glosses must be 100% preserved
            self.assertEqual(
                updated_pack["cues"][1]["sourceTransliteration"], "Dì èr jù huà děng hěn jiǔ"
            )
            self.assertEqual(
                updated_pack["translations"]["vi"]["cues"],
                ["Câu thứ nhất", "Câu thứ hai chờ rất lâu"],
            )
            self.assertEqual(
                updated_pack["translations"]["vi"]["glosses"],
                [[{"s": "第一", "m": "thứ nhất"}], [{"s": "很久", "m": "rất lâu"}]],
            )
            self.assertEqual(updated_pack["source_sha256"], checksum(srt_path))
            self.assertTrue((b1 / "transcripts" / "sub_translated_vi.vtt").is_file())

            # Second pass skips already-tightened bundle; --force is also 100% idempotent
            res2 = tighten_warehouse_subtitles(warehouse_dir=wh, vad_fn=fake_vad, dry_run=False)
            self.assertEqual(res2["videos_updated"], 0)
            self.assertEqual(res2["skipped_already_done"], 1)
            res3 = tighten_warehouse_subtitles(
                warehouse_dir=wh, vad_fn=fake_vad, dry_run=False, force=True
            )
            self.assertEqual(res3["videos_updated"], 0)
            self.assertEqual(res3["cues_adjusted"], 0)


if __name__ == "__main__":
    unittest.main()
