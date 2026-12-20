#!/usr/bin/env node
// Builds the SDK packages (ESM JavaScript + .d.ts in packages/<name>/dist) in dependency order with tsc, then stages
// them for npm (scripts/sdk/stage.mjs). Each package's tsconfig.build.json resolves its workspace dependencies to
// their already built dist, so nothing from another package is compiled into it.
//
//   node scripts/sdk/build.mjs            build and stage every SDK package
//   node scripts/sdk/build.mjs --no-stage build only
//   node scripts/sdk/build.mjs --pack     build, stage and npm pack into dist-npm/tarballs/
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { packageDir, ROOT, SDK_PACKAGES } from './packages.mjs';

const tsc = join(ROOT, 'node_modules', '.bin', 'tsc');

function* walk(dir) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) yield* walk(p);
    else yield p;
  }
}

// tsc rewrites "./x.ts" to "./x.js" in the JavaScript it emits (rewriteRelativeImportExtensions) but keeps ".ts" in
// declaration files. Published declarations point at the .js files like the JavaScript does.
const RELATIVE_TS = /((?:from|import)\s*\(?\s*['"])(\.{1,2}\/[^'"]+?)\.ts(['"])/g;

export function buildPackage(dir) {
  const pkg = packageDir(dir);
  rmSync(join(pkg, 'dist'), { recursive: true, force: true });
  execFileSync(tsc, ['-p', join(pkg, 'tsconfig.build.json')], { stdio: 'inherit', cwd: pkg });
  for (const f of walk(join(pkg, 'dist'))) {
    if (!f.endsWith('.d.ts')) continue;
    const src = readFileSync(f, 'utf8');
    const out = src.replace(RELATIVE_TS, '$1$2.js$3');
    if (out !== src) writeFileSync(f, out);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  for (const dir of SDK_PACKAGES) {
    if (only.length && !only.includes(dir)) continue;
    process.stdout.write(`build ${dir}\n`);
    buildPackage(dir);
  }
  if (!process.argv.includes('--no-stage')) {
    const { stageAll } = await import('./stage.mjs');
    stageAll({ pack: process.argv.includes('--pack') });
  }
}
