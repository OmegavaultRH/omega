// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {MLDSA65Verifier} from "../../src/vault/MLDSA65Verifier.sol";
import {IPQVerifier} from "../../src/vault/IPQVerifier.sol";
import {MLDSA65} from "../../src/vault/mldsa/MLDSA65.sol";
import {MLDSAKeccak} from "../../src/vault/mldsa/MLDSAKeccak.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {OmegaVaultTypes as T} from "../../src/vault/OmegaVaultTypes.sol";

/// @notice TEST ONLY. Exposes library internals (FIPS 204 verify with arbitrary ctx, the SHAKE sponge,
///         hint / z decoders) so they can be checked against NIST ACVP and hashlib vectors.
contract MLDSA65Harness_TESTONLY {
    uint256 internal constant M64 = 0xffffffffffffffff;

    function verifyWithContext(bytes calldata pk, bytes calldata m, bytes calldata sig, bytes calldata ctx)
        external
        pure
        returns (bool)
    {
        return MLDSA65.verify(pk, m, sig, ctx);
    }

    function _reserve() internal pure {
        assembly {
            mstore(0x40, 0x1c800) // MLDSA65.MEM_END
        }
    }

    /// @dev Production SHAKE256 path (sub-lane 0): first 128 output bytes.
    function shake256Prod(bytes calldata data) external pure returns (bytes memory out) {
        _reserve();
        MLDSAKeccak.init();
        MLDSA65._initMasks();
        bytes memory d = data;
        uint256 p;
        assembly {
            p := add(d, 0x20)
        }
        MLDSA65._shake256(p, data.length);
        out = new bytes(128);
        uint256 o;
        assembly {
            o := add(out, 0x20)
        }
        MLDSA65._squeeze(o, 4, 0);
    }

    /// @dev Generic SHAKE (rate 136 or 168) on the 4-way permutation, run in sub-lane `lane` while the
    ///      other three sub-lanes hold pseudo-random noise (checks that the instances never mix).
    function shakeLane(bytes calldata data, uint256 rate, uint256 outLen, uint256 lane, uint256 noise)
        external
        pure
        returns (bytes memory out)
    {
        _reserve();
        MLDSAKeccak.init();
        uint256 sh = lane * 64;
        uint256 ks = MLDSAKeccak.KS;
        for (uint256 i = 0; i < 25; i++) {
            uint256 v = uint256(keccak256(abi.encode(noise, i))) & ~(M64 << sh);
            assembly {
                mstore(add(ks, shl(5, i)), v)
            }
        }
        uint256 padded = (data.length / rate + 1) * rate;
        bytes memory p = new bytes(padded);
        for (uint256 i = 0; i < data.length; i++) {
            p[i] = data[i];
        }
        p[data.length] = bytes1(uint8(p[data.length]) ^ 0x1f);
        p[padded - 1] = bytes1(uint8(p[padded - 1]) ^ 0x80);
        for (uint256 off = 0; off < padded; off += rate) {
            for (uint256 k = 0; k < rate / 8; k++) {
                uint256 v = 0;
                for (uint256 b = 0; b < 8; b++) {
                    v |= uint256(uint8(p[off + 8 * k + b])) << (8 * b);
                }
                assembly {
                    let a := add(ks, shl(5, k))
                    mstore(a, xor(mload(a), shl(sh, v)))
                }
            }
            MLDSAKeccak.permute();
        }
        out = new bytes(outLen);
        uint256 n = 0;
        while (true) {
            for (uint256 k = 0; k < rate / 8; k++) {
                uint256 v;
                assembly {
                    v := and(shr(sh, mload(add(ks, shl(5, k)))), M64)
                }
                for (uint256 b = 0; b < 8; b++) {
                    if (n == outLen) return out;
                    out[n++] = bytes1(uint8(v >> (8 * b)));
                }
            }
            MLDSAKeccak.permute();
        }
    }

    /// @dev HintBitUnpack validity only (FIPS 204 Algorithm 21).
    function hintsOk(bytes calldata sig) external pure returns (bool) {
        _reserve();
        return MLDSA65._decodeHints(sig);
    }

    /// @dev ||z||_inf < gamma1 - beta check only.
    function zOk(bytes calldata sig) external pure returns (bool) {
        _reserve();
        MLDSA65._initMasks();
        return MLDSA65._decodeZ(sig);
    }
}

