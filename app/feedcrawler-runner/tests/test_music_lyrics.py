"""Offline unit tests for feedcrawler.music_lyrics and warehouse lyrics integration."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

RUNNER_ROOT = Path(__file__).resolve().parents[1]
if str(RUNNER_ROOT) not in sys.path:
    sys.path.insert(0, str(RUNNER_ROOT))

from feedcrawler.music_lyrics import (  # noqa: E402
    LyricLine,
    LyricsCandidate,
    ShazamRateLimitError,
    SongIdentification,
    VocalAnalysis,
    align_and_verify_lyrics,
    clean_song_title_for_search,
    detect_lyrics_language,
    extract_song_metadata,
    is_generic_music_title,
    is_likely_whisper_hallucination,
    parse_lrc_lines,
    sync_warehouse_lyrics,
)
from feedcrawler.warehouse import (  # noqa: E402
    _choose_primary_transcript,
    _sync_manifest_to_db,
    _write_json_atomic,
    _write_text_atomic,
    checksum,
    connect_db,
    init_warehouse,
    relpath_posix,
    utc_now_iso,
    verify_warehouse,
    warehouse_status,
)


def _create_music_bundle(
    root: Path,
    *,
    platform: str,
    post_id: str,
    audio_type: str = "music_only",
    music_title: str | None = None,
    music_author: str | None = None,
    author: str = "creator_demo",
    title: str = "Demo music clip",
    duration_sec: float = 24.0,
    asr_segments: list[dict] | None = None,
    asr_lang: str = "en",
) -> str:
    vk = f"{platform}:{post_id}"
    bundle_dir = root / "videos" / platform / post_id
    for sub in ("media", "audio", "metadata", "transcripts"):
        (bundle_dir / sub).mkdir(parents=True, exist_ok=True)

    video_file = bundle_dir / "media" / "video.mp4"
    video_file.write_bytes(b"FAKE_MP4_BYTES_1234567890")
    audio_file = bundle_dir / "audio" / "audio.m4a"
    audio_file.write_bytes(b"FAKE_M4A_BYTES_1234567890")

    meta_lines = [f"Title: {title}", f"Author: {author}"]
    if music_title:
        meta_lines.append(f"Music: {music_title}")
    if music_author:
        meta_lines.append(f"Music Author: {music_author}")
    meta_file = bundle_dir / "metadata" / "metadata.txt"
    meta_sha, meta_size = _write_text_atomic(meta_file, "\n".join(meta_lines) + "\n")

    now = utc_now_iso()
    assets = [
        {
            "role": "video",
            "relpath": relpath_posix(root, video_file),
            "sha256": checksum(video_file),
            "size_bytes": video_file.stat().st_size,
            "media_type": "video/mp4",
            "verified_at": now,
        },
        {
            "role": "audio",
            "relpath": relpath_posix(root, audio_file),
            "sha256": checksum(audio_file),
            "size_bytes": audio_file.stat().st_size,
            "media_type": "audio/mp4",
            "verified_at": now,
        },
        {
            "role": "metadata",
            "relpath": relpath_posix(root, meta_file),
            "sha256": meta_sha,
            "size_bytes": meta_size,
            "media_type": "text/plain",
            "verified_at": now,
        },
    ]

    transcripts: list[dict] = []
    if asr_segments:
        from feedcrawler.warehouse import segments_to_srt, subtitle_to_script_text

        srt_text = segments_to_srt(asr_segments)
        srt_path = bundle_dir / "transcripts" / "asr_mlx_whisper.srt"
        srt_sha, srt_size = _write_text_atomic(srt_path, srt_text)
        srt_rel = relpath_posix(root, srt_path)

        json_path = bundle_dir / "transcripts" / "asr_mlx_whisper.json"
        _write_json_atomic(
            json_path,
            {
                "model": "test-whisper",
                "language": asr_lang,
                "text": " ".join(s["text"] for s in asr_segments),
                "segments": asr_segments,
                "created_at": now,
            },
        )
        script_text = subtitle_to_script_text(srt_text)
        script_path = bundle_dir / "transcripts" / "script.txt"
        sc_sha, sc_size = _write_text_atomic(script_path, script_text + "\n")

        assets.extend(
            [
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
                    "relpath": relpath_posix(root, json_path),
                    "sha256": checksum(json_path),
                    "size_bytes": json_path.stat().st_size,
                    "media_type": "application/json",
                    "verified_at": now,
                },
                {
                    "role": "script",
                    "relpath": relpath_posix(root, script_path),
                    "sha256": sc_sha,
                    "size_bytes": sc_size,
                    "media_type": "text/plain",
                    "verified_at": now,
                },
            ]
        )
        transcripts.append(
            {
                "source": "local_asr",
                "language": asr_lang,
                "coverage": "full",
                "relpath": srt_rel,
                "script_relpath": relpath_posix(root, script_path),
                "char_count": len(script_text),
                "model_version": "test-whisper",
                "created_at": now,
            }
        )

    manifest = {
        "schema_version": 1,
        "video_key": vk,
        "platform": platform,
        "post_id": post_id,
        "bundle_relpath": relpath_posix(root, bundle_dir),
        "account_handle": author,
        "title": title,
        "source_status": "complete",
        "audio_type": audio_type,
        "music_subtype": "music_performance" if audio_type == "music_only" else None,
        "media_probe": {
            "ok": True,
            "has_video": True,
            "has_audio": True,
            "duration_sec": duration_sec,
            "width": 1080,
            "height": 1920,
            "video_codec": "h264",
            "audio_codec": "aac",
        },
        "assets": assets,
        "transcripts": transcripts,
        "assessments": [],
        "telegram_replicas": [],
        "ingested_at": now,
        "updated_at": now,
    }
    _write_json_atomic(bundle_dir / "manifest.json", manifest)
    with connect_db(root) as conn:
        _sync_manifest_to_db(conn, root, manifest)
        conn.commit()
    return vk


class MusicMetadataAndParsingTests(unittest.TestCase):
    def test_generic_music_titles_are_rejected(self) -> None:
        for title in (
            "original sound - someuser",
            "Nhạc nền - YoungDuyAnh",
            "Âm thanh gốc - tiktoker",
            "@芊芊龍创作的原声",
            "sonido original",
            "som original - Milton",
            "son original",
            "原声",
        ):
            self.assertTrue(is_generic_music_title(title), f"Expected generic: {title}")

        for real in ("double take", "SOLITAIRE", "海阔天空（尾奏降调版）", "Chờ Một Người"):
            self.assertFalse(is_generic_music_title(real), f"Expected real song: {real}")

    def test_clean_song_title_strips_edition_suffixes(self) -> None:
        self.assertEqual(clean_song_title_for_search("Love Story (Sped Up)"), "Love Story")
        self.assertEqual(clean_song_title_for_search("海阔天空（尾奏降调版）"), "海阔天空")
        self.assertEqual(
            clean_song_title_for_search("Double Take (Slowed + Reverb) feat. Someone"),
            "Double Take",
        )

    def test_extract_song_metadata_detects_real_and_instrumental_hints(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            b1 = Path(tmp) / "b1"
            (b1 / "metadata").mkdir(parents=True)
            (b1 / "metadata" / "metadata.txt").write_text(
                "Author: fan_clip\nMusic: double take (Sped Up)\nMusic Author: Dhruv\n",
                encoding="utf-8",
            )
            hint = extract_song_metadata(b1)
            self.assertIsNotNone(hint)
            assert hint is not None
            self.assertEqual(hint.search_title, "double take")
            self.assertEqual(hint.search_artist, "Dhruv")
            self.assertFalse(hint.hint_instrumental)

            b2 = Path(tmp) / "b2"
            (b2 / "metadata").mkdir(parents=True)
            (b2 / "metadata" / "metadata.txt").write_text(
                "Author: user2\nMusic: 你离开的事实（纯旋律）\nMusic Author: 奇衡三\n",
                encoding="utf-8",
            )
            hint2 = extract_song_metadata(b2)
            self.assertIsNotNone(hint2)
            assert hint2 is not None
            self.assertTrue(hint2.hint_instrumental)

            b3 = Path(tmp) / "b3"
            (b3 / "metadata").mkdir(parents=True)
            (b3 / "metadata" / "metadata.txt").write_text(
                "Author: nana\nMusic: @nana创作的原声\nMusic Author: nana\n",
                encoding="utf-8",
            )
            self.assertIsNone(extract_song_metadata(b3))

    def test_whisper_hallucination_detector(self) -> None:
        self.assertTrue(
            is_likely_whisper_hallucination(
                [
                    {"start": 0.0, "end": 5.0, "text": "양파"},
                    {"start": 8.0, "end": 12.0, "text": "양파"},
                    {"start": 14.0, "end": 18.0, "text": "양파"},
                    {"start": 20.0, "end": 24.0, "text": "양파"},
                ],
                duration_sec=25.0,
            )
        )
        self.assertTrue(
            is_likely_whisper_hallucination(
                [{"start": 0.0, "end": 12.0, "text": "foreign"}],
                duration_sec=14.0,
            )
        )
        self.assertTrue(
            is_likely_whisper_hallucination(
                [{"start": 0.0, "end": 12.0, "text": "Trashukhritsky"}],
                duration_sec=13.0,
            )
        )
        self.assertFalse(
            is_likely_whisper_hallucination(
                [
                    {
                        "start": 0.0,
                        "end": 3.5,
                        "text": "That you were Romeo, you were throwing pebbles",
                    },
                    {"start": 3.5, "end": 7.0, "text": "And my daddy said stay away from Juliet"},
                ],
                duration_sec=20.0,
            )
        )

    def test_parse_lrc_strips_credits_and_expands_multi_timestamps(self) -> None:
        raw_lrc = """
