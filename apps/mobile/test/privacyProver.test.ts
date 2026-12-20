/**
 * Privacy-pool proving on the phone (src/privacy): the pinned key list, the key cache (download once, sha256 refusal,
 * reuse, the circuit programs only from the app bundle), the message protocol between the app and the hidden prover
 * page, and a full proof through the app's prover host. Behind the host, the page is played by Node: it receives exactly
 * the injected request the WebView would get and runs the same shared job (@omega/privacy runProveJob with snarkjs), so
 * the inputs, files and answers are the WebView path's. The proof is then checked with the pinned verification key.
 * The same page in a real browser engine: test/privacyProver.chromium.test.ts (opt-in).
 */
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as snarkjs from 'snarkjs';
import { KeysError, proveInWorker, ragequitInput, type ProveJob, type ProveMsg, type ProvingKeys } from '@omega/privacy';
import { KEYS_MANIFEST_SHA256, KEYS_MANIFEST_TEXT } from '../src/privacy/keysManifest.generated';
import { PROVER_PAGE_HTML, PROVER_PAGE_SHA256 } from '../src/privacy/proverPage.generated';
import { phoneProvingKeys, PRIVACY_KEYS_BASE } from '../src/privacy/phoneKeys';
import { KeyCache } from '../src/privacy/keyCache';
import { maskNumbers, PAGE_FILE, parsePageMessage, proveScript } from '../src/privacy/proverProtocol';
import { phoneProverWorker, type ProverPage } from '../src/privacy/proverHost';
import { diskFs, nodePage, sha, WEB_KEYS } from './privacyTestDevice';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const keys = () => phoneProvingKeys(4663);

describe('pinned key list (src/privacy/phoneKeys.ts)', () => {
  it('is the web app’s published list, byte for byte, with its sha256 as the pin', () => {
    const web = fs.readFileSync(path.join(WEB_KEYS, 'manifest.json'), 'utf8');
    expect(KEYS_MANIFEST_TEXT).toBe(web);
    expect(KEYS_MANIFEST_SHA256).toBe(sha(web));
    const k = keys();
    expect(k.base).toBe('https://app.omegavault.tech/privacy/keys/');
    expect(Object.keys(k.manifest.circuits).sort()).toEqual(['ragequit_main', 'withdraw_main', 'withdraw_pq_main']);
  });

  it('refuses a changed list, a bad pin, another chain and a non-https base', () => {
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return (e as KeysError).code;
      }
      return 'ok';
    };
    expect(code(() => phoneProvingKeys(4663, KEYS_MANIFEST_TEXT.replace('"chainId": 4663', '"chainId": 4664')))).toBe('hash_mismatch');
    expect(code(() => phoneProvingKeys(4663, KEYS_MANIFEST_TEXT, 'nope'))).toBe('bad_pin');
    expect(code(() => phoneProvingKeys(1))).toBe('wrong_chain');
    expect(code(() => phoneProvingKeys(4663, KEYS_MANIFEST_TEXT, KEYS_MANIFEST_SHA256, 'http://evil.example/keys/'))).toBe('bad_manifest');
  });

  it('the circuit programs shipped in the app are exactly the listed ones', () => {
    const src = fs.readFileSync(path.resolve(HERE, '../src/privacy/circuitAssets.generated.ts'), 'utf8');
    const listed = Object.values(keys().manifest.circuits).map((c) => c.wasm.file).sort();
    expect([...src.matchAll(/'([a-z_]+\.[0-9a-f]{16}\.wasm)': require\('\.\.\/\.\.\/\.\.\/web\/public\/privacy\/keys\/\1'\)/g)].map((m) => m[1]).sort()).toEqual(listed);
    for (const f of listed) expect(fs.existsSync(path.join(WEB_KEYS, f))).toBe(true);
    // Metro ships them as assets from that one folder of the web app.
    const metro = fs.readFileSync(path.resolve(HERE, '../metro.config.js'), 'utf8');
    expect(metro).toContain("'../web/public/privacy/keys'");
    expect(metro).toMatch(/assetExts = \[\.\.\.config\.resolver\.assetExts, 'wasm'\]/);
  });
});

