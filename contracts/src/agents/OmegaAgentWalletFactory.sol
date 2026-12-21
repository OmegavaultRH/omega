// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OmegaAgentWallet} from "./OmegaAgentWallet.sol";

/// @title OmegaAgentWalletFactory — creates OmegaAgentWallets with CREATE2 and remembers them.
/// @notice No owner, no admin, no fee, no upgrade. Anyone may create a wallet for any owner: it belongs to that owner
///         from the first block. The address depends on the owner, the salt and the initial policy, so a wallet can
///         be funded before it exists (predictWallet) and nobody can take an address meant for another owner.
contract OmegaAgentWalletFactory {
    mapping(address => bool) public isWallet;

    event WalletCreated(address indexed wallet, address indexed owner, bytes32 salt, bytes32 policyHash);

    error AlreadyExists(address wallet);

    function createWallet(address owner, bytes32 salt, OmegaAgentWallet.Policy calldata policy)
        external
        returns (address wallet)
    {
        bytes32 s = _salt(owner, salt);
        address predicted = _predict(s, owner, policy);
        if (predicted.code.length != 0) revert AlreadyExists(predicted);
        wallet = address(new OmegaAgentWallet{salt: s}(owner, policy));
        isWallet[wallet] = true;
        emit WalletCreated(wallet, owner, salt, keccak256(abi.encode(policy)));
    }

    function predictWallet(address owner, bytes32 salt, OmegaAgentWallet.Policy calldata policy)
        external
        view
        returns (address)
    {
        return _predict(_salt(owner, salt), owner, policy);
    }

    function _salt(address owner, bytes32 salt) private pure returns (bytes32) {
        return keccak256(abi.encode(owner, salt));
    }

    function _predict(bytes32 s, address owner, OmegaAgentWallet.Policy calldata policy)
        private
        view
        returns (address)
    {
        bytes32 h = keccak256(abi.encodePacked(type(OmegaAgentWallet).creationCode, abi.encode(owner, policy)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), s, h)))));
    }
}
