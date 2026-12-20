import { expect, waitFor, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import { MemoryRouter } from 'react-router-dom';
import { UsagePage } from '../../../web/app/src/UsagePage';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import { UsageFetchFixtures } from './UsageFixtures';

export default { title: 'App/Usage/Real Page' };

/* Focusing the estimated-rate panel's info button is how the tooltip is
   opened deterministically (:focus-within reveals it without a real
   pointer); the capture keeps the tooltip painted into the panel. */
async function captureEstimatedHelp(canvasElement: HTMLElement, panelIndex: number, name: string) {
  const grid = await waitFor(() => {
    const el = canvasElement.querySelector<HTMLElement>('.usage-perf-grid');
    if (!el) throw new Error('perf grid not mounted');
    return el;
  });
  const panel = grid.querySelectorAll('.usage-perf-panel')[panelIndex] as HTMLElement;
  const help = within(panel).getByRole('button', { name: / info$/ });
  help.focus();
  await within(panel).findByRole('tooltip');
  await captureInRunner(panel, name, true);
  help.blur();
}

export const Llm = {
  render: () => <UsageFetchFixtures><LangProvider><MemoryRouter initialEntries={['/usage/llm']}><UsagePage token="pixel-fixture" /></MemoryRouter></LangProvider></UsageFetchFixtures>,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('tab', { name: 'LLM' })).toHaveAttribute('aria-selected', 'true');
    await expect(await canvas.findByRole('cell', { name: 'gpt-5.5' })).toBeVisible();
    await captureInRunner('[data-page-body]', 'app-usage-llm');
  },
};

/* Estimated-rate panels (prefill index 0, decode index 1): panel title
   carries the (estimated) suffix and the info tooltip explains why the
   rate is inferred from proxy stream timing. */
export const LlmEstimatedHelp = {
  render: Llm.render,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole('cell', { name: 'gpt-5.5' })).toBeVisible();
    await captureEstimatedHelp(canvasElement, 0, 'app-usage-estimated-prefill');
    await captureEstimatedHelp(canvasElement, 1, 'app-usage-estimated-decode');
  },
};
