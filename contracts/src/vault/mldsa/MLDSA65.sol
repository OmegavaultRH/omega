// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MLDSAKeccak} from "./MLDSAKeccak.sol";
import {MLDSANTT} from "./MLDSANTT.sol";

/// @title MLDSA65
/// @notice FIPS 204 ML-DSA.Verify (Algorithms 3 and 8) for parameter set ML-DSA-65, pure (non-prehash)
///         mode, written in Solidity/Yul for OMEGA. Standard encodings: 1,952-byte public key,
///         3,309-byte signature. OWN IMPLEMENTATION, UNAUDITED: needs independent review.
/// @dev Parameters: q = 8380417, n = 256, (k, l) = (6, 5), eta = 4, tau = 49, gamma1 = 2^19,
///      gamma2 = (q-1)/32, beta = 196, omega = 55, lambda = 192, d = 13.
///
///      Memory: this library uses the fixed region [0x100, MEM_END) for the Keccak state, tables and
///      polynomials (one coefficient per 32-byte word) and raises the free memory pointer to at least
///      MEM_END + buffer. `verify` must therefore be called from an external entry point before any
///      other memory is in use (only `ctx` may already be allocated; it is copied out first). Memory
///      the caller had allocated inside that region is clobbered.
///
///      Arithmetic: the EVM MULMOD opcode reduces exactly modulo q, so no Montgomery/Barrett form is
///      used. Additions are reduced lazily (values stay far below 2^256, bounds noted per step).
///
///      Hashing: SHAKE128/SHAKE256 on a 4-way packed Keccak-f[1600] (MLDSAKeccak). ExpandA runs 3-4
///      SHAKE128 streams per permutation; the sequential SHAKE256 jobs (SampleInBall seed, tr, mu) run
///      in the spare 4th sub-lane of the 3-stream groups ("background" jobs), so most of their
///      permutations cost nothing extra.
///
///      Never reverts on any input (other than running out of gas): malformed inputs return false.
library MLDSA65 {
    uint256 internal constant PK_LEN = 1952;
    uint256 internal constant SIG_LEN = 3309;

    uint256 private constant Q = 8380417;
    uint256 private constant M64 = 0xffffffffffffffff;

    // Fixed memory map. [0x100, 0x10e0) belongs to MLDSAKeccak (KS, KT, RCT, KD, MT); 0x00 is its
    // scratch slot. Byte-swap masks are kept in memory (BM) rather than as PUSH32 literals, which the
    // legacy constant optimizer would turn into CODECOPY sequences.
    uint256 private constant KS = 0x100; // == MLDSAKeccak.KS
    uint256 private constant BM = 0x10e0; // 4 words: byte-swap masks for 8/16/32/64-bit groups
    uint256 private constant HINT = 0x1160; // 6 words: hint bitmask per polynomial
    uint256 private constant CTB = 0x1220; // 4 words: copy of c~, later c~'
    uint256 private constant PADBUF = 0x12a0; // 6 words: final sponge block
    uint256 private constant ZT = 0x1360; // == MLDSANTT.ZT, 1,024 bytes
    uint256 private constant MUW1 = 0x1760; // 832 bytes: mu || w1Encode(w1')
    uint256 private constant SIBBUF = 0x1aa0; // 5 words: first SHAKE256(c~) output block
    uint256 private constant VARS = 0x1b40; // [mp, mpLen, rho lane 0..3 replicated]
    uint256 private constant ZH = 0x2000; // 5 polys: NTT(z)
    uint256 private constant CH = 0xc000; // 1 poly: NTT(c)
    uint256 private constant TMP = 0xe000; // 1 poly: NTT(t1 * 2^d)
    uint256 private constant ACC = 0x10000; // 6 polys: A*z - c*t1*2^d, then w'
    uint256 private constant PKBUF = 0x1c000; // 1,952 bytes (+ slack): public key copy for tr
    uint256 internal constant MEM_END = 0x1c800;

    /// @notice ML-DSA-65 Verify(pk, M, sigma, ctx) in pure mode. Returns false for any malformed input.
    function verify(bytes calldata pk, bytes calldata m, bytes calldata sig, bytes memory ctx)
        internal
        pure
        returns (bool ok)
    {
        if (pk.length != PK_LEN || sig.length != SIG_LEN || ctx.length > 255) return false;
        assembly ("memory-safe") {
            let mpLen := add(66, add(mload(ctx), m.length))
            let mp := mload(0x40) // M-prime buffer: tr (64) || 0x00 || len(ctx) || ctx || M
            if lt(mp, MEM_END) { mp := MEM_END }
            mstore(0x40, add(mp, and(add(mpLen, 0x5f), not(0x1f))))
            // Copy ctx before anything touches the fixed region (ctx may live inside it).
            mstore(add(mp, 0x40), shl(240, mload(ctx))) // 0x00 || len(ctx)
            mcopy(add(mp, 66), add(ctx, 0x20), mload(ctx))
            calldatacopy(add(mp, add(66, mload(ctx))), m.offset, m.length)
            mstore(VARS, mp)
            mstore(add(VARS, 0x20), mpLen)
        }

        _initMasks();
        if (!_decodeHints(sig)) return false;
        if (!_decodeZ(sig)) return false;

        MLDSAKeccak.init();
        MLDSANTT.loadZetas();
        assembly ("memory-safe") {
            calldatacopy(CH, calldatasize(), 0x2000) // zero c
            calldatacopy(ACC, calldatasize(), 0xc000) // zero accumulators
            calldatacopy(PKBUF, pk.offset, 1952)
            calldatacopy(CTB, sig.offset, 48)
        }

        for (uint256 s = 0; s < 5; ++s) {
            MLDSANTT.ntt(ZH + (s << 13));
        }

        // ACC[r] = sum_s A[r][s] o NTT(z[s]) with A from ExpandA(rho); meanwhile, in the spare sub-lane:
        // SHAKE256(c~) first block, tr = H(pk, 64), mu = H(tr || M', 64).
        _expandAz(pk);

        // c = SampleInBall(c~); NTT(c)
        _sampleInBall();
        MLDSANTT.ntt(CH);

        // w'_approx = invNTT(ACC[r] - NTT(c) o NTT(t1[r] * 2^d)); w1' = UseHint(h, w'_approx)
        for (uint256 r = 0; r < 6; ++r) {
            _decodeT1(pk, r);
            MLDSANTT.ntt(TMP);
            _subCT(r);
            MLDSANTT.intt(ACC + (r << 13));
            _useHintEncode(r);
        }

        // c~' = H(mu || w1Encode(w1'), 48) and compare with c~
        _shake256(MUW1, 832);
        _squeeze(CTB, 2, 0);
        assembly ("memory-safe") {
            ok :=
                and(
                    eq(mload(CTB), calldataload(sig.offset)),
                    eq(shr(128, mload(add(CTB, 0x20))), shr(128, calldataload(add(sig.offset, 0x20))))
                )
        }
    }

    /// @dev Byte-swap masks: BM[0] = 0x00ff.., BM[1] = 0x0000ffff.., BM[2] = 32-bit, BM[3] = 64-bit groups.
    function _initMasks() internal pure {
        assembly ("memory-safe") {
            mstore(BM, 0x00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff)
            mstore(add(BM, 0x20), 0x0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff)
            mstore(add(BM, 0x40), 0x00000000ffffffff00000000ffffffff00000000ffffffff00000000ffffffff)
            mstore(add(BM, 0x60), 0x0000000000000000ffffffffffffffff0000000000000000ffffffffffffffff)
        }
    }

    // ------------------------------------------------------------------ decoding

    /// @dev HintBitUnpack (FIPS 204 Algorithm 21) with every malformed-encoding check. Writes HINT.
    function _decodeHints(bytes calldata sig) internal pure returns (bool ok) {
        assembly ("memory-safe") {
            let y := add(sig.offset, 3248) // omega + k = 61 bytes
            ok := 1
            let idx := 0
            for { let i := 0 } lt(i, 6) { i := add(i, 1) } {
                let cnt := byte(0, calldataload(add(y, add(55, i))))
                // counts must be non-decreasing and at most omega
                if or(lt(cnt, idx), gt(cnt, 55)) {
                    ok := 0
                    break
                }
                let h := 0
                let first := idx
                for {} lt(idx, cnt) { idx := add(idx, 1) } {
                    let v := byte(0, calldataload(add(y, idx)))
                    // indices inside one polynomial must be strictly increasing
                    if gt(idx, first) {
                        if iszero(lt(byte(0, calldataload(add(y, sub(idx, 1)))), v)) { ok := 0 }
                    }
                    h := or(h, shl(v, 1))
                }
                mstore(add(HINT, shl(5, i)), h)
            }
            // unused index slots must be zero
            if ok {
                for {} lt(idx, 55) { idx := add(idx, 1) } {
                    if byte(0, calldataload(add(y, idx))) { ok := 0 }
                }
            }
        }
    }

    /// @dev z = BitUnpack(sig[48..3248], gamma1 - 1, gamma1); checks ||z||_inf < gamma1 - beta and stores
    ///      z mod q (lazily, as gamma1 + q - u in (0, 2q)) into ZH.
    function _decodeZ(bytes calldata sig) internal pure returns (bool ok) {
        assembly ("memory-safe") {
            function rev256(w) -> v {
                let m := mload(0x10e0)
                v := or(and(shr(8, w), m), shl(8, and(w, m)))
                m := mload(0x1100)
                v := or(and(shr(16, v), m), shl(16, and(v, m)))
                m := mload(0x1120)
                v := or(and(shr(32, v), m), shl(32, and(v, m)))
                m := mload(0x1140)
                v := or(and(shr(64, v), m), shl(64, and(v, m)))
                v := or(shr(128, v), shl(128, v))
            }
            let bad := 0
            let dst := ZH
            let end := add(sig.offset, 3248)
            for { let p := add(sig.offset, 48) } lt(p, end) { p := add(p, 20) } {
                let w := rev256(calldataload(p)) // low 160 bits = 8 little-endian 20-bit values
                for { let k := 0 } lt(k, 8) { k := add(k, 1) } {
                    let u := and(w, 0xfffff)
                    // |gamma1 - u| < gamma1 - beta  <=>  197 <= u <= 1048379
                    bad := or(bad, iszero(lt(sub(u, 197), 1048183)))
                    mstore(dst, sub(8904705, u)) // gamma1 + q - u
                    w := shr(20, w)
                    dst := add(dst, 0x20)
                }
            }
            ok := iszero(bad)
        }
    }

    /// @dev TMP = t1[r] * 2^d, t1 = SimpleBitUnpack(pk[32 + 320r ..], 10 bits).
    function _decodeT1(bytes calldata pk, uint256 r) internal pure {
        assembly ("memory-safe") {
            function rev256(w) -> v {
                let m := mload(0x10e0)
                v := or(and(shr(8, w), m), shl(8, and(w, m)))
                m := mload(0x1100)
                v := or(and(shr(16, v), m), shl(16, and(v, m)))
                m := mload(0x1120)
                v := or(and(shr(32, v), m), shl(32, and(v, m)))
                m := mload(0x1140)
                v := or(and(shr(64, v), m), shl(64, and(v, m)))
                v := or(shr(128, v), shl(128, v))
            }
            let dst := TMP
            let p := add(pk.offset, add(32, mul(320, r)))
            let end := add(p, 320)
            for {} lt(p, end) { p := add(p, 20) } {
                let w := rev256(calldataload(p)) // 16 little-endian 10-bit values
                for { let k := 0 } lt(k, 16) { k := add(k, 1) } {
                    mstore(dst, shl(13, and(w, 0x3ff)))
                    w := shr(10, w)
                    dst := add(dst, 0x20)
                }
            }
        }
    }

    // ------------------------------------------------------------------ sponge helpers

    /// @dev XORs one 136-byte block from memory `p` into sub-lane `sh / 64` of the Keccak state.
    function _absorb136(uint256 p, uint256 sh) internal pure {
        assembly ("memory-safe") {
            function rev64x4(w) -> v {
                let m := mload(0x10e0)
                v := or(and(shr(8, w), m), shl(8, and(w, m)))
                m := mload(0x1100)
                v := or(and(shr(16, v), m), shl(16, and(v, m)))
                m := mload(0x1120)
                v := or(and(shr(32, v), m), shl(32, and(v, m)))
            }
            let s := KS
            for { let e := add(p, 128) } lt(p, e) { p := add(p, 0x20) } {
                let v := rev64x4(mload(p))
                mstore(s, xor(mload(s), shl(sh, shr(192, v))))
                mstore(add(s, 0x20), xor(mload(add(s, 0x20)), shl(sh, and(shr(128, v), M64))))
                mstore(add(s, 0x40), xor(mload(add(s, 0x40)), shl(sh, and(shr(64, v), M64))))
                mstore(add(s, 0x60), xor(mload(add(s, 0x60)), shl(sh, and(v, M64))))
                s := add(s, 0x80)
            }
            mstore(s, xor(mload(s), shl(sh, shr(192, rev64x4(mload(p))))))
        }
    }

    /// @dev Absorbs SHAKE256 block `b` of the message [p, p + len) into sub-lane `sh / 64`. Returns true
    ///      if it was the final (padded) block.
    function _absorbBlock(uint256 p, uint256 len, uint256 b, uint256 sh) internal pure returns (bool last) {
        unchecked {
            uint256 off = b * 136;
            if (off + 136 <= len) {
                _absorb136(p + off, sh);
                return false;
            }
            assembly ("memory-safe") {
                let rem := sub(len, off)
                calldatacopy(PADBUF, calldatasize(), 0xc0)
                mcopy(PADBUF, add(p, off), rem)
                mstore8(add(PADBUF, rem), 0x1f)
                mstore8(add(PADBUF, 135), or(byte(0, mload(add(PADBUF, 135))), 0x80))
            }
            _absorb136(PADBUF, sh);
            return true;
        }
    }

    /// @dev SHAKE256 over memory [p, p + len) in sub-lane 0: leaves the first output block in KS.
    function _shake256(uint256 p, uint256 len) internal pure {
        assembly ("memory-safe") {
            calldatacopy(KS, calldatasize(), 0x320)
        }
        unchecked {
            for (uint256 b = 0;; ++b) {
                bool last = _absorbBlock(p, len, b, 0);
                MLDSAKeccak.permute();
                if (last) break;
            }
        }
    }

    /// @dev Writes the first 32 * nWords (<= 160) output bytes of sub-lane `sh / 64` to memory `out`.
    function _squeeze(uint256 out, uint256 nWords, uint256 sh) internal pure {
        assembly ("memory-safe") {
            function rev64x4(w) -> v {
                let m := mload(0x10e0)
                v := or(and(shr(8, w), m), shl(8, and(w, m)))
                m := mload(0x1100)
                v := or(and(shr(16, v), m), shl(16, and(v, m)))
                m := mload(0x1120)
                v := or(and(shr(32, v), m), shl(32, and(v, m)))
            }
            let s := KS
            for { let e := add(out, shl(5, nWords)) } lt(out, e) { out := add(out, 0x20) } {
                let w := shl(192, and(shr(sh, mload(s)), M64))
                w := or(w, shl(128, and(shr(sh, mload(add(s, 0x20))), M64)))
                w := or(w, shl(64, and(shr(sh, mload(add(s, 0x40))), M64)))
                w := or(w, and(shr(sh, mload(add(s, 0x60))), M64))
                mstore(out, rev64x4(w))
                s := add(s, 0x80)
            }
        }
    }

    // ------------------------------------------------------------------ background SHAKE256 jobs

    /// @dev Job 0: SHAKE256(c~) (first output block -> SIBBUF), job 1: tr = SHAKE256(pk, 64) -> mp[0..64],
    ///      job 2: mu = SHAKE256(tr || M', 64) -> MUW1[0..64]. All run in sub-lane 3 (shift 192).
    function _bgInput(uint256 job) private pure returns (uint256 p, uint256 len) {
        if (job == 0) return (CTB, 48);
        if (job == 1) return (PKBUF, PK_LEN);
        assembly ("memory-safe") {
            p := mload(VARS)
            len := mload(add(VARS, 0x20))
        }
    }

    /// @dev Absorbs the next block of the current background job (bg = job << 32 | block). Returns true if
    ///      it was the job's final block (the job's output is ready after the next permutation).
    function _bgBefore(uint256 bg) private pure returns (bool) {
        uint256 job = bg >> 32;
        uint256 b = bg & 0xffffffff;
        if (b == 0) {
            assembly ("memory-safe") {
                // fresh sponge in sub-lane 3
                let keep := sub(shl(192, 1), 1)
                for { let s := KS } lt(s, add(KS, 0x320)) { s := add(s, 0x20) } { mstore(s, and(mload(s), keep)) }
            }
        }
        (uint256 p, uint256 len) = _bgInput(job);
        return _absorbBlock(p, len, b, 192);
    }

    /// @dev After the permutation: stores the job output if `last`, and advances the job counter.
    function _bgAfter(uint256 bg, bool last) private pure returns (uint256) {
        unchecked {
            if (!last) return bg + 1;
            uint256 job = bg >> 32;
            if (job == 0) {
                _squeeze(SIBBUF, 5, 192);
            } else if (job == 1) {
                uint256 mp;
                assembly ("memory-safe") {
                    mp := mload(VARS)
                }
                _squeeze(mp, 2, 192);
            } else {
                _squeeze(MUW1, 2, 192);
            }
            return (job + 1) << 32;
        }
    }

    // ------------------------------------------------------------------ SampleInBall

    /// @dev SampleInBall(c~) (FIPS 204 Algorithm 29) into CH as {0, 1, q - 1}. Reads the stream from
    ///      SIBBUF; in the (rare) case more than 136 bytes are needed, it recomputes SHAKE256(c~) in
    ///      sub-lane 0 and squeezes further blocks.
    function _sampleInBall() internal pure {
        uint256 signs;
        assembly ("memory-safe") {
            // first 8 bytes, little-endian
            let w := shr(192, mload(SIBBUF))
            for { let k := 0 } lt(k, 8) { k := add(k, 1) } { signs := or(signs, shl(shl(3, k), and(shr(shl(3, sub(7, k)), w), 0xff))) }
        }
        unchecked {
            uint256 pos = 8;
            uint256 blocks = 0; // extra output blocks generated in KS
            for (uint256 i = 207; i < 256; ++i) {
                uint256 j = 0;
                while (true) {
                    if (pos == 136) {
                        if (blocks == 0) _shake256(CTB, 48);
                        MLDSAKeccak.permute();
                        ++blocks;
                        pos = 0;
                    }
                    if (blocks == 0) {
                        assembly ("memory-safe") {
                            j := byte(0, mload(add(SIBBUF, pos)))
                        }
                    } else {
                        assembly ("memory-safe") {
                            j := and(shr(shl(3, and(pos, 7)), mload(add(KS, shl(5, shr(3, pos))))), 0xff)
                        }
                    }
                    ++pos;
                    if (j <= i) break;
                }
                assembly ("memory-safe") {
                    let pj := add(CH, shl(5, j))
                    mstore(add(CH, shl(5, i)), mload(pj))
                    switch and(shr(sub(i, 207), signs), 1)
                    case 0 { mstore(pj, 1) }
                    default { mstore(pj, 8380416) }
                }
            }
        }
    }

    // ------------------------------------------------------------------ ExpandA (packed SHAKE128)

    /// @dev For each (r, s): A[r][s] = RejNTTPoly(rho || s || r) (FIPS 204 Algorithms 30, 32), consumed
    ///      on the fly: ACC[r] += A[r][s] * ZH[s] (plain products, < 5 * 10q^2 < 2^52; reduced in the
    ///      inverse NTT). Stream idx = 5r + s. Groups 0-3 run 4 streams; groups 4-8 run 3 (the last one
    ///      2) and host the background SHAKE256 jobs in sub-lane 3.
    function _expandAz(bytes calldata pk) internal pure {
        assembly ("memory-safe") {
            let w := calldataload(pk.offset) // rho as 4 little-endian lanes, replicated to 4 sub-lanes
            let m := mload(BM)
            w := or(and(shr(8, w), m), shl(8, and(w, m)))
            m := mload(add(BM, 0x20))
            w := or(and(shr(16, w), m), shl(16, and(w, m)))
            m := mload(add(BM, 0x40))
            w := or(and(shr(32, w), m), shl(32, and(w, m)))
            let rep := 0x0000000000000001000000000000000100000000000000010000000000000001
            mstore(add(VARS, 0x40), mul(shr(192, w), rep))
            mstore(add(VARS, 0x60), mul(and(shr(128, w), M64), rep))
            mstore(add(VARS, 0x80), mul(and(shr(64, w), M64), rep))
            mstore(add(VARS, 0xa0), mul(and(w, M64), rep))
        }
        unchecked {
            uint256 bg = 0; // background job state: job << 32 | block
            for (uint256 gi = 0; gi < 9; ++gi) {
                uint256 first = gi < 4 ? gi * 4 : 16 + (gi - 4) * 3;
                uint256 n = gi < 4 ? 4 : (gi == 8 ? 2 : 3);
                _initGroup(first, n);
                uint256 counts = 0; // 4 x 16-bit coefficient counters
                while (true) {
                    bool useBg = n < 4 && (bg >> 32) < 3;
                    bool last = false;
                    if (useBg) last = _bgBefore(bg);
                    MLDSAKeccak.permute();
                    if (useBg) bg = _bgAfter(bg, last);
                    bool done;
                    (counts, done) = _rejBlock(first, n, counts);
                    if (done) break;
                }
            }
            // Finish background jobs that did not fit (long messages only).
            while ((bg >> 32) < 3) {
                bool last = _bgBefore(bg);
                MLDSAKeccak.permute();
                bg = _bgAfter(bg, last);
            }
        }
    }

    /// @dev Initializes sub-lanes 0..n-1 for streams first..first+n-1 (absorbing rho || s || r and the
    ///      SHAKE128 padding); sub-lane 3 is preserved when n < 4 (background job state).
    function _initGroup(uint256 first, uint256 n) private pure {
        assembly ("memory-safe") {
            let keep := 0
            if lt(n, 4) { keep := shl(192, M64) }
            let put := not(keep)
            mstore(KS, or(and(mload(KS), keep), and(mload(add(VARS, 0x40)), put)))
            mstore(add(KS, 0x20), or(and(mload(add(KS, 0x20)), keep), and(mload(add(VARS, 0x60)), put)))
            mstore(add(KS, 0x40), or(and(mload(add(KS, 0x40)), keep), and(mload(add(VARS, 0x80)), put)))
            mstore(add(KS, 0x60), or(and(mload(add(KS, 0x60)), keep), and(mload(add(VARS, 0xa0)), put)))
            let l4 := 0
            for { let i := 0 } lt(i, n) { i := add(i, 1) } {
                let idx := add(first, i)
                // bytes 32, 33, 34 of the stream input: s, r, SHAKE padding 0x1F
                l4 := or(l4, shl(shl(6, i), or(or(mod(idx, 5), shl(8, div(idx, 5))), 0x1f0000)))
            }
            mstore(add(KS, 0x80), or(and(mload(add(KS, 0x80)), keep), l4))
            for { let s := add(KS, 0xa0) } lt(s, add(KS, 0x320)) { s := add(s, 0x20) } { mstore(s, and(mload(s), keep)) }
            // lane 20, bit 63: final padding bit of the 168-byte rate
            mstore(
                add(KS, 0x280),
                or(mload(add(KS, 0x280)), and(0x8000000000000000800000000000000080000000000000008000000000000000, put))
            )
        }
    }

    /// @dev Consumes one 168-byte output block of each active stream (RejNTTPoly: 3 bytes -> 23-bit
    ///      candidate, accepted iff < q) and multiply-accumulates accepted coefficients into ACC.
    function _rejBlock(uint256 first, uint256 n, uint256 counts) internal pure returns (uint256, bool done) {
        assembly ("memory-safe") {
            done := 1
            for { let i := 0 } lt(i, n) { i := add(i, 1) } {
                let j := and(shr(shl(4, i), counts), 0xffff)
                if lt(j, 256) {
                    let idx := add(first, i)
                    let accBase := add(ACC, shl(13, div(idx, 5)))
                    let pa := add(accBase, shl(5, j))
                    let dz := sub(add(ZH, shl(13, mod(idx, 5))), accBase) // ZH[s][j] = mload(pa + dz)
                    let end := add(accBase, 0x2000)
                    let sh := shl(6, i)
                    for { let t := KS } lt(t, add(KS, 0x2a0)) { t := add(t, 0x60) } {
                        // 3 lanes = 24 stream bytes = 8 candidates (bits above 192 are ignored)
                        let w :=
                            or(
                                or(and(shr(sh, mload(t)), M64), shl(64, and(shr(sh, mload(add(t, 0x20))), M64))),
                                shl(128, shr(sh, mload(add(t, 0x40))))
                            )
                        switch lt(add(pa, 0xe0), end)
                        case 1 {
                            let a := and(w, 0x7fffff)
                            if lt(a, Q) {
                                mstore(pa, add(mload(pa), mul(a, mload(add(pa, dz)))))
                                pa := add(pa, 0x20)
                            }
                            a := and(shr(24, w), 0x7fffff)
                            if lt(a, Q) {
                                mstore(pa, add(mload(pa), mul(a, mload(add(pa, dz)))))
                                pa := add(pa, 0x20)
                            }
                            a := and(shr(48, w), 0x7fffff)
                            if lt(a, Q) {
                                mstore(pa, add(mload(pa), mul(a, mload(add(pa, dz)))))
                                pa := add(pa, 0x20)
                            }
                            a := and(shr(72, w), 0x7fffff)
                            if lt(a, Q) {
                                mstore(pa, add(mload(pa), mul(a, mload(add(pa, dz)))))
                                pa := add(pa, 0x20)
                            }
                            a := and(shr(96, w), 0x7fffff)
                            if lt(a, Q) {
                                mstore(pa, add(mload(pa), mul(a, mload(add(pa, dz)))))
                                pa := add(pa, 0x20)
                            }
                            a := and(shr(120, w), 0x7fffff)
                            if lt(a, Q) {
                                mstore(pa, add(mload(pa), mul(a, mload(add(pa, dz)))))
                                pa := add(pa, 0x20)
                            }
                            a := and(shr(144, w), 0x7fffff)
                            if lt(a, Q) {
                                mstore(pa, add(mload(pa), mul(a, mload(add(pa, dz)))))
                                pa := add(pa, 0x20)
                            }
                            a := and(shr(168, w), 0x7fffff)
                            if lt(a, Q) {
                                mstore(pa, add(mload(pa), mul(a, mload(add(pa, dz)))))
                                pa := add(pa, 0x20)
                            }
                        }
                        default {
                            for { let k := 0 } lt(k, 8) { k := add(k, 1) } {
                                let a := and(w, 0x7fffff)
                                if and(lt(a, Q), lt(pa, end)) {
                                    mstore(pa, add(mload(pa), mul(a, mload(add(pa, dz)))))
                                    pa := add(pa, 0x20)
                                }
                                w := shr(24, w)
                            }
                        }
                    }
                    j := shr(5, sub(pa, accBase))
                    counts := or(and(counts, not(shl(shl(4, i), 0xffff))), shl(shl(4, i), j))
                    if lt(j, 256) { done := 0 }
                }
            }
        }
        return (counts, done);
    }

    // ------------------------------------------------------------------ products and hints

    /// @dev ACC[r] += q - NTT(c) o TMP (ACC[r] < 2^52 afterwards).
    function _subCT(uint256 r) internal pure {
        assembly ("memory-safe") {
            let pa := add(ACC, shl(13, r))
            let d := sub(TMP, CH)
            for { let pcp := CH } lt(pcp, TMP) { pcp := add(pcp, 0x20) } {
                mstore(pa, add(mload(pa), sub(Q, mulmod(mload(pcp), mload(add(pcp, d)), Q))))
                pa := add(pa, 0x20)
            }
        }
    }

    /// @dev w = 256^-1 * ACC[r] mod q, w1' = UseHint(h[r], w) (Algorithms 36, 40 with gamma2 = (q-1)/32),
    ///      w1Encode into MUW1 + 64 + 128r (4-bit values, little-endian nibbles).
    function _useHintEncode(uint256 r) internal pure {
        assembly ("memory-safe") {
            function rev256(w) -> v {
                let m := mload(0x10e0)
                v := or(and(shr(8, w), m), shl(8, and(w, m)))
                m := mload(0x1100)
                v := or(and(shr(16, v), m), shl(16, and(v, m)))
                m := mload(0x1120)
                v := or(and(shr(32, v), m), shl(32, and(v, m)))
                m := mload(0x1140)
                v := or(and(shr(64, v), m), shl(64, and(v, m)))
                v := or(shr(128, v), shl(128, v))
            }
            let h := mload(add(HINT, shl(5, r)))
            let src := add(ACC, shl(13, r))
            let out := add(add(MUW1, 64), shl(7, r))
            let j := 0
            for { let wi := 0 } lt(wi, 4) { wi := add(wi, 1) } {
                let acc := 0
                for { let k := 0 } lt(k, 256) { k := add(k, 4) } {
                    let rp := mulmod(mload(src), 8347681, Q) // 8347681 = 256^-1 mod q
                    let r1 := div(add(rp, 261887), 523776) // HighBits, in 0..16 (16 wraps to 0)
                    if and(shr(j, h), 1) {
                        // LowBits r0 > 0  <=>  1 <= (rp mod 2*gamma2) <= gamma2
                        switch lt(sub(mod(rp, 523776), 1), 261888)
                        case 1 { r1 := add(r1, 1) }
                        default { r1 := add(r1, 15) }
                    }
                    acc := or(acc, shl(k, and(r1, 15)))
                    src := add(src, 0x20)
                    j := add(j, 1)
                }
                mstore(out, rev256(acc))
                out := add(out, 0x20)
            }
        }
    }
}
