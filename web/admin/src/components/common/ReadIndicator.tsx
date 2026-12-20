import { LedIndicator, formatLocalDateTime24, type LedTone } from '@hub/shared';

export interface ReadState { checkedAt?: string; error?: string; }
export const readSucceeded = (): ReadState => ({ checkedAt: new Date().toISOString() });
export const readFailed = (previous: ReadState, error: unknown): ReadState => ({
  checkedAt: previous.checkedAt,
  error: error instanceof Error ? error.message : 'Could not refresh data.',
});

export function ReadIndicator({ state, label, tooltipText }: { state: ReadState; label: string; tooltipText?: string }) {
  const tone: LedTone = state.error ? state.checkedAt ? 'warning' : 'fail' : state.checkedAt ? 'ok' : 'disabled';
  const detail = state.error
    ? `Refresh failed${state.checkedAt ? '; showing previously loaded data' : '; no data is available'}.`
    : state.checkedAt ? 'The last read succeeded.' : 'Not checked yet.';
  return <LedIndicator tone={tone} label={`${label}: ${tone}`} detail={tooltipText ?? `${detail}${state.checkedAt ? ` Last updated: ${formatLocalDateTime24(state.checkedAt)}.` : ''}`} />;
}
