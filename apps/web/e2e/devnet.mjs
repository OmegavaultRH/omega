// Local devnet for E2E: starts anvil (31337) and deploys the vault factory with the real ML-DSA-65
// verifier from contracts/src/vault, built into apps/web/.devnet/out, then the privacy stack (devnet-privacy.mjs:
// pools, shielded-action adapters, local prover + ASP stand-in + relayer). Writes devnet.json (public/, dist/ and the
// E2E output directory when given).
// Local only: anvil's well-known dev account 0 pays gas; nothing touches a public network.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createWalletClient, createPublicClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { deployPrivacy, startPrivacyServices, mintTestToken, DEV } from './devnet-privacy.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = `${ROOT}.devnet/out`;
const ANVIL_KEY0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // public anvil dev key
export const RPC = 'http://127.0.0.1:8545';

const art = (file, name) => JSON.parse(readFileSync(`${OUT}/${file}/${name}.json`, 'utf8'));

export async function startAnvil() {
  const bin = `${process.env.HOME}/.foundry/bin/anvil`;
  const p = spawn(bin, ['--port', '8545', '--chain-id', '31337', '--gas-limit', '1000000000', '--disable-code-size-limit', '--silent'], { stdio: 'ignore' });
  const pc = createPublicClient({ chain: foundry, transport: http(RPC) });
  for (let i = 0; i < 50; i++) {
    try {
      await pc.getBlockNumber();
      return p;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  p.kill();
  throw new Error('anvil did not start');
}

/**
 * `opts.privacy` (default true): also deploy the privacy stack and start its services (stop them with
 * `manifest.stopServices()`). `opts.outDirs`: extra directories that receive devnet.json. `opts.webOrigins`: browser
 * origins allowed to call the local relayer / prover (CORS).
 */
export async function deploy(opts = {}) {
  const account = privateKeyToAccount(ANVIL_KEY0);
  const wc = createWalletClient({ account, chain: foundry, transport: http(RPC) });
  const pc = createPublicClient({ chain: foundry, transport: http(RPC) });
  const v = art('MLDSA65Verifier.sol', 'MLDSA65Verifier');
  const vh = await wc.deployContract({ abi: v.abi, bytecode: v.bytecode.object, gas: 900_000_000n });
  const verifier = (await pc.waitForTransactionReceipt({ hash: vh })).contractAddress;
  const f = art('OmegaVaultFactory.sol', 'OmegaVaultFactory');
  const fh = await wc.deployContract({ abi: f.abi, bytecode: f.bytecode.object, args: [verifier], gas: 900_000_000n });
  const factory = (await pc.waitForTransactionReceipt({ hash: fh })).contractAddress;
  const manifest = { chainId: 31337, factory, verifier, verifierKind: 'MLDSA65Verifier', deployedAt: new Date().toISOString(), note: 'Local anvil only. Verifier from contracts/src/vault.' };
  let services = null;
  if (opts.privacy !== false) {
    const d = await deployPrivacy(RPC, { mldsaVerifier: verifier });
    services = await startPrivacyServices(RPC, d, { webOrigins: opts.webOrigins ?? ['http://127.0.0.1:3200', 'http://localhost:3200'] });
    manifest.privacy = services.manifest;
    manifest.testToken = d.token;
    await mintTestToken(RPC, d.token, DEV.deployer, 1_000_000n * 10n ** 6n); // devnet test dollars (no value) for the E2E wallet
  }
  const dirs = ['public', 'dist'].filter((d) => existsSync(`${ROOT}${d}`)).map((d) => `${ROOT}${d}`);
  for (const dir of [...dirs, ...(opts.outDirs ?? [])]) if (existsSync(dir)) writeFileSync(`${dir}/devnet.json`, JSON.stringify(manifest, null, 2));
  Object.defineProperty(manifest, 'stopServices', { value: () => services?.stop(), enumerable: false });
  return manifest;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const p = await startAnvil();
  const m = await deploy();
  console.log(m);
  console.log('anvil running on', RPC, '· relayer :3502 · prover/ASP :3503 (Ctrl+C to stop)');
  process.on('SIGINT', () => (m.stopServices(), p.kill(), process.exit(0)));
}
