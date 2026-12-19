// Local stand-ins for the two web contexts the extension talks to (E2E only):
//   /handoff  — the Omega web app handoff page (a local stand-in for the hosted one). It reads the job through
//               externally_connectable and reports a transaction hash. It has NO wallet: the hash is synthetic and
//               never broadcast. It exists to prove the extension's no-re-sign / resume guarantees.
//   /dapp     — a dApp that discovers EIP-6963 providers and asks "Omega (review only)" to review an approval.
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';

// The web app's published proving keys (privacy e2e: the extension downloads and pin-checks them like in production).
const KEYS_DIR = resolve(import.meta.dirname, '../../web/public/privacy/keys');

// Web app Privacy page stand-in: the extension's "Send privately" opens it with the receive code in the fragment.
const PRIVACY = `<!doctype html><meta charset="utf-8"><title>Omega web app privacy (E2E stub)</title><p>Privacy stub. The fragment never reaches this server.</p>`;

const HANDOFF = `<!doctype html><meta charset="utf-8"><title>Omega web app (E2E stub)</title>
<style>body{font:14px system-ui;background:#F1EEE6;color:#141412;padding:24px;max-width:560px}pre{white-space:pre-wrap;word-break:break-all;background:#fff;padding:8px;border:1px solid #ccc}</style>
<h1>Omega web app — E2E stub</h1><p>No wallet here. Reports a synthetic hash that is never broadcast.</p>
<pre id="out">…</pre>
<script>
const p = new URLSearchParams(location.hash.slice(1));
const ext = p.get('ext'), jobId = p.get('job'), token = p.get('t');
const out = document.getElementById('out');
const send = (type, payload) => new Promise((res) => chrome.runtime.sendMessage(ext, { v: 1, id: 'web_' + Math.random().toString(16).slice(2, 14), type, payload }, res));
(async () => {
  const got = await send('handoff.get', { jobId, token });
  window.__got = got;
  out.textContent = JSON.stringify(got, null, 2);
  if (!got.ok) { document.title = 'refused:' + got.error.code; return; }
  if (new URLSearchParams(location.search).get('auto') === '0') return;
  const hash = '0x' + Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
  const rep = await send('handoff.report', { jobId, token, txHash: hash, chainId: got.data.tx.chainId });
  window.__rep = rep; window.__hash = hash;
  out.textContent += '\\n\\nreported ' + hash + '\\n' + JSON.stringify(rep);
  document.title = 'reported:' + (rep.ok ? rep.data.state : rep.error.code);
})();
</script>`;

const DAPP = `<!doctype html><meta charset="utf-8"><title>E2E dApp</title>
<style>body{font:14px system-ui;padding:24px}</style><h1>E2E dApp</h1><ul id="w"></ul><pre id="r"></pre>
<script>
window.__providers = [];
window.addEventListener('eip6963:announceProvider', (e) => { window.__providers.push(e.detail); const li = document.createElement('li'); li.textContent = e.detail.info.name + ' (' + e.detail.info.rdns + ')'; document.getElementById('w').append(li); });
window.dispatchEvent(new Event('eip6963:requestProvider'));
window.__review = async () => {
  const p = window.__providers.find((x) => x.info.rdns === 'local.omega.review-only');
  if (!p) return { error: 'no provider' };
  let accounts;
  try { await p.provider.request({ method: 'eth_requestAccounts' }); } catch (e) { accounts = e.code; }
  // approve(spender, 2^256-1) on USDG — an unlimited approval to an unknown spender
  const data = '0x095ea7b3' + '000000000000000000000000' + 'de00000000000000000000000000000000000ae1' + 'f'.repeat(64);
  const r = await p.provider.request({ method: 'omega_reviewTransaction', params: [{ to: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', data, value: '0', chainId: 4663 }] });
  return { accountsError: accounts, review: r, ethereum: typeof window.ethereum };
};
</script>`;

// Red-team page: a granted top page that hosts a sandboxed iframe, a same-origin
// child frame and an about:blank child, each trying to reach the review relay by forging the inpage protocol.
const ATTACK = `<!doctype html><meta charset="utf-8"><title>E2E attack page</title><h1>attack</h1>
<script>
window.__forge = (w) => w.postMessage({ source: 'omega-review-inpage', v: 1, id: 'forged' + Math.random().toString(16).slice(2, 12), method: 'omega_reviewTransaction', tx: { to: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', data: '0x', value: '0', chainId: 4663 } }, '*');
const childJs = "parent.postMessage({ source: 'omega-review-inpage', v: 1, id: 'forgedchild01', method: 'omega_reviewTransaction', tx: { to: '0x5fc5360d0400a0fd4f2af552add042d716f1d168' } }, '*');"
  + "window.addEventListener('eip6963:announceProvider', () => parent.postMessage('child-saw-provider', '*'));"
  + "window.dispatchEvent(new Event('eip6963:requestProvider'));";
const sandboxed = document.createElement('iframe');
sandboxed.setAttribute('sandbox', 'allow-scripts');
sandboxed.srcdoc = '<script>' + childJs + '<' + '/script>';
const child = document.createElement('iframe');
child.src = '/dapp';
const blank = document.createElement('iframe');
document.body.append(sandboxed, child, blank);
blank.contentWindow.eval(childJs);
window.__childProviders = () => child.contentWindow.__providers.length;
window.__msgs = [];
window.addEventListener('message', (e) => window.__msgs.push(typeof e.data === 'string' ? e.data : e.data?.source + ':' + e.data?.id));
</script>`;

