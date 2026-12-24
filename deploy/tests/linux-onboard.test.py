"""Process-level checks for the Linux PTY contract (no system service or Hub)."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tests/platform/linux'))
from terminal import interact


class TerminalTest(unittest.TestCase):
    def test_pipeline_reads_answers_only_from_terminal(self):
        command = "printf '%s\\n' 'printf \"Name? \" >/dev/tty; read x </dev/tty; echo ok:$x' | bash"
        self.assertEqual(interact(command, [('Name? ', 'fixture'), ('ok:fixture', None)], 3), [0])

    def test_missing_reordered_or_secret_output_fails_without_logging_values(self):
        for command in ['true', 'echo next; echo first', 'echo private; echo first; echo next', 'echo first; echo next; exit 2']:
            with self.assertRaises(AssertionError) as error:
                interact(command, [('first', None), ('next', None)], 3, ['private'])
            self.assertNotIn('private', str(error.exception))

    def test_hanging_prompt_is_bounded(self):
        with self.assertRaises(AssertionError):
            interact('read x </dev/tty', [], 0.3)


if __name__ == '__main__':
    unittest.main()