abstract contract MLDSAVectors is Test {
    // Field order = alphabetical JSON keys (vm.parseJson decodes objects in key order).
    struct NobleVec {
        bytes ctx;
        bool expected;
        string id;
        bytes msg;
        string note;
        bytes pk;
        bytes sig;
    }

    struct NobleKey {
        bytes detSig;
        bytes msg;
        bytes pk;
        bytes seed;
    }

    struct AcvpVec {
        bytes context;
        bytes message;
        bytes pk;
        string reason;
        bytes signature;
        uint256 tcId;
        bool testPassed;
    }

    struct ShakeVec {
        bytes msg;
        bytes shake128;
        bytes shake256;
    }

    function _path(string memory f) internal view returns (string memory) {
        return string.concat(vm.projectRoot(), "/test/vault/vectors/", f);
    }

    function _noble() internal view returns (NobleVec[] memory) {
        return abi.decode(
            vm.parseJsonTypeArray(
                vm.readFile(_path("mldsa65-noble.json")),
                ".vectors",
                "NobleVec(bytes ctx,bool expected,string id,bytes msg,string note,bytes pk,bytes sig)"
            ),
            (NobleVec[])
        );
    }

    function _nobleKeys() internal view returns (NobleKey[] memory) {
        return abi.decode(
            vm.parseJsonTypeArray(
                vm.readFile(_path("mldsa65-noble.json")), ".keys", "NobleKey(bytes detSig,bytes msg,bytes pk,bytes seed)"
            ),
            (NobleKey[])
        );
    }

    function _acvp() internal view returns (AcvpVec[] memory) {
        return abi.decode(
            vm.parseJsonTypeArray(
                vm.readFile(_path("mldsa65-acvp-pure.json")),
                ".tests",
                "AcvpVec(bytes context,bytes message,bytes pk,string reason,bytes signature,uint256 tcId,bool testPassed)"
            ),
            (AcvpVec[])
        );
    }

    function _valid0() internal view returns (bytes memory pk, bytes memory m, bytes memory sig) {
        NobleVec memory v = _noble()[0];
        require(v.expected, "vector 0 must be valid");
        return (v.pk, v.msg, v.sig);
    }
}

