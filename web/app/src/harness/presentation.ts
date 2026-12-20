import type { AgentState } from './api';

export function sessionDisplayTitle(state: AgentState | undefined, newChatLabel: string): string {
  // Manual titles are user content, even when they happen to match the placeholder.
  return !state || (state.autoRename.enabled && state.title === 'New session') ? newChatLabel : state.title;
}
