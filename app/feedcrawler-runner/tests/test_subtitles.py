import asyncio
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import httpx

from feedcrawler.platforms import direct_api as api
from feedcrawler.platforms import subtitles as sub

VTT = b"WEBVTT\n\n00:00:00.000 --> 00:00:01.200\nHello\n\n00:00:01.500 --> 00:00:02.500\nWorld\n"
SRT = "1\n00:00:00,000 --> 00:00:01,200\nHello\n\n2\n00:00:01,500 --> 00:00:02,500\nWorld\n"
URL = "https://v16-webapp.tiktok.com/caption?signature=never-store"


class DiscoveryTests(unittest.TestCase):
    def test_observed_tiktok_shapes_deduplicate_languages_and_keep_translation(self):
        payload = {
            "itemInfo": {
                "itemStruct": {
                    "video": {
                        "claInfo": {
                            "captionInfos": [
                                {
                                    "languageCode": "zh-Hans",
                                    "languageID": "1",
                                    "captionFormat": "webvtt",
                                    "url": URL,
                                    "isAutoGen": True,
                                    "isOriginalCaption": True,
                                },
                                {
                                    "languageCode": "vi",
                                    "languageID": "10",
                                    "captionFormat": "webvtt",
                                    "url": URL + "2",
                                    "isOriginalCaption": False,
                                },
                            ]
                        },
                        "subtitleInfos": [
                            {
                                "LanguageCodeName": "cmn-Hans-CN",
                                "LanguageID": "1",
                                "Format": "webvtt",
                                "Url": URL + "alternate",
                            }
                        ],
                    }
                }
            }
        }
        tracks = sub.tracks_from_payload("tiktok", payload)
        self.assertEqual(
            [(t.language, t.source) for t in tracks],
            [("zh-Hans", "automatic"), ("vi", "translated")],
        )
        self.assertNotIn("signature", repr(tracks))
        self.assertIn(URL + "alternate", tracks[0].urls)

    def test_tiktok_sorts_original_caption_tracks_before_translated_tracks(self):
        payload = {
            "itemInfo": {
                "itemStruct": {
                    "video": {
                        "claInfo": {
                            "captionInfos": [
                                {
                                    "languageCode": "vi",
                                    "languageID": "10",
                                    "captionFormat": "webvtt",
                                    "url": URL + "vi",
                                    "isOriginalCaption": False,
                                    "Source": "MT",
                                },
                                {
                                    "languageCode": "en",
                                    "languageID": "2",
                                    "captionFormat": "webvtt",
                                    "url": URL + "en",
                                    "isAutoGen": True,
                                    "isOriginalCaption": True,
                                    "Source": "ASR",
                                },
                            ]
                        }
                    }
                }
            }
        }
        tracks = sub.tracks_from_payload("tiktok", payload)
        self.assertEqual(
            [(t.language, t.source) for t in tracks],
            [("en", "automatic"), ("vi", "translated")],
        )

    def test_douyin_caption_is_not_subtitle_and_app_shape_is_recognized(self):
        self.assertEqual(
            sub.tracks_from_payload(
                "douyin", {"aweme_detail": {"caption": "Not timed dialogue", "is_subtitled": 1}}
            ),
            [],
        )
        payload = {
            "aweme_detail": {
                "interaction_stickers": [
                    {
                        "auto_video_caption_info": {
                            "auto_captions": [
                                {
                                    "language": "../zh",
                                    "url": {"url_list": ["https://v.douyinvod.com/sub"]},
                                }
                            ]
                        },
                    }
                ]
            }
        }
        track = sub.tracks_from_payload("douyin", payload)[0]
        self.assertEqual(track.format, "json")
        self.assertNotIn("/", track.language)


