// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { DeviceOrderProvider, orderDevices, moveDevice, useDeviceOrder } from './DeviceOrder';
import { getJSON, putJSON } from './api';
vi.mock('./api', () => ({ layoutUrl: name => name, getJSON: vi.fn(), putJSON: vi.fn() }));
const devices = [{ id: 'managed' }, { id: 'a' }, { id: 'b' }];
afterEach(() => { cleanup(); vi.resetAllMocks(); });
it('normalizes saved IDs, appends new devices and ignores invalid moves', () => {
  expect(orderDevices(devices, ['b', 'gone', 'b', 'a']).map(d => d.id)).toEqual(['b', 'a', 'managed']);
  expect(moveDevice(devices, 'b', 'managed', false)).toEqual(['b', 'managed', 'a']);
  expect(moveDevice(devices, 'b', 'gone', true)).toBeNull();
  expect(moveDevice(devices, 'a', 'a', true)).toBeNull();
});
it('shares order across consumers and restores it after remount from the saved document', async () => {
  let document = { ids: ['b', 'a'] }, stores = [];
  getJSON.mockImplementation(async () => document);
  putJSON.mockImplementation(async (_, value) => { document = value; });
  function Consumer() { stores.push(useDeviceOrder()); return null; }
  const mount = () => render(<DeviceOrderProvider><Consumer /><Consumer /></DeviceOrderProvider>);
  let ui = mount();
  await waitFor(() => expect(stores.at(-1).ready).toBe(true));
  act(() => stores.at(-1).move(devices, 'a', 'b', false));
  expect(stores.slice(-2).map(store => store.ids)).toEqual([['a', 'b', 'managed'], ['a', 'b', 'managed']]);
  await waitFor(() => expect(document.ids).toEqual(['a', 'b', 'managed']));
  ui.unmount(); stores = []; ui = mount();
  await waitFor(() => expect(stores.at(-1).ids).toEqual(document.ids));
  expect(getJSON).toHaveBeenCalledTimes(2);
});
it('blocks writes after a failed load and retains local order on save failure for retry', async () => {
  let store;
  getJSON.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValue({ ids: [] });
  putJSON.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValue(undefined);
  function Consumer() { store = useDeviceOrder(); return null; }
  render(<DeviceOrderProvider><Consumer /></DeviceOrderProvider>);
  await waitFor(() => expect(store.error).toBeTruthy());
  act(() => store.move(devices, 'b', 'managed', false));
  expect(store.ready).toBe(false); expect(putJSON).not.toHaveBeenCalled();
  act(() => store.retry());
  await waitFor(() => expect(store.ready).toBe(true));
  act(() => store.move(devices, 'b', 'managed', false));
  await waitFor(() => expect(putJSON).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(store.error).toBeTruthy());
  expect(store.ids).toEqual(['b', 'managed', 'a']);
  act(() => store.retry());
  await waitFor(() => expect(store.error).toBeNull());
  expect(putJSON).toHaveBeenCalledTimes(2);
});
