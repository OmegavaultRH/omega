// Browser-side mocks injected with page.addInitScript. Nothing here can broadcast to a public network:
//  - mode 'reject': eth_sendTransaction is recorded and rejected with EIP-1193 4001.
//  - mode 'hash':   recorded and answered with a synthetic hash (never sent anywhere).
//  - mode 'anvil':  forwarded to the local anvil at 127.0.0.1:8545 only (chain 31337).
//  - mode 'rpc':    EVERY request (reads and sends) goes to window.__e2eRpc, a function the Node test exposes that
//                   forwards only to its own local anvil (127.0.0.1). Used for a local fork with o.rpcChainId; on any
//                   other chain the mock refuses (4901), like a wallet that is on the wrong network.
// eth_signTypedData_v4: 'anvil' forwards to anvil (its unlocked dev account); otherwise, when the test exposed
// window.__e2eSignTypedData (a synthetic key held by the Node test runner), that signs; else it is rejected (4001).
// Every typed-data request is recorded in window.__signedTypedData.
// wallet_switchEthereumChain: switches and is recorded in window.__chainSwitches. o.refuseSwitch: true = the user always
// says no (4001) and the wallet stays where it is; a number N = the first N requests are refused, later ones switch.
export function mockWalletScript(opts) {
  return `(() => {
    const o = ${JSON.stringify(opts)};
    let chainId = o.chainId;
    const listeners = {};
    window.__sentTx = [];
    window.__walletCalls = [];
    window.__chainSwitches = [];
    window.__signedTypedData = [];
    window.__walletBatches = [];
    const batches = {};
    const emit = (ev, v) => (listeners[ev] || []).forEach((l) => l(v));
    const err = (code, message) => Object.assign(new Error(message), { code });
    const provider = {
      isMockWallet: true,
      async request({ method, params }) {
        window.__walletCalls.push(method);
        // EIP-5792 (o.batch): capabilities report atomic batches; in 'rpc' mode wallet_sendCalls runs the calls in order on
        // the LOCAL fork (stops at the first failure); otherwise it is recorded and rejected (4001).
        if (method === 'wallet_getCapabilities') {
          if (!o.batch) throw err(4200, 'mock wallet: unsupported wallet_getCapabilities');
          return { [chainId]: { atomic: { status: 'supported' } } };
        }
        if (o.batch && method === 'wallet_sendCalls') {
          const req = params[0];
          window.__walletBatches.push(req);
          if (String(req.from).toLowerCase() !== String(o.account).toLowerCase()) throw err(4100, 'mock wallet: wrong sender');
          if (o.mode !== 'rpc' || typeof window.__e2eRpc !== 'function') throw err(4001, 'User rejected the request.');
          if (req.chainId !== o.rpcChainId) throw err(4901, 'mock wallet: wrong chain');
          const id = '0x' + String(window.__walletBatches.length).padStart(64, '0');
          const receipts = [];
          for (const call of req.calls) {
            const h = await window.__e2eRpc('eth_sendTransaction', [{ from: o.account, to: call.to, data: call.data || '0x', value: call.value || '0x0' }]);
            if (h.error) throw err(-32603, h.error.message);
            let r = null;
            for (let i = 0; i < 100 && !r; i++) { r = (await window.__e2eRpc('eth_getTransactionReceipt', [h.result])).result; if (!r) await new Promise((x) => setTimeout(x, 100)); }
            receipts.push(r);
            if (!r || r.status !== '0x1') break;
          }
          batches[id] = receipts;
          return { id };
        }
        if (o.batch && method === 'wallet_getCallsStatus') {
          const r = batches[params[0]];
          if (!r) throw err(5730, 'unknown bundle');
          return { version: '2.0.0', id: params[0], chainId, atomic: true, status: r.every((x) => x && x.status === '0x1') ? 200 : 500, receipts: r };
        }
        const local = ['eth_requestAccounts', 'eth_accounts', 'eth_chainId', 'wallet_switchEthereumChain', 'wallet_addEthereumChain'];
        if (o.mode === 'rpc' && !local.includes(method)) {
          if (typeof window.__e2eRpc !== 'function') throw err(4200, 'mock wallet: no local fork bridge');
          if (chainId !== o.rpcChainId) throw err(4901, 'mock wallet: not connected to the local fork chain');
          if (method === 'eth_sendTransaction') {
            window.__sentTx.push(params[0]);
            if (String(params[0].from).toLowerCase() !== String(o.account).toLowerCase()) throw err(4100, 'mock wallet: wrong sender');
          }
          const r = await window.__e2eRpc(method, params || []);
          if (r.error) throw err(r.error.code ?? -32603, r.error.message);
          return r.result;
        }
        switch (method) {
          case 'eth_requestAccounts': case 'eth_accounts': return [o.account];
          case 'eth_chainId': return chainId;
          case 'wallet_switchEthereumChain': window.__chainSwitches.push(params[0].chainId); if (o.refuseSwitch === true || window.__chainSwitches.length <= (o.refuseSwitch || 0)) throw err(4001, 'User rejected the request.'); chainId = params[0].chainId; emit('chainChanged', chainId); return null;
          case 'wallet_addEthereumChain': return null;
          case 'eth_sendTransaction': {
            window.__sentTx.push(params[0]);
            if (o.mode === 'hash') return '0x' + 'e2'.repeat(32);
            if (o.mode === 'anvil') {
              if (chainId !== '0x7a69') throw err(4901, 'mock wallet forwards only to local anvil');
              const r = await fetch('http://127.0.0.1:8545', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((x) => x.json());
              if (r.error) throw err(-32603, r.error.message);
              return r.result;
            }
            throw err(4001, 'User rejected the request.');
          }
          case 'eth_signTypedData_v4': {
            window.__signedTypedData.push(params[1]);
            if (String(params[0]).toLowerCase() !== String(o.account).toLowerCase()) throw err(4100, 'mock wallet: wrong signer');
            if (o.mode === 'anvil') {
              const r = await fetch('http://127.0.0.1:8545', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((x) => x.json());
              if (r.error) throw err(-32603, r.error.message);
              return r.result;
            }
            if (o.signTypedData && typeof window.__e2eSignTypedData === 'function') return window.__e2eSignTypedData(params[1]);
            throw err(4001, 'User rejected the request.');
          }
          default: throw err(4200, 'mock wallet: unsupported ' + method);
        }
      },
      on(ev, l) { (listeners[ev] = listeners[ev] || []).push(l); },
      removeListener(ev, l) { listeners[ev] = (listeners[ev] || []).filter((x) => x !== l); },
    };
    const info = Object.freeze({ uuid: '3f1c2b7a-9d4e-4c1a-8b2f-6e5d4c3b2a19', name: 'Mock Wallet (E2E)', icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxIDEiLz4=', rdns: 'test.omega.mockwallet' });
    const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }));
    window.addEventListener('eip6963:requestProvider', announce);
    announce();
    window.__mockWallet = { setChain: (c) => { chainId = c; emit('chainChanged', c); }, setAccount: (a) => { o.account = a; emit('accountsChanged', [a]); } };
  })();`;
}

