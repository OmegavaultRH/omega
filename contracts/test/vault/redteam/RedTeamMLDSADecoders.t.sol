// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MLDSA65Harness_TESTONLY} from "../MLDSA65Verifier.t.sol";

/// @notice RED TEAM. Differential fuzz of the verifier's two strict decoders against straight-line
///         reference implementations written from FIPS 204:
///         - HintBitUnpack (Algorithm 21) incl. every malformed-encoding rule (counts non-decreasing and
///           <= omega = 55, indices strictly increasing inside a polynomial, zero padding);
///         - the z range check ||z||_inf < gamma1 - beta (gamma1 = 2^19, beta = 196) on the 20-bit packing.
///         Inputs are structured so that both the valid and every invalid branch are hit often.
contract RedTeamMLDSADecodersTest is Test {
    MLDSA65Harness_TESTONLY internal h;

    function setUp() public {
        h = new MLDSA65Harness_TESTONLY();
    }

    // ------------------------------------------------------------------ hints

    function _refHints(bytes memory sig) internal pure returns (bool) {
        uint256 y = 3248;
        uint256 idx = 0;
        for (uint256 i = 0; i < 6; i++) {
            uint256 c = uint8(sig[y + 55 + i]);
            if (c < idx || c > 55) return false;
            uint256 first = idx;
            while (idx < c) {
                if (idx > first && uint8(sig[y + idx - 1]) >= uint8(sig[y + idx])) return false;
                idx++;
            }
        }
        for (uint256 i = idx; i < 55; i++) {
            if (sig[y + i] != 0) return false;
        }
        return true;
    }

    function _rnd(bytes32 seed, uint256 i) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(seed, i)));
    }

    /// Builds a mostly-valid hint section, then applies 0-2 random corruptions.
    function _hintSection(bytes32 seed) internal pure returns (bytes memory sig) {
        sig = new bytes(3309);
        uint256 k = 0;
        uint256 total = _rnd(seed, 0) % 56;
        uint256[6] memory counts;
        // split `total` indices over 6 polynomials
        uint256 left = total;
        for (uint256 i = 0; i < 6; i++) {
            uint256 n = i == 5 ? left : _rnd(seed, 1 + i) % (left + 1);
            left -= n;
            // n strictly increasing indices in [0, 255]
            uint256 prev = 0;
            for (uint256 j = 0; j < n; j++) {
                uint256 minV = j == 0 ? 0 : prev + 1;
                uint256 maxV = 255 - (n - 1 - j);
                uint256 v = minV + (_rnd(seed, 100 + k) % (maxV - minV + 1));
                sig[3248 + k] = bytes1(uint8(v));
                prev = v;
                k++;
            }
            counts[i] = k;
            sig[3248 + 55 + i] = bytes1(uint8(k));
        }
        uint256 mode = _rnd(seed, 999) % 8;
        if (mode == 1) sig[3248 + (_rnd(seed, 7) % 55)] = bytes1(uint8(_rnd(seed, 8))); // random index/padding byte
        if (mode == 2) sig[3248 + 55 + (_rnd(seed, 9) % 6)] = bytes1(uint8(_rnd(seed, 10) % 60)); // random count
        if (mode == 3 && k > 1) sig[3248 + k - 1] = sig[3248 + k - 2]; // duplicate (may span polys)
        if (mode == 4 && k < 55) sig[3248 + 54] = 0x01; // padding
        if (mode == 5) sig[3248 + 60] = bytes1(uint8(56)); // count > omega
        if (mode == 6) {
            for (uint256 i = 0; i < 61; i++) {
                sig[3248 + i] = bytes1(uint8(_rnd(seed, 2000 + i)));
            }
        }
    }

    /// forge-config: default.fuzz.runs = 5000
    function testFuzz_hintDecoderMatchesFips204Reference(bytes32 seed) public view {
        bytes memory sig = _hintSection(seed);
        assertEq(h.hintsOk(sig), _refHints(sig));
    }

    /// The generator really hits both branches (otherwise the fuzz above would prove little).
    function test_hintGeneratorCoversBothBranches() public view {
        uint256 valid;
        for (uint256 i; i < 400; i++) {
            bytes memory sig = _hintSection(bytes32(i));
            bool r = _refHints(sig);
            assertEq(h.hintsOk(sig), r);
            if (r) valid++;
        }
        assertGt(valid, 100);
        assertLt(valid, 350);
    }

    // ------------------------------------------------------------------ z

    function _refZ(bytes memory sig) internal pure returns (bool) {
        for (uint256 c = 0; c < 1280; c++) {
            uint256 bit = c * 20;
            uint256 o = 48 + bit / 8;
            uint256 w = uint256(uint8(sig[o])) | (uint256(uint8(sig[o + 1])) << 8) | (uint256(uint8(sig[o + 2])) << 16);
            uint256 u = (w >> (bit % 8)) & 0xfffff;
            // z = gamma1 - u; need |z| < gamma1 - beta = 524092
            int256 z = int256(524288) - int256(u);
            if (z >= 524092 || z <= -524092) return false;
        }
        return true;
    }

    /// forge-config: default.fuzz.runs = 2000
    function testFuzz_zDecoderMatchesFips204Reference(bytes32 seed, uint16 pos, uint8 edge) public view {
        bytes memory sig = new bytes(3309);
        // all coefficients u in-range (u = 524288 -> z = 0), then plant one edge value at a random position
        for (uint256 c = 0; c < 1280; c++) {
            _putU(sig, c, 197 + (_rnd(seed, c) % (1048379 - 197 + 1)));
        }
        uint256[8] memory edges = [uint256(196), 197, 1048379, 1048380, 0, 1048575, 524288, 524287];
        _putU(sig, uint256(pos) % 1280, edges[edge % 8]);
        assertEq(h.zOk(sig), _refZ(sig));
    }

    function _putU(bytes memory sig, uint256 c, uint256 u) internal pure {
        uint256 bit = c * 20;
        for (uint256 b = 0; b < 20; b++) {
            uint256 at = bit + b;
            uint256 o = 48 + at / 8;
            uint8 mask = uint8(1 << (at % 8));
            if ((u >> b) & 1 == 1) sig[o] = bytes1(uint8(sig[o]) | mask);
            else sig[o] = bytes1(uint8(sig[o]) & ~mask);
        }
    }
}