describe('the prover page (src/privacy/proverPage.generated.ts)', () => {
  it('matches its recorded sha256 and is one self-contained file', () => {
    expect(sha(PROVER_PAGE_HTML)).toBe(PROVER_PAGE_SHA256);
    expect(PROVER_PAGE_HTML).not.toMatch(/<script[^>]+src=/i);
    expect(PROVER_PAGE_HTML).not.toMatch(/<link\b/i);
    expect(PROVER_PAGE_HTML.match(/<script>/g)).toHaveLength(1);
  });

  it('has no network: its content security policy allows only its own folder', () => {
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(PROVER_PAGE_HTML)![1]!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toMatch(/connect-src file: blob: data:;/);
    expect(csp).not.toMatch(/https?:|\*/);
  });

  it('reads only key files next to it, and runs one job per page', () => {
    const src = fs.readFileSync(path.resolve(HERE, '../src/privacy/page/proverPage.ts'), 'utf8');
    expect(src).toContain('const LOCAL_FILE = /^keys\\/[a-z_]{3,40}\\.[0-9a-f]{16}\\.(wasm|zkey|vkey\\.json)$/;');
    expect(src).toContain("if (used) return post({ t: 'error', id, message: 'this prover page already ran a job' });");
    expect(src).not.toMatch(/console\./);
  });
});

describe('message protocol (src/privacy/proverProtocol.ts)', () => {
  const proof = Array.from({ length: 24 }, (_, i) => String(i + 1));

  it('accepts the four page messages and nothing else', () => {
    expect(parsePageMessage('{"t":"ready"}')).toEqual({ t: 'ready' });
    expect(parsePageMessage('{"t":"progress","id":"j1","step":"prove"}')).toEqual({ t: 'progress', id: 'j1', step: 'prove' });
    expect(parsePageMessage(JSON.stringify({ t: 'proved', id: 'j1', proof, publicSignals: ['1', '2'], ms: 5 }))).toMatchObject({ t: 'proved', ms: 5 });
    for (const bad of [
      'not json',
      '{"t":"proved","id":"j1","proof":["1"],"publicSignals":["1"],"ms":1}',
      JSON.stringify({ t: 'proved', id: 'j1', proof: [...proof.slice(0, 23), '0x1'], publicSignals: ['1'], ms: 1 }),
      JSON.stringify({ t: 'proved', id: 'j1', proof, publicSignals: ['1'], ms: 1, extra: 1 }),
      '{"t":"progress","id":"j1","step":"upload"}',
      '{"t":"eval","code":"x"}',
      42,
      null,
    ])
      expect(parsePageMessage(bad)).toBeNull();
  });

  it('masks long numbers (note secrets) in error messages and cuts them short', () => {
    const secret = '19283746501928374650192837465019283746501928374650';
    const m = parsePageMessage(JSON.stringify({ t: 'error', id: 'j1', message: `Assert failed: existingSecret=${secret} ${'x'.repeat(500)}` }));
    expect(m && m.t === 'error' ? m.message : '').not.toContain(secret);
    expect(m && m.t === 'error' ? m.message.length : 0).toBeLessThanOrEqual(300);
    expect(maskNumbers('a 1234567890123456 b 42')).toBe('a … b 42');
  });

  it('injects the job as a JSON string literal: no code from the job runs, only the page’s own entry point', () => {
    const k = keys();
    const c = k.manifest.circuits.ragequit_main;
    const job: ProveJob = { circuit: 'ragequit_main', input: { value: '1', label: '2', context: '3', nullifier: "4');alert(1);('", secret: '5\u2028' }, files: { wasm: { url: `keys/${c.wasm.file}`, sha256: c.wasm.sha256 }, zkey: { url: `keys/${c.zkey.file}`, sha256: c.zkey.sha256 }, vkey: { url: `keys/${c.vkey.file}`, sha256: c.vkey.sha256 } }, threads: 1 };
    const script = proveScript('j1', job);
    const got: string[] = [];
    const window = { __omegaProver: (s: string) => got.push(s) };
    new Function('window', script)(window);
    expect(script.endsWith(';true;')).toBe(true);
    expect(got).toHaveLength(1);
    expect(JSON.parse(got[0]!)).toEqual({ t: 'prove', id: 'j1', job });
    // Only key files next to the page; never a URL.
    expect(() => proveScript('j1', { ...job, files: { ...job.files, zkey: { url: 'https://evil.example/x.zkey', sha256: c.zkey.sha256 } } })).toThrow(/own key files/);
    expect(() => proveScript('j1', { ...job, files: { ...job.files, wasm: { url: '../x.wasm', sha256: c.wasm.sha256 } } })).toThrow(/own key files/);
    expect(() => proveScript('bad id!', job)).toThrow();
    expect(PAGE_FILE.test(`keys/${c.zkey.file}`)).toBe(true);
  });
});

