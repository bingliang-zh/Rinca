import { useState } from 'react';
import { expect, userEvent, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import { AppearanceToggle } from '../../../web/admin/src/AppearanceSwitch';
import '../../../web/admin/src/index.module.css';

export default { title: 'Admin/Appearance Switch' };
function Preview() {
  const [dark, setDark] = useState(true);
  return <main style={{ padding: 20 }}><AppearanceToggle isDark={dark} onChange={() => setDark(!dark)} label="Appearance" /></main>;
}
export const Default = { render: () => <Preview />,
  tags: ['test'], play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const toggle = within(canvasElement).getByRole('switch', { name: 'Appearance' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(toggle);
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await userEvent.click(toggle);
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await userEvent.unhover(toggle);
    toggle.blur();
    await captureInRunner('.appearance-toggle', 'admin-appearance-switch');
  } };
