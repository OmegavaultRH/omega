#!/usr/bin/env bash
# OMEGA mainnet deployment DRY RUN on a LOCAL anvil fork of Robinhood Chain (4663). Broadcasts ONLY to the local
# anvil it starts itself, with anvil's public dev key #0 (a throwaway test key that is printed in every anvil
# banner). The live chain is only READ (fork state, NodeInterface gas estimate). Nothing reaches a real network.
#
#   cd contracts && script/deploy/fork-dryrun.sh            # PORT=8645 by default
#
# Steps: start anvil --fork-url -> give the synthetic role addresses placeholder code (they stand in for Safes)
# -> DeployOmegaMainnet (LOCK unknown: buyback part skipped; privacy + shielded-action contracts deployed)
# -> VerifyOmegaDeployment -> fork behaviour tests (incl. a shielded swap with a real PLONK proof via ffi)
# -> deploy a TEST-ONLY MockLOCK on the fork -> DeployOmegaDeferred -> impersonated admin multisig binds the executor
# -> verify + tests again (now including the 40/50/10 split) -> gas table
# -> Ethereum phase (fee wrappers on a LOCAL anvil fork of Ethereum, L1_PORT, default PORT+100; skipped with a PENDING
#    note when the keyless Ethereum RPC is unreachable or OMEGA_SKIP_L1=1) -> stop both anvils (by PID) and clean up.
set -euo pipefail

cd "$(dirname "$0")/../.."
export PATH="$HOME/.foundry/bin:$PATH"

PORT="${PORT:-8645}"
LIVE_RPC="${LIVE_RPC:-https://rpc.mainnet.chain.robinhood.com}"
R="http://127.0.0.1:${PORT}"
# anvil dev account #0. PUBLIC test key, valid only on the local anvil started below.
ANVIL_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
CFG=deploy/fork-dryrun.config.json
OUT=deployments/fork-dryrun
DEP="$OUT/4663-fork-dryrun.json"
mkdir -p "$OUT"
LOG="$OUT/logs"
mkdir -p "$LOG"

# A fork run writes to the same broadcast/<script>/4663 paths as a real mainnet run. Refuse to touch existing ones.
for d in broadcast/DeployOmegaMainnet.s.sol broadcast/DeployOmegaDeferred.s.sol cache/DeployOmegaMainnet.s.sol cache/DeployOmegaDeferred.s.sol \
  broadcast/DeployOmegaEthereumFees.s.sol cache/DeployOmegaEthereumFees.s.sol; do
  if [ -e "$d" ]; then
    echo "$d exists (possibly a REAL deployment record). Archive it outside broadcast/ and cache/ first." >&2
    exit 1
  fi
done

if lsof -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "port $PORT is in use; set PORT to a free port" >&2
  exit 1
fi

L1_PORT="${L1_PORT:-$((PORT + 100))}"
L1_LIVE_RPC="${L1_LIVE_RPC:-https://ethereum-rpc.publicnode.com}"
L1R="http://127.0.0.1:${L1_PORT}"
L1_ANVIL_PID=""

anvil --fork-url "$LIVE_RPC" --port "$PORT" --host 127.0.0.1 >"$LOG/anvil.log" 2>&1 &
ANVIL_PID=$!
cleanup() {
  kill "$ANVIL_PID" 2>/dev/null || true
  [ -n "$L1_ANVIL_PID" ] && kill "$L1_ANVIL_PID" 2>/dev/null || true
  # Local fork runs also write chain-4663 broadcast/cache files; keep copies in $OUT, never leave them where a
  # real mainnet run (or --resume) could pick them up.
  rm -rf broadcast/DeployOmegaMainnet.s.sol broadcast/DeployOmegaDeferred.s.sol broadcast/MockLOCK.sol \
    cache/DeployOmegaMainnet.s.sol cache/DeployOmegaDeferred.s.sol \
    broadcast/DeployOmegaEthereumFees.s.sol cache/DeployOmegaEthereumFees.s.sol
}
trap cleanup EXIT
for _ in $(seq 1 60); do
  cast chain-id --rpc-url "$R" >/dev/null 2>&1 && break
  sleep 1
done
case "$(cast client --rpc-url "$R")" in anvil*) ;; *) echo "not an anvil node on $R" >&2; exit 1 ;; esac
[ "$(cast chain-id --rpc-url "$R")" = "4663" ] || { echo "fork is not chain 4663" >&2; exit 1; }
echo "anvil pid $ANVIL_PID, fork block $(cast block-number --rpc-url "$R"), base fee $(cast base-fee --rpc-url "$R") wei"

# Synthetic role addresses get placeholder code so requireContractRoles (Safe check) is exercised.
for a in $(python3 -c "import json;c=json.load(open('$CFG'));print(' '.join(v for k,v in c['roles'].items() if not k.startswith('_')))"); do
  cast rpc anvil_setCode "$a" 0x00 --rpc-url "$R" >/dev/null
done

