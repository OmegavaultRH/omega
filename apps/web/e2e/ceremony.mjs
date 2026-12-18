// E2E: a local 3-participant phase-2 ceremony through the /ceremony page, then the coordinator's CLI steps.
// DRY RUN in a temp dir: one machine plays every participant, so the keys are NOT a trusted setup. The repository's
// committed verifiers, keys and fixtures are checked before and after and must be unchanged.
//
//   participant 1: link → download → typing → contribute (threads) → in-browser zkey verify → save files → accept --from
//   participant 2: link with upload token → contribute (one thread) → upload to upload-server.mjs → accept --from incoming
//   participant 3: no-server mode: opens manifest.json + 3 zkeys from disk → contribute → save files → accept --from
//   then: stale-slot link refused, wrong upload token refused, announce + beacon (fixed synthetic block hash, labeled),
//   finalize, verify.mjs (recompiles the circuits), install --sandbox (fixtures, red team, forge privacy suites).
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CONTRACTS = fileURLToPath(new URL('../../../contracts/', import.meta.url));
const CIRCUITS = join(CONTRACTS, 'circuits');
const COORD = join(CIRCUITS, 'ceremony/coordinator.mjs');
const IDS = ['withdraw_main', 'withdraw_pq_main', 'ragequit_main'];
const pad4 = (n) => String(n).padStart(4, '0');
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');

/** A free localhost port (for the ceremony file/upload server; the web build's CSP must name it up front). */
export function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
}

const node = (args, opts = {}) => execFileSync(process.execPath, args, { cwd: CIRCUITS, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20, ...opts }).toString();

/** Files the ceremony must never touch in the repository. */
export function repoSnapshot() {
  const files = [
    ...readdirSync(join(CONTRACTS, 'src/privacy/generated')).map((f) => join(CONTRACTS, 'src/privacy/generated', f)),
    join(CIRCUITS, 'fixtures/privacy_fixtures.json'),
    join(CONTRACTS, 'test/privacy/fixtures/shielded_fixtures.json'),
    ...IDS.flatMap((id) => [join(CIRCUITS, 'build', `${id}.zkey`), join(CIRCUITS, 'build', `${id}.vkey.json`)]),
  ];
  return Object.fromEntries(files.map((f) => [f, sha(f)]));
}

async function contributeOnPage(page, { name, keys, oneThread }) {
  await page.getByTestId('ceremony-name').fill(name);
  await page.getByTestId('ceremony-statement').fill(`E2E dry-run participant ${name}. Not a trusted setup.`);
  if (keys) {
    await page.getByTestId('ceremony-entropy').click();
    await page.keyboard.type(randomBytes(24).toString('base64'), { delay: 2 });
    await page.getByText(/\d+ keys mixed in/).waitFor();
  }
  if (oneThread) await page.getByTestId('ceremony-one-thread').check();
  const t = Date.now();
  await page.getByTestId('ceremony-contribute').click();
  await page.getByTestId('ceremony-progress').or(page.getByTestId('ceremony-done')).first().waitFor({ timeout: 30_000 });
  await page.getByTestId('ceremony-done').or(page.getByTestId('ceremony-error')).first().waitFor({ timeout: 600_000 });
  if (await page.getByTestId('ceremony-error').count()) throw new Error(`contribution failed: ${await page.getByTestId('ceremony-error').innerText()}`);
  const hashes = {};
  for (const id of IDS) hashes[id] = await page.getByTestId(`ceremony-hash-${id}`).getAttribute('data-hash');
  return { hashes, ms: Date.now() - t };
}

async function saveAll(page, dir) {
  mkdirSync(dir, { recursive: true });
  const got = [];
  const done = new Promise((res) => {
    page.on('download', async (d) => {
      await d.saveAs(join(dir, d.suggestedFilename()));
      got.push(d.suggestedFilename());
      if (got.length === IDS.length + 1) res(); // one key per circuit + the receipt
    });
  });
  await page.getByTestId('ceremony-save-all').click();
  await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error(`only ${got.length}/${IDS.length + 1} downloads`)), 60_000))]);
  return got.sort();
}

