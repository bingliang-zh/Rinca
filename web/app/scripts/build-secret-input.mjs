// The login page is public and cannot load any session-gated Admin chunks.
// Render the actual shared field at build time so native form submission and
// password managers also work before the reveal control is hydrated.
import { writeFile } from 'node:fs/promises';
import { build, createServer } from 'vite';
import { renderToString } from 'react-dom/server';

const outDir = '../../public/app/secret-input';
const config = { configFile: false, publicDir: false, esbuild: { jsx: 'automatic' } };
await build({ ...config, define: { 'process.env.NODE_ENV': '"production"' }, build: {
  outDir, emptyOutDir: true, target: 'es2022',
  rollupOptions: { onwarn(warning, warn) { if (warning.code !== 'MODULE_LEVEL_DIRECTIVE') warn(warning); } },
  lib: { entry: 'src/mountSecret.tsx', formats: ['iife'], name: 'SecretInput', fileName: () => 'field.js', cssFileName: 'field' },
} });
const renderer = await createServer({ ...config, appType: 'custom',
  server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } });
try {
  const { adminPassword } = await renderer.ssrLoadModule('../shared/src/standaloneSecret.tsx');
  await writeFile(`${outDir}/field.html`, renderToString(adminPassword));
} finally { await renderer.close(); }
