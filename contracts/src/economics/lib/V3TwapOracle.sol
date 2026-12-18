// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {TickMath} from "./TickMath.sol";
import {FullMath} from "./FullMath.sol";
import {IUniswapV3PoolLike} from "../interfaces/IUniswapV3PoolLike.sol";

/// @title V3TwapOracle — time-weighted mean tick of a Uniswap v3 pool and the quote at that tick.
/// @notice Follows Uniswap v3-periphery `OracleLibrary` (GPL-2.0-or-later): `consult` (mean tick rounded
///         toward negative infinity), `getQuoteAtTick` and `getOldestObservationSecondsAgo`, rewritten for
///         0.8.28 with custom errors. Differences from OracleLibrary, on purpose:
///           - the oldest available observation is checked against the window BEFORE `observe`, and a
///             short history reverts `ObservationHistoryTooShort` (no extrapolation, no fallback), even for
///             a pool whose `observe` would not itself revert;
///           - an observation timestamp in the future is treated as an invalid pool;
///           - the harmonic-mean liquidity is not computed (see the threat model: thin pools).
///         LICENCE NOTE: GPL-2.0-or-later because it adapts OracleLibrary and links TickMath.
library V3TwapOracle {
    error PoolNotInitialized(address pool);
    error ObservationHistoryTooShort(uint32 available, uint32 window);
    error InvalidObservationTimestamp(uint32 observationTimestamp, uint32 nowTs);
    error ZeroWindow();

    /// @notice Seconds between now and the oldest observation the pool still stores.
    function oldestObservationSecondsAgo(IUniswapV3PoolLike pool) internal view returns (uint32) {
        (,, uint16 observationIndex, uint16 observationCardinality,,,) = pool.slot0();
        if (observationCardinality == 0) revert PoolNotInitialized(address(pool));
        (uint32 ts,,, bool initialized) = pool.observations((uint256(observationIndex) + 1) % observationCardinality);
        // The ring buffer has not wrapped yet: the oldest observation is index 0.
        if (!initialized) (ts,,,) = pool.observations(0);
        uint32 nowTs = uint32(block.timestamp);
        if (ts > nowTs) revert InvalidObservationTimestamp(ts, nowTs);
        return nowTs - ts;
    }

    /// @notice Arithmetic mean tick over [now - window, now]. Reverts if the pool's stored history
    ///         (cardinality x observation spacing) does not reach back `window` seconds.
    function meanTick(IUniswapV3PoolLike pool, uint32 window) internal view returns (int24 tick) {
        if (window == 0) revert ZeroWindow();
        uint32 available = oldestObservationSecondsAgo(pool);
        if (available < window) revert ObservationHistoryTooShort(available, window);
        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = window;
        // secondsAgos[1] = 0 (now)
        (int56[] memory tickCumulatives,) = pool.observe(secondsAgos);
        int56 delta = tickCumulatives[1] - tickCumulatives[0];
        int56 w = int56(uint56(window));
        tick = int24(delta / w);
        if (delta < 0 && (delta % w != 0)) tick--; // round toward negative infinity
    }

    /// @notice Amount of `quoteToken` worth `baseAmount` of `baseToken` at `tick` (price token1/token0).
    function quoteAtTick(int24 tick, uint128 baseAmount, address baseToken, address quoteToken)
        internal
        pure
        returns (uint256 quoteAmount)
    {
        return quoteAtSqrtPrice(TickMath.getSqrtRatioAtTick(tick), baseAmount, baseToken, quoteToken);
    }

    /// @notice Amount of `quoteToken` worth `baseAmount` of `baseToken` at sqrt price `sqrtRatioX96` (token1/token0).
    function quoteAtSqrtPrice(uint160 sqrtRatioX96, uint128 baseAmount, address baseToken, address quoteToken)
        internal
        pure
        returns (uint256 quoteAmount)
    {
        if (sqrtRatioX96 <= type(uint128).max) {
            uint256 ratioX192 = uint256(sqrtRatioX96) * sqrtRatioX96;
            quoteAmount = baseToken < quoteToken
                ? FullMath.mulDiv(ratioX192, baseAmount, 1 << 192)
                : FullMath.mulDiv(1 << 192, baseAmount, ratioX192);
        } else {
            uint256 ratioX128 = FullMath.mulDiv(sqrtRatioX96, sqrtRatioX96, 1 << 64);
            quoteAmount = baseToken < quoteToken
                ? FullMath.mulDiv(ratioX128, baseAmount, 1 << 128)
                : FullMath.mulDiv(1 << 128, baseAmount, ratioX128);
        }
    }

    /// @notice TWAP quote: `baseAmount` of `baseToken` expressed in `quoteToken` at the mean tick.
    function twapQuote(IUniswapV3PoolLike pool, uint32 window, uint128 baseAmount, address baseToken, address quoteToken)
        internal
        view
        returns (uint256 quoteAmount, int24 tick)
    {
        tick = meanTick(pool, window);
        quoteAmount = quoteAtTick(tick, baseAmount, baseToken, quoteToken);
    }
}
