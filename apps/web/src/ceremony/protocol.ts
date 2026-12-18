/**
 * Browser side of the Groth16 phase-2 ceremony. Pure helpers, no DOM, no snarkjs:
 * round manifest schema (written by contracts/circuits/ceremony/coordinator.mjs `bundle`), participant links,
 * attestation file, hash formatting and parsing of the `snarkjs zkey verify` log.
 *
 * Formats are shared with the Node tooling (contracts/circuits/ceremony/lib.mjs). Keep them in step.
 */
import { z } from 'zod';

export const ROUND_SCHEMA = 'omega-ceremony-round/v1';
export const ATTESTATION_SCHEMA = 'omega-ceremony-contribution/v1';
/** snarkjs version the worker bundles; the coordinator's tooling pins the same one (contracts/circuits/package.json). */
export const SNARKJS_VERSION = '0.7.6';
/** Published blake2b of powersOfTau28_hez_final_15.ptau (snarkjs README, "Prepare phase 2"). ceremony/ptau-manifest.json. */
export const PTAU_BLAKE2B = '982372c867d229c236091f767e703253249a9b432c1710b4f326306bfa2428a17b06240359606cfe4d580b10a5a1f63fbed499527069c18ae17060472969ae6e';
/** Circuit ids the ceremony covers, in contribution order (contracts/circuits/ceremony/lib.mjs CIRCUITS).
 *  ragequit_main: circuit revision 2, the classical pool's ragequit proof (red team RT2-P-07). */
export const CIRCUIT_IDS = ['withdraw_main', 'withdraw_pq_main', 'ragequit_main'] as const;
export type CircuitId = (typeof CIRCUIT_IDS)[number];

const hex = (n: number) => z.string().regex(new RegExp(`^[0-9a-f]{${n}}$`));
const fileRef = z.object({ url: z.string().min(1).max(500), sha256: hex(64), bytes: z.number().int().positive().max(256 * 1024 * 1024) });

export const RoundManifest = z.object({
  schema: z.literal(ROUND_SCHEMA),
  title: z.string().max(200),
  dryRun: z.boolean(),
  createdAt: z.string().max(40),
  /** Contributions accepted so far. The participant who opens this round makes contribution `round + 1`. */
  round: z.number().int().min(0).max(9999),
  circuits: z
    .array(
      z.object({
        id: z.enum(CIRCUIT_IDS),
        circuitHash: hex(128),
        zkey: fileRef.extend({ file: z.string().regex(/^[a-z_]+_\d{4}\.zkey$/), blake2b: hex(128) }),
        r1cs: fileRef.extend({ r1csSha256: hex(64) }).optional(),
      }),
    )
    .length(CIRCUIT_IDS.length),
  ptau: fileRef.extend({ file: z.string().max(100), blake2b: hex(128) }).optional(),
  chain: z.array(z.object({ index: z.number().int().min(1), name: z.string().max(200), hashes: z.record(z.string(), hex(128)) })),
  upload: z.object({ url: z.string().max(500) }).nullable(),
  transcript: z.object({ json: z.string().max(500), md: z.string().max(500) }).nullable(),
  contact: z.string().max(300).nullable(),
});
export type RoundManifest = z.infer<typeof RoundManifest>;

export function parseManifest(json: unknown): { ok: true; m: RoundManifest } | { ok: false; error: string } {
  const r = RoundManifest.safeParse(json);
  if (!r.success) return { ok: false, error: `Not a ceremony round file: ${r.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}` };
  const m = r.data;
  for (let i = 0; i < CIRCUIT_IDS.length; i++) if (m.circuits[i]!.id !== CIRCUIT_IDS[i]) return { ok: false, error: 'Circuits are not in the expected order.' };
  if (m.chain.length !== m.round) return { ok: false, error: `The round says ${m.round} contributions but lists ${m.chain.length}.` };
  for (let i = 0; i < m.chain.length; i++) {
    const c = m.chain[i]!;
    if (c.index !== i + 1) return { ok: false, error: 'Contribution list is out of order.' };
    for (const id of CIRCUIT_IDS) if (!c.hashes[id]) return { ok: false, error: `Contribution #${c.index} has no hash for ${id}.` };
  }
  for (const c of m.circuits) if (c.zkey.file !== `${c.id}_${pad4(m.round)}.zkey`) return { ok: false, error: `${c.zkey.file} is not the round-${m.round} key.` };
  if (m.ptau && m.ptau.blake2b !== PTAU_BLAKE2B) return { ok: false, error: 'The phase-1 file in this round is not the published Hermez file.' };
  return { ok: true, m };
}

