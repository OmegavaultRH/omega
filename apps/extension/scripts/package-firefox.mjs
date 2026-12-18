#!/usr/bin/env node
/**
 * Firefox release package: builds the Firefox flavour (scripts/build.mjs --browser firefox → dist-firefox/ and the
 * deterministic omega-extension-firefox-<version>.zip + .sha256), unpacks that exact zip into a temp dir and runs
 * Mozilla's linter on it (`web-ext lint`, the same addons-linter AMO runs on upload). Fails on any lint error.
 * It never signs, uploads or copies the package anywhere (signing on addons.mozilla.org: README "Firefox").
 *   node scripts/package-firefox.mjs        (pnpm package:extension:firefox from the repo root)
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { releaseManifestProblems } from './manifest-check.mjs';

const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const zipName = `omega-extension-firefox-${pkg.version}.zip`;
const zipPath = join(root, zipName);

// The release flavour: no dev origins, no e2e grants (OMEGA_E2E ignored without --dev).
const env = { ...process.env };
delete env.OMEGA_E2E;
delete env.OMEGA_EXT_DIST;
execFileSync('node', ['scripts/build.mjs', '--browser', 'firefox'], { cwd: root, stdio: 'inherit', env });

const unpacked = mkdtempSync(join(tmpdir(), 'omega-ff-pkg-'));
try {
  execFileSync('unzip', ['-q', zipPath, '-d', unpacked]);
  const manifest = JSON.parse(readFileSync(join(unpacked, 'manifest.json'), 'utf8'));
  const problems = releaseManifestProblems(manifest);
  if (manifest.browser_specific_settings?.gecko?.id !== 'omega@omegavault.tech') problems.push('gecko id');
  if (!manifest.background?.scripts || manifest.background.service_worker) problems.push('background must be scripts (event page)');
  if (manifest.externally_connectable) problems.push('externally_connectable is not supported by Firefox');
  if (manifest.host_permissions) problems.push('release must not carry host_permissions');
  if (/127\.0\.0\.1|localhost/.test(JSON.stringify(manifest))) problems.push('release must not carry dev origins');
  if (/prototype/i.test(JSON.stringify(manifest))) problems.push('"prototype" in the manifest');
  if (problems.length) throw new Error(`Firefox release manifest check failed: ${problems.join('; ')}`);

  const bin = join(root, 'node_modules/.bin/web-ext');
  const r = spawnSync(bin, ['lint', '--source-dir', unpacked, '--output', 'json', '--no-config-discovery'], { encoding: 'utf8', env: { ...process.env, NO_UPDATE_NOTIFIER: '1' }, maxBuffer: 64 * 1024 * 1024 });
  const json = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
  const report = {
    file: zipName,
    bytes: statSync(zipPath).size,
    sha256: createHash('sha256').update(readFileSync(zipPath)).digest('hex'),
    linter: 'web-ext lint (addons-linter)',
    webExt: execFileSync(bin, ['--version'], { encoding: 'utf8' }).trim(),
    summary: json.summary,
    errors: json.errors.map((e) => ({ code: e.code, message: e.message, file: e.file })),
    warnings: json.warnings.map((e) => ({ code: e.code, message: e.message, file: e.file })),
    notices: json.notices.map((e) => ({ code: e.code, message: e.message, file: e.file })),
  };
  writeFileSync(join(root, `${zipName}.lint.json`), JSON.stringify(report, null, 2) + '\n');
  console.log(`[omega/extension] ${zipName} ${report.bytes} B sha256 ${report.sha256}`);
  console.log(`[omega/extension] web-ext lint ${report.webExt}: ${report.summary.errors} errors, ${report.summary.warnings} warnings, ${report.summary.notices} notices`);
  for (const w of [...report.errors, ...report.warnings]) console.log(`  - ${w.code}: ${w.message}${w.file ? ` (${w.file})` : ''}`);
  if (report.summary.errors > 0) process.exitCode = 1;
} finally {
  rmSync(unpacked, { recursive: true, force: true });
}
