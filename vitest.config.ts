import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'packages/**/test/**/*.test.ts',
      'apps/server/test/**/*.test.ts',
      'apps/web/src/**/*.test.ts',
      'apps/web/src/**/*.test.tsx'
    ],
    exclude: ['**/node_modules/**', '**/dist/**', 'docs/private/**'],
    testTimeout: 20_000,
    hookTimeout: 20_000
  }
});
