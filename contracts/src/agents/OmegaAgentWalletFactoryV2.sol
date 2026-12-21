// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OmegaAgentWalletV2} from "./OmegaAgentWalletV2.sol";

/// @title OmegaAgentWalletFactoryV2 — creates OmegaAgentWalletV2s with CREATE2 and remembers them.
/// @notice No owner, no admin, no fee, no upgrade. Anyone may create a wallet for any owner: it belongs to that owner
///         from the first block. The address depends on the owner, the salt and the initial policy, so a wallet can
///         be funded before it exists (predictWallet) and nobody can take an address meant for another owner.
///         Deployed next to the v1 factory (OmegaAgentWalletFactory); v1 wallets keep working unchanged.
contract OmegaAgentWalletFactoryV2 {
    mapping(address => bool) public isWallet;

    event WalletCreated(address indexed wallet, address indexed owner, bytes32 salt, bytes32 policyHash);

    error AlreadyExists(address wallet);

    function createWallet(address owner, bytes32 salt, OmegaAgentWalletV2.Policy calldata policy)
        external
        returns (address wallet)
    {
        bytes32 ph = keccak256(abi.encode(policy));
        bytes32 s = _salt(owner, salt, ph);
        address predicted = _predict(s, owner);
        if (predicted.code.length != 0) revert AlreadyExists(predicted);
        OmegaAgentWalletV2 w = new OmegaAgentWalletV2{salt: s}(owner);
        w.initialize(policy);
        wallet = address(w);
        isWallet[wallet] = true;
        emit WalletCreated(wallet, owner, salt, ph);
    }

    function predictWallet(address owner, bytes32 salt, OmegaAgentWalletV2.Policy calldata policy)
        external
        view
        returns (address)
    {
        return _predict(_salt(owner, salt, keccak256(abi.encode(policy))), owner);
    }

    /// The CREATE2 salt binds the owner, the caller's salt and the initial policy (the policy is applied by
    /// `initialize` in the same transaction, so it is not part of the creation code).
    function _salt(address owner, bytes32 salt, bytes32 policyHash) private pure returns (bytes32) {
        return keccak256(abi.encode(owner, salt, policyHash));
    }

    function _predict(bytes32 s, address owner) private view returns (address) {
        bytes32 h = keccak256(abi.encodePacked(type(OmegaAgentWalletV2).creationCode, abi.encode(owner)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), s, h)))));
    }
}
