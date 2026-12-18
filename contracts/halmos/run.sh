#!/usr/bin/env bash
# Red team round 4: symbolic suite. Needs halmos 0.3.3 (pip install halmos==0.3.3) and forge on PATH.
set -euo pipefail
cd "$(dirname "$0")"
HALMOS="${HALMOS:-halmos}"
# vault: ML-DSA-65 public keys are 1952 bytes and signatures 3309 bytes
"$HALMOS" --contract VaultSym --default-bytes-lengths 1952,3309 --solver-timeout-assertion 0
for c in FeeConfigSym FeeCollectorSym XChainSym PrivacySym; do
  "$HALMOS" --contract "$c" --solver-timeout-assertion 0
done
