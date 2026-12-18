// Metro config for the standalone Expo app inside the pnpm monorepo.
// - watchFolders: ../../packages so shared TypeScript sources are bundled directly (no build step).
// - @omega/* aliases point at each package's public src entry. From @omega/design only the framework-free
//   subpaths are allowed: /tokens, /geometry, /core, /brand-svg, /glass/tokens, /glass/mark (no React DOM, no CSS).
// - Bare imports made FROM packages/* (viem, zod, @noble/*) are resolved from this app's node_modules so the
//   bundle has exactly one copy of each, at the versions pinned in apps/mobile/package-lock.json.
const { getDefaultConfig } = require('expo/metro-config');
const path = require('path');

const projectRoot = __dirname;
const packagesRoot = path.resolve(projectRoot, '../../packages');

const ALIASES = {
  '@omega/domain': path.join(packagesRoot, 'domain/src/index.ts'),
  '@omega/domain/amount': path.join(packagesRoot, 'domain/src/amount.ts'),
  '@omega/domain/asset': path.join(packagesRoot, 'domain/src/asset.ts'),
  '@omega/domain/errors': path.join(packagesRoot, 'domain/src/errors.ts'),
  '@omega/domain/i18n': path.join(packagesRoot, 'domain/src/i18n.ts'),
  '@omega/domain/maturity': path.join(packagesRoot, 'domain/src/maturity.ts'),
  '@omega/domain/revenue': path.join(packagesRoot, 'domain/src/revenue.ts'),
  '@omega/domain/lifecycle': path.join(packagesRoot, 'domain/src/lifecycle.ts'),
  // Imported by packages/tokens/src/policy.ts (dependency-free $OMEGA lookalike check).
  '@omega/domain/omegaToken': path.join(packagesRoot, 'domain/src/omegaToken.ts'),
  '@omega/chain': path.join(packagesRoot, 'chain/src/index.ts'),
  '@omega/crypto': path.join(packagesRoot, 'crypto/src/index.ts'),
  '@omega/security': path.join(packagesRoot, 'security/src/index.ts'),
  // From @omega/sdk only the client-side builders the app uses (not the whole SDK entry).
  '@omega/sdk/stealth': path.join(packagesRoot, 'sdk/src/stealth.ts'),
  '@omega/sdk/shielded': path.join(packagesRoot, 'sdk/src/shielded.ts'),
  // From @omega/tokens only the framework-free parts (no React DOM component, no Vite plugin). Verified logo PNGs are
  // bundled through src/ui/tokenLogos.generated.ts (static requires), never fetched.
  '@omega/tokens': path.join(packagesRoot, 'tokens/src/index.ts'),
  '@omega/tokens/list': path.join(packagesRoot, 'tokens/src/list.ts'),
  '@omega/tokens/policy': path.join(packagesRoot, 'tokens/src/policy.ts'),
  '@omega/tokens/client': path.join(packagesRoot, 'tokens/src/client.ts'),
  '@omega/tokens/identicon': path.join(packagesRoot, 'tokens/src/identicon.ts'),
  '@omega/design/tokens': path.join(packagesRoot, 'design/src/tokens/index.ts'),
  '@omega/design/geometry': path.join(packagesRoot, 'design/src/core/geometry.ts'),
  '@omega/design/core': path.join(packagesRoot, 'design/src/core/index.ts'),
  '@omega/design/brand-svg': path.join(packagesRoot, 'design/src/brand/mark.ts'),
  // Omega Glass: framework-free tokens and the official block mark (paths only).
  '@omega/design/glass/tokens': path.join(packagesRoot, 'design/src/glass/tokens.ts'),
  '@omega/design/glass/mark': path.join(packagesRoot, 'design/src/glass/mark.ts'),
};

const config = getDefaultConfig(projectRoot);
config.watchFolders = [packagesRoot];
config.resolver.nodeModulesPaths = [path.join(projectRoot, 'node_modules')];
config.resolver.blockList = [
  /packages[\\/][^\\/]+[\\/]node_modules[\\/].*/,
  /packages[\\/].*\.test\.ts$/,
];

const appEntry = path.join(projectRoot, 'package.json');
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (ALIASES[moduleName]) return context.resolveRequest(context, ALIASES[moduleName], platform);
  if (moduleName === '@omega/design' || moduleName.startsWith('@omega/design/')) {
    throw new Error(`[omega] only @omega/design/tokens, /geometry, /core, /brand-svg, /glass/tokens and /glass/mark may be imported from React Native (got ${moduleName})`);
  }
  if (moduleName.startsWith('@omega/tokens/')) {
    throw new Error(`[omega] only @omega/tokens, /list, /policy, /client and /identicon may be imported from React Native (got ${moduleName})`);
  }
  const fromPackages = context.originModulePath.startsWith(packagesRoot + path.sep);
  if (fromPackages && moduleName.startsWith('node:')) {
    throw new Error(`[omega] Node-only import ${moduleName} reached the React Native bundle from ${context.originModulePath}`);
  }
  const bare = !moduleName.startsWith('.') && !path.isAbsolute(moduleName);
  if (fromPackages && bare) {
    return context.resolveRequest({ ...context, originModulePath: appEntry }, moduleName, platform);
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
