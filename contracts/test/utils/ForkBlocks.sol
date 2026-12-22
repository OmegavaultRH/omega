// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";

/// @title ForkBlocks — the block a fork test starts from (the same rules as tests/fork/forkBlock.ts).
/// @notice Forks are pinned to one block per chain (tests/fork-blocks.json) so forge serves repeated runs from its RPC
///         cache (~/.foundry/cache/rpc/<chain>/<block>/) instead of downloading the same state on every run.
///         Overrides: OMEGA_FORK_BLOCK_<chainId> = latest | pinned | <number>, else OMEGA_FORK_BLOCK (every chain).
///         Without an override: the pinned block, except for a local node (127.0.0.1 / localhost: it decides its own
///         block), a chain without a pin, and the chain's public RPC when it keeps no old state (Robinhood Chain):
///         those fork latest. Forks that must start at the latest block on purpose call vm.createSelectFork directly.
library ForkBlocks {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    string private constant PINS = "../tests/fork-blocks.json";
    uint256 private constant NOT_FOUND = type(uint256).max;

    /// Forks `rpc` (an URL or a foundry.toml rpc_endpoints alias) for chain `chainId` and selects the fork.
    function select(string memory rpc, uint256 chainId) internal returns (uint256 forkId) {
        (bool latest, uint256 blockNumber) = blockFor(rpc, chainId);
        forkId = latest ? VM.createSelectFork(rpc) : VM.createSelectFork(rpc, blockNumber);
        require(block.chainid == chainId, "ForkBlocks: the RPC serves another chain");
    }

    /// The fork block for `rpc` on chain `chainId` under the current environment: (true, 0) for latest.
    function blockFor(string memory rpc, uint256 chainId) internal view returns (bool latest, uint256 blockNumber) {
        string memory o = VM.envOr(string.concat("OMEGA_FORK_BLOCK_", VM.toString(chainId)), string(""));
        if (bytes(o).length == 0) o = VM.envOr("OMEGA_FORK_BLOCK", string(""));
        return resolve(rpc, chainId, o);
    }

    /// The rules behind blockFor, with the override (OMEGA_FORK_BLOCK_<chainId> / OMEGA_FORK_BLOCK value; "" for
    /// none) passed in.
    function resolve(string memory rpc, uint256 chainId, string memory override_) internal view returns (bool latest, uint256 blockNumber) {
        string memory id = VM.toString(chainId);
        string memory o = VM.toLowercase(override_);
        string memory json = VM.readFile(PINS);
        string memory key = string.concat(".", id);
        bool pinned = VM.keyExistsJson(json, key);
        if (bytes(o).length != 0) {
            if (_eq(o, "latest")) return (true, 0);
            if (_eq(o, "pinned")) {
                require(pinned, string.concat("ForkBlocks: no pinned block for chain ", id));
                return (false, VM.parseJsonUint(json, string.concat(key, ".block")));
            }
            return (false, VM.parseUint(o));
        }
        if (!pinned) return (true, 0);
        string memory url = VM.toLowercase(VM.indexOf(rpc, "://") == NOT_FOUND ? VM.rpcUrl(rpc) : rpc);
        if (VM.indexOf(url, "://127.0.0.1") != NOT_FOUND || VM.indexOf(url, "://localhost") != NOT_FOUND) return (true, 0);
        if (!VM.parseJsonBool(json, string.concat(key, ".publicRpcHasOldState"))) {
            string memory pub = VM.toLowercase(VM.parseJsonString(json, string.concat(key, ".publicRpc")));
            if (_eq(url, pub) || _eq(url, string.concat(pub, "/"))) return (true, 0);
        }
        return (false, VM.parseJsonUint(json, string.concat(key, ".block")));
    }

    function _eq(string memory a, string memory b) private pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }
}
