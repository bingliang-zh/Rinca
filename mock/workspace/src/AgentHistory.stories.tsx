import { expect, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import { AgentSessions } from '../../../web/app/src/harness/AgentSessions';
import type { AgentState } from '../../../web/app/src/harness/api';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import '../../../web/app/src/harness/agent.module.css';

export default { title: 'App/Agent History' };
const session: AgentState = { id: 'session-a', title: 'Current work', status: 'running', updatedAt: 1700000000000,
  compact: 'idle', autoRename: { enabled: true, turns: 3, checking: false }, queue: [], needsRecovery: false, interrupted: false,
  selection: { modelKey: 'p:m', thinkingLevel: 'off' }, budget: { usedTokens: 50, elapsedMs: 50 } };
const noop = () => {};
export const Items = {
  render: () => <LangProvider><main style={{ padding: 16, height: 320 }}><AgentSessions sessions={[session]} activeId="session-a"
    busy={false} onOpen={noop} onAutoRename={noop} onDelete={noop} /></main></LangProvider>,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await expect(within(canvasElement).getByText(/Current work/)).toBeVisible();
    await captureInRunner('main', 'agent-history-items');
  },
};
