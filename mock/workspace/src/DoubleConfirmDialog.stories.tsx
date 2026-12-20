import { useState } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import { DoubleConfirmDialog } from '../../../web/shared/src/components/DoubleConfirmDialog';

export default { title: 'Shared Components/Double Confirm Dialog' };

function Preview() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  return <div style={{ padding: 48 }}>
    <button aria-label="Delete session" onClick={event => { setConfirmed(false); setAnchor(event.currentTarget); }}>Delete session</button>
    {confirmed && <span role="status"> Confirmed in mock</span>}
    <DoubleConfirmDialog anchor={anchor} title="Delete session?" confirmLabel="Delete" destructive
      onClose={() => setAnchor(null)} onConfirm={() => { setAnchor(null); setConfirmed(true); }} />
  </div>;
}

export const AnchoredConfirmation = {
  render: () => <Preview />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Delete session' }));
    const dialog = await within(document.body).findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByText('Delete session?')).toBeVisible());
    await captureInRunner(dialog, 'double-confirm-dialog-pending');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await expect(within(canvasElement).getByRole('status')).toHaveTextContent('Confirmed in mock');
    await captureInRunner(canvasElement.querySelector('main') ?? canvasElement, 'double-confirm-dialog-confirmed');
  },
};
