#!/usr/bin/env bash
# Privacy ADD-ON end to end on a fork of Robinhood Chain mainnet (4663) at the current block, on top of the LIVE core:
# runs test/fork/PrivacyAddonFork.t.sol in forge's in-memory EVM with the repo's PLONK verifiers (the code
# plan.mjs --privacy deploys), real PLONK proofs from contracts/circuits/build (public Hermez ptau), a real ML-DSA-65
# signature, live Uniswap and exact FeeCollector amounts. Nothing is signed or broadcast.
#
#   contracts/script/privacy/fork-e2e.sh [fork rpc]
set -euo pipefail
cd "$(dirname "$0")/../.."
RPC=${1:-https://rpc.mainnet.chain.robinhood.com}
OMEGA_PRIVACY_FORK=1 ~/.foundry/bin/forge test --match-path test/fork/PrivacyAddonFork.t.sol --fork-url "$RPC" --ffi -vv
