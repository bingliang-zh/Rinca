// Arrival-network probe for the fleet-device lab suites (spec 63 mode matrix).
// The Hub runtime image ships no `ss`, so this reads the kernel socket table
// directly. An established socket matches when its local or remote port is
// EXPECT_PORT, its local address starts with EXPECT_LOCAL and its peer starts
// with EXPECT_PEER (all optional). NO_CGNAT=1 additionally proves no
// established socket touches the 100.64/10 tailnet family at all — the
// zero-tailnet half of the auth-off mode assertion.
const fs = require('node:fs');
const port = Number(process.env.EXPECT_PORT || 0);
const wantPeer = process.env.EXPECT_PEER || '';
const wantLocal = process.env.EXPECT_LOCAL || '';
const noCgnat = process.env.NO_CGNAT === '1';
// /proc/net/{tcp,tcp6} print each address as hex; v4 is one little-endian
// word, v6 four (v4-mapped sockets appear in tcp6 as ::ffff:a.b.c.d).
const unhex = (field) => {
  if (field.length === 8) {
    return field.match(/../g).reverse().map((part) => parseInt(part, 16)).join('.');
  }
  const words = field.match(/.{8}/g) || [];
  const bytes = words.flatMap((word) => word.match(/../g).reverse()).map((part) => parseInt(part, 16));
  const mapped = bytes.length >= 16 && bytes.slice(0, 10).every((byte) => byte === 0)
    && bytes[10] === 0xff && bytes[11] === 0xff;
  return mapped ? bytes.slice(12).join('.') : `[${field.toLowerCase()}]`;
};
const sockets = [];
for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
  let text = '';
  try { text = fs.readFileSync(table, 'utf8'); } catch { continue; }
  for (const line of text.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 4 || fields[3] !== '01') continue; // ESTABLISHED only
    const [local, remote] = [fields[1], fields[2]];
    const split = (value) => ({ address: unhex(value.split(':')[0]), port: parseInt(value.split(':')[1], 16) });
    sockets.push({ local: split(local), remote: split(remote) });
  }
}
const cgnat = (address) => address.startsWith('100.64.') || address.toLowerCase().startsWith('[fd7a');
const matches = sockets.filter((socket) =>
  (!port || socket.local.port === port || socket.remote.port === port)
  && (!wantLocal || socket.local.address.startsWith(wantLocal))
  && (!wantPeer || socket.remote.address.startsWith(wantPeer)));
if (noCgnat && sockets.some((socket) => cgnat(socket.local.address) || cgnat(socket.remote.address))) {
  console.error('an established socket carries a tailnet (100.64/10) address'); process.exitCode = 1;
} else if (!matches.length) {
  console.error(`no established socket${port ? ` on port ${port}` : ''}${wantPeer ? ` from ${wantPeer}` : ''}${
    wantLocal ? ` at ${wantLocal}` : ''}; have ${
    JSON.stringify(sockets.map((socket) => [socket.local.address, socket.local.port, socket.remote.address, socket.remote.port]))}`);
  process.exitCode = 1;
} else console.log(JSON.stringify({ matched: matches.length, local: matches[0].local.address, peer: matches[0].remote.address, peerPort: matches[0].remote.port }));
