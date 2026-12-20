import { useState } from 'react';
import { expect, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import { Button, type ButtonSize, type ButtonVariant } from '../../../web/shared/src/components/Button';
import '../../../web/shared/src/styles.module.css';

const variants: ButtonVariant[] = ['primary', 'secondary', 'outline', 'ghost', 'danger'];
const sizes: ButtonSize[] = ['md', 'sm', 'xs'];

export default { title: 'Shared Components/Button' };

function Preview() {
  const [clicks, setClicks] = useState(0);
  return <main style={{ padding: 24, display: 'grid', gap: 12, justifyItems: 'start' }}>
    {sizes.map(size => <div key={size} style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
      {variants.map(variant => <Button key={variant} size={size} variant={variant}>{size} {variant}</Button>)}
      <Button size={size} disabled>disabled</Button>
    </div>)}
    <div className="form-actions"><Button className="fixture-action" title="Save changes" onClick={() => setClicks(clicks + 1)}>Form action</Button></div>
    <div className="history-actions"><Button variant="danger">History action</Button></div>
    <output aria-label="Action count" hidden>{clicks}</output>
  </main>;
}

export const Variants = {
  render: () => <Preview />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('button', { name: 'md primary' })).toBeEnabled();
    await expect(canvas.getAllByRole('button', { name: 'disabled' })).toHaveLength(3);
    await captureInRunner('main', 'shared-button-variants');
  },
};
