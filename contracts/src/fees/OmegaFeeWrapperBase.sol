// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuard} from "../economics/lib/ReentrancyGuard.sol";
import {AssetTransfer} from "../economics/lib/AssetTransfer.sol";
import {Economics} from "../economics/lib/Economics.sol";
import {IOmegaFeeConfig} from "../economics/interfaces/IOmegaFeeConfig.sol";
import {IERC20Like} from "../economics/interfaces/IERC20Like.sol";
import {IFeeSink} from "../privacy/interfaces/IFeeSink.sol";

/// @title OmegaFeeWrapperBase — shared rules of every Omega fee wrapper (docs/economics/fees.md §8).
/// @notice A fee wrapper sits between the user's wallet and a third-party contract (Across SpokePool, ArbSys, the
///         canonical gateways, the ERC-5564 announcer). In ONE transaction it:
///           1. checks the user's `deadline` and that the CURRENT governed rate (OmegaFeeConfig.feeBps(product)) is not
///              above the `maxFeeBps` the user signed, and not above the 1 % ceiling fixed in this code;
///           2. takes exactly `fee = received × bps / 10 000` of what it actually received from the user
///              (fee-on-transfer safe: amounts are measured as balance changes) and sends it to FEE_SINK (an ownerless
///              OmegaFeeSink → FeeCollector → 40 / 50 / 10, or on Ethereum the OmegaL1FeeForwarder);
///           3. forwards the rest to the third-party contract with the USER as beneficiary / refund address;
///           4. ends with its own balance of every asset it touched unchanged and every allowance it granted reset
///              to 0 (it never holds user funds between transactions).
///         No owner, no admin, no pause, no upgrade, no sweep. A wrapper can always be bypassed (the user can call the
///         third-party contract directly): it can never lock or redirect funds.
/// @dev Native ETH is `address(0)` in wrapper APIs. Stray tokens sent to a wrapper are never used or counted.
abstract contract OmegaFeeWrapperBase is ReentrancyGuard {
    using AssetTransfer for address;

    address internal constant NATIVE = address(0);
    /// Same 1 % ceiling as OmegaFeeConfig.MAX_FEE_BPS, enforced again here.
    uint16 public constant MAX_FEE_BPS = 100;
    uint256 internal constant BPS = 10_000;

    IOmegaFeeConfig public immutable FEE_CONFIG;
    /// OmegaFeeSink (4663) or OmegaL1FeeForwarder (Ethereum). Fixed at deployment.
    address public immutable FEE_SINK;

    /// One event per fee. `payer` is the msg.sender who signed the transaction (already public in it).
    event OmegaFeeTaken(
        bytes32 indexed product, address indexed payer, address indexed asset, uint256 grossAmount, uint256 fee, uint16 bps
    );

    error ZeroAddress();
    error ZeroAmount();
    error InvalidConfig();
    error Expired(uint64 deadline);
    error FeeAboveSigned(uint16 currentBps, uint16 maxFeeBps);
    error FeeAboveCeiling(uint16 bps);
    error NativeValueMismatch(uint256 expected, uint256 value);
    error UnexpectedNative();
    error RetainedFunds(address asset, uint256 before, uint256 after_);
    error AllowanceLeft(address token, address spender);

    constructor(IOmegaFeeConfig feeConfig, address feeSink) {
        if (address(feeConfig).code.length == 0 || feeSink.code.length == 0) revert InvalidConfig();
        FEE_CONFIG = feeConfig;
        FEE_SINK = feeSink;
    }

    /// @dev Wrappers never take unsolicited ETH (receive is overridden where an unwrap needs it).
    receive() external payable virtual {
        revert UnexpectedNative();
    }

    // ---------------------------------------------------------------- views

    /// @notice Fee on `amount` for `product` at the current governed rate.
    function _quote(bytes32 product, uint256 amount) internal view returns (uint256 fee, uint16 bps) {
        bps = FEE_CONFIG.feeBps(product);
        if (bps > MAX_FEE_BPS) bps = MAX_FEE_BPS; // display only; execution reverts above the ceiling
        fee = amount * bps / BPS;
    }

    // ---------------------------------------------------------------- internals

    function _checkDeadline(uint64 deadline) internal view {
        if (block.timestamp > deadline) revert Expired(deadline);
    }

    /// @dev The current rate, refused above the ceiling or above what the user signed. A reverting config reverts the
    ///      call (fail closed): nothing has moved yet and the user can use the third-party contract directly.
    function _rate(bytes32 product, uint16 maxFeeBps) internal view returns (uint16 bps) {
        bps = FEE_CONFIG.feeBps(product);
        if (bps > MAX_FEE_BPS) revert FeeAboveCeiling(bps);
        if (bps > maxFeeBps) revert FeeAboveSigned(bps, maxFeeBps);
    }

    /// @dev This contract's balance of `asset` before the call's own value arrived (msg.value excluded for native).
    function _before(address asset) internal view returns (uint256) {
        if (asset == NATIVE) return address(this).balance - msg.value;
        return IERC20Like(asset).balanceOf(address(this));
    }

    function _bal(address asset) internal view returns (uint256) {
        return asset == NATIVE ? address(this).balance : IERC20Like(asset).balanceOf(address(this));
    }

    /// @dev Pull `amount` of an ERC-20 from msg.sender and return what actually arrived.
    function _pull(address token, uint256 amount) internal returns (uint256 received) {
        uint256 b = IERC20Like(token).balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        received = IERC20Like(token).balanceOf(address(this)) - b;
        if (received == 0) revert ZeroAmount();
    }

    /// @dev Take the fee on `gross` (already held by this contract) and hand it to FEE_SINK. Returns the fee.
    function _takeFee(bytes32 product, address asset, uint256 gross, uint16 bps) internal returns (uint256 fee) {
        fee = gross * bps / BPS;
        if (fee != 0) {
            if (asset == NATIVE) {
                IFeeSink(FEE_SINK).receivePoolFees{value: fee}(NATIVE, fee);
            } else {
                asset.safeTransfer(FEE_SINK, fee);
                IFeeSink(FEE_SINK).receivePoolFees(asset, fee);
            }
        }
        emit OmegaFeeTaken(product, msg.sender, asset, gross, fee, bps);
    }

    /// @dev Approve exactly `amount` (from 0) — USDT-style tokens need the reset.
    function _approveExact(address token, address spender, uint256 amount) internal {
        token.safeApprove(spender, 0);
        if (amount != 0) token.safeApprove(spender, amount);
    }

    function _resetApproval(address token, address spender) internal {
        token.safeApprove(spender, 0);
        if (IAllowance(token).allowance(address(this), spender) != 0) revert AllowanceLeft(token, spender);
    }

    function _assertUnchanged(address asset, uint256 before_) internal view {
        uint256 a = _bal(asset);
        if (a != before_) revert RetainedFunds(asset, before_, a);
    }

    /// @dev Economics.NATIVE sentinel accepted as an alias of address(0) in inputs.
    function _norm(address asset) internal pure returns (address) {
        return asset == Economics.NATIVE ? NATIVE : asset;
    }
}

interface IAllowance {
    function allowance(address owner, address spender) external view returns (uint256);
}
