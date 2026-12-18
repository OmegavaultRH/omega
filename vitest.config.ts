import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'services/*/src/**/*.test.ts', 'tests/**/*.test.ts', 'apps/extension/src/**/*.test.ts', 'apps/web/src/**/*.test.ts', 'apps/marketing/test/**/*.test.ts'],
    environment: 'node',
  },
});
