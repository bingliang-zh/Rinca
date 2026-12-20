// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ComfyUIModelStore, type ComfyUIModelStoreLabels } from '@hub/shared';

afterEach(cleanup);

it('does not present an inventory read failure as an empty store or permit a new download', () => {
  const onDownload = vi.fn();
  const labels = {
    title: 'Shared model store',
    description: 'Shared models',
    refresh: 'Refresh',
    loading: 'Loading',
    category: 'Category',
    filename: 'Filename',
    url: 'URL',
    categoryPlaceholder: 'checkpoints',
    filenamePlaceholder: 'model.safetensors',
    urlPlaceholder: 'https://example.test/model',
    download: 'Download',
    downloading: 'Downloading',
    cancel: 'Cancel',
    cancelling: 'Cancelling',
    delete: 'Delete',
    empty: 'No managed model files found',
    status: {} as ComfyUIModelStoreLabels['status'],
    unknownTotal: (value: string) => value,
    bytes: (value: string) => value,
    percent: (value: number) => value,
  };
  render(<ComfyUIModelStore
    labels={labels} models={[]} downloads={[]} modelCategory="checkpoints"
    modelFilename="model.safetensors" modelUrl="https://example.test/model"
    inventoryUnavailable error="Could not load shared model store"
    onModelCategoryChange={vi.fn()} onModelFilenameChange={vi.fn()}
    onModelUrlChange={vi.fn()} onDownload={onDownload}
  />);
  expect(screen.getByText('Could not load shared model store')).toBeTruthy();
  expect(screen.queryByText('No managed model files found')).toBeNull();
  const download = screen.getByRole('button', { name: 'Download' }) as HTMLButtonElement;
  expect(download.disabled).toBe(true);
  fireEvent.click(download);
  expect(onDownload).not.toHaveBeenCalled();
});
