// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {TickMath} from "../economics/lib/TickMath.sol";

/// @title MockV3OraclePool — TEST ONLY stand-in for a Uniswap v3 pool's ORACLE surface (no swaps, no liquidity).
/// @notice Price history is a list of checkpoints (timestamp, tickCumulative at that time, tick from then on),
///         stored in a ring of `cardinality` slots exactly like v3 `observations`. Tests drive it with
///         `setTick` (a "swap" that moves the price now) and can back-date the first observation.
///         `strictObserve = true` reverts "OLD" like v3 when asked for a time older than the oldest stored
///         observation; `false` silently extrapolates (a non-conforming pool), to prove the consumer does its
///         own history check.
contract MockV3OraclePool {
    struct Checkpoint {
        uint32 ts;
        int56 cum;
        int24 tick;
    }

    address public immutable token0;
    address public immutable token1;
    uint24 public immutable fee;

    Checkpoint[] internal _cps;
    uint16 public cardinality;
    bool public strictObserve = true;

    constructor(address tokenA, address tokenB, uint24 fee_, int24 tick, uint32 firstObservationTs, uint16 cardinality_) {
        (token0, token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        fee = fee_;
        cardinality = cardinality_ == 0 ? 1 : cardinality_;
        _cps.push(Checkpoint(firstObservationTs, 0, tick));
    }

    // ---------------------------------------------------------------- test controls

    /// @notice Move the price to `tick` now (as a swap would). Writes an observation if none exists for now.
    function setTick(int24 tick) external {
        uint32 nowTs = uint32(block.timestamp);
        Checkpoint storage last = _cps[_cps.length - 1];
        if (last.ts == nowTs) {
            last.tick = tick; // v3 writes at most one observation per block
        } else {
            _cps.push(Checkpoint(nowTs, _cumAt(nowTs), tick));
        }
    }

    function setStrictObserve(bool strict) external {
        strictObserve = strict;
    }

    function setCardinality(uint16 c) external {
        cardinality = c == 0 ? 1 : c;
    }

    // ---------------------------------------------------------------- v3 oracle surface

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        int24 t = _cps[_cps.length - 1].tick;
        uint16 idx = uint16((_cps.length - 1) % cardinality);
        return (TickMath.getSqrtRatioAtTick(t), t, idx, cardinality, cardinality, 0, true);
    }

    function observations(uint256 r) external view returns (uint32, int56, uint160, bool) {
        uint256 n = _cps.length;
        if (r >= cardinality) return (0, 0, 0, false);
        if (n <= cardinality) {
            if (r >= n) return (0, 0, 0, false);
            return (_cps[r].ts, _cps[r].cum, 0, true);
        }
        uint256 j = (n - 1) - (((n - 1) % cardinality) + cardinality - r) % cardinality;
        return (_cps[j].ts, _cps[j].cum, 0, true);
    }

    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory cums, uint160[] memory spl) {
        cums = new int56[](secondsAgos.length);
        spl = new uint160[](secondsAgos.length);
        uint32 oldestTs = _cps[_oldest()].ts;
        for (uint256 i = 0; i < secondsAgos.length; ++i) {
            uint32 target = uint32(block.timestamp) - secondsAgos[i];
            if (target < oldestTs) {
                require(!strictObserve, "OLD");
                Checkpoint memory o = _cps[_oldest()];
                cums[i] = o.cum - int56(o.tick) * int56(uint56(oldestTs - target));
            } else {
                cums[i] = _cumAt(target);
            }
        }
    }

    // ---------------------------------------------------------------- internal

    function _oldest() internal view returns (uint256) {
        uint256 n = _cps.length;
        return n > cardinality ? n - cardinality : 0;
    }

    function _cumAt(uint32 t) internal view returns (int56) {
        uint256 i = _cps.length;
        while (i > 0) {
            Checkpoint memory c = _cps[--i];
            if (c.ts <= t) return c.cum + int56(c.tick) * int56(uint56(t - c.ts));
        }
        revert("before first observation");
    }
}

/// @title MockV3OracleFactory — TEST ONLY canonical-pool registry with v3's getPool shape.
contract MockV3OracleFactory {
    mapping(address => mapping(address => mapping(uint24 => address))) public getPool;

    function setPool(address tokenA, address tokenB, uint24 fee, address pool) external {
        getPool[tokenA][tokenB][fee] = pool;
        getPool[tokenB][tokenA][fee] = pool;
    }
}