// Extension side of the handoff (mirrors apps/extension/e2e/server.mjs + shared/jobs.ts rules).
export function mockExtensionScript(job) {
  return `(() => {
    const job = ${JSON.stringify(job)};
    const state = JSON.parse(sessionStorage.getItem('__ext') || '{"reported":null,"rejected":false}');
    const persist = () => sessionStorage.setItem('__ext', JSON.stringify(state));
    window.__extMessages = [];
    window.chrome = window.chrome || {};
    window.chrome.runtime = {
      sendMessage(ext, msg, cb) {
        window.__extMessages.push(msg);
        const p = msg.payload || {};
        const fail = (code, message) => setTimeout(() => cb({ ok: false, error: { code, message } }), 5);
        const ok = (data) => setTimeout(() => cb({ ok: true, data }), 5);
        if (ext !== job.ext) return fail('forbidden_sender', 'wrong extension');
        if (p.jobId !== job.jobId || p.token !== job.token) return fail('not_found', 'no such handoff');
        if (msg.type === 'handoff.get') {
          if (state.reported) return fail('conflict', 'already submitted; do not sign again');
          return ok({ jobId: job.jobId, tx: job.tx, from: job.from, summary: job.summary, expiresAt: Date.now() + 600000, reviewedDigest: job.reviewedDigest });
        }
        if (msg.type === 'handoff.report') {
          if (state.reported) return state.reported === p.txHash ? ok({ state: 'submitted', duplicate: true }) : fail('conflict', 'a different transaction was already reported');
          state.reported = p.txHash; persist();
          return ok({ state: 'submitted', duplicate: false });
        }
        if (msg.type === 'handoff.reject') { state.rejected = true; persist(); return ok({ state: 'rejected' }); }
        return fail('unknown_type', msg.type);
      },
    };
  })();`;
}
