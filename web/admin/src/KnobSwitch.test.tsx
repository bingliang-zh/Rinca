// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { KnobSwitch } from '@hub/shared';

function Harness({ initial, onToggle, disabled = false }: {
  initial: boolean; onToggle: (next: boolean) => void; disabled?: boolean;
}) {
  const [checked, setChecked] = useState(initial);
  return <KnobSwitch checked={checked} onToggle={next => { setChecked(next); onToggle(next); }}
    label="Test switch" icon="OFF" checkedIcon="ON" checkedSide="right" disabled={disabled} />;
}

function renderSwitch(initial: boolean, disabled = false) {
  const onToggle = vi.fn();
  const view = render(<Harness initial={initial} onToggle={onToggle} disabled={disabled} />);
  const input = view.getByLabelText('Test switch') as HTMLInputElement;
  const root = input.closest('.MuiSwitch-root')!;
  return { input, onToggle, face: input.closest('.MuiSwitch-switchBase')!,
    track: root.querySelector('.MuiSwitch-track')! };
}

afterEach(() => cleanup());

describe('KnobSwitch trigger paths (DESIGN §4)', () => {
  it('toggles exactly once on the delegated track path', () => {
    const s = renderSwitch(false);
    fireEvent.click(s.track);
    expect(s.onToggle).toHaveBeenCalledExactlyOnceWith(true);
    expect(s.input.checked).toBe(true);
  });

  it('ignores the face in the delegated handler and toggles only through the input', () => {
    const s = renderSwitch(true);
    fireEvent.click(s.face);
    expect(s.onToggle).not.toHaveBeenCalled();
    fireEvent.click(s.input);
    expect(s.onToggle).toHaveBeenCalledExactlyOnceWith(false);
    expect(s.input.checked).toBe(false);
  });

  it('disables both track delegation and native checkbox activation', () => {
    const s = renderSwitch(true, true);
    fireEvent.click(s.track);
    fireEvent.click(s.face);
    expect(s.onToggle).not.toHaveBeenCalled();
    expect(s.input.disabled).toBe(true);
    expect(s.face.classList.contains('Mui-disabled')).toBe(true);
  });
});
