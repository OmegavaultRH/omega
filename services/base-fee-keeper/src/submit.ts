/**
 * Transaction submitters. Both simulate every call against Base first (eth_call from the sender), so a call the
 * contracts would refuse is reported, not sent.
 *   dry-run: prints the unsigned transaction (to, data, value) for any wallet to send; signs nothing.
 *   send:    signs with the account given by the caller (the CLI reads KEEPER_PRIVATE_KEY from the environment),
 *            sends, and waits for the receipt.
 */
import { BaseError, ContractFunctionRevertedError, decodeErrorResult, type Account, type Address, type Chain, type Hex, type PublicClient, type WalletClient } from 'viem';
import { FEE_SINK_ABI, FORWARDER_ABI } from './abi.ts';
import type { SubmitResult, Submitter, TxRequest } from './keeper.ts';

function revertReason(e: unknown): string {
  if (e instanceof BaseError) {
    const data = (e.walk((x) => typeof (x as { data?: unknown }).data === 'string') as { data?: Hex } | null)?.data;
    if (data && data.length >= 10) {
      for (const abi of [FORWARDER_ABI, FEE_SINK_ABI]) {
        try {
          const d = decodeErrorResult({ abi, data });
          return `${d.errorName}(${(d.args ?? []).map(String).join(', ')})`;
        } catch {
          /* try the next ABI */
        }
      }
    }
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError);
    return (rev as BaseError | null)?.shortMessage ?? e.shortMessage;
  }
  return String((e as Error)?.message ?? e).slice(0, 200);
}

async function simulate(client: PublicClient, from: Address, tx: TxRequest): Promise<string | null> {
  try {
    await client.call({ account: from, to: tx.to, data: tx.data, value: tx.value });
    return null;
  } catch (e) {
    return revertReason(e);
  }
}

export function dryRunSubmitter(client: PublicClient, from: Address): Submitter {
  return {
    mode: 'dry-run',
    from,
    async submit(tx) {
      const err = await simulate(client, from, tx);
      return err ? { kind: 'simulation_failed', error: err } : { kind: 'printed' };
    },
  };
}

export function sendSubmitter(client: PublicClient, wallet: WalletClient, account: Account, chain: Chain): Submitter {
  return {
    mode: 'send',
    from: account.address,
    async submit(tx): Promise<SubmitResult> {
      const err = await simulate(client, account.address, tx);
      if (err) return { kind: 'simulation_failed', error: err };
      const hash = await wallet.sendTransaction({ account, chain, to: tx.to, data: tx.data, value: tx.value });
      const r = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
      return { kind: r.status === 'success' ? 'mined' : 'reverted', hash, block: r.blockNumber, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, logs: r.logs };
    },
  };
}
