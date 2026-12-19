import { describe, expect, it } from 'vitest';
import { ContentRequests, ExternalRequests, InternalRequests, parseRequest } from '../shared/messages.ts';
import { classifyContent, classifyExternal, classifyInternal } from '../shared/sender.ts';
import { contentSender, EXT_ORIGIN, internalSender, makeApp, makeEnv, msg, RUNTIME_ID } from './fakeEnv.ts';

const ORIGIN = 'https://app.uniswap.org';
const TX = { to: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7', data: '0x095ea7b3', value: '0' };

describe('sender verification', () => {
  it('accepts only this extension’s own pages as internal', () => {
    expect(classifyInternal(internalSender, RUNTIME_ID, EXT_ORIGIN)).toMatchObject({ kind: 'internal' });
    expect(classifyInternal({ ...internalSender, id: 'otherextensionidotherextensionid' }, RUNTIME_ID, EXT_ORIGIN)).toMatchObject({ rejected: true });
    // A content script carries our id but a web URL: never internal.
    expect(classifyInternal({ id: RUNTIME_ID, url: 'https://evil.example/popup.html' }, RUNTIME_ID, EXT_ORIGIN)).toMatchObject({ rejected: true });
    expect(classifyInternal({ id: RUNTIME_ID, url: `${EXT_ORIGIN}/popup.html`, origin: 'https://evil.example' }, RUNTIME_ID, EXT_ORIGIN)).toMatchObject({ rejected: true });
  });

  it('rejects content messages from iframes, other origins, ungranted origins and http', () => {
    const granted = new Set([ORIGIN]);
    expect(classifyContent(contentSender(ORIGIN), RUNTIME_ID, granted, false)).toMatchObject({ kind: 'content', origin: ORIGIN, tabId: 7 });
    expect(classifyContent(contentSender(ORIGIN, { frameId: 3 }), RUNTIME_ID, granted, false)).toMatchObject({ rejected: true, reason: 'not the top frame' });
    expect(classifyContent(contentSender('https://app.uniswap.org.evil.xyz'), RUNTIME_ID, granted, false)).toMatchObject({ rejected: true, reason: 'origin not granted' });
    expect(classifyContent(contentSender(ORIGIN, { url: 'https://evil.example/x' }), RUNTIME_ID, granted, false)).toMatchObject({ rejected: true, reason: 'origin mismatch' });
    expect(classifyContent(contentSender('http://app.uniswap.org'), RUNTIME_ID, new Set(['http://app.uniswap.org']), false)).toMatchObject({ rejected: true, reason: 'insecure origin' });
    expect(classifyContent(contentSender(ORIGIN, { tab: undefined }), RUNTIME_ID, granted, false)).toMatchObject({ rejected: true, reason: 'no tab' });
    expect(classifyContent(contentSender(ORIGIN, { documentLifecycle: 'prerender' }), RUNTIME_ID, granted, false)).toMatchObject({ rejected: true });
    expect(classifyContent(contentSender(ORIGIN, { id: 'x' }), RUNTIME_ID, granted, false)).toMatchObject({ rejected: true });
  });

  it('allows the handoff channel only for allow-listed top-frame origins', () => {
    expect(classifyExternal({ url: 'http://localhost:5173/handoff', origin: 'http://localhost:5173', frameId: 0 }, ['http://localhost:5173'], true)).toMatchObject({ kind: 'external' });
    expect(classifyExternal({ url: 'http://localhost:5173/handoff', origin: 'http://localhost:5173', frameId: 0 }, ['http://localhost:5173'], false)).toMatchObject({ rejected: true });
    expect(classifyExternal({ url: 'https://evil.example/', origin: 'https://evil.example', frameId: 0 }, ['http://localhost:5173'], true)).toMatchObject({ rejected: true });
    expect(classifyExternal({ url: 'http://localhost:5173/x', origin: 'http://localhost:5173', frameId: 2 }, ['http://localhost:5173'], true)).toMatchObject({ rejected: true });
  });
});

describe('schema', () => {
  it('rejects oversized, malformed, wrong version and unknown types', () => {
    expect(() => parseRequest({ v: 1, id: 'abcdefgh', type: 'state.get', payload: { pad: 'x'.repeat(70_000) } }, 'internal')).toThrow(/size/);
    expect(() => parseRequest({ v: 2, id: 'abcdefgh', type: 'state.get', payload: {} }, 'internal')).toThrow(/version/);
    expect(() => parseRequest({ v: 1, id: 'short', type: 'state.get', payload: {} }, 'internal')).toThrow(/malformed/);
    expect(() => parseRequest({ v: 1, id: 'abcdefgh', type: 'wallet.sign', payload: {} }, 'internal')).toThrow(/unknown message type/);
    expect(() => parseRequest('hello', 'internal')).toThrow(/malformed/);
    expect(() => parseRequest({ v: 1, id: 'abcdefgh', type: 'state.get', payload: {}, extra: 1 }, 'internal')).toThrow(/malformed/);
  });

  it('keeps channels apart: pages cannot be impersonated by content scripts', () => {
    expect(() => parseRequest(msg('vault.unlock', { passphrase: 'x' }), 'content')).toThrow(/not allowed on content/);
    expect(() => parseRequest(msg('handoff.report', {}), 'content')).toThrow(/not allowed/);
    expect(() => parseRequest(msg('dapp.review', { tx: TX }), 'internal')).toThrow(/not allowed/);
    expect(() => parseRequest(msg('jobs.create', {}), 'external')).toThrow(/not allowed/);
  });

  it('has no generic signing or code-execution message on any channel', () => {
    const all = [...Object.keys(InternalRequests), ...Object.keys(ContentRequests), ...Object.keys(ExternalRequests)];
    // The built-in wallet signs only a reviewed job by id (jobs.signLocal) or a dApp request the user approved by id
    // (walletRequest.decide). Neither carries bytes to sign, and both are internal-only (extension pages).
    expect(all.filter((t) => /sign|eval|exec|personal|eth_|raw/i.test(t)).sort()).toEqual(['jobs.signLocal', 'vault.signAction', 'vault.signPossession', 'vault.signRecoveryPossession', 'vault.signRecoveryRequest']);
    // The device key signs only typed vault structures, never bytes: an action (fixed fields, re-validated per action
    // type in the worker) or a proof of possession (vault + 32-byte challenge). Both internal-only.
    expect(Object.keys(InternalRequests['vault.signAction'].shape).sort()).toEqual(['action', 'chainId', 'vault']);
    expect(Object.keys(InternalRequests['vault.signPossession'].shape).sort()).toEqual(['chainId', 'challengeHash', 'vault']);
    expect(() => InternalRequests['vault.signAction'].parse({ chainId: 4663, vault: '0x0000000000000000000000000000000000000001', action: { digest: '0x' + '11'.repeat(32) } })).toThrow();
    expect(Object.keys(ContentRequests)).not.toContain('vault.signAction');
    expect(Object.keys(ExternalRequests)).not.toContain('vault.signAction');
    // The recovery key made from the 24 backup words signs the same two typed structures and nothing else: a proof of
    // possession (vault + challenge; words from the wallet or new checked words held in the worker, never bytes) and a
    // recovery request (fixed fields; the worker insists on this browser's device key and the vault's recovery key).
    expect(Object.keys(InternalRequests['vault.signRecoveryPossession'].shape).sort()).toEqual(['chainId', 'challengeHash', 'source', 'vault']);
    expect(Object.keys(InternalRequests['vault.signRecoveryRequest'].shape).sort()).toEqual(['chainId', 'recoveryKeyHash', 'request', 'source', 'vault']);
    expect(Object.keys(InternalRequests['vault.signRecoveryRequest'].shape.request.shape).sort()).toEqual(['challengeHash', 'expiry', 'newDeviceKeyHash', 'recoveryNonce']);
    expect(() => InternalRequests['vault.signRecoveryPossession'].parse({ chainId: 4663, vault: '0x0000000000000000000000000000000000000001', challengeHash: '0x' + '11'.repeat(32), source: 'wallet', digest: '0x' + '11'.repeat(32) })).toThrow();
    expect(() => InternalRequests['vault.signRecoveryRequest'].parse({ chainId: 4663, vault: '0x0000000000000000000000000000000000000001', recoveryKeyHash: '0x' + '11'.repeat(32), request: { digest: '0x' + '11'.repeat(32) }, source: 'wallet' })).toThrow();
    for (const t of ['vault.signRecoveryPossession', 'vault.signRecoveryRequest']) {
      expect(Object.keys(ContentRequests)).not.toContain(t);
      expect(Object.keys(ExternalRequests)).not.toContain(t);
    }
    // Deliberate, strict: the only signing message names a reviewed job by id plus the fee ceiling the user approved.
    // No bytes, no address, no calldata: the worker re-checks the stored payload against the reviewed digest.
    expect(Object.keys(InternalRequests['jobs.signLocal'].shape)).toEqual(['jobId', 'maxFeeWei']);
    expect(() => InternalRequests['jobs.signLocal'].parse({ jobId: 'abcdefgh' })).toThrow();
    expect(() => InternalRequests['jobs.signLocal'].parse({ jobId: 'abcdefgh', maxFeeWei: '1e18' })).toThrow();
    expect(Object.keys(InternalRequests['walletRequest.decide'].shape).sort()).toEqual(['account', 'approve', 'id', 'maxFeeWei']);
    expect(Object.keys(ContentRequests)).not.toContain('jobs.signLocal');
  });

  it('validates payloads strictly (checksums, extra fields, calldata size)', () => {
    const bad = '0x33E885ed0ec9bf04ecfb19341582aadcb4c8a9e7'; // wrong mixed-case checksum
    expect(() => parseRequest(msg('watch.set', { address: bad }), 'internal')).toThrow(/checksum/);
    expect(parseRequest(msg('watch.set', { address: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7' }), 'internal').type).toBe('watch.set');
    expect(() => parseRequest(msg('dapp.review', { tx: { ...TX, origin: 'https://spoof' } }), 'content')).toThrow(/invalid_payload|Unrecognized|unrecognized/);
    expect(() => parseRequest(msg('dapp.review', { tx: { ...TX, data: '0x' + 'ab'.repeat(50_000) } }), 'content')).toThrow();
    expect(() => parseRequest(msg('vault.wipe', { confirmText: 'x', backupAcknowledged: false }), 'internal')).toThrow();
  });
});

describe('background dispatch', () => {
  it('drops spoofed senders before parsing and never opens a review for them', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const spoof = await app.handle(msg('dapp.review', { tx: TX }), contentSender(ORIGIN), 'content');
    expect(spoof).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
    const iframe = await app.handle(msg('state.get'), { ...internalSender, url: 'https://evil.example/' }, 'internal');
    expect(iframe).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } });
    expect(fx.opened).toEqual([]);
  });

  it('takes the reviewed origin from the sender, never the payload, and rate-limits reviews', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    fx.origins.add(`${ORIGIN}/*`);
    await app.grants.grant(ORIGIN);
    const r = await app.handle(msg('dapp.review', { tx: TX }), contentSender(ORIGIN), 'content');
    expect(r.ok).toBe(true);
    const id = (r as { data: { reviewId: string } }).data.reviewId;
    const rev = await app.handle(msg('review.get', { reviewId: id }), internalSender, 'internal');
    expect(rev).toMatchObject({ ok: true, data: { origin: ORIGIN, tabId: 7 } });
    expect(fx.opened[0]).toBe(`dashboard.html#/review/${id}`);
    await app.handle(msg('dapp.review', { tx: TX }), contentSender(ORIGIN), 'content');
    await app.handle(msg('dapp.review', { tx: TX }), contentSender(ORIGIN), 'content');
    const fourth = await app.handle(msg('dapp.review', { tx: TX }), contentSender(ORIGIN), 'content');
    expect(fourth).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
  });

  it('answers unknown types and bad payloads with typed errors', async () => {
    const app = makeApp(makeEnv());
    expect(await app.handle(msg('nope.nope'), internalSender, 'internal')).toMatchObject({ ok: false, error: { code: 'unknown_type' } });
    expect(await app.handle(msg('chain.select', { chainId: 'x' }), internalSender, 'internal')).toMatchObject({ ok: false, error: { code: 'invalid_payload' } });
    expect(await app.handle(msg('chain.select', { chainId: 1 }), internalSender, 'internal')).toMatchObject({ ok: false, error: { code: 'invalid_payload' } });
  });
});
