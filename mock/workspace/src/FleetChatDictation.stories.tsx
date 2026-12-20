import { userEvent, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import WorkspacePreview, { type WorkspacePreviewArgs } from './WorkspacePreview';
import { ScriptedSpeechRecognition, useScriptedSpeechRecognition } from './useScriptedSpeechRecognition';

function DictationPreview(args: WorkspacePreviewArgs) {
  useScriptedSpeechRecognition();
  return <WorkspacePreview {...args} />;
}

export default {
  title: 'App/Fleet/Chat/Desktop Dictation',
  args: { view: 'chat', width: 700, height: 480, sessionCount: 1, lang: 'en' },
  render: (args: WorkspacePreviewArgs) => <DictationPreview {...args} />,
};

export const Walkthrough = {
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    const start = await canvas.findByRole('button', { name: 'Start dictation' });
    await captureInRunner('[data-pane]', 'desktop-mic');

    await userEvent.click(start);
    ScriptedSpeechRecognition.say([{ 0: { transcript: 'Check the second layout' }, isFinal: false }]);
    await canvas.findByText('Check the second layout');
    await captureInRunner('[data-pane]', 'desktop-recording');

    await userEvent.click(canvas.getByRole('button', { name: 'Stop dictation' }));
    await canvas.findByDisplayValue('Check the second layout');
    await captureInRunner('[data-pane]', 'desktop-draft');
  },
};
