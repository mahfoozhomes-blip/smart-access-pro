/// <reference types="vitest" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import os from 'node:os';

function lanIPv4(): string {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] ?? []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return '';
}

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'smart-access-lan-origin',
      configureServer(server) {
        server.middlewares.use('/__lan-origin', (_req, res) => {
          const host = lanIPv4() || 'localhost';
          const address = server.httpServer?.address();
          const port = typeof address === 'object' && address && 'port' in address
            ? Number(address.port)
            : Number(server.config.server.port) || 5173;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ host, port, origin: `http://${host}:${port}` }));
        });
      },
    },
  ],
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: false,
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});