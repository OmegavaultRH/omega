// E2E: the HOSTED ceremony service (infra/railway/ceremony/start.sh → contracts/circuits/ceremony/host.mjs) on a
// localhost port, run exactly as on Railway but with CEREMONY_DATA in a temp dir and CEREMONY_DRY_RUN=true.
// DRY RUN: one machine plays every participant, so the keys are NOT a trusted setup. The repository's committed
// verifiers, keys and fixtures are checked before and after and must be unchanged.
//
//   service starts on an empty data dir → initialises the ceremony by itself
//   admin: wrong token refused; POST /admin/links for 4 names (the 4th never gets a turn: finish closes before)
//   all 4 participants open their links EARLY: #1 sees "your turn", the others see their number and who is on
//   a garbage upload with #1's token is verified and rejected by the service; #1's page then offers "contribute again"
//   #1, #2 (one thread), #3: one click each (download + contribute + upload), the service accepts automatically,
//   the next page unlocks by itself
//   admin: POST /admin/finish → announce (real Ethereum block a few ahead if a public RPC answers, else a synthetic
//   hash, labeled) → beacon → finalize → verify.mjs → final/ + omega-ceremony.tar.gz published
//   the lead's step: download the archive, check its sha256, extract, verify.mjs on the extracted dir.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoSnapshot } from './ceremony.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const CIRCUITS = join(REPO, 'contracts/circuits');
const START = join(REPO, 'infra/railway/ceremony/start.sh');
const IDS = ['withdraw_main', 'withdraw_pq_main', 'ragequit_main'];
const ETH_RPC = 'https://ethereum-rpc.publicnode.com';
const pad4 = (n) => String(n).padStart(4, '0');

async function rpcHead() {
  try {
    const r = await fetch(ETH_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }), signal: AbortSignal.timeout(8000) });
    const n = parseInt((await r.json()).result, 16);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

const turnOf = (page) => page.getByTestId('ceremony-queue').getAttribute('data-turn');
const waitTurn = (page, k, timeout = 120_000) => page.locator(`[data-testid="ceremony-queue"][data-turn="${k}"]`).waitFor({ timeout });

