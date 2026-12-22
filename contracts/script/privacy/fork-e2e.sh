#!/usr/bin/env bash
# Privacy ADD-ON end to end on a fork of Robinhood Chain mainnet (4663) on top of the LIVE core (the current block from
# the public RPC; the pinned block of tests/fork-blocks.json from an archive RPC, so reruns come from forge's cache):
# runs test/fork/PrivacyAddonFork.t.sol in forge's in-memory EVM with the repo's PLONK verifiers (the code
# plan.mjs --privacy deploys), real PLONK proofs from contracts/circuits/build (public Hermez ptau), a real ML-DSA-65
# signature, live Uniswap and exact FeeCollector amounts. Nothing is signed or broadcast.
#
#   contracts/script/privacy/fork-e2e.sh [fork rpc]
set -euo pipefail
cd "$(dirname "$0")/../.."
RPC=${1:-https://rpc.mainnet.chain.robinhood.com}
# shellcheck disable=SC2207
BLOCK_ARGS=($(node --input-type=module -e "import { forkBlockArgs } from '../tests/fork/forkBlock.ts'; console.log(forkBlockArgs(4663, process.argv[1]).join(' '))" "$RPC"))
OMEGA_PRIVACY_FORK=1 ~/.foundry/bin/forge test --match-path test/fork/PrivacyAddonFork.t.sol --fork-url "$RPC" ${BLOCK_ARGS[@]+"${BLOCK_ARGS[@]}"} --ffi -vv
