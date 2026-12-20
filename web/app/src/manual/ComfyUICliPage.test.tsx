// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ComfyUICliPage } from './ComfyUICliPage';
import { LangProvider } from '../i18n/i18n';

describe('ComfyUI API reference', () => {
  afterEach(() => { cleanup(); localStorage.removeItem('ai-proxy-hub.app.lang'); });
  it.each(['en', 'zh'])('provides expandable parameters and events without quickstarts in %s', (lang) => {
    localStorage.setItem('ai-proxy-hub.app.lang', lang);
    render(<LangProvider><ComfyUICliPage /></LangProvider>);
    const content = document.body.textContent ?? '';
    expect(content).toContain(window.location.origin);
    expect(content).toContain('/api/comfyui/ws');
    expect(content).toContain('/api/comfyui/native/session');
    expect(content).toContain('/comfyui/view');
    expect(content).toContain('Authorization: Bearer');
    expect(content).toContain('comfyui.models.manage');
    expect(content).toContain('comfyui.plugins.manage');
    expect(content).toContain('submission_conflict');
    expect(content).toContain('tasks.updated');
    expect(content).toContain('tasks.progress');
    expect(content).not.toContain('manual.comfyui.');
    expect(content).not.toContain('/api/comfyui/tasks');
    expect(document.querySelector('nav')).toBeNull();
    expect(document.querySelector('pre')).toBeNull();
    expect(screen.queryByRole('button', { name: /copy/i })).toBeNull();
    expect(document.querySelectorAll('details')).toHaveLength(27);
    const summary = screen.getByText('WS tasks.submit');
    const detail = summary.closest('details')!;
    fireEvent.click(summary);
    expect(detail.open).toBe(true);
    expect(detail.querySelectorAll('table')).toHaveLength(2);
    expect(detail.textContent).toContain('tasks[].submission_id');
    expect(detail.textContent).toContain('tasks[].input_files');
    expect(detail.textContent).toContain('data.results');
    const finish = screen.getByText('WS files.upload.finish').closest('details')!;
    expect(finish.textContent).toContain('data: file_id, input_ref');
    expect(finish.textContent).not.toContain('data.file');
  });
});
