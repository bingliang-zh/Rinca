import indexHtml from '../index.html?raw';
import manifestJson from '../static/manifest.webmanifest?raw';
import { describe, expect, it } from 'vitest';

type PwaManifest = {
  id: string;
  scope: string;
  start_url: string;
  display: string;
  icons: ManifestIcon[];
};

type ManifestIcon = { src: string; purpose: string };

const manifest = JSON.parse(manifestJson) as PwaManifest;

describe('app PWA metadata', () => {
  it('links the app manifest and standalone metadata', () => {
    expect(indexHtml).toContain('<link rel="manifest" href="/app/manifest.webmanifest" />');
    expect(indexHtml).toContain('<meta name="mobile-web-app-capable" content="yes" />');
  });

  it('scopes the app manifest to /app', () => {
    expect(manifest).toMatchObject({
      id: '/app/',
      scope: '/app/',
      start_url: '/app/',
      display: 'standalone',
    });
  });

  it('declares regular and maskable Android icons', () => {
    const icons = manifest.icons as ManifestIcon[];
    expect(icons.map(({ src }) => src)).toEqual([
      '/app/icons/icon-192.png',
      '/app/icons/icon-512.png',
      '/app/icons/icon-maskable-512.png',
    ]);
    expect(icons.map(({ purpose }) => purpose)).toContain('maskable');
  });
});