export const pad4 = (n: number) => String(n).padStart(4, '0');
export const outputFileName = (id: CircuitId, slot: number) => `${id}_${pad4(slot)}.zkey`;
export const attestationFileName = (slot: number) => `attestation_${pad4(slot)}.json`;

/**
 * Participant link. Manual rounds: /ceremony?round=<manifest URL>&slot=<n>[#token=<upload token>].
 * Hosted service (contracts/circuits/ceremony/host.mjs): /ceremony?host=<service origin>#token=<participant token>;
 * the turn and the slot come from <host>/status.json.
 */
export interface CeremonyLink {
  round: string | null;
  host: string | null;
  slot: number | null;
  token: string | null;
}
export function parseLink(search: string, hash: string): CeremonyLink {
  const q = new URLSearchParams(search);
  const f = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const slotRaw = q.get('slot');
  const slot = slotRaw && /^\d{1,4}$/.test(slotRaw) && Number(slotRaw) >= 1 ? Number(slotRaw) : null;
  const token = f.get('token');
  return { round: q.get('round'), host: q.get('host'), slot, token: token && /^[A-Za-z0-9_-]{16,128}$/.test(token) ? token : null };
}

/**
 * Where the page may fetch from. The page's Content-Security-Policy decides in the end; this check only gives a
 * plain-language error before the browser blocks the request. Same origin, or an origin in VITE_CEREMONY_ORIGINS.
 */
export function resolveRoundUrl(raw: string, pageOrigin: string, allowed: readonly string[]): { ok: true; url: URL } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(raw, pageOrigin);
  } catch {
    return { ok: false, error: 'The round address in this link is not a valid URL.' };
  }
  if (url.username || url.password) return { ok: false, error: 'The round address must not contain a user name or password.' };
  if (url.origin !== pageOrigin && !allowed.includes(url.origin)) {
    return { ok: false, error: `This page is not allowed to download from ${url.origin}. Download the files yourself and open them below (no-server mode), or ask the coordinator to use the host this app is configured for.` };
  }
  if (url.protocol !== 'https:' && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(url.origin) && url.origin !== pageOrigin) {
    return { ok: false, error: 'The round address must use https.' };
  }
  return { ok: true, url };
}

/** Resolve a file reference of the manifest against the manifest URL; same origin rule as the manifest itself. */
export function resolveFileUrl(ref: string, manifestUrl: URL): URL {
  const u = new URL(ref, manifestUrl);
  if (u.origin !== manifestUrl.origin) throw new Error(`file ${ref} is on another host than the round file`);
  return u;
}

export function parseAllowedOrigins(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter((s) => /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(s));
}

/** Check a contribution slot against the round. */
export function slotProblem(m: RoundManifest, slot: number | null): string | null {
  if (slot === null) return null;
  const next = m.round + 1;
  if (slot === next) return null;
  if (slot < next) return `Contribution #${slot} is already done: the coordinator's files already hold ${m.round} contribution${m.round === 1 ? '' : 's'}. Ask the coordinator for a new link.`;
  return `This link is for contribution #${slot}, but the files are only ready for #${next}. Someone before you has not finished yet. Try again later, or ask the coordinator.`;
}

/** Contribution hash as snarkjs prints it: 4 lines of 4 groups of 8 hex characters. */
export function prettyHash(h: string): string {
  const g = h.match(/.{8}/g) ?? [];
  const lines: string[] = [];
  for (let i = 0; i < g.length; i += 4) lines.push(g.slice(i, i + 4).join(' '));
  return lines.join('\n');
}

export const toHex = (u8: Uint8Array) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');

