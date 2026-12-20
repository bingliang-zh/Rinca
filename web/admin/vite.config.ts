import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  publicDir: 'static',
  base: '/admin/',
  build: {
    outDir: '../../public/admin',
    emptyOutDir: true,
    target: 'es2022',
  },
  server: {
    port: 5174,
    hmr: process.env.HUB_DEBUG_ADMIN_PORT ? { host: '127.0.0.1', clientPort: Number(process.env.HUB_DEBUG_ADMIN_PORT) } : undefined,
    strictPort: true,
    proxy: {
      '/api':   process.env.HUB_DEBUG_ORIGIN || 'http://localhost:4000',
      '/admin/api': process.env.HUB_DEBUG_ORIGIN || 'http://localhost:4000',
      '/admin/login':  process.env.HUB_DEBUG_ORIGIN || 'http://localhost:4000',
      '/admin/logout': process.env.HUB_DEBUG_ORIGIN || 'http://localhost:4000',
    },
  },
});
