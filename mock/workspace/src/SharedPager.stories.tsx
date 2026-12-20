import { useState } from 'react';
import { expect, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import { Pager } from '../../../web/shared/src/components/Pager';
import '../../../web/shared/src/styles.module.css';

export default { title: 'Shared Components/Pager' };

function Preview() {
  const [page, setPage] = useState(4);
  return <main style={{ padding: 24 }}>
    <div className="usage-panel-body" style={{ height: 90 }}>
      <div>Usage panel</div>
      <Pager current={page} pageCount={12} prevLabel="‹ Prev" nextLabel="Next ›" onGo={setPage} />
    </div>
    <Pager current={0} pageCount={3} prevLabel="‹ Prev" nextLabel="Next ›" onGo={() => {}} />
  </main>;
}

export const Variants = {
  render: () => <Preview />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getAllByRole('button', { name: /Next/ })).toHaveLength(2);
    await expect(canvas.getByText('Usage panel')).toBeVisible();
    await captureInRunner('main', 'shared-pager-variants');
  },
};
