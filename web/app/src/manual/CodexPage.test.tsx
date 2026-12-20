// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexPage } from './CodexPage';
import { LangProvider } from '../i18n/i18n';
import {
  CODEX_PROD_BASE_URL,
  CODEX_MODEL_CATALOG_URL,
  defaultCodexModel,
} from '../../../../server/src/codexSetup';

describe('Manual Codex remote model discovery', () => {
  afterEach(() => cleanup());

  it('configures API-backed model discovery without a static catalog file', () => {
    const view = render(
      <LangProvider>
        <CodexPage />
      </LangProvider>,
    );

    const pageText = view.container.textContent ?? '';
    expect(pageText).toContain(`model_catalog_url = "${CODEX_MODEL_CATALOG_URL(CODEX_PROD_BASE_URL)}"`);
    expect(pageText).not.toMatch(/^\s*model_catalog_json\s*=/m);
    expect(pageText).not.toContain('/downloads/codex/model-catalogs/');
  });

  it('links Codex installation guidance to the GitHub Quickstart', () => {
    render(
      <LangProvider>
        <CodexPage />
      </LangProvider>,
    );
    expect(screen.getByRole('link', { name: /official Codex CLI install guide/i }).getAttribute('href'))
      .toBe('https://github.com/openai/codex#quickstart');
  });

  it('quotes the manual TOML from the shared codex setup source', () => {
    const view = render(
      <LangProvider>
        <CodexPage />
      </LangProvider>,
    );
    const pageText = view.container.textContent ?? '';
    const defaultModel = defaultCodexModel();

    // Model, reasoning, context window and base url must match the shared
    // catalog default instead of a locally pinned value.
    expect(pageText).toContain(`model = "${defaultModel.slug}"`);
    expect(pageText).toContain(`model_reasoning_effort = "${defaultModel.default_reasoning_level}"`);
    expect(pageText).toContain(`model_context_window = ${defaultModel.context_window}`);
    expect(pageText).toContain('model_provider = "bl"');
    expect(pageText).toContain('web_search = "live"');
    expect(pageText).toContain('standalone_web_search = true');
    expect(pageText).toContain('supports_standalone_web_search = true');
    expect(pageText).toContain('Only search_query is supported');
    expect(pageText).toContain('SearXNG');
    expect(pageText).toContain(`base_url = "${CODEX_PROD_BASE_URL}"`);
    expect(pageText).toContain('merge into config.toml only if bl is absent');
    expect(pageText).not.toContain('copies one named profile');
    expect(pageText).not.toContain('filtered catalog');
    expect(pageText).not.toContain('first discovered model');
    const blocks = view.container.querySelectorAll('[role="tabpanel"]');
    expect(blocks[1].textContent).not.toContain('[model_providers.bl]');
    expect(blocks[2].textContent).toContain('[model_providers.bl]');
    expect(pageText).toContain(`model_catalog_url = "${CODEX_MODEL_CATALOG_URL(CODEX_PROD_BASE_URL)}"`);
  });

  it('switches the manual setup commands and profile per OS tab', () => {
    const view = render(
      <LangProvider>
        <CodexPage />
      </LangProvider>,
    );
    const clickOsTab = (label: string) => {
      fireEvent.click(screen.getAllByRole('tab', { name: label })[0]);
    };
    const pageText = () => view.container.textContent ?? '';

    // macOS is the first tab: configure API-key auth; catalog discovery is remote.
    expect(pageText()).toContain('read -r -s AI_PROXY_HUB_CODEX_API_KEY');
    expect(pageText()).not.toMatch(/^\s*model_catalog_json\s*=/m);

    clickOsTab('Windows');
    expect(pageText()).toContain('Read-Host');
    expect(pageText()).not.toContain('curl.exe -fsSL');
    expect(pageText()).toContain('command = "powershell"');
    expect(pageText()).not.toContain('read -r -s AI_PROXY_HUB_CODEX_API_KEY');

    clickOsTab('Linux');
    expect(pageText()).toContain('AI_PROXY_HUB_CODEX_API_KEY');
  });

  it('navigates the OS tabs by keyboard and keeps both tabbed blocks in sync', () => {
    const view = render(
      <LangProvider>
        <CodexPage />
      </LangProvider>,
    );
    const tablists = view.container.querySelectorAll('[role="tablist"]');
    expect(tablists).toHaveLength(3);
    // The two tabbed blocks carry distinct accessible names so screen
    // readers can tell which artifact each OS tab selects.
    expect(tablists[0].getAttribute('aria-label')).toBe('Setup commands');
    expect(tablists[1].getAttribute('aria-label')).toBe('Profile configuration');
    expect(tablists[2].getAttribute('aria-label')).toBe('Shared provider configuration');
    const tabsIn = (index: number) =>
      Array.from((tablists[index] as HTMLElement).querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
    const pageText = () => view.container.textContent ?? '';

    // Roving tabindex: only the selected tab stays in the tab order. The tab
    // order is macOS / Linux / Windows per the spec.
    const setupTabs = tabsIn(0);
    expect(setupTabs.map((tab) => tab.textContent)).toEqual(['macOS', 'Linux', 'Windows']);
    expect(setupTabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    expect(setupTabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
    const panels = view.container.querySelectorAll('[role="tabpanel"]');
    expect(panels).toHaveLength(3);
    expect(panels[0].getAttribute('aria-labelledby')).toBe(setupTabs[0].id);

    // ArrowRight selects Linux in both blocks and moves focus with the selection.
    setupTabs[0].focus();
    fireEvent.keyDown(setupTabs[0], { key: 'ArrowRight' });
    const setupTabsAfter = tabsIn(0);
    const configTabs = tabsIn(1);
    expect(setupTabsAfter[1].getAttribute('aria-selected')).toBe('true');
    expect(configTabs[1].getAttribute('aria-selected')).toBe('true');
    expect(setupTabsAfter.map((tab) => tab.tabIndex)).toEqual([-1, 0, -1]);
    expect(configTabs.map((tab) => tab.tabIndex)).toEqual([-1, 0, -1]);
    expect(document.activeElement).toBe(setupTabsAfter[1]);
    expect(pageText()).toContain('curl -fsSL');
    expect(pageText()).not.toContain('Read-Host');

    // ArrowLeft goes back to macOS in both blocks.
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowLeft' });
    expect(tabsIn(0)[0].getAttribute('aria-selected')).toBe('true');
    expect(configTabs[0].getAttribute('aria-selected')).toBe('true');
    expect(pageText()).toContain('curl -fsSL');
    expect(pageText()).toContain('read -r -s AI_PROXY_HUB_CODEX_API_KEY');

    // ArrowLeft wraps from the first tab to the last one (Windows).
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowLeft' });
    expect(tabsIn(0)[2].getAttribute('aria-selected')).toBe('true');
    expect(configTabs[2].getAttribute('aria-selected')).toBe('true');
    expect(pageText()).toContain('Read-Host');
  });

  it('documents the one-line install, optional default, and the emphasized switching workaround', () => {
    const view = render(
      <LangProvider>
        <CodexPage />
      </LangProvider>,
    );
    const pageText = () => view.container.textContent ?? '';

    // Section naming: this is a one-line command install, and choosing a
    // default profile is optional.
    screen.getByRole('heading', { name: 'One-line install' });
    screen.getByRole('heading', { name: 'Default profile (Optional)' });

    // The encrypted-content failure is the emphasized (bold) line.
    const warning = screen.getByText(/Encrypted content is not supported/) as HTMLElement;
    expect(warning.tagName).toBe('STRONG');

    // The documented workaround and the two ways to find a session ID:
    // codex resume (all platforms) plus the recursive rollout-file listing,
    // with one command per platform.
    screen.getByText('continue the work in session <session-id>');
    screen.getByRole('heading', { name: 'Find a Codex session ID' });
    screen.getByText('codex resume');
    screen.getByText('ls -t ~/.codex/sessions/*/*/*/*.jsonl | head');
    expect(pageText()).toContain('Get-ChildItem "$HOME\\.codex\\sessions" -Recurse -Filter "rollout-*.jsonl"');
    expect(document.querySelectorAll('ol > li')).toHaveLength(3);
  });
});