echo "== 1. DeployOmegaMainnet (broadcast to LOCAL anvil only)"
OMEGA_DEPLOY_CONFIG=$CFG forge script script/deploy/DeployOmegaMainnet.s.sol --rpc-url "$R" --broadcast --slow \
  --private-key "$ANVIL_KEY" >"$LOG/1-deploy.log" 2>&1
grep -E "ASSERTED|checks (passed|failed)|SKIPPED|WARNING" "$LOG/1-deploy.log"
cp broadcast/DeployOmegaMainnet.s.sol/4663/run-latest.json "$OUT/broadcast-DeployOmegaMainnet.json"

echo "== 2. VerifyOmegaDeployment (read-only)"
OMEGA_DEPLOY_CONFIG=$CFG OMEGA_DEPLOYMENT=$DEP forge script script/deploy/VerifyOmegaDeployment.s.sol --rpc-url "$R" \
  >"$LOG/2-verify.log" 2>&1
grep -E "checks (passed|failed)|^ *(FAIL|SKIP) " "$LOG/2-verify.log"

echo "== 3. fork behaviour tests (LOCK unknown)"
OMEGA_DRYRUN_RPC=$R OMEGA_DEPLOY_CONFIG=$CFG OMEGA_DEPLOYMENT=$DEP \
  forge test --match-path test/fork/MainnetDeployDryRun.t.sol --ffi -vv >"$LOG/3-tests.log" 2>&1
grep -E "^\[(PASS|FAIL)|gas|settlement|shielded|Suite" "$LOG/3-tests.log"
echo "== 3b. fee wrappers vs the real Across SpokePool / WETH gateway / ERC-5564 announcer (fresh local deployments)"
OMEGA_FORK=1 OMEGA_FORK_RPC=$R forge test --match-contract FeeWrappersForkL2 -vv >"$LOG/3b-feewrappers.log" 2>&1
grep -E "^\[(PASS|FAIL)|Suite" "$LOG/3b-feewrappers.log"

echo "== 4. stand-in LOCK (TEST ONLY, local fork) + DeployOmegaDeferred"
LOCK=$(forge create src/mocks/MockLOCK.sol:MockLOCK --rpc-url "$R" --private-key "$ANVIL_KEY" --broadcast 2>&1 \
  | awk '/Deployed to/ {print $3}')
python3 - "$LOCK" "$CFG" "$OUT/standin-lock.config.json" <<'EOF'
import json, sys
c = json.load(open(sys.argv[2]))
c["_comment"] = "GENERATED by script/deploy/fork-dryrun.sh. tokens.lock is a TEST-ONLY MockLOCK on the LOCAL anvil fork. Never use for a real network."
c["tokens"]["lock"] = sys.argv[1]
c["tokens"]["lockBurnMethod"] = "SupplyReducingBurn"
json.dump(c, open(sys.argv[3], "w"), indent=2)
EOF
CFG2="$OUT/standin-lock.config.json"
OMEGA_DEPLOY_CONFIG=$CFG2 OMEGA_DEPLOYMENT=$DEP forge script script/deploy/DeployOmegaDeferred.s.sol --rpc-url "$R" \
  --broadcast --slow --private-key "$ANVIL_KEY" >"$LOG/4-deferred.log" 2>&1
grep -E "ASSERTED|BurnVerifier|BuybackExecutor|ACTION" "$LOG/4-deferred.log" | head -5
cp broadcast/DeployOmegaDeferred.s.sol/4663/run-latest.json "$OUT/broadcast-DeployOmegaDeferred.json"

echo "== 5. admin multisig (impersonated on the LOCAL fork) binds the executor"
ADMIN=$(python3 -c "import json;print(json.load(open('$CFG'))['roles']['admin'])")
RESERVE=$(python3 -c "import json;print(json.load(open('$DEP'))['buybackReserve'])")
EXEC=$(python3 -c "import json;print(json.load(open('$DEP'))['buybackExecutor'])")
cast rpc anvil_impersonateAccount "$ADMIN" --rpc-url "$R" >/dev/null
cast rpc anvil_setBalance "$ADMIN" 0xDE0B6B3A7640000 --rpc-url "$R" >/dev/null
cast send "$RESERVE" "bindExecutor(address)" "$EXEC" --from "$ADMIN" --unlocked --rpc-url "$R" | grep -E "^status|^gasUsed"
cast rpc anvil_stopImpersonatingAccount "$ADMIN" --rpc-url "$R" >/dev/null

echo "== 6. verify + tests again (buyback bound)"
OMEGA_DEPLOY_CONFIG=$CFG2 OMEGA_DEPLOYMENT=$DEP forge script script/deploy/VerifyOmegaDeployment.s.sol --rpc-url "$R" \
  >"$LOG/6-verify.log" 2>&1
grep -E "checks (passed|failed)|^ *(FAIL|SKIP) " "$LOG/6-verify.log"
OMEGA_DRYRUN_RPC=$R OMEGA_DEPLOY_CONFIG=$CFG2 OMEGA_DEPLOYMENT=$DEP \
  forge test --match-path test/fork/MainnetDeployDryRun.t.sol --ffi -vv >"$LOG/6-tests.log" 2>&1
