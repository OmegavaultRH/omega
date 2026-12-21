// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuard} from "../economics/lib/ReentrancyGuard.sol";
import {AssetTransfer} from "../economics/lib/AssetTransfer.sol";
import {Economics} from "../economics/lib/Economics.sol";
import {IERC20Like} from "../economics/interfaces/IERC20Like.sol";
import {IAcrossSpokePoolV3} from "./interfaces/IFeeWrapperExternals.sol";

/// @notice The FeeCollector's router-only settlement call.
interface IFeeCollectorRelease {
    function releaseForSettlement(address asset, bytes32[] calldata keys, uint256 notAfter, uint256 settlementId)
        external
        returns (uint256 total);
}

/// @title OmegaAcrossFeeForwarder — ownerless router of a FeeCollector on a chain other than Robinhood Chain.
///        Not deployed yet.
/// @notice Omega fees taken on Base (or another Across-connected chain) are collected by that chain's FeeCollector,
///         which has this contract as its one-time-bound router. The 40 / 50 / 10 split runs on Robinhood Chain only,
///         so the only way value leaves here is an Across deposit to the pinned OmegaFeeSink on Robinhood Chain
///         (founder decision 2026-12-21, FOUNDER_DECISIONS.md §15).
///           - `settleAndBridge`: release receipts older than the refund window from the FeeCollector, then bridge
///             exactly that amount.
///           - `bridgeBalance`: bridge this contract's whole balance of an asset (Across refunds of expired deposits
///             come back here, because this contract is the depositor).
///         Anyone may call either. The caller supplies the Across quote terms; the contract enforces the destination
///         chain, the recipient, the output token per input asset, a 0.5% ceiling on what the bridge may keep, and
///         a bounded fill deadline. No owner, no admin, no sweep, no other destination.
contract OmegaAcrossFeeForwarder is ReentrancyGuard {
    using AssetTransfer for address;

    /// The bridge may keep at most 0.5% of the amount (Across relayer and LP fees). A caller cannot make it more.
    uint16 public constant MAX_BRIDGE_FEE_BPS = 50;
    /// A fill deadline further out than this is refused (Across refunds an unfilled deposit after its deadline).
    uint32 public constant MAX_FILL_WINDOW = 6 hours;
    /// A quote older than this is refused.
    uint32 public constant MAX_QUOTE_AGE = 30 minutes;

    IFeeCollectorRelease public immutable COLLECTOR;
    IAcrossSpokePoolV3 public immutable SPOKE_POOL;
    /// The SpokePool's wrapped native token on this chain (native fees are deposited as it, with msg.value).
    address public immutable WRAPPED_NATIVE;
    uint256 public immutable DESTINATION_CHAIN_ID;
    /// The OmegaFeeSink on the destination chain; its flush feeds that chain's FeeCollector and the split.
    address public immutable DESTINATION_SINK;
    /// Seconds a receipt must wait before it can be released (matches the refund window of the destination split).
    uint256 public immutable REFUND_WINDOW;

    /// Input asset on this chain → output token on the destination chain. Fixed at deployment.
    mapping(address => address) public outputTokenFor;

    event Bridged(address indexed asset, uint256 amount, uint256 outputAmount, uint256 settlementId);

    error ZeroAddress();
    error InvalidConfig();
    error NothingToBridge();
    error AssetNotRouted(address asset);
    error OutputTooLow(uint256 amount, uint256 outputAmount);
    error OutputTooHigh(uint256 amount, uint256 outputAmount);
    error BadDeadline();
    error StaleQuote();
    error TooEarly(uint256 notAfter, uint256 latestAllowed);

    /// @param inputAssets   assets this contract bridges (`Economics.NATIVE` for ETH)
    /// @param outputTokens  the destination-chain token each one arrives as (same order)
    constructor(
        IFeeCollectorRelease collector,
        IAcrossSpokePoolV3 spokePool,
        uint256 destinationChainId,
        address destinationSink,
        uint256 refundWindow,
        address[] memory inputAssets,
        address[] memory outputTokens
    ) {
        if (address(collector) == address(0) || destinationSink == address(0)) revert ZeroAddress();
        if (address(spokePool).code.length == 0 || address(collector).code.length == 0) revert InvalidConfig();
        if (destinationChainId == block.chainid || destinationChainId == 0) revert InvalidConfig();
        if (inputAssets.length == 0 || inputAssets.length != outputTokens.length) revert InvalidConfig();
        COLLECTOR = collector;
        SPOKE_POOL = spokePool;
        WRAPPED_NATIVE = spokePool.wrappedNativeToken();
        if (WRAPPED_NATIVE.code.length == 0) revert InvalidConfig();
        DESTINATION_CHAIN_ID = destinationChainId;
        DESTINATION_SINK = destinationSink;
        REFUND_WINDOW = refundWindow;
        for (uint256 i; i < inputAssets.length; ++i) {
            if (outputTokens[i] == address(0)) revert ZeroAddress();
            if (outputTokenFor[inputAssets[i]] != address(0)) revert InvalidConfig();
            outputTokenFor[inputAssets[i]] = outputTokens[i];
        }
    }

    /// The FeeCollector sends released native fees here; Across refunds of native deposits arrive as native too.
    receive() external payable {}

    struct Quote {
        uint256 outputAmount;
        address exclusiveRelayer;
        uint32 quoteTimestamp;
        uint32 fillDeadline;
        uint32 exclusivityDeadline;
    }

    /// @notice Release `keys` (all in `asset`, received at or before `notAfter`) and bridge exactly their sum.
    function settleAndBridge(address asset, bytes32[] calldata keys, uint256 notAfter, uint256 settlementId, Quote calldata q)
        external
        nonReentrant
        returns (uint256 total)
    {
        uint256 latest = block.timestamp - REFUND_WINDOW;
        if (notAfter > latest) revert TooEarly(notAfter, latest);
        total = COLLECTOR.releaseForSettlement(asset, keys, notAfter, settlementId);
        _bridge(asset, total, q);
        emit Bridged(asset, total, q.outputAmount, settlementId);
    }

    /// @notice Bridge this contract's whole balance of `asset` (e.g. an Across refund of an expired deposit).
    function bridgeBalance(address asset, Quote calldata q) external nonReentrant returns (uint256 amount) {
        amount = asset == Economics.NATIVE ? address(this).balance : IERC20Like(asset).balanceOf(address(this));
        _bridge(asset, amount, q);
        emit Bridged(asset, amount, q.outputAmount, 0);
    }

    function _bridge(address asset, uint256 amount, Quote calldata q) internal {
        if (amount == 0) revert NothingToBridge();
        address out = outputTokenFor[asset];
        if (out == address(0)) revert AssetNotRouted(asset);
        if (q.outputAmount > amount) revert OutputTooHigh(amount, q.outputAmount);
        if (q.outputAmount * 10_000 < amount * (10_000 - MAX_BRIDGE_FEE_BPS)) revert OutputTooLow(amount, q.outputAmount);
        if (q.fillDeadline <= block.timestamp || q.fillDeadline > block.timestamp + MAX_FILL_WINDOW) revert BadDeadline();
        if (q.quoteTimestamp > block.timestamp || q.quoteTimestamp + MAX_QUOTE_AGE < block.timestamp) revert StaleQuote();
        bool native = asset == Economics.NATIVE;
        if (!native) asset.safeApprove(address(SPOKE_POOL), amount);
        _deposit(native ? WRAPPED_NATIVE : asset, out, amount, native ? amount : 0, q);
        if (!native) asset.safeApprove(address(SPOKE_POOL), 0);
    }

    /// Depositor = this contract, so an unfilled deposit is refunded here and can be bridged again.
    function _deposit(address input, address out, uint256 amount, uint256 value, Quote calldata q) private {
        SPOKE_POOL.depositV3{value: value}(
            address(this),
            DESTINATION_SINK,
            input,
            out,
            amount,
            q.outputAmount,
            DESTINATION_CHAIN_ID,
            q.exclusiveRelayer,
            q.quoteTimestamp,
            q.fillDeadline,
            q.exclusivityDeadline,
            ""
        );
    }
}