describe('key cache (src/privacy/keyCache.ts)', () => {
  it('downloads each key once, copies circuit programs only from the app, and reuses checked files', async () => {
    const { cfs, calls, dir } = diskFs();
    const progress: string[] = [];
    const cache = new KeyCache(cfs, (p) => progress.push(`${p.kind}:${p.state}`));
    const k = keys();
    const files = await cache.ensureCircuit(k, 'ragequit_main');
    const c = k.manifest.circuits.ragequit_main;
    expect(files).toEqual({ wasm: { url: `keys/${c.wasm.file}`, sha256: c.wasm.sha256 }, zkey: { url: `keys/${c.zkey.file}`, sha256: c.zkey.sha256 }, vkey: { url: `keys/${c.vkey.file}`, sha256: c.vkey.sha256 } });
    expect(calls.download.sort()).toEqual([`${PRIVACY_KEYS_BASE}${c.vkey.file}`, `${PRIVACY_KEYS_BASE}${c.zkey.file}`].sort());
    expect(calls.copy).toEqual([c.wasm.file]);
    expect(fs.readdirSync(dir).sort()).toEqual([c.wasm.file, c.zkey.file, c.vkey.file].sort());
    expect(progress).toContain('zkey:downloading');
    // Second use: nothing downloaded or copied again (files are re-hashed, not re-fetched).
    await cache.ensureCircuit(k, 'ragequit_main');
    expect(calls.download).toHaveLength(2);
    expect(calls.copy).toHaveLength(1);
    expect(await cache.missingBytes(k, ['ragequit_main'])).toBe(0);
    expect(await cache.missingBytes(k, ['withdraw_main'])).toBe(k.manifest.circuits.withdraw_main.zkey.bytes + k.manifest.circuits.withdraw_main.vkey.bytes);
  });

  it('refuses and deletes a download whose sha256 differs from the pinned list (nothing is kept)', async () => {
    const k = keys();
    const c = k.manifest.circuits.ragequit_main;
    const real = fs.readFileSync(path.join(WEB_KEYS, c.zkey.file));
    const swapped = Buffer.from(real);
    swapped[1000] = swapped[1000]! ^ 1;
    const { cfs, dir } = diskFs((f) => (f === c.zkey.file ? swapped : fs.readFileSync(path.join(WEB_KEYS, f))));
    const cache = new KeyCache(cfs);
    const e = await cache.ensure(k, c.zkey, 'zkey').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(KeysError);
    expect((e as KeysError).code).toBe('hash_mismatch');
    expect(fs.readdirSync(dir)).toEqual([]);
    // A truncated or oversized download is refused the same way.
    const { cfs: cfs2, dir: dir2 } = diskFs((f) => (f === c.zkey.file ? Buffer.concat([real, Buffer.from([0])]) : null));
    const e2 = await new KeyCache(cfs2).ensure(k, c.zkey, 'zkey').catch((x: unknown) => x);
    expect((e2 as KeysError).code).toBe('too_large');
    expect(fs.readdirSync(dir2)).toEqual([]);
  });

  it('a cached file damaged later is deleted and downloaded again', async () => {
    const { cfs, calls, dir } = diskFs();
    const cache = new KeyCache(cfs);
    const k = keys();
    const z = k.manifest.circuits.ragequit_main.zkey;
    await cache.ensure(k, z, 'zkey');
    const f = path.join(dir, z.file);
    const b = fs.readFileSync(f);
    b[5] = b[5]! ^ 0xff;
    fs.writeFileSync(f, b);
    await cache.ensure(k, z, 'zkey');
    expect(calls.download).toHaveLength(2);
    expect(sha(fs.readFileSync(f))).toBe(z.sha256);
  });

  it('never downloads a circuit program, and prunes files that are not in the key list', async () => {
    const { cfs, calls, dir } = diskFs();
    const k = keys();
    const w = { ...k.manifest.circuits.ragequit_main.wasm, file: 'other_main.0123456789abcdef.wasm' };
    const e = await new KeyCache(cfs).ensure(k, w, 'wasm').catch((x: unknown) => x);
    expect((e as KeysError).code).toBe('hash_mismatch');
    expect(calls.download).toEqual([]);
    fs.writeFileSync(path.join(dir, 'old_main.0123456789abcdef.zkey'), 'x');
    fs.writeFileSync(path.join(dir, 'x.part'), 'x');
    expect((await new KeyCache(cfs).prune(k)).sort()).toEqual(['old_main.0123456789abcdef.zkey', 'x.part']);
  });

  it('refuses a key list entry with an unexpected file name', async () => {
    const { cfs } = diskFs();
    const k = keys();
    const e = await new KeyCache(cfs).ensure(k, { ...k.manifest.circuits.ragequit_main.vkey, file: '../evil.vkey.json' }, 'vkey').catch((x: unknown) => x);
    expect((e as KeysError).code).toBe('bad_manifest');
  });
});

