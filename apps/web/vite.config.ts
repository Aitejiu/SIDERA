import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const DEFAULT_BACKEND_PORT = 4519;
const DEFAULT_BACKEND_HOST = '127.0.0.1';

function normalizeProxyHost(rawHost: string | undefined): string {
  const host = rawHost?.trim() || DEFAULT_BACKEND_HOST;
  if (host === '0.0.0.0') return '127.0.0.1';
  if (host === '::' || host === '[::]') return '[::1]';

  const withoutBrackets = host.startsWith('[') && host.endsWith(']')
    ? host.slice(1, -1)
    : host;
  return withoutBrackets.includes(':') ? `[${withoutBrackets}]` : withoutBrackets;
}

/**
 * The dev proxy must follow the same WORKBENCH_PORT/WORKBENCH_HOST values as
 * the server. Wildcard binds are normalized to loopback and IPv6 literals are
 * bracketed exactly once for use in a URL.
 */
export function resolveDevProxyTarget(env: NodeJS.ProcessEnv = process.env): string {
  const rawPort = env.WORKBENCH_PORT?.trim();
  const port = rawPort === undefined || rawPort === '' ? DEFAULT_BACKEND_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(
      `WORKBENCH_PORT must be an integer between 1 and 65535 for the Vite proxy, received '${rawPort}'.`
    );
  }

  return `http://${normalizeProxyHost(env.WORKBENCH_HOST)}:${port}`;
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
