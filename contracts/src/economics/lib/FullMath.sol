// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title FullMath (vendored, minimal) — floor(a * b / denominator) with a 512-bit intermediate.
/// @notice VENDORED from Uniswap v3-core `contracts/libraries/FullMath.sol` (licence MIT; algorithm by
///         Remco Bloemen, https://xn--2-umb.com/21/muldiv, MIT). Only `mulDiv` is kept. Changes: pragma
///         0.8.28, whole body `unchecked` (the original relied on 0.7 wrapping arithmetic), the two's
///         complement `-denominator & denominator` written as `(0 - denominator) & denominator`, custom
///         error instead of bare `require`.
library FullMath {
    error MulDivOverflow();

    function mulDiv(uint256 a, uint256 b, uint256 denominator) internal pure returns (uint256 result) {
        unchecked {
            uint256 prod0; // least significant 256 bits of a * b
            uint256 prod1; // most significant 256 bits of a * b
            assembly ("memory-safe") {
                let mm := mulmod(a, b, not(0))
                prod0 := mul(a, b)
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            if (prod1 == 0) {
                if (denominator == 0) revert MulDivOverflow();
                assembly ("memory-safe") {
                    result := div(prod0, denominator)
                }
                return result;
            }
            if (denominator <= prod1) revert MulDivOverflow();

            uint256 remainder;
            assembly ("memory-safe") {
                remainder := mulmod(a, b, denominator)
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }
            uint256 twos = (0 - denominator) & denominator;
            assembly ("memory-safe") {
                denominator := div(denominator, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;
            uint256 inv = (3 * denominator) ^ 2;
            inv *= 2 - denominator * inv; // 2^8
            inv *= 2 - denominator * inv; // 2^16
            inv *= 2 - denominator * inv; // 2^32
            inv *= 2 - denominator * inv; // 2^64
            inv *= 2 - denominator * inv; // 2^128
            inv *= 2 - denominator * inv; // 2^256
            result = prod0 * inv;
        }
    }
}
