import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { HOST_SCHEMA, hostedTurn, parseHostStatus, parseLink, tokenId, turnText, type HostStatus } from './protocol.ts';

const id = (c: string) => c.repeat(64);
function status(over: Partial<HostStatus> = {}): HostStatus {
  return {
    schema: HOST_SCHEMA,
    title: 'Omega privacy pools phase 2',
    dryRun: true,
    status: 'open',
    message: null,
    contributions: 1,
    nextSlot: 2,
    manifest: 'round-0001/manifest.json',
    open: { id: id('b'), name: 'bob', since: '2026-12-15T00:00:00.000Z' },
    queue: [
      { id: id('a'), name: 'alice', slot: 1 },
      { id: id('b'), name: 'bob', slot: null },
      { id: id('c'), name: null, slot: null },
      { id: id('d'), name: 'dave', slot: null },
    ],
    lastResult: { slot: 1, id: id('a'), ok: true, at: '2026-12-15T00:00:00.000Z' },
    beacon: null,
    final: null,
    publicUrl: 'https://ceremony.omegavault.tech',
    contact: null,
    updatedAt: '2026-12-15T00:00:00.000Z',
    ...over,
  };
}

describe('hosted ceremony link and status', () => {
  it('parses a hosted link (host + fragment token, no slot)', () => {
    const l = parseLink('?host=https%3A%2F%2Fceremony.omegavault.tech', '#token=abcdefghijklmnopqrstuvwxyz012345');
    expect(l).toEqual({ round: null, host: 'https://ceremony.omegavault.tech', slot: null, token: 'abcdefghijklmnopqrstuvwxyz012345' });
  });
  it('token id is sha256 hex, as the service computes it', async () => {
    const t = 'abcdefghijklmnopqrstuvwxyz012345';
    expect(await tokenId(t)).toBe(createHash('sha256').update(t).digest('hex'));
  });
  it('accepts the status file and refuses other shapes', () => {
    expect(parseHostStatus(status()).ok).toBe(true);
    expect(parseHostStatus({ ...status(), schema: 'x' }).ok).toBe(false);
    expect(parseHostStatus({ ...status(), manifest: '../../etc/passwd' }).ok).toBe(false);
    expect(parseHostStatus({ ...status(), queue: [{ id: 'short', name: null, slot: null }] }).ok).toBe(false);
  });
});

describe('hosted turn', () => {
  it('the first waiting participant has the turn; the others see their number and who is contributing', () => {
    expect(hostedTurn(status(), id('b'))).toEqual({ k: 'open', slot: 2, name: 'bob' });
    const c = hostedTurn(status(), id('c'));
    expect(c).toEqual({ k: 'waiting', slot: 3, ahead: 1, current: 2, currentName: 'bob', checking: false });
    expect(turnText(c)).toBe('You are #3. #2 (bob) is contributing now. Keep this tab open: the button below unlocks when it is your turn.');
    const d = hostedTurn(status(), id('d'));
    expect(d).toMatchObject({ k: 'waiting', slot: 4, ahead: 2 });
    expect(turnText(d)).toContain('and 1 more before you');
  });
  it('done, checking, rejected, unknown, closed, starting', () => {
    expect(hostedTurn(status(), id('a'))).toEqual({ k: 'done', slot: 1 });
    expect(hostedTurn(status({ status: 'checking' }), id('b'))).toEqual({ k: 'checking', slot: 2 });
    expect(hostedTurn(status({ status: 'checking' }), id('c'))).toMatchObject({ k: 'waiting', checking: true });
    expect(hostedTurn(status({ lastResult: { slot: 2, id: id('b'), ok: false, error: 'not built on the current chain', at: 'x' } }), id('b'))).toEqual({ k: 'rejected', slot: 2, error: 'not built on the current chain' });
    // An old failure of an earlier slot does not count against the current turn.
    expect(hostedTurn(status({ lastResult: { slot: 1, id: id('b'), ok: false, at: 'x' } }), id('b')).k).toBe('open');
    expect(hostedTurn(status(), id('e')).k).toBe('unknown');
    expect(hostedTurn(status(), null).k).toBe('unknown');
    expect(hostedTurn(status({ status: 'closed', beacon: { blockNumber: 9, announcedAt: 'x', applied: false, blockHash: null, synthetic: false, waiting: null } }), id('c'))).toEqual({ k: 'closed', final: false });
    expect(hostedTurn(status({ status: 'final' }), id('a'))).toEqual({ k: 'done', slot: 1 });
    expect(hostedTurn(status({ status: 'final' }), id('c'))).toEqual({ k: 'closed', final: true });
    expect(hostedTurn(status({ status: 'initializing', queue: [] }), id('c')).k).toBe('starting');
  });
  it('plain words, no forbidden labels', () => {
    const texts = (['starting', 'unknown', 'checking', 'done'] as const).map((k) => turnText(k === 'checking' || k === 'done' ? { k, slot: 2 } : { k }));
    texts.push(turnText({ k: 'closed', final: true }), turnText({ k: 'open', slot: 2, name: null }), turnText({ k: 'rejected', slot: 2, error: 'x' }));
    for (const t of texts) expect(t).not.toMatch(/prototype|audit|anonymous|untraceable|invisible|quantum/i);
  });
});
