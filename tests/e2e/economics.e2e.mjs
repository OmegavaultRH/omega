// Launcher for the local-anvil economics end-to-end test (indexer → reconciliation → settlement → claims).
// The script lives with the settlement service so it can resolve workspace packages:
//   services/settlement/e2e/economics.e2e.ts
// Run: pnpm e2e:economics   (needs ~/.foundry/bin/{anvil,forge} and `cd contracts && forge build` artifacts)
// Writes ONLY to a throwaway anvil on 127.0.0.1 (random port) with anvil's public dev key; refuses other chains.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const script = fileURLToPath(new URL('../../services/settlement/e2e/economics.e2e.ts', import.meta.url));
const r = spawnSync(process.execPath, [script], { stdio: 'inherit' });
process.exit(r.status ?? 1);
