#!/usr/bin/env bash
# RT3-D-01 regression (red team 3, track A). LOCAL ANVIL FORK ONLY; never point it at a real network.
#
# RT2-D-01 repeated against the cross-chain ADD-ON: the add-on deployer's next CREATE address is public
# (keccak(rlp(deployer, nonce))). An outsider sends it 1 wei. Before the fix VerifyOmegaXChain's check
# "OmegaXChainEndpoint holds no ETH" FAILED, DeployOmegaXChain reverted ChecksFailed(1) in simulation, and
# plan.mjs --xchain could not produce a plan, for the price of one transfer. After the fix it is a NOTE.
# Runs the unmodified DeployOmegaXChain against the LIVE core deployment (deployments/4663/omega.json) on a fork.
#
#   cd contracts && PORT=8900 test/redteam3/deploy/xchain-dust-poc.sh
set -euo pipefail
cd "$(dirname "$0")/../../.."
export PATH="$HOME/.foundry/bin:$PATH"
PORT="${PORT:-8900}"
R="http://127.0.0.1:${PORT}"
TMP=$(mktemp -d)
mkdir -p deployments/redteam3-tmp
CFG=deployments/redteam3-tmp/xchain-dust.config.json
DEP=0x5afe00000000000000000000000000000000de05 # synthetic add-on deployer (no key needed: simulation only)
python3 - deploy/xchain.config.json "$CFG" "$DEP" <<'PY'
import json, sys
c = json.load(open(sys.argv[1])); c["deployer"] = sys.argv[3]; c["output"] = "deployments/redteam3-tmp/xchain-out.json"
json.dump(c, open(sys.argv[2], "w"), indent=2)
PY
anvil --fork-url "${LIVE_RPC:-https://rpc.mainnet.chain.robinhood.com}" --port "$PORT" --host 127.0.0.1 >"$TMP/anvil.log" 2>&1 &
APID=$!
trap 'kill $APID 2>/dev/null || true; rm -rf "$TMP" deployments/redteam3-tmp' EXIT
for _ in $(seq 1 60); do cast chain-id --rpc-url "$R" >/dev/null 2>&1 && break; sleep 1; done
# ArbSys stand-in (anvil has no ArbOS precompiles): arbChainID() -> 4663, as plan.mjs does on its fork.
cast rpc anvil_setCode 0x0000000000000000000000000000000000000064 0x61123760005260206000f3 --rpc-url "$R" >/dev/null
N=$(cast nonce "$DEP" --rpc-url "$R")
A=$(cast compute-address "$DEP" --nonce "$N" | awk '{print $NF}')
K=0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6 # anvil dev account #9 (public test key)
cast send "$A" --value 1 --private-key $K --rpc-url "$R" >/dev/null
echo "sent 1 wei to the add-on deployer's next CREATE address $A (nonce $N)"
cast rpc anvil_setBalance "$DEP" 0x56BC75E2D63100000 --rpc-url "$R" >/dev/null
set +e
FOUNDRY_BROADCAST="$TMP/bc" FOUNDRY_CACHE_PATH="$TMP/cache" OMEGA_DEPLOY_CONFIG=$CFG OMEGA_CORE_DEPLOYMENT=deployments/4663/omega.json \
  forge script script/deploy/DeployOmegaXChain.s.sol --rpc-url "$R" --sender "$DEP" >"$TMP/run.log" 2>&1
rc=$?
set -e
grep -E "^ *(FAIL |NOTE OmegaXChainEndpoint holds)|ChecksFailed|OmegaXChainEndpointL2 0x" "$TMP/run.log" | sort -u
if [ $rc -eq 0 ]; then echo "RT3-D-01 DEFENDED: add-on deployment simulation passes despite the dust"; else tail -5 "$TMP/run.log"; echo "RT3-D-01 EXPLOITABLE: add-on deployment refused"; exit 1; fi