const RAGEQUIT = ragequitInput({ circuit: 'ragequit_main', value: '10000000000000000', label: '123456789', context: '42', nullifier: '987654321', secret: '192837465' });

describe('prover host: the shared prover → phone worker → prover page → proof (src/privacy/proverHost.ts)', () => {
  it('makes a ragequit proof that verifies against the pinned verification key, and closes the page', async () => {
    const { cfs, dir } = diskFs();
    const cache = new KeyCache(cfs);
    const page = nodePage(dir);
    const k = keys();
    const steps: string[] = [];
    const r = await proveInWorker(k, 'ragequit_main', RAGEQUIT, (s) => steps.push(s), () => phoneProverWorker({ cache, keys: () => k, page }));
    expect(steps).toEqual(['download', 'prove']);
    expect(r.proof).toHaveLength(24);
    expect(r.publicSignals).toHaveLength(5);
    expect(r.publicSignals[2]).toBe('10000000000000000');
    expect(page.opened).toBe(1);
    expect(page.closed).toBe(1);
    // The request named only page-relative key files (no URL, no network).
    expect(page.log[1]).toMatch(/^job ragequit_main keys\/ragequit_main\.[0-9a-f]{16}\.zkey$/);
    // Independent check with the pinned verification key (snarkjs, not the page's own check).
    const vkey = JSON.parse(fs.readFileSync(path.join(WEB_KEYS, k.manifest.circuits.ragequit_main.vkey.file), 'utf8'));
    const words = r.proof.map((x) => BigInt(x));
    const proofObj = { A: [words[0], words[1], 1n], B: [words[2], words[3], 1n], C: [words[4], words[5], 1n], Z: [words[6], words[7], 1n], T1: [words[8], words[9], 1n], T2: [words[10], words[11], 1n], T3: [words[12], words[13], 1n], Wxi: [words[14], words[15], 1n], Wxiw: [words[16], words[17], 1n], eval_a: words[18], eval_b: words[19], eval_c: words[20], eval_s1: words[21], eval_s2: words[22], eval_zw: words[23], protocol: 'plonk', curve: 'bn128' };
    const str = (x: unknown): unknown => (Array.isArray(x) ? x.map(str) : typeof x === 'bigint' ? x.toString() : x);
    expect(await snarkjs.plonk.verify(vkey, r.publicSignals, Object.fromEntries(Object.entries(proofObj).map(([a, b]) => [a, str(b)])))).toBe(true);
  }, 120_000);

  it('a crashed page (out of memory) is an error, never a hang', async () => {
    const { cfs, dir } = diskFs();
    const k = keys();
    const page = nodePage(dir, { crash: true });
    const e = await proveInWorker(k, 'ragequit_main', RAGEQUIT, () => undefined, () => phoneProverWorker({ cache: new KeyCache(cfs), keys: () => k, page })).catch((x: unknown) => x);
    expect(String((e as Error).message)).toMatch(/prover page stopped \(the system stopped it/);
    expect(page.closed).toBe(1);
  }, 60_000);

  it('a key file the page finds damaged is refused, reported and deleted from the cache', async () => {
    const { cfs, dir } = diskFs();
    const k = keys();
    const page = nodePage(dir, { damage: true });
    const forget = vi.spyOn(KeyCache.prototype, 'forget');
    const e = await proveInWorker(k, 'ragequit_main', RAGEQUIT, () => undefined, () => phoneProverWorker({ cache: new KeyCache(cfs), keys: () => k, page })).catch((x: unknown) => x);
    expect(String((e as Error).message)).toMatch(/does not match its pinned fingerprint/);
    expect(forget).toHaveBeenCalledWith(k.manifest.circuits.ragequit_main.zkey.file);
    expect(fs.existsSync(path.join(dir, k.manifest.circuits.ragequit_main.zkey.file))).toBe(false);
    forget.mockRestore();
  }, 60_000);

  it('a page that never starts times out; a job for files outside the key list is refused before any page opens', async () => {
    const { cfs } = diskFs();
    const k = keys();
    const silent: ProverPage & { closed: number } = { closed: 0, open: () => undefined, inject: () => undefined, close: () => void silent.closed++ };
    const e = await proveInWorker(k, 'ragequit_main', RAGEQUIT, () => undefined, () => phoneProverWorker({ cache: new KeyCache(cfs), keys: () => k, page: silent, readyTimeoutMs: 50 })).catch((x: unknown) => x);
    expect(String((e as Error).message)).toMatch(/did not start/);
    const other: ProvingKeys = { ...k, manifest: { ...k.manifest, circuits: { ...k.manifest.circuits, ragequit_main: { ...k.manifest.circuits.ragequit_main, zkey: { ...k.manifest.circuits.ragequit_main.zkey, sha256: 'f'.repeat(64) } } } } };
    const opened = vi.fn();
    const e2 = await proveInWorker(other, 'ragequit_main', RAGEQUIT, () => undefined, () => phoneProverWorker({ cache: new KeyCache(cfs), keys: () => k, page: { open: opened, inject: () => undefined, close: () => undefined } })).catch((x: unknown) => x);
    expect(String((e2 as Error).message)).toMatch(/other key files than the pinned key list/);
    expect(opened).not.toHaveBeenCalled();
  });

  it('the worker reports nothing after terminate (the shared prover ends the job)', async () => {
    const { cfs, dir } = diskFs();
    const k = keys();
    const page = nodePage(dir);
    const w = phoneProverWorker({ cache: new KeyCache(cfs), keys: () => k, page });
    const seen: ProveMsg[] = [];
    (w as unknown as { onmessage: (e: { data: ProveMsg }) => void }).onmessage = (e) => seen.push(e.data);
    const c = k.manifest.circuits.ragequit_main;
    w.postMessage({ circuit: 'ragequit_main', input: RAGEQUIT, files: { wasm: { url: '', sha256: c.wasm.sha256 }, zkey: { url: '', sha256: c.zkey.sha256 }, vkey: { url: '', sha256: c.vkey.sha256 } }, threads: 1 } satisfies ProveJob);
    w.terminate();
    await new Promise((r) => setTimeout(r, 300));
    expect(seen).toEqual([]);
  });
});
