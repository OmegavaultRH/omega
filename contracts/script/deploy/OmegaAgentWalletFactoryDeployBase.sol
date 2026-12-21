// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaDeployBase} from "./OmegaDeployBase.sol";
import {OmegaAgentWallet} from "../../src/agents/OmegaAgentWallet.sol";
import {OmegaAgentWalletFactory} from "../../src/agents/OmegaAgentWalletFactory.sol";

/// @title OmegaAgentWalletFactoryDeployBase — the agent wallet factory (docs/agents/agent-wallets.md). One contract
///        creation with no constructor arguments, no owner, no admin, no fee. Independent of the core: the same
///        script deploys it on Robinhood Chain (4663) and Base (8453).
/// @notice Config: $OMEGA_DEPLOY_CONFIG (deploy/agentwallet.<chainId>.config.json).
abstract contract OmegaAgentWalletFactoryDeployBase is OmegaDeployBase {
    function _deployFactory() internal returns (address) {
        return address(new OmegaAgentWalletFactory());
    }

    function _checkFactory(address f) internal {
        if (f == address(0) || f.code.length == 0) {
            _check(false, "OmegaAgentWalletFactory deployed");
            return;
        }
        OmegaAgentWalletFactory v = OmegaAgentWalletFactory(f);
        _check(!_hasAdminSurface(f), "OmegaAgentWalletFactory: no owner / admin / role / pause function answers");
        _check(!v.isWallet(address(0)) && !v.isWallet(deployer), "OmegaAgentWalletFactory.isWallet is false for non-wallets");
        OmegaAgentWallet.Policy memory empty;
        bytes32 h = keccak256(abi.encodePacked(type(OmegaAgentWallet).creationCode, abi.encode(deployer, empty)));
        address expect = address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), f, keccak256(abi.encode(deployer, bytes32(0))), h))))
        );
        _check(v.predictWallet(deployer, bytes32(0), empty) == expect, "OmegaAgentWalletFactory.predictWallet == CREATE2(compiled OmegaAgentWallet)");
        if (f.balance == 0) _check(true, "OmegaAgentWalletFactory holds no ETH");
        else console2.log("NOTE OmegaAgentWalletFactory holds ETH it did not take in (a donation to a precomputed address; harmless)");
    }

    function _writeFactory(address f, string memory path) internal {
        string memory o = "agentwallet";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "deployer", deployer);
        string memory out = vm.serializeAddress(o, "agentWalletFactory", f);
        vm.writeJson(out, path);
        console2.log("wrote", path);
    }

    function _readFactory(string memory path) internal view returns (address) {
        return vm.parseJsonAddress(vm.readFile(path), ".agentWalletFactory");
    }
}
