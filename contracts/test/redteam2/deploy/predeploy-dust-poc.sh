#!/usr/bin/env bash
# RT2-D-01 regression (red team 2, 2026-12-15). LOCAL ANVIL FORK ONLY; never point it at a real network.
#
# Attack: before (or during) the founder's deployment, an outsider sends 1 wei of WETH to every address the
# deployer's next CREATE nonces will occupy (they are public: keccak(rlp(deployer, nonce))). Before the fix the
# deployment scripts' "zero ETH / WETH / fee-asset balance" checks then FAILED for the shielded-action contracts and
# the fee wrappers, DeployOmegaMainnet reverted ChecksFailed(7) in simulation, and plan.mjs could not produce a plan:
# the whole launch was refusable at a cost of a few cents, repeatably (spray a wider nonce range each time).
# After the fix the checks log a NOTE and the run passes.
#
#   cd contracts && PORT=8812 test/redteam2/deploy/predeploy-dust-poc.sh
set -euo pipefail
cd "$(dirname "$0")/../../.."
export PATH="$HOME/.foundry/bin:$PATH"
PORT="${PORT:-8812}"
R="http://127.0.0.1:${PORT}"
CFG_SRC=deploy/fork-dryrun.config.json
TMP=$(mktemp -d)
mkdir -p deployments/redteam-tmp
CFG=deployments/redteam-tmp/dust.config.json
python3 - "$CFG_SRC" "$CFG" <<'PY'
import json, sys
c = json.load(open(sys.argv[1])); c["output"] = "deployments/redteam-tmp/dust-out.json"
json.dump(c, open(sys.argv[2], "w"), indent=2)
PY
anvil --fork-url "${LIVE_RPC:-https://rpc.mainnet.chain.robinhood.com}" --port "$PORT" --host 127.0.0.1 >"$TMP/anvil.log" 2>&1 &
APID=$!
trap 'kill $APID 2>/dev/null || true; rm -rf "$TMP" deployments/redteam-tmp' EXIT
for _ in $(seq 1 60); do cast chain-id --rpc-url "$R" >/dev/null 2>&1 && break; sleep 1; done
for a in $(python3 -c "import json;c=json.load(open('$CFG'));print(' '.join(v for k,v in c['roles'].items() if not k.startswith('_')))"); do
  cast rpc anvil_setCode "$a" 0x00 --rpc-url "$R" >/dev/null
done
DEP=$(python3 -c "import json;print(json.load(open('$CFG'))['deployer'])")
WETH=$(python3 -c "import json;print(json.load(open('$CFG'))['external']['weth'])")
N=$(cast nonce "$DEP" --rpc-url "$R")
K=0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6 # anvil dev account #9 (public test key)
cast send "$WETH" "deposit()" --value 1ether --private-key $K --rpc-url "$R" >/dev/null
for i in $(seq "$N" $((N + 160))); do
  a=$(cast compute-address "$DEP" --nonce "$i" | awk '{print $NF}')
  cast send "$WETH" "transfer(address,uint256)" "$a" 1 --private-key $K --rpc-url "$R" --async >/dev/null
done
echo "sprayed 1 wei WETH to the deployer's nonces $N..$((N + 160))"
set +e
FOUNDRY_BROADCAST="$TMP/bc" FOUNDRY_CACHE_PATH="$TMP/cache" OMEGA_DEPLOY_CONFIG=$CFG \
  forge script script/deploy/DeployOmegaMainnet.s.sol --rpc-url "$R" --sender "$DEP" >"$TMP/run.log" 2>&1
rc=$?
set -e
grep -E "^ *(FAIL |NOTE .*credited to nobody)|checks (passed|failed)" "$TMP/run.log" | sort -u
if [ $rc -eq 0 ]; then echo "RT2-D-01 DEFENDED: deployment simulation passes despite the dust"; else echo "RT2-D-01 EXPLOITABLE: deployment refused"; exit 1; fi
