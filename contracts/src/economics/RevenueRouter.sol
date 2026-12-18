// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuard} from "./lib/ReentrancyGuard.sol";
import {Economics} from "./lib/Economics.sol";
import {AssetTransfer} from "./lib/AssetTransfer.sol";
import {FeeCollector} from "./FeeCollector.sol";
import {IAllocationSink} from "./interfaces/IAllocationSink.sol";

/// @title RevenueRouter — settles Received receipts into the 40/50/10 ledgers.
/// @notice No admin, no roles, no upgrade path, no setters. Settlement is permissionless once a
///         receipt is at least `SETTLEMENT_DELAY` seconds old (the refund window).
///
///         Split math (per asset, exact integers, cumulative-floor):
///             C          = lifetime settled amount of the asset
///             buyback(C) = floor(C * 4000 / 10000)
///             rewards(C) = floor(C * 5000 / 10000)
///             team(C)    = floor(C * 1000 / 10000)
///             dust(C)    = C - buyback(C) - rewards(C) - team(C)      (0 <= dust <= 2)
///         Each settlement transfers only the increase of each target since the previous settlement.
///         Dust policy: dust is held by the router, attributed to no bucket, and is automatically
///         carried into the next settlement of the same asset (because targets are recomputed from
///         the cumulative total). It is never lost, never double-allocated, never converted, and each
///         bucket's lifetime total is always exactly floor(C * bps / 10000).
contract RevenueRouter is ReentrancyGuard {
    using AssetTransfer for address;

    uint256 public constant BPS_DENOMINATOR = Economics.BPS_DENOMINATOR;
    uint256 public constant BUYBACK_BPS = Economics.BUYBACK_BPS;
    uint256 public constant REWARDS_BPS = Economics.REWARDS_BPS;
    uint256 public constant TEAM_BPS = Economics.TEAM_BPS;
    uint256 public constant MAX_BATCH = 256;

    struct Ledger {
        uint256 cumulativeSettled;
        uint256 toBuyback;
        uint256 toRewards;
        uint256 toTeam;
    }

    FeeCollector public immutable collector;
    IAllocationSink public immutable buybackReserve;
    IAllocationSink public immutable rewardDistributor;
    IAllocationSink public immutable teamTreasury;
    uint256 public immutable SETTLEMENT_DELAY;

    uint256 public settlementCount;
    mapping(address asset => Ledger) private _ledgers;

    event SettlementExecuted(
        uint256 indexed settlementId,
        address indexed asset,
        uint256 receiptCount,
        uint256 amount,
        uint256 toBuyback,
        uint256 toRewards,
        uint256 toTeam,
        uint256 dustCarried
    );

    error EmptyBatch();
    error BatchTooLarge(uint256 size);
    error ReleaseMismatch(uint256 expected, uint256 received);
    error UnexpectedNativeSender();
    error ZeroAddress();

    constructor(
        FeeCollector collector_,
        IAllocationSink buybackReserve_,
        IAllocationSink rewardDistributor_,
        IAllocationSink teamTreasury_,
        uint256 settlementDelay_
    ) {
        if (
            address(collector_) == address(0) || address(buybackReserve_) == address(0)
                || address(rewardDistributor_) == address(0) || address(teamTreasury_) == address(0)
        ) revert ZeroAddress();
        // Compile-time constitution check.
        assert(BUYBACK_BPS + REWARDS_BPS + TEAM_BPS == BPS_DENOMINATOR);
        collector = collector_;
        buybackReserve = buybackReserve_;
        rewardDistributor = rewardDistributor_;
        teamTreasury = teamTreasury_;
        SETTLEMENT_DELAY = settlementDelay_;
    }

    receive() external payable {
        if (msg.sender != address(collector)) revert UnexpectedNativeSender();
    }

    /// @notice Settle a batch of Received receipts of a single asset. Permissionless.
    function settle(address asset, bytes32[] calldata keys) external nonReentrant returns (uint256 settlementId) {
        if (keys.length == 0) revert EmptyBatch();
        if (keys.length > MAX_BATCH) revert BatchTooLarge(keys.length);
        settlementId = ++settlementCount;
        uint256 notAfter = block.timestamp >= SETTLEMENT_DELAY ? block.timestamp - SETTLEMENT_DELAY : 0;

        uint256 before = asset.balanceOf(address(this));
        uint256 total = collector.releaseForSettlement(asset, keys, notAfter, settlementId);
        uint256 got = asset.balanceOf(address(this)) - before;
        if (got != total) revert ReleaseMismatch(total, got);

        (uint256 db, uint256 dr, uint256 dt, uint256 dustNow) = _allocate(asset, total);
        emit SettlementExecuted(settlementId, asset, keys.length, total, db, dr, dt, dustNow);

        _push(buybackReserve, asset, db);
        _push(rewardDistributor, asset, dr);
        _push(teamTreasury, asset, dt);
    }

    /// @dev Cumulative-floor allocation. Returns the per-bucket increments and the dust now carried.
    function _allocate(address asset, uint256 total)
        private
        returns (uint256 db, uint256 dr, uint256 dt, uint256 dustNow)
    {
        Ledger storage l = _ledgers[asset];
        uint256 cum = l.cumulativeSettled + total;
        (uint256 tb, uint256 tr, uint256 tt, uint256 d) = splitOf(cum);
        db = tb - l.toBuyback;
        dr = tr - l.toRewards;
        dt = tt - l.toTeam;
        dustNow = d;
        l.cumulativeSettled = cum;
        l.toBuyback = tb;
        l.toRewards = tr;
        l.toTeam = tt;
    }

    /// @notice Pure split of a cumulative amount. buyback + rewards + team + dust == amount.
    function splitOf(uint256 amount)
        public
        pure
        returns (uint256 buyback, uint256 rewards, uint256 team, uint256 remainder)
    {
        buyback = amount * BUYBACK_BPS / BPS_DENOMINATOR;
        rewards = amount * REWARDS_BPS / BPS_DENOMINATOR;
        team = amount * TEAM_BPS / BPS_DENOMINATOR;
        remainder = amount - buyback - rewards - team;
    }

    function ledger(address asset) external view returns (Ledger memory) {
        return _ledgers[asset];
    }

    /// @notice Unallocated dust currently held for `asset` (0..2 base units).
    function dust(address asset) external view returns (uint256) {
        Ledger storage l = _ledgers[asset];
        return l.cumulativeSettled - l.toBuyback - l.toRewards - l.toTeam;
    }

    function _push(IAllocationSink sink, address asset, uint256 amount) private {
        if (amount == 0) return;
        if (asset == Economics.NATIVE) {
            sink.onAllocation{value: amount}(asset, amount);
        } else {
            asset.safeTransfer(address(sink), amount);
            sink.onAllocation(asset, amount);
        }
    }
}
