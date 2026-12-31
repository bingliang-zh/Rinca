import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react(), {
    name: 'standalone-secret-dev',
    configureServer(server) {
      // In proxy mode /app is served by Vite instead of Express static.
      let built: Promise<unknown> | undefined;
      server.middlewares.use('/app/secret-input', async (req, res, next) => {
        const type = req.url === '/field.js' ? 'js' : req.url === '/field.css' ? 'css' : null;
        if (!type) return next();
        try {
          built ??= promisify(execFile)(process.execPath, ['scripts/build-secret-input.mjs'], {
            cwd: server.config.root, env: { ...process.env, NODE_ENV: 'production' },
          });
          await built;
          const content = await readFile(`${server.config.root}/../../public/app/secret-input/field.${type}`);
          res.setHeader('Content-Type', type === 'js' ? 'text/javascript' : 'text/css');
          res.end(content);
        } catch (error) { built = undefined; next(error); }
      });
    },
  }],
  publicDir: 'static',
  base: '/app/',
  build: {
    outDir: '../../public/app',
    emptyOutDir: true,
    target: 'es2022',
  },
  server: {
    port: 5173,
    hmr: process.env.HUB_DEBUG_APP_PORT ? { host: '127.0.0.1', clientPort: Number(process.env.HUB_DEBUG_APP_PORT) } : undefined,
    strictPort: true,
    proxy: {
      '/api':    { target: process.env.HUB_DEBUG_ORIGIN || 'http://localhost:4000', ws: true },
      '/health': process.env.HUB_DEBUG_ORIGIN || 'http://localhost:4000',
      '/fleet/enroll.sh': { target: process.env.HUB_DEBUG_ORIGIN || 'http://localhost:4000', changeOrigin: false },
      '/fleet/enroll.ps1': { target: process.env.HUB_DEBUG_ORIGIN || 'http://localhost:4000', changeOrigin: false },
      '/connect.sh': { target: process.env.HUB_DEBUG_ORIGIN || 'http://localhost:4000', changeOrigin: false },
      '/downloads/fleet-gateway': process.env.HUB_DEBUG_ORIGIN || 'http://localhost:4000',
    },
  },
});
