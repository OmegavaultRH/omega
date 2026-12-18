// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Roles} from "./lib/Roles.sol";
import {Economics} from "./lib/Economics.sol";
import {IERC20Like} from "./interfaces/IERC20Like.sol";

/// @title AssetRegistry — supported fee assets for ONE chain, with policy flags.
/// @notice Token policy (see contracts/README.md "Token policy"):
///   - Native ETH: supported via the `Economics.NATIVE` sentinel.
///   - Standard ERC-20 (exact transfers, non-rebasing): supported.
///   - Fee-on-transfer: rejected at listing (declared class) AND at every deposit, where FeeCollector
///     measures the balance received against the amount expected and reverts on any difference.
///   - Rebasing / elastic-supply: rejected at listing. Because rebasing cannot be detected reliably
///     at deposit time, FeeCollector also performs a backing check (balance >= pending liabilities)
///     before every settlement; a negative rebase therefore halts settlement of that asset instead of
///     silently under-allocating. Positive rebases create unaccounted surplus that nobody can sweep.
///   - Unsupported / unknown / not a contract: rejected.
/// The registry pins the chain id at deployment. If the code ever runs on a different chain id
/// (e.g. a fork), every asset reports as unsupported.
contract AssetRegistry is Roles {
    bytes32 public constant ASSET_MANAGER_ROLE = keccak256("ASSET_MANAGER_ROLE");

    enum TokenClass {
        Unsupported,
        Native,
        StandardERC20,
        FeeOnTransfer,
        Rebasing
    }

    uint16 public constant FLAG_FEE_INPUT = 1; // may be deposited as a fee
    uint16 public constant FLAG_BUYBACK_INPUT = 2; // may be swapped for $LOCK by the executor
    uint16 public constant FLAG_REWARD_PAYOUT = 4; // may be paid to lockers as-is
    uint16 public constant ALL_FLAGS = 7;

    struct AssetConfig {
        bool listed;
        TokenClass tokenClass;
        uint8 decimals;
        uint16 flags;
        uint64 listedAt;
    }

    uint256 public immutable CHAIN_ID;

    mapping(address asset => AssetConfig) private _assets;
    address[] private _assetList;

    event AssetListed(address indexed asset, TokenClass tokenClass, uint8 decimals, uint16 flags);
    event AssetFlagsUpdated(address indexed asset, uint16 oldFlags, uint16 newFlags);
    event AssetDelisted(address indexed asset);

    error UnsupportedTokenClass(address asset, TokenClass tokenClass);
    error NotAContract(address asset);
    error NotAnERC20(address asset);
    error AlreadyListed(address asset);
    error NotListed(address asset);
    error InvalidFlags(uint16 flags);
    error WrongChain(uint256 expected, uint256 actual);

    constructor(address admin) Roles(admin) {
        CHAIN_ID = block.chainid;
    }

    /// @notice List an asset. Only `Native` and `StandardERC20` classes are accepted; the class is a
    ///         declaration by the asset manager and is backed by runtime checks in FeeCollector.
    function listAsset(address asset, TokenClass tokenClass, uint16 flags) external onlyRole(ASSET_MANAGER_ROLE) {
        _requireChain();
        if (flags == 0 || flags & ~ALL_FLAGS != 0) revert InvalidFlags(flags);
        if (_assets[asset].listed) revert AlreadyListed(asset);

        uint8 dec;
        if (tokenClass == TokenClass.Native) {
            if (asset != Economics.NATIVE) revert UnsupportedTokenClass(asset, tokenClass);
            dec = 18;
        } else if (tokenClass == TokenClass.StandardERC20) {
            if (asset == Economics.NATIVE || asset == address(0)) revert UnsupportedTokenClass(asset, tokenClass);
            if (asset.code.length == 0) revert NotAContract(asset);
            dec = _probeErc20(asset);
        } else {
            // FeeOnTransfer, Rebasing, Unsupported: documented rejection.
            revert UnsupportedTokenClass(asset, tokenClass);
        }

        if (_assets[asset].listedAt == 0) _assetList.push(asset);
        _assets[asset] =
            AssetConfig({listed: true, tokenClass: tokenClass, decimals: dec, flags: flags, listedAt: uint64(block.timestamp)});
        emit AssetListed(asset, tokenClass, dec, flags);
    }

    function setFlags(address asset, uint16 flags) external onlyRole(ASSET_MANAGER_ROLE) {
        if (!_assets[asset].listed) revert NotListed(asset);
        if (flags == 0 || flags & ~ALL_FLAGS != 0) revert InvalidFlags(flags);
        uint16 old = _assets[asset].flags;
        _assets[asset].flags = flags;
        emit AssetFlagsUpdated(asset, old, flags);
    }

    /// @notice Stop accepting new deposits/buybacks/payouts in `asset`. Existing receipts still settle
    ///         or refund; already-allocated balances are unaffected.
    function delistAsset(address asset) external onlyRole(ASSET_MANAGER_ROLE) {
        if (!_assets[asset].listed) revert NotListed(asset);
        _assets[asset].listed = false;
        emit AssetDelisted(asset);
    }

    // ---------------------------------------------------------------- views

    function isFeeAsset(address asset) external view returns (bool) {
        return _has(asset, FLAG_FEE_INPUT);
    }

    function isBuybackInput(address asset) external view returns (bool) {
        return _has(asset, FLAG_BUYBACK_INPUT);
    }

    function isRewardPayout(address asset) external view returns (bool) {
        return _has(asset, FLAG_REWARD_PAYOUT);
    }

    function getAsset(address asset) external view returns (AssetConfig memory) {
        return _assets[asset];
    }

    /// @notice Every asset ever listed (including later delisted ones), in listing order.
    function assets() external view returns (address[] memory) {
        return _assetList;
    }

    // ---------------------------------------------------------------- internal

    function _has(address asset, uint16 flag) private view returns (bool) {
        if (block.chainid != CHAIN_ID) return false;
        AssetConfig storage c = _assets[asset];
        return c.listed && (c.flags & flag) != 0;
    }

    function _requireChain() private view {
        if (block.chainid != CHAIN_ID) revert WrongChain(CHAIN_ID, block.chainid);
    }

    function _probeErc20(address asset) private view returns (uint8) {
        (bool okSupply, bytes memory s) = asset.staticcall(abi.encodeCall(IERC20Like.totalSupply, ()));
        (bool okBal, bytes memory b) = asset.staticcall(abi.encodeCall(IERC20Like.balanceOf, (address(this))));
        (bool okDec, bytes memory d) = asset.staticcall(abi.encodeCall(IERC20Like.decimals, ()));
        if (!okSupply || s.length != 32 || !okBal || b.length != 32 || !okDec || d.length != 32) revert NotAnERC20(asset);
        uint256 dec = abi.decode(d, (uint256));
        if (dec > 36) revert NotAnERC20(asset);
        return uint8(dec);
    }
}
