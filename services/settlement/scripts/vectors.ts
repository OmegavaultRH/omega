/**
 * Generates services/settlement/test-vectors/merkle.json and cross-checks every leaf hash and the root
 * independently with Foundry's `cast` (abi-encode + keccak), i.e. without viem.
 *   node services/settlement/scripts/vectors.ts
 * Consumers (e.g. a Foundry test owned by the contracts track) can verify: for each leaf,
 * RewardDistributor.leafHash(epoch, account, asset, amount) == leaf (when deployed at `distributor` on `chainId`)
 * and MerkleProofLib.verify(proof, root, leaf) == true.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import type { Hex } from 'viem';
import { buildTree, getProof, leafHash, verifyProof } from '../src/merkle.ts';

const cast = join(homedir(), '.foundry/bin/cast');
const sh = (...args: string[]) => execFileSync(cast, args, { encoding: 'utf8' }).trim();

const cases = [
  {
    name: 'anvil-5-leaves-2-assets',
    chainId: 31337n,
    // Fixed test address (not a deployment).
    distributor: '0x0000000000000000000000000000000000000d15' as Hex,
    epoch: 2900n,
    leaves: [
      { account: '0x70997970c51812dc3a010c7d01b50e0d17dc79c8', asset: '0x5fbdb2315678afecb367f032d93f642f64180aa3', amount: 250n },
      { account: '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc', asset: '0x5fbdb2315678afecb367f032d93f642f64180aa3', amount: 750n },
      { account: '0x90f79bf6eb2c4f870365e785982e1f101e93b906', asset: '0x5fbdb2315678afecb367f032d93f642f64180aa3', amount: 1n },
      { account: '0x70997970c51812dc3a010c7d01b50e0d17dc79c8', asset: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', amount: 10n ** 18n },
      { account: '0x15d34aaf54267db7d7c367839aaf71a00a2c6a65', asset: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', amount: 123456789012345678901234567890n },
    ],
  },
  {
    name: 'single-leaf-4663',
    chainId: 4663n,
    distributor: '0x00000000000000000000000000000000000000d1' as Hex,
    epoch: 2914n,
    leaves: [{ account: '0x000000000000000000000000000000000000000a', asset: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', amount: 1n }],
  },
];

const out = [];
for (const c of cases) {
  const leaves = c.leaves.map((l) => {
    const leaf = leafHash({ chainId: c.chainId, distributor: c.distributor, epoch: c.epoch, account: l.account as Hex, asset: l.asset as Hex, amount: l.amount });
    const enc = sh('abi-encode', 'f(uint256,address,uint256,address,address,uint256)', c.chainId.toString(), c.distributor, c.epoch.toString(), l.account, l.asset, l.amount.toString());
    const viaCast = sh('keccak', sh('keccak', enc));
    if (viaCast.toLowerCase() !== leaf) throw new Error(`leaf mismatch vs cast for ${c.name}/${l.account}`);
    return { ...l, amount: l.amount.toString(), leaf };
  });
  const tree = buildTree(leaves.map((l) => l.leaf));
  // Independent root recomputation with cast (sorted-pair keccak), following each proof.
  const withProofs = leaves.map((l) => {
    const proof = getProof(tree, l.leaf);
    let h = l.leaf as string;
    for (const p of proof) {
      const [lo, hi] = BigInt(h) < BigInt(p) ? [h, p] : [p, h];
      h = sh('keccak', sh('concat-hex', lo, hi));
    }
    if (h.toLowerCase() !== tree.root || !verifyProof(proof, tree.root, l.leaf as Hex)) throw new Error(`proof mismatch vs cast for ${c.name}`);
    return { ...l, proof };
  });
  out.push({ name: c.name, chainId: c.chainId.toString(), distributor: c.distributor, epoch: c.epoch.toString(), root: tree.root, leaves: withProofs });
}

const doc = {
  description:
    'RewardDistributor Merkle vectors. leaf = keccak256(bytes.concat(keccak256(abi.encode(chainid, distributor, epoch, account, asset, amount)))); node = keccak256(sorted pair). Leaf hashes and roots cross-checked with Foundry cast at generation time.',
  generatedBy: 'services/settlement/scripts/vectors.ts',
  castVersion: sh('--version').split('\n')[0],
  cases: out,
};
const file = join(dirname(fileURLToPath(import.meta.url)), '../test-vectors/merkle.json');
writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
console.log(`wrote ${file}: ${out.length} cases, ${out.reduce((n, c) => n + c.leaves.length, 0)} leaves, all cross-checked with cast`);
