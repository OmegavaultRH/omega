/**
 * Address book (local only) and its use by the site-review poisoning check (redteam-clients open item 3).
 */
import { describe, expect, it } from 'vitest';
import { encodeFunctionData, parseAbi } from 'viem';
import { analyzeTransaction, type AddressBookEntry } from '@omega/security';
import { LOCAL_KEYS } from '../shared/store.ts';
import { contentSender, makeApp, makeEnv, msg } from './fakeEnv.ts';
import { call, swapCreate } from './helpers.ts';

const SAVINGS = '0x5afe0000000000000000000000000000c0ffde30'; // synthetic (demo address)
const LOOKALIKE = '0x5afe1234567890abcdef1234567890abcd12de30'; // synthetic: same first 4 and last 4
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168'; // public token contract on 4663
const WEB = { url: 'http://localhost:5173/handoff', origin: 'http://localhost:5173', frameId: 0, tab: { id: 9 } };

describe('address book storage and messages', () => {
  it('saves only with the confirmation flag, checksums, dedupes, removes, and lives in an allow-listed local key', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await expect(call(app, 'addressBook.add', { address: SAVINGS.toLowerCase(), label: 'Savings' })).rejects.toMatchObject({ code: 'invalid_payload' });
    await expect(call(app, 'addressBook.add', { address: SAVINGS.toLowerCase(), label: 'Savings', confirmed: false })).rejects.toMatchObject({ code: 'invalid_payload' });
    await call(app, 'addressBook.add', { address: SAVINGS.toLowerCase(), label: 'Savings', confirmed: true });
    const v = await call(app, 'addressBook.add', { address: SAVINGS.toLowerCase(), label: 'Savings (cold)', confirmed: true });
    expect(v.entries).toEqual([expect.objectContaining({ address: expect.stringMatching(/^0x5afe0{28}c0ffde30$/i), label: 'Savings (cold)', source: 'user' })]);
    expect(LOCAL_KEYS.has('omega.addressBook')).toBe(true);
    expect([...(fx.env.local as unknown as { data: Map<string, unknown> }).data.keys()].every((k) => LOCAL_KEYS.has(k))).toBe(true);
    expect((await call(app, 'addressBook.remove', { address: SAVINGS.toLowerCase() })).entries).toEqual([]);
  });

  it('a site (content channel) cannot read or write the address book', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await app.local.write('omega.grants', (await import('../shared/store.ts')).GrantsSchema, { grants: [{ origin: 'https://app.example.org', grantedAt: 0, scriptIds: [] }] });
    for (const type of ['addressBook.list', 'addressBook.add', 'addressBook.remove']) {
      const r = await app.handle(msg(type, type === 'addressBook.list' ? {} : { address: SAVINGS.toLowerCase(), label: 'x', confirmed: true }), contentSender('https://app.example.org'), 'content');
      expect(r, type).toMatchObject({ ok: false, error: { code: 'forbidden_type' } });
      const e = await app.handle(msg(type, {}), WEB, 'external');
      expect(e.ok, type).toBe(false);
    }
  });

  it('is never in diagnostics', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await call(app, 'addressBook.add', { address: SAVINGS.toLowerCase(), label: 'Savings secret label', confirmed: true });
    const d = JSON.stringify(await call(app, 'diagnostics.preview'));
    expect(d).not.toMatch(/Savings secret label|5afe0000/i);
    expect(d).toContain('address book');
  });

  it('recent counterparties come only from jobs this device submitted (sent to), not from created or rejected ones', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    expect((await call(app, 'addressBook.list')).recent).toEqual([]);
    const { job, digest } = await call(app, 'jobs.create', swapCreate('idem_book_0000000000001', fx.now() + 600_000));
    expect((await call(app, 'addressBook.list')).recent).toEqual([]); // created, not sent
    await call(app, 'jobs.event', { jobId: job.id, event: { type: 'OPEN_REVIEW' } });
    await call(app, 'jobs.event', { jobId: job.id, event: { type: 'USER_CONFIRMED', reviewedDigest: digest } });
    const h = await call(app, 'jobs.handoff', { jobId: job.id });
    const token = new URLSearchParams(h.url.split('#')[1]).get('t')!;
    await app.handle(msg('handoff.get', { jobId: job.id, token }), WEB, 'external');
    await app.handle(msg('handoff.report', { jobId: job.id, token, txHash: `0x${'ab'.repeat(32)}`, chainId: 4663 }), WEB, 'external');
    const v = await call(app, 'addressBook.list');
    expect(v.recent).toEqual([expect.objectContaining({ address: expect.stringMatching(/^0xcaf681a66d020601342297493863e78c959e5cb2$/i), label: 'Contract you used (swap)', source: 'history' })]);
  });
});

describe('site review poisoning check against the book', () => {
  const asBook = (v: { entries: AddressBookEntry[]; recent: AddressBookEntry[]; own: AddressBookEntry | null }): AddressBookEntry[] => [...(v.own ? [v.own] : []), ...v.entries, ...v.recent];

  it('a dApp transfer to a lookalike of a saved entry is a high, numbered-style finding naming the entry', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await call(app, 'addressBook.add', { address: SAVINGS.toLowerCase(), label: 'Savings', confirmed: true });
    const book = asBook(await call(app, 'addressBook.list'));
    const data = encodeFunctionData({ abi: parseAbi(['function transfer(address to, uint256 amount)']), args: [LOOKALIKE, 1000n] });
    const r = analyzeTransaction({ from: '0x000000000000000000000000000000000000dEaD', to: USDG, data }, { chainId: 4663, addressBook: book, now: fx.now() });
    const f = r.findings.find((x) => x.category === 'address_poisoning');
    expect(f).toMatchObject({ severity: 'high', title: 'The recipient looks like "Savings", but is a different address' });
    expect(r.verdict).toBe('high_risk');
    // the real entry is fine
    const ok = analyzeTransaction({ from: '0x000000000000000000000000000000000000dEaD', to: USDG, data: encodeFunctionData({ abi: parseAbi(['function transfer(address to, uint256 amount)']), args: [SAVINGS, 1000n] }) }, { chainId: 4663, addressBook: book, now: fx.now() });
    expect(ok.findings.some((x) => x.category === 'address_poisoning')).toBe(false);
  });

  it('the watched address (your own) is in the book, so a lookalike of yourself as `to` is caught', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await call(app, 'watch.set', { address: SAVINGS, label: 'Main' });
    const book = asBook(await call(app, 'addressBook.list'));
    expect(book[0]).toMatchObject({ label: 'Your address (Main)' });
    const r = analyzeTransaction({ from: SAVINGS, to: LOOKALIKE, value: 1n }, { chainId: 4663, addressBook: book, now: fx.now() });
    expect(r.findings.find((x) => x.category === 'address_poisoning')?.title).toContain('Your address (Main)');
  });
});
