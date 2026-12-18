// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// =====================================================================================================
//  EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS.  Local prototype, not reviewed, not audited.
// =====================================================================================================

import {IShieldedAction, IShieldedPool, IShieldedPoolRegistry} from "../interfaces/IShieldedAction.sol";
import {ShieldedExit} from "./ShieldedExit.sol";
import {IOmegaFeeConfig} from "../../economics/interfaces/IOmegaFeeConfig.sol";

/// @title ShieldedActionBase
/// @notice Common checks for shielded-action adapters (docs/privacy/shielded-actions.md):
///         - only a pool registered in the PrivacyPoolRegistry may call `onShieldedWithdraw`, and `asset` must be
///           that pool's asset;
///         - the adapter must already hold `amount` (the pool pays before it calls);
///         - the action must spend EXACTLY `amount` of `asset`: the adapter's balance after the action equals its
///           balance before minus `amount`. Nothing is retained between calls. (Stray tokens or ETH that someone
///           sends to an adapter are not used and not counted; they are not anyone's note value.)
///         - one global lock: the adapter cannot be re-entered while an action runs;
///         - every note the adapter deposits records the action's exit commitment (ShieldedExit), so the note always
///           keeps a ragequit path for its exit owner even if the ASP never approves it.
///         - Omega fee (docs/economics/fees.md): with a non-zero FEE_CONFIG the adapter takes the product's current rate
///           from the governed OmegaFeeConfig and sends it to FEE_SINK (an ownerless OmegaFeeSink that forwards to the
///           FeeCollector). The action data carries `maxFeeBps`, which the spend proof's context commits to: the
///           adapter charges the CURRENT rate and reverts (note unspent) if it is above what the user proved. Fee
///           decreases reach the user at once; increases are timelocked in the config and can never exceed the
///           signed maximum. With FEE_CONFIG == 0 no Omega fee is taken here (maxFeeBps is ignored).
/// @dev No owner, no admin, no upgrade path, no sweep function. Everything an action does is fixed by `data`, which
///      the spend proof's context commits to.
abstract contract ShieldedActionBase is IShieldedAction, ShieldedExit {
    address internal constant NATIVE = address(0);

    uint16 public constant MAX_FEE_BPS = 100; // same 1 % ceiling as OmegaFeeConfig
    IShieldedPoolRegistry public immutable POOL_REGISTRY;
    /// Governed fee table, or address(0) for no Omega fee in this adapter.
    IOmegaFeeConfig public immutable FEE_CONFIG;
    /// Where fees go (OmegaFeeSink → FeeCollector). Zero iff FEE_CONFIG is zero.
    address public immutable FEE_SINK;
    uint256 private _lock = 1;

    error Reentrancy();
    error UnknownPool(address pool);
    error WrongAsset(address expected, address got);
    error ZeroAmount();
    error NotFunded(uint256 balance, uint256 amount);
    error RetainedFunds(address asset, uint256 expected, uint256 actual);
    error TransferFailed();
    error InvalidConfig();
    error InvalidAction();
    error FeeAboveSigned(uint256 currentBps, uint16 maxFeeBps);

    /// No user data: the paying pool and amounts are already public in the same transaction.
    event OmegaFeeTaken(bytes32 indexed product, address asset, uint256 amount, uint16 bps);

    constructor(IShieldedPoolRegistry registry, IOmegaFeeConfig feeConfig, address feeSink) {
        if (address(registry).code.length == 0) revert InvalidConfig();
        if (address(feeConfig) == address(0) ? feeSink != address(0) : (address(feeConfig).code.length == 0 || feeSink.code.length == 0)) {
            revert InvalidConfig();
        }
        POOL_REGISTRY = registry;
        FEE_CONFIG = feeConfig;
        FEE_SINK = feeSink;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    /// @notice Native ETH arrives from the paying pool (and, for the swap adapter, from WETH unwraps).
    receive() external payable {}

    /// @inheritdoc IShieldedAction
    function onShieldedWithdraw(address asset, uint256 amount, bytes calldata data)
        external
        nonReentrant
        returns (bytes4)
    {
        if (!POOL_REGISTRY.isRegistered(msg.sender)) revert UnknownPool(msg.sender);
        address poolAsset = IShieldedPool(msg.sender).ASSET();
        if (poolAsset != asset) revert WrongAsset(poolAsset, asset);
        if (amount == 0) revert ZeroAmount();
        uint256 before = _balanceOf(asset, address(this));
        if (before < amount) revert NotFunded(before, amount);

        _act(msg.sender, asset, amount, data);

        uint256 afterBal = _balanceOf(asset, address(this));
        if (afterBal != before - amount) revert RetainedFunds(asset, before - amount, afterBal);
        return IShieldedAction.onShieldedWithdraw.selector;
    }

    /// @dev Perform the action with exactly `amount` of `asset` (held by this adapter). `sourcePool` paid it.
    function _act(address sourcePool, address asset, uint256 amount, bytes calldata data) internal virtual;

    // ------------------------------------------------------------------ helpers

    /// @dev Current governed rate of `product` (0 without a config), clamped to MAX_FEE_BPS.
    function _feeBps(bytes32 product) internal view returns (uint16 bps) {
        if (address(FEE_CONFIG) == address(0)) return 0;
        bps = FEE_CONFIG.feeBps(product);
        if (bps > MAX_FEE_BPS) bps = MAX_FEE_BPS;
    }

    /// @dev Send floor(amount * bps / 10000) of `asset` to FEE_SINK. Returns the fee.
    function _takeFee(bytes32 product, address asset, uint256 amount, uint16 bps) internal returns (uint256 fee) {
        fee = amount * bps / 10_000;
        if (fee == 0) return 0;
        _push(asset, FEE_SINK, fee);
        emit OmegaFeeTaken(product, asset, fee, bps);
    }

    /// @dev Deposit `amount` of `asset` into a registered, open pool for `asset` with `precommitment`, and record the
    ///      note's exit commitment (non-zero). The pool re-checks precommitment range, reuse, minimum and FoT.
    function _depositInto(address pool, address asset, uint256 amount, uint256 precommitment, bytes32 exitCommitment)
        internal
    {
        if (exitCommitment == bytes32(0)) revert NoExitCommitment();
        _requireDepositPool(pool, asset);
        if (asset == NATIVE) {
            IShieldedPool(pool).deposit{value: amount}(NATIVE, amount, precommitment);
        } else {
            _approve(asset, pool, amount);
            IShieldedPool(pool).deposit(asset, amount, precommitment);
            _approve(asset, pool, 0);
        }
        _registerExit(pool, exitCommitment);
    }

    function _requireDepositPool(address pool, address asset) internal view {
        if (pool == address(0) || !POOL_REGISTRY.isRegistered(pool)) revert UnknownPool(pool);
        address a = IShieldedPool(pool).ASSET();
        if (a != asset) revert WrongAsset(a, asset);
    }

    function _balanceOf(address asset, address who) internal view returns (uint256) {
        if (asset == NATIVE) return who.balance;
        (bool ok, bytes memory ret) = asset.staticcall(abi.encodeWithSelector(0x70a08231, who));
        if (!ok || ret.length < 32) revert TransferFailed();
        return abi.decode(ret, (uint256));
    }

    function _push(address asset, address to, uint256 amount) internal {
        if (asset == NATIVE) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            (bool ok, bytes memory ret) = asset.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
            if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
        }
    }

    /// @dev Exact approvals only; callers reset them to 0 after use. Works with USDT-style tokens because every
    ///      approval set here is reset to 0 before the next one.
    function _approve(address token, address spender, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0x095ea7b3, spender, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
