// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title OmegaPQKeyCheck
/// @notice Refuses degenerate ML-DSA-65 public keys at the points where a key enters a vault (factory
///         creation, ENROLL_DEVICE, ROTATE_RECOVERY, initiateRecovery). LOCAL PROTOTYPE, unreviewed.
/// @dev Why (red-team finding VR-03, docs/security/redteam-vault.md): FIPS 204 Verify does not validate
///      the public key. If every coefficient of t1 is "small" modulo q (t1 = 0, or t1 = 1023 which is
///      t1 * 2^13 = -1 mod q, or a mix of values close to them), then c * t1 * 2^d no longer hides
///      anything: for t1 = 0 the secret key (rho, K, tr, s1 = 0, s2 = 0, t0 = 0) follows from the
///      public key, so ANYONE can produce valid signatures, including the proof-of-possession signatures
///      the factory and the vault rely on to show that a key is held by someone.
///
///      Rule: decode the 1,536 ten-bit t1 coefficients (pk[32..1952], little-endian bit packing) and
///      require that at least MIN_LARGE of them lie in [64, 959], i.e. |t1 * 2^13 mod± q| >= 64 * 2^13,
///      more than the 2 * gamma2 = 523,776 width of one HighBits interval.
///      An honestly generated key has t1 close to uniform on [0, 1023], so about 1,344 coefficients
///      (87.5%) are large; by Hoeffding, P(an honest key has < 768) < e^-432. The rule therefore never
///      refuses a real key, and refuses every key whose t1 is dominated by small coefficients.
///      This is defense in depth, not a proof that an accepted key is strong: a key owner can always
///      build a key with hidden structure; the check only removes keys anyone can sign for.
library OmegaPQKeyCheck {
    uint256 internal constant PUBKEY_LENGTH = 1952;
    uint256 internal constant MIN_LARGE = 768; // of 1,536 coefficients

    /// @return large number of t1 coefficients in [64, 959]. Caller ensures pk.length == 1952.
    function largeT1Count(bytes calldata pk) internal pure returns (uint256 large) {
        assembly ("memory-safe") {
            let m8 := 0x00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff
            let m16 := 0x0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff
            let m32 := 0x00000000ffffffff00000000ffffffff00000000ffffffff00000000ffffffff
            let m64 := 0x0000000000000000ffffffffffffffff0000000000000000ffffffffffffffff
            let p := add(pk.offset, 32)
            let end := add(pk.offset, 1952)
            for {} lt(p, end) { p := add(p, 20) } {
                // byte-reverse 32 bytes: the low 160 bits are the 20 bytes at p as a little-endian integer
                let w := calldataload(p)
                w := or(and(shr(8, w), m8), shl(8, and(w, m8)))
                w := or(and(shr(16, w), m16), shl(16, and(w, m16)))
                w := or(and(shr(32, w), m32), shl(32, and(w, m32)))
                w := or(and(shr(64, w), m64), shl(64, and(w, m64)))
                w := or(shr(128, w), shl(128, w))
                for { let k := 0 } lt(k, 16) { k := add(k, 1) } {
                    // 64 <= c <= 959  <=>  (c - 64) < 896 (unsigned)
                    large := add(large, lt(sub(and(w, 0x3ff), 64), 896))
                    w := shr(10, w)
                }
            }
        }
    }

    /// @return True iff `pk` has the ML-DSA-65 length and its t1 is not degenerate (see above).
    function isAcceptable(bytes calldata pk) internal pure returns (bool) {
        if (pk.length != PUBKEY_LENGTH) return false;
        return largeT1Count(pk) >= MIN_LARGE;
    }
}
