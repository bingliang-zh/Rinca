import { ChartTipLayer } from '../../../web/shared/src/components/ChartTip';
import { expect, within } from 'storybook/test';
import { captureInRunner } from './acceptance';

export default { title: 'Shared Components/Chart Tip' };
export const Visible = {
  render: () => <ChartTipLayer tip={{ x: 80, y: 90, lines: ['Model: example', '12 requests · $0.04'] }} />,
  tags: ['test'],
  play: async () => {
    await expect(within(document.body).getByRole('tooltip')).toHaveTextContent('Model: example');
    await captureInRunner('[role="tooltip"]', 'chart-tip-visible');
  },
};
