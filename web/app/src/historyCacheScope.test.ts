import { expect, it, vi } from 'vitest';
import { historyCacheScope } from './historyCacheScope';
import { listHistory, replaceLocalCache } from './chatHistory';
import { listHistory as listImages, replaceLocalImageCache } from './imageHistory';

it('uses SHA-256 namespaces and keeps legacy, named-key and LAN caches isolated', () => {
  vi.stubGlobal('window', { location: { href: 'http://localhost' } });
  expect(historyCacheScope('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  localStorage.setItem('ai-proxy-hub.api_key', 'key-a');
  replaceLocalCache([{ id: 'a', title: 'A', model: 'm', turns: [], createdAt: 1, updatedAt: 1 }]);
  replaceLocalImageCache([{ id: 'a', prompt: 'A', params: { size: 'auto', quality: 'auto', output_format: 'png', n: 1 }, imageCount: 1, format: 'png', createdAt: 1 }]);
  localStorage.setItem('ai-proxy-hub.api_key', 'key-b');
  expect(listHistory()).toEqual([]);
  expect(listImages()).toEqual([]);
  localStorage.removeItem('ai-proxy-hub.api_key');
  expect(listHistory()).toEqual([]);
  localStorage.setItem('ai-proxy-hub.api_key', 'key-a');
  expect(listHistory()[0].id).toBe('a');
  expect(listImages()[0].id).toBe('a');
  vi.unstubAllGlobals();
});
