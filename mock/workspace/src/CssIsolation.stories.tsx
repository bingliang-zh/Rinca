import { expect } from 'storybook/test';
import { captureInRunner } from './acceptance';
import first from './css-isolation/first.module.css';
import second from './css-isolation/second.module.css';

export default { title: 'Shared Components/CSS Module Isolation' };
export const IndependentClasses = {
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const first = canvasElement.querySelector('[data-isolation="first"]');
    const second = canvasElement.querySelector('[data-isolation="second"]');
    await expect(first).toHaveTextContent('First');
    await expect(second).toHaveTextContent('Second');
    await expect(first?.className).not.toBe(second?.className);
    await captureInRunner('[data-isolation="first"]', 'css-isolation-first');
  },
  render: () => <div><span className={first.box} data-isolation="first">First</span>
    <span className={second.box} data-isolation="second">Second</span></div>,
};
