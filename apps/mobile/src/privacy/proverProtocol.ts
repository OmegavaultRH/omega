/**
 * Messages between the app and the hidden prover page (src/privacy/page/proverPage.ts).
 *
 *   app → page   window.__omegaProver('{"t":"prove","id":…,"job":ProveJob}')   (injected script, a JSON string literal)
 *   page → app   {"t":"ready"} | {"t":"progress","id","step"} | {"t":"proved","id","proof","publicSignals","ms"} |
 *                {"t":"error","id","message"}                                    (ReactNativeWebView.postMessage)
 *
 * Every message from the page is parsed strictly here: anything else is dropped. A proof is 24 decimal words, public
 * signals are decimal, an error message is cut short and any long number in it is masked, so a note secret can never
 * reach the screen or an error report through this channel.
 */
import { z } from 'zod';
import type { ProveJob, ProveMsg } from '@omega/privacy';

const dec = z.string().regex(/^\d{1,78}$/);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);

const PageMessageSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('ready') }).strict(),
  z.object({ t: z.literal('progress'), id, step: z.enum(['download', 'prove']) }).strict(),
  z.object({ t: z.literal('proved'), id, proof: z.array(dec).length(24), publicSignals: z.array(dec).min(1).max(16), ms: z.number().int().nonnegative() }).strict(),
  z.object({ t: z.literal('error'), id: z.string().max(40).optional(), message: z.string() }).strict(),
]);
export type PageMessage = z.infer<typeof PageMessageSchema>;

/** Field elements (note secrets) are 70+ digits; any run of 16+ digits in an error is masked. */
export const maskNumbers = (s: string) => s.replace(/\d{16,}/g, '…').slice(0, 300);

/** A message from the page, or null if it is not one of the four shapes above. */
export function parsePageMessage(raw: unknown): PageMessage | null {
  if (typeof raw !== 'string' || raw.length > 64 * 1024) return null;
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  const p = PageMessageSchema.safeParse(j);
  if (!p.success) return null;
  return p.data.t === 'error' ? { ...p.data, message: maskNumbers(p.data.message) } : p.data;
}

/** The page's message as the shared prover expects it from a worker (@omega/privacy ProveMsg). */
export function toProveMsg(m: Exclude<PageMessage, { t: 'ready' }>): ProveMsg {
  if (m.t === 'progress') return { t: 'progress', step: m.step };
  if (m.t === 'proved') return { t: 'proved', proof: m.proof, publicSignals: m.publicSignals, ms: m.ms };
  return { t: 'error', message: m.message };
}

/** Paths the page may read: keys/<circuit>.<hash16>.(wasm|zkey|vkey.json), next to the page. */
export const PAGE_FILE = /^keys\/[a-z_]{3,40}\.[0-9a-f]{16}\.(wasm|zkey|vkey\.json)$/;

/** The script the app injects to hand a job to the page. The request is a JSON string literal, never code. */
export function proveScript(jobId: string, job: ProveJob): string {
  if (!id.safeParse(jobId).success) throw new Error('bad job id');
  for (const f of [job.files.wasm, job.files.zkey, job.files.vkey]) {
    if (!PAGE_FILE.test(f.url) || !/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error('the prover page reads only its own key files');
  }
  const request = JSON.stringify({ t: 'prove', id: jobId, job });
  return `window.__omegaProver&&window.__omegaProver(${JSON.stringify(request)});true;`;
}
