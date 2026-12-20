#!/usr/bin/env python3
import importlib.util
import sys
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).parents[1] / "scripts" / "infer-preview-version-bump.py"
spec = importlib.util.spec_from_file_location("preview_bump", MODULE_PATH)
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)


class PreviewVersionBumpTests(unittest.TestCase):
    def test_breaking_change_in_zero_major_rolls_minor(self):
        result = module.infer(["feat(api)!: remove old route"], "v0.12.3")
        self.assertEqual((result.bump, result.version), ("minor", "0.13.0"))

    def test_breaking_change_after_zero_major_rolls_major(self):
        result = module.infer(["feat(api)!: remove old route"], "v1.12.3")
        self.assertEqual((result.bump, result.version), ("major", "2.0.0"))

    def test_feature_commit_rolls_minor(self):
        result = module.infer(["fix: correct label", "feat: add picker"], "v0.12.3")
        self.assertEqual((result.bump, result.version), ("minor", "0.13.0"))

    def test_preview_prep_is_ignored_and_other_commits_default_patch(self):
        result = module.infer(["chore: prepare 0.12.4-preview.20261122.a93f294a preview candidate",
                              "fix: correct label"], "v0.12.3")
        self.assertEqual((result.bump, result.version, result.ignored_prep_count),
                         ("patch", "0.12.4", 1))


if __name__ == "__main__":
    unittest.main()
