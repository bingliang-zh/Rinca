import { expect, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import { Button } from '../../../web/shared/src/components/Button';
import { HistoryItem, HistoryPanel } from '../../../web/app/src/HistoryPanel';
import historyText from '../../../web/app/src/HistoryTypography.module.css';

export default { title: 'App/History' };

function Preview({ empty }: { empty: boolean }) {
  return <main style={{ padding: 16, height: 320 }}>
    <HistoryPanel count={empty ? 0 : 2} emptyText="No history">
      {[1, 2].map(index => <HistoryItem key={index}
        leading={index === 2 ? <div aria-label="Image thumbnail placeholder" role="img" style={{ width: 56, height: 56, flex: 'none', background: 'var(--panel-hi)', border: '1px solid var(--border)', boxSizing: 'border-box' }} /> : undefined}
        body={<><div className={`${historyText.title} ${historyText.editable}`}>History entry with a long title to exercise wrapping and truncation {index}</div>
          <div className={historyText.meta}>MODEL · 12 / 24</div></>}
        actions={<><Button size="sm" variant="outline">Resume</Button>
          <Button size="sm" variant="danger">Delete</Button></>} />)}
    </HistoryPanel>
  </main>;
}

export const Items = { render: () => <Preview empty={false} />,
  tags: ['test'], play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await expect(canvasElement.querySelectorAll('[data-history-item]')).toHaveLength(2);
    await captureInRunner('[data-history-panel]', 'app-history-items');
  } };
export const Empty = { render: () => <Preview empty />,
  tags: ['test'], play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await expect(within(canvasElement).getByText('No history')).toBeVisible();
    await captureInRunner('[data-history-panel]', 'app-history-empty');
  } };