export interface ParsedContribution {
  index: number;
  name: string;
  contributionHash: string;
  type: 'contribution' | 'beacon';
}
/** Parse the contribution list `snarkjs zkey verify` logs (same as ceremony/lib.mjs parseContributions). */
export function parseVerifyLog(lines: readonly string[]): { circuitHash: string | null; contributions: ParsedContribution[]; ok: boolean } {
  const out: ParsedContribution[] = [];
  let circuitHash: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i]!;
    if (L.startsWith('Circuit Hash:')) circuitHash = L.split('\n').slice(1).join('').replace(/\s+/g, '');
    const m = /^contribution #(\d+) ?(.*?):\n([\s\S]*)$/.exec(L);
    if (m) out.push({ index: Number(m[1]), name: m[2] ?? '', contributionHash: m[3]!.replace(/\s+/g, ''), type: /^Beacon generator: /.test(lines[i + 1] ?? '') ? 'beacon' : 'contribution' });
  }
  out.sort((a, b) => a.index - b.index);
  return { circuitHash, contributions: out, ok: lines.includes('ZKey Ok!') };
}

/** Compare a verified chain with the round's published list + this participant's new hash. Returns problems. */
export function chainProblems(m: RoundManifest, id: CircuitId, parsed: ReturnType<typeof parseVerifyLog>, mine: string): string[] {
  const p: string[] = [];
  if (!parsed.ok) p.push('snarkjs did not report "ZKey Ok!"');
  const circ = m.circuits.find((c) => c.id === id)!;
  if (parsed.circuitHash && parsed.circuitHash !== circ.circuitHash) p.push('circuit hash differs from the round file');
  if (parsed.contributions.length !== m.round + 1) p.push(`${parsed.contributions.length} contributions in the key, expected ${m.round + 1}`);
  for (let i = 0; i < m.round; i++) {
    if (parsed.contributions[i]?.contributionHash !== m.chain[i]!.hashes[id]) p.push(`contribution #${i + 1} differs from the published list`);
  }
  const last = parsed.contributions[m.round];
  if (!last || last.contributionHash !== mine) p.push('your contribution is not the last one in the key');
  return p;
}

/** Name embedded in the zkey and the transcript. Printable, short; no secrets belong here. */
export function cleanName(s: string): string {
  return s.replace(/[^\p{L}\p{N} ._@()'-]/gu, '').trim().slice(0, 60);
}

export interface Attestation {
  schema: typeof ATTESTATION_SCHEMA;
  ceremony: string;
  dryRun: boolean;
  slot: number;
  participant: string;
  statement: string;
  method: 'browser';
  tools: { snarkjs: string; threads: number };
  createdAt: string;
  entropy: { csprngBytesPerCircuit: number; keyboardKeys: number };
  circuits: { id: CircuitId; input: { file: string; sha256: string }; output: { file: string; sha256: string; bytes: number }; contributionHash: string; ms: number }[];
  browserVerify: null | { ok: boolean; at: string; checks: string[] };
}

/** Text the participant posts publicly, under their own identity. */
export function publicStatement(a: Attestation): string {
  const lines = [
    `I contributed to the ${a.ceremony}${a.dryRun ? ' (DRY RUN)' : ''} as participant #${a.slot} ("${a.participant}").`,
    ...a.circuits.flatMap((c) => [`${c.id} contribution hash:`, prettyHash(c.contributionHash)]),
    `My randomness came from my browser (crypto.getRandomValues)${a.entropy.keyboardKeys > 0 ? ` mixed with ${a.entropy.keyboardKeys} of my own keystrokes` : ''}, and it was discarded when the page finished.`,
  ];
  if (a.statement.trim()) lines.push(a.statement.trim());
  return lines.join('\n');
}

// ---------------------------------------------------------------- hosted service (status.json)

/** Status file of the hosted service (contracts/circuits/ceremony/host-lib.mjs publicStatus, same schema). */
export const HOST_SCHEMA = 'omega-ceremony-host/v1';
const shortText = (n: number) => z.string().max(n).nullable();
export const HostStatus = z.object({
  schema: z.literal(HOST_SCHEMA),
  title: shortText(200),
  dryRun: z.boolean(),
  status: z.enum(['initializing', 'idle', 'open', 'checking', 'closed', 'final', 'error']),
  message: shortText(500),
  contributions: z.number().int().min(0).max(9999),
  nextSlot: z.number().int().min(1).max(10000),
  manifest: z.string().regex(/^round-\d{4}\/manifest\.json$/).nullable(),
  open: z.object({ id: hex(64), name: shortText(60), since: shortText(40) }).nullable(),
  queue: z.array(z.object({ id: hex(64), name: shortText(60), slot: z.number().int().min(1).nullable() })).max(100),
  lastResult: z.object({ slot: z.number().int(), id: hex(64), ok: z.boolean(), error: z.string().max(500).optional(), at: z.string().max(40) }).nullable(),
  beacon: z
    .object({ blockNumber: z.number().int().positive(), announcedAt: z.string().max(40), applied: z.boolean(), blockHash: z.string().max(66).nullable(), synthetic: z.boolean(), waiting: shortText(500) })
    .nullable(),
  final: z
    .object({
      verify: z.object({ ok: z.boolean(), passed: z.number().int(), failed: z.number().int(), at: z.string().max(40) }),
      archive: z.object({ file: z.string().max(100), sha256: hex(64), bytes: z.number().int(), files: z.number().int().optional() }),
      verifiers: z.array(z.string().max(100)),
      transcript: z.string().max(100),
    })
    .nullable(),
  publicUrl: z.string().max(300),
  contact: shortText(300),
  updatedAt: z.string().max(40),
});
export type HostStatus = z.infer<typeof HostStatus>;

export function parseHostStatus(json: unknown): { ok: true; s: HostStatus } | { ok: false; error: string } {
  const r = HostStatus.safeParse(json);
  if (!r.success) return { ok: false, error: `Not a ceremony status file: ${r.error.issues.slice(0, 2).map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}` };
  return { ok: true, s: r.data };
}

/** Public id of a participant link: sha256(token) hex, as the service publishes it in status.json. */
export async function tokenId(token: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))));
}