contract MLDSA65VerifierTest is MLDSAVectors {
    MLDSA65Verifier internal v;
    MLDSA65Harness_TESTONLY internal h;
    bytes internal constant OMEGA_CTX = "OMEGA/PQVAULT/v1";

    function setUp() public {
        v = new MLDSA65Verifier();
        h = new MLDSA65Harness_TESTONLY();
    }

    // ------------------------------------------------------------------ interface / constants

    function test_constantsAndInterface() public view {
        assertEq(v.PUBKEY_LENGTH(), 1952);
        assertEq(v.SIGNATURE_LENGTH(), 3309);
        assertEq(v.MAX_MESSAGE_LENGTH(), 1024);
        assertEq(v.PARAMETER_SET(), 65);
        assertEq(v.CONTEXT(), OMEGA_CTX);
        assertEq(IPQVerifier.verify.selector, MLDSA65Verifier.verify.selector);
        assertEq(IPQVerifier.verify.selector, bytes4(0xde8f50a1)); // same selector as the Stylus program
    }

    function test_runtimeSizeBelowEip170() public view {
        uint256 size = address(v).code.length;
        console.log("MLDSA65Verifier runtime bytes", size);
        assertLe(size, 24_576);
    }

    // ------------------------------------------------------------------ cross-implementation vectors

    /// @notice All 29 @noble/post-quantum vectors (5 valid, 24 negative) through the production entry.
    function test_nobleVectors_all29() public view {
        NobleVec[] memory vs = _noble();
        assertEq(vs.length, 29);
        uint256 valid;
        uint256 invalid;
        for (uint256 i = 0; i < vs.length; i++) {
            bool got = v.verify(vs[i].pk, vs[i].msg, vs[i].sig);
            assertEq(got, vs[i].expected, vs[i].id);
            if (vs[i].expected) valid++;
            else invalid++;
            // FIPS 204 view (no OMEGA message bound): identical except the 1025-byte message vector.
            if (keccak256(vs[i].ctx) == keccak256(OMEGA_CTX)) {
                bool fips = h.verifyWithContext(vs[i].pk, vs[i].msg, vs[i].sig, vs[i].ctx);
                bool tooLong = keccak256(bytes(vs[i].id)) == keccak256("neg-msg-too-long");
                assertEq(fips, vs[i].expected || tooLong, vs[i].id);
            }
        }
        assertEq(valid, 5);
        assertEq(invalid, 24);
    }

    /// @notice Deterministic signatures that fips204 (Rust) reproduced byte for byte.
    function test_nobleDeterministicKeys_verify() public view {
        NobleKey[] memory ks = _nobleKeys();
        assertEq(ks.length, 4);
        for (uint256 i = 0; i < ks.length; i++) {
            assertTrue(v.verify(ks[i].pk, ks[i].msg, ks[i].detSig));
            assertFalse(v.verify(ks[(i + 1) % 4].pk, ks[i].msg, ks[i].detSig));
        }
    }

    /// @notice NIST ACVP ML-DSA-65 sigVer, external interface, pure mode (15 cases, arbitrary ctx).
    function test_acvpSigVer_mldsa65_pure_all15() public view {
        AcvpVec[] memory ts = _acvp();
        assertEq(ts.length, 15);
        uint256 pass;
        uint256 fail;
        for (uint256 i = 0; i < ts.length; i++) {
            bool got = h.verifyWithContext(ts[i].pk, ts[i].message, ts[i].signature, ts[i].context);
            assertEq(got, ts[i].testPassed, string.concat("ACVP tcId ", vm.toString(ts[i].tcId), " ", ts[i].reason));
            if (ts[i].testPassed) pass++;
            else fail++;
        }
        assertEq(pass, 3);
        assertEq(fail, 12);
    }

    /// @notice ACVP signatures use other contexts: the OMEGA entry point must reject every one.
    function test_acvpVectors_rejectedUnderOmegaContext() public view {
        AcvpVec[] memory ts = _acvp();
        for (uint256 i = 0; i < ts.length; i++) {
            assertFalse(v.verify(ts[i].pk, ts[i].message, ts[i].signature));
            if (ts[i].message.length <= 1024) {
                assertFalse(h.verifyWithContext(ts[i].pk, ts[i].message, ts[i].signature, OMEGA_CTX));
            }
        }
    }

    function test_contextLongerThan255_rejected() public view {
        (bytes memory pk, bytes memory m, bytes memory sig) = _valid0();
        assertTrue(h.verifyWithContext(pk, m, sig, OMEGA_CTX));
        assertFalse(h.verifyWithContext(pk, m, sig, new bytes(256)));
    }

    // ------------------------------------------------------------------ SHAKE (FIPS 202) known answers

    function test_shake_knownAnswers_hashlib() public view {
        ShakeVec[] memory s =
            abi.decode(
            vm.parseJsonTypeArray(
                vm.readFile(_path("shake.json")), ".vectors", "ShakeVec(bytes msg,bytes shake128,bytes shake256)"
            ),
            (ShakeVec[])
        );
        assertEq(s.length, 26);
        for (uint256 i = 0; i < s.length; i++) {
            uint256 lane = i % 4;
            assertEq(h.shakeLane(s[i].msg, 168, 400, lane, i + 1), s[i].shake128, "shake128");
            assertEq(h.shakeLane(s[i].msg, 136, 400, (lane + 1) % 4, i + 7), s[i].shake256, "shake256");
            assertEq(h.shake256Prod(s[i].msg), _prefix(s[i].shake256, 128), "shake256 production path");
        }
    }

    function _prefix(bytes memory b, uint256 n) internal pure returns (bytes memory out) {
        out = new bytes(n);
        for (uint256 i = 0; i < n; i++) {
            out[i] = b[i];
        }
    }

    // ------------------------------------------------------------------ malformed inputs

    function test_wrongLengths_returnFalse() public view {
        (bytes memory pk, bytes memory m, bytes memory sig) = _valid0();
        assertTrue(v.verify(pk, m, sig));
        assertFalse(v.verify(_resize(pk, 1951), m, sig));
        assertFalse(v.verify(_resize(pk, 1953), m, sig));
        assertFalse(v.verify(new bytes(0), m, sig));
        assertFalse(v.verify(pk, m, _resize(sig, 3308)));
        assertFalse(v.verify(pk, m, _resize(sig, 3310)));
        assertFalse(v.verify(pk, m, new bytes(0)));
        assertFalse(v.verify(pk, new bytes(1025), sig));
        assertFalse(v.verify(new bytes(0), new bytes(0), new bytes(0)));
        assertFalse(v.verify(new bytes(1952), m, new bytes(3309))); // all-zero key and signature
    }

    function _resize(bytes memory b, uint256 n) internal pure returns (bytes memory out) {
        out = new bytes(n);
        for (uint256 i = 0; i < n && i < b.length; i++) {
            out[i] = b[i];
        }
    }

    /// @dev Hint section: y = sig[3248..3309]; y[0..55) indices, y[55 + i] = cumulative count after poly i.
    function _hintLayout(bytes memory sig) internal pure returns (uint8[6] memory cnt) {
        for (uint256 i = 0; i < 6; i++) {
            cnt[i] = uint8(sig[3248 + 55 + i]);
        }
    }

    function test_hints_strictDecoding() public view {
        (bytes memory pk, bytes memory m, bytes memory sig) = _valid0();
        assertTrue(h.hintsOk(sig));
        uint8[6] memory cnt = _hintLayout(sig);
        uint256 total = cnt[5];
        assertGt(total, 1, "fixture needs hints");
        assertLt(total, 55, "fixture needs free hint slots");

        // (a) count above omega
        bytes memory s = bytes.concat(sig);
        s[3248 + 55 + 5] = bytes1(uint8(56));
        _rejectHint(pk, m, s, "count > omega");
        // (b) counts decreasing
        s = bytes.concat(sig);
        uint256 p = 0;
        while (cnt[p] == 0) p++; // first poly with a hint
        if (p < 5) {
            s[3248 + 55 + p + 1] = bytes1(cnt[p] - 1);
            _rejectHint(pk, m, s, "decreasing counts");
        }
        // (c) duplicate index inside one polynomial, (d) decreasing indices
        for (uint256 i = 0; i < 6; i++) {
            uint256 lo = i == 0 ? 0 : cnt[i - 1];
            if (cnt[i] - lo >= 2) {
                s = bytes.concat(sig);
                s[3248 + lo + 1] = s[3248 + lo];
                _rejectHint(pk, m, s, "duplicate index");
                s = bytes.concat(sig);
                (s[3248 + lo], s[3248 + lo + 1]) = (s[3248 + lo + 1], s[3248 + lo]);
                _rejectHint(pk, m, s, "decreasing indices");
                break;
            }
        }
        // (e) non-zero padding after the last index
        s = bytes.concat(sig);
        s[3248 + 54] = 0x01;
        _rejectHint(pk, m, s, "non-zero padding");
        // (f) a count byte that skips back to 0 for a later poly
        s = bytes.concat(sig);
        s[3248 + 55 + 5] = 0x00;
        _rejectHint(pk, m, s, "final count below previous");
        // (g) all-0xff hint section
        s = bytes.concat(sig);
        for (uint256 i = 3248; i < 3309; i++) {
            s[i] = 0xff;
        }
        _rejectHint(pk, m, s, "0xff hints");
    }

    function _rejectHint(bytes memory pk, bytes memory m, bytes memory s, string memory why) internal view {
        assertFalse(h.hintsOk(s), why);
        assertFalse(v.verify(pk, m, s), why);
    }

    /// @notice Adding a hint that is well-formed but wrong must also fail (via c~ mismatch).
    function test_hints_wellFormedButWrong_rejected() public view {
        (bytes memory pk, bytes memory m, bytes memory sig) = _valid0();
        bytes memory s = bytes.concat(sig);
        uint8[6] memory cnt = _hintLayout(s);
        // append index 255 to the last polynomial if it is not already used there
        uint256 lo = cnt[4];
        uint256 total = cnt[5];
        if (total == lo || uint8(s[3248 + total - 1]) < 255) {
            s[3248 + total] = bytes1(uint8(255));
            s[3248 + 55 + 5] = bytes1(uint8(total + 1));
            assertTrue(h.hintsOk(s));
            assertFalse(v.verify(pk, m, s));
        }
    }

    function _setZ0(bytes memory sig, uint256 u) internal pure returns (bytes memory s) {
        s = bytes.concat(sig);
        // coefficient 0 of z[0] = little-endian bits 0..19 of sig[48..]
        s[48] = bytes1(uint8(u));
        s[49] = bytes1(uint8(u >> 8));
        s[50] = bytes1(uint8((uint8(s[50]) & 0xf0) | ((u >> 16) & 0x0f)));
    }

    function test_zNormBoundary() public view {
        (bytes memory pk, bytes memory m, bytes memory sig) = _valid0();
        // u = gamma1 - z;  |z| < gamma1 - beta  <=>  197 <= u <= 1048379
        assertFalse(h.zOk(_setZ0(sig, 196))); // z = gamma1 - beta: out of range
        assertTrue(h.zOk(_setZ0(sig, 197)));
        assertTrue(h.zOk(_setZ0(sig, 1048379)));
        assertFalse(h.zOk(_setZ0(sig, 1048380))); // z = -(gamma1 - beta)
        assertFalse(h.zOk(_setZ0(sig, 0)));
        assertFalse(h.zOk(_setZ0(sig, 0xfffff)));
        assertFalse(v.verify(pk, m, _setZ0(sig, 196)));
        assertFalse(v.verify(pk, m, _setZ0(sig, 1048380)));
    }

    // ------------------------------------------------------------------ every bit of c~ (384 cases)

    function _flipCTilde(uint256 fromByte, uint256 toByte) internal view {
        (bytes memory pk, bytes memory m, bytes memory sig) = _valid0();
        for (uint256 i = fromByte; i < toByte; i++) {
            for (uint256 b = 0; b < 8; b++) {
                bytes memory s = bytes.concat(sig);
                s[i] = bytes1(uint8(s[i]) ^ uint8(1 << b));
                assertFalse(v.verify(pk, m, s));
            }
        }
    }

    function test_everyBitFlipInCTilde_bytes0to11() public view {
        _flipCTilde(0, 12);
    }

    function test_everyBitFlipInCTilde_bytes12to23() public view {
        _flipCTilde(12, 24);
    }

    function test_everyBitFlipInCTilde_bytes24to35() public view {
        _flipCTilde(24, 36);
    }

    function test_everyBitFlipInCTilde_bytes36to47() public view {
        _flipCTilde(36, 48);
    }

    // ------------------------------------------------------------------ fuzz: must be false, never revert

    /// forge-config: default.fuzz.runs = 128
    function testFuzz_signatureBitFlip_rejected(uint256 pos, uint8 bit) public view {
        (bytes memory pk, bytes memory m, bytes memory sig) = _valid0();
        pos = bound(pos, 0, 3308);
        sig[pos] = bytes1(uint8(sig[pos]) ^ uint8(1 << (bit % 8)));
        assertFalse(v.verify(pk, m, sig));
    }

    /// forge-config: default.fuzz.runs = 64
    function testFuzz_publicKeyBitFlip_rejected(uint256 pos, uint8 bit) public view {
        (bytes memory pk, bytes memory m, bytes memory sig) = _valid0();
        pos = bound(pos, 0, 1951);
        pk[pos] = bytes1(uint8(pk[pos]) ^ uint8(1 << (bit % 8)));
        assertFalse(v.verify(pk, m, sig));
    }

    /// forge-config: default.fuzz.runs = 64
    function testFuzz_messageChange_rejected(bytes32 other) public view {
        (bytes memory pk, bytes memory m, bytes memory sig) = _valid0();
        vm.assume(other != bytes32(m));
        assertFalse(v.verify(pk, abi.encodePacked(other), sig));
    }

    /// forge-config: default.fuzz.runs = 64
    function testFuzz_randomSignature_validKey_rejected(bytes32 seed) public view {
        (bytes memory pk, bytes memory m,) = _valid0();
        bytes memory s = new bytes(3309);
        for (uint256 i = 0; i < 3309; i += 32) {
            bytes32 r = keccak256(abi.encode(seed, i));
            for (uint256 j = 0; j < 32 && i + j < 3309; j++) {
                s[i + j] = r[j];
            }
        }
        assertFalse(v.verify(pk, m, s));
    }

    /// forge-config: default.fuzz.runs = 256
    function testFuzz_arbitraryInputs_neverRevert(bytes calldata pk, bytes calldata m, bytes calldata s)
        public
        view
    {
        assertFalse(v.verify(pk, m, s));
    }

    /// forge-config: default.fuzz.runs = 32
    function testFuzz_randomKeyAndSignature_exactLengths_rejected(bytes32 seed) public view {
        bytes memory pk = new bytes(1952);
        bytes memory s = new bytes(3309);
        for (uint256 i = 0; i < 1952; i++) {
            pk[i] = bytes1(uint8(uint256(keccak256(abi.encode(seed, "pk", i)))));
        }
        for (uint256 i = 0; i < 3309; i++) {
            s[i] = bytes1(uint8(uint256(keccak256(abi.encode(seed, "sig", i)))));
        }
        // make the hint section well-formed (no hints) so decoding passes and the full pipeline runs
        for (uint256 i = 3248; i < 3309; i++) {
            s[i] = 0;
        }
        assertFalse(v.verify(pk, abi.encodePacked(seed), s));
    }

    // ------------------------------------------------------------------ gas / calldata report

    function _gas(bytes memory pk, bytes memory m, bytes memory sig) internal view returns (bool ok, uint256 g) {
        g = gasleft();
        ok = v.verify(pk, m, sig);
        g = g - gasleft();
    }

    function test_gasReport() public view {
        (bytes memory pk, bytes memory m, bytes memory sig) = _valid0();
        NobleVec memory v1024 = _noble()[2];
        bytes memory badC = bytes.concat(sig);
        badC[0] ^= 0x01;
        bytes memory badHint = bytes.concat(sig);
        badHint[3308] = 0xff;

        (bool ok, uint256 g) = _gas(pk, m, sig);
        assertTrue(ok);
        console.log("verify(valid, 32-byte digest) gas incl. call", g);
        assertLt(g, 8_000_000); // regression guard; measured values are in docs/pq-feasibility-report.md
        (ok, g) = _gas(v1024.pk, v1024.msg, v1024.sig);
        assertTrue(ok);
        console.log("verify(valid, 1024-byte message) gas", g);
        (ok, g) = _gas(pk, m, badC);
        assertFalse(ok);
        console.log("verify(c~ bit flipped) gas", g);
        (ok, g) = _gas(pk, m, badHint);
        assertFalse(ok);
        console.log("verify(malformed hint) gas", g);
        assertLt(g, 100_000);
        (ok, g) = _gas(pk, m, _setZ0(sig, 0));
        assertFalse(ok);
        console.log("verify(z out of range) gas", g);
        (ok, g) = _gas(pk, m, new bytes(3308));
        assertFalse(ok);
        console.log("verify(wrong signature length) gas", g);
        assertLt(g, 60_000);

        bytes memory cd = abi.encodeCall(IPQVerifier.verify, (pk, m, sig));
        uint256 cdGas;
        for (uint256 i = 0; i < cd.length; i++) {
            cdGas += cd[i] == 0 ? 4 : 16;
        }
        console.log("ABI calldata bytes for verify(pk, digest32, sig)", cd.length);
        console.log("calldata gas (EVM 16/4 rule)", cdGas);
    }
}