// Address-poisoning attack page: a granted dApp asks for reviews that pay a vanity lookalike of an address-book entry
// (same first and last 4 hex characters). The calldata is passed in by the runner; this page only relays it.
const POISON = `<!doctype html><meta charset="utf-8"><title>E2E poisoning page</title><h1>poison</h1><ul id="w"></ul>
<script>
window.__providers = [];
window.addEventListener('eip6963:announceProvider', (e) => window.__providers.push(e.detail));
window.dispatchEvent(new Event('eip6963:requestProvider'));
window.__reviewTx = async (tx) => {
  const p = window.__providers.find((x) => x.info.rdns === 'local.omega.review-only');
  if (!p) return { error: 'no provider' };
  try { return { ok: await p.provider.request({ method: 'omega_reviewTransaction', params: [tx] }) }; } catch (e) { return { error: e.data?.code ?? String(e.code) }; }
};
</script>`;

// Wallet dApp (Firefox e2e, usable from any runner): finds the "Omega" wallet provider through EIP-6963 and drives
// connect / personal_sign / switch chain / eth_sendTransaction. Results land in window.__out[name] so a driver without
// promise support can poll them. Synthetic only: the transaction it asks for is rejected in the approval window.
const WALLET_DAPP = `<!doctype html><meta charset="utf-8"><title>E2E wallet dApp</title>
<style>body{font:14px system-ui;padding:24px}</style><h1>E2E wallet dApp</h1><ul id="w"></ul><pre id="r"></pre>
<script>
window.__providers = [];
window.__out = {};
window.addEventListener('eip6963:announceProvider', (e) => { window.__providers.push(e.detail); const li = document.createElement('li'); li.textContent = e.detail.info.name + ' (' + e.detail.info.rdns + ')'; document.getElementById('w').append(li); });
window.dispatchEvent(new Event('eip6963:requestProvider'));
const wallet = () => window.__providers.find((x) => x.info.rdns === 'tech.omegavault.wallet');
const run = (name, fn) => { window.__out[name] = { pending: true }; Promise.resolve().then(fn).then((v) => { window.__out[name] = { ok: true, v }; }, (e) => { window.__out[name] = { ok: false, code: e && e.code, message: String(e && e.message || e) }; }); };
const hex = (s) => '0x' + Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, '0')).join('');
window.__connect = () => run('connect', () => wallet().provider.request({ method: 'eth_requestAccounts' }));
window.__chain = () => run('chain', () => wallet().provider.request({ method: 'eth_chainId' }));
window.__sign = (text) => run('sign', async () => { const [a] = await wallet().provider.request({ method: 'eth_accounts' }); return { account: a, sig: await wallet().provider.request({ method: 'personal_sign', params: [hex(text), a] }) }; });
window.__switch = (id) => run('switch', () => wallet().provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: id }] }));
window.__tx = (to) => run('tx', async () => { const [a] = await wallet().provider.request({ method: 'eth_accounts' }); return wallet().provider.request({ method: 'eth_sendTransaction', params: [{ from: a, to, value: '0x0' }] }); });
window.__call = (to, data, value) => run('call', async () => { const [a] = await wallet().provider.request({ method: 'eth_accounts' }); return wallet().provider.request({ method: 'eth_sendTransaction', params: [{ from: a, to, data, value: value || '0x0' }] }); });
window.__state = () => JSON.stringify({ providers: window.__providers.map((p) => p.info.rdns), ethereum: typeof window.ethereum, out: window.__out });
</script>`;

// Web app swap page stand-in: the extension's any-token "Continue on the Omega website" opens /swap?in=&out=&amount=.
const SWAP = `<!doctype html><meta charset="utf-8"><title>Omega web swap (E2E stub)</title><p>Swap page stub. No wallet here.</p>`;

export function startServer(port = 4317) {
  const srv = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    // Local stand-in for the Omega API's creator token pictures (dev/e2e builds point OMEGA_API_URL here): nothing by
    // default. The token-picture e2e step intercepts these requests with its own answers.
    if (u.pathname.startsWith('/v1/token-logo/')) {
      return res.writeHead(404, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }).end(JSON.stringify({ error: { code: 'not_found', message: 'No creator picture for this token.' } }));
    }
    if (u.pathname.startsWith('/privacy/keys/')) {
      const f = join(KEYS_DIR, basename(u.pathname));
      if (!existsSync(f)) return res.writeHead(404, { 'access-control-allow-origin': '*' }).end();
      return res.writeHead(200, { 'content-type': f.endsWith('.json') ? 'application/json' : 'application/octet-stream', 'access-control-allow-origin': '*' }).end(readFileSync(f));
    }
    const body = u.pathname === '/handoff' ? HANDOFF : u.pathname === '/privacy' ? PRIVACY : u.pathname === '/swap' ? SWAP : u.pathname === '/dapp' ? DAPP : u.pathname === '/attack' ? ATTACK : u.pathname === '/poison' ? POISON : u.pathname === '/wallet-dapp' ? WALLET_DAPP : null;
    if (!body) return res.writeHead(u.pathname === '/favicon.ico' ? 204 : 404).end();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
  });
  return new Promise((r) => srv.listen(port, '127.0.0.1', () => r(srv)));
}
