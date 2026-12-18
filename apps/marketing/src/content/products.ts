/**
 * Product showroom content. Availability is NOT written here: it is read from the @omega/domain FEATURES
 * registry by feature id, so the site can never claim more than the registry.
 */
import { economicsState } from '@omega/domain/maturity';
import { omegaLaunchText } from '@omega/domain/omegaToken';

const SPLIT_LIVE = economicsState().split;

export type FigureKind = 'vault' | 'screen' | 'pool' | 'qpool' | 'swap' | 'bridge' | 'liquidity' | 'rewards' | 'dev';

export interface Product {
  id: string;
  no: string;
  name: string;
  /** Honest sub-name where the plain name could over-claim. */
  qualifier?: string;
  line: string;
  useCase: string;
  mechanism: string[];
  constraints: string[];
  featureIds: string[];
  figure: FigureKind;
  docs?: string;
}

export const PRODUCTS: Product[] = [
  {
    id: 'vaults', no: '01', name: 'Vaults', figure: 'vault',
    line: 'Your long-term balance, behind a post-quantum signature. The vault moves only when an enrolled device signs with ML-DSA-65 (FIPS 204), and the contract verifies it on-chain.',
    useCase: 'Your everyday wallet key has no authority over the vault. Steal it, or one day forge it, and the vault still does not move. You hold every key; no one else can sign for you.',
    mechanism: [
      'You create a vault, a smart account, from the wallet you already use. The wallet pays for creation and gets no spending power over it.',
      'Each enrolled device holds an ML-DSA-65 key (FIPS 204) in an encrypted container on that device.',
      'Every vault action is an exact payload: asset, amount, recipient, nonce, expiry, chain. The device signs it and the vault contract verifies it.',
      'Recovery uses a separately generated recovery key and a timelock that your devices can cancel.',
    ],
    constraints: [
      'Only what you move into a vault is covered. Your ordinary wallet is not protected against quantum attacks.',
      'Stylus activations are paused on Robinhood Chain, so the on-chain verifier path is pure Solidity for now.',
      'Live since 15 Dec 2026 on Robinhood Chain: create a vault, link devices and recover from the website.',
    ],
    featureIds: ['pq-vault', 'device-authorization', 'vault-recovery', 'local-key-storage'],
  },
  {
    id: 'wallet-security', no: '02', name: 'Wallet Security', figure: 'screen',
    line: 'See what a transaction will do before you sign it. Screening runs on your device and says how sure it is.',
    useCase: 'Catch an unlimited approval, a lookalike recipient or a permit you did not mean to sign, before it is signed, not after.',
    mechanism: [
      'Decodes calldata on your device: token transfers and approvals, permits, Permit2, common routers and nested multicalls.',
      'Each finding is marked as evidence or as a heuristic, with the exact field it comes from.',
      'Allowance review reads Approval logs over bounded block ranges. Revoking builds approve(spender, 0) for your own wallet to sign.',
    ],
    constraints: [
      '“No known risk found” is the strongest result. It never means safe.',
      'No external threat feed is connected. Lookalike checks compare against your own address book.',
      'Screening only runs when you ask for it.',
    ],
    featureIds: ['tx-screening', 'allowance-review', 'address-risk'],
  },
  {
    id: 'privacy-pools', no: '03', name: 'Privacy Pools', figure: 'pool',
    line: 'Break the public link between who paid and who was paid. Deposit into a shared pool, then swap, send, bridge out or withdraw straight from your note, with a zero-knowledge proof.',
    useCase: 'Use your funds without publishing a direct link back to the address that deposited them. Your note secret stays on your device; no operator holds your funds.',
    mechanism: [
      'A deposit publishes a commitment: a hash of the value, a label and a secret only your device knows.',
      'A withdrawal proves, without saying which, that you own one unspent commitment in the pool and that its label is in an approved association set. A nullifier hash stops the same note being spent twice.',
      'Shielded swaps spend a note straight into a Uniswap v3 swap and put the output into a new note, in one transaction. A batched variant (many notes, one swap per epoch) is deployed but not offered on Robinhood Chain, which has only one token pool.',
      'Private sends create a new note for someone else from the receive code they share, or pay their stealth address. Private bridge-out spends a note straight into the canonical withdrawal to Ethereum.',
      'Stealth addresses (ERC-5564): share one meta-address and every payment lands at a fresh one-time address only your viewing key can find. The standard announcer and registry already exist on Robinhood Chain.',
      'Every note an action creates carries an exit you choose, so it can always be withdrawn publicly in full, even if the association set never approves it.',
    ],
    constraints: [
      'Amounts, tokens and timing stay public in every shielded action. The pool hides the link between accounts, nothing more.',
      'Privacy depends on how many others use the pool and on amount and timing. Deposits and withdrawals stay public.',
      'A stealth payment hides which account it is for. The sender, token and amount stay public.',
      'Private bridge-out names the Ethereum recipient publicly. A deposit from Ethereum into a pool is an ordinary public deposit.',
      'Proofs are PLONK on BN254 over the public Hermez Powers of Tau, which is classical. No setup ceremony is needed and anyone can rebuild the verifiers.',
      'Live since 17 Dec 2026 for ETH and USDG: deposits, withdrawals, private sends and private bridge-out. Shielded swaps are live since 18 Dec 2026.',
          ],
    featureIds: ['privacy-pools', 'shielded-swaps', 'private-sends', 'private-bridge-out', 'stealth-addresses'],
  },
  {
    id: 'quantum-privacy-pools', no: '04', name: 'Quantum Privacy Pools', qualifier: 'Privacy pool with post-quantum spend authorization', figure: 'qpool',
    line: 'A post-quantum lock on every spend. Withdrawing needs the zero-knowledge proof and an ML-DSA signature from a one-time key committed inside the note.',
    useCase: 'Leaked note secrets are not enough. Neither is a stolen classical key. Without the post-quantum signature, the note does not move.',
    mechanism: [
      'The note commits to the hash of a one-time ML-DSA public key.',
      'Withdrawing needs the zero-knowledge proof and a post-quantum signature over the exact withdrawal.',
      'The public exit (ragequit) needs the same signature. There is no classical-only path.',
      'Self-serve: anyone can create one for an approved asset through the pool registry, as its own pool kind. It is never merged with, or replaced by, a classical pool.',
    ],
    constraints: [
      'The proof system (PLONK on BN254) is classical. A large quantum computer could forge proofs and drain the pool. This is not a quantum-resistant pool.',
      'Only spend authorization is post-quantum. Proofs, encryption, curve and settlement chain remain classical.',
      'Live since 17 Dec 2026: Quantum Privacy Pools for ETH and USDG are deployed on Robinhood Chain.',
    ],
    featureIds: ['quantum-privacy-pools'],
  },
  {
    id: 'swaps', no: '05', name: 'Swaps', figure: 'swap',
    line: 'Swap any token on Robinhood Chain without giving up control. You review and sign every swap yourself. Omega fee 0.30% (0.10% between stablecoins), shown before you sign.',
    useCase: 'See how your price compares before you commit. Know the route, fee tier, minimum received and expiry before you sign. Approvals cover the exact amount, never more.',
    mechanism: [
      'The best route across Uniswap v2, v3 and v4 and Pons pools is read at one pinned block.',
      'The swap runs through the Omega swap contract, which takes the Omega fee in ETH or USDG and sends it to Omega’s fee collector.',
      'The same trade is priced on Uniswap v4 (its on-chain quoter), KyberSwap and ParaSwap, side by side.',
      'The transaction is built locally with a minimum received and your address as recipient. Approvals are for the exact amount only.',
      'From a privacy pool, a shielded swap pays from your note instead of a public account (see Privacy Pools).',
    ],
    constraints: [
      'Comparison prices are quotes only. Aggregator calldata cannot be fully decoded here, so it is never sent.',
      'The swap contract trades only on the venues it started with (Uniswap v2, v3 and v4, Pons). A new venue waits a public 2-day period.',
      'Before you review a swap, a risk check reads the token and simulates a small buy and sell. Tokens that cannot be sold are blocked.',
      'There is no private order routing. A shielded swap is still a public swap on the DEX: tokens, amounts and timing are visible.',
      'Pool fees and gas go to others and are shown separately from any Omega fee.',
    ],
    featureIds: ['public-swap', 'private-swap'],
  },
  {
    id: 'bridges', no: '06', name: 'Bridges', figure: 'bridge',
    line: 'Both ways between Ethereum and Robinhood Chain. The canonical bridge in and out, compared side by side with Across and Relay on fee, time and trust.',
    useCase: 'Pick the route that fits: the canonical bridge with no third party in the path, or a faster partner route with its trust model spelled out. Every waiting period is shown up front.',
    mechanism: [
      'Deposits from Ethereum go through the canonical Inbox (ETH) or gateway router (ERC-20). The retryable ticket is tracked on Robinhood Chain and can be redeemed by hand if the automatic step fails.',
      'Withdrawals start on Robinhood Chain. Omega reads claim readiness from the Ethereum Outbox (about 6.4 days on mainnet), then builds the Ethereum claim with an outbox proof checked against the Outbox root.',
      'Across and Relay quotes sit next to the canonical route. Each partner deposit is decoded and checked against your request (recipient, output token, destination chain) before your wallet signs.',
      'Your own wallet signs every step. Fills and claims are tracked read-only.',
      'Omega bridge (launching soon): you lock your money in the Omega bridge contract, an independent relayer pays the recipient on the other chain, and the relayer is paid back only after the chains’ own messaging confirms it. Omega holds no reserve. If nobody fills in time, you get everything back.',
    ],
    constraints: [
      'Official-bridge withdrawals, Across and Relay from Robinhood Chain go through Omega’s fee contracts, which take a 0.10% Omega fee shown before you approve. Tracking and claim building are checked against real mainnet bridge history.',
      'Partner bridges add their own trust model and fees. Chainlink CCIP is verified but not integrated; Stargate is not deployed for Robinhood Chain.',
      'Private bridge-out hides which pool note paid, not the Ethereum recipient, amount or timing. Inbound stays public. Omega never claims cross-chain privacy.',
    ],
    featureIds: ['public-bridge', 'public-bridge-deposits', 'partner-bridges', 'cross-chain-infra', 'private-bridge'],
  },
  {
    id: 'protected-liquidity', no: '07', name: 'Protected Liquidity', figure: 'liquidity',
    line: 'Vault-grade authorization for liquidity. Your Uniswap v3 position moves only with the same post-quantum signature as the vault.',
    useCase: 'Provide liquidity without leaving the position withdrawable by an everyday wallet key.',
    mechanism: [
      'The vault holds the position NFT. Removing liquidity, collecting fees, burning or moving it is a vault action signed with ML-DSA-65 by an enrolled device.',
      'The signature covers the exact terms, and funds go only to the vault or an address you signed.',
      'Proven with real signatures against the real Uniswap position manager on Robinhood Chain.',
    ],
    constraints: [
      '“Protected” means withdrawal authorization. It does not protect against price moves or LP losses.',
      'Live: move a position into your vault and sign liquidity actions from the website.',
    ],
    featureIds: ['protected-liquidity', 'omega-dex'],
  },
  {
    id: 'rewards', no: '08', name: 'Rewards', figure: 'rewards',
    line: 'Lock $OMEGA, earn half of Omega’s product fees. 50 % of the fees Omega’s products take go to the people who lock $OMEGA on HoodLock, paid every week once rewards start; 40 % buys and burns $LOCK; 10 % goes to the team. ' + (SPLIT_LIVE ? 'Split by contract on Robinhood Chain.' : 'Split by contract once the $LOCK buyback is connected.'),
    useCase: 'See where every unit of Omega’s product fees goes, and why. Every split is integer math you can check against the chain.',
    mechanism: [
      '40 % buys $LOCK and burns it, for HoodLock.',
      '50 % goes to eligible $OMEGA locked on HoodLock, in weekly epochs.',
      '10 % goes to team and operations, to a disclosed destination.',
      'Basis points 4000 / 5000 / 1000, integer math, rounding dust carried forward and never assigned.',
      'Lock, extend and withdraw on HoodLock’s own locker, signed by your wallet. Omega reads the fee and allowance, simulates the call, decodes it independently and shows the exact terms first. Approvals are exact-amount only.',
    ],
    constraints: [
      omegaLaunchText('$OMEGA launches on Pons and has not launched yet. The official address will appear on the $OMEGA page.'),
      SPLIT_LIVE
        ? 'The $LOCK buyback is live: it buys on the Uniswap v3 LOCK/WETH pool, within a price limit set by the pool’s 30-minute average, and burns what it buys. Every purchase and burn prints on the Proof Machine.'
        : 'The $LOCK buyback buys on the Uniswap v3 LOCK/WETH pool. It starts when the buyback is connected (Launching soon); nothing has been bought or burned yet.',
      'No rewards are paid and none are promised.',
      'The split covers Omega’s product fees.',
      SPLIT_LIVE
        ? 'The fee and split contracts are live: Omega’s product fees collect in the FeeCollector, and once a fee is an hour old anyone can settle it into the 40 / 50 / 10 split. The 50 % rewards share waits in the reward distributor until weekly rewards start.'
        : 'The fee contracts are live: Omega’s product fees collect in the FeeCollector now. The 40 / 50 / 10 split contract is deployed and starts splitting once the $LOCK buyback contract is connected; until then every fee waits in the FeeCollector.',
      'Lock, extend and withdraw on HoodLock work today, signed in your own wallet. A lock through Omega has a 0.10% Omega fee, shown before you approve; extending and withdrawing have none.',
    ],
    featureIds: ['revenue-split', 'weekly-rewards', 'buyback-burn', 'omega-token', 'hoodlock-read', 'hoodlock-actions'],
  },
  {
    id: 'developer-tools', no: '09', name: 'Developer Tools', figure: 'dev',
    line: 'Build on the same engine. Typed reads, transaction builders and screening, exactly as the apps use them.',
    useCase: 'Read HoodLock locks, quote swaps or screen a transaction from your own code.',
    mechanism: [
      'An SDK with typed read-only queries, calldata builders and the security analysis.',
      'A public API for aggregate transparency data, with a typed contract.',
      'An event reader that only trusts finalized blocks.',
    ],
    constraints: [
      'The public API is live at api.omegavault.tech/v1 (read-only). The SDK is not published to a package registry yet; it is published on npm once the founder approves the release.',
      'The source code is public on GitHub (github.com/OmegavaultRH/omega).',
    ],
    featureIds: ['sdk', 'public-api', 'indexer'],
  },
];

export const productById = (id: string) => PRODUCTS.find((p) => p.id === id);
