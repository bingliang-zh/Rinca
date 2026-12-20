// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type ComfyUIAdminStatus } from '../api';
import { ApiKeyNameVisibilityProvider } from '../apiKeyNameVisibility';
import { ComfyUIOperations } from './ComfyUIOperations';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('ComfyUI operations unavailable state', () => {

  it('keeps durable jobs visible and scopes 502 errors to the model store', async () => {
    const emptySummary = {
      submitted: 0, completed: 0, failed: 0, cancelled: 0, timedOut: 0,
      successRate: null, durationP50Ms: null, durationP95Ms: null,
    };
    vi.spyOn(api, 'comfyuiStatus').mockResolvedValue({
      telemetry: { available: false, stale: false, sampledAt: null, data: null, error: 'telemetry_disabled' },
      service: {
        available: false, sampledAt: null, version: null, maintenance: false,
        error: 'comfyui_operations_unavailable',
      },
      jobs: { lifetime: emptySummary, last24h: emptySummary, last7d: emptySummary, preflight: emptySummary },
      queue: { running: [], pending: [] },
    } satisfies ComfyUIAdminStatus);
    vi.spyOn(api, 'comfyuiJobs').mockResolvedValue({
      jobs: [{
        jobId: 'persisted-job', apiKeyId: 'key-123', apiKeyName: 'Test key', promptId: null,
        status: 'failed', source: 'web', createdAt: 1,
      }],
      total: 1, limit: 25, offset: 0, hasMore: false,
    });
    vi.spyOn(api, 'comfyuiModels').mockRejectedValue(new Error('502 Bad Gateway'));
    vi.spyOn(api, 'comfyuiModelDownloads').mockRejectedValue(new Error('502 Bad Gateway'));

    render(
      <ApiKeyNameVisibilityProvider>
        <ComfyUIOperations />
      </ApiKeyNameVisibilityProvider>,
    );

    expect(await screen.findByText('Unavailable')).toBeTruthy();
    expect(await screen.findByText('Test key')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Model store' }));
    expect(await screen.findByText('Model store unavailable while the ComfyUI host is offline.')).toBeTruthy();
    await waitFor(() => expect(document.querySelector('.error-box')).toBeNull());
    expect(screen.queryByText(/502 Bad Gateway/)).toBeNull();
  });
});


it('loads job detail only on demand, switches tabs without losing form state, and restores focus', async () => {
  vi.spyOn(api, 'comfyuiStatus').mockRejectedValue(new Error('offline'));
  vi.spyOn(api, 'comfyuiJobs').mockResolvedValue({ jobs: [{ jobId: 'pending-job', apiKeyId: 'owner', apiKeyName: 'Owner', promptId: null, status: 'queued', source: 'native', createdAt: 1 }], total: 1, limit: 25, offset: 0, hasMore: false });
  vi.spyOn(api, 'comfyuiModels').mockResolvedValue({ models: [] });
  vi.spyOn(api, 'comfyuiModelDownloads').mockResolvedValue({ downloads: [] });
  const detail = vi.spyOn(api, 'comfyuiJobDetail').mockResolvedValue({ jobId: 'pending-job', apiKeyId: 'owner', apiKeyName: 'Owner', promptId: null, status: 'queued', source: 'native', createdAt: 1, payloadState: 'available', workflow: { '1': { class_type: 'Sampler', inputs: { seed: 42 } } }, outputs: [], snapshot: { prompt: {} } });
  render(<ApiKeyNameVisibilityProvider><ComfyUIOperations /></ApiKeyNameVisibilityProvider>);
  const button = await screen.findByRole('button', { name: 'Detail' });
  expect(detail).not.toHaveBeenCalled();
  expect(screen.queryByText(/Shared runtime:/)).toBeNull();
  button.focus();
  fireEvent.click(button);
  expect(await screen.findByText('Node 1 · Sampler')).toBeTruthy();
  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(button);
  fireEvent.click(screen.getByRole('tab', { name: 'Model store' }));
  const filename = screen.getByPlaceholderText('sdxl/model.safetensors');
  fireEvent.change(filename, { target: { value: 'draft.safetensors' } });
  fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
  expect(screen.queryByPlaceholderText('sdxl/model.safetensors')).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: 'Model store' }));
  expect((screen.getByPlaceholderText('sdxl/model.safetensors') as HTMLInputElement).value).toBe('draft.safetensors');
});

function mockPage() {
  vi.spyOn(api, 'comfyuiStatus').mockRejectedValue(new Error('offline'));
  vi.spyOn(api, 'comfyuiModels').mockResolvedValue({ models: [] });
  vi.spyOn(api, 'comfyuiModelDownloads').mockResolvedValue({ downloads: [] });
  const jobs = ['queued', 'completed'].map((status, index) => ({ jobId: `job-${index}`, apiKeyId: 'safe-owner-id', apiKeyName: 'Private owner name', promptId: index ? 'upstream-prompt' : null, status, source: 'native', createdAt: 1 }));
  vi.spyOn(api, 'comfyuiJobs').mockResolvedValue({ jobs, total: 26, limit: 25, offset: 0, hasMore: true });
  return jobs;
}

