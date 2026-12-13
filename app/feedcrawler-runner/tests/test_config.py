import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from feedcrawler.config import (
    CHROME_PROFILE_NAME,
    LEGACY_CHROME_PROFILE_DIR,
    REPO_ROOT,
    RUNNER_ROOT,
    default_chrome_profile_dir,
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

    def test_default_chrome_profile_uses_sf_root_when_set(self):
        with tempfile.TemporaryDirectory() as tmp:
            expected = (Path(tmp) / "shared" / "chrome-profiles" / CHROME_PROFILE_NAME).resolve()
            with patch.dict(os.environ, {"SF_ROOT": tmp}, clear=True):
                self.assertEqual(runner_chrome_profile_dir(), expected)

    def test_default_chrome_profile_matches_centralized_or_legacy_default(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(runner_chrome_profile_dir(), default_chrome_profile_dir())

    def test_default_chrome_profile_falls_back_when_outside_factory(self):
        with (
            patch.dict(os.environ, {}, clear=True),
            patch("feedcrawler.config.factory_chrome_profiles_root", return_value=None),
        ):
            self.assertEqual(runner_chrome_profile_dir(), LEGACY_CHROME_PROFILE_DIR.resolve())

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
