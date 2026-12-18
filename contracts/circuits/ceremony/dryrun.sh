#!/usr/bin/env bash
# Local DRY RUN of the whole ceremony with 3 simulated participants on this machine.
# Output: build/ceremony-dryrun/ (git-ignored). NOT a trusted setup: one machine ran every step.
# Never touches build/*.zkey, fixtures/ or ../src/privacy/generated.
#
#   bash ceremony/dryrun.sh [RPC_URL]     # RPC_URL: Ethereum mainnet JSON-RPC for the beacon (default publicnode)
set -euo pipefail
cd "$(dirname "$0")/.."
RPC=${1:-https://ethereum-rpc.publicnode.com}
OUT=build/ceremony-dryrun
C="$OUT/ceremony"
rm -rf "$C" "$OUT/participants"
mkdir -p "$OUT/participants"
ts() { date -u +%H:%M:%S; }

echo "== $(ts) phase 1"
node ceremony/fetch-ptau.mjs

echo "== $(ts) coordinator init"
node ceremony/coordinator.mjs init "$C" --dry-run --title "Omega privacy pools phase 2 - local dry run"

# every circuit in ceremony/lib.mjs CIRCUITS (withdraw_main, withdraw_pq_main, ragequit_main)
IDS=$(node --input-type=module -e 'import { CIRCUITS } from "./ceremony/lib.mjs"; console.log(CIRCUITS.map((c) => c.id).join(" ")); process.exit(0)')
for i in 1 2 3; do
  prev=$(printf %04d $((i - 1))); cur=$(printf %04d $i)
  P="$OUT/participants/p$i"; mkdir -p "$P"
  # the coordinator "sends" the files: the participant works only on copies in its own directory
  IO=(); OUTS=()
  for id in $IDS; do
    cp "$C/zkeys/${id}_$prev.zkey" "$P/"
    IO+=("$P/${id}_$prev.zkey" "$P/${id}_$cur.zkey"); OUTS+=("$P/${id}_$cur.zkey")
  done
  echo "== $(ts) participant $i contributes"
  # simulated keyboard: random text on stdin (a real participant types at the interactive prompt)
  head -c 256 /dev/urandom | base64 | node ceremony/contribute.mjs "${IO[@]}" --name "dryrun-participant-$i"
  echo "== $(ts) coordinator accepts participant $i"
  node ceremony/coordinator.mjs accept "$C" --name "dryrun-participant-$i" "${OUTS[@]}"
done

echo "== $(ts) announce beacon block (dry run: head + 3 and no finality wait; a real ceremony announces >= 1 hour ahead and waits for finality)"
HEAD=$(curl -sS -X POST -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' "$RPC" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(parseInt(JSON.parse(s).result,16)))')
BLOCK=$((HEAD + 3))
node ceremony/coordinator.mjs announce "$C" --block-number "$BLOCK"
echo "== $(ts) waiting for block $BLOCK"
for t in $(seq 1 30); do node ceremony/coordinator.mjs beacon "$C" --rpc "$RPC" --allow-unfinalized && break; [ "$t" = 30 ] && exit 1; sleep 12; done

echo "== $(ts) finalize"
node ceremony/coordinator.mjs finalize "$C"

echo "== $(ts) independent verification"
node ceremony/verify.mjs "$C" --rpc "$RPC"

echo "== $(ts) prove fixture statements with the dry-run keys"
node ceremony/dryrun-prove.mjs "$C"

echo "== $(ts) on-chain check of the dry-run Solidity verifiers (forge, local EVM)"
node ceremony/forge-check.mjs "$C"
echo "== $(ts) done"
