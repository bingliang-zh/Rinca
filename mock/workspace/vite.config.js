import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // Relative asset base: the same bundle is valid at the Vite root and when the
  // Hub serves it from /admin/workspace/.
  base: './',
  server: { port: 5175, proxy: { '/api': 'http://localhost:8377' } },
});
