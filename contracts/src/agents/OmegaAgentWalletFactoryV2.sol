// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OmegaAgentWalletV2} from "./OmegaAgentWalletV2.sol";

/// @title OmegaAgentWalletFactoryV2 — creates OmegaAgentWalletV2s with CREATE2 and remembers them.
/// @notice No owner, no admin, no fee, no upgrade. Anyone may create a wallet for any owner: it belongs to that owner
///         from the first block. The address depends on the owner, the salt and the initial policy, so a wallet can
///         be funded before it exists (predictWallet) and nobody can take an address meant for another owner.
///         Deployed next to the v1 factory (OmegaAgentWalletFactory); v1 wallets keep working unchanged.
///         The wallet's creation code does not fit in the factory's runtime next to the factory code (EIP-170), so the
///         constructor stores it once in a data contract (`walletCode`, created by the factory with CREATE, nonce 1):
///         its code is 0x00 (STOP, so it cannot be called) followed by the creation code. It is immutable like any
///         contract code; the factory has no way to replace it.
contract OmegaAgentWalletFactoryV2 {
    /// The data contract holding 0x00 ++ type(OmegaAgentWalletV2).creationCode.
    address public immutable walletCode;

    mapping(address => bool) public isWallet;

    event WalletCreated(address indexed wallet, address indexed owner, bytes32 salt, bytes32 policyHash);

    error AlreadyExists(address wallet);
    error CreateFailed();

    constructor() {
        bytes memory data = abi.encodePacked(hex"00", type(OmegaAgentWalletV2).creationCode);
        // PUSH4 len, DUP1, PUSH1 14, PUSH1 0, CODECOPY, PUSH1 0, RETURN: returns the 14-byte-prefixed data as code.
        bytes memory init = abi.encodePacked(hex"63", uint32(data.length), hex"80600e6000396000f3", data);
        address c;
        assembly ("memory-safe") {
            c := create(0, add(init, 32), mload(init))
        }
        if (c == address(0) || c.code.length != data.length) revert CreateFailed();
        walletCode = c;
    }

    function createWallet(address owner, bytes32 salt, OmegaAgentWalletV2.Policy calldata policy)
        external
        returns (address wallet)
    {
        bytes32 ph = keccak256(abi.encode(policy));
        bytes32 s = _salt(owner, salt, ph);
        bytes memory init = _initCode(owner);
        address predicted = _address(s, keccak256(init));
        if (predicted.code.length != 0) revert AlreadyExists(predicted);
        assembly ("memory-safe") {
            wallet := create2(0, add(init, 32), mload(init), s)
        }
        if (wallet != predicted) revert CreateFailed();
        OmegaAgentWalletV2(payable(wallet)).initialize(policy);
        isWallet[wallet] = true;
        emit WalletCreated(wallet, owner, salt, ph);
    }

    function predictWallet(address owner, bytes32 salt, OmegaAgentWalletV2.Policy calldata policy)
        external
        view
        returns (address)
    {
        return _address(_salt(owner, salt, keccak256(abi.encode(policy))), keccak256(_initCode(owner)));
    }

    /// The CREATE2 salt binds the owner, the caller's salt and the initial policy (the policy is applied by
    /// `initialize` in the same transaction, so it is not part of the creation code).
    function _salt(address owner, bytes32 salt, bytes32 policyHash) private pure returns (bytes32) {
        return keccak256(abi.encode(owner, salt, policyHash));
    }

    /// type(OmegaAgentWalletV2).creationCode ++ abi.encode(owner), read from the data contract.
    function _initCode(address owner) private view returns (bytes memory init) {
        address c = walletCode;
        uint256 n = c.code.length - 1;
        init = new bytes(n + 32);
        assembly ("memory-safe") {
            extcodecopy(c, add(init, 32), 1, n)
            mstore(add(add(init, 32), n), owner)
        }
    }

    function _address(bytes32 s, bytes32 initHash) private view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), s, initHash)))));
    }
}
