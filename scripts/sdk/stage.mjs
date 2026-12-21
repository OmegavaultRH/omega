#!/usr/bin/env node
// Stages the built SDK packages for npm in dist-npm/<name>/ and checks them. Run scripts/sdk/build.mjs first (it
// calls this). What a staged package is:
//   - package.json from packages/<name>/package.json: public name (@omegavaultrh/<name>), publishConfig fields applied
//     (exports, main, types), workspace dependencies replaced by "@omegavaultrh/<dep>": "^<version>", and no
//     "private", scripts or devDependencies;
//   - dist/ with every "@omega/<sdk package>" rewritten to its public name;
//   - README.md and LICENSE.
// Checks (any failure stops with exit 1): only dist JavaScript and declarations, README.md, LICENSE and package.json
// are packed; every export target exists; the publish exports cover the workspace exports; every bare import in the
// built files is a declared dependency; no proving keys, key material or internal-only references.
//
// It also links dist-npm/node_modules (the staged packages plus their npm dependencies from the workspace) so the
// examples run offline with `node examples/<file>.mjs`, importing the public names.
//
//   node scripts/sdk/stage.mjs           stage and check
//   node scripts/sdk/stage.mjs --pack    also npm pack each package into dist-npm/tarballs/
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { OUT, packageDir, publicName, ROOT, SCOPE, SDK_PACKAGES, toPublicRefs, WORKSPACE_REF } from './packages.mjs';

const REQUIRED_FIELDS = ['version', 'description', 'keywords', 'license', 'homepage', 'repository', 'bugs', 'engines', 'sideEffects', 'files', 'publishConfig'];
const ALLOWED_FILE = /^(package\.json|README\.md|LICENSE|dist\/.+\.(js|d\.ts))$/;
// Never in a package: proving keys and circuits (downloaded at run time, pinned by sha256), key files, env files.
const FORBIDDEN_FILE = /\.(zkey|ptau|wasm|r1cs|sym|pem|key|p12|env)$|(^|\/)\.env|(^|\/)(fixtures|test-vectors|__snapshots__)\//i;
// Internal-only paths (the files kept out of the public repository) and private keys.
const FORBIDDEN_TEXT = [
  /BLOCKERS\.md|FOUNDER_DECISIONS\.md|BUILD_STATUS\.md|REQUIREMENTS_TRACEABILITY\.md|COMPLETION_PLAN\.md|INTEGRATION_REQUESTS\.md/,
  /docs\/(security|archive|threat-models|launch)\//,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
// Static `import ... from 'x'` / `export ... from 'x'`, side-effect `import 'x'` and dynamic `import('x')`.
const IMPORTS = [/^\s*(?:import|export)\b[^'"]*?\bfrom\s*['"]([^'"\s]+)['"]/gm, /^\s*import\s*['"]([^'"\s]+)['"]/gm, /\bimport\(\s*['"]([^'"\s]+)['"]\s*\)/g];
const bareImports = (text) => IMPORTS.flatMap((re) => [...text.matchAll(re)].map((m) => m[1])).filter((s) => !s.startsWith('.') && !s.startsWith('/'));

const fail = (msg) => {
  process.stderr.write(`stage: ${msg}\n`);
  process.exit(1);
};
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

function* walk(dir) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) yield* walk(p);
    else yield p;
  }
}

const pkgNameOf = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);

function manifest(dir, src, versions) {
  const { publishConfig = {}, ...rest } = src;
  const deps = {};
  for (const [name, range] of Object.entries(src.dependencies ?? {})) {
    if (String(range).startsWith('workspace:')) {
      const dep = name.replace(/^@omega\//, '');
      if (!SDK_PACKAGES.includes(dep)) fail(`${src.name} depends on ${name}, which is not an SDK package`);
      deps[publicName(dep)] = `^${versions[dep]}`;
    } else deps[name] = range;
  }
  const { access, ...overrides } = publishConfig;
  return {
    name: publicName(dir),
    version: rest.version,
    description: toPublicRefs(rest.description),
    keywords: rest.keywords,
    license: rest.license,
    author: rest.author,
    homepage: rest.homepage,
    bugs: rest.bugs,
    repository: rest.repository,
    type: 'module',
    sideEffects: rest.sideEffects,
    engines: rest.engines,
    ...overrides,
    files: rest.files,
    dependencies: Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b))),
    ...(rest.peerDependencies ? { peerDependencies: rest.peerDependencies } : {}),
    ...(rest.peerDependenciesMeta ? { peerDependenciesMeta: rest.peerDependenciesMeta } : {}),
    publishConfig: { access: access ?? 'public' },
  };
}

function exportTargets(exp) {
  if (typeof exp === 'string') return [exp];
  return Object.values(exp).flatMap(exportTargets);
}

