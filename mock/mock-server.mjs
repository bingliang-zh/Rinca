// Zero-dependency mock server: static pages + kanban layout persistence.
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const dataFile = join(root, 'data', 'layout.json');
const shellFile = join(root, 'data', 'shell.json');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

let valid = {};
function validLayout(x) {
  if (!x || typeof x !== 'object' || !Array.isArray(x.devices) || typeof x.cards !== 'object' || x.cards === null) throw new Error('shape');
  valid = x;
  return x;
}

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/shell/layout') {
    if (req.method === 'GET') {
      const body = existsSync(shellFile) ? readFileSync(shellFile, 'utf8') : '{}';
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(body);
      return;
    }
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        try {
          const tree = JSON.parse(Buffer.concat(chunks).toString());
          if (!tree || typeof tree !== 'object' || !tree.root) throw new Error('shape');
          mkdirSync(dirname(shellFile), { recursive: true });
          writeFileSync(shellFile, JSON.stringify(tree));
          res.writeHead(204);
        } catch { res.writeHead(400); }
        res.end();
      });
      return;
    }
  }
  if (url.pathname === '/api/kanban/layout') {
    if (req.method === 'GET') {
      // A corrupt or missing store reads as empty; the client self-heals it.
      let body = '{"sections":[],"cards":{}}';
      if (existsSync(dataFile)) {
        try { validLayout(JSON.parse(readFileSync(dataFile, 'utf8'))); body = JSON.stringify(valid); }
        catch { body = '{"sections":[],"cards":{}}'; }
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(body);
      return;
    }
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        try {
          const layout = validLayout(JSON.parse(Buffer.concat(chunks).toString()));
          mkdirSync(dirname(dataFile), { recursive: true });
          writeFileSync(dataFile, JSON.stringify(layout));
          res.writeHead(204);
        } catch { res.writeHead(400); }
        res.end();
      });
      return;
    }
  }
  const path = url.pathname === '/' ? '/index.html'
    : url.pathname === '/session' ? '/session.html' : url.pathname;
  const file = join(root, path.replace(/^\/+/, ''));
  if (!file.startsWith(root) || !existsSync(file) || !TYPES[extname(file)]) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'content-type': TYPES[extname(file)], 'cache-control': 'no-store' });
  res.end(readFileSync(file));
});
server.listen(process.env.PORT ?? 8377, () => console.log('mock server on :' + (process.env.PORT ?? 8377)));