export async function ceremonyHostedTest(browser, { base, tmp, port, shot, out }) {
  const D = resolve(tmp, `ceremony-hosted-${port}`); // per port: concurrent E2E runs must not share it
  rmSync(D, { recursive: true, force: true });
  mkdirSync(D, { recursive: true });
  const HOST = `http://127.0.0.1:${port}`;
  const ADMIN = randomBytes(32).toString('base64url');
  const before = repoSnapshot();
  const notes = [];
  const T = Date.now();
  const lap = (what) => notes.push(`${what} ${Math.round((Date.now() - T) / 1000)}s`);
  const logFile = join(D, 'service.log');
  const logs = [];
  const server = spawn('sh', [START], {
    env: {
      ...process.env, CEREMONY_DATA: D, CEREMONY_PUBLIC_URL: HOST, CEREMONY_APP_URL: base, CEREMONY_ADMIN_TOKEN: ADMIN, CEREMONY_DRY_RUN: 'true',
      CEREMONY_LISTEN: '127.0.0.1', PORT: String(port), CEREMONY_BEACON_POLL_S: '3', CEREMONY_TITLE: 'Omega privacy pools phase 2 - hosted E2E dry run',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => logs.push(String(d)));
  server.stderr.on('data', (d) => logs.push(String(d)));
  const status = async () => (await fetch(`${HOST}/status.json`, { cache: 'no-store' })).json();
  const adminCall = async (method, p, body, token = ADMIN) => {
    const r = await fetch(`${HOST}${p}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { code: r.status, body: await r.json() };
  };
  try {
    // ---- first start: the service initialises the ceremony on the empty data dir
    for (let i = 0; ; i++) {
      if (i > 240) throw new Error(`service did not become ready: ${logs.join('').slice(-800)}`);
      try {
        const s = await status();
        if (s.status === 'error') throw new Error(`service error: ${s.message}`);
        if (s.status !== 'initializing') break;
      } catch (e) {
        if (String(e.message).startsWith('service error')) throw e;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    lap('service initialised the ceremony');

    // ---- admin: wrong token refused, then 4 participant links in one call
    if ((await adminCall('GET', '/admin/status', null, 'x'.repeat(40))).code !== 401) throw new Error('wrong admin token accepted');
    const { code, body } = await adminCall('POST', '/admin/links', { names: ['e2e-alice', 'e2e-bob', 'e2e-carol', 'e2e-dave'] });
    if (code !== 200 || body.links.length !== 4) throw new Error(`links: ${code} ${JSON.stringify(body).slice(0, 300)}`);
    const links = body.links.map((l) => l.link);
    if (!links.every((l) => l.startsWith(`${base}/ceremony?host=`) && /#token=[A-Za-z0-9_-]{32}$/.test(l))) throw new Error(`link shape ${links[0]}`);
    const pub = JSON.stringify(await status());
    if (links.some((l) => pub.includes(l.split('#token=')[1]))) throw new Error('a token is in the public status');

    // ---- everybody opens their link early
    const c = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    const pages = [];
    for (const l of links) {
      const page = await c.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(l);
      pages.push(page);
    }
    await waitTurn(pages[0], 'open');
    for (let i = 1; i < 4; i++) {
      await waitTurn(pages[i], 'waiting');
      await pages[i].getByTestId('ceremony-queue').getByText(`You are #${i + 1}. #1 (e2e-alice) is contributing now`).waitFor({ timeout: 10_000 });
    }
    if ((await pages[0].evaluate(() => window.location.hash)) !== '') throw new Error('token left in the address bar');
    if (shot) await shot(pages[2], 'ceremony-hosted-waiting-1280.png');
    lap('4 participants waiting');

    // ---- negative: wrong upload token, wrong slot; then a garbage upload with #1's real token is rejected by accept
    const aliceToken = links[0].split('#token=')[1];
    const up = (slot, file, tok, data = 'x') => fetch(`${HOST}/upload?slot=${slot}&file=${file}`, { method: 'POST', headers: { authorization: `Bearer ${tok}` }, body: data });
    if ((await up(1, 'withdraw_main_0001.zkey', 'w'.repeat(32))).status !== 401) throw new Error('wrong upload token accepted');
    if ((await up(2, 'withdraw_main_0002.zkey', aliceToken)).status !== 409) throw new Error('upload for a closed slot accepted');
    if ((await up(1, '../transcript.json', aliceToken)).status !== 400) throw new Error('foreign file name accepted');
    const files1 = [...IDS.map((id) => `${id}_0001.zkey`), 'attestation_0001.json'];
    if ((await up(1, files1[0], aliceToken, randomBytes(4096))).status !== 201) throw new Error('garbage upload refused by the upload step');
    if ((await up(1, files1[0], aliceToken, randomBytes(4096))).status !== 409) throw new Error('overwrite accepted');
    for (const f of files1.slice(1)) {
      const r = await up(1, f, aliceToken, f.endsWith('.json') ? '{}' : randomBytes(4096));
      if (r.status !== 201) throw new Error(`garbage upload ${f}: ${r.status}`);
    }
    await waitTurn(pages[0], 'rejected', 120_000);
    const rej = (await status()).lastResult;
    if (rej?.ok !== false || rej.slot !== 1) throw new Error(`garbage upload not rejected: ${JSON.stringify(rej)}`);
    lap('garbage upload rejected by accept');

    // ---- three participants, one click each; the service accepts and opens the next turn by itself
    const hashes = [];
    for (let i = 0; i < 3; i++) {
      const page = pages[i];
      if (i > 0) await waitTurn(page, 'open', 180_000);
      await page.waitForFunction((n) => document.querySelector('[data-testid="ceremony-name"]')?.value === n, `e2e-${['alice', 'bob', 'carol'][i]}`, { timeout: 30_000 });
      if (i === 1) await page.getByTestId('ceremony-one-thread').check();
      const btn = page.getByTestId('ceremony-contribute');
      await btn.and(page.locator(':enabled')).waitFor({ timeout: 60_000 });
      const t0 = Date.now();
      await btn.click(); // the one click: download + contribute + send
      await page.getByTestId('ceremony-done').or(page.getByTestId('ceremony-error')).first().waitFor({ timeout: 600_000 });
      if (await page.getByTestId('ceremony-error').count()) throw new Error(`#${i + 1}: ${await page.getByTestId('ceremony-error').first().innerText()}`);
      await waitTurn(page, 'done', 300_000);
      const h = {};
      for (const id of IDS) h[id] = await page.getByTestId(`ceremony-hash-${id}`).getAttribute('data-hash');
      hashes.push(h);
      lap(`#${i + 1} one click → accepted (${Math.round((Date.now() - t0) / 1000)}s${i === 1 ? ', one thread' : ''})`);
      if (i === 0 && shot) await shot(page, 'ceremony-hosted-done-1280.png');
    }
    await waitTurn(pages[3], 'open', 120_000);

    // ---- finish: announce → beacon → finalize → verify → publish, in one admin call
    const head = await rpcHead();
    const fin = await adminCall('POST', '/admin/finish', head ? { rpc: ETH_RPC, blocksAhead: 3, allowUnfinalized: true } : { blockHash: '0x' + randomBytes(32).toString('hex'), blockNumber: 99_999_999 });
    if (fin.code !== 200) throw new Error(`finish: ${JSON.stringify(fin.body)}`);
    lap(`announced block ${fin.body.announced}${head ? ' (real Ethereum block, dry run: 3 ahead, no finality wait)' : ' (synthetic hash, no RPC)'}`);
    await waitTurn(pages[3], 'closed', 60_000);
    if ((await up(4, 'withdraw_main_0004.zkey', links[3].split('#token=')[1])).status !== 409) throw new Error('upload accepted after the announcement');
    let s;
    for (let i = 0; ; i++) {
      s = await status();
      if (s.status === 'final') break;
      if (i > 900) throw new Error(`not final: ${JSON.stringify(s).slice(0, 400)}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!s.final.verify.ok) throw new Error(`service verify.mjs failed: ${s.final.verify.failed} failures`);
    lap(`final; service verify.mjs ${s.final.verify.passed} PASS`);
    await waitTurn(pages[0], 'done', 30_000);
    await pages[3].getByTestId('ceremony-queue').getByText('The ceremony is finished').waitFor({ timeout: 30_000 });
    await c.close();
    if (errors.length) throw new Error(`page errors: ${errors.join(' | ')}`);

    // ---- the lead's step: download the archive, check its sha256, extract, verify independently
    const ar = Buffer.from(await (await fetch(`${HOST}/${s.final.archive.file}`)).arrayBuffer());
    if (createHash('sha256').update(ar).digest('hex') !== s.final.archive.sha256) throw new Error('archive sha256 differs from status.json');
    const O = resolve(out || join(D, 'downloaded'));
    rmSync(O, { recursive: true, force: true });
    mkdirSync(O, { recursive: true });
    writeFileSync(join(D, 'omega-ceremony.tar.gz'), ar);
    const listing = execFileSync('tar', ['-tzf', join(D, 'omega-ceremony.tar.gz')]).toString();
    for (const p of ['upload-tokens.json', 'host-queue.json', 'incoming/', 'rejected/', 'last-bundle.json']) if (listing.includes(p)) throw new Error(`archive holds private ${p}`);
    execFileSync('tar', ['-xzf', join(D, 'omega-ceremony.tar.gz'), '-C', O]);
    for (const f of ['WithdrawVerifier.sol', 'WithdrawPQVerifier.sol', 'RagequitVerifier.sol']) readFileSync(join(O, 'final', f));
    const t = JSON.parse(readFileSync(join(O, 'transcript.json'), 'utf8'));
    if (t.contributions.length !== 3) throw new Error(`${t.contributions.length} contributions in the transcript`);
    for (let i = 0; i < 3; i++) for (const id of IDS) if (t.contributions[i].circuits[id].contributionHash !== hashes[i][id]) throw new Error(`transcript #${i + 1} ${id} differs from the page`);
    if (t.contributions.some((x) => x.method !== 'browser')) throw new Error('receipts not recorded');
    if (t.contributions.map((x) => x.name).join(',') !== 'e2e-alice,e2e-bob,e2e-carol') throw new Error(`names ${t.contributions.map((x) => x.name)}`);
    const v = execFileSync(process.execPath, [join(CIRCUITS, 'ceremony/verify.mjs'), O, ...(head ? ['--rpc', ETH_RPC] : [])], { cwd: CIRCUITS, maxBuffer: 64 << 20 }).toString();
    writeFileSync(join(D, 'verify-downloaded.txt'), v);
    if (!v.includes('RESULT: all checks passed')) throw new Error(`verify.mjs: ${v.split('\n').filter((l) => l.includes('FAIL')).join(' | ')}`);
    const passes = v.split('\n').filter((l) => l.includes('PASS')).length;
    lap(`downloaded archive verify.mjs ${passes} PASS`);

    const after = repoSnapshot();
    const changed = Object.keys(before).filter((f) => before[f] !== after[f]);
    if (changed.length) throw new Error(`repository files changed: ${changed.join(', ')}`);
    const sol = ['WithdrawVerifier', 'WithdrawPQVerifier', 'RagequitVerifier'].map((n) => `${n}.sol ${createHash('sha256').update(readFileSync(join(O, 'final', `${n}.sol`))).digest('hex').slice(0, 12)}…`).join(', ');
    return `DRY RUN (one machine): hosted service from start.sh, 3 browser participants one click each with auto-accept (garbage upload rejected, wrong token/slot refused, 4th closed out by finish); beacon ${head ? `Ethereum block ${t.beacon.blockNumber}` : 'synthetic'}; service verify.mjs ${s.final.verify.passed} PASS; downloaded archive (${readdirSync(O).length} entries, sha256 ${s.final.archive.sha256.slice(0, 12)}…) verify.mjs all ${passes} checks passed; ${sol}; extracted to ${O}; repository unchanged. Timeline: ${notes.join(', ')}`;
  } catch (e) {
    writeFileSync(logFile, logs.join(''));
    throw new Error(`${e.message} (service log: ${logFile})`);
  } finally {
    writeFileSync(logFile, logs.join(''));
    server.kill('SIGTERM');
  }
}
