import { expect, waitFor, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import '../../../web/admin/src/index.module.css';
import { ApiKeyNameVisibilityProvider } from '../../../web/admin/src/apiKeyNameVisibility';
import { UsageCatalog } from '../../../web/admin/src/pages/UsageCatalog';
import { UsageFetchFixtures } from './UsageFixtures';

export default { title: 'Admin/Usage/Real Page' };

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
  render: () => <UsageFetchFixtures><ApiKeyNameVisibilityProvider><UsageCatalog /></ApiKeyNameVisibilityProvider></UsageFetchFixtures>,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole('heading', { name: 'LLM usage' })).toBeVisible();
    await expect(await canvas.findByRole('cell', { name: 'gpt-5.5' })).toBeVisible();
    await captureInRunner('[data-page-body]', 'admin-usage-llm');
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
    await captureEstimatedHelp(canvasElement, 0, 'admin-usage-estimated-prefill');
    await captureEstimatedHelp(canvasElement, 1, 'admin-usage-estimated-decode');
  },
};

/* Decode burst-sample switch (spec 30): burst-flagged points are hidden by
   default and the y scale derives only from the shown points; flipping the
   switch reveals the hollow burst dots and re-derives a larger scale. */
const W = 1_700_000_000_000;
const burstPoints = [
  { ts: W * 0.18, model: 'gpt-5.5', ttft: 0.3, prefill: 500, decode: 24, e2e: 2.1 },
  { ts: W * 0.36, model: 'gpt-5.5', ttft: 0.25, prefill: 620, decode: 31, e2e: 2.4 },
  { ts: W * 0.54, model: 'gpt-5.5', ttft: 0.4, prefill: 480, decode: 1800, e2e: 1.1, burst: true },
  { ts: W * 0.72, model: 'gpt-5.5', ttft: 0.35, prefill: 540, decode: 27, e2e: 2.2 },
];

export const LlmDecodeBurst = {
  render: () => (
    <UsageFetchFixtures perfPoints={burstPoints}>
      <ApiKeyNameVisibilityProvider><UsageCatalog /></ApiKeyNameVisibilityProvider>
    </UsageFetchFixtures>
  ),
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole('cell', { name: 'gpt-5.5' })).toBeVisible();
    const grid = await waitFor(() => {
      const el = canvasElement.querySelector<HTMLElement>('.usage-perf-grid');
      if (!el) throw new Error('perf grid not mounted');
      return el;
    });
    const panel = grid.querySelectorAll('.usage-perf-panel')[1] as HTMLElement;
    const toggle = within(panel).getByRole('switch', { name: 'Show burst samples' });
    // Default off: the burst dot stays out of the plot.
    await expect(toggle).not.toBeChecked();
    await captureInRunner(panel, 'admin-usage-decode-burst-off');
    toggle.click();
    await expect(toggle).toBeChecked();
    // Burst samples visible and the scale re-derived around them.
    await captureInRunner(panel, 'admin-usage-decode-burst-on');
  },
};
