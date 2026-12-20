import { userEvent, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import WorkspacePreview, { type WorkspacePreviewArgs } from './WorkspacePreview';

/* Desktop chat composer on a fine pointer: the dictation toggle and the send
   button sit flush right of the input, borderless and backgroundless, and a
   click on send behaves exactly like Enter in the field. */
function ComposerPreview(args: WorkspacePreviewArgs) {
  return <WorkspacePreview {...args} />;
}

export default {
  title: 'App/Fleet/Chat/Desktop Send Button',
  args: { view: 'chat', width: 700, height: 480, sessionCount: 1, lang: 'en' },
  render: (args: WorkspacePreviewArgs) => <ComposerPreview {...args} />,
};

export const Walkthrough = {
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await captureInRunner('[data-pane]', 'composer-buttons');

    const field = await canvas.findByRole('textbox', { name: 'Message' });
    await userEvent.click(field);
    await userEvent.keyboard('Ship the send button');
    await captureInRunner('[data-pane]', 'composer-draft');

    await userEvent.click(canvas.getByRole('button', { name: 'Send' }));
    await canvas.findByText('Ship the send button');
    await captureInRunner('[data-pane]', 'composer-sent');
  },
};
