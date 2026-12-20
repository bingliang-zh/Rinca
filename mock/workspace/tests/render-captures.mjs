import { readdir, writeFile } from 'node:fs/promises';
const output = new URL('../public/__review/', import.meta.url);
const names = (await readdir(output)).filter(n => n.endsWith('.png')).sort();
const group = n => n.startsWith('app-') ? 'App' : n.startsWith('devices-') ? 'Devices' : n.startsWith('flow-') ? 'Flow' : 'Legacy';
const revision = Date.now();
const groups = ['App', 'Devices', 'Flow', 'Legacy'];
await writeFile(new URL('index.html', output), `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Cache-Control" content="no-cache, no-store, must-revalidate"><title>Workspace captures</title>
<style>html{scroll-padding-top:96px}body{margin:16px;background:#111;color:#ddd;font:14px system-ui}nav{display:flex;flex-wrap:wrap;gap:8px;position:sticky;top:0;z-index:1;background:#111;padding:12px 0}a{color:#a9d4ff}section{display:flex;flex-wrap:wrap;gap:16px;align-items:flex-start}h2{margin-top:32px}figure{margin:0;max-width:100%;border:1px solid #444}figcaption{padding:8px}img{display:block;max-width:100%;height:auto}button{font:inherit;cursor:pointer}figcaption{overflow-wrap:anywhere}</style>
<h1>Workspace captures</h1><p>${new Date().toISOString()} · ${names.length} native CSS-pixel PNGs · Click an image for the original</p>
<nav><button onclick="location.replace(location.pathname+'?refresh='+Date.now()+location.hash)">Refresh</button>${groups.map(g => `<a href="#${g}">${g}</a>`).join(' · ')} · <a href="http://127.0.0.1:6006/?path=/story/app-fleet-workspace--playground">Live Storybook</a></nav>
${groups.map(g => `<h2 id="${g}">${g}</h2><section>${names.filter(n => group(n) === g).map(n => `<figure><figcaption>${n.slice(0, -4)}</figcaption><a href="${n}?v=${revision}" target="_blank" rel="noopener"><img src="${n}?v=${revision}" alt="${n.slice(0, -4)}"></a></figure>`).join('')}</section>`).join('')}`);
console.log(`Review page ready: ${names.length} captures at http://127.0.0.1:5175/__review/index.html`);
