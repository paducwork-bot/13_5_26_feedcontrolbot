import tempfile
import unittest

from feedcrawler.platforms import youtube


class YouTubeCrawlerTest(unittest.TestCase):
    def test_list_output_files_ignores_empty_media(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            empty_path = f"{temp_dir}/empty.mp4"
            valid_path = f"{temp_dir}/video.mp4"
            with open(empty_path, "wb") as file:
                file.write(b"")
            with open(valid_path, "wb") as file:
                file.write(b"video")

            self.assertEqual(youtube.list_output_files(temp_dir), [valid_path])

    def test_choose_downloader_media_prefers_captured_video(self):
        option = youtube.choose_downloader_media_option(
            [
                {"href": "https://example.com/audio.m4a", "label": "Audio m4a"},
                {"href": "https://example.com/privacy", "label": "Privacy"},
                {
                    "href": "https://rr1---sn.googlevideo.com/videoplayback?id=demo",
                    "label": "anchor.click",
                    "kind": "captured-download",
                },
            ]
        )

        self.assertEqual(option["kind"], "captured-download")
        self.assertIn("googlevideo.com", option["href"])

    def test_extract_url_from_downloader_html(self):
        html = '<a href="https://rr1---sn.googlevideo.com/videoplayback?id=demo&amp;mime=video/mp4">Download</a>'

        self.assertEqual(
            youtube._extract_url_from_html(html),
            "https://rr1---sn.googlevideo.com/videoplayback?id=demo&mime=video/mp4",
        )


if __name__ == "__main__":
    unittest.main()
