// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {MLDSA65Verifier} from "../../../src/vault/MLDSA65Verifier.sol";
import {MLDSA65Harness_TESTONLY} from "../MLDSA65Verifier.t.sol";

/// @notice RED TEAM. Differential test of the pure-Solidity ML-DSA-65 verifier against noble
///         post-quantum 0.8.0 (generator: redteam/scripts/gen-mldsa-diff.mjs).
///         For each record: noble-signed (pk, msg, ctx, sig) must verify; every recorded mutation
///         (single-bit flips in pk / sig / msg / ctx, one-byte extensions of msg / ctx) must give
///         exactly noble's verdict. Records with ctx = "OMEGA/PQVAULT/v1" and |msg| <= 1024 also go
///         through the production MLDSA65Verifier; records with any other ctx must be REJECTED by it.
///
///         The committed corpus has 256 records. A larger corpus can be generated with
///         `node contracts/test/vault/redteam/scripts/gen-mldsa-diff.mjs 4096 large` (16 files in
///         contracts/cache/) and is checked by test_differential_largeCorpus (skipped when absent).
contract RedTeamMLDSADiffTest is Test {
    MLDSA65Harness_TESTONLY internal h;
    MLDSA65Verifier internal prod;
    bytes internal constant OMEGA_CTX = "OMEGA/PQVAULT/v1";


    struct Stats {
        uint256 records;
        uint256 validAccepted;
        uint256 prodChecked;
        uint256 prodOtherCtxRejected;
        uint256 mutations;
        uint256 mutAgree;
        uint256 mutAcceptedByNoble;
        uint256[6] perField;
        uint256 maxMsg;
        uint256 gasMin;
        uint256 gasMax;
        uint256 gasSum;
        uint256 gasN;
    }

    function setUp() public {
        h = new MLDSA65Harness_TESTONLY();
        prod = new MLDSA65Verifier();
    }

    function _u(bytes memory d, uint256 off, uint256 n) internal pure returns (uint256 v) {
        for (uint256 i; i < n; i++) {
            v = (v << 8) | uint8(d[off + i]);
        }
    }

    function _slice(bytes memory d, uint256 off, uint256 n) internal pure returns (bytes memory out) {
        out = new bytes(n);
        assembly {
            mcopy(add(out, 0x20), add(add(d, 0x20), off), n)
        }
    }

    function _flip(bytes memory b, uint256 pos) internal pure {
        b[pos >> 3] = bytes1(uint8(b[pos >> 3]) ^ uint8(1 << (pos & 7)));
    }

    function _app0(bytes memory b) internal pure returns (bytes memory c) {
        c = new bytes(b.length + 1);
        assembly {
            mcopy(add(c, 0x20), add(b, 0x20), mload(b))
        }
    }

    struct Rec {
        bytes k;
        bytes sg;
        bytes ctx;
        bytes m;
        bool prodPath; // ctx == OMEGA and |m| <= 1024
    }

    function _readRec(bytes memory corpus, uint256 p) internal pure returns (Rec memory rc, uint256) {
        rc.k = _slice(corpus, p, 1952);
        p += 1952;
        rc.sg = _slice(corpus, p, 3309);
        p += 3309;
        uint256 cl = uint8(corpus[p++]);
        rc.ctx = _slice(corpus, p, cl);
        p += cl;
        uint256 ml = _u(corpus, p, 2);
        p += 2;
        rc.m = _slice(corpus, p, ml);
        p += ml;
        rc.prodPath = ml <= 1024 && keccak256(rc.ctx) == keccak256(OMEGA_CTX);
        return (rc, p);
    }

    function _mutate(Rec memory rc, uint256 f, uint256 pos, bool want) internal view returns (bool got) {
        if (f == 0) {
            _flip(rc.k, pos);
            got = h.verifyWithContext(rc.k, rc.m, rc.sg, rc.ctx);
            if (rc.prodPath) assertEq(prod.verify(rc.k, rc.m, rc.sg), want, "prod pk flip");
            _flip(rc.k, pos);
        } else if (f == 1) {
            _flip(rc.sg, pos);
            got = h.verifyWithContext(rc.k, rc.m, rc.sg, rc.ctx);
            if (rc.prodPath) assertEq(prod.verify(rc.k, rc.m, rc.sg), want, "prod sig flip");
            _flip(rc.sg, pos);
        } else if (f == 2) {
            _flip(rc.m, pos);
            got = h.verifyWithContext(rc.k, rc.m, rc.sg, rc.ctx);
            if (rc.prodPath) assertEq(prod.verify(rc.k, rc.m, rc.sg), want, "prod msg flip");
            _flip(rc.m, pos);
        } else if (f == 3) {
            _flip(rc.ctx, pos);
            got = h.verifyWithContext(rc.k, rc.m, rc.sg, rc.ctx);
            _flip(rc.ctx, pos);
        } else if (f == 4) {
            got = h.verifyWithContext(rc.k, _app0(rc.m), rc.sg, rc.ctx);
        } else {
            got = h.verifyWithContext(rc.k, rc.m, rc.sg, _app0(rc.ctx));
        }
    }

    uint256 internal constant GAS_SAMPLES = 64;

    function _run(bytes memory corpus) internal returns (Stats memory s) {
        return _run(corpus, 0, 1);
    }

    /// @dev Checks records with index % shards == shard (all records are still parsed).
    function _run(bytes memory corpus, uint256 shard, uint256 shards) internal returns (Stats memory s) {
        vm.pauseGasMetering();
        require(_u(corpus, 0, 4) == 0x4f4d4446 && uint8(corpus[4]) == 1, "bad corpus header");
        uint256 n = _u(corpus, 5, 4);
        uint256 p = 9;
        s.gasMin = type(uint256).max;
        for (uint256 r; r < n; r++) {
            Rec memory rc;
            (rc, p) = _readRec(corpus, p);
            if (r % shards != shard) {
                p += 1 + 4 * uint8(corpus[p]);
                continue;
            }
            if (rc.m.length > s.maxMsg) s.maxMsg = rc.m.length;

            // Gas metering is paused for the campaign (tens of billions of gas); it is resumed around
            // the valid verification of the first GAS_SAMPLES records to report verify gas.
            bool okv;
            if (s.gasN < GAS_SAMPLES) {
                s.gasN++;
                vm.resumeGasMetering();
                uint256 g = gasleft();
                okv = h.verifyWithContext(rc.k, rc.m, rc.sg, rc.ctx);
                g -= gasleft();
                vm.pauseGasMetering();
                if (g < s.gasMin) s.gasMin = g;
                if (g > s.gasMax) s.gasMax = g;
                s.gasSum += g;
            } else {
                okv = h.verifyWithContext(rc.k, rc.m, rc.sg, rc.ctx);
            }
            assertTrue(okv, string.concat("valid noble signature rejected, record ", vm.toString(r)));
            s.validAccepted++;

            if (rc.prodPath) {
                assertTrue(prod.verify(rc.k, rc.m, rc.sg), "production verifier rejected a valid OMEGA-ctx signature");
                s.prodChecked++;
            } else if (rc.m.length <= 1024) {
                // a signature made under another context must never pass the production verifier
                assertFalse(prod.verify(rc.k, rc.m, rc.sg), "production verifier accepted a foreign-context signature");
                s.prodOtherCtxRejected++;
            }

            uint256 nm = uint8(corpus[p++]);
            for (uint256 j; j < nm; j++) {
                uint256 f = uint8(corpus[p]);
                uint256 pos = _u(corpus, p + 1, 2);
                bool want = uint8(corpus[p + 3]) == 1;
                p += 4;
                bool got = _mutate(rc, f, pos, want);
                s.mutations++;
                s.perField[f]++;
                if (want) s.mutAcceptedByNoble++;
                if (got == want) s.mutAgree++;
                else fail(string.concat("verdict differs from noble: record ", vm.toString(r), " field ", vm.toString(f)));
            }
            s.records++;
        }
        assertEq(p, corpus.length, "trailing bytes in corpus");
    }

    function _log(string memory tag, Stats memory s) internal pure {
        console.log(tag);
        console.log("  records (valid noble sigs accepted)", s.validAccepted, "/", s.records);
        console.log("  production-verifier checks (OMEGA ctx, valid)", s.prodChecked);
        console.log("  production-verifier foreign-ctx rejections", s.prodOtherCtxRejected);
        console.log("  mutations / agree with noble", s.mutations, s.mutAgree);
        console.log("  mutations accepted by noble (should be 0)", s.mutAcceptedByNoble);
        console.log("  by field pk/sig/msg/ctx/msg+1/ctx+1");
        console.log("   ", s.perField[0], s.perField[1], s.perField[2]);
        console.log("   ", s.perField[3], s.perField[4], s.perField[5]);
        console.log("  longest message (bytes)", s.maxMsg);
        console.log("  valid-verify gas min / avg / max (first 64 checked records, incl. call)", s.gasMin, s.gasSum / s.gasN, s.gasMax);
    }

    function test_differential_committedCorpus() public {
        Stats memory s = _run(vm.readFileBinary(string.concat(vm.projectRoot(), "/test/vault/redteam/vectors/mldsa65-diff.bin")));
        assertEq(s.records, 256);
        assertGt(s.mutations, 2000);
        _log("committed corpus", s);
    }

    /// @dev Files cache/redteam-mldsa-diff-large-{i}.bin (256 records each). Run one file per process:
    ///      REDTEAM_MLDSA_FILE=i forge test --match-test largeCorpus -vv   (default i = 0)
    function test_differential_largeCorpus() public {
        uint256 i = vm.envOr("REDTEAM_MLDSA_FILE", uint256(0));
        string memory f = string.concat(vm.projectRoot(), "/cache/redteam-mldsa-diff-large-", vm.toString(i), ".bin");
        if (!vm.exists(f)) {
            vm.skip(true);
            return;
        }
        Stats memory s = _run(vm.readFileBinary(f));
        _log(string.concat("large corpus file ", vm.toString(i)), s);
    }
}
