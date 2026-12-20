// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { ImageHistoryPanel } from './ImageHistoryPanel';
import styles from './ImageHistoryPanel.module.css';
import { listHistory, loadImageUrl, loadThumbnailUrl } from './imageHistory';
import { LangProvider } from './i18n/i18n';

vi.mock('./imageHistory', () => ({
  listHistory: vi.fn(() => [{
    id: 'history-entry',
    prompt: 'A test image',
    params: { size: '1024x1024', quality: 'auto', output_format: 'png', n: 1 },
    imageCount: 1,
    format: 'png',
    createdAt: 1,
  }]),
  deleteEntry: vi.fn(),
  clearHistory: vi.fn(),
  loadImageUrl: vi.fn(async () => null),
  loadThumbnailUrl: vi.fn(async () => null),
}));

vi.mock('./historyCloudSync', () => ({
  imageCloudLoad: vi.fn(async () => 'offline'),
}));

class ImmediateIntersectionObserver {
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe(target: Element) {
    this.callback(
      [{ isIntersecting: true, target } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
  disconnect() {}
}

describe('ImageHistoryPanel thumbnail fallback', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.mocked(loadThumbnailUrl).mockReset();
  });

  it('loads a server thumbnail with a loading indicator instead of the full image', async () => {
    let finishLoad!: (url: string | null) => void;
    let reportProgress!: (loadedBytes: number, totalBytes: number) => void;
    vi.mocked(loadThumbnailUrl).mockImplementationOnce((_entryId, _index, onProgress) => {
      reportProgress = onProgress!;
      return new Promise((resolve) => { finishLoad = resolve; });
    });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined });
    vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver);
    const view = render(
      <LangProvider>
        <ImageHistoryPanel reloadKey={0} onReuse={vi.fn()} />
      </LangProvider>,
    );

