// Runs inside the hermetic container with the freshly npm-installed Pi.
// Uses the REAL Pi read tool to open a real PNG, records the exact raster
// bytes, then deletes the file and appends the tool result to a REAL
// SessionManager session — mirroring what Pi does on a device.
process.env.PI_CODING_AGENT_DIR ||= '/tmp/pi-agent';

const fs = await import('node:fs');
const { installedPi } = await import('/repo/e2e/vendor/hub-fleet-gateway-legacy/pi-path.mjs');

const dir = '/tmp/cwd';
fs.mkdirSync(dir, { recursive: true });
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC', 'base64');
fs.writeFileSync(`${dir}/screenshot.png`, png);

const pi = await installedPi();
const read = await pi.createReadTool(dir).execute('read-1', { path: 'screenshot.png' });
const raster = read.content.find((part) => part.type === 'image');
if (!raster) throw Error('the real Pi read tool returned no image');
await fs.promises.unlink(`${dir}/screenshot.png`); // The preview must come from session content only.

const manager = pi.SessionManager.create(dir);
const timestamp = Date.now();
manager.appendMessage({ role: 'user', content: 'Show me the screenshot', timestamp });
manager.appendMessage({
  role: 'assistant', stopReason: 'toolUse', api: 'openai-completions', provider: 'fixture', model: 'fixture',
  content: [{ type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'screenshot.png' } }],
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  timestamp,
});
manager.appendMessage({ role: 'toolResult', toolCallId: 'read-1', toolName: 'read', content: read.content, isError: false, timestamp });

fs.writeFileSync('/tmp/expected.json', JSON.stringify({
  session: manager.getSessionId(),
  mimeType: raster.mimeType,
  bytes: Buffer.from(raster.data, 'base64').toString('hex'),
}));
console.log('[fabricate] session', manager.getSessionId(), 'with a', raster.mimeType, 'image');
