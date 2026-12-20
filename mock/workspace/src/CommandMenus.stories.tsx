import { expect, userEvent, waitFor, within } from 'storybook/test';
import { captureInRunner, one, settleTerminal } from './acceptance';
import WorkspacePreview from './WorkspacePreview';
import type { WorkspacePreviewArgs } from './WorkspacePreview';

export default {
  title: 'App/Fleet/Chat/Command Menus',
  args: { view: 'chat', width: 700, height: 480, sessionCount: 1, modelCount: 48, lang: 'en' },
  render: (args: WorkspacePreviewArgs) => <WorkspacePreview {...args} />,
};

const prepare = (picker: boolean) => async (context: { canvasElement: HTMLElement }) => {
  const canvas = within(context.canvasElement);
  const input = await waitFor(() => canvas.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement);
  await canvas.findByText('Layout review', { selector: 'h3' });
  await userEvent.type(input, picker ? '/model' : '/');
  if (picker) await userEvent.keyboard('{Enter}');
  await canvas.findByRole('listbox', { name: picker ? 'Choose a model' : 'Commands' });
  // The page golden already covers the pane; this capture checks the picker itself.
  await captureInRunner(picker ? '[data-chat-actions]' : '[data-pane]', 'command-menu');
};

export const RichSuggestions = { tags: ['test'], play: prepare(false) };
export const RichModelPicker = { tags: ['test'], play: prepare(true) };

/* A partial slash input completed by Enter must leave nothing behind: the
   composer completes "/m" to the selected command, sends it, and clears the
   draft once the turn is accepted upstream. */
export const PartialSlashCompletesAndClears = { tags: ['test'], play: async (context: { canvasElement: HTMLElement }) => {
  const canvas = within(context.canvasElement);
  const input = await waitFor(() => canvas.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement);
  await canvas.findByText('Layout review', { selector: 'h3' });
  await userEvent.type(input, '/m');
  await canvas.findByRole('listbox', { name: 'Commands' });
  await userEvent.keyboard('{Enter}');
  // The completed command actually ran: the model picker opens from "/m".
  await canvas.findByRole('listbox', { name: 'Choose a model' });
  await waitFor(() => expect(input.value).toBe(''));
  await captureInRunner('[data-chat-actions]', 'slash-partial-picker');
} };
const prepareTerminal = (picker: boolean) => async ({ canvasElement }: { canvasElement: HTMLElement }) => {
  const screen = await waitFor(() => {
    const element = one<HTMLElement>('.xterm-rows', canvasElement);
    if (!element.textContent?.includes('❯')) throw new Error('Waiting for Pi terminal output');
    return element;
  });
  await userEvent.type(one('.xterm-helper-textarea', canvasElement), picker ? '/model{Enter}' : '/');
  await waitFor(() => {
    if (!screen.textContent?.includes(picker ? 'Choose a model' : 'Select model')) throw new Error('Waiting for the terminal menu');
  });
  one<HTMLTextAreaElement>('.xterm-helper-textarea', canvasElement).blur();
  await settleTerminal(canvasElement);
  await captureInRunner('[data-pane]', 'command-menu');
};

export const TuiSuggestions = { args: { view: 'tui' }, tags: ['test'], play: prepareTerminal(false) };
export const TuiModelPicker = { args: { view: 'tui' }, tags: ['test'], play: prepareTerminal(true) };
