import { expect, userEvent, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import WorkspacePreview, { type WorkspacePreviewArgs } from './WorkspacePreview';

/* A chat draft pasted with real newlines must reach the transcript with its
   line breaks: the native Pi TUI shows every line, and the browser bubble
   must not be the place where everything past the first Enter disappears.
   The play() below drives the paste-and-send inside the story so the story
   alone shows its title; browser/chat-multiline.test.mjs measures the sent
   user bubble's rendered line count in real Chromium, which pixel goldens
   cannot assert. */
const draft = '第一句说明来意\n第二句补充细节\n第三句收尾';

export default {
  title: 'App/Fleet/Chat/Multiline Send',
  args: { view: 'chat', width: 700, height: 480, sessionCount: 1, lang: 'en', emptyChat: true },
  render: (args: WorkspacePreviewArgs) => <WorkspacePreview {...args} />,
};

export const Draft = {
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    const field = await canvas.findByRole('textbox', { name: 'Message' });
    await userEvent.click(field);
    // paste dispatches the real clipboard events the way a paste does.
    await userEvent.paste(draft);
    await expect(field).toHaveValue(draft);
    await userEvent.keyboard('{Enter}');
    for (const line of draft.split('\n'))
      await expect(canvas.findByText(line, { exact: false })).resolves.toBeVisible();
    // Every tagged story needs its own pixel golden; pin the sent bubble
    // (the fixture transcript also holds history bubbles, so pick ours).
    const bubble = [...canvasElement.querySelectorAll<HTMLElement>('[data-agent-message="user"] [data-chat-content]')]
      .find(element => element.textContent?.includes('第一句说明来意'));
    await captureInRunner(bubble ?? canvasElement, 'draft-bubble');
  },
};
