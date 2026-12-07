import os
import unittest
from unittest.mock import patch

from feedcrawler.config import (
    REPO_ROOT,
    RUNNER_ROOT,
    runner_chrome_profile_dir,
    runner_chrome_profile_mode,
    runner_data_dir,
    runner_path,
    use_runtime_chrome_profile,
)


class RunnerConfigTest(unittest.TestCase):
    def test_default_data_dir_is_runner_data_folder(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(runner_data_dir(), (RUNNER_ROOT / "data").resolve())

    def test_relative_paths_are_resolved_from_runner_root(self):
        self.assertEqual(runner_path("data"), (RUNNER_ROOT / "data").resolve())

    def test_explicit_data_dir_overrides_default(self):
        self.assertEqual(
            runner_data_dir("/tmp/feedcrawler-data"), runner_path("/tmp/feedcrawler-data")
        )

    def test_default_chrome_profile_is_repo_local(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(
                runner_chrome_profile_dir(),
                (RUNNER_ROOT / ".chrome-feedcontrol-profile").resolve(),
            )

    def test_relative_chrome_profile_is_resolved_from_repo_root(self):
        self.assertEqual(
            runner_chrome_profile_dir(".chrome-profile-run"),
            (REPO_ROOT / ".chrome-profile-run").resolve(),
        )

    def test_chrome_profile_mode_defaults_to_original(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(runner_chrome_profile_mode(), "original")
            self.assertFalse(use_runtime_chrome_profile())

    def test_chrome_profile_copy_mode_uses_runtime_copy(self):
        with patch.dict(os.environ, {"CHROME_PROFILE_MODE": "copy"}, clear=True):
            self.assertEqual(runner_chrome_profile_mode(), "copy")
            self.assertTrue(use_runtime_chrome_profile())


if __name__ == "__main__":
    unittest.main()
