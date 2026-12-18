/**
 * Wallet integration: how a wallet embeds OMEGA analysis before showing its own confirmation, and scans
 * allowances to offer user-signed revocations. Read-only.
 *   node packages/sdk/examples/wallet-integration.ts [ownerAddress]
 */
import { encodeFunctionData, erc20Abi, maxUint256 } from 'viem';
import { createOmegaSdk } from '@omega/sdk';

const sdk = createOmegaSdk({ chainId: 4663 });
const owner = (process.argv[2] ?? '0x000000000000000000000000000000000000dEaD') as `0x${string}`;
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;

// A dApp asks the wallet to sign an unlimited approval to an address the user did not intend.
const request = { from: owner, to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: ['0xbadbadbadbadbadbadbadbadbadbadbadbadbad0', maxUint256] }) };
try {
  const report = await sdk.security.analyze(request, { intent: { kind: 'swap', spender: '0xcaf681a66d020601342297493863e78c959e5cb2' }, addressBook: [] });
  console.log(`${report.verdictText}`);
  for (const f of report.findings) console.log(` - [${f.severity}/${f.basis}/${f.confidence}] ${f.title}: ${f.explanation} → ${f.safeActions.join(', ')}`);

  // Allowance review over a bounded, finalized block range.
  const fin = await sdk.chain.finality();
  const scan = await sdk.security.scanAllowances(owner, { fromBlock: fin.finalized!.number - 200_000n, pageSize: 25_000n, maxPages: 10 });
  console.log(`allowances for ${owner} in blocks ${scan.scannedFrom}-${scan.scannedTo} (state at ${scan.stateBlock}, ${scan.provider}): ${scan.entries.length} non-zero${scan.complete ? '' : ' (partial)'}`);
  for (const err of scan.errors) console.log(' ! ' + err);
  for (const e of scan.entries) {
    const revoke = sdk.tx.buildRevoke(e.token, e.spender, e.kind);
    console.log(` - ${e.token} → ${e.spender}: ${e.unlimited ? 'UNLIMITED' : e.current} | revoke calldata ${revoke.data.slice(0, 10)}… (user signs in wallet)`);
  }
} catch (e) {
  console.error('failed:', (e as Error).message);
  process.exitCode = 1;
}
