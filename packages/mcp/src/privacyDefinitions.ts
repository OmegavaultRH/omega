/**
 * Tool definitions for getting money out of the Omega privacy pools (privacyTools.ts). Kind `local`: they read a notes
 * file on this machine, so only the local (stdio) server offers them, never the hosted one. They never sign or send.
 */
import { z } from 'zod';
import type { PrivacyTools } from './privacyTools.ts';

export interface PrivacyToolDefinition<Shape extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  inputSchema: Shape;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  kind: 'local';
  run: (tools: Pick<PrivacyTools, 'privacyNotes' | 'privacyRagequitBuild' | 'privacyWithdrawBuild'>, input: z.infer<z.ZodObject<Shape>>) => Promise<unknown>;
}

const def = <S extends z.ZodRawShape>(d: PrivacyToolDefinition<S>) => d as unknown as PrivacyToolDefinition;

const notesFile = z.string().min(2).max(1024).describe('Absolute path of the notes file on this machine: the Omega app’s encrypted backup (.omgs; its passphrase must be in OMEGA_PRIVACY_NOTES_PASSPHRASE in this server’s environment, never in a tool argument) or its plain JSON notes. Secrets in it are never shown.');
const chainId = z.number().int().positive().optional().describe('4663 Robinhood Chain (default) or a chain where Omega privacy pools are deployed (8453 Base, 42161 Arbitrum One)');
const pick = {
  noteId: z.string().max(18).regex(/^n_[0-9a-f]{16}$/).optional().describe('The note id from omega_privacy_notes'),
  precommitment: z.string().max(78).regex(/^\d{1,78}$/).optional().describe('Or the note’s precommitment (decimal), e.g. one the owner registered with setNotes'),
  commitment: z.string().max(78).regex(/^\d{1,78}$/).optional().describe('Or the note’s commitment (decimal)'),
};
const txHash = z.string().max(66).regex(/^0x[0-9a-fA-F]{64}$/);
const address = z.string().min(42).max(42).describe('0x address');
const readLocal = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

export const PRIVACY_TOOL_DEFINITIONS: readonly PrivacyToolDefinition[] = Object.freeze([
  def({
    name: 'omega_privacy_notes',
    title: 'Privacy-pool notes in a notes file',
    description:
      'Lists the privacy-pool notes in the caller’s notes file (local), without their secrets: pool, asset, amount, whether the deposit is on chain yet (notes an agent wallet deposited with are found by their precommitment, or by depositTxHashes where the RPC refuses event searches), whether it is spent, whether the pool’s approval service (ASP) approved it, the depositor and how it can leave the pool (public ragequit or private withdrawal). Read-only.',
    inputSchema: { notesFile, chainId, depositTxHashes: z.array(txHash).max(32).optional().describe('Deposit transactions (e.g. the agent’s privacy deposits) to find pending notes by receipt') },
    annotations: readLocal,
    kind: 'local',
    run: (t, i) => t.privacyNotes(i),
  }),
  def({
    name: 'omega_privacy_ragequit_build',
    title: 'Build the public exit of a privacy note (ragequit, unsigned)',
    description:
      'The public emergency exit of one note back to the account that deposited it, with no approval needed: proved on this machine with the pinned proving keys (the secrets never leave it), simulated, returned unsigned. A deposit by an Omega agent wallet is exited by its OWNER with ownerExecute(pool, 0, ragequit) on the wallet (the money returns to the wallet); a note an action created is exited by its exit owner through the adapter (exitRagequit). Public: it links the deposit and the exit.',
    inputSchema: { notesFile, ...pick, chainId, owner: address.optional().describe('The account you expect to sign (the depositor, or the agent wallet’s owner); refused if it is not the one that may'), depositTxHash: txHash.optional().describe('The deposit transaction, for a note still pending in the file where the RPC refuses event searches') },
    annotations: readLocal,
    kind: 'local',
    run: (t, i) => t.privacyRagequitBuild(i),
  }),
  def({
    name: 'omega_privacy_withdraw_build',
    title: 'Build a private withdrawal of a privacy note (unsigned, not sent)',
    description:
      'The private withdrawal of a whole note to any address, once the pool’s approval service (ASP) approved its deposit: proved on this machine. mode "relayer" (default for classical pools) returns the relayer request (POST /v1/jobs body with the quote, public data only) WITHOUT sending it; mode "self" returns the pool.withdraw transaction for `account` (it pays the gas and becomes the public sender: use a fresh address). The whole note leaves, so no new note is created.',
    inputSchema: {
      notesFile,
      ...pick,
      recipient: address.describe('Who receives the money'),
      chainId,
      mode: z.enum(['relayer', 'self']).optional(),
      account: address.optional().describe('mode "self": the account that sends the withdrawal'),
      depositTxHash: txHash.optional(),
    },
    annotations: readLocal,
    kind: 'local',
    run: (t, i) => t.privacyWithdrawBuild(i),
  }),
]);

export const PRIVACY_TOOL_NAMES: readonly string[] = Object.freeze(PRIVACY_TOOL_DEFINITIONS.map((d) => d.name));