export function stagePackage(dir, versions) {
  const from = packageDir(dir);
  const src = readJson(join(from, 'package.json'));
  for (const f of REQUIRED_FIELDS) if (src[f] === undefined) fail(`${src.name}: package.json has no "${f}"`);
  if (!existsSync(join(from, 'dist', 'index.js'))) fail(`${src.name}: no dist/index.js; run node scripts/sdk/build.mjs`);
  for (const f of ['README.md', 'LICENSE']) if (!existsSync(join(from, f))) fail(`${src.name}: no ${f}`);

  const to = join(OUT, dir);
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  const pkg = manifest(dir, src, versions);

  // Publish exports must cover every workspace export (same keys).
  const wsKeys = Object.keys(src.exports).sort();
  const pubKeys = Object.keys(pkg.exports).filter((k) => k !== './package.json').sort();
  if (wsKeys.join() !== pubKeys.join()) fail(`${src.name}: publishConfig.exports keys [${pubKeys}] differ from exports [${wsKeys}]`);

  cpSync(join(from, 'dist'), join(to, 'dist'), { recursive: true });
  for (const f of walk(join(to, 'dist'))) {
    const text = readFileSync(f, 'utf8');
    const out = toPublicRefs(text);
    if (out !== text) writeFileSync(f, out);
  }
  cpSync(join(from, 'README.md'), join(to, 'README.md'));
  cpSync(join(from, 'LICENSE'), join(to, 'LICENSE'));
  writeFileSync(join(to, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);

  // Checks on what will be packed.
  for (const t of [pkg.main, pkg.types, ...exportTargets(pkg.exports)]) if (t && !existsSync(join(to, t))) fail(`${pkg.name}: export target ${t} does not exist`);
  const declared = new Set([pkg.name, ...Object.keys(pkg.dependencies), ...Object.keys(pkg.peerDependencies ?? {})]);
  const problems = [];
  for (const f of walk(to)) {
    const rel = relative(to, f).split('\\').join('/');
    if (!ALLOWED_FILE.test(rel)) problems.push(`unexpected file ${rel}`);
    if (FORBIDDEN_FILE.test(rel)) problems.push(`forbidden file ${rel}`);
    const text = readFileSync(f, 'utf8');
    for (const re of FORBIDDEN_TEXT) if (re.test(text)) problems.push(`${rel} matches ${re}`);
    WORKSPACE_REF.lastIndex = 0;
    if (WORKSPACE_REF.test(text)) problems.push(`${rel} still names a workspace package`);
    if (rel.startsWith('dist/')) {
      for (const spec of bareImports(text)) {
        const name = pkgNameOf(spec);
        if (!BUILTINS.has(spec) && !BUILTINS.has(name) && !declared.has(name)) problems.push(`${rel} imports ${spec}, not a dependency`);
      }
    }
  }
  if (problems.length) fail(`${pkg.name}:\n  ${[...new Set(problems)].join('\n  ')}`);
  return pkg;
}

/** dist-npm/node_modules: the staged packages under their public names, plus their npm dependencies from the workspace. */
function linkFarm(pkgs) {
  const nm = join(OUT, 'node_modules');
  rmSync(nm, { recursive: true, force: true });
  const link = (target, at) => {
    mkdirSync(dirname(at), { recursive: true });
    if (!existsSync(at)) symlinkSync(target, at, 'dir');
  };
  for (const [dir, pkg] of Object.entries(pkgs)) {
    link(join(OUT, dir), join(nm, pkg.name));
    for (const dep of Object.keys(pkg.dependencies)) {
      if (dep.startsWith(`${SCOPE}/`)) continue;
      const p = join(packageDir(dir), 'node_modules', dep);
      if (!existsSync(p)) fail(`${pkg.name}: dependency ${dep} is not installed in the workspace (pnpm install)`);
      link(realpathSync(p), join(nm, dep));
    }
  }
  // The examples resolve packages from here.
  const ex = join(ROOT, 'examples', 'node_modules');
  if (existsSync(join(ROOT, 'examples'))) {
    try {
      if (lstatSync(ex)) rmSync(ex, { recursive: true, force: true });
    } catch {}
    symlinkSync(relative(join(ROOT, 'examples'), nm), ex, 'dir');
  }
}

export function packAll() {
  const dest = join(OUT, 'tarballs');
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const rows = [];
  for (const dir of SDK_PACKAGES) {
    const [info] = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', dest], { cwd: join(OUT, dir), encoding: 'utf8' }));
    rows.push(info);
    process.stdout.write(`packed ${info.name}@${info.version}: ${info.entryCount} files, ${(info.size / 1024).toFixed(1)} kB packed, ${(info.unpackedSize / 1024).toFixed(1)} kB unpacked -> dist-npm/tarballs/${info.filename}\n`);
  }
  return rows;
}

export function stageAll({ pack = false } = {}) {
  const versions = Object.fromEntries(SDK_PACKAGES.map((d) => [d, readJson(join(packageDir(d), 'package.json')).version]));
  const pkgs = {};
  for (const dir of SDK_PACKAGES) {
    pkgs[dir] = stagePackage(dir, versions);
    process.stdout.write(`staged ${pkgs[dir].name}@${pkgs[dir].version} -> dist-npm/${dir}\n`);
  }
  linkFarm(pkgs);
  if (pack) packAll();
  return pkgs;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) stageAll({ pack: process.argv.includes('--pack') });
