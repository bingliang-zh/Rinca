import { useState } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import WorkspacePreview, { type WorkspacePreviewArgs } from './WorkspacePreview';

/* A chat pane whose session stream is reconnecting stays writable: the draft
   is typed as usual, while the send button waits in a dimmed aria-disabled
   state and the spinner masks the transcript only — never the composer. The
   fixture drives the real path: the Fleet socket lives, but the Hub answers
   every session subscribe with an end frame (device unavailable) — exactly
   the reconnecting state a pane sits in against a flaky hub or device. */
function ReconnectPreview(args: WorkspacePreviewArgs) {
  const [ended, setEnded] = useState(false);
  return <>
    <div style={{ display: 'flex', gap: 12, padding: '0 16px 8px' }}>
      <button type="button" onClick={() => setEnded(value => !value)}>
        {ended ? 'Restore the session link' : 'End the session stream'}
      </button>
    </div>
    <WorkspacePreview {...args} endSessionStreams={ended} />
  </>;
}

export default {
  title: 'App/Fleet/Chat/Reconnect Composer',
  args: { view: 'chat', width: 700, height: 480, sessionCount: 1, lang: 'en' },
  render: (args: WorkspacePreviewArgs) => <ReconnectPreview {...args} />,
};

export const Walkthrough = {
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    // The pane renders once its layout stream is ready on the live socket.
    await canvas.findByRole('textbox', { name: 'Message' });
    await captureInRunner('[data-pane]', 'live-baseline');

    // The hub starts ending the session stream: the pane reconnects, but the
    // composer stays open — typing works, the send dims and holds.
    await userEvent.click(canvas.getByRole('button', { name: 'End the session stream' }));
    const send = canvas.getByRole('button', { name: 'Send' });
    await waitFor(() => expect(send.getAttribute('aria-disabled')).toBe('true'), { timeout: 8_000 });
    const field = await canvas.findByRole('textbox', { name: 'Message' });
    await userEvent.click(field);
    await userEvent.keyboard('queued during outage');
    await userEvent.click(send);
    // The draft survives the held send: no bubble appears above.
    await captureInRunner('[data-pane]', 'reconnect-draft-blocked');

    // Restored: the stream goes live again, the send frees, the draft goes out.
    await userEvent.click(canvas.getByRole('button', { name: 'Restore the session link' }));
    await waitFor(() => expect(send.getAttribute('aria-disabled')).toBeNull(), { timeout: 8_000 });
    await userEvent.click(send);
    await canvas.findByText('queued during outage');
    await captureInRunner('[data-pane]', 'reconnect-sent');
  },
};
