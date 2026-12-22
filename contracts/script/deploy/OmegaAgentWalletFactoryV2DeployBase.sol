// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaDeployBase} from "./OmegaDeployBase.sol";
import {OmegaAgentWalletV2} from "../../src/agents/OmegaAgentWalletV2.sol";
import {OmegaAgentWalletFactoryV2} from "../../src/agents/OmegaAgentWalletFactoryV2.sol";

/// @title OmegaAgentWalletFactoryV2DeployBase — the v2 agent wallet factory (docs/agents/agent-wallets.md, "Version 2").
///        One contract creation with no constructor arguments, no owner, no admin, no fee, next to the v1 factory
///        (which keeps working). The same script deploys it on Robinhood Chain (4663) and Base (8453).
/// @notice Config: $OMEGA_DEPLOY_CONFIG (deploy/agentwalletv2.<chainId>.config.json).
abstract contract OmegaAgentWalletFactoryV2DeployBase is OmegaDeployBase {
    function _deployFactoryV2() internal returns (address) {
        return address(new OmegaAgentWalletFactoryV2());
    }

    function _checkFactoryV2(address f) internal {
        if (f == address(0) || f.code.length == 0) {
            _check(false, "OmegaAgentWalletFactoryV2 deployed");
            return;
        }
        OmegaAgentWalletFactoryV2 v = OmegaAgentWalletFactoryV2(f);
        _check(!_hasAdminSurface(f), "OmegaAgentWalletFactoryV2: no owner / admin / role / pause function answers");
        _check(
            !v.isWallet(address(0)) && !v.isWallet(deployer),
            "OmegaAgentWalletFactoryV2.isWallet is false for non-wallets"
        );
        OmegaAgentWalletV2.Policy memory empty;
        bytes32 s = keccak256(abi.encode(deployer, bytes32(0), keccak256(abi.encode(empty))));
        bytes32 h = keccak256(abi.encodePacked(type(OmegaAgentWalletV2).creationCode, abi.encode(deployer)));
        address expect = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), f, s, h)))));
        _check(
            v.predictWallet(deployer, bytes32(0), empty) == expect,
            "OmegaAgentWalletFactoryV2.predictWallet == CREATE2(compiled OmegaAgentWalletV2, salt binds the policy)"
        );
        _check(f.code.length <= 24_576, "OmegaAgentWalletFactoryV2 runtime within the 24,576-byte limit");
        address wc = v.walletCode();
        _check(
            wc == vm.computeCreateAddress(f, 1)
                && keccak256(wc.code) == keccak256(abi.encodePacked(hex"00", type(OmegaAgentWalletV2).creationCode)),
            "OmegaAgentWalletFactoryV2.walletCode == CREATE(factory, 1) holding 0x00 ++ the compiled wallet creation code"
        );
        if (f.balance == 0) {
            _check(true, "OmegaAgentWalletFactoryV2 holds no ETH");
        } else {
            console2.log(
                "NOTE OmegaAgentWalletFactoryV2 holds ETH it did not take in (a donation to a precomputed address; harmless)"
            );
        }
    }

    function _writeFactoryV2(address f, string memory path) internal {
        string memory o = "agentwalletv2";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "deployer", deployer);
        string memory out = vm.serializeAddress(o, "agentWalletFactoryV2", f);
        vm.writeJson(out, path);
        console2.log("wrote", path);
    }

    function _readFactoryV2(string memory path) internal view returns (address) {
        return vm.parseJsonAddress(vm.readFile(path), ".agentWalletFactoryV2");
    }
}