    await waitFor(() => {
      expect(view.container.querySelector('[data-image-history-loading]')).toBeTruthy();
      expect(view.container.querySelector('.MuiLinearProgress-root')).toBeTruthy();
      expect(view.container.querySelector('.MuiLinearProgress-root')?.getAttribute('aria-valuenow'))
        .toBeNull();
      expect(view.container.querySelector('[data-image-history-missing]')?.firstElementChild?.className)
        .toBe(styles.loading);
    });
    expect(loadThumbnailUrl).toHaveBeenCalledWith('history-entry', 0, expect.any(Function));
    expect(loadImageUrl).not.toHaveBeenCalled();
    reportProgress(25, 100);
    await waitFor(() => {
      expect(view.container.querySelector('.MuiLinearProgress-root')?.getAttribute('aria-valuenow'))
        .toBe('25');
    });
    finishLoad('blob:small-thumbnail');
    await waitFor(() => {
      expect(view.container.querySelector('img')?.getAttribute('src')).toBe('blob:small-thumbnail');
    });
  });

  it('releases a visible thumbnail when its history panel unmounts', async () => {
    vi.mocked(loadThumbnailUrl).mockResolvedValue('blob:owned-thumbnail');
    const revoke = vi.fn();
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke });
    vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver);
    const view = render(<LangProvider><ImageHistoryPanel reloadKey={0} onReuse={vi.fn()} /></LangProvider>);
    await waitFor(() => expect(view.container.querySelector('img')?.getAttribute('src')).toBe('blob:owned-thumbnail'));
    expect(revoke).not.toHaveBeenCalledWith('blob:owned-thumbnail');
    view.unmount();
    expect(revoke).toHaveBeenCalledWith('blob:owned-thumbnail');
  });

  it('shows a clear missing-image marker instead of a tiny punctuation dot', async () => {
    vi.mocked(loadThumbnailUrl).mockResolvedValue(null);
    vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver);
    const view = render(
      <LangProvider>
        <ImageHistoryPanel reloadKey={0} onReuse={vi.fn()} />
      </LangProvider>,
    );

    await waitFor(() => {
      const missing = view.container.querySelector('[data-image-history-missing]');
      expect(missing?.textContent).toBe('!');
      expect(missing?.getAttribute('data-tooltip')).toBe('Image bytes unavailable');
    });
  });

  it('uses Resume and no collection toolbar', () => {
    localStorage.setItem('ai-proxy-hub.app.lang', 'zh');
    vi.mocked(loadThumbnailUrl).mockResolvedValue(null);
    vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver);
    const view = render(
      <LangProvider>
        <ImageHistoryPanel reloadKey={0} onReuse={vi.fn()} />
      </LangProvider>,
    );

    expect(view.getByRole('button', { name: '\u7ee7\u7eed' })).toBeTruthy();
    expect(view.queryByRole('button', { name: /clear all/i })).toBeNull();
    expect(view.container.querySelector('.history-header')).toBeNull();
  });

  it('downloads each image separately under one Download action', async () => {
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { names.push(this.download); });
    vi.mocked(listHistory).mockReturnValueOnce([{
      id: 'batch-entry', prompt: 'Batch', createdAt: 1, format: 'png', imageCount: 3,
      params: { size: 'auto', quality: 'auto', output_format: 'png', n: 3 },
    }]);
    vi.mocked(loadImageUrl).mockImplementation(async (_id, index) => `blob:original-${index}`);
    vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver);
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    const view = render(<LangProvider><ImageHistoryPanel reloadKey={0} onReuse={vi.fn()} /></LangProvider>);
    expect(view.queryByRole('button', { name: 'Download all' })).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(loadImageUrl).toHaveBeenCalledTimes(3));
    expect(names).toEqual(['Batch-1.png', 'Batch-2.png', 'Batch-3.png']);
  });

  it('fetches only the selected original, then pages on demand using thumbnails in the strip', async () => {
    vi.mocked(listHistory).mockReturnValueOnce([{
      id: 'batch-entry', prompt: 'Batch', createdAt: 1, format: 'png', imageCount: 3,
      params: { size: 'auto', quality: 'auto', output_format: 'png', n: 3 },
    }]);
    vi.mocked(loadThumbnailUrl).mockResolvedValue('blob:thumbnail');
    vi.mocked(loadImageUrl).mockResolvedValue('blob:original');
    vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver);
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    const view = render(<LangProvider><ImageHistoryPanel reloadKey={0} onReuse={vi.fn()} /></LangProvider>);
    await waitFor(() => expect(view.getAllByRole('button', { name: 'Click to preview' })).toHaveLength(3));
    fireEvent.click(view.getAllByRole('button', { name: 'Click to preview' })[1]!);
    await waitFor(() => expect(loadImageUrl).toHaveBeenCalledWith('batch-entry', 1));
    expect(loadImageUrl).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(view.getByRole('dialog').querySelectorAll('button img')).toHaveLength(3));
    expect([...view.getByRole('dialog').querySelectorAll('button img')]
      .every((img) => img.getAttribute('src') === 'blob:thumbnail')).toBe(true);
    fireEvent.click(view.getByRole('button', { name: 'Next image' }));
    await waitFor(() => expect(loadImageUrl).toHaveBeenCalledWith('batch-entry', 2));
    expect(loadImageUrl).toHaveBeenCalledTimes(2);
  });

  it('discards and revokes an original that finishes after the pager closes', async () => {
    vi.mocked(loadThumbnailUrl).mockResolvedValue('blob:thumbnail');
    let finishOriginal!: (url: string | null) => void;
    vi.mocked(loadImageUrl).mockImplementationOnce(() => new Promise((resolve) => {
      finishOriginal = resolve;
    }));
    vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver);
    const revoke = vi.fn();
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke });
    const view = render(<LangProvider><ImageHistoryPanel reloadKey={0} onReuse={vi.fn()} /></LangProvider>);
    await waitFor(() => expect(view.getByRole('button', { name: 'Click to preview' })).toBeTruthy());
    fireEvent.click(view.getByRole('button', { name: 'Click to preview' }));
    await waitFor(() => expect(loadImageUrl).toHaveBeenCalledTimes(1));
    fireEvent.click(view.getByRole('button', { name: 'Close' }));
    finishOriginal('blob:late-original');
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:late-original'));
    expect(view.queryByRole('dialog')).toBeNull();
  });
});