/// @notice End-to-end: a real ML-DSA-65 signature (generated by @noble/post-quantum 0.8.0,
///         contracts/test/vault/scripts/gen-e2e-fixture.mjs) authorizes a native withdraw from an
///         OmegaVault bound to the real MLDSA65Verifier (no mock).
contract MLDSA65VaultE2ETest is Test {
    string internal fx;
    MLDSA65Verifier internal verifier;
    OmegaVault internal vault;
    bytes internal pk;
    address internal recipient;

    function setUp() public {
        fx = vm.readFile(string.concat(vm.projectRoot(), "/test/vault/vectors/e2e-vault-fixture.json"));
        vm.chainId(vm.parseJsonUint(fx, ".chainId"));
        vm.warp(vm.parseJsonUint(fx, ".now"));
        verifier = new MLDSA65Verifier();
        pk = vm.parseJsonBytes(fx, ".devicePk");
        bytes32 dkh = vm.parseJsonBytes32(fx, ".deviceKeyHash");
        assertEq(keccak256(pk), dkh);
        address at = vm.parseJsonAddress(fx, ".vault");
        deployCodeTo(
            "OmegaVault.sol:OmegaVault",
            abi.encode(verifier, dkh, vm.parseJsonBytes32(fx, ".recoveryKeyHash"), uint64(7 days)),
            at
        );
        vault = OmegaVault(payable(at));
        recipient = vm.parseJsonAddress(fx, ".recipient");
        vm.deal(at, 10 ether);
    }

    function _action(uint256 i) internal view returns (T.Action memory a, bytes memory sig, bytes32 digest) {
        string memory b = string.concat(".actions[", vm.toString(i), "]");
        a.actionType = T.TRANSFER;
        a.deviceKeyHash = keccak256(pk);
        a.amount = vm.parseJsonUint(fx, string.concat(b, ".amount"));
        a.recipient = recipient;
        a.nonce = vm.parseJsonUint(fx, string.concat(b, ".nonce"));
        a.expiry = uint64(vm.parseJsonUint(fx, ".expiry"));
        sig = vm.parseJsonBytes(fx, string.concat(b, ".sig"));
        digest = vm.parseJsonBytes32(fx, string.concat(b, ".digest"));
    }

    function test_e2e_digestMatchesIndependentJsComputation() public view {
        assertEq(vault.domainSeparator(), vm.parseJsonBytes32(fx, ".domainSeparator"));
        for (uint256 i = 0; i < 2; i++) {
            (T.Action memory a,, bytes32 digest) = _action(i);
            assertEq(vault.actionDigest(a), digest);
        }
    }

    function test_e2e_realMLDSA65Signature_authorizesWithdraw() public {
        assertEq(address(vault.verifier()), address(verifier));
        (T.Action memory a, bytes memory sig, bytes32 digest) = _action(0);
        assertTrue(verifier.verify(pk, abi.encodePacked(digest), sig));
        uint256 before = recipient.balance;
        uint256 g = gasleft();
        vault.transfer(a, T.Auth(pk, sig, 0));
        g = g - gasleft();
        assertEq(recipient.balance - before, a.amount);
        assertEq(address(vault).balance, 10 ether - a.amount);
        assertEq(vault.nonce(), 1);
        bytes memory cd = abi.encodeCall(OmegaVault.transfer, (a, T.Auth(pk, sig, 0)));
        console.log("vault.transfer with real ML-DSA-65 verify: execution gas", g);
        console.log("vault.transfer calldata bytes", cd.length);
        assertLt(g + 21_000 + 16 * cd.length, 32_000_000, "fits the 32M per-tx gas cap");
    }

    function test_e2e_sequentialNonces() public {
        (T.Action memory a0, bytes memory s0,) = _action(0);
        (T.Action memory a1, bytes memory s1,) = _action(1);
        vault.transfer(a0, T.Auth(pk, s0, 0));
        vault.transfer(a1, T.Auth(pk, s1, 0));
        assertEq(recipient.balance, a0.amount + a1.amount);
        assertEq(vault.nonce(), 2);
    }

    function test_e2e_replay_rejected() public {
        (T.Action memory a, bytes memory sig,) = _action(0);
        vault.transfer(a, T.Auth(pk, sig, 0));
        vm.expectRevert(OmegaVault.BadNonce.selector);
        vault.transfer(a, T.Auth(pk, sig, 0));
    }

    function test_e2e_tamperedSignature_rejected_noStateChange() public {
        (T.Action memory a, bytes memory sig,) = _action(0);
        sig[1000] ^= 0x04;
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transfer(a, T.Auth(pk, sig, 0));
        assertEq(vault.nonce(), 0);
        assertEq(recipient.balance, 0);
    }

    function test_e2e_changedAmount_rejected() public {
        (T.Action memory a, bytes memory sig,) = _action(0);
        a.amount += 1;
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transfer(a, T.Auth(pk, sig, 0));
    }

    function test_e2e_signatureForOtherNonce_rejected() public {
        (T.Action memory a0,,) = _action(0);
        (, bytes memory s1,) = _action(1);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transfer(a0, T.Auth(pk, s1, 0));
    }
}
