// Tell the official $OMEGA token from a lookalike on Robinhood Chain mainnet (read-only).
//
//   node examples/check-omega-token.mjs                check the official $OMEGA address
//   node examples/check-omega-token.mjs 0xSomeToken    check any token address
//
// Identity is the address, never the name or symbol: anyone can deploy a token called "OMEGA" or "ΩMEGA".
// Needs Node 20.19 or later. Set OMEGA_RPC_URL to use your own Robinhood Chain RPC instead of the public one.
import { createOmegaSdk } from '@omegavaultrh/sdk';
import { readTokenMetadata, TOKEN_META_ISSUE_TEXT } from '@omegavaultrh/chain';
import { isOfficialOmega, omegaLookalike, omegaToken } from '@omegavaultrh/domain/omegaToken';

const CHAIN_ID = 4663; // Robinhood Chain mainnet
const sdk = createOmegaSdk({ chainId: CHAIN_ID, ...(process.env.OMEGA_RPC_URL ? { rpcUrl: process.env.OMEGA_RPC_URL } : {}) });

const official = omegaToken(CHAIN_ID);
console.log(`Official $OMEGA on Robinhood Chain: ${official ? official.address : 'not launched yet'}`);

const address = process.argv[2] ?? official?.address;
if (!address) process.exit(0);

// On-chain name, symbol, decimals and supply, cleaned of hidden characters, plus the issues found.
const meta = await readTokenMetadata(sdk.readClient, address);
const verdict = isOfficialOmega(CHAIN_ID, meta.address)
  ? 'OFFICIAL $OMEGA'
  : omegaLookalike(meta.name, meta.symbol)
    ? 'LOOKALIKE: presents itself as OMEGA but is not the official address'
    : 'not $OMEGA';
console.log(`${meta.address}: ${meta.symbol} (${meta.name}), ${meta.decimals} decimals -> ${verdict}`);
for (const issue of meta.issues) console.log(`  issue: ${TOKEN_META_ISSUE_TEXT[issue]}`);

// The same check on names alone, the way a scam token would try to look.
for (const [name, symbol] of [['Omega', 'ΩMEGA'], ['0mega Token', 'OMG'], ['Wrapped Ether', 'WETH']]) {
  console.log(`name "${name}", symbol "${symbol}": ${omegaLookalike(name, symbol) ?? 'no OMEGA lookalike'}`);
}
