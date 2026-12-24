import { expect, within } from 'storybook/test';
import { capturePage, shot } from './acceptance';
import { Modal } from '../../../web/shared/src/components/Modal';
import { Button } from '../../../web/shared/src/components/Button';

export default { title: 'Shared Components/Modal' };
const noop = () => {};

/* One capture covers the shared modal chrome: title, body slot, and the two
   action buttons. The admin list variants reuse this same chrome and are
   covered by the real admin pages. */
export const Basic = {
  render: () => <Modal open onClose={noop} title="Example settings"
    actions={<><Button onClick={noop}>Cancel</Button><Button onClick={noop}>Save</Button></>}>
    <p>Configure this item.</p>
    <input aria-label="Name" defaultValue="Example" />
  </Modal>,
  tags: ['test'],
  play: async () => {
    const modal = within(document.body).getByRole('dialog');
    await expect(within(modal).getByText('Example settings')).toBeVisible();
    await expect(within(modal).getByRole('textbox', { name: 'Name' })).toHaveValue('Example');
    await expect(within(modal).getByRole('button', { name: 'Save' })).toBeVisible();
    if ((globalThis as Record<string, unknown>).__vitest_worker__) await shot('[data-modal]', 'shared-modal-basic');
    await capturePage('viewport');
  },
};
