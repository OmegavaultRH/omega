// The OMEGA SDK packages published to npm, in dependency order (each one only depends on packages before it).
//
// Inside this repository the packages keep their workspace names (@omega/domain, ...), so no app or import changes.
// On npm they are published under SCOPE: scripts/sdk/stage.mjs writes a copy of each package with its public name,
// its workspace dependencies pinned to the public names and versions, and every "@omega/<name>" in the built files
// rewritten to "@omegavaultrh/<name>". The @omega scope on npm belongs to someone else.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCOPE = '@omegavaultrh';
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** Staged packages, the local link farm for the examples and the packed tarballs. Ignored by git. */
export const OUT = join(ROOT, 'dist-npm');

export const SDK_PACKAGES = ['domain', 'crypto', 'chain', 'security', 'sdk', 'privacy', 'mcp', 'agent-tools', 'x402-seller'];

export const workspaceName = (dir) => `@omega/${dir}`;
export const publicName = (dir) => `${SCOPE}/${dir}`;
export const packageDir = (dir) => join(ROOT, 'packages', dir);

/** "@omega/<sdk package>" (optionally with a subpath) as an import specifier or in prose, but not "@omega/sdk-foo". */
export const WORKSPACE_REF = new RegExp(`@omega/(${SDK_PACKAGES.join('|')})(?![\\w-])`, 'g');
export const toPublicRefs = (text) => text.replace(WORKSPACE_REF, (_, dir) => publicName(dir));
