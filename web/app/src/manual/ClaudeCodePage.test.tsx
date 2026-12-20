// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ClaudeCodePage } from './ClaudeCodePage';
import { LangProvider } from '../i18n/i18n';
import {
  CLAUDE_CODE_EXAMPLE_API_KEY,
  CLAUDE_CODE_INSTALL_PS_PATH,
  CLAUDE_CODE_INSTALL_SH_PATH,
  CLAUDE_CODE_UNLISTED_MODEL_CONTEXT_WINDOW,
  CLAUDE_PROD_BASE_URL,
  claudeCodeContextWindowTable,
  claudeModelContextWindow,
} from '../../../../server/src/claudeCodeSetup';

function renderPage() {
  const view = render(
    <MemoryRouter initialEntries={['/manual/claude']}>
      <LangProvider>
        <ClaudeCodePage />
      </LangProvider>
    </MemoryRouter>,
  );
  return view;
}

describe('Manual Claude Code page', () => {
  afterEach(() => cleanup());

  it('links the one-click installers at the shared download paths', () => {
    const view = renderPage();
    const pageText = view.container.textContent ?? '';
    expect(pageText).toContain(`/downloads/claude-code/install.sh`);
    expect(pageText).toContain(`/downloads/claude-code/install.ps1`);
    expect(CLAUDE_CODE_INSTALL_SH_PATH).toBe('/downloads/claude-code/install.sh');
    expect(CLAUDE_CODE_INSTALL_PS_PATH).toBe('/downloads/claude-code/install.ps1');
  });

  it('quotes the shared settings with the primary model full context window', () => {
    const view = renderPage();
    const pageText = view.container.textContent ?? '';
    const opusWindow = String(claudeModelContextWindow('deepseek-v4-flash-0731'));

    // The settings example derives from the shared builder: prod base URL,
    // sample key, friendly names, 15min timeout and the per-model window.
    expect(pageText).toContain(`"ANTHROPIC_BASE_URL": "${CLAUDE_PROD_BASE_URL}"`);
    expect(pageText).toContain(`"ANTHROPIC_AUTH_TOKEN": "${CLAUDE_CODE_EXAMPLE_API_KEY}"`);
    expect(pageText).toContain('"ANTHROPIC_DEFAULT_OPUS_MODEL_NAME": "DeepSeek V4 Flash (Primary)"');
    expect(pageText).toContain('"ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME": "DeepSeek V4 Flash (Background)"');
    expect(pageText).toContain('"ANTHROPIC_CUSTOM_MODEL_OPTION_NAME": "Qwen 3.8 27B NVFP4"');
    expect(pageText).toContain('"API_TIMEOUT_MS": "900000"');
    expect(pageText).toContain(`"CLAUDE_CODE_MAX_CONTEXT_TOKENS": "${opusWindow}"`);
    // The value comes from the selected primary model (deepseek), not from the
    // other listed model. (The unlisted fallback is covered by the table test;
    // it now equals the primary window, so it cannot be distinguished here.)
    expect(pageText).not.toContain(`"CLAUDE_CODE_MAX_CONTEXT_TOKENS": "${String(claudeModelContextWindow('qwen3.8-27b-nvfp4'))}"`);
  });

  it('documents the context window section including the per-model table', () => {
    const view = renderPage();
    const pageText = view.container.textContent ?? '';

    const heading = screen.getByRole('heading', { name: 'Context window' });
    expect(heading.tagName).toBe('H3');

    // The table renders verbatim from the shared builder: both shipped
    // models' windows plus the unlisted fallback row.
    const table = claudeCodeContextWindowTable();
    expect(pageText).toContain(table);
    expect(pageText).toContain(String(claudeModelContextWindow('deepseek-v4-flash-0731')));
    expect(pageText).toContain(String(claudeModelContextWindow('qwen3.8-27b-nvfp4')));
    expect(pageText).toContain(String(CLAUDE_CODE_UNLISTED_MODEL_CONTEXT_WINDOW));
    // The optional knob is documented with its shrink-only semantics.
    expect(pageText).toContain('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  });

  it('documents the VS Code section as the single shared settings file', () => {
    const view = renderPage();
    const pageText = view.container.textContent ?? '';

    expect(screen.getByRole('heading', { name: 'VS Code extension' }).tagName).toBe('H3');
    // No second configuration surface: the old environmentVariables JSON
    // example is gone from the page.
    expect(pageText).not.toContain('"name": "CLAUDE_CODE_MAX_CONTEXT_TOKENS"');
    expect(pageText).not.toContain('"claudeCode.environmentVariables": [');
    // The section points at the shared file (env takes precedence over
    // anything the extension injects) and the login-prompt escape hatch.
    expect(pageText).toContain('~/.claude/settings.json');
    expect(pageText).toContain('claudeCode.disableLoginPrompt: true');
  });

  it('quotes the modelUsage context check in the verify section', () => {
    const view = renderPage();
    const pageText = view.container.textContent ?? '';

    expect(pageText).toContain('Reply exactly: CLAUDE_CODE_OK');
    expect(pageText).toContain('--effort medium');
    expect(pageText).toContain('--output-format stream-json --verbose');
    expect(pageText).toContain('.modelUsage');
    // The separate max-effort check stays documented for DeepSeek V4.
    expect(pageText).toContain('CLAUDE_EFFORT_OK');
    expect(pageText).toContain('--effort max');
  });
});
