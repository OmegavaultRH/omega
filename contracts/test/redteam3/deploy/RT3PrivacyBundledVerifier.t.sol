// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {WithdrawVerifier} from "../../../src/privacy/generated/WithdrawVerifier.sol";
import {WithdrawPQVerifier} from "../../../src/privacy/generated/WithdrawPQVerifier.sol";
import {RagequitVerifier} from "../../../src/privacy/generated/RagequitVerifier.sol";

/// RT3-D-02 / RT3-D-03 (superseded 2026-12-16): the add-on used to deploy Groth16 verifiers from a phase-2 ceremony and
/// had to refuse the repo's single-party test verifiers. With PLONK over the public Hermez Powers of Tau there is no
/// circuit-specific setup secret: the repo verifiers ARE the verifiers the add-on deploys, and anyone rebuilds them
/// (contracts/circuits/scripts/build.sh, checked by circuits/scripts/soundness-r4.js part B). What remains to pin:
/// the deployed runtime equals type(X).runtimeCode (no immutables, so the deploy can compare code hashes), and each
/// verifier accepts a real proof and refuses the same proof with any changed public signal.
contract RT3PrivacyBundledVerifierTest is Test {
    string internal fx;

    function setUp() public {
        fx = vm.readFile("circuits/fixtures/privacy_fixtures.json");
    }

    function _proof(string memory k) internal view returns (uint256[24] memory p) {
        uint256[] memory x = vm.parseJsonUintArray(fx, string.concat(k, ".proof"));
        assertEq(x.length, 24);
        for (uint256 i = 0; i < 24; ++i) p[i] = x[i];
    }

    function test_RT3_D02_runtimeCodeIsDeterministic() public {
        assertEq(address(new WithdrawVerifier()).codehash, keccak256(type(WithdrawVerifier).runtimeCode));
        assertEq(address(new WithdrawPQVerifier()).codehash, keccak256(type(WithdrawPQVerifier).runtimeCode));
        assertEq(address(new RagequitVerifier()).codehash, keccak256(type(RagequitVerifier).runtimeCode));
    }

    function test_RT3_D02_withdrawVerifier_everySignalBound() public {
        WithdrawVerifier v = new WithdrawVerifier();
        uint256[24] memory pr = _proof(".native.withdrawals.full");
        uint256[] memory p = vm.parseJsonUintArray(fx, ".native.withdrawals.full.pub");
        uint256[6] memory w;
        for (uint256 i = 0; i < 6; ++i) w[i] = p[i];
        assertTrue(v.verifyProof(pr, w));
        for (uint256 i = 0; i < 6; ++i) {
            uint256[6] memory x = abi.decode(abi.encode(w), (uint256[6])); // copy (memory arrays alias)
            x[i] = x[i] + 1;
            assertFalse(v.verifyProof(pr, x));
        }
    }

    function test_RT3_D02_pqAndRagequitVerifiers_everySignalBound() public {
        WithdrawPQVerifier q = new WithdrawPQVerifier();
        uint256[24] memory pr = _proof(".pq.withdrawals.partial");
        uint256[] memory p = vm.parseJsonUintArray(fx, ".pq.withdrawals.partial.pub");
        uint256[7] memory w;
        for (uint256 i = 0; i < 7; ++i) w[i] = p[i];
        assertTrue(q.verifyProof(pr, w));
        for (uint256 i = 0; i < 7; ++i) {
            uint256[7] memory x = abi.decode(abi.encode(w), (uint256[7])); // copy (memory arrays alias)
            x[i] = x[i] + 1;
            assertFalse(q.verifyProof(pr, x));
        }
        RagequitVerifier r = new RagequitVerifier();
        pr = _proof(".native.ragequits.alice");
        p = vm.parseJsonUintArray(fx, ".native.ragequits.alice.pub");
        uint256[5] memory rq;
        for (uint256 i = 0; i < 5; ++i) rq[i] = p[i];
        assertTrue(r.verifyProof(pr, rq));
        for (uint256 i = 0; i < 5; ++i) {
            uint256[5] memory x = abi.decode(abi.encode(rq), (uint256[5])); // copy (memory arrays alias)
            x[i] = x[i] + 1;
            assertFalse(r.verifyProof(pr, x));
        }
    }
}
