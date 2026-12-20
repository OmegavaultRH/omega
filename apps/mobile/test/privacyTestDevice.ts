/**
 * Test stand-ins for the phone's device layer (src/privacy/device.ts and ProverWebView.tsx), shared by the privacy
 * tests: the key folder as a folder on disk (downloads served from the web app's published key files) and the prover
 * page played by Node. The page receives exactly the injected request the WebView gets and answers as
 * src/privacy/page/proverPage.ts does (one job, @omega/privacy runProveJob with snarkjs, files read from the page's
 * folder by their relative path).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as snarkjs from 'snarkjs';
import { runProveJob, type ProveJob } from '@omega/privacy';
import { PRIVACY_KEYS_BASE } from '../src/privacy/phoneKeys';
import type { CacheFs } from '../src/privacy/keyCache';
import { PAGE_FILE } from '../src/privacy/proverProtocol';
import type { ProverPage } from '../src/privacy/proverHost';

export const WEB_KEYS = path.resolve(__dirname, '../../web/public/privacy/keys');
export const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');

export /** The phone's key folder, as a folder on disk; downloads come from the web app's published files (or a stand-in). */
function diskFs(serve: (file: string) => Buffer | null = (f) => (fs.existsSync(path.join(WEB_KEYS, f)) ? fs.readFileSync(path.join(WEB_KEYS, f)) : null)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omega-keys-'));
  const calls = { download: [] as string[], copy: [] as string[] };
  const p = (n: string) => path.join(dir, n);
  const cfs: CacheFs = {
    size: async (n) => (fs.existsSync(p(n)) ? fs.statSync(p(n)).size : null),
    sha256: async (n) => sha(fs.readFileSync(p(n))),
    remove: async (n) => fs.rmSync(p(n), { force: true }),
    rename: async (a, b) => fs.renameSync(p(a), p(b)),
    async download(url, n) {
      calls.download.push(url);
      if (!url.startsWith(PRIVACY_KEYS_BASE)) throw new Error('unexpected host');
      const b = serve(url.slice(PRIVACY_KEYS_BASE.length));
      if (!b) throw new Error('404');
      fs.writeFileSync(p(n), b);
    },
    async copyBundled(file, n) {
      calls.copy.push(file);
      if (!/\.wasm$/.test(file) || !fs.existsSync(path.join(WEB_KEYS, file))) return false;
      fs.copyFileSync(path.join(WEB_KEYS, file), p(n));
      return true;
    },
    list: async () => fs.readdirSync(dir),
  };
  return { dir, cfs, calls };
}


export /**
 * The prover page played by Node: it answers the injected request exactly as src/privacy/page/proverPage.ts does
 * (one job, runProveJob with snarkjs, files read from the page's folder by their relative path).
 */
function nodePage(dir: string, opts: { crash?: boolean; damage?: boolean } = {}) {
  const log: string[] = [];
  const page: ProverPage & { log: string[]; opened: number; closed: number } = {
    log,
    opened: 0,
    closed: 0,
    open(onRaw, onGone) {
      page.opened++;
      let used = false;
      const post = (m: object) => setTimeout(() => onRaw(JSON.stringify(m)), 0);
      const fetchFn = (async (url: string) => {
        const rel = String(url);
        if (!PAGE_FILE.test(rel)) throw new Error('outside the page folder');
        let b = fs.readFileSync(path.join(dir, rel.slice('keys/'.length)));
        if (opts.damage && rel.endsWith('.zkey')) b = Buffer.concat([b.subarray(0, 100), Buffer.from([b[100]! ^ 1]), b.subarray(101)]);
        return new Response(b);
      }) as unknown as typeof fetch;
      const window = {
        __omegaProver(json: string) {
          const msg = JSON.parse(json) as { t: string; id: string; job: ProveJob };
          log.push(`job ${msg.job.circuit} ${msg.job.files.zkey.url}`);
          if (used) return post({ t: 'error', id: msg.id, message: 'this prover page already ran a job' });
          used = true;
          if (opts.crash) return setTimeout(() => onGone('the system stopped it, usually for lack of memory'), 0);
          void runProveJob(msg.job, { plonk: snarkjs.plonk as never, setupCurve: async () => undefined, fetchFn }, (m) => post({ ...m, id: msg.id }));
        },
      };
      page.inject = (script: string) => {
        log.push('inject');
        new Function('window', script)(window);
      };
      post({ t: 'ready' });
    },
    inject() {
      throw new Error('not open');
    },
    close() {
      page.closed++;
    },
  };
  return page;
}

