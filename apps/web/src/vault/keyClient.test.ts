import { afterEach, describe, expect, it } from 'vitest';
import { endDeviceSession, keyClient, setWorkerFactory, type WorkerLike } from './keyClient.ts';

/** Fake workers: record lifecycle events; answer each request on a later tick unless told to hang. */
function harness() {
  const log: string[] = [];
  const workers: Array<WorkerLike & { name: string; terminated: boolean; seen: unknown[] }> = [];
  let hang = false;
  setWorkerFactory((name) => {
    const w = {
      name,
      terminated: false,
      seen: [] as unknown[],
      onmessage: null as WorkerLike['onmessage'],
      postMessage(msg: unknown) {
        const m = msg as { id: number; req: { op: string } };
        this.seen.push(m.req.op);
        log.push(`${name}#${workers.indexOf(w)}:${m.req.op}`);
        if (hang) return;
        setTimeout(() => !w.terminated && w.onmessage?.({ data: { id: m.id, ok: true, result: { op: m.req.op } } } as MessageEvent), 0);
      },
      terminate() {
        w.terminated = true;
        log.push(`${name}#${workers.indexOf(w)}:terminated`);
      },
    };
    workers.push(w);
    log.push(`${name}#${workers.length - 1}:created`);
    return w;
  });
  return { log, workers, setHang: (h: boolean) => (hang = h) };
}

afterEach(() => setWorkerFactory(null));

describe('key sessions (threat model G-W5, docs/key-lifecycle.md §8)', () => {
  it('ends the device-key worker before the recovery key is made, in a new worker closed afterwards', async () => {
    const h = harness();
    await keyClient.createDeviceKey('device pass 1', 31337);
    await keyClient.createRecovery('recovery passphrase 1', 31337);
    expect(h.log).toEqual([
      'omega-keys#0:created',
      'omega-keys#0:createDeviceKey',
      'omega-keys#0:terminated',
      'omega-recovery-session#1:created',
      'omega-recovery-session#1:createRecovery',
      'omega-recovery-session#1:terminated',
    ]);
    // The device worker never saw a recovery op, and the recovery worker never saw a device op.
    expect(h.workers[0]!.seen).toEqual(['createDeviceKey']);
    expect(h.workers[1]!.seen).toEqual(['createRecovery']);
  });

  it('kit verification and recovery-role signing are isolated too; device ops then get a fresh worker', async () => {
    const h = harness();
    await keyClient.checkUnlock(new Uint8Array(1), 'x');
    await keyClient.verifyRecovery(new Uint8Array(1), 'recovery passphrase 1', `0x${'00'.repeat(32)}`);
    await keyClient.signPossession(new Uint8Array(1), 'p', { chainId: 31337, vault: `0x${'11'.repeat(20)}` }, 2, `0x${'22'.repeat(32)}`);
    await keyClient.signPossession(new Uint8Array(1), 'p', { chainId: 31337, vault: `0x${'11'.repeat(20)}` }, 1, `0x${'22'.repeat(32)}`);
    expect(h.workers.map((w) => [w.name, w.seen.join(','), w.terminated])).toEqual([
      ['omega-keys', 'checkUnlock', true],
      ['omega-recovery-session', 'verifyRecovery', true],
      ['omega-recovery-session', 'signPossession', true],
      ['omega-keys', 'signPossession', false],
    ]);
  });

  it('a call still pending on the device worker is rejected when its session ends', async () => {
    const h = harness();
    h.setHang(true);
    const p = keyClient.createDeviceKey('device pass 1', 31337);
    endDeviceSession();
    await expect(p).rejects.toThrow('Key session ended.');
    expect(h.workers[0]!.terminated).toBe(true);
  });
});
