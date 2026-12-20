// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { GenerateProvider, useGenerate, type GenerateContextValue } from './GenerateContext';

let ctx: GenerateContextValue | null = null;
function Grab() {
  ctx = useGenerate();
  return null;
}

/** Deterministic WebCrypto stand-in: digests reflect the CONTENT. */
function stubSubtle() {
  vi.stubGlobal('crypto', {
    subtle: {
      digest: async (_algo: string, data: ArrayBuffer) =>
        new TextEncoder().encode(`sha256:${[...new Uint8Array(data)].join(String.fromCharCode(44))}`).buffer,
    },
  });
}
function stubNoCrypto() {
  vi.stubGlobal('crypto', undefined);
}

/** jsdom's File exposes no byte reader, so give each instance its own
 *  arrayBuffer — the WebCrypto branch is then what actually runs. */
function contentFile(name: string, content: string): File {
  const f = new File([new TextEncoder().encode(content)], name, { type: 'image/png' });
  (f as unknown as { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer = () =>
    Promise.resolve(new TextEncoder().encode(content).buffer);
  return f;
}
const plainFile = (name: string, content: string): File =>
  new File([new TextEncoder().encode(content)], name, { type: 'image/png' });

describe('GenerateProvider reference images: append + content dedupe', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    ctx = null;
  });

  it('appends (does not replace) and skips duplicate content by hash', async () => {
    stubSubtle();
    render(
      <GenerateProvider>
        <Grab />
      </GenerateProvider>,
    );
    expect(ctx?.referenceImages).toHaveLength(0);

    let first = { added: 0, skipped: 0 };
    await act(async () => {
      first = await ctx!.addReferences([contentFile('a.png', 'AABB'), contentFile('b.png', 'AABB'), contentFile('c.png', 'CCCC')]);
    });
    expect(first).toEqual({ added: 2, skipped: 1 });
    expect(ctx!.referenceImages).toHaveLength(2);

    let second = { added: 0, skipped: 0 };
    await act(async () => {
      second = await ctx!.addReferences([contentFile('d.png', 'AABB')]);
    });
    expect(second).toEqual({ added: 0, skipped: 1 });
    expect(ctx!.referenceImages).toHaveLength(2);
  });

  it('falls back to a size+name signature without WebCrypto', async () => {
    stubNoCrypto();
    render(
      <GenerateProvider>
        <Grab />
      </GenerateProvider>,
    );

    let first = { added: 0, skipped: 0 };
    await act(async () => {
      first = await ctx!.addReferences([plainFile('a.png', 'A')]);
    });
    expect(first).toEqual({ added: 1, skipped: 0 });
    // Same size + name -> signature hit, even with different bytes.
    let second = { added: 0, skipped: 0 };
    await act(async () => {
      second = await ctx!.addReferences([plainFile('a.png', 'B')]);
    });
    expect(second).toEqual({ added: 0, skipped: 1 });
    // Different name at the same size -> kept.
    let third = { added: 0, skipped: 0 };
    await act(async () => {
      third = await ctx!.addReferences([plainFile('b.png', 'A')]);
    });
    expect(third).toEqual({ added: 1, skipped: 0 });
  });

  it('addReference fetches a data URL: first add lands, the same image is a duplicate', async () => {
    stubNoCrypto();
    render(
      <GenerateProvider>
        <Grab />
      </GenerateProvider>,
    );
    const dataUrl = `data:image/png;base64,${btoa('AABB')}`;
    let r1: 'added' | 'duplicate' | 'error' = 'error';
    await act(async () => {
      r1 = await ctx!.addReference(dataUrl, 'png', 'u.png');
    });
    expect(r1).toBe('added');
    let r2: 'added' | 'duplicate' | 'error' = 'error';
    await act(async () => {
      r2 = await ctx!.addReference(dataUrl, 'png', 'u.png');
    });
    expect(r2).toBe('duplicate');
    expect(ctx!.referenceImages).toHaveLength(1);
    // A different image (different size too) still lands.
    let r3: 'added' | 'duplicate' | 'error' = 'error';
    await act(async () => {
      r3 = await ctx!.addReference(`data:image/png;base64,${btoa('CC')}`, 'png', 'v.png');
    });
    expect(r3).toBe('added');
    expect(ctx!.referenceImages).toHaveLength(2);
  });

  it('addReference reports an error instead of throwing on a bad URL', async () => {
    stubNoCrypto();
    render(
      <GenerateProvider>
        <Grab />
      </GenerateProvider>,
    );
    let r: 'added' | 'duplicate' | 'error' = 'error';
    await act(async () => {
      r = await ctx!.addReference('not-a-url-at-all', 'png', 'x.png');
    });
    expect(r).toBe('error');
    expect(ctx!.referenceImages).toHaveLength(0);
  });
});

