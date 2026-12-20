// Test-only HTTPS terminator for a real Hub. Its fault markers are local files
// inside the isolated lab container, not endpoints exposed by the Hub.
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
function consume(marker) {
  try { fs.unlinkSync(`/lab-state/${marker}`); return true; }
  catch (err) { if (err.code !== 'ENOENT') throw err; return false; }
}
const server = https.createServer({ key: fs.readFileSync('/lab-hub/server.key'), cert: fs.readFileSync('/lab-hub/server.pem') }, (req, res) => {
  const path = req.url.split('?')[0];
  if (req.method === 'POST' && path === '/device-compat/enroll' && consume('drop-before-enroll')) {
    req.resume();
    res.destroy();
    return;
  }
  const dropAfter = req.method === 'POST' && ((path === '/device-compat/tailnet-key' && consume('drop-after-key'))
    || (path === '/device-compat/enroll' && consume('drop-after-enroll')));
  const upstream = http.request({ hostname: '127.0.0.1', port: 4000, path: req.url, method: req.method,
    headers: { ...req.headers, 'x-forwarded-proto': 'https' } }, reply => {
    if (dropAfter && reply.statusCode === 200) {
      reply.resume();
      reply.on('end', () => res.destroy());
      return;
    }
    res.writeHead(reply.statusCode, reply.headers);
    reply.pipe(res);
  });
  upstream.on('error', () => res.writeHead(502).end());
  req.pipe(upstream);
});
server.listen(4443, '0.0.0.0');
