import { useEffect, type ComponentProps } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { captureInRunner, one, settleTerminal } from './acceptance';
import WorkspacePreview from './WorkspacePreview';
import type { WorkspacePreviewArgs } from './WorkspacePreview';
import { ScriptedSpeechRecognition, useScriptedSpeechRecognition } from './useScriptedSpeechRecognition';

/* Spec 65 acceptance: touch-only chat input, walked in one story.

   One real pane carries every step, in order: the untouched pane, a short
   tap to type a draft, the long-press voice overlay (recording, cancelled,
   confirmed), a typed edit after another tap, then the same pane flipped to
   TUI where `/model` opens a tappable dialog instead of an
   arrow-key selector. Each step captures its own golden image, so a
   regression names the step that broke it. */

const unsetCoarsePointer = () => { delete (window as { __fleetCoarsePointer?: boolean }).__fleetCoarsePointer; };
const forceCoarsePointer = () => {
  (window as { __fleetCoarsePointer?: boolean }).__fleetCoarsePointer = true;
  return unsetCoarsePointer;
};

/** The flag must hold before the pane's children read it. */
function useForceCoarsePointer() {
  forceCoarsePointer();
  useEffect(() => forceCoarsePointer(), []);
}

function TouchWalkthrough(args: WorkspacePreviewArgs) {
  useForceCoarsePointer();
  useScriptedSpeechRecognition();
  return <WorkspacePreview {...args} />;
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/* userEvent cannot long-press, so the gesture is driven with raw touch
   events on the shipped composer. */
const fireTouch = (element: Element, type: 'touchstart' | 'touchmove' | 'touchend', y: number) => {
  const touch = new Touch({ identifier: 1, target: element, clientY: y });
  element.dispatchEvent(new TouchEvent(type, {
    bubbles: true, cancelable: true,
    touches: type === 'touchend' ? [] : [touch],
    changedTouches: [touch],
  }));
};

type TouchArgs = ComponentProps<typeof WorkspacePreview>;

export default {
  title: 'App/Fleet/Chat/Touch Input',
  render: (args: TouchArgs) => <TouchWalkthrough {...args} />,
  args: { view: 'chat', width: 700, height: 480, sessionCount: 1, modelCount: 12, lang: 'en', emptyChat: true, touchDialogs: true },
};

export const Walkthrough = {
  tags: ['test'],
  play: async ({ canvasElement, step }: { canvasElement: HTMLElement; step: (label: string, run: () => Promise<void>) => Promise<void> }) => {
    const canvas = within(canvasElement);
    const composer = await waitFor(() => {
      const element = one<HTMLElement>('[data-chat-composer]', canvasElement);
      if (!element) throw new Error('Waiting for the composer');
      return element;
    });
    const field = await canvas.findByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;

    await step('An untouched pane points at the voice gesture', async () => {
      await waitFor(() => {
        if (!canvasElement.textContent?.includes('Hold the input below to talk')) throw new Error('Waiting for the touch empty hint');
      });
      expect(field.getAttribute('placeholder')).toBe('Ask the agent…  ( hold to talk )');
      await captureInRunner('[data-pane]', 'step-1-empty-pane');
    });

    await step('Quick tap opens the text editor', async () => {
      fireTouch(field, 'touchstart', 300);
      fireTouch(field, 'touchend', 300);
      // keyboard(), unlike type(), does not click or focus the field first.
      await userEvent.keyboard('Typed on iPad');
      await captureInRunner('[data-pane]', 'quick-tap-draft');
      await userEvent.clear(field);
      field.blur();
    });

    await step('Long press records with a live transcript', async () => {
      fireTouch(composer, 'touchstart', 300);
      await wait(650);
      ScriptedSpeechRecognition.say([{ 0: { transcript: '帮我看一下' }, isFinal: false }]);
      await waitFor(() => expect(one('[data-voice-state="listening"]', canvasElement).textContent).toContain('帮我看一下'));
      await captureInRunner('[data-pane]', 'step-2-voice-recording');
    });

    await step('Swiping up arms the cancel state', async () => {
      fireTouch(composer, 'touchmove', 200);
      await waitFor(() => expect(one('[data-voice-state="cancelled"]', canvasElement)).toBeTruthy());
      await captureInRunner('[data-pane]', 'step-3-voice-cancel');
    });

    await step('Releasing in the cancel state keeps the draft empty', async () => {
      fireTouch(composer, 'touchend', 200);
      await waitFor(() => expect(canvasElement.querySelector('[data-voice-state]')).toBeNull());
      expect(field.value).toBe('');
    });

    await step('Releasing while recording writes the transcript into the composer', async () => {
      fireTouch(composer, 'touchstart', 300);
      await wait(650);
      ScriptedSpeechRecognition.say([
        { 0: { transcript: '帮我看一下' }, isFinal: true },
        { 0: { transcript: '第二屏的布局' }, isFinal: false },
      ]);
      fireTouch(composer, 'touchend', 300);
      await waitFor(() => {
        if (field.value !== '帮我看一下 第二屏的布局') throw new Error('Waiting for the confirmed draft');
        expect(field.value).toBe('帮我看一下 第二屏的布局');
      });
      await captureInRunner('[data-pane]', 'step-4-voice-confirmed');
    });

    await step('Tap again to edit the voice draft', async () => {
      fireTouch(field, 'touchstart', 300);
      fireTouch(field, 'touchend', 300);
      await userEvent.keyboard('{End} (typed edit)');
      await captureInRunner('[data-pane]', 'tap-after-dictation');
    });

    await step('The same pane in TUI opens a tappable dialog for /model', async () => {
      field.blur();
      one<HTMLButtonElement>('[data-pane-mode]', canvasElement).click();
      const screen = await waitFor(() => {
        const element = one<HTMLElement>('.xterm-rows', canvasElement);
        if (!element.textContent?.includes('❯')) throw new Error('Waiting for Pi terminal output');
        return element;
      });
      await userEvent.type(one('.xterm-helper-textarea', canvasElement), '/model{Enter}');
      const sheet = await canvas.findByRole('group', { name: 'Choose a model' });
      if (!sheet.closest('[data-touch-dialog]')) throw new Error('Dialog must render in the touch layer');
      one<HTMLTextAreaElement>('.xterm-helper-textarea', canvasElement).blur();
      await settleTerminal(canvasElement);
      await captureInRunner('[data-pane]', 'step-5-tui-model-dialog');

      await step('Tapping an option applies it and returns to the terminal', async () => {
        const options = [...sheet.querySelectorAll('[role="option"]')];
        if (options.length < 3) throw new Error('Expected the model options');
        options[2].dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await waitFor(() => expect(canvas.queryByRole('group', { name: 'Choose a model' })).toBeNull());
        // The answer lands on the session the way a real Pi response would.
        await waitFor(async () => {
          const detail = await (await fetch('/__mock/gateway/sessions/01a27de1-3dbe-7550-b59d-000000000001', { headers: { 'X-Runtime-Id': 'managed' } })).json();
          expect(detail.state?.selection?.modelKey).toBe('anthropic/model-03-with-a-long-name-for-overflow-testing');
        });
        if (!screen.textContent?.includes('❯')) throw new Error('Terminal stays the transcript of record');
        one<HTMLTextAreaElement>('.xterm-helper-textarea', canvasElement).blur();
        await settleTerminal(canvasElement);
        await captureInRunner('[data-pane]', 'step-6-model-applied');
      });
    });
  },
};
