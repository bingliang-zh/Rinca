import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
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