export async function ceremonyTest(browser, { base, tmp, port, shot }) {
  const D = resolve(tmp, `ceremony-run-${port}`); // per port: concurrent E2E runs must not share it
  rmSync(D, { recursive: true, force: true });
  const C = join(D, 'ceremony');
  const PUB = join(D, 'public');
  const FILES = `http://127.0.0.1:${port}`;
  const before = repoSnapshot();
  const notes = [];
  const T = Date.now();
  const lap = (what) => notes.push(`${what} ${Math.round((Date.now() - T) / 1000)}s`);

  node([COORD, 'init', C, '--dry-run', '--title', 'Omega privacy pools phase 2 - browser E2E dry run']);
  lap('init');
  const server = spawn(process.execPath, [join(CIRCUITS, 'ceremony/upload-server.mjs'), C, '--port', String(port), '--static', PUB, '--allow-origin', base], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((res, rej) => {
    server.stdout.on('data', (d) => (String(d).includes('listening') ? res() : null));
    server.once('exit', (c) => rej(new Error(`upload-server exited ${c}`)));
  });
  try {
    const c = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
    const errors = [];
    const bundle = (extra = []) => {
      node([COORD, 'bundle', C, '--out', PUB, '--base-url', FILES, '--app-url', base, ...extra]);
      return JSON.parse(readFileSync(join(C, 'last-bundle.json'), 'utf8'));
    };
    const hashes = [];

    // ---- participant 1: link, typing, threads, in-browser verify, save files
    {
      const b = bundle();
      if (b.slot !== 1) throw new Error(`slot ${b.slot}`);
      const page = await c.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(b.link);
      await page.getByTestId('ceremony-round').waitFor({ timeout: 30_000 });
      await page.getByTestId('ceremony-slot').getByText('Participant #1').waitFor();
      await page.getByTestId('ceremony-download').click();
      await page.getByText('checked', { exact: false }).first().waitFor({ timeout: 60_000 });
      if (shot) await shot(page, 'ceremony-ready-1280.png');
      const r = await contributeOnPage(page, { name: 'e2e-alice', keys: true });
      lap(`p1 contributed (${Math.round(r.ms / 1000)}s, threads)`);
      await page.getByTestId('ceremony-verify').click();
      await page.getByTestId('ceremony-verify-result').waitFor({ timeout: 600_000 });
      if ((await page.getByTestId('ceremony-verify-result').getAttribute('data-ok')) !== 'true') throw new Error(`in-browser verify failed: ${await page.getByTestId('ceremony-verify-result').innerText()}`);
      lap('p1 verified in browser');
      if (shot) await shot(page, 'ceremony-done-1280.png');
      const files = await saveAll(page, join(D, 'p1'));
      if (files.join(',') !== ['attestation_0001.json', ...IDS.map((id) => `${id}_0001.zkey`)].sort().join(',')) throw new Error(`downloads ${files}`);
      const att = JSON.parse(readFileSync(join(D, 'p1', 'attestation_0001.json'), 'utf8'));
      if (!att.browserVerify?.ok) throw new Error('receipt lacks the browser verify result');
      if (att.circuits.some((x) => x.contributionHash !== r.hashes[x.id])) throw new Error('receipt hashes differ from the page');
      node([COORD, 'accept', C, '--name', 'e2e-alice', '--from', join(D, 'p1')]);
      hashes.push(r.hashes);
      await page.close();
    }

    // ---- a link for a slot that is not open yet is refused (round-0000 files, slot 2)
    {
      const page = await c.newPage();
      await page.goto(`${base}/ceremony?round=${encodeURIComponent(`${FILES}/round-0000/manifest.json`)}&slot=2`);
      await page.getByTestId('ceremony-slot-error').getByText(/only ready for #1/).waitFor({ timeout: 30_000 });
      await page.close();
    }

    // ---- participant 2: upload mode with a slot token, one thread
    {
      const b = bundle(['--upload-url', `${FILES}/upload`]);
      if (!b.link.includes('#token=')) throw new Error('no token in the upload link');
      const bad = await fetch(`${FILES}/upload?slot=2&file=withdraw_main_0002.zkey`, { method: 'POST', headers: { authorization: 'Bearer wrongwrongwrongwrongwrong' }, body: 'x' });
      if (bad.status !== 401) throw new Error(`wrong token answered ${bad.status}`);
      const page = await c.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(b.link);
      await page.getByTestId('ceremony-slot').getByText('Participant #2').waitFor({ timeout: 30_000 });
      if ((await page.evaluate(() => window.location.hash)) !== '') throw new Error('token left in the address bar');
      await page.getByTestId('ceremony-download').click();
      await page.getByTestId('ceremony-contribute').and(page.locator(':enabled')).waitFor({ timeout: 60_000 });
      const r = await contributeOnPage(page, { name: 'e2e-bob', keys: false, oneThread: true });
      lap(`p2 contributed (${Math.round(r.ms / 1000)}s, one thread)`);
      await page.getByTestId('ceremony-upload').click();
      await page.getByTestId('ceremony-upload-status').getByText(/^Uploaded /).waitFor({ timeout: 60_000 });
      node([COORD, 'accept', C, '--name', 'e2e-bob', '--from', join(C, 'incoming', 'slot-0002')]);
      hashes.push(r.hashes);
      await page.close();
    }

    // ---- participant 3: no-server mode (files from disk)
    {
      const b = bundle();
      const page = await c.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${base}/ceremony`);
      await page.getByText('No link', { exact: true }).waitFor({ timeout: 30_000 });
      const rd = join(PUB, `round-${pad4(b.round)}`);
      await page.getByTestId('ceremony-files').setInputFiles([join(rd, 'manifest.json'), ...IDS.map((id) => join(rd, `${id}_0002.zkey`))]);
      await page.getByTestId('ceremony-slot').getByText('Participant #3').waitFor({ timeout: 30_000 });
      const r = await contributeOnPage(page, { name: 'e2e-carol', keys: true });
      lap(`p3 contributed (${Math.round(r.ms / 1000)}s, files)`);
      await saveAll(page, join(D, 'p3'));
      node([COORD, 'accept', C, '--name', 'e2e-carol', '--from', join(D, 'p3')]);
      hashes.push(r.hashes);
      await page.close();
    }
    await c.close();
    if (errors.length) throw new Error(`page errors: ${errors.join(' | ')}`);

    // ---- coordinator: beacon, finalize, independent verify, install into a sandbox + privacy suites
    const t = JSON.parse(readFileSync(join(C, 'transcript.json'), 'utf8'));
    for (let i = 0; i < 3; i++) for (const id of IDS) if (t.contributions[i].circuits[id].contributionHash !== hashes[i][id]) throw new Error(`transcript #${i + 1} ${id} differs from the page`);
    if (t.contributions.some((x) => x.method !== 'browser')) throw new Error('receipts not recorded');
    // Synthetic beacon (dry run, labeled): no RPC, so no network in the E2E. A real ceremony uses a finalized mainnet block.
    node([COORD, 'announce', C, '--block-number', '99999999']);
    node([COORD, 'beacon', C, '--block-hash', '0x' + randomBytes(32).toString('hex')]);
    node([COORD, 'finalize', C]);
    lap('finalized');
    const v = node([join(CIRCUITS, 'ceremony/verify.mjs'), C]);
    if (!v.includes('RESULT: all checks passed')) throw new Error(`verify.mjs: ${v.split('\n').filter((l) => l.includes('FAIL')).join(' | ')}`);
    const passes = v.split('\n').filter((l) => l.includes('PASS')).length;
    lap(`verify.mjs ${passes} PASS`);
    node([COORD, 'bundle', C, '--out', PUB]);
    if (!existsSync(join(PUB, 'final', 'WithdrawVerifier.sol'))) throw new Error('final bundle missing');
    const inst = node([COORD, 'install', C, '--sandbox', join(D, 'sandbox')], { stdio: ['ignore', 'pipe', 'pipe'] });
    const forgeLine = inst.split('\n').filter((l) => /Ran \d+ test suites/.test(l)).pop() ?? '';
    if (!/0 failed/.test(forgeLine)) throw new Error(`privacy suites: ${forgeLine || inst.slice(-500)}`);
    lap('sandbox install + privacy suites');
    const after = repoSnapshot();
    const changed = Object.keys(before).filter((f) => before[f] !== after[f]);
    if (changed.length) throw new Error(`repository files changed: ${changed.join(', ')}`);
    const tf = JSON.parse(readFileSync(join(C, 'transcript.json'), 'utf8'));
    const finalSha = IDS.map((id) => `${id} sha256 ${tf.final[id].zkey.sha256.slice(0, 12)}…`).join(', ');
    return `DRY RUN (one machine, synthetic beacon): 3 browser participants (threads+typing+in-browser verify / one thread+upload / no-server files); stale slot and wrong token refused; verify.mjs all ${passes} checks passed; final ${finalSha}; sandbox install: ${forgeLine.trim()}; repository verifiers/keys/fixtures unchanged. Timeline: ${notes.join(', ')}`;
  } finally {
    server.kill('SIGTERM');
  }
}
