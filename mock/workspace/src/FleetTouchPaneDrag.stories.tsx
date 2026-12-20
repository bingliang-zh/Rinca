import { expect, waitFor } from 'storybook/test';
import WorkspacePreview from './WorkspacePreview';
import { all, captureInRunner, frame, one } from './acceptance';

/* Spec: moving a leaf pane on iPad. iOS and iPadOS never deliver HTML5 drag
   events for finger input, so the header grip runs a pointer-event drag for
   touch. This story drags the shipped grip with pointer events and checks the
   move lands through the real tree, divider and tab wiring. */

const dragGrip = async (grip: Element, from: { x: number; y: number }, to: { x: number; y: number }) => {
  const pointer = (type: string, x: number, y: number) => grip.dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, composed: true, pointerId: 1, pointerType: 'touch',
    isPrimary: true, button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1,
    clientX: Math.round(x), clientY: Math.round(y),
  }));
  pointer('pointerdown', from.x, from.y);
  const steps = 4;
  for (let step = 1; step <= steps; step++) {
    pointer('pointermove', from.x + (to.x - from.x) * (step / steps), from.y + (to.y - from.y) * (step / steps));
    await frame();
  }
  pointer('pointerup', to.x, to.y);
  await frame();
};

const centre = (element: Element) => {
  const box = element.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
};

const paneOrder = () => [...document.querySelectorAll('section[data-pane]')].map(node => (node.getAttribute('aria-label') ?? '').toLowerCase());

export default {
  title: 'App/Fleet/Touch Pane Drag',
  render: () => <WorkspacePreview flow width={1000} height={560} sessionCount={0} lang="en" />,
};

export const GripDragMovesPane = {
  tags: ['test'],
  play: async ({ canvasElement, step }: { canvasElement: HTMLElement; step: (label: string, run: () => Promise<void>) => Promise<void> }) => {
    await waitFor(() => expect(all('section[data-pane]', canvasElement).length).toBe(2));
    const panes = () => all('section[data-pane]', canvasElement);
    const gripOf = (pane: Element) => one<HTMLElement>('[data-pane-header] span[draggable="true"]', pane);
    await step('a finger drag on the grip shows the same drop preview as a mouse drag', async () => {
      const [left, right] = panes();
      const source = { x: (left.getBoundingClientRect().left + right.getBoundingClientRect().right) / 2, y: 120 };
      const grip = gripOf(right);
      grip.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, cancelable: true, composed: true, pointerId: 1, pointerType: 'touch',
        isPrimary: true, button: 0, buttons: 1, clientX: source.x, clientY: source.y,
      }));
      grip.dispatchEvent(new PointerEvent('pointermove', {
        bubbles: true, cancelable: true, composed: true, pointerId: 1, pointerType: 'touch',
        isPrimary: true, button: -1, buttons: 1, clientX: Math.round(source.x - 200), clientY: source.y,
      }));
      await frame();
      await waitFor(() => one('[data-drop-preview]', canvasElement));
      await captureInRunner('.ws', 'touch-drag-drop-preview');
      grip.dispatchEvent(new PointerEvent('pointercancel', {
        bubbles: true, cancelable: true, composed: true, pointerId: 1, pointerType: 'touch',
        isPrimary: true, button: 0, buttons: 0,
      }));
      await frame();
      expect(canvasElement.querySelector('[data-drop-preview]')).toBeNull();
    });
    await step('releasing over the other pane moves it to the left', async () => {
      const before = paneOrder();
      await dragGrip(gripOf(panes()[1]), centre(panes()[1]), { ...centre(panes()[0]), x: panes()[0].getBoundingClientRect().left + 30 });
      await waitFor(() => {
        const after = paneOrder();
        expect(after[1]).toBe(before[0]);
        expect(after.length).toBe(2);
      });
      await captureInRunner('.ws', 'touch-drag-moved-pane');
    });
  },
};
