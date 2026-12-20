// Build (never sign, never send) a withdrawal from an Omega vault on Robinhood Chain mainnet: the device-signed
// actions with the Omega fee, the exact digests a device key would sign, and the review lines to show the user.
//
//   node examples/plan-vault-withdrawal.mjs 0xVault 0xRecipient 0.01
//
// Without arguments it uses an existing mainnet vault and a throwaway device key, so the plan is well-formed but
// would be refused on chain (that key is not a device of the vault). In a real app the device key
// lives on the user's device (@omegavaultrh/crypto) and the signed actions go to buildVaultTransferTx.
// Needs Node 20.19 or later. Set OMEGA_RPC_URL to use your own Robinhood Chain RPC instead of the public one.
import { createOmegaSdk } from '@omegavaultrh/sdk';
import { isDeviceActiveOnChain, planVaultWithdraw, readRecoveryState, vaultFactoriesFor, vaultWithdrawFee } from '@omegavaultrh/security';
import { describeVaultAction, deviceKeyHash, mldsaKeygen, vaultAuthDigest } from '@omegavaultrh/crypto';
import { formatUnits, parseUnits } from '@omegavaultrh/domain';

const CHAIN_ID = 4663; // Robinhood Chain mainnet
const sdk = createOmegaSdk({ chainId: CHAIN_ID, ...(process.env.OMEGA_RPC_URL ? { rpcUrl: process.env.OMEGA_RPC_URL } : {}) });
const rc = sdk.readClient;

const vault = process.argv[2] ?? '0xa1501af465e9f93a524ee5e24822fd0e2efc7772';
const recipient = process.argv[3] ?? '0x000000000000000000000000000000000000dEaD';
const amount = parseUnits(process.argv[4] ?? '0.01', 18);

const state = await readRecoveryState(rc, vault, vaultFactoriesFor(CHAIN_ID, null));
if (!state?.isOmegaVault) throw new Error(`${vault} is not an Omega vault on Robinhood Chain.`);

const device = mldsaKeygen(); // throwaway ML-DSA-65 key for the demo; never leaves this process
const keyHash = deviceKeyHash(device.publicKey);
const fee = await vaultWithdrawFee(rc); // live VAULT_WITHDRAW rate and Omega's fee address

const plan = planVaultWithdraw(
  { chainId: CHAIN_ID, deviceKeyHash: keyHash, asset: null, amount, recipient, nonce: state.nonce, expiry: state.chainNow + 15n * 60n },
  fee,
  (v) => `${formatUnits(v, 18)} ETH`,
);

const domain = { chainId: CHAIN_ID, vault: state.vault };
for (const line of plan.lines) console.log(`${line.label}: ${line.value}`);
plan.actions.forEach((action, i) => {
  console.log(`\nSignature ${i + 1}: ${describeVaultAction(domain, action)}`);
  console.log(`  digest to sign with ML-DSA-65: ${vaultAuthDigest(domain, action)}`);
});
console.log(`\nDevice key active in this vault: ${await isDeviceActiveOnChain(rc, state.vault, keyHash)} (a throwaway key is not)`);
console.log(`Vault balance now: ${formatUnits(await rc.client.getBalance({ address: state.vault }), 18)} ETH. Nothing was signed or sent.`);