it('leaves the idle model store unpolled and follows the Model store tab', async () => {
  vi.useFakeTimers();
  mockPage();
  render(<ApiKeyNameVisibilityProvider><ComfyUIOperations /></ApiKeyNameVisibilityProvider>);
  await vi.waitFor(() => expect(api.comfyuiJobs).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(vi.mocked(api.comfyuiJobs).mock.calls.length).toBeGreaterThanOrEqual(4);
  expect(api.comfyuiModels).not.toHaveBeenCalled();

  await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Model store' })); });
  await vi.waitFor(() => expect(api.comfyuiModels).toHaveBeenCalledTimes(1));
  vi.useRealTimers();
});

it('ignores stale responses after close or switching jobs, and contains request errors in the modal', async () => {
  const jobs = mockPage();
  let resolveFirst!: (value: Awaited<ReturnType<typeof api.comfyuiJobDetail>>) => void;
  let resolveSecond!: (value: Awaited<ReturnType<typeof api.comfyuiJobDetail>>) => void;
  vi.spyOn(api, 'comfyuiJobDetail')
    .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
    .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }))
    .mockRejectedValueOnce(new Error('ComfyUI job not found'));
  render(<ApiKeyNameVisibilityProvider><ComfyUIOperations /></ApiKeyNameVisibilityProvider>);
  const buttons = await screen.findAllByRole('button', { name: 'Detail' });
  fireEvent.click(buttons[0]);
  expect(screen.getByRole('status').textContent).toBe('Loading job detail…');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fireEvent.click(buttons[1]);
  resolveFirst({ ...jobs[0], payloadState: 'available', workflow: {}, outputs: [], snapshot: {} });
  await waitFor(() => expect(screen.queryByText('job-0')).toBeNull());
  resolveSecond({ ...jobs[1], payloadState: 'unavailable', workflow: null, outputs: [], snapshot: null });
  expect(await screen.findByText('upstream-prompt')).toBeTruthy();
  expect(screen.getByText('Recorded workflow parameters are unavailable for this job.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fireEvent.click(buttons[0]);
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'ComfyUI job not found');
  expect(screen.getByText('Current and recent jobs')).toBeTruthy();
});

it('preserves the jobs page across tabs and masks owner names in metadata and sanitized JSON', async () => {
  const jobs = mockPage();
  vi.spyOn(api, 'comfyuiJobDetail').mockResolvedValue({ ...jobs[1], payloadState: 'available', workflow: {}, outputs: [], snapshot: {} });
  localStorage.setItem('ai-proxy-hub.admin.api-key-names-visible', 'false');
  try {
    render(<ApiKeyNameVisibilityProvider><ComfyUIOperations /></ApiKeyNameVisibilityProvider>);
    await screen.findAllByRole('button', { name: 'Detail' });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(api.comfyuiJobs).toHaveBeenLastCalledWith(25, 25));
    fireEvent.click(screen.getByRole('tab', { name: 'Model store' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    expect(screen.getByText(/Page 2 of 2/)).toBeTruthy();
    const trigger = screen.getAllByRole('button', { name: 'Detail' })[1];
    trigger.focus();
    fireEvent.click(trigger);
    await screen.findByText('upstream-prompt');
    expect(screen.getByRole('dialog').textContent).not.toContain('Private owner name');
    expect(screen.getByRole('dialog').textContent).toContain('safe-owner-id');
    const close = screen.getByRole('button', { name: 'Close' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement?.tagName).toBe('SUMMARY');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.activeElement).toBe(trigger);
  } finally {
    localStorage.removeItem('ai-proxy-hub.admin.api-key-names-visible');
  }
});

it('never labels another page of jobs as the current page or accepts its late response', async () => {
  const jobs = mockPage();
  let resolveLate!: (value: Awaited<ReturnType<typeof api.comfyuiJobs>>) => void;
  vi.mocked(api.comfyuiJobs)
    .mockResolvedValueOnce({ jobs, total: 26, limit: 25, offset: 0, hasMore: true })
    .mockImplementationOnce(() => new Promise(resolve => { resolveLate = resolve; }))
    .mockResolvedValue({ jobs, total: 26, limit: 25, offset: 0, hasMore: true });
  render(<ApiKeyNameVisibilityProvider><ComfyUIOperations /></ApiKeyNameVisibilityProvider>);
  await screen.findAllByRole('button', { name: 'Detail' });
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await waitFor(() => expect(api.comfyuiJobs).toHaveBeenLastCalledWith(25, 25));
  expect(screen.queryAllByRole('button', { name: 'Detail' })).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
  await screen.findAllByRole('button', { name: 'Detail' });
  resolveLate({ jobs: [{ ...jobs[0], apiKeyName: 'Late wrong page' }], total: 26, limit: 25, offset: 25, hasMore: false });
  await waitFor(() => expect(screen.queryByText('Late wrong page')).toBeNull());
  expect(screen.getByText(/Page 1 of 2/)).toBeTruthy();
});
