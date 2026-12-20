import { useEffect, useState, useSyncExternalStore } from 'react';
import { getFleetConnectionRetryAt, subscribeToFleetRetrySchedule } from '../../../web/app/src/fleet/realtime';
import { TooltipLayer } from '../../../web/shared/src/components/TooltipLayer';
import WorkspacePreview, { DEFAULT_WORKSPACE_PREVIEW_TOKEN } from './WorkspacePreview';

const getPreviewRetryAt = () => getFleetConnectionRetryAt(DEFAULT_WORKSPACE_PREVIEW_TOKEN);

function RetryCountdown({ retryAt }: { retryAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(1, Math.ceil((retryAt - now) / 1000));
  return <span style={{ fontVariantNumeric: 'tabular-nums' }}>Next retry in {seconds} {seconds === 1 ? 'second' : 'seconds'}</span>;
}

function SharedConnectionPreview() {
  const [available, setAvailable] = useState(false);
  const retryAt = useSyncExternalStore(subscribeToFleetRetrySchedule, getPreviewRetryAt);
  return <>
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px 0' }}>
      <button type="button" onClick={() => setAvailable(value => !value)}>
        {available ? 'Simulate disconnect' : 'Simulate reconnect'}
      </button>
      {retryAt !== undefined && <RetryCountdown key={retryAt} retryAt={retryAt} />}
    </div>
    <TooltipLayer />
    <WorkspacePreview hubShell flow width={1120} height={600} lang="en" connectionAvailable={available} />
  </>;
}

export default { title: 'App/Fleet/Shared connection', parameters: { controls: { disable: true } } };

export const SharedConnectionLost = {
  tags: ['!test'],
  render: () => <SharedConnectionPreview />,
};
