#!/usr/bin/env node
// Installs the packed SDK tarballs (dist-npm/tarballs, from `node scripts/sdk/stage.mjs --pack`) into a fresh npm
// project outside the repository, then:
//   1. runs the examples there with Node (ESM), importing the public @omegavaultrh/* names;
//   2. type-checks a TypeScript file against the published declarations (NodeNext, strict, skipLibCheck off for the
//      @omegavaultrh packages), including the agent-tools adapters (with @langchain/core, their optional peer).
// Needs the npm registry for the third-party dependencies (viem, zod, @noble/*, @scure/*) and the Robinhood Chain RPC
// for the examples. Pass --keep to keep the temporary project.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OUT, ROOT, SDK_PACKAGES, publicName } from './packages.mjs';

const tarDir = join(OUT, 'tarballs');
const tarballs = readdirSync(tarDir).filter((f) => f.endsWith('.tgz')).map((f) => join(tarDir, f));
if (tarballs.length !== SDK_PACKAGES.length) throw new Error(`expected ${SDK_PACKAGES.length} tarballs in ${tarDir}, found ${tarballs.length}; run node scripts/sdk/stage.mjs --pack`);

const dir = mkdtempSync(join(tmpdir(), 'omega-sdk-consumer-'));
const run = (cmd, args) => execFileSync(cmd, args, { cwd: dir, stdio: 'inherit' });
try {
  process.stdout.write(`consumer project: ${dir}\n`);
  run('npm', ['init', '-y', '--silent']);
  run('npm', ['pkg', 'set', 'type=module']);
  run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', ...tarballs]);
  // The optional peer of @omegavaultrh/agent-tools/langchain, for the type check below.
  run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', '@langchain/core@^1.0.0']);
  run('npm', ['ls', ...SDK_PACKAGES.map(publicName)]);

  // 1. ESM in Node: the examples, unchanged.
  for (const f of ['check-omega-token.mjs', 'quote-omega-swap.mjs', 'read-vault.mjs', 'plan-vault-withdrawal.mjs', 'agent-tools.mjs']) {
    copyFileSync(join(ROOT, 'examples', f), join(dir, f));
    process.stdout.write(`\n--- node ${f}\n`);
    run('node', [f]);
  }

  // 2. TypeScript against the published declarations.
  writeFileSync(
    join(dir, 'check.ts'),
    `import { createOmegaSdk, type OmegaSdk, type UnsignedTx } from '@omegavaultrh/sdk';
import { quoteAnyTokenRoute, type AnyTokenRoute } from '@omegavaultrh/chain';
import { planVaultWithdraw, type VaultWithdrawPlan } from '@omegavaultrh/security';
import { deviceKeyHash, mldsaKeygen } from '@omegavaultrh/crypto';
import { hdAddress, isValidMnemonic } from '@omegavaultrh/crypto/hdwallet';
import { parseUnits, splitRevenue, type Amount, type RevenueSplit } from '@omegavaultrh/domain';
import { isOfficialOmega } from '@omegavaultrh/domain/omegaToken';
import { formatFeeBps } from '@omegavaultrh/domain/fees';
import * as privacy from '@omegavaultrh/privacy';
import { createOmegaAgentTools, OmegaAgentToolError, type OmegaAgentTool } from '@omegavaultrh/agent-tools';
import { createOmegaAiSdkTools, type OmegaAiSdkTool } from '@omegavaultrh/agent-tools/ai-sdk';
import { createOmegaLangChainTools } from '@omegavaultrh/agent-tools/langchain';
import { UNSIGNED_TOOL_NAMES, createOmegaMcpServer } from '@omegavaultrh/mcp';

const sdk: OmegaSdk = createOmegaSdk({ chainId: 4663 });
const fee: bigint = parseUnits('1.5', 6);
const split: RevenueSplit = splitRevenue(fee);
const hoodlockShare: bigint = split.hoodlock;
const official: boolean = isOfficialOmega(4663, '0xb08efb3599b2fab3df19cef1009524fd168a8fa4');
const keyHash: \`0x\${string}\` = deviceKeyHash(mldsaKeygen().publicKey);
const plan: VaultWithdrawPlan = planVaultWithdraw({ chainId: 4663, deviceKeyHash: keyHash, asset: null, amount: 10n ** 16n, recipient: '0x000000000000000000000000000000000000dEaD', nonce: 0n, expiry: 1n }, { bps: 10, deployed: false });
const route: Promise<AnyTokenRoute> = quoteAnyTokenRoute(sdk.readClient, { tokenIn: '0x0000000000000000000000000000000000000001', tokenOut: '0x0000000000000000000000000000000000000002', amountIn: 1n, slippageBps: 50 });
const tx: UnsignedTx | undefined = undefined;
const amount: Amount | undefined = undefined;
// @ts-expect-error amounts are bigint, never numbers
splitRevenue(1.5);
const agentTools: OmegaAgentTool[] = createOmegaAgentTools({ only: ['omega_swap_quote'] });
const aiTools: Record<string, OmegaAiSdkTool> = createOmegaAiSdkTools();
const lcNames: string[] = createOmegaLangChainTools().map((t) => t.name);
const unsigned: readonly string[] = UNSIGNED_TOOL_NAMES;
const hosted = createOmegaMcpServer({ hosted: true });
const toolError: OmegaAgentToolError | undefined = undefined;
export { split, hoodlockShare, official, plan, route, tx, amount, formatFeeBps, hdAddress, isValidMnemonic, privacy, agentTools, aiTools, lcNames, unsigned, hosted, toolError };
`,
  );
  // ESNext.Disposable: @langchain/core's own declarations use Symbol.asyncDispose.
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true, skipLibCheck: false, types: [], lib: ['ES2022', 'DOM', 'ESNext.Disposable'] }, files: ['check.ts'] }, null, 2),
  );
  process.stdout.write('\n--- tsc --noEmit (NodeNext, strict)\n');
  run(join(ROOT, 'node_modules', '.bin', 'tsc'), ['-p', 'tsconfig.json']);
  process.stdout.write('\nconsumer test passed\n');
} finally {
  if (!process.argv.includes('--keep')) rmSync(dir, { recursive: true, force: true });
}
