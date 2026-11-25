import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from feedcrawler.account_pools import classify
from feedcrawler.archive import checksum, restore, retain_delivery, verify_archive
from feedcrawler.platforms.bilibili import crawl_bilibili_targets


class AccountPoolsTest(unittest.TestCase):
    def snapshot(self, captions):
        return {'platform': 'tiktok', 'account_id': '1', 'profile_url': 'https://www.tiktok.com/@demo', 'observed_at': '2026-11-25T00:00:00Z', 'posts': [{'post_id': str(i), 'post_url': f'https://www.tiktok.com/@demo/video/{i}', 'published_at': '2026-11-24T00:00:00Z', 'caption': value} for i, value in enumerate(captions)]}

    def test_unknown_posts_are_not_silently_dropped_from_consistency(self):
        data = self.snapshot(['Học tiếng Anh qua bài phát biểu'] * 5 + ['A generic caption'] * 5)
        with patch('feedcrawler.account_pools.detect_language', return_value='vi'):
            result = classify(data, 'test')
        self.assertEqual(result['consistency_score'], 50)
        self.assertEqual(result['topics'], ['education-english-learning'])
        self.assertNotIn('consistency_level', result)

    def test_unknown_captions_abstain(self):
        result = classify(self.snapshot([''] * 10), 'test')
        self.assertIsNone(result['consistency_score'])
        self.assertEqual(result['language'], [])
        self.assertEqual(result['topics'], [])

    def test_archive_preserves_bytes_restores_and_detects_corruption(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            source = base / 'stage.mp4'
            source.write_bytes(b'content for archive test')
            result = {'sent': [{'video_id': 'tiktok:1', 'media_paths': [str(source)], 'telegram_message_ids': [15]}]}
            with patch.dict('os.environ', {'MEDIA_ARCHIVE_DIR': str(base/'archive')}):
                records = retain_delivery(result, base)
                retain_delivery(result, base)
            self.assertEqual(len(list((base/'archive/records').glob('*.json'))), 1)
            self.assertEqual(checksum(records[0]['path']), checksum(source))
            record = next((base/'archive/records').glob('*.json'))
            restore(record, base/'restored.mp4')
            self.assertEqual((base/'restored.mp4').read_bytes(), source.read_bytes())
            self.assertEqual(verify_archive(base/'archive'), [])
            Path(records[0]['path']).write_bytes(b'corrupt')
            self.assertEqual(verify_archive(base/'archive')[0]['status'], 'corrupt')

    def test_archive_failure_keeps_staging(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp); source=base/'a.mp4';source.write_bytes(b'test')
            with patch.dict('os.environ', {'MEDIA_ARCHIVE_DIR': str(base/'archive')}), patch('feedcrawler.archive.shutil.disk_usage') as disk:
                disk.return_value.free=0
                with self.assertRaises(OSError):
                    retain_delivery({'sent':[{'media_paths':[str(source)]}]},base)
            self.assertTrue(source.exists())

    def test_bilibili_failed_download_not_deliverable(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as temp, patch('feedcrawler.account_pools.extract', return_value={'id':'BV123abc','title':'test'}), patch('feedcrawler.platforms.bilibili.download_youtube_media',side_effect=RuntimeError('download failure')):
            result=crawl_bilibili_targets('https://www.bilibili.com/video/BV123abc',args=SimpleNamespace(output_dir=temp,dry_run=False))
            marker=json.loads((Path(result[0]['output_dir'])/'crawl_status.json').read_text())
            self.assertEqual(marker['status'],'failed_download')
            self.assertEqual(marker['media_files'],[])
            self.assertEqual(result[0]['exit_code'],1)

    def test_run_account_pools_load_env_file_missing_is_noop(self):
        import run_account_pools

        with tempfile.TemporaryDirectory() as temp:
            run_account_pools.load_env_file(Path(temp) / 'does-not-exist.env')

    def test_run_account_pools_lock_blocks_live_pid_and_recovers_stale_pid(self):
        import os
        import run_account_pools

        with tempfile.TemporaryDirectory() as temp:
            lock_dir = Path(temp) / 'runner.lock'
            self.assertTrue(run_account_pools.acquire_lock(lock_dir))
            self.assertEqual((lock_dir / 'pid').read_text(encoding='utf-8').strip(), str(os.getpid()))
            self.assertFalse(run_account_pools.acquire_lock(lock_dir))

            (lock_dir / 'pid').write_text('99999999\n', encoding='utf-8')
            with patch('run_account_pools.pid_is_alive', return_value=False):
                self.assertTrue(run_account_pools.acquire_lock(lock_dir))
            run_account_pools.release_lock(lock_dir)
            self.assertFalse(lock_dir.exists())

    def test_run_account_pools_lock_recovers_stale_lock_without_pid(self):
        import os
        import run_account_pools

        with tempfile.TemporaryDirectory() as temp:
            lock_dir = Path(temp) / 'runner.lock'
            lock_dir.mkdir()
            self.assertFalse(run_account_pools.acquire_lock(lock_dir, stale_without_pid_seconds=60))
            old_time = 1000.0
            os.utime(lock_dir, (old_time, old_time))
            self.assertTrue(run_account_pools.acquire_lock(lock_dir, stale_without_pid_seconds=60))
            run_account_pools.release_lock(lock_dir)
            self.assertFalse(lock_dir.exists())
