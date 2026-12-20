// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LangProvider } from '../i18n/i18n';
import { AgentSettingsForm } from './AgentSettings';
import styles from './AgentSettings.module.css';

const value = {
  compaction: { enabled: true, thresholdTokens: 1000, keepRecentTokens: 100 },
  retry: { enabled: true, maxRetries: 2, baseDelayMs: 1000 },
  steeringMode: 'all', followUpMode: 'one-at-a-time',
  images: { autoResize: true, blockImages: false },
};

describe('Agent settings styles', () => {
  it('owns option layout and caption typography outside the Chat page scope', () => {
    const { container } = render(<LangProvider><AgentSettingsForm value={value} busy={false} onSave={vi.fn()} /></LangProvider>);
    expect(container.querySelectorAll(`.${styles.option}`)).toHaveLength(10);
    expect(container.querySelectorAll(`.${styles.caption}`)).toHaveLength(14);
    expect(container.querySelectorAll(`.${styles.switch}`)).toHaveLength(4);
    expect(screen.getByRole('heading', { name: /compaction/i }).classList.contains(styles.caption)).toBe(true);
    expect(screen.getByRole('button', { name: /save/i })).toBeTruthy();
  });
});
