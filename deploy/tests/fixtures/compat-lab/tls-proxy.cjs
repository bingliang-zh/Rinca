// Test-only HTTPS terminator for a real Hub. Its fault markers are local files
// inside the isolated lab container, not endpoints exposed by the Hub.
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
function consume(marker) {
  try { fs.unlinkSync(`/lab-state/${marker}`); return true; }
  catch (err) { if (err.code !== 'ENOENT') throw err; return false; }
}
const server = https.createServer({ key: fs.readFileSync('/lab-hub/server.key'), cert: fs.readFileSync('/lab-hub/server.pem') }, (req, res) => {
  const path = req.url.split('?')[0];
  // A durable outage marker: the daemon's bounded finalize retries must
  // exhaust against it, so the request keeps dying until the lab clears it.
  if (req.method === 'POST' && path === '/engine/enroll' && fs.existsSync('/lab-state/drop-before-enroll')) {
    req.resume();
    res.destroy();
    return;
  }
  const dropAfter = req.method === 'POST' && ((path === '/engine/tailnet-key' && consume('drop-after-key'))
    || (path === '/engine/enroll' && consume('drop-after-enroll')));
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
// WebSocket upgrades are tunneled raw: the frame-plane dialer (spec 63)
// reaches the Hub only through this terminator, and Node does not forward an
// 'upgrade' request through a request handler.
server.on('upgrade', (req, socket, head) => {
  const upstream = net.connect(4000, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});
server.listen(4443, '0.0.0.0');
