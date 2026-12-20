import { mkdirSync } from 'node:fs';
import { createRuntimeServer } from '../server/src/server';

mkdirSync(process.env.AI_PROXY_HUB_DATA_DIR!, { recursive: true, mode: 0o700 });
const server = createRuntimeServer();
server.listen(Number(process.env.HUB_DEBUG_PORT), '127.0.0.1', () => {
  console.log(`[debug-hub] Listening at ${process.env.HUB_DEBUG_ORIGIN}`);
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
});
