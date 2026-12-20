// Read an Omega quantum-resistant vault on Robinhood Chain mainnet (read-only, no wallet, no keys).
//
//   node examples/read-vault.mjs                 the newest vault made by an Omega vault factory
//   node examples/read-vault.mjs 0xYourVault     a vault you choose
//
// Needs Node 20.19 or later. Set OMEGA_RPC_URL to use your own Robinhood Chain RPC instead of the public one.
import { createOmegaSdk, omegaContracts } from '@omegavaultrh/sdk';
import { deviceLogStart, logRanges, readRecoveryState, vaultFactoriesFor } from '@omegavaultrh/security';
import { formatUnits } from '@omegavaultrh/domain';
import { parseAbiItem } from 'viem';

const CHAIN_ID = 4663; // Robinhood Chain mainnet
const sdk = createOmegaSdk({ chainId: CHAIN_ID, ...(process.env.OMEGA_RPC_URL ? { rpcUrl: process.env.OMEGA_RPC_URL } : {}) });
const rc = sdk.readClient;

const factories = vaultFactoriesFor(CHAIN_ID, null); // every Omega vault factory on this chain, newest first
console.log('Omega vault factories:', factories.join(', '));
console.log('Omega fee collector:', omegaContracts(CHAIN_ID).feeCollector ?? 'not deployed');

let vault = process.argv[2];
if (!vault) {
  // No address given: find the newest VaultCreated event of the Omega factories.
  const event = parseAbiItem('event VaultCreated(address indexed vault, bytes32 indexed deviceKeyHash, bytes32 indexed recoveryKeyHash, uint64 recoveryDelay)');
  const head = await rc.client.getBlockNumber();
  const ranges = logRanges(deviceLogStart(CHAIN_ID, factories.at(-1), head), head).reverse();
  for (const [fromBlock, toBlock] of ranges) {
    const logs = (await Promise.all(factories.map((address) => rc.client.getLogs({ address, event, fromBlock, toBlock })))).flat().sort((a, b) => Number(a.blockNumber - b.blockNumber));
    if (logs.length) {
      vault = logs.at(-1).args.vault;
      break;
    }
  }
  if (!vault) throw new Error('No Omega vault found on chain yet.');
}

const state = await readRecoveryState(rc, vault, factories);
if (!state) throw new Error(`${vault} is not a contract on Robinhood Chain.`);
const balance = await rc.client.getBalance({ address: state.vault, blockNumber: state.block });
console.log({
  vault: state.vault,
  isOmegaVault: state.isOmegaVault,
  madeBy: state.madeBy,
  balanceEth: formatUnits(balance, 18),
  nonce: state.nonce,
  activeDevices: state.activeDeviceCount,
  recoveryDelayDays: Number(state.recoveryDelay) / 86400,
  recoveryPending: state.pending.executeAfter > 0n,
  block: state.block,
});