[ti:Test Song]
[ar:Test Artist]
[00:00.00] Test Song - Test Artist
[00:01.00] 作词 : Somebody
[00:02.00] 作曲 : Somebody Else
[00:10.50][01:05.25] First chorus line
[00:14.00] Second line
"""
        lines, is_synced, inst_marker = parse_lrc_lines(
            raw_lrc, title="Test Song", artist="Test Artist"
        )
        self.assertTrue(is_synced)
        self.assertFalse(inst_marker)
        self.assertEqual(
            [ln.text for ln in lines], ["First chorus line", "Second line", "First chorus line"]
        )
        self.assertEqual([ln.time_sec for ln in lines], [10.5, 14.0, 65.25])

        inst_lines, _, inst_flag = parse_lrc_lines("[00:00.00] 纯音乐，请欣赏")
        self.assertEqual(inst_lines, [])
        self.assertTrue(inst_flag)


class AlignmentAndVerificationTests(unittest.TestCase):
    def test_synced_lrc_affine_fit_handles_mid_song_and_speedup(self) -> None:
        # Full song LRC (lines at 60s..80s); clip starts at 62s and is sped up 1.2x
        full_lrc = """
[00:10.00] We were both young when I first saw you
[00:15.00] I close my eyes and the flashback starts
[01:02.00] That you were Romeo, you were throwing pebbles
[01:06.80] And my daddy said, "Stay away from Juliet"
[01:11.60] And I was crying on the staircase
[01:16.40] Begging you, "Please don't go"
[01:21.20] And I said, Romeo, take me somewhere we can be alone
"""
        lines, is_synced, _ = parse_lrc_lines(full_lrc, title="Love Story", artist="Taylor Swift")
        cand = LyricsCandidate(
            title="Love Story",
            artist="Taylor Swift",
            source="lrclib",
            synced=is_synced,
            lines=lines,
            raw_text=full_lrc,
        )
        # Simulated misheard Whisper on 1.2x sped-up clip starting at 01:02.00
        vocal_segs = [
            {"start": 0.0, "end": 4.0, "text": "That you were Romeo, you were touring the heavens"},
            {"start": 4.0, "end": 8.0, "text": "And my daddy says, then I'm away from Juliet"},
            {"start": 8.0, "end": 12.0, "text": "And I was crying on the staircase"},
            {"start": 12.0, "end": 16.0, "text": "Begging you please don't go"},
            {
                "start": 16.0,
                "end": 20.0,
                "text": "And I say Romeo take me somewhere we can be alone",
            },
        ]
        res = align_and_verify_lyrics(
            cand,
            vocal_segs,
            clip_duration=21.0,
            match_source="platform_metadata",
            fallback_lang="en",
        )
        self.assertTrue(res.accepted, f"Should accept Love Story alignment: {res}")
        self.assertGreater(res.overall_similarity, 0.70)
        self.assertEqual(res.language, "en")
        joined = " ".join(s["text"] for s in res.segments)
        self.assertIn("throwing pebbles", joined)
        self.assertIn("Stay away from Juliet", joined)
        self.assertNotIn("We were both young", joined)

    def test_vietnamese_plain_lyrics_alignment_fixes_whisper_typos(self) -> None:
        official = [
            LyricLine(text="Mở đầu một ngày nắng nhẹ qua khung cửa"),
            LyricLine(text="Lau đi hết cơn đau còn giấu bấy lâu nay"),
            LyricLine(text="Để nói những câu thật lòng"),
            LyricLine(text="Tổn thương có thể làm ta ngã"),
            LyricLine(text="Để lại trầy xước trong ta"),
            LyricLine(text="Sẽ chẳng có một ai phán xét"),
            LyricLine(text="Đoạn kết bài hát thật xa"),
        ]
        cand = LyricsCandidate(
            title="Chờ Một Người",
            artist="Ca Sĩ Demo",
            source="shazam_lyrics",
            synced=False,
            lines=official,
            raw_text="\n".join(ln.text for ln in official),
        )
        misheard = [
            {"start": 0.0, "end": 2.3, "text": "Màu đi ít cơn đau còn dấu hay lâu nay"},
            {"start": 2.3, "end": 4.4, "text": "Để nói những câu thật lo"},
            {"start": 4.4, "end": 6.9, "text": "Tổn thương có thể làm ta ngã"},
            {"start": 6.9, "end": 8.3, "text": "Để lại chạy sơn trong ta"},
            {"start": 8.3, "end": 9.7, "text": "Sẽ chẳng có mọi ai vắng xét"},
        ]
        res = align_and_verify_lyrics(
            cand,
            misheard,
            clip_duration=10.5,
            match_source="shazam",
            fallback_lang="vi",
        )
        self.assertTrue(res.accepted, f"Should accept Vietnamese match: {res}")
        self.assertEqual(res.language, "vi")
        texts = [s["text"] for s in res.segments]
        self.assertIn("Để nói những câu thật lòng", texts)
        self.assertIn("Sẽ chẳng có một ai phán xét", texts)

    def test_wrong_song_lyrics_are_rejected_by_cross_verifier(self) -> None:
        wrong_cand = LyricsCandidate(
            title="Wrong Song",
            artist="Other Artist",
            source="lrclib",
            synced=False,
            lines=[
                LyricLine(text="Driving down the highway under neon city lights"),
                LyricLine(text="Chasing midnight shadows till the morning sky is bright"),
            ],
            raw_text="Driving down the highway under neon city lights\nChasing midnight shadows",
        )
        viet_vocals = [
            {"start": 0.0, "end": 4.0, "text": "Nhiều lần anh muốn mình đã yêu đậm sâu"},
            {"start": 4.0, "end": 8.0, "text": "Chẳng thể hơn được người thứ ba"},
        ]
        res = align_and_verify_lyrics(
            wrong_cand,
            viet_vocals,
            clip_duration=10.0,
            match_source="platform_metadata",
        )
        self.assertFalse(res.accepted)
        self.assertEqual(res.reason, "rejected_low_similarity")

    def test_same_language_unrelated_song_with_same_title_is_rejected(self) -> None:
        # Regression test: Andy Williams "Love Story" must NEVER match Taylor Swift "Love Story"
        andy_williams = LyricsCandidate(
            title="Love Story",
            artist="Andy Williams",
            source="lrclib",
            synced=False,
            lines=[
                LyricLine(text="Where do I begin"),
                LyricLine(text="To tell the story of how great a love can be"),
                LyricLine(text="The sweet love story that is older than the sea"),
                LyricLine(text="The simple truth about the love she brings to me"),
                LyricLine(text="Where do I start?"),
                LyricLine(text="With her first hello"),
            ],
            raw_text="Where do I begin...",
        )
        taylor_vocals = [
            {"start": 0.0, "end": 3.8, "text": "That you were Romeo, you were touring the heavens"},
            {"start": 3.8, "end": 7.0, "text": "And my daddy says, then I'm away from Juliet"},
            {"start": 7.0, "end": 9.8, "text": "And I was crying on the staircase"},
            {"start": 9.8, "end": 12.4, "text": "Begging you please don't go"},
            {
                "start": 12.4,
                "end": 17.6,
                "text": "And I say Romeo take me somewhere we can be alone",
            },
        ]
        res = align_and_verify_lyrics(
            andy_williams,
            taylor_vocals,
            clip_duration=20.0,
            match_source="shazam",
        )
        self.assertFalse(res.accepted, f"Wrong English Love Story must be rejected: {res}")

    def test_detect_lyrics_language_scripts(self) -> None:
        self.assertEqual(detect_lyrics_language("Để nói những câu thật lòng với em"), "vi")
        self.assertEqual(detect_lyrics_language("昨夜又见他遥遥的风华千山万水"), "zh")
        self.assertEqual(detect_lyrics_language("사랑해요 정말 보고 싶어요"), "ko")
        self.assertEqual(detect_lyrics_language("Romeo take me somewhere we can be alone"), "en")


class WarehouseLyricsSyncIntegrationTests(unittest.TestCase):
    def test_metadata_fast_path_skips_shazam_and_updates_primary_transcript(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = init_warehouse(warehouse_dir=Path(tmp) / "wh")
            vk = _create_music_bundle(
                root,
                platform="tiktok",
                post_id="1001",
                music_title="Love Story (Sped Up)",
                music_author="Taylor Swift",
                duration_sec=16.0,
                asr_segments=[
                    {
                        "start": 0.0,
                        "end": 4.0,
                        "text": "That you were Romeo, you were touring the heavens",
                    },
                    {
                        "start": 4.0,
                        "end": 8.0,
                        "text": "And my daddy says, then I'm away from Juliet",
                    },
                    {"start": 8.0, "end": 12.0, "text": "And I was crying on the staircase"},
                ],
                asr_lang="en",
            )

            shazam_calls = 0

            def fake_shazam(*_args, **_kwargs):
                nonlocal shazam_calls
                shazam_calls += 1
                return None

            def fake_analyzer(_audio_path, vocals_output_path=None):
                return VocalAnalysis(
                    duration_sec=16.0,
                    music_energy_ratio=0.62,
                    vocal_rms_db=-14.0,
                    vad_active_sec=11.0,
                    vad_active_ratio=0.68,
                    vocal_frame_ratio=0.65,
                    has_music_backing=True,
                    has_vocals=True,
                    vocals_wav_path=None,
                )

            lrc = (
                "[01:02.00] That you were Romeo, you were throwing pebbles\n"
                '[01:06.00] And my daddy said, "Stay away from Juliet"\n'
                "[01:10.00] And I was crying on the staircase\n"
            )
            parsed_lines, synced, _ = parse_lrc_lines(
                lrc, title="Love Story", artist="Taylor Swift"
            )

            def fake_fetcher(title, artist, shazam_lyrics=None):
                self.assertEqual(title, "Love Story")
                self.assertEqual(artist, "Taylor Swift")
                return [
                    LyricsCandidate(
                        title="Love Story",
                        artist="Taylor Swift",
                        source="lrclib",
                        synced=synced,
                        lines=parsed_lines,
                        raw_text=lrc,
                    )
                ]

            res = sync_warehouse_lyrics(
                warehouse_dir=root,
                scope="music",
                delay_sec=0.0,
                use_vocal_asr=False,
                vocal_analyzer_fn=fake_analyzer,
                shazam_fn=fake_shazam,
                lyrics_fetcher_fn=fake_fetcher,
                lyrics_search_fn=lambda _segs: [],
            )
            self.assertEqual(shazam_calls, 0, "Metadata fast path must skip Shazam when verified!")
            self.assertEqual(res["counts"]["verified"], 1)

            # Verify DB columns, script.txt update, preserved ASR file, and checksum integrity
            with connect_db(root) as conn:
                row = dict(
                    conn.execute("SELECT * FROM videos WHERE video_key = ?", (vk,)).fetchone()
                )
                self.assertEqual(row["lyrics_status"], "verified")
                self.assertEqual(row["has_vocals"], 1)
                self.assertEqual(row["song_title"], "Love Story")
                self.assertEqual(row["song_artist"], "Taylor Swift")

            bundle = root / "videos" / "tiktok" / "1001"
            self.assertTrue((bundle / "transcripts" / "asr_mlx_whisper.srt").is_file())
            self.assertTrue((bundle / "transcripts" / "lyrics_verified_en.srt").is_file())
            self.assertTrue((bundle / "transcripts" / "song_match.json").is_file())
            script_txt = (bundle / "transcripts" / "script.txt").read_text(encoding="utf-8")
            self.assertIn("throwing pebbles", script_txt)
            self.assertNotIn("touring the heavens", script_txt)

            manifest = json.loads((bundle / "manifest.json").read_text(encoding="utf-8"))
            primary = _choose_primary_transcript(manifest["transcripts"])
            self.assertIsNotNone(primary)
            assert primary is not None
            self.assertEqual(primary["source"], "lyrics_verified")

            ver = verify_warehouse(warehouse_dir=root)
            self.assertTrue(ver["ok"], f"Warehouse verification failed: {ver}")

            st = warehouse_status(warehouse_dir=root)
            self.assertEqual(st["by_lyrics_status"].get("verified"), 1)

    def test_original_sound_uses_shazam_and_instrumental_marks_hidden(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = init_warehouse(warehouse_dir=Path(tmp) / "wh")
            vk_vocal = _create_music_bundle(
                root,
                platform="douyin",
                post_id="2001",
                music_title="@creator创作的原声",
                music_author="creator",
                duration_sec=18.0,
                asr_segments=[
                    {"start": 0.0, "end": 4.0, "text": "She don't see her perfect"},
                    {"start": 4.0, "end": 8.0, "text": "She don't understand she's worth it"},
                ],
                asr_lang="en",
            )
            vk_inst = _create_music_bundle(
                root,
                platform="douyin",
                post_id="2002",
                music_title="@beatmaker创作的原声",
                music_author="beatmaker",
                duration_sec=20.0,
                asr_segments=[
                    {"start": 0.0, "end": 5.0, "text": "양파"},
                    {"start": 6.0, "end": 10.0, "text": "양파"},
                    {"start": 12.0, "end": 16.0, "text": "양파"},
                ],
                asr_lang="ko",
            )

            def fake_analyzer(audio_path, vocals_output_path=None):
                is_inst = "2002" in str(audio_path)
                return VocalAnalysis(
                    duration_sec=18.0,
                    music_energy_ratio=0.95 if is_inst else 0.55,
                    vocal_rms_db=-45.0 if is_inst else -15.0,
                    vad_active_sec=0.0 if is_inst else 8.0,
                    vad_active_ratio=0.0 if is_inst else 0.45,
                    vocal_frame_ratio=0.0 if is_inst else 0.50,
                    has_music_backing=True,
                    has_vocals=not is_inst,
                    vocals_wav_path=None,
                )

            def fake_shazam(*_args, **_kwargs):
                return SongIdentification(
                    title="Scars to Your Beautiful",
                    artist="Alessia Cara",
                    match_source="shazam",
                    offset_sec=12.0,
                    tempo_scale=1.0,
                )

            lrc = (
                "[00:12.00] She don't see her perfect\n"
                "[00:16.00] She don't understand she's worth it\n"
            )
            lines, synced, _ = parse_lrc_lines(lrc)

            def fake_fetcher(title, artist, shazam_lyrics=None):
                return [
                    LyricsCandidate(
                        title=title,
                        artist=artist,
                        source="lrclib",
                        synced=synced,
                        lines=lines,
                        raw_text=lrc,
                    )
                ]

            res = sync_warehouse_lyrics(
                warehouse_dir=root,
                scope="music",
                delay_sec=0.0,
                use_vocal_asr=False,
                vocal_analyzer_fn=fake_analyzer,
                shazam_fn=fake_shazam,
                lyrics_fetcher_fn=fake_fetcher,
                lyrics_search_fn=lambda _segs: [],
            )
            self.assertEqual(res["counts"]["verified"], 1)
            self.assertEqual(res["counts"]["instrumental"], 1)

            with connect_db(root) as conn:
                r_voc = dict(
                    conn.execute("SELECT * FROM videos WHERE video_key = ?", (vk_vocal,)).fetchone()
                )
                r_ins = dict(
                    conn.execute("SELECT * FROM videos WHERE video_key = ?", (vk_inst,)).fetchone()
                )
                self.assertEqual(r_voc["lyrics_status"], "verified")
                self.assertEqual(r_voc["song_title"], "Scars to Your Beautiful")
                self.assertEqual(r_ins["lyrics_status"], "instrumental")
                self.assertEqual(r_ins["has_vocals"], 0)
                self.assertIsNone(r_ins["song_title"])

            self.assertTrue(verify_warehouse(warehouse_dir=root)["ok"])

    def test_shazam_rate_limit_defers_to_pending_shazam_and_resumes_from_cache(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = init_warehouse(warehouse_dir=Path(tmp) / "wh")
            vk = _create_music_bundle(
                root,
                platform="tiktok",
                post_id="3001",
                music_title="original sound - user",
                music_author="user",
                duration_sec=16.0,
                asr_segments=[
                    {"start": 0.0, "end": 4.0, "text": "She don't see her perfect"},
                    {"start": 4.0, "end": 8.0, "text": "She don't understand she's worth it"},
                ],
                asr_lang="en",
            )

            analyzer_calls = 0

            def counting_analyzer(_audio_path, vocals_output_path=None):
                nonlocal analyzer_calls
                analyzer_calls += 1
                return VocalAnalysis(
                    duration_sec=16.0,
                    music_energy_ratio=0.55,
                    vocal_rms_db=-15.0,
                    vad_active_sec=8.0,
                    vad_active_ratio=0.50,
                    vocal_frame_ratio=0.50,
                    has_music_backing=True,
                    has_vocals=True,
                    vad_segments=[{"start": 0.5, "end": 8.0}],
                    vocals_wav_path=None,
                )

            def rate_limited_shazam(*_args, **_kwargs):
                raise ShazamRateLimitError("429 Too Many Requests")

            res1 = sync_warehouse_lyrics(
                warehouse_dir=root,
                scope="music",
                delay_sec=0.0,
                use_vocal_asr=False,
                vocal_analyzer_fn=counting_analyzer,
                shazam_fn=rate_limited_shazam,
                lyrics_fetcher_fn=lambda *_a, **_kw: [],
            )
            self.assertEqual(res1["counts"]["pending_shazam"], 1)
            self.assertEqual(analyzer_calls, 1)

            # Second pass resumes pending_shazam using cached vocal analysis (0 extra Demucs calls!)
            lrc = (
                "[00:12.00] She don't see her perfect\n"
                "[00:16.00] She don't understand she's worth it\n"
            )
            lines, synced, _ = parse_lrc_lines(lrc)
            res2 = sync_warehouse_lyrics(
                warehouse_dir=root,
                scope="pending_shazam",
                delay_sec=0.0,
                use_vocal_asr=False,
                vocal_analyzer_fn=counting_analyzer,
                shazam_fn=lambda *_a, **_kw: SongIdentification(
                    title="Scars to Your Beautiful",
                    artist="Alessia Cara",
                    match_source="shazam",
                    offset_sec=12.0,
                ),
                lyrics_fetcher_fn=lambda t, a, shazam_lyrics=None: [
                    LyricsCandidate(
                        title=t, artist=a, source="lrclib", synced=synced, lines=lines, raw_text=lrc
                    )
                ],
            )
            self.assertEqual(res2["counts"]["verified"], 1)
            self.assertEqual(analyzer_calls, 1, "Resume must reuse cached vocal analysis!")
            with connect_db(root) as conn:
                row = dict(
                    conn.execute("SELECT * FROM videos WHERE video_key = ?", (vk,)).fetchone()
                )
                self.assertEqual(row["lyrics_status"], "verified")
            self.assertTrue(verify_warehouse(warehouse_dir=root)["ok"])

    def test_run_morning_lyrics_sync_respects_env_and_limit(self) -> None:
        import logging
        import os
        from unittest import mock

        import run_daily

        logger = logging.getLogger("test.run_daily.lyrics")
        with mock.patch.dict(os.environ, {"DAILY_RUN_LYRICS_SYNC": "0"}):
            self.assertIsNone(run_daily.run_morning_lyrics_sync(logger))

        fake_summary = {
            "selected": 5,
            "counts": {
                "verified": 3,
                "instrumental": 1,
                "pending_shazam": 1,
                "unmatched": 0,
                "failed": 0,
            },
        }
        with (
            mock.patch.dict(
                os.environ,
                {"DAILY_RUN_LYRICS_SYNC": "1", "DAILY_LYRICS_SYNC_LIMIT": "35"},
            ),
            mock.patch(
                "feedcrawler.music_lyrics.sync_warehouse_lyrics",
                return_value=fake_summary,
            ) as mocked_sync,
        ):
            out = run_daily.run_morning_lyrics_sync(logger)
            self.assertEqual(out, fake_summary)
            mocked_sync.assert_called_once()
            _, kwargs = mocked_sync.call_args
            self.assertEqual(kwargs["scope"], "music")
            self.assertEqual(kwargs["limit"], 35)
            self.assertEqual(kwargs["delay_sec"], 1.0)
            self.assertFalse(kwargs["verbose"])


if __name__ == "__main__":
    unittest.main()
