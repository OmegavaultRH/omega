import { defineConfig } from 'vitest/config';
import path from 'node:path';

const pkg = (p: string) => path.resolve(__dirname, '../../packages', p);

export default defineConfig({
  resolve: {
    // Vite string aliases match by prefix ('@omega/domain' would also rewrite '@omega/domain/amount'),
    // so domain subpaths come first and the bare name is matched exactly.
    alias: [
      { find: /^@omega\/domain\/([A-Za-z-]+)$/, replacement: pkg('domain/src') + '/$1.ts' },
      { find: /^@omega\/domain$/, replacement: pkg('domain/src/index.ts') },
      // Exact matches: the bare SDK entry must not rewrite @omega/sdk/stealth or /shielded.
      { find: /^@omega\/sdk$/, replacement: pkg('sdk/src/index.ts') },
      { find: /^@omega\/privacy$/, replacement: pkg('privacy/src/index.ts') },
      ...Object.entries({
      '@omega/chain': pkg('chain/src/index.ts'),
      '@omega/tokens/list': pkg('tokens/src/list.ts'),
      '@omega/tokens/policy': pkg('tokens/src/policy.ts'),
      '@omega/tokens/client': pkg('tokens/src/client.ts'),
      '@omega/tokens/identicon': pkg('tokens/src/identicon.ts'),
      '@omega/crypto': pkg('crypto/src/index.ts'),
      '@omega/security': pkg('security/src/index.ts'),
      '@omega/sdk/stealth': pkg('sdk/src/stealth.ts'),
      '@omega/sdk/shielded': pkg('sdk/src/shielded.ts'),
      '@omega/design/tokens': pkg('design/src/tokens/index.ts'),
      '@omega/design/geometry': pkg('design/src/core/geometry.ts'),
      '@omega/design/core': pkg('design/src/core/index.ts'),
      '@omega/design/brand-svg': pkg('design/src/brand/mark.ts'),
      '@omega/design/glass/tokens': pkg('design/src/glass/tokens.ts'),
      '@omega/design/glass/mark': pkg('design/src/glass/mark.ts'),
      }).map(([find, replacement]) => ({ find, replacement })),
    ],
  },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 60_000,
  },
});
