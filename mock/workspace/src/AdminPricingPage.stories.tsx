import { expect, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import '../../../web/admin/src/index.module.css';
import { PricingCatalog } from '../../../web/admin/src/pages/PricingCatalog';
import { PricingFetchFixtures } from './PricingFixtures';

export default { title: 'Admin/Pricing/Real Page' };

export const Llm = {
  render: () => <PricingFetchFixtures><PricingCatalog /></PricingFetchFixtures>,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole('heading', { name: 'LLM token pricing' })).toBeVisible();
    // The admin page renders the same exact-match catalog as the App page.
    await expect(await canvas.findByRole('cell', { name: /qwen3\.8-flash-next/ })).toBeVisible();
    await expect(canvas.queryByRole('cell', { name: /^qwen3\.8$/ })).toBeNull();
    await captureInRunner('[data-page-body]', 'admin-pricing-llm');
  },
};
