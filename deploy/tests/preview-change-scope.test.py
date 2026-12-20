import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1] / 'scripts'))
from preview_change_scope import classify


class PreviewChangeScopeTests(unittest.TestCase):
    def test_hub_changes_do_not_require_restarting_agent_runtimes(self):
        self.assertEqual(classify(['web/app/src/AgentPage.tsx', 'app-metadata.json']), 'hub-only')

    def test_runtime_dependency_and_compose_changes_use_full_scope(self):
        for path in ('deploy/pi-agent/src/main.ts', 'pnpm-lock.yaml', 'docker-compose.yml', 'unclassified/runtime.file'):
            with self.subTest(path=path):
                self.assertEqual(classify([path]), 'full')

    def test_documentation_and_deployment_tooling_do_not_restart_agent_runtimes(self):
        self.assertEqual(classify(['docs/spec/55-agent-workspace.md', 'deploy/SPEC.md',
                                   'deploy/scripts/deploy-preview.sh']), 'hub-only')


if __name__ == '__main__':
    unittest.main()
