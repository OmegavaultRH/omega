import { defineConfig } from 'vitest/config';

// Also included by the root vitest.config.ts; this file lets the app run its tests on its own.
export default defineConfig({
  test: { root: import.meta.dirname, include: ['test/**/*.test.ts'], environment: 'node' },
});
