import { describe, expect, it } from 'vitest';
import { USAGE_STRINGS } from '@hub/shared';
import dict from './dict.json';

describe('app i18n dictionary', () => {
  it('localizes board workflow headings without exposing raw status identifiers', () => {
    expect(dict['fleet.idle']).toEqual({ en: 'Todo / Pending', zh: '\u5f85\u5904\u7406' });
    expect(dict['fleet.active']).toEqual({ en: 'In progress', zh: '\u8fdb\u884c\u4e2d' });
  });

  it('localizes every session status the fleet UI renders, including working', () => {
    // The session list renders t('fleet.status.' + status); a streaming or
    // in-progress session reports 'working', and a missing entry leaked the
    // raw key into the row in every language.
    for (const status of ['idle', 'working', 'running', 'paused', 'blocked', 'limited',
      'queued', 'stopped', 'aborted', 'completed', 'failed', 'unknown'] as const) {
      expect(dict[`fleet.status.${status}`], `fleet.status.${status}`).toMatchObject({
        en: expect.any(String), zh: expect.any(String),
      });
    }
    expect(dict['fleet.status.working']).toEqual({ en: 'working', zh: '\u8fdb\u884c\u4e2d' });
  });

  it('localizes the usage perf section and section captions (shared-layer parity)', () => {
    for (const key of [
      'usage.caption.daily', 'usage.caption.byModel', 'usage.caption.perf',
      'usage.perf.title', 'usage.perf.loading', 'usage.perf.sampled',
      'usage.perf.ttft.title', 'usage.perf.ttft.caption', 'usage.perf.ttft.empty',
      'usage.perf.prefill.title', 'usage.perf.prefill.caption', 'usage.perf.prefill.empty',
      'usage.perf.prefill.estimatedHelp',
      'usage.perf.decode.title', 'usage.perf.decode.caption', 'usage.perf.decode.empty',
      'usage.perf.decode.estimatedHelp',
      'usage.perf.e2e.title', 'usage.perf.e2e.caption', 'usage.perf.e2e.empty',
    ] as const) {
      expect(dict[key]).toMatchObject({ en: expect.any(String), zh: expect.any(String) });
    }
  });
  it('localizes chat field labels added for provider-aware chat', () => {
    expect(dict['chat.field.providerModel']).toEqual({
      en: 'Provider / Model',
      zh: '\u63d0\u4f9b\u65b9 / \u6a21\u578b',
    });
    expect(dict['chat.field.reasoning']).toEqual({
      en: 'Reasoning',
      zh: '\u63a8\u7406\u9009\u9879',
    });
    expect(dict['chat.display.raw']).toEqual({ en: 'Plain text', zh: '\u7eaf\u6587\u672c' });
    expect(dict['chat.display.markdown']).toEqual({ en: 'Formatted', zh: '\u6392\u7248' });
    expect(dict['chat.display.group']).toEqual({ en: 'Chat display mode', zh: '\u804a\u5929\u663e\u793a\u6a21\u5f0f' });
    expect(dict['chat.display.toggle']).toEqual({
      en: 'Choose chat display mode',
      zh: '\u9009\u62e9\u804a\u5929\u663e\u793a\u6a21\u5f0f',
    });
    expect(dict['topbar.appearance.toggle']).toMatchObject({
      en: expect.any(String),
      zh: expect.any(String),
    });
  });

  it('localizes the inline turn metrics (no hard-coded English)', () => {
    for (const key of ['chat.turn.firstToken', 'chat.turn.decodeTps', 'chat.turn.decodeCps'] as const) {
      expect(dict[key]).toMatchObject({
        en: expect.any(String),
        zh: expect.any(String),
      });
    }
    expect(dict['chat.turn.firstToken'].en).toContain('{duration}');
    expect(dict['chat.turn.decodeTps'].en).toContain('{rate}');
    expect(dict['chat.turn.decodeCps'].en).toContain('{rate}');
  });

  it('labels the trusted-LAN badge with the warning glyph and alarm copy', () => {
    expect(dict['topbar.warning']).toMatchObject({
      en: expect.any(String),
      zh: expect.any(String),
    });
    expect(dict['topbar.warning'].en).toBe('[WARN]');
    expect(dict['topbar.trustedLan']).toEqual({
      en: 'AUTH OFF \u00b7 LAN ONLY',
      zh: '\u9274\u6743\u5df2\u5173\u95ed \u00b7 \u4ec5\u9650\u5c40\u57df\u7f51',
    });
  });

  it('keeps the native workspace copy bilingual', () => {
    for (const key of [
      'comfyui.native.eyebrow',
      'comfyui.native.title',
      'comfyui.native.description',
      'comfyui.native.isolation',
    ] as const) {
      expect(dict[key]).toMatchObject({
        en: expect.any(String),
        zh: expect.any(String),
      });
    }
  });

  it('keeps infrastructure names out of user-facing ComfyUI copy', () => {
    expect(dict['comfyui.native.isolation'].en).toContain('shared on the server');
    expect(dict['comfyui.native.isolation'].zh).toContain('\u670d\u52a1\u5668');
    expect(dict['comfyui.native.description'].en).not.toMatch(/Rebecca/i);
    expect(dict['comfyui.native.description'].zh).not.toContain('Rebecca');
  });

  it('provides a bilingual in-app model guide with a concrete SDXL example', () => {
    for (const key of [
      'comfyui.help.eyebrow',
      'comfyui.help.title',
      'comfyui.help.intro',
      'comfyui.help.server.title',
      'comfyui.help.server.step1',
      'comfyui.help.server.step2',
      'comfyui.help.server.step3',
      'comfyui.help.server.step4',
      'comfyui.help.example.title',
      'comfyui.help.example.result',
      'comfyui.help.native.title',
      'comfyui.help.native.body',
      'comfyui.help.delete.title',
      'comfyui.help.delete.body',
      'comfyui.help.permission',
      'comfyui.models.progress.queued',
      'comfyui.models.progress.running',
      'comfyui.models.progress.completed',
      'comfyui.models.progress.failed',
      'comfyui.models.progress.bytes',
    ] as const) {
      expect(dict[key]).toMatchObject({
        en: expect.any(String),
        zh: expect.any(String),
      });
    }
    expect(dict['comfyui.help.example.filename'].en).toBe('sdxl/sd_xl_base_1.0.safetensors');
    expect(dict['comfyui.help.example.url'].en).toMatch(/^https:\/\/huggingface\.co\//);
  });
  it('keeps the usage.* English copy in parity with the shared canonical copy (spec 46)', () => {
    // The shared template owns the canonical English copy
    // (web/shared/src/usage/defaults.ts). The app dictionary must carry the
    // same English values (plus its Chinese translations); only allowlisted
    // keys may intentionally diverge. A changed value on either side fails
    // this test until the other side is updated in the same change set.
    function flatten(obj: Record<string, unknown>, prefix = ''): Record<string, unknown> {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (v !== null && typeof v === 'object') Object.assign(out, flatten(v as Record<string, unknown>, key));
        else out[key] = v;
      }
      return out;
    }
    const canonical = flatten(USAGE_STRINGS as unknown as Record<string, unknown>);
    // flat canonical path -> app dictionary key (admin-only paths are absent).
    const keyOf: Record<string, string> = {
      'empty': 'usage.empty',
      'unknownProvider': 'usage.unknownProvider',
      'chartEmpty': 'usage.chartEmpty',
      'notAvailable': 'usage.cards.notAvailable',
      'cardHelp': 'usage.cardHelp',
      'filters.period': 'usage.filters.period',
      'filters.model': 'usage.filters.model',
      'filters.allModels': 'usage.filters.allModels',
      'filters.metric': 'usage.filters.metric',
      'filters.breakdown': 'usage.filters.breakdown',
      'filters.perModel': 'usage.filters.perModel',
      'filters.perKey': 'usage.filters.perKey',
      'periods.1': 'usage.range.1',
      'periods.7': 'usage.range.7',
      'periods.14': 'usage.range.14',
      'periods.30': 'usage.range.30',
      'periods.90': 'usage.range.90',
      'sections.daily': 'usage.section.daily',
      'sections.byModel': 'usage.section.byModel',
      'sections.allRequests': 'usage.section.allRequests',
      'sectionCaptions.daily': 'usage.caption.daily',
      'sectionCaptions.byModel': 'usage.caption.byModel',
      'sectionCaptions.perf': 'usage.caption.perf',
      'metrics.requests': 'usage.pie.requests',
      'metrics.requestsRate': 'usage.cards.requestsRate',
      'metrics.input': 'usage.pie.input',
      'metrics.output': 'usage.pie.output',
      'metrics.cacheRead': 'usage.pie.cacheRead',
      'metrics.cost': 'usage.pie.cost',
      'table.time': 'usage.col.time',
      'table.model': 'usage.col.model',
      'table.endpoint': 'usage.col.endpoint',
      'table.reasoning': 'usage.col.reasoning',
      'table.status': 'usage.col.status',
      'table.stream': 'usage.col.stream',
      'table.cost': 'usage.col.cost',
      'table.duration': 'usage.col.duration',
      'detail.time': 'usage.col.time',
      'detail.status': 'usage.col.status',
      'detail.stream': 'usage.col.stream',
      'detail.duration': 'usage.col.duration',
      'detail.provider': 'usage.col.provider',
      'detail.model': 'usage.col.model',
      'detail.endpoint': 'usage.col.endpoint',
      'detail.reasoning': 'usage.col.reasoning',
      'detail.in': 'usage.col.in',
      'detail.out': 'usage.col.out',
      'detail.cacheRead': 'usage.col.cacheRead',
      'detail.cost': 'usage.col.cost',
      'detail.ttft': 'usage.pop.ttft',
      'detail.prefillTps': 'usage.pop.prefillTps',
      'detail.decode': 'usage.pop.decode',
      'detail.decodeTps': 'usage.pop.decodeTps',
      'detail.error': 'usage.detail.error',
      'pager.prev': 'usage.pager.prev',
      'pager.next': 'usage.pager.next',
      'perf.title': 'usage.perf.title',
      'perf.loading': 'usage.perf.loading',
      'perf.sampled': 'usage.perf.sampled',
      'perf.burstLabel': 'usage.perf.burstLabel',
      'perf.ttft.title': 'usage.perf.ttft.title',
      'perf.ttft.caption': 'usage.perf.ttft.caption',
      'perf.ttft.empty': 'usage.perf.ttft.empty',
      'perf.prefill.title': 'usage.perf.prefill.title',
      'perf.prefill.caption': 'usage.perf.prefill.caption',
      'perf.prefill.empty': 'usage.perf.prefill.empty',
      'perf.prefill.estimatedHelp': 'usage.perf.prefill.estimatedHelp',
      'perf.decode.title': 'usage.perf.decode.title',
      'perf.decode.caption': 'usage.perf.decode.caption',
      'perf.decode.empty': 'usage.perf.decode.empty',
      'perf.decode.showBurst': 'usage.perf.decode.showBurst',
      'perf.decode.estimatedHelp': 'usage.perf.decode.estimatedHelp',
      'perf.e2e.title': 'usage.perf.e2e.title',
      'perf.e2e.caption': 'usage.perf.e2e.caption',
      'perf.e2e.empty': 'usage.perf.e2e.empty',
    };
    // Admin-only copy (the global key selector); the app never renders it.
    const adminOnly = new Set(['filters.key', 'filters.allKeys']);
    // The only allowed divergence: the app has no key selector, so its
    // daily caption cannot mention key filters.
    const overrides: Record<string, string> = {
      'sectionCaptions.daily': 'The active range and model filters apply here and to the summary cards.',
    };
    for (const [path, value] of Object.entries(canonical)) {
      if (adminOnly.has(path)) continue;
      const key = keyOf[path];
      expect(key, `dictionary key for shared path ${path}`).toBeDefined();
      const dictEn = (dict as Record<string, { en: string; zh: string }>)[key]?.en;
      if (typeof value === 'function') {
        // Template helper: compare rendered output, not the raw function.
        expect(dictEn?.replaceAll('{label}', 'TOPIC')).toBe((value as (label: string) => string)('TOPIC'));
      } else if (overrides[path]) {
        expect(dictEn, key).toBe(overrides[path]);
        expect(overrides[path] as string).not.toBe(String(value));
      } else {
        expect(dictEn, key).toBe(String(value));
      }
    }
    // The app surface card label stays in parity with the admin LLM card.
    expect((dict as Record<string, { en: string; zh: string }>)['usage.cards.estCost'].en).toBe('Est. Cost');
  });

});
