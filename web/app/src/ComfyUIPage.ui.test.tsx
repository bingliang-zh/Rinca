// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import modelStoreStyles from '../../shared/src/components/ComfyUIModelStore.module.css';

const apiMocks = vi.hoisted(() => ({
  listComfyUIModels: vi.fn(),
  listComfyUIModelDownloads: vi.fn(),
  modelsManage: true,
}));

vi.mock('./api', () => ({
  createComfyUINativeSession: vi.fn(),
  cancelComfyUIModelDownload: vi.fn(),
  deleteComfyUIModel: vi.fn(),
  downloadComfyUIModel: vi.fn(),
  listComfyUIModels: apiMocks.listComfyUIModels,
  listComfyUIModelDownloads: apiMocks.listComfyUIModelDownloads,
}));

vi.mock('./config', () => ({
  useConfig: () => ({
    comfyui: { enabled: true, capabilities: { modelsManage: apiMocks.modelsManage } },
  }),
}));

vi.mock('./i18n/i18n', () => ({
  useT: () => (key: string) => ({
    'comfyui.models.title': 'Shared model store',
    'comfyui.models.empty': 'No managed model files found',
    'comfyui.models.download': 'Download',
    'comfyui.models.downloading': 'Downloading',
    'comfyui.models.refresh': 'Refresh',
  }[key] ?? key),
}));

import { ComfyUIPage } from './ComfyUIPage';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  apiMocks.modelsManage = true;
});

it('shows the 502 error instead of an empty inventory and re-enables downloads after refresh recovers', async () => {
  apiMocks.listComfyUIModels
    .mockRejectedValueOnce(new Error('example.invalid | 502: Bad gateway (HTTP 502)'))
    .mockResolvedValueOnce([]);
  apiMocks.listComfyUIModelDownloads.mockResolvedValue([]);

  render(<ComfyUIPage token="test-token" />);

  const downloadButton = await screen.findByRole('button', { name: 'Download' });
  expect(await screen.findByText('example.invalid | 502: Bad gateway (HTTP 502)')).toBeTruthy();
  expect(screen.queryByText('No managed model files found')).toBeNull();
  expect((downloadButton as HTMLButtonElement).disabled).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

  await waitFor(() => expect(screen.getByText('No managed model files found')).toBeTruthy());
  expect((screen.getByRole('button', { name: 'Download' }) as HTMLButtonElement).disabled).toBe(false);
});


it('keeps the unavailable model store in the shared styled surface', () => {
  apiMocks.modelsManage = false;
  render(<ComfyUIPage token="test-token" />);
  const message = screen.getByText('comfyui.models.unavailable');
  expect(message.classList.contains(modelStoreStyles.empty)).toBe(true);
  expect(message.closest('section')?.classList.contains(modelStoreStyles.root)).toBe(true);
});