class SubtitleTests(unittest.IsolatedAsyncioTestCase):
    async def test_json_normalizes_only_timed_text_and_rejects_invalid_timing(self):
        raw = json.dumps(
            {
                "signed_url": URL,
                "utterances": [
                    {"start_time": 100, "end_time": 1000, "text": "A line", "session": "secret"},
                ],
            }
        ).encode()
        original, srt, count = await sub.convert(raw, "json")
        self.assertEqual(count, 1)
        self.assertIn("00:00:00,100 --> 00:00:01,000", srt)
        self.assertNotIn(b"secret", original)
        self.assertNotIn(b"signed_url", original)
        for start, end in [(5, 1), (-1, 5), (0, float("inf"))]:
            with self.assertRaises(sub.SubtitleError):
                await sub.convert(
                    json.dumps(
                        {
                            "utterances": [
                                {"start_time": start, "end_time": end, "text": "line"},
                            ]
                        }
                    ).encode(),
                    "json",
                )

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg required for real conversion")
    async def test_real_vtt_conversion_produces_playable_srt(self):
        original, srt, count = await sub.convert(VTT, "vtt")
        self.assertEqual(original, VTT)
        self.assertEqual(count, 2)
        self.assertEqual(srt.strip(), SRT.strip())
        with self.assertRaises(sub.SubtitleError):
            await sub.convert(b"<html>error</html>", "vtt")
        with self.assertRaises(sub.SubtitleError):
            await sub.convert(b"WEBVTT\n\nNo timed cues", "vtt")

    async def test_redirect_cookie_scope_and_external_rejection(self):
        seen = []
        ident = SimpleNamespace(
            fingerprint=SimpleNamespace(user_agent="test"),
            cookies={"sessionid": "secret", "tt_chain_token": "chain"},
        )

        def response(request):
            seen.append(request)
            if request.url.host.endswith("tiktok.com"):
                return httpx.Response(302, headers={"location": "https://v.tiktokcdn.com/sub"})
            return httpx.Response(200, content=VTT)

        async with httpx.AsyncClient(transport=httpx.MockTransport(response)) as client:
            body = await sub.fetch(
                client, "tiktok", lambda url: api.media_headers("tiktok", url, ident), URL
            )
        self.assertEqual(body, VTT)
        self.assertEqual(seen[0].headers["cookie"], "tt_chain_token=chain")
        self.assertEqual(seen[1].headers["cookie"], "")
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(
                lambda request: httpx.Response(
                    302, headers={"location": "https://example.com/secret"}
                )
            )
        ) as client:
            with self.assertRaisesRegex(sub.SubtitleError, "untrusted"):
                await sub.fetch(client, "tiktok", lambda url: {"Cookie": ""}, URL)

    async def test_size_html_and_truncation_are_rejected(self):
        for response, reason in [
            (
                httpx.Response(
                    200, headers={"content-length": str(sub.MAX_BYTES + 1)}, content=b"x"
                ),
                "too_large",
            ),
            (httpx.Response(200, headers={"content-type": "text/html"}, content=b"x"), "html"),
            (httpx.Response(200, headers={"content-length": "500"}, content=b"x"), "incomplete"),
        ]:
            async with httpx.AsyncClient(
                transport=httpx.MockTransport(lambda r, response=response: response)
            ) as client:
                with self.assertRaisesRegex(sub.SubtitleError, reason):
                    await sub.fetch(client, "tiktok", lambda url: {"Cookie": ""}, URL)

    async def test_manifest_survives_later_track_timeout_and_hides_urls(self):
        tracks = [sub.Track("en", "vtt", (URL,)), sub.Track("vi", "vtt", (URL + "2",))]

        async def fetch(*args):
            if args[-1].endswith("2"):
                await asyncio.sleep(1)
            return VTT

        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(sub, "fetch", side_effect=fetch),
            mock.patch.object(
                sub, "convert", new_callable=mock.AsyncMock, return_value=(VTT, SRT, 2)
            ),
            mock.patch.object(sub, "TIMEOUT_SECONDS", 0.05),
        ):
            output = Path(temp)
            report = await sub.download(None, "tiktok", None, tracks, output)
            self.assertEqual(report["status"], "partial")
            self.assertEqual(report["error"], "subtitle_timeout")
            self.assertEqual(report["tracks"][1]["status"], "failed")
            self.assertTrue((output / "subtitle_01_en.srt").exists())
            self.assertFalse((output / "subtitle_02_vi.srt").exists())
            self.assertNotIn("signature", (output / "subtitles.json").read_text())

    async def test_mirror_retry_and_no_tracks_manifest(self):
        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(sub, "fetch", side_effect=[RuntimeError(URL), VTT]),
            mock.patch.object(
                sub, "convert", new_callable=mock.AsyncMock, return_value=(VTT, SRT, 2)
            ),
        ):
            report = await sub.download(
                None, "tiktok", None, [sub.Track("en", "vtt", (URL, URL + "2"))], Path(temp)
            )
            self.assertEqual(report["status"], "downloaded")
            self.assertNotIn("error", report["tracks"][0])
            report = await sub.download(None, "douyin", None, [], Path(temp))
            self.assertEqual(report["status"], "no_tracks_returned")
            self.assertEqual(report["tracks"], [])

    async def test_subtitle_exception_preserves_media_success_and_delivery_manifest(self):
        candidate = {"url": "https://www.tiktok.com/@demo/video/1", "post_id": "1"}
        client = SimpleNamespace(
            open=mock.AsyncMock(),
            close=mock.AsyncMock(),
            discover=mock.AsyncMock(return_value=[candidate]),
            download_subtitles=mock.AsyncMock(side_effect=RuntimeError(URL)),
        )
        with (
            tempfile.TemporaryDirectory() as temp,
            mock.patch.object(
                api, "crawl_post", new_callable=mock.AsyncMock, return_value=["video.mp4"]
            ),
        ):
            results = await api.crawl_targets_async(
                "tiktok",
                "https://www.tiktok.com/@demo",
                set(),
                1,
                SimpleNamespace(output_dir=temp, timeout_seconds=1),
                client_factory=lambda *args: client,
            )
            self.assertEqual(results[0]["exit_code"], 0)
            marker = json.loads((Path(results[0]["output_dir"]) / "crawl_status.json").read_text())
            self.assertEqual(marker["status"], "crawled")
            self.assertEqual(marker["media_files"], ["video.mp4"])
            self.assertEqual(marker["subtitles"]["error"], "RuntimeError")
            self.assertNotIn("signature", json.dumps(marker))


if __name__ == "__main__":
    unittest.main()
