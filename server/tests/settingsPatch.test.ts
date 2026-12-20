import { describe, expect, it } from 'vitest';
import { applySettingsPatch, diffSettings, isSettingsPatchEmpty } from '../src/settingsPatch';

describe('recursive settings patches', () => {
  const saved = { extra: { comfyui: { ops: { url: 'old', timeout: 10 }, models: ['a', 'b'] } }, enabled: true };
  it('changes only a deep leaf without mutating either argument', () => {
    const patch = { extra: { comfyui: { ops: { url: 'new' } } } };
    const updated = applySettingsPatch(saved, patch);
    expect(updated.extra.comfyui.ops).toEqual({ url: 'new', timeout: 10 });
    expect(saved.extra.comfyui.ops.url).toBe('old');
    expect(diffSettings(saved, updated)).toEqual(patch);
  });
  it('replaces arrays atomically and prunes reverted branches', () => {
    expect(applySettingsPatch(saved, { extra: { comfyui: { models: [] } } }).extra.comfyui.models).toEqual([]);
    expect(diffSettings(saved, structuredClone(saved))).toEqual({});
    expect(isSettingsPatchEmpty({ extra: { comfyui: {} } })).toBe(true);
  });
  it('distinguishes null, empty strings, false, and omission', () => {
    const baseline = { token: 'secret' as string | null, enabled: true, url: 'old' };
    expect(applySettingsPatch(baseline, { token: null, enabled: false, url: '' })).toEqual({ token: null, enabled: false, url: '' });
    expect(applySettingsPatch(baseline, {})).toEqual(baseline);
  });
  it('rejects unsafe keys and non-JSON values at every depth', () => {
    expect(() => applySettingsPatch(saved, JSON.parse('{"extra":{"__proto__":{"polluted":true}}}'))).toThrow();
    expect(() => applySettingsPatch(saved, { enabled: undefined })).toThrow();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