grep -E "^\[(PASS|FAIL)|%\)|shielded|Suite" "$LOG/6-tests.log"

echo "== 7. gas / cost"
node script/deploy/gas-report.mjs "$OUT/broadcast-DeployOmegaMainnet.json" "$OUT/broadcast-DeployOmegaDeferred.json" \
  --fork-rpc "$R" --l1-rpc "$LIVE_RPC" | tee "$OUT/gas-report.md"

echo "== 8. Ethereum phase: fee wrappers on a LOCAL anvil fork of Ethereum (port $L1_PORT)"
if [ "${OMEGA_SKIP_L1:-0}" = "1" ] || ! cast chain-id --rpc-url "$L1_LIVE_RPC" >/dev/null 2>&1; then
  echo "PENDING Ethereum phase: $L1_LIVE_RPC unreachable or OMEGA_SKIP_L1=1 (unit tests with mocks still cover it)"
else
  if lsof -iTCP:"$L1_PORT" -sTCP:LISTEN >/dev/null 2>&1; then echo "port $L1_PORT is in use; set L1_PORT" >&2; exit 1; fi
  anvil --fork-url "$L1_LIVE_RPC" --port "$L1_PORT" --host 127.0.0.1 >"$LOG/anvil-l1.log" 2>&1 &
  L1_ANVIL_PID=$!
  for _ in $(seq 1 60); do cast chain-id --rpc-url "$L1R" >/dev/null 2>&1 && break; sleep 1; done
  case "$(cast client --rpc-url "$L1R")" in anvil*) ;; *) echo "not an anvil node on $L1R" >&2; exit 1 ;; esac
  [ "$(cast chain-id --rpc-url "$L1R")" = "1" ] || { echo "L1 fork is not chain 1" >&2; exit 1; }
  echo "L1 anvil pid $L1_ANVIL_PID, fork block $(cast block-number --rpc-url "$L1R")"
  ECFG="$OUT/ethereum.config.json"
  python3 - "$DEP" deploy/fork-dryrun.ethereum.config.json "$ECFG" <<'EOF2'
import json, sys
d = json.load(open(sys.argv[1]))
c = json.load(open(sys.argv[2]))
c["_comment"] = "GENERATED by script/deploy/fork-dryrun.sh: fees.l2FeeSink = bridgeFeeSink of the 4663 fork dry run. LOCAL anvil fork only."
c["fees"]["l2FeeSink"] = d["bridgeFeeSink"]
json.dump(c, open(sys.argv[3], "w"), indent=2)
EOF2
  for a in $(python3 -c "import json;c=json.load(open('$ECFG'));print(' '.join(v for k,v in c['roles'].items() if not k.startswith('_')))"); do
    cast rpc anvil_setCode "$a" 0x00 --rpc-url "$L1R" >/dev/null
  done
  OMEGA_DEPLOY_CONFIG=$ECFG forge script script/deploy/DeployOmegaEthereumFees.s.sol --rpc-url "$L1R" --broadcast --slow \
    --private-key "$ANVIL_KEY" >"$LOG/8-eth-deploy.log" 2>&1
  grep -E "checks (passed|failed)|^ *FAIL " "$LOG/8-eth-deploy.log"
  cp broadcast/DeployOmegaEthereumFees.s.sol/1/run-latest.json "$OUT/broadcast-DeployOmegaEthereumFees.json"
  EDEP=$(python3 -c "import json;print(json.load(open('$ECFG'))['output'])")
  OMEGA_DEPLOY_CONFIG=$ECFG OMEGA_DEPLOYMENT=$EDEP forge script script/deploy/VerifyOmegaEthereumFees.s.sol --rpc-url "$L1R" \
    >"$LOG/8-eth-verify.log" 2>&1
  grep -E "checks (passed|failed)|^ *FAIL " "$LOG/8-eth-verify.log"
  OMEGA_ETH_DRYRUN_RPC=$L1R OMEGA_DEPLOY_CONFIG=$ECFG OMEGA_DEPLOYMENT=$EDEP \
    forge test --match-contract EthereumFeesDryRun -vv >"$LOG/8-eth-tests.log" 2>&1
  OMEGA_L1_FORK=1 OMEGA_L1_FORK_RPC=$L1R forge test --match-contract FeeWrappersForkL1 -vv >>"$LOG/8-eth-tests.log" 2>&1
  grep -E "^\[(PASS|FAIL)|Suite" "$LOG/8-eth-tests.log"
  echo "Ethereum phase gas (execution gas x the Ethereum fork base fee; no L1 data component on Ethereum):"
  node script/deploy/gas-report.mjs "$OUT/broadcast-DeployOmegaEthereumFees.json" --fork-rpc "$L1_LIVE_RPC" | tee "$OUT/gas-report-ethereum.md"
fi
echo "dry run complete; logs in $LOG"