describe('GenerateProvider form persistence (image options)', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    ctx = null;
    localStorage.clear();
  });

  it('persists every option on update and restores the same set on next mount', () => {
    render(<GenerateProvider><Grab /></GenerateProvider>);
    act(() => {
      ctx!.updateForm('prompt', 'a lighthouse');
      ctx!.updateForm('size', '1536x1024');
      ctx!.updateForm('n', 3);
      ctx!.updateForm('quality', 'high');
      ctx!.updateForm('output_format', 'webp');
      ctx!.updateForm('output_compression', 60);
      ctx!.updateForm('background', 'opaque');
      ctx!.updateForm('moderation', 'low');
      ctx!.updateForm('model', 'gpt-image-1.5');
    });
    const saved = JSON.parse(localStorage.getItem('ai-proxy-hub.image.form') ?? 'null');
    expect(saved).toMatchObject({
      prompt: 'a lighthouse', size: '1536x1024', n: 3, quality: 'high',
      output_format: 'webp', output_compression: 60, background: 'opaque',
      moderation: 'low', model: 'gpt-image-1.5',
    });

    // A fresh provider (new visit) restores the same options.
    cleanup();
    ctx = null;
    render(<GenerateProvider><Grab /></GenerateProvider>);
    expect(ctx!.form).toMatchObject({
      prompt: 'a lighthouse', size: '1536x1024', n: 3, quality: 'high',
      output_format: 'webp', output_compression: 60, background: 'opaque',
      moderation: 'low', model: 'gpt-image-1.5',
    });
  });

  it('never persists reference images in the saved form', async () => {
    stubNoCrypto();
    render(<GenerateProvider><Grab /></GenerateProvider>);
    await act(async () => {
      ctx!.addReferences([plainFile('ref.png', 'REFBYTES')]);
    });
    expect(ctx!.referenceImages).toHaveLength(1);
    const saved = JSON.parse(localStorage.getItem('ai-proxy-hub.image.form') ?? 'null');
    expect(saved.referenceImages).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain('REFBYTES');
    expect(JSON.stringify(saved)).not.toContain('ref.png');
  });

  it('falls back to defaults for corrupt or invalid saved state', () => {
    localStorage.setItem('ai-proxy-hub.image.form', '{corrupt json');
    render(<GenerateProvider><Grab /></GenerateProvider>);
    expect(ctx!.form).toMatchObject({ n: 1, output_compression: 80, model: '' });

    cleanup();
    ctx = null;
    localStorage.setItem('ai-proxy-hub.image.form', JSON.stringify({
      n: 'three', output_compression: null, size: 123, model: 'still-kept-because-string',
    }));
    render(<GenerateProvider><Grab /></GenerateProvider>);
    expect(ctx!.form.n).toBe(1);
    expect(ctx!.form.output_compression).toBe(80); // wrong type dropped
    expect(ctx!.form.size).toBe('1024x1024'); // non-string dropped
    expect(ctx!.form.model).toBe('still-kept-because-string'); // kept: re-validated later by GenerateTab
    // Finite but out-of-range numbers clamp into the field's allowed range.
    cleanup();
    ctx = null;
    localStorage.setItem('ai-proxy-hub.image.form', JSON.stringify({ n: 99, output_compression: -5 }));
    render(<GenerateProvider><Grab /></GenerateProvider>);
    expect(ctx!.form.n).toBe(10);
    expect(ctx!.form.output_compression).toBe(0);
  });
});
