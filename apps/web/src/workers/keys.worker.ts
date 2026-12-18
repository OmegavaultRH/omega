/// <reference lib="webworker" />
/** Dedicated key worker: the page sends a passphrase + encrypted container, gets back public data only. */
import { runKeyOp, type KeyOp } from '../vault/keyOps.ts';

self.onmessage = (ev: MessageEvent<{ id: number; req: KeyOp }>) => {
  const { id, req } = ev.data;
  try {
    const result = runKeyOp(req);
    (self as unknown as Worker).postMessage({ id, ok: true, result });
  } catch (e) {
    // Error text only; never echo inputs.
    const message = e instanceof Error ? e.message.slice(0, 200) : 'key operation failed';
    const code = (e as { code?: unknown }).code;
    (self as unknown as Worker).postMessage({ id, ok: false, error: { message, code: typeof code === 'string' ? code : undefined } });
  }
};
