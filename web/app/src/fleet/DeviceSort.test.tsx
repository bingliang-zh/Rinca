// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as baseRender } from '@testing-library/react';
import { LangProvider } from '../i18n/i18n';
import { DeviceSort, deviceOrderTarget, useSortableDevice } from './DeviceSort';

const render = ui => baseRender(ui, { wrapper: LangProvider });

const devices = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
function Row({ id, disabled }) {
  const sort = useSortableDevice(id, disabled);
  return <div ref={sort.rowRef} {...sort.rowProps}><button ref={sort.handleRef} type="button" disabled={disabled} {...sort.handleProps}>{id}</button></div>;
}
class TestPointerEvent extends MouseEvent {
  constructor(type, init = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
    this.isPrimary = init.isPrimary ?? false;
  }
}
beforeEach(() => {
  Object.defineProperty(window, 'PointerEvent', { configurable: true, value: TestPointerEvent });
});

afterEach(cleanup);
it('raises the live dragged row without changing its layout', async () => {
  const move = vi.fn();
  const ui = render(<DeviceSort devices={devices} order={{ ready: true, move }}>
    {devices.map(device => <Row key={device.id} id={device.id} />)}
  </DeviceSort>);
  const handle = ui.getByRole('button', { name: 'Reorder a' });
  fireEvent.pointerDown(handle, { button: 0, pointerId: 1, isPrimary: true, clientX: 0, clientY: 0 });
  fireEvent.pointerMove(document, { pointerId: 1, buttons: 1, clientX: 0, clientY: 12 });
  await act(async () => {});
  const row = ui.container.querySelector('[data-device-id]') as HTMLElement;
  expect(row.style.zIndex).toBe('1');
  expect(row.style.position).toBe('relative');
  expect(row.style.opacity).toBe('0.55');
  fireEvent.pointerUp(document, { pointerId: 1, buttons: 1 });
  await act(async () => {});
});

it('maps a forward drop to the target and after insertion', () => {
  expect(deviceOrderTarget(devices, 'b', 'c')).toEqual({ id: 'c', after: true });
  expect(deviceOrderTarget(devices, 'c', 'a')).toEqual({ id: 'a', after: false });
});
it('moves a same-row drop to the neighbour in the dragged direction', () => {
  expect(deviceOrderTarget(devices, 'b', 'b', 12)).toEqual({ id: 'c', after: true });
  expect(deviceOrderTarget(devices, 'b', 'b', -12)).toEqual({ id: 'a', after: false });
  expect(deviceOrderTarget(devices, 'a', 'a', -12)).toBeNull();
  expect(deviceOrderTarget(devices, 'a', 'a')).toBeNull();
});
it('registers sortable handles and disables them until order is ready', () => {
  const move = vi.fn();
  const ui = render(<DeviceSort devices={devices} order={{ ready: false, move }}>
    {devices.map(device => <Row key={device.id} id={device.id} disabled />)}
  </DeviceSort>);
  expect(ui.getAllByRole('button').every(button => button.disabled)).toBe(true);
});
