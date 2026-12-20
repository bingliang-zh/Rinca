// @ts-expect-error Vitest runs this source-level style regression in Node; the app bundle only ships browser typings.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { comfyUIModelDownloadPercent } from '@hub/shared';
import {
  openComfyUITab,
} from './ComfyUIPage';
import { formatComfyUIHttpError } from './api';

const comfyuiSource = readFileSync(new URL('./ComfyUIPage.tsx', import.meta.url), 'utf8');
const appStyles = readFileSync(new URL('./index.module.css', import.meta.url), 'utf8').replace(/:global\(([^{}]+)\)\s*(?=\{)/g, '\n$1 ');
const comfyuiStyles = readFileSync(new URL('./ComfyUIPage.module.css', import.meta.url), 'utf8');
const sharedModelStoreSource = readFileSync(new URL('../../shared/src/components/ComfyUIModelStore.tsx', import.meta.url), 'utf8');
const sharedStyles = readFileSync(new URL('../../shared/src/components/ComfyUIModelStore.module.css', import.meta.url), 'utf8');

describe('model download progress', () => {
  it('calculates a bounded percentage and supports unknown totals', () => {
    expect(comfyUIModelDownloadPercent({ downloadedBytes: 25, totalBytes: 100 })).toBe(25);
    expect(comfyUIModelDownloadPercent({ downloadedBytes: 120, totalBytes: 100 })).toBe(100);
    expect(comfyUIModelDownloadPercent({ downloadedBytes: 25, totalBytes: null })).toBeNull();
  });

  it('renders every active download instead of replacing the previous task', () => {
    expect(comfyuiSource).toContain('const [modelDownloads, setModelDownloads]');
    expect(comfyuiSource).toContain('<ComfyUIModelStore');
    expect(sharedModelStoreSource).toContain('downloads.map((download)');
    expect(comfyuiSource).toContain('listComfyUIModelDownloads(token)');
    expect(comfyuiSource).toContain('cancelComfyUIModelDownload(token, download.jobId)');
    expect(sharedModelStoreSource).toContain('canCancelDownload');
  });

  it('keeps completed downloads out of the progress list', () => {
    expect(comfyuiSource).toContain("downloads.filter((download) => download.status !== 'completed')");
    expect(comfyuiSource).not.toContain('className="comfyui-model-progress-actions"');
  });

  it('refreshes the model store manually only, never on a timer', () => {
    expect(comfyuiSource).toContain('async function refreshModelStore()');
    expect(comfyuiSource).toContain('onRefresh={() => void refreshModelStore()}');
    expect(comfyuiSource).not.toContain('window.setInterval');
  });

  it('uses an icon-only refresh control and keeps the list mounted while refreshing', () => {
    // Icon-only control (no text label) that spins while a refresh is in flight.
    expect(comfyuiSource).toContain('showRefresh');
    expect(sharedModelStoreSource).toContain('<RefreshIcon spinning={refreshing} />');
    expect(comfyuiSource).not.toMatch(/{modelsRefreshing \? t\('common.loading'\) : t\('comfyui.models.refresh'\)\}/);
    // Refreshing must not wipe the list: rows stay rendered under a spinner
    // overlay, and a full replacement happens only when new state arrives.
    expect(sharedModelStoreSource).toContain('className={styles.listOverlay}');
    expect(sharedModelStoreSource).toContain('refreshing && models.length === 0');
    expect(comfyuiSource).toContain('refreshing={modelsRefreshing}');
    expect(sharedStyles).toMatch(/\.listOverlay \{/);
    expect(sharedStyles).toMatch(/\.refreshIcon\.spinning \{ animation: modelStoreSpin /);
  });

  it('uses the backend status rather than 100 percent as the progress-state boundary', () => {
    expect(comfyuiSource).not.toContain("percent === 100");
    expect(sharedModelStoreSource).toContain('isComfyUIModelDownloadActive(download.status)');
    expect(sharedModelStoreSource).toContain('role="progressbar"');
  });

  it('renders cancellation state and a cancel action for owned active downloads', () => {
    expect(comfyuiSource).toContain('onCancelDownload={cancelModelDownload}');
    expect(sharedModelStoreSource).toContain('labels.status[download.status]');
    expect(sharedModelStoreSource).toContain('labels.cancel');
  });

  it('keeps model deletion in the shared model inventory flow', () => {
    expect(comfyuiSource).toContain('async function removeModel(model: ComfyUIModel)');
    expect(comfyuiSource).toContain('onDeleteModel={removeModel}');
  });

  it('collapses an HTML gateway error into a useful status message', () => {
    expect(formatComfyUIHttpError(
      '<!DOCTYPE html><html><head><title>ai-preview.example.invalid | 502: Bad gateway</title></head></html>',
      502,
    )).toBe('ai-preview.example.invalid | 502: Bad gateway (HTTP 502)');
  });
});

describe('model download form layout', () => {
  it('keeps the submit button aligned with the model inputs while its label changes', () => {
    expect(sharedModelStoreSource).toContain('className={styles.submit}');
    expect(sharedStyles).toMatch(/\.form \{[\s\S]*grid-template-rows: auto auto;[\s\S]*row-gap: 5px;[\s\S]*align-items: start;[\s\S]*\}/);
    expect(sharedStyles).toMatch(/\.form label \{[\s\S]*grid-template-rows: subgrid;[\s\S]*grid-row: 1 \/ span 2;[\s\S]*\}/);
    expect(sharedStyles).toMatch(/\.form :global\(\.MuiInputBase-root\) \{ width: 100%; min-width: 0; \}/);
    expect(sharedStyles).toMatch(/\.submit \{[\s\S]*grid-column: 4;[\s\S]*grid-row: 2;[\s\S]*min-height: 34px;/);
    expect(sharedStyles).toContain('.root {\n  container-type: inline-size;');
    expect(comfyuiSource).toContain('className="comfyui-guide-grid"');
    expect(appStyles).not.toContain('.comfyui-help-grid');
    expect(comfyuiStyles).not.toContain('.comfyui-help-grid');
    expect(sharedStyles).toMatch(/@container \(max-width: 720px\) \{[\s\S]*\.form \{[\s\S]*grid-template-columns: 1fr 1fr;/);
    expect(sharedStyles).toMatch(/@container \(max-width: 520px\) \{[\s\S]*\.form \{ grid-template-columns: 1fr; \}/);
  });
});

describe('page composition (spec 21: launcher lead, collapsed guide)', () => {
  it('leads with the landscape hero as the dominant launcher surface', () => {
    expect(comfyuiSource).toContain("className={styles['comfyui-hero']}");
    expect(comfyuiSource).toContain('<ExternalLinkIcon />');
    expect(comfyuiStyles).toMatch(/\.comfyui-hero h2 \{[\s\S]*font-size: var\(--font-number\);[\s\S]*\}/);
    expect(comfyuiStyles).toMatch(/\.comfyui-hero \{[\s\S]*linear-gradient\(to top, color-mix\(in srgb, var\(--accent\) 4%, transparent\), transparent 58%\),[\s\S]*\}/);
    expect(comfyuiStyles).toMatch(/\.comfyui-hero-cta \{[\s\S]*min-height: 46px;[\s\S]*\}/);
  });

  it('hosts the how-to guide as a collapsed details block inside the model store', () => {
    expect(comfyuiSource).toContain(`<details className={styles['comfyui-guide']} aria-labelledby="comfyui-guide-title">`);
    expect(comfyuiSource).toContain("<summary className={styles['comfyui-guide-summary']}>");
    expect(comfyuiSource).toContain("className={styles['comfyui-guide-intro']}");
    expect(comfyuiStyles).toMatch(/\.comfyui-guide \{[\s\S]*border: 1px solid var\(--border\);[\s\S]*\}/);
    expect(comfyuiStyles).toMatch(/\.comfyui-guide\[open\] \.comfyui-guide-summary::before \{ transform: rotate\(90deg\); \}/);
  });

  it('keeps at most two level-1 sections: the hero and the model store', () => {
    // The standalone peer tutorial section and the old card-form launcher are gone.
    expect(comfyuiSource).not.toContain('className="comfyui-help"');
    expect(comfyuiSource).not.toContain('className="comfyui-native-launch"');
    const sectionCount = (comfyuiSource.match(/<section className=/g) ?? []).length;
    expect(sectionCount).toBe(1);
    expect(comfyuiSource).toContain('<ComfyUIModelStoreUnavailable>');
  });
});

describe('native ComfyUI launcher', () => {
  it('navigates only a newly opened tab after the native session is ready', async () => {
    const replace = vi.fn();
    const close = vi.fn();
    const tab = { closed: false, opener: {}, location: { replace }, close };
    const open = vi.fn(() => tab);

    await openComfyUITab(async () => '/comfyui/', { open });

    expect(open).toHaveBeenCalledWith('about:blank', '_blank');
    expect(replace).toHaveBeenCalledWith('/comfyui/');
    expect(tab.opener).toBeNull();
    expect(close).not.toHaveBeenCalled();
  });

  it('does not create a session or navigate the current page when the new tab is blocked', async () => {
    const createSession = vi.fn(async () => '/comfyui/');

    await expect(openComfyUITab(createSession, { open: () => null }))
      .rejects.toThrow('Allow pop-ups to open ComfyUI in a new tab.');
    expect(createSession).not.toHaveBeenCalled();
  });
});
