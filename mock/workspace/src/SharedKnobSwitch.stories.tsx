import { useState } from 'react';
import { expect } from 'storybook/test';
import { captureInRunner } from './acceptance';
import { KnobSwitch, type KnobSwitchSide, type KnobSwitchSize } from '../../../web/shared/src/components/KnobSwitch';

export default { title: 'Shared Components/Knob Switch' };
function Example({ size, side, initial, disabled }: { size: KnobSwitchSize; side: KnobSwitchSide; initial: boolean; disabled: boolean }) {
  const [checked, setChecked] = useState(initial);
  return <KnobSwitch label={`${size}-${side}-${initial}-${disabled}`} size={size} checkedSide={side}
    checked={checked} onToggle={setChecked} disabled={disabled} icon="OFF" checkedIcon="ON" />;
}

/* The two hosts resolve the same tokens for this control, so one matrix of
   size x side x state x disabled is enough. */
export const Matrix = {
  render: () => <main style={{ padding: 20 }}><div style={{ height: 'auto', overflow: 'visible', display: 'grid', gap: 12 }}>
    {(['default', 'wide'] as const).flatMap(size => (['left', 'right'] as const).map(side =>
      <div key={`${size}-${side}`} style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
        {[false, true].flatMap(disabled => [false, true].map(initial =>
          <Example key={`${initial}-${disabled}`} {...{ size, side, initial, disabled }} />))}
      </div>))}
  </div></main>,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await expect(canvasElement.querySelectorAll('[data-knob-switch]')).toHaveLength(16);
    await captureInRunner('main', 'shared-knob-matrix');
  },
};
