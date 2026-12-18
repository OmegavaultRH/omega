// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title OmegaVaultTypes
/// @notice Canonical authorization payloads and EIP-712-style digests for OMEGA PQ vaults.
/// @dev Byte-exact specification for clients: docs/key-lifecycle.md §6. The ML-DSA-65 message signed
///      by a key is always the 32-byte digest returned here, with FIPS 204 context "OMEGA/PQVAULT/v1".
library OmegaVaultTypes {
    // ---- Action types (uint8). 0 is invalid.
    uint8 internal constant TRANSFER = 1; // native (asset = 0) or ERC-20
    uint8 internal constant APPROVE = 2; // exact ERC-20 allowance (0 = revoke)
    uint8 internal constant EXECUTE = 3; // allowlisted target + selector, no delegatecall
    uint8 internal constant ENROLL_DEVICE = 4;
    uint8 internal constant REVOKE_DEVICE = 5;
    uint8 internal constant SET_CALL_PERMISSION = 6;
    uint8 internal constant CANCEL_RECOVERY = 7;
    uint8 internal constant ROTATE_RECOVERY = 8;
    uint8 internal constant TRANSFER_NFT = 9; // one ERC-721 token id via safeTransferFrom (appended; never renumber)
    uint8 internal constant LP_WITHDRAW = 10; // Uniswap v3 position: decreaseLiquidity / collect / burn, exact terms

    // ---- Key roles for proof-of-possession.
    uint8 internal constant ROLE_DEVICE = 1;
    uint8 internal constant ROLE_RECOVERY = 2;

    /// @notice A device-authorized action. All fields are static so `abi.encode(TYPEHASH, a)` is the
    ///         EIP-712 `encodeData`. Fields not used by an action type MUST be zero.
    struct Action {
        uint8 actionType;
        bytes32 deviceKeyHash; // keccak256(signing device ML-DSA-65 public key)
        address asset; // token, or address(0) for native; ERC-721 contract for TRANSFER_NFT; position manager for LP_WITHDRAW
        uint256 amount; // amount / exact allowance / call value / allow flag / new recovery delay / ERC-721 tokenId
        address recipient; // recipient or spender; NFT receiver for TRANSFER_NFT; collect recipient for LP_WITHDRAW
        address target; // EXECUTE / SET_CALL_PERMISSION target
        bytes32 dataHash; // keccak256(calldata) for EXECUTE; key hash for ENROLL/REVOKE/ROTATE; lpTermsHash for LP_WITHDRAW
        bytes32 extra; // pairing challenge hash for ENROLL/ROTATE; bytes4 selector (left-aligned) for SET_CALL_PERMISSION
        uint256 maxFee; // max native fee the submitter may take from the vault
        address feeRecipient; // 0 = msg.sender
        uint256 nonce; // must equal vault.nonce()
        uint64 expiry; // unix seconds, inclusive
    }

    /// @notice Exact terms of an LP_WITHDRAW on a Uniswap v3 NonfungiblePositionManager. Bound into the signed
    ///         Action through `Action.dataHash = lpTermsHash(terms)` (an EIP-712 hashStruct), so every field is
    ///         covered by the same ML-DSA-65 signature, nonce, expiry and chain/vault domain as the action itself.
    ///         Canonical form (enforced by the vault):
    ///         - liquidity = 0 (no decrease)  =>  amount0Min = amount1Min = deadline = 0;
    ///           liquidity > 0                =>  0 < deadline <= Action.expiry.
    ///         - amount0Max = amount1Max = 0 means "no collect".
    ///         - at least one of: liquidity > 0, a collect, burn.
    struct LpWithdraw {
        uint128 liquidity; // decreaseLiquidity amount (0 = skip)
        uint256 amount0Min; // decreaseLiquidity slippage floors
        uint256 amount1Min;
        uint256 deadline; // decreaseLiquidity deadline (unix seconds)
        uint128 amount0Max; // collect caps (type(uint128).max = everything owed)
        uint128 amount1Max;
        bool burn; // burn the (then empty) position NFT after collect
    }

    /// @notice Signed by the RECOVERY key to start the recovery timelock.
    struct RecoveryRequest {
        bytes32 newDeviceKeyHash;
        bytes32 challengeHash;
        uint256 recoveryNonce;
        uint64 expiry;
    }

    /// @notice A public key with a signature (authorization or proof of possession).
    struct KeyProof {
        bytes pubkey;
        bytes signature;
    }

    /// @notice Device authorization: key + signature over the action digest + the fee actually taken.
    struct Auth {
        bytes pubkey;
        bytes signature;
        uint256 fee;
    }

    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant NAME_HASH = keccak256("OMEGA PQ Vault");
    bytes32 internal constant VERSION_HASH = keccak256("1");

    bytes32 internal constant ACTION_TYPEHASH = keccak256(
        "OmegaVaultAction(uint8 actionType,bytes32 deviceKeyHash,address asset,uint256 amount,address recipient,address target,bytes32 dataHash,bytes32 extra,uint256 maxFee,address feeRecipient,uint256 nonce,uint64 expiry)"
    );
    bytes32 internal constant RECOVERY_TYPEHASH = keccak256(
        "OmegaVaultRecovery(bytes32 recoveryKeyHash,bytes32 newDeviceKeyHash,bytes32 challengeHash,uint256 recoveryNonce,uint64 expiry)"
    );
    bytes32 internal constant POSSESSION_TYPEHASH =
        keccak256("OmegaKeyPossession(uint8 role,bytes32 keyHash,bytes32 challengeHash)");
    bytes32 internal constant LP_WITHDRAW_TYPEHASH = keccak256(
        "OmegaLpWithdraw(uint128 liquidity,uint256 amount0Min,uint256 amount1Min,uint256 deadline,uint128 amount0Max,uint128 amount1Max,bool burn)"
    );

    function domainSeparator(address vault) internal view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, vault));
    }

    function _digest(address vault, bytes32 structHash) private view returns (bytes32) {
        return keccak256(abi.encodePacked(hex"1901", domainSeparator(vault), structHash));
    }

    /// @notice EIP-712 hashStruct of the LP terms; must equal `Action.dataHash` of an LP_WITHDRAW.
    function lpTermsHash(LpWithdraw calldata p) internal pure returns (bytes32) {
        return keccak256(abi.encode(LP_WITHDRAW_TYPEHASH, p));
    }

    function actionDigest(address vault, Action calldata a) internal view returns (bytes32) {
        return _digest(vault, keccak256(abi.encode(ACTION_TYPEHASH, a)));
    }

    function recoveryDigest(address vault, bytes32 recoveryKeyHash, RecoveryRequest calldata r)
        internal
        view
        returns (bytes32)
    {
        return _digest(
            vault,
            keccak256(
                abi.encode(
                    RECOVERY_TYPEHASH, recoveryKeyHash, r.newDeviceKeyHash, r.challengeHash, r.recoveryNonce, r.expiry
                )
            )
        );
    }

    function possessionDigest(address vault, uint8 role, bytes32 keyHash, bytes32 challengeHash)
        internal
        view
        returns (bytes32)
    {
        return _digest(vault, keccak256(abi.encode(POSSESSION_TYPEHASH, role, keyHash, challengeHash)));
    }
}
