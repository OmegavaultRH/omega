/**
 * Plain send on Robinhood Chain: ETH (a value transfer) or an ERC-20 (`transfer(to, amount)`), signed by the user's own
 * wallet after a review. The transaction is built here and read back (decoded) before it can be signed.
 *
 * Checks before review (checkRecipient): a valid address, not the zero address, not your own address, not a token
 * contract (sending tokens to a token's own address loses them), a look-alike of a saved or known address, and whether
 * the address is a contract at all (read live).
 */
import { encodeFunctionData, getAddress, isAddress, keccak256, parseAbi, type Hex } from 'viem';
import { checkOmegaAccountChain, estimateFees, omegaAccountFactories, OMEGA_DEPLOYMENTS, opStackDataFee, type ReadClient } from '@omega/chain';
import { assetId, type Asset, type Material } from '@omega/domain';
import { analyzeTransaction, decodeCalldata, type AnalysisReport } from '@omega/security';
import { checkPoisoning, fullBook } from './security.ts';
import { knownContract, type BuiltTx, type ReviewCheck } from './swap.ts';
import { ALL_TOKENS } from './tokens.ts';

const ERC20 = parseAbi(['function transfer(address to, uint256 amount) returns (bool)']);
const ZERO = '0x0000000000000000000000000000000000000000';

export type RecipientLevel = 'empty' | 'invalid' | 'block' | 'warn' | 'ok';
export interface RecipientCheck {
  level: RecipientLevel;
  /** Short plain sentence for the line under the field. */
  text: string;
  address?: `0x${string}`;
  /** A look-alike of this saved/known entry. */
  lookalikeOf?: string;
  isContract?: boolean;
}

/**
 * 0x + 40 hex characters. Mixed case must be the exact EIP-55 checksum (a typo in a checksummed address is caught);
 * all lower-case or all upper-case carries no checksum and is accepted.
 */
export function isAddressInput(t: string): boolean {
  if (!/^0x[0-9a-fA-F]{40}$/.test(t)) return false;
  const body = t.slice(2);
  if (body === body.toLowerCase() || body === body.toUpperCase()) return true;
  return isAddress(t, { strict: true });
}

/** Synchronous part: format (with checksum), zero, self, known token contract, look-alikes. */
export function checkRecipientSync(raw: string, me: string | null, token?: Asset): RecipientCheck {
  const t = raw.trim();
  if (!t) return { level: 'empty', text: '' };
  if (!/^0x[0-9a-fA-F]{40}$/.test(t)) return { level: 'invalid', text: 'That is not a valid address. It starts with 0x and has 40 letters and numbers after it.' };
  if (!isAddressInput(t)) return { level: 'invalid', text: 'This address has a typo (its capital letters do not match). Copy it again.' };
  const address = t.toLowerCase() as `0x${string}`;
  if (address === ZERO) return { level: 'block', text: 'This is the zero address. Anything sent there is lost.', address };
  if (me && address === me.toLowerCase()) return { level: 'warn', text: 'This is your own address.', address };
  if (token && token.address !== 'native' && address === String(token.address).toLowerCase()) return { level: 'block', text: `This is the ${token.symbol} contract itself. Tokens sent there are lost.`, address };
  const reg = ALL_TOKENS.find((x) => x.address !== 'native' && String(x.address).toLowerCase() === address);
  if (reg) return { level: 'block', text: `This is the ${reg.symbol} token contract, not a person. Anything sent there is lost.`, address };
  const p = checkPoisoning(address, fullBook());
  if (p.lookalikes.length) {
    const m = p.lookalikes[0]!;
    return { level: 'warn', text: `Looks like “${m.similarTo.label}” but is a different address. Scammers do this. Check every character.`, address, lookalikeOf: m.similarTo.label };
  }
  if (p.known) return { level: 'ok', text: `Saved as “${p.known.label}”.`, address };
  // All capitals carries no checksum, so a typo cannot be caught: never a plain "valid".
  const body = t.slice(2);
  if (/[A-F]/.test(body) && body === body.toUpperCase() && getAddress(t) !== t) return { level: 'warn', text: 'No checksum in this address (all capitals). Check every character.', address };
  return { level: 'ok', text: 'Valid address.', address };
}

