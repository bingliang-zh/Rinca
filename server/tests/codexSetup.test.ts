import { describe, expect, it } from 'vitest';
import { codexManualConfigToml, codexManualProviderToml, resolveCodexModelContext } from '../src/codexSetup';

describe('Codex manual config', () => {
  it('escapes inner quotes of the unix auth command so the profile stays valid TOML', () => {
    for (const os of ['macos', 'linux'] as const) {
      const toml = codexManualProviderToml(os);
      const auth = toml.split('\n').find((line) => line.includes('printf'));
      // The shell command is a TOML double-quoted string; its inner quotes
      // must be escaped or Codex refuses to load the profile.
      expect(auth).toBe('args = ["-c", "printf \'%s\' \\"$AI_PROXY_HUB_CODEX_API_KEY\\""]');
    }
  });
});

describe('Codex manual config web search (spec 29)', () => {
  it('enables live standalone search with correct TOML scope', () => {
    for (const os of ['macos', 'linux', 'windows'] as const) {
      const toml = codexManualConfigToml(os);
      expect(toml).toMatch(/^web_search\s*=\s*"live"$/m);
      // The feature is global, the capability belongs to the provider table.
      expect(toml).toContain('[features]\nstandalone_web_search = true');
      expect(codexManualProviderToml(os)).toContain('supports_standalone_web_search = true');
    }
  });
});


import { BL_CATALOG, codexModelContext } from '../src/codexSetup';

describe('BL_CATALOG self-host entries', () => {
  it('keeps DeepSeek without fallback/switch suggestions', () => {
    const bySlug = Object.fromEntries(BL_CATALOG.models.map((m) => [m.slug, m.description]));
    expect(bySlug['deepseek-v4-flash-0731']).toBe('DeepSeek V4 Flash via self-host');
    const qwen = BL_CATALOG.models.filter((model) => /^qwen/i.test(model.slug));
    expect(qwen.map((model) => model.slug)).toEqual([
      'qwen3.8-flash-next',
      'qwen3.8-27b-fp8',
      'qwen3.8-27b-nvfp4',
    ]);
    // qwen3.8-flash-next is the one listed Qwen model; the rest stay hidden.
    expect(qwen.find((model) => model.slug === 'qwen3.8-flash-next')?.visibility).toBe('list');
    expect(qwen.filter((model) => model.slug !== 'qwen3.8-flash-next').every((model) => model.visibility === 'hide')).toBe(true);
  });

  it('never advertises the none effort and defaults deepseek to xhigh', () => {
    const bySlug = Object.fromEntries(BL_CATALOG.models.map((m) => [m.slug, m]));
    for (const model of BL_CATALOG.models) {
      const efforts = model.supported_reasoning_levels.map((level) => level.effort);
      // Matching official Codex, no catalog entry advertises reason=none.
      expect(efforts).not.toContain('none');
    }
    // deepseek-v4-flash-0731 lists max as supported but no longer defaults to
    // it; xhigh appears in the TUI primary picker so the default takes effect.
    expect(bySlug['deepseek-v4-flash-0731'].supported_reasoning_levels.map((l) => l.effort)).toContain('max');
    expect(bySlug['deepseek-v4-flash-0731'].default_reasoning_level).toBe('xhigh');
    expect(bySlug['gpt-6-astra'].default_reasoning_level).toBe('low');
    expect(bySlug['gpt-6-sol'].default_reasoning_level).toBe('medium');
    expect(bySlug['gpt-6.1-sol'].default_reasoning_level).toBe('medium');
    expect(bySlug['gpt-6.1-terra'].default_reasoning_level).toBe('medium');
    expect(bySlug['gpt-6.1-terra'].visibility).toBe('list');
    expect(codexModelContext('gpt-6.1-terra')).toEqual({ window: 272000, max: 872000 });
    expect(bySlug['gpt-6.1-sol'].supported_reasoning_levels.map((l) => l.effort)).toEqual([
      'low', 'medium', 'high', 'xhigh', 'max',
    ]);
    expect(codexModelContext('gpt-6.1-sol')).toEqual({ window: 272000, max: 872000 });
    expect(bySlug['gpt-6-luna'].default_reasoning_level).toBe('medium');
    expect(bySlug['gpt-6-sol'].supported_reasoning_levels.map((l) => l.effort)).toEqual([
      'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
    ]);
    expect(bySlug['gpt-6-luna'].supported_reasoning_levels.map((l) => l.effort)).toEqual([
      'low', 'medium', 'high', 'xhigh', 'max',
    ]);
    expect(bySlug['gpt-6-luna-azure'].default_reasoning_level).toBe('medium');
    expect(bySlug['gpt-6-luna-azure'].description).toContain('direct route');
  });
});
describe('resolveCodexModelContext', () => {
  const gpt56 = { window: 272000, max: 872000 };

  it('keeps the recommended pair when the row declares nothing', () => {
    expect(resolveCodexModelContext(null, null, gpt56)).toEqual({ window: 272000, max: 872000 });
    expect(resolveCodexModelContext(0, 0, gpt56)).toEqual({ window: 272000, max: 872000 });
  });

  it('keeps the pair when the declared default sits at the recommended default', () => {
    expect(resolveCodexModelContext(272000, null, gpt56)).toEqual({ window: 272000, max: 872000 });
  });

  it('keeps the pair when the declared default is above the recommended default', () => {
    expect(resolveCodexModelContext(400000, null, gpt56)).toEqual({ window: 272000, max: 872000 });
  });

  it('shrinks both values when the declared default is below the recommended default', () => {
    expect(resolveCodexModelContext(128000, null, gpt56)).toEqual({ window: 128000, max: 128000 });
    expect(resolveCodexModelContext(32000, null, gpt56)).toEqual({ window: 32000, max: 32000 });
  });

  it('lets a declared hard cap lower the known max but never grow it', () => {
    expect(resolveCodexModelContext(null, 400000, { window: 272000, max: 1000000 })).toEqual({ window: 272000, max: 400000 });
    expect(resolveCodexModelContext(null, 1500000, gpt56)).toEqual({ window: 272000, max: 872000 });
  });

  it('lets a declared hard cap lower the default too', () => {
    expect(resolveCodexModelContext(null, 32000, gpt56)).toEqual({ window: 32000, max: 32000 });
  });

  it('follows the row values for models without a known pair', () => {
    expect(resolveCodexModelContext(40000, null)).toEqual({ window: 40000, max: 40000 });
    expect(resolveCodexModelContext(null, 40000)).toEqual({ window: 40000, max: 40000 });
  });

  it('bounds the max by the declared cap when the row declares a default and a cap', () => {
    expect(resolveCodexModelContext(128000, 400000, { window: 272000, max: 1000000 })).toEqual({ window: 128000, max: 400000 });
    expect(resolveCodexModelContext(128000, 400000, gpt56)).toEqual({ window: 128000, max: 400000 });
  });

  it('shrinks both values when the declared cap is below the declared default', () => {
    expect(resolveCodexModelContext(128000, 64000, gpt56)).toEqual({ window: 64000, max: 64000 });
  });
});
