import { useState } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import WorkspacePreview from './WorkspacePreview';
import { captureInRunner } from './acceptance';
import './device-connection-mock.css';

type State = 'loading' | 'disconnected';
function ConnectionPreview({ state }: { state: State }) {
  const [devices, setDevices] = useState(false);
  if (devices) return <WorkspacePreview key="devices" view="devices" width={900} height={520} />;
  return <div className={`connection-preview connection-preview--${state}`}>
    <WorkspacePreview view="chat" width={900} height={520} sessionCount={1} />
    <div className="connection-preview__body" role="status" aria-live="polite">
      {state === 'loading' ? <><span className="connection-preview__spinner" aria-hidden="true" /><span>Loading session…</span></> : <span>
        Device disconnected. <button type="button" className="connection-preview__link" onClick={() => setDevices(true)}>Go to Devices</button>
      </span>}
    </div>
  </div>;
}
export default { title: 'App/Fleet/Device connection', parameters: { controls: { disable: true } } };
export const Loading = { render: () => <ConnectionPreview state="loading" />, tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await expect(canvasElement.querySelector('.connection-preview__body')).toHaveTextContent('Loading session');
    await within(canvasElement).findByRole('heading', { name: 'Layout review' });
    await captureInRunner('.connection-preview', 'connection-loading');
  } };
export const Disconnected = { render: () => <ConnectionPreview state="disconnected" />, tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await expect(canvasElement.querySelector('.connection-preview__body')).toHaveTextContent('Device disconnected');
    await expect(within(canvasElement).getByRole('button', { name: 'Go to Devices' })).toBeEnabled();
    await captureInRunner('.connection-preview', 'connection-disconnected');
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Go to Devices' }));
    await within(canvasElement).findByText('Work MacBook', {}, { timeout: 5000 });
    await waitFor(() => expect(canvasElement.querySelector('[data-loading]')).toBeNull());
    await captureInRunner('[data-device-view]', 'connection-devices');
  } };