/** Adds the live "is it a contract?" read (a contract may not be able to use what you send). */
export async function checkRecipient(rc: ReadClient, raw: string, me: string | null, token?: Asset, otherChain?: (chainId: number) => ReadClient | undefined): Promise<RecipientCheck> {
  const c = checkRecipientSync(raw, me, token);
  if (c.level !== 'ok' && c.level !== 'warn') return c;
  const code = await rc.client.getCode({ address: getAddress(c.address!) }).catch(() => undefined);
  const isContract = !!code && code !== '0x';
  // SEC-V-01: an Omega vault or agent wallet exists on one chain only. With no code here, ask the other chains' Omega
  // factories (isVault / isWallet): a match means the send would be stuck, so it is blocked.
  if (!isContract && otherChain && !rc.chain.testnet) {
    const readers: Record<number, ReadClient | undefined> = {};
    for (const id of Object.keys(OMEGA_DEPLOYMENTS).map(Number)) if (id !== rc.chain.id && omegaAccountFactories(id).length) readers[id] = otherChain(id);
    const g = await checkOmegaAccountChain({ to: c.address!, destChainId: rc.chain.id, dest: rc, readers }).catch(() => null);
    if (g && !g.ok) return { ...c, level: 'block', isContract: false, text: g.message };
  }
  if (isContract && c.level === 'ok') return { ...c, level: 'warn', isContract, text: 'This is a contract, not a personal wallet. Send only if you know it can receive this.' };
  return { ...c, isContract };
}

export function buildSendTx(chainId: number, token: Asset, to: `0x${string}`, amount: bigint): BuiltTx {
  if (amount <= 0n) throw new Error('Enter an amount above 0.');
  if (token.address === 'native') return { chainId, to: to.toLowerCase() as `0x${string}`, data: '0x', value: amount };
  return { chainId, to: String(token.address).toLowerCase() as `0x${string}`, data: encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [getAddress(to), amount] }), value: 0n };
}

export interface SendPlan {
  tx: BuiltTx;
  material: Material;
  analysis: AnalysisReport;
  checks: ReviewCheck[];
  consistent: boolean;
}

/** Build + read back: the decoded transaction must pay exactly this amount of this token to this address. */
export function planSend(chainId: number, from: `0x${string}`, token: Asset, to: `0x${string}`, amount: bigint, now: number): SendPlan {
  const tx = buildSendTx(chainId, token, to, amount);
  const me = from.toLowerCase() as `0x${string}`;
  const dest = to.toLowerCase() as `0x${string}`;
  const native = token.address === 'native';
  const d = decodeCalldata(tx.to, tx.data, tx.value);
  const checks: ReviewCheck[] = native
    ? [
        { label: 'Pays the address you entered', ok: tx.to === dest, detail: tx.to },
        { label: 'Amount matches', ok: tx.value === amount, detail: `${tx.value} wei` },
        { label: 'No contract call', ok: tx.data === '0x', detail: tx.data === '0x' ? 'plain transfer' : 'has data' },
      ]
    : [
        { label: 'Calls the token you picked', ok: tx.to === String(token.address).toLowerCase(), detail: tx.to },
        { label: 'Pays the address you entered', ok: d.kind === 'erc20_transfer' && d.recipient === dest, detail: d.recipient ?? 'not decoded' },
        { label: 'Amount matches', ok: d.amount === amount, detail: `${d.amount ?? '?'} base units` },
        { label: 'Sends no ETH', ok: tx.value === 0n, detail: `${tx.value} wei` },
      ];
  const analysis = analyzeTransaction({ from: me, to: tx.to, data: tx.data, value: tx.value }, { chainId, now, addressBook: fullBook(), contractInfo: knownContract, intent: { kind: 'transfer', ...(native ? {} : { token: String(token.address).toLowerCase() as `0x${string}` }), recipient: dest, amount } });
  const material: Material = { chainId, from: me, to: tx.to, assetId: assetId(token), amountRaw: amount.toString(), valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data as Hex), recipient: dest };
  return { tx, material, analysis, checks, consistent: checks.every((c) => c.ok) };
}

/** Network fee ceiling for a send (estimate + 20 %, at 2× base fee + tip), read live. */
export async function sendFee(rc: ReadClient, from: `0x${string}`, tx: BuiltTx): Promise<bigint> {
  const [gas, fees, dataFee] = await Promise.all([rc.client.estimateGas({ account: from, to: tx.to, data: tx.data, value: tx.value }), estimateFees(rc), opStackDataFee(rc, from, tx)]);
  // OP Stack chains (Base) also charge the Ethereum data fee; 20% headroom on it like on gas.
  return ((gas * 12n) / 10n) * fees.maxFeePerGas + (dataFee * 12n) / 10n;
}
