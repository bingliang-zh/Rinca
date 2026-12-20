import chatPage from './ChatPage.tsx?raw';
import agentPage from './AgentPage.tsx?raw';
import speechPage from './SpeechPage.tsx?raw';
// Node types are not included in the browser application tsconfig.
// @ts-expect-error node:fs is provided by the Vitest runtime.
import { readFileSync } from 'node:fs';
const styles: string = readFileSync(new URL('./SpeechPage.module.css', import.meta.url), 'utf8');
import { describe, expect, it } from 'vitest';

describe('workspace layout contracts', () => {
  it('loads shared style modules before app styles', () => {
    const rootSource = readFileSync(new URL('./Root.tsx', import.meta.url), 'utf8');
    expect(rootSource).toMatch(/import sharedStyles from '@hub\/shared\/styles\.module\.css';\nimport appStyles from '\.\/index\.module\.css';/);
  });

  it('marks Chat, Agent and TTS as non-document pages', () => {
    for (const page of [chatPage, agentPage, speechPage]) {
      expect(page).toMatch(/<PageBody\b[^>]*\bisDocument=\{false\}/);
    }
  });

  it('allows expanded instruction inputs to absorb remaining desktop height', () => {
    expect(styles).toMatch(/\.tts-workspace--expanded \.tts-text-inputs--with-instructions\s*\{[^}]*flex:\s*1 1 260px/s);
  });
});
