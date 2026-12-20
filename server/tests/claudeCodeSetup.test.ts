import { describe, expect, it } from 'vitest';
import {
  CLAUDE_CODE_API_TIMEOUT_MS,
  CLAUDE_CODE_DEFAULT_MODELS,
  CLAUDE_CODE_EXAMPLE_API_KEY,
  CLAUDE_CODE_UNLISTED_MODEL_CONTEXT_WINDOW,
  CLAUDE_PROD_BASE_URL,
  claudeCapabilitiesForModel,
  claudeCodeContextWindowTable,
  claudeCodeDefaultAvailableModels,
  claudeCodeDefaultRoles,
  claudeCodeSettingsEnv,
  claudeCodeSettingsJson,
  claudeCodeSmokeCommand,
  claudeCodeVerifyCommands,
  claudeModelContextWindow,
  claudeModelDisplayName,
  resolveClaudeModelContextWindow,
} from '../src/claudeCodeSetup';

describe('claudeCodeSetup shared module', () => {
  it('maps known hub models to their full context windows and falls back for unlisted slugs', () => {
    expect(claudeModelContextWindow('deepseek-v4-flash-0731')).toBe(1048576);
    expect(claudeModelContextWindow('qwen3.8-27b-nvfp4')).toBe(256000);
    expect(claudeModelContextWindow('custom-qwen')).toBe(CLAUDE_CODE_UNLISTED_MODEL_CONTEXT_WINDOW);
    expect(CLAUDE_CODE_UNLISTED_MODEL_CONTEXT_WINDOW).toBe(1048576);
  });

  it('shows friendly display names for known models and the raw id otherwise', () => {
    expect(claudeModelDisplayName('deepseek-v4-flash-0731')).toBe('DeepSeek V4 Flash');
    expect(claudeModelDisplayName('qwen3.8-27b-nvfp4')).toBe('Qwen 3.8 27B NVFP4');
    expect(claudeModelDisplayName('custom-qwen')).toBe('custom-qwen');
  });

  it('resolves capabilities from the shared reasoning registry', () => {
    expect(claudeCapabilitiesForModel('deepseek-v4-flash-0731')).toBe('effort,xhigh_effort,max_effort');
    expect(claudeCapabilitiesForModel('qwen3.8-27b-nvfp4')).toBe('effort,xhigh_effort');
  });

  it('resolves row-declared context defaults and caps against the recommended window', () => {
    const deepseek = 'deepseek-v4-flash-0731';
    // Nothing declared: the recommended per-model window stands.
    expect(resolveClaudeModelContextWindow(deepseek, null, null)).toBe(1048576);
    expect(resolveClaudeModelContextWindow(deepseek, 1048576, 1048576)).toBe(1048576);
    // A deployment nominal default smaller than the window shrinks it.
    expect(resolveClaudeModelContextWindow(deepseek, 800000, null)).toBe(800000);
    // A hard cap shrinks it, but can never grow it.
    expect(resolveClaudeModelContextWindow(deepseek, null, 500000)).toBe(500000);
    expect(resolveClaudeModelContextWindow(deepseek, null, 2000000)).toBe(1048576);
    // A nominal default can never grow the window either.
    expect(resolveClaudeModelContextWindow(deepseek, 2000000, null)).toBe(1048576);
    // The cap wins when both are declared and the cap is lower.
    expect(resolveClaudeModelContextWindow(deepseek, 800000, 500000)).toBe(500000);
    expect(resolveClaudeModelContextWindow(deepseek, 800000, 900000)).toBe(800000);
    // Non-positive declarations are ignored.
    expect(resolveClaudeModelContextWindow(deepseek, 0, -1)).toBe(1048576);
    // Unlisted slug with no declaration keeps the 1M-class fallback; a cap still applies.
    expect(resolveClaudeModelContextWindow('custom-qwen', null, null)).toBe(1048576);
    expect(resolveClaudeModelContextWindow('custom-qwen', null, 200000)).toBe(200000);
    // A declared default smaller than the unlisted fallback is honored.
    expect(resolveClaudeModelContextWindow('custom-qwen', 300000, null)).toBe(300000);
  });

  it('derives the default roles and available list from the default models', () => {
    const roles = claudeCodeDefaultRoles();
    expect(roles.opus).toBe(CLAUDE_CODE_DEFAULT_MODELS.opus);
    expect(roles.haiku).toBe(CLAUDE_CODE_DEFAULT_MODELS.haiku);
    expect(roles.custom).toBe(CLAUDE_CODE_DEFAULT_MODELS.custom);
    expect(roles.opusCapabilities).toBe('effort,xhigh_effort,max_effort');
    expect(roles.customCapabilities).toBe('effort,xhigh_effort');
    expect(claudeCodeDefaultAvailableModels()).toEqual(['deepseek-v4-flash-0731', 'qwen3.8-27b-nvfp4']);
  });

  it('builds the settings env matching the installer key order and per-model window', () => {
    const env = claudeCodeSettingsEnv(CLAUDE_PROD_BASE_URL, CLAUDE_CODE_EXAMPLE_API_KEY, claudeCodeDefaultRoles());
    expect(Object.keys(env)).toEqual([
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
      'ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION',
      'ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES',
      'ANTHROPIC_CUSTOM_MODEL_OPTION',
      'ANTHROPIC_CUSTOM_MODEL_OPTION_NAME',
      'ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION',
      'ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES',
      'CLAUDE_CODE_SUBAGENT_MODEL',
      'API_TIMEOUT_MS',
      'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
    ]);
    expect(env.ANTHROPIC_BASE_URL).toBe('https://ai.example.invalid/api');
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(CLAUDE_CODE_EXAMPLE_API_KEY);
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('deepseek-v4-flash-0731');
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBe('DeepSeek V4 Flash (Primary)');
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME).toBe('DeepSeek V4 Flash (Background)');
    expect(env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME).toBe('Qwen 3.8 27B NVFP4');
    expect(env.API_TIMEOUT_MS).toBe(CLAUDE_CODE_API_TIMEOUT_MS);
    expect(CLAUDE_CODE_API_TIMEOUT_MS).toBe('900000');
    // The window follows the selected primary model (see the qwen mirror case below).
    expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1048576');
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('deepseek-v4-flash-0731');
  });

  it('mirrors a qwen primary model window into the settings env', () => {
    const roles: Parameters<typeof claudeCodeSettingsEnv>[2] = {
      opus: 'qwen3.8-27b-nvfp4',
      haiku: 'qwen3.8-27b-nvfp4',
      custom: 'qwen3.8-27b-nvfp4',
      opusCapabilities: 'effort,xhigh_effort',
      haikuCapabilities: 'effort,xhigh_effort',
      customCapabilities: 'effort,xhigh_effort',
    };
    const env = claudeCodeSettingsEnv(CLAUDE_PROD_BASE_URL, CLAUDE_CODE_EXAMPLE_API_KEY, roles);
    expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('256000');
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBe('Qwen 3.8 27B NVFP4 (Primary)');
  });

  it('renders the settings JSON with env, model alias, and available models', () => {
    const parsed = JSON.parse(
      claudeCodeSettingsJson(CLAUDE_PROD_BASE_URL, CLAUDE_CODE_EXAMPLE_API_KEY, claudeCodeDefaultRoles(), ['a-model', 'b-model']),
    );
    expect(parsed.model).toBe('opus');
    expect(parsed.availableModels).toEqual(['a-model', 'b-model']);
    expect(parsed.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1048576');
  });

  it('renders the per-model context window table with the fallback row', () => {
    const table = claudeCodeContextWindowTable();
    expect(table.split('\n')).toHaveLength(4);
    expect(table).toContain(`${'deepseek-v4-flash-0731'.padEnd(24)} ${String(1048576).padStart(9)}`);
    expect(table).toContain(`${'qwen3.8-27b-nvfp4'.padEnd(24)} ${String(256000).padStart(9)}`);
    expect(table).toContain(`${'(any other model)'.padEnd(24)} ${String(1048576).padStart(9)}`);
    // All data lines align on the same column width (24 label + space + 9 number).
    const widths = new Set(table.split('\n').slice(1).map((line) => line.length));
    expect(widths).toEqual(new Set([34]));
  });

  it('quotes the smoke and modelUsage verify commands for the given model', () => {
    const commands = claudeCodeVerifyCommands('deepseek-v4-flash-0731');
    expect(commands).toContain('claude auth status --text');
    expect(commands).toContain('--model deepseek-v4-flash-0731');
    expect(commands).toContain('--effort medium');
    expect(commands).toContain('Reply exactly: CLAUDE_CODE_OK');
    expect(commands).toContain('--output-format stream-json --verbose');
    expect(commands).toContain(".modelUsage");
    expect(claudeCodeSmokeCommand('qwen3.8-27b-nvfp4', 'xhigh')).toContain('--effort xhigh');
  });
});
