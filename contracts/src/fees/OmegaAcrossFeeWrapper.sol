// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OmegaFeeWrapperBase} from "./OmegaFeeWrapperBase.sol";
import {IOmegaFeeConfig} from "../economics/interfaces/IOmegaFeeConfig.sol";
import {IAcrossSpokePoolV3} from "./interfaces/IFeeWrapperExternals.sol";

/// @title OmegaAcrossFeeWrapper — Across deposit with the Omega fee (product BRIDGE_ACROSS). LOCAL PROTOTYPE, not
///        reviewed, not deployed.
/// @notice The user approves (ERC-20) or sends (ETH) the GROSS amount to this wrapper, which in one transaction takes
///         the governed Omega fee and calls the pinned Across SpokePool `depositV3` with the rest, naming the user
///         (msg.sender) as `depositor` and the user's chosen `recipient`:
///           - Across pulls the net amount from this wrapper, but every right over the deposit belongs to the
///             depositor: if nobody fills before `fillDeadline`, Across refunds the USER on the origin chain (never
///             this wrapper); speed-ups are signed by the user.
///           - `outputAmount`, `exclusiveRelayer`, `quoteTimestamp`, `fillDeadline`, `exclusivityDeadline` come from an
///             Across quote for the NET amount (gross − Omega fee); the app quotes Across on the net amount.
///           - Messages to the recipient are not supported (always empty), so the wrapper cannot be used to make
///             Across call arbitrary code.
///         Deployed on Robinhood Chain (4663, SpokePool 0xD29C…7978) and optionally on Ethereum (SpokePool 0x5c7B…35C5)
///         with the Ethereum fee table and the OmegaL1FeeForwarder as FEE_SINK.
contract OmegaAcrossFeeWrapper is OmegaFeeWrapperBase {
    bytes32 public constant FEE_PRODUCT = keccak256("BRIDGE_ACROSS");

    IAcrossSpokePoolV3 public immutable SPOKE_POOL;
    /// SpokePool.wrappedNativeToken(): the input token of a native ETH deposit.
    address public immutable WRAPPED_NATIVE;

    struct AcrossDeposit {
        address recipient; // on the destination chain
        address inputToken; // WRAPPED_NATIVE for ETH (send msg.value = inputAmount)
        address outputToken;
        uint256 inputAmount; // GROSS, before the Omega fee
        uint256 outputAmount; // from the Across quote for the NET amount
        uint256 destinationChainId;
        address exclusiveRelayer;
        uint32 quoteTimestamp;
        uint32 fillDeadline;
        uint32 exclusivityDeadline;
    }

    event AcrossDepositViaOmega(
        address indexed depositor,
        address indexed recipient,
        uint256 indexed destinationChainId,
        address inputToken,
        uint256 grossAmount,
        uint256 depositedAmount,
        uint256 outputAmount
    );

    error WrongInputToken(address inputToken);
    error ZeroOutput();

    constructor(IOmegaFeeConfig feeConfig, address feeSink, IAcrossSpokePoolV3 spokePool)
        OmegaFeeWrapperBase(feeConfig, feeSink)
    {
        if (address(spokePool).code.length == 0) revert InvalidConfig();
        address wn = spokePool.wrappedNativeToken();
        if (wn.code.length == 0) revert InvalidConfig();
        SPOKE_POOL = spokePool;
        WRAPPED_NATIVE = wn;
    }

    /// @notice Omega fee on a gross `amount` right now (for the review screen).
    function quoteFee(uint256 amount) external view returns (uint256 fee, uint16 bps, uint256 net) {
        (fee, bps) = _quote(FEE_PRODUCT, amount);
        net = amount - fee;
    }

    /// @notice Take the Omega fee and deposit the rest into Across for msg.sender.
    /// @param maxFeeBps the highest Omega fee the user accepts; the call reverts if the current rate is higher.
    /// @param deadline unix seconds; the call reverts after it.
    /// @return net the amount deposited into Across.
    function deposit(AcrossDeposit calldata p, uint16 maxFeeBps, uint64 deadline)
        external
        payable
        nonReentrant
        returns (uint256 net)
    {
        _checkDeadline(deadline);
        if (p.recipient == address(0) || p.outputToken == address(0) || p.inputToken == address(0)) revert ZeroAddress();
        if (p.inputAmount == 0) revert ZeroAmount();
        if (p.outputAmount == 0) revert ZeroOutput();
        uint16 bps = _rate(FEE_PRODUCT, maxFeeBps);
        bool native = msg.value != 0;
        address asset = native ? NATIVE : p.inputToken;
        uint256 before_ = _before(asset);

        uint256 gross;
        if (native) {
            if (p.inputToken != WRAPPED_NATIVE) revert WrongInputToken(p.inputToken);
            if (msg.value != p.inputAmount) revert NativeValueMismatch(p.inputAmount, msg.value);
            gross = msg.value;
        } else {
            gross = _pull(p.inputToken, p.inputAmount);
        }
        net = gross - _takeFee(FEE_PRODUCT, asset, gross, bps);
        if (net == 0) revert ZeroAmount();

        if (native) {
            _spokeDeposit(p, net, net);
        } else {
            _approveExact(p.inputToken, address(SPOKE_POOL), net);
            _spokeDeposit(p, net, 0);
            _resetApproval(p.inputToken, address(SPOKE_POOL));
        }
        _assertUnchanged(asset, before_);
        emit AcrossDepositViaOmega(msg.sender, p.recipient, p.destinationChainId, p.inputToken, gross, net, p.outputAmount);
    }

    /// @dev depositor = msg.sender (the user): refunds and speed-ups belong to the user, never to this wrapper.
    function _spokeDeposit(AcrossDeposit calldata p, uint256 net, uint256 value) private {
        SPOKE_POOL.depositV3{value: value}(
            msg.sender,
            p.recipient,
            p.inputToken,
            p.outputToken,
            net,
            p.outputAmount,
            p.destinationChainId,
            p.exclusiveRelayer,
            p.quoteTimestamp,
            p.fillDeadline,
            p.exclusivityDeadline,
            ""
        );
    }
}
