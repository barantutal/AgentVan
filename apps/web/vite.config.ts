import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const daemon = `http://127.0.0.1:${process.env.AGENTVAN_PORT ?? process.env.KERVAN_PORT ?? 4777}`;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': daemon,
      '/auth': daemon,
      '/ws': { target: daemon, ws: true },
    },
  },
  build: { outDir: 'dist', chunkSizeWarningLimit: 900 },
});
