import { expect, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import { PricingPage } from '../../../web/app/src/PricingPage';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import { PricingFetchFixtures } from './PricingFixtures';

export default { title: 'App/Pricing/Real Page' };

export const Llm = {
  render: () => <PricingFetchFixtures><LangProvider><PricingPage token="pixel-fixture" /></LangProvider></PricingFetchFixtures>,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('tab', { name: 'LLM' })).toHaveAttribute('aria-selected', 'true');
    // Exact-match table: the served deployment ids are present and the old
    // family rows (qwen3.8 without a variant suffix) are gone.
    await expect(await canvas.findByRole('cell', { name: /qwen3\.8-flash-next/ })).toBeVisible();
    await expect(canvas.queryByRole('cell', { name: /^qwen3\.8$/ })).toBeNull();
    await captureInRunner('[data-page-body]', 'app-pricing-llm');
  },
};
