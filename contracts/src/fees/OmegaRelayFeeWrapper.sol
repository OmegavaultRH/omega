// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OmegaFeeWrapperBase} from "./OmegaFeeWrapperBase.sol";
import {IOmegaFeeConfig} from "../economics/interfaces/IOmegaFeeConfig.sol";
import {IRelayDepository} from "./interfaces/IRelayDepository.sol";

/// @title OmegaRelayFeeWrapper — Relay deposit with the Omega fee (product BRIDGE_FAST). ADD-ON, not deployed.
/// @notice Relay credits a deposit to the `depositor` named in the call (its deposit event records that argument, not
///         msg.sender), and the order (recipient, destination, output, refund address) lives in Relay's order, bound to
///         the deposit only by `orderId` and the exact deposited amount. So, in ONE transaction, this wrapper:
///           1. checks the deadline and that the current governed BRIDGE_FAST rate is not above the `maxFeeBps` the
///              user signed (and not above the 1 % ceiling);
///           2. takes `fee = depositAmount × bps / 10 000` ON TOP of `depositAmount` and sends it to the bridge
///              OmegaFeeSink (→ FeeCollector → 40 / 50 / 10);
///           3. deposits EXACTLY `depositAmount` (the amount Relay quoted the order for) into the pinned depository,
///              naming msg.sender (the user) as depositor, so Relay's refunds and credits belong to the user, never
///              to this wrapper;
///           4. returns any ETH sent above `depositAmount + fee` (the rate fell after the user signed) and ends with its
///              own balances unchanged and every allowance reset to 0.
///         Fee-on-transfer tokens are refused (the deposit must match the order exactly). No owner, no admin, no pause,
///         no upgrade, no sweep: the user can always deposit into Relay directly instead.
/// @dev Why the fee is computed on the deposit (net) amount: the Relay order is quoted for an exact input amount. If
///      the fee were taken from a gross amount, a rate change between quote and inclusion would change the deposited
///      amount and break the match with the order; here the deposit is fixed and only the (capped) fee can move.
contract OmegaRelayFeeWrapper is OmegaFeeWrapperBase {
    bytes32 public constant FEE_PRODUCT = keccak256("BRIDGE_FAST");

    /// The Relay depository on this chain. Fixed at deployment.
    IRelayDepository public immutable DEPOSITORY;

    event RelayDepositViaOmega(
        address indexed depositor, bytes32 indexed orderId, address indexed token, uint256 depositAmount, uint256 fee, uint16 bps
    );

    error ZeroOrderId();
    error InexactTransfer(uint256 expected, uint256 received);
    error RefundFailed();

    constructor(IOmegaFeeConfig feeConfig, address feeSink, IRelayDepository depository)
        OmegaFeeWrapperBase(feeConfig, feeSink)
    {
        if (address(depository).code.length == 0) revert InvalidConfig();
        DEPOSITORY = depository;
    }

    /// @notice Omega fee on top of a Relay deposit of `depositAmount` right now (for the review screen).
    function quoteFee(uint256 depositAmount) external view returns (uint256 fee, uint16 bps, uint256 total) {
        (fee, bps) = _quote(FEE_PRODUCT, depositAmount);
        total = depositAmount + fee;
    }

    /// @notice Deposit `depositAmount` ETH into Relay for msg.sender under `orderId`, plus the Omega fee.
    /// @dev Send msg.value = depositAmount + depositAmount × maxFeeBps / 10 000; anything above the fee due is returned.
    function depositNative(bytes32 orderId, uint256 depositAmount, uint16 maxFeeBps, uint64 deadline)
        external
        payable
        nonReentrant
        returns (uint256 fee)
    {
        _checkDeadline(deadline);
        if (orderId == bytes32(0)) revert ZeroOrderId();
        if (depositAmount == 0) revert ZeroAmount();
        uint16 bps = _rate(FEE_PRODUCT, maxFeeBps);
        uint256 before_ = _before(NATIVE);
        fee = depositAmount * bps / BPS;
        uint256 due = depositAmount + fee;
        if (msg.value < due) revert NativeValueMismatch(due, msg.value);

        _takeFee(FEE_PRODUCT, NATIVE, depositAmount, bps);
        DEPOSITORY.depositNative{value: depositAmount}(msg.sender, orderId);
        uint256 extra = msg.value - due;
        if (extra != 0) {
            (bool ok,) = msg.sender.call{value: extra}("");
            if (!ok) revert RefundFailed();
        }
        _assertUnchanged(NATIVE, before_);
        emit RelayDepositViaOmega(msg.sender, orderId, NATIVE, depositAmount, fee, bps);
    }

    /// @notice Deposit `depositAmount` of `token` into Relay for msg.sender under `orderId`, plus the Omega fee.
    /// @dev The user approves this wrapper for depositAmount + fee (at most depositAmount × (1 + maxFeeBps / 10 000)).
    function depositErc20(address token, uint256 depositAmount, bytes32 orderId, uint16 maxFeeBps, uint64 deadline)
        external
        nonReentrant
        returns (uint256 fee)
    {
        _checkDeadline(deadline);
        if (token == NATIVE || token.code.length == 0) revert ZeroAddress();
        if (orderId == bytes32(0)) revert ZeroOrderId();
        if (depositAmount == 0) revert ZeroAmount();
        uint16 bps = _rate(FEE_PRODUCT, maxFeeBps);
        uint256 before_ = _before(token);
        fee = depositAmount * bps / BPS;
        uint256 due = depositAmount + fee;
        uint256 received = _pull(token, due);
        if (received != due) revert InexactTransfer(due, received);

        _takeFee(FEE_PRODUCT, token, depositAmount, bps);
        _approveExact(token, address(DEPOSITORY), depositAmount);
        DEPOSITORY.depositErc20(msg.sender, token, depositAmount, orderId);
        _resetApproval(token, address(DEPOSITORY));
        _assertUnchanged(token, before_);
        emit RelayDepositViaOmega(msg.sender, orderId, token, depositAmount, fee, bps);
    }
}
