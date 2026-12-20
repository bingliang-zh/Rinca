import { expect, userEvent, waitFor } from 'storybook/test';
import WorkspacePreview from './WorkspacePreview';
import type { WorkspacePreviewArgs } from './WorkspacePreview';
import { all, captureInRunner, frame, one, settle } from './acceptance';

/* Moving a leaf pane onto another pane rebuilds the split tree. When the drop
   lands on the top/left half, the dragged pane takes tree position BEFORE the
   chat pane, so React reorders the pane elements and re-inserts the chat
   pane's node — silently resetting its scrolled transcript to the top. The
   golden keeps the reader at the bottom of the chat after the move. */

const chatLog = () => one<HTMLElement>('[data-chat-log]');

const growTranscript = async (turns: number) => {
  for (let turn = 0; turn < turns; turn++) {
    const field = all<HTMLTextAreaElement>('[data-chat-composer] textarea').find(input => input.offsetParent)!;
    await userEvent.clear(field);
    await userEvent.type(field, `Turn ${turn + 1}: a longer reply so the transcript overflows the pane vertically.{Enter}`);
    await waitFor(() => expect(chatLog().querySelectorAll('[data-agent-message=user]').length).toBe(turn + 2));
    await frame();
  }
};

/* The same HTML5 drag the desktop grip uses (see shell.stories PaneDragShowsEachDropHalf). */
const dragPaneToPane = async (sourcePane: HTMLElement, targetPane: HTMLElement, yRatio: number) => {
  const box = targetPane.getBoundingClientRect();
  const transfer = new DataTransfer();
  const source = one<HTMLElement>('[draggable=true]', sourcePane);
  source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: transfer }));
  const clientX = box.left + box.width / 2, clientY = box.top + box.height * yRatio;
  targetPane.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer, clientX, clientY }));
  await frame();
  targetPane.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer, clientX, clientY }));
  source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: transfer }));
  await frame();
};

type Args = WorkspacePreviewArgs;

export default {
  title: 'App/Fleet/Chat Scroll Survives Pane Move',
  render: (args: Args) => <WorkspacePreview {...args} />,
  args: { view: 'chat', width: 700, height: 360, sessionCount: 1, lang: 'en' },
};

export const BottomStaysAfterMoveOntoTopHalf = {
  tags: ['test'],
  play: async ({ step }: { step: (label: string, run: () => Promise<void>) => Promise<void> }) => {
    await step('Grow the transcript past one screen', async () => {
      await waitFor(() => expect(chatLog().querySelector('[data-agent-message=user] .chat-content')).toBeTruthy());
      await growTranscript(6);
      await waitFor(() => expect(chatLog().scrollHeight - chatLog().clientHeight).toBeGreaterThan(40));
    });

    await step('Split a second pane beside the chat', async () => {
      one<HTMLButtonElement>('[data-pane-split-group][data-axis="h"] button:nth-child(2)').click();
      await waitFor(() => expect(all('section[data-pane]')).toHaveLength(2));
      await settle();
    });

    await step('Scroll the chat to its end', async () => {
      const log = chatLog();
      log.scrollTop = log.scrollHeight;
      await frame();
      expect(log.scrollTop).toBeGreaterThan(0);
    });

    await step('Drag the other pane onto the chat pane top half', async () => {
      const panes = all<HTMLElement>('section[data-pane]');
      const chat = panes.find(pane => pane.querySelector('[data-chat-log]'))!;
      const other = panes.find(pane => !pane.querySelector('[data-chat-log]'))!;
      await dragPaneToPane(other, chat, .05);
      // The drop puts the moved pane FIRST: the chat pane node is re-inserted.
      expect(all('section[data-pane]').findIndex(pane => pane.querySelector('[data-chat-log]'))).toBe(1);
      await settle();
    });

    await step('The chat is still showing its end', async () => {
      const log = chatLog();
      expect(log.scrollTop).toBeGreaterThan(0);
    });

    await captureInRunner('[data-pane]', 'chat-scroll-after-pane-move');
  },
};