/** Where this participant stands, from the service's status.json. */
export type HostedTurn =
  | { k: 'starting' }
  | { k: 'unknown' }
  | { k: 'waiting'; slot: number; ahead: number; current: number; currentName: string | null; checking: boolean }
  | { k: 'open'; slot: number; name: string | null }
  | { k: 'checking'; slot: number }
  | { k: 'rejected'; slot: number; error: string }
  | { k: 'done'; slot: number }
  | { k: 'closed'; final: boolean };

export function hostedTurn(s: HostStatus, myId: string | null): HostedTurn {
  const mine = myId ? s.queue.find((p) => p.id === myId) : undefined;
  if (mine?.slot != null) return { k: 'done', slot: mine.slot };
  if (s.status === 'closed' || s.status === 'final' || s.beacon) return { k: 'closed', final: s.status === 'final' };
  if (s.status === 'initializing') return { k: 'starting' };
  if (!mine) return { k: 'unknown' };
  const waiting = s.queue.filter((p) => p.slot == null);
  const pos = waiting.findIndex((p) => p.id === myId);
  if (pos === 0) {
    if (s.status === 'checking') return { k: 'checking', slot: s.nextSlot };
    if (s.lastResult && !s.lastResult.ok && s.lastResult.id === myId && s.lastResult.slot === s.nextSlot) return { k: 'rejected', slot: s.nextSlot, error: s.lastResult.error ?? 'the files did not pass the check' };
    return { k: 'open', slot: s.nextSlot, name: mine.name };
  }
  return { k: 'waiting', slot: s.nextSlot + pos, ahead: pos, current: s.nextSlot, currentName: waiting[0]?.name ?? null, checking: s.status === 'checking' };
}

/** One line for the participant, in plain words. */
export function turnText(t: HostedTurn): string {
  switch (t.k) {
    case 'starting':
      return 'The ceremony server is starting. This page checks again by itself.';
    case 'unknown':
      return 'This link is not in the list of participants. It may have been replaced: ask the coordinator for your link.';
    case 'waiting':
      return `You are #${t.slot}. #${t.current}${t.currentName ? ` (${t.currentName})` : ''} is ${t.checking ? 'being checked' : 'contributing'} now${t.ahead > 1 ? `, and ${t.ahead - 1} more before you` : ''}. Keep this tab open: the button below unlocks when it is your turn.`;
    case 'open':
      return `It is your turn: you are #${t.slot}. One click below downloads the keys, adds your randomness and sends the result.`;
    case 'checking':
      return `Your files arrived. The server is checking them (about a minute).`;
    case 'rejected':
      return `Your last upload did not pass the server's check (${t.error}). It is still your turn: contribute again below, or ask the coordinator.`;
    case 'done':
      return `Done: your contribution is #${t.slot} in the transcript. Thank you.`;
    case 'closed':
      return t.final ? 'The ceremony is finished. The final keys and the transcript are published.' : 'Contributions are closed: the random beacon is being applied.';
  }
}
