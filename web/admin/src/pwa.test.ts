import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('admin PWA metadata', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const html = readFileSync(`${root}/index.html`, 'utf8');
  const manifest = JSON.parse(readFileSync(`${root}/static/manifest.webmanifest`, 'utf8'));

  it('links the credential-bearing admin manifest', () => {
    expect(html).toContain('<link rel="manifest" href="/admin/manifest.webmanifest" crossorigin="use-credentials" />');
    expect(html).toContain('<meta name="mobile-web-app-capable" content="yes" />');
  });

  it('scopes the admin manifest to /admin', () => {
    expect(manifest).toMatchObject({
      id: '/admin/',
      scope: '/admin/',
      start_url: '/admin/',
      display: 'standalone',
    });
  });

  it('ships required Android icons', () => {
    for (const icon of manifest.icons) {
      expect(icon.src).toMatch(/^\/admin\/icons\//u);
      expect(existsSync(`${root}/static/icons${icon.src.replace('/admin/icons', '')}`)).toBe(true);
    }
    expect(manifest.icons.map(({ purpose }: { purpose: string }) => purpose))
      .toContain('maskable');
  });
});
