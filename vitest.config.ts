import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const fromRoot = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@workbench/runtime': fromRoot('./packages/runtime/src/index.ts'),
      '@workbench/catalog': fromRoot('./packages/catalog/src/index.ts'),
      '@workbench/chat': fromRoot('./packages/chat/src/index.ts')
    }
  },
  test: {
    environment: 'node',
    include: [
      'packages/**/test/**/*.test.ts',
      'apps/server/test/**/*.test.ts',
      'apps/web/test/**/*.test.ts',
      'apps/web/test/**/*.test.tsx'
    ],
    testTimeout: 20_000,
    hookTimeout: 20_000
  }
});
