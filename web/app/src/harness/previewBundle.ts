import { strFromU8, unzipSync } from 'fflate';
import { init, parse } from 'es-module-lexer';

const ORIGIN = 'https://artifact.invalid/';
const LIMIT = 64 * 1024 * 1024;
const MIME: Record<string, string> = {
  html: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript',
  json: 'application/json', txt: 'text/plain', svg: 'image/svg+xml', png: 'image/png',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', mp4: 'video/mp4', mp3: 'audio/mpeg',
};
function mime(path: string) { return MIME[path.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream'; }
function safePath(path: string) {
  return !!path && !/[\x00-\x1f\x7f\\?#]/.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..');
}
function serialize(value: unknown) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}
function base64(bytes: Uint8Array) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
function moduleSource(source: string, path: string) {
  const [imports] = parse(source);
  for (const item of [...imports].reverse()) {
    if (item.d === -2) {
      source = source.slice(0, item.s) + `({url:${JSON.stringify(new URL(path, ORIGIN).href)}})` + source.slice(item.e);
    } else if (item.d >= 0) {
      const resolveImport = `((specifier,options)=>import(new URL(specifier,${JSON.stringify(new URL(path, ORIGIN).href)}).href,options))`;
      source = source.slice(0, item.ss) + resolveImport + source.slice(item.d);
    } else if (item.n?.startsWith('.') || item.n?.startsWith('/')) {
      const url = new URL(item.n, new URL(path, ORIGIN)).href;
      source = source.slice(0, item.s) + url + source.slice(item.e);
    }
  }
  return source;
}

/** Reuse the authenticated download, not a separate preview authorization protocol. */
export async function previewBundle(blob: Blob, entry: string): Promise<string> {
  if (blob.size > LIMIT + 1024 * 1024 || !safePath(entry)) throw new Error('Invalid preview bundle');
  let size = 0;
  let count = 0;
  const seen = new Set<string>();
  const files = unzipSync(new Uint8Array(await blob.arrayBuffer()), { filter(file) {
    const path = file.name.endsWith('/') ? file.name.slice(0, -1) : file.name;
    if (!safePath(path) || seen.has(file.name)) throw new Error('Invalid preview path');
    seen.add(file.name);
    if (file.name.endsWith('/')) return false;
    size += file.originalSize;
    if (++count > 1000 || size > LIMIT || file.originalSize > 8 * 1024 * 1024) throw new Error('Preview bundle too large');
    return true;
  } });
  if (!files[entry]) throw new Error('Missing preview entry');
  await init;
  const assets: Record<string, string> = Object.create(null);
  for (const [path, bytes] of Object.entries(files)) assets[path] = base64(bytes);
  const resources = new Map<string, string>();
  function local(value: string, base: string) {
    const url = new URL(value, new URL(base, ORIGIN));
    if (url.origin !== new URL(ORIGIN).origin) return undefined;
    return { path: decodeURIComponent(url.pathname.slice(1)), hash: url.hash };
  }
  function resource(value: string, base: string): string {
    if (value.startsWith('#')) return value;
    const target = local(value, base);
    if (!target) return value;
    const { path, hash } = target;
    if (!files[path]) return 'about:blank';
    if (!resources.has(path)) {
      // A cycle in CSS imports is ignored rather than recursing indefinitely.
      resources.set(path, 'about:blank');
      let bytes = files[path];
      if (mime(path) === 'text/javascript') bytes = new TextEncoder().encode(moduleSource(strFromU8(bytes), path));
      if (mime(path) === 'text/css') bytes = new TextEncoder().encode(css(strFromU8(bytes), path));
      resources.set(path, `data:${mime(path)};base64,${base64(bytes)}`);
    }
    return resources.get(path)! + hash;
  }
  function css(text: string, path: string): string {
    return text.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi,
      (_all, double, single, bare) => `url(${JSON.stringify(resource(double ?? single ?? bare, path))})`)
      .replace(/@import\s+(["'])(.*?)\1/gi, (_all, _quote, url) => `@import ${JSON.stringify(resource(url, path))}`);
  }
  // Parse an inert document; never attach any of its nodes to the trusted App.
  const content = new DOMParser().parseFromString(strFromU8(files[entry]), 'text/html');
  content.querySelectorAll('base, meta[http-equiv], iframe, object, embed, script[type="importmap"]').forEach(node => node.remove());
  content.querySelectorAll<HTMLElement>('*').forEach(node => {
    for (const name of ['src', 'poster', 'background']) {
      if (node.hasAttribute(name)) node.setAttribute(name, resource(node.getAttribute(name)!, entry));
    }
    if (node.matches('link[href]')) node.setAttribute('href', resource(node.getAttribute('href')!, entry));
    if (node.hasAttribute('srcset') && !node.getAttribute('srcset')!.includes('data:')) node.setAttribute('srcset', node.getAttribute('srcset')!
      .split(',').map(part => part.trim().replace(/^(\S+)/, url => resource(url, entry))).join(','));
    if (node.hasAttribute('style')) node.setAttribute('style', css(node.getAttribute('style')!, entry));
    if (node.tagName === 'STYLE') node.textContent = css(node.textContent ?? '', entry);
    if (node.tagName === 'SCRIPT' && !node.hasAttribute('src') && ['module', '', 'text/javascript', 'application/javascript'].includes(node.getAttribute('type') ?? '')) {
      node.textContent = moduleSource(node.textContent ?? '', entry);
    }
  });
  const imports: Record<string, string> = Object.create(null);
  for (const path of Object.keys(files)) {
    imports[new URL(path, ORIGIN).href] = resource(path, entry);
  }
  const csp = "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; "
    + "script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; "
    + "img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'";
  // No credential is serialized. Fetch is a local bundle reader; CSP blocks all real network access.
  const bootstrap = `(${bundleFetch.toString()})(${serialize(assets)},${serialize(entry)},${serialize(MIME)});`;
  content.head.insertAdjacentHTML('afterbegin', `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">`
    + `<meta name="referrer" content="no-referrer"><script>${bootstrap}</script>`
    + `<script type="importmap">${serialize({ imports })}</script>`);
  return '<!doctype html>' + content.documentElement.outerHTML;
}

/** Self-contained because its source runs inside the opaque-origin sandbox. */
function bundleFetch(assets: Record<string, string>, entry: string, types: Record<string, string>) {
  // srcdoc inherits the App base URL; local anchors must not navigate to it.
  document.addEventListener('click', event => {
    const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
    if (!link) return;
    event.preventDefault();
    const fragment = link.getAttribute('href')!.slice(1);
    if (!fragment) { window.scrollTo(0, 0); return; }
    try { document.getElementById(decodeURIComponent(fragment))?.scrollIntoView(); } catch { /* Ignore malformed fragments. */ }
  });
  window.fetch = async (input: RequestInfo | URL, options?: RequestInit) => {
    if (options?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const request = input instanceof Request ? input : undefined;
    const method = options?.method ?? request?.method ?? 'GET';
    const url = new URL(request?.url ?? String(input), new URL(entry, 'https://artifact.invalid/'));
    const path = decodeURIComponent(url.pathname.slice(1));
    if (!['GET', 'HEAD'].includes(method.toUpperCase()) || url.origin !== 'https://artifact.invalid'
      || !Object.hasOwn(assets, path)) throw new TypeError('Only local artifact reads are available');
    const bytes = Uint8Array.from(atob(assets[path]), char => char.charCodeAt(0));
    return new Response(method.toUpperCase() === 'HEAD' ? null : bytes, {
      headers: { 'Content-Type': types[path.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream' },
    });
  };
}
