import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import local_source as source


class LocalSourceTest(unittest.TestCase):
    @patch.object(source, 'api')
    def test_receipt_selection(self, api):
        run = dict(display_title='Preview abc 1.0.0 searxng-runtime', head_branch='main',
                   event='workflow_dispatch', path='.github/workflows/build.yml',
                   conclusion='success', id=17, run_attempt=2)
        receipt = dict(name='preview-bundle-2-' + 'a' * 64, expired=False)
        api.side_effect = [{'workflow_runs': [run]}, {'artifacts': [receipt]}]
        self.assertEqual(source.find_build('owner/repo', 'abc', '1.0.0'), '17')
        api.side_effect = [{'workflow_runs': [run]}, {'artifacts': [dict(receipt, expired=True)]}]
        self.assertEqual(source.find_build('owner/repo', 'abc', '1.0.0'), '')
        api.side_effect = OSError('offline')
        with self.assertRaises(OSError):
            source.find_build('owner/repo', 'abc', '1.0.0')

    @patch.object(source, 'api', return_value={'display_title': 'Preview ' + 'a' * 40 + ' 1.0.0 runtime'})
    @patch.object(source, 'git', side_effect=['https://github.com/org/repo', 'b' * 40, '{"version":"1.0.0"}'])
    @patch.object(source.subprocess, 'run')
    def test_explicit_run_cannot_override_commit(self, run, git, api):
        run.return_value.returncode = 0
        with self.assertRaisesRegex(ValueError, 'differs'):
            source.resolve(Path('.'), 'b' * 40, '17', 'x86_64')


if __name__ == '__main__':
    unittest.main()
