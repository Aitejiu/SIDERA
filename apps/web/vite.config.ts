import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const DEFAULT_BACKEND_PORT = 4519;
const DEFAULT_BACKEND_HOST = '127.0.0.1';

/**
 * The dev proxy must follow the same WORKBENCH_PORT/WORKBENCH_HOST values as
 * the server. A wildcard bind address is not a usable client target, so it is
 * mapped back to loopback for the proxy.
 */
export function resolveDevProxyTarget(env: NodeJS.ProcessEnv = process.env): string {
  const rawPort = env.WORKBENCH_PORT?.trim();
  const port = rawPort === undefined || rawPort === '' ? DEFAULT_BACKEND_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(
      `WORKBENCH_PORT must be an integer between 1 and 65535 for the Vite proxy, received '${rawPort}'.`
    );
  }

  const rawHost = env.WORKBENCH_HOST?.trim() || DEFAULT_BACKEND_HOST;
  const host = rawHost === '0.0.0.0' ? '127.0.0.1' : rawHost === '::' ? '[::1]' : rawHost;
  return `http://${host}:${port}`;
}

export default defineConfig(() => ({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': resolveDevProxyTarget()
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true
  }
}));
