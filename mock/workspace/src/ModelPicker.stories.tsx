
import { userEvent, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import WorkspacePreview from './WorkspacePreview';
import type { WorkspacePreviewArgs } from './WorkspacePreview';

export default {
  title: 'App/Fleet/Chat/Model Picker',
  args: { view: 'chat', width: 700, height: 480, sessionCount: 1, modelCount: 48 },
  argTypes: {
    width: { control: { type: 'range', min: 160, max: 1100, step: 1 } },
    height: { control: { type: 'range', min: 96, max: 700, step: 1 } },
    modelCount: { control: { type: 'range', min: 12, max: 100, step: 1 } },
  },
  render: (args: WorkspacePreviewArgs) => <WorkspacePreview {...args} />,
};

// Open the real command picker on entry so its long-list state is immediately visible.
export const LongModelList = {
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    const input = await canvas.findByRole('textbox', { name: 'Message' });
    await canvas.findByText('Layout review', { selector: 'h3' });
    await userEvent.type(input, '/model{Enter}');
    await canvas.findByRole('listbox', { name: 'Choose a model' });
    await captureInRunner('[data-chat-actions]', 'model-picker-long-list');
  },
};
