// WalletConnect end to end: a Node SignClient plays the app, a local relay (wc-relay.mjs) carries the encrypted
// messages, and the real extension is the wallet. Pairing → proposal window → session; personal_sign and
// eth_signTypedData_v4 approved in the window (signatures checked); eth_sendTransaction shown with its fee and REJECTED
// (nothing is ever broadcast); an unsupported method is refused without a window; disconnect reaches the app.
import { SignClient } from '@walletconnect/sign-client';
import { recoverMessageAddress, recoverTypedDataAddress, stringToHex } from 'viem';
import { memoryStorage } from './wc-relay.mjs';

export const WC_E2E_PROJECT_ID = '00000000000000000000000000000e2e';

const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out: ${what}`)), ms))]);

export async function wcFlow({ ctx, P, U, relayUrl, send, shot, openWc }) {
  const app = await SignClient.init({
    projectId: WC_E2E_PROJECT_ID,
    relayUrl,
    storage: memoryStorage(),
    telemetryEnabled: false,
    logger: process.env.WC_RELAY_DEBUG ? 'error' : 'silent',
    metadata: { name: 'E2E Test DEX', description: 'Synthetic app for the Omega E2E run', url: 'https://dex.e2e.test', icons: [] },
  });
  try {
    const { uri, approval } = await app.connect({
      optionalNamespaces: { eip155: { chains: ['eip155:4663', 'eip155:137'], methods: ['eth_sendTransaction', 'personal_sign', 'eth_signTypedData_v4', 'eth_sign'], events: ['chainChanged', 'accountsChanged'] } },
    });
    if (!uri) throw new Error('no pairing uri');
    const approved = approval();
    approved.catch(() => undefined);
    if (process.env.WC_RELAY_DEBUG) {
      app.on('session_connect', () => console.log('[app] session_connect'));
      approved.then(() => console.log('[app] approval resolved'), (e) => console.log('[app] approval rejected', e?.message));
    }

    // Wallet side: paste the link.
    await openWc(P);
    await P.getByTestId('wc-uri').fill(uri);
    await shot(P, 'wc-10-paste');
    const winP = ctx.waitForEvent('page', { timeout: 20_000 });
    await P.getByTestId('wc-connect').click();
    await P.getByTestId('wc-waiting').waitFor({ timeout: 10_000 });
    await shot(P, 'wc-11-waiting');
    const W1 = await winP;
    await W1.getByTestId('w-approve').waitFor({ timeout: 15_000 });
    await W1.getByTestId('wc-origin').waitFor();
    const originText = await W1.getByTestId('wc-origin').innerText();
    const nets = await W1.getByTestId('wc-networks').innerText();
    if (!/E2E Test DEX/.test(originText) || !/dex\.e2e\.test/.test(originText) || !/Not verified/.test(originText)) throw new Error(`proposal window shows the app and Verify state: ${originText}`);
    if (!/Robinhood Chain/.test(nets) || /137|Polygon/.test(nets)) throw new Error(`only supported networks offered: ${nets}`);
    await shot(W1, 'wc-20-connect-window');
    await W1.getByTestId('w-approve-go').click();
    await W1.getByTestId('w-approve-done').waitFor({ timeout: 15_000 });
    const session = await within(approved, 20_000, 'session approval');
    const acct = session.namespaces.eip155.accounts[0].split(':')[2];
    if (session.namespaces.eip155.chains?.includes('eip155:137')) throw new Error('unsupported chain approved');

    await P.getByTestId('wc-session').first().waitFor({ timeout: 10_000 });
    await shot(P, 'wc-12-connected');

    const ask = async (method, params, name) => {
      const winP2 = ctx.waitForEvent('page', { timeout: 20_000 });
      const res = app.request({ topic: session.topic, chainId: 'eip155:4663', request: { method, params } });
      res.catch(() => undefined); // handled by the caller; avoid an unhandled rejection while the window is driven
      const W = await winP2;
      await W.getByTestId('w-approve').waitFor({ timeout: 15_000 });
      await shot(W, name);
      return { W, res };
    };

    // personal_sign
    const text = 'Sign in to E2E Test DEX (synthetic)';
    const ps = await ask('personal_sign', [stringToHex(text), acct], 'wc-21-personal-sign');
    const shown = await ps.W.getByTestId('w-message').innerText();
    if (!shown.includes(text)) throw new Error(`message shown as text: ${shown.slice(0, 60)}`);
    await ps.W.getByTestId('w-approve-go').click();
    const sig = await within(ps.res, 20_000, 'personal_sign result');
    if ((await recoverMessageAddress({ message: text, signature: sig })).toLowerCase() !== acct.toLowerCase()) throw new Error('personal_sign signature does not recover to the account');

    // eth_signTypedData_v4
    const td = {
      domain: { name: 'E2E Test DEX', version: '1', chainId: 4663 },
      types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }], Order: [{ name: 'note', type: 'string' }, { name: 'amount', type: 'uint256' }] },
      primaryType: 'Order',
      message: { note: 'synthetic order', amount: '1' },
    };
    const tdr = await ask('eth_signTypedData_v4', [acct, JSON.stringify(td)], 'wc-22-typed-data');
    await tdr.W.getByTestId('w-approve-go').click();
    const tsig = await within(tdr.res, 20_000, 'typed data result');
    const { EIP712Domain: _d, ...types } = td.types;
    if ((await recoverTypedDataAddress({ domain: td.domain, types, primaryType: 'Order', message: { note: 'synthetic order', amount: 1n }, signature: tsig })).toLowerCase() !== acct.toLowerCase()) throw new Error('typed-data signature does not recover to the account');

    // eth_sendTransaction: shown with the review; REJECTED here (never broadcast).
    const tx = await ask('eth_sendTransaction', [{ from: acct, to: '0x000000000000000000000000000000000000dEaD', value: '0x0' }], 'wc-23-transaction');
    await tx.W.getByText('Transaction').first().waitFor();
    await tx.W.getByTestId('w-reject').click();
    const txErr = await within(tx.res.then(() => null, (e) => e), 20_000, 'tx rejection');
    if (!txErr || !/reject/i.test(String(txErr.message ?? txErr))) throw new Error(`transaction rejection reaches the app: ${JSON.stringify(txErr)}`);

    // Unsupported method: refused without a window.
    let opened = false;
    const onPage = () => (opened = true);
    ctx.on('page', onPage);
    const unsup = await within(app.request({ topic: session.topic, chainId: 'eip155:4663', request: { method: 'eth_sign', params: [acct, `0x${'11'.repeat(32)}`] } }).then(() => null, (e) => e), 15_000, 'eth_sign refusal');
    ctx.off('page', onPage);
    if (!unsup || opened) throw new Error('eth_sign must be refused without opening a window');

    // Disconnect from the extension reaches the app.
    const gone = new Promise((r) => app.on('session_delete', r));
    await P.getByTestId('wc-disconnect').click();
    await within(gone, 15_000, 'session_delete at the app');
    await P.getByTestId('wc-empty').waitFor({ timeout: 10_000 });
    const st = (await send(P, 'state.get')).data;
    if (st.walletConnect.sessions.length !== 0) throw new Error('session list empty after disconnect');
    return `paired → connect window (claimed dex.e2e.test, Not verified; 4663 only) → session; personal_sign + typed data signed and recovered to ${acct.slice(0, 8)}…; tx rejected (4001 at the app, nothing broadcast); eth_sign refused without a window; disconnect reached the app`;
  } finally {
    await app.core.relayer.transportClose().catch(() => undefined);
  }
}
