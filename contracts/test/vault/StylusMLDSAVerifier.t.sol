// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {StylusMLDSAVerifier, IStylusMlDsaVerifier} from "../../src/vault/StylusMLDSAVerifier.sol";
import {StylusStub_TESTONLY} from "./mocks/Targets_TESTONLY.sol";

/// @notice Adapter tests. The real Stylus program cannot run in Foundry's EVM; a Solidity stub that
///         speaks the same ABI stands in. Real ML-DSA-65 verification is covered by the Rust tests.
contract StylusMLDSAVerifierTest is Test {
    StylusStub_TESTONLY internal stub;
    StylusMLDSAVerifier internal adapter;
    bytes internal pk = new bytes(1952);
    bytes internal sig = new bytes(3309);
    bytes internal msg32 = abi.encodePacked(keccak256("m"));

    function setUp() public {
        stub = new StylusStub_TESTONLY();
        adapter = new StylusMLDSAVerifier(address(stub));
    }

    function test_forwardsTrueAndFalse() public {
        stub.setMode(StylusStub_TESTONLY.Mode.True);
        assertTrue(adapter.verify(pk, msg32, sig));
        stub.setMode(StylusStub_TESTONLY.Mode.False);
        assertFalse(adapter.verify(pk, msg32, sig));
    }

    function test_forwardsExactAbiEncoding() public {
        stub.setMode(StylusStub_TESTONLY.Mode.True);
        vm.expectCall(address(stub), abi.encodeCall(IStylusMlDsaVerifier.verify, (pk, msg32, sig)));
        adapter.verify(pk, msg32, sig);
    }

    function test_lengthChecksShortCircuit() public {
        stub.setMode(StylusStub_TESTONLY.Mode.True);
        // No call is made for wrong lengths: count = 0.
        vm.expectCall(address(stub), bytes(""), 0);
        assertFalse(adapter.verify(new bytes(1951), msg32, sig));
        assertFalse(adapter.verify(new bytes(1953), msg32, sig));
        assertFalse(adapter.verify(pk, msg32, new bytes(3308)));
        assertFalse(adapter.verify(pk, msg32, new bytes(3310)));
        assertFalse(adapter.verify(pk, new bytes(1025), sig));
        assertFalse(adapter.verify(new bytes(2592), msg32, new bytes(4627))); // ML-DSA-87 sizes
    }

    function test_revertsWhenProgramFailsOrMisbehaves() public {
        stub.setMode(StylusStub_TESTONLY.Mode.Revert);
        vm.expectRevert(StylusMLDSAVerifier.VerifierCallFailed.selector);
        adapter.verify(pk, msg32, sig);
        stub.setMode(StylusStub_TESTONLY.Mode.Short);
        vm.expectRevert(StylusMLDSAVerifier.VerifierCallFailed.selector);
        adapter.verify(pk, msg32, sig);
        stub.setMode(StylusStub_TESTONLY.Mode.NonCanonical);
        vm.expectRevert(StylusMLDSAVerifier.VerifierCallFailed.selector);
        adapter.verify(pk, msg32, sig);
    }

    /// An expired / never-activated Stylus program behaves like code that reverts on call.
    function test_programWithoutActivationReverts() public {
        address dead = makeAddr("unactivatedProgram");
        vm.etch(dead, hex"eff00000"); // Stylus code prefix; not executable by the EVM
        StylusMLDSAVerifier a2 = new StylusMLDSAVerifier(dead);
        vm.expectRevert(StylusMLDSAVerifier.VerifierCallFailed.selector);
        a2.verify(pk, msg32, sig);
    }

    function test_constructorRequiresCode() public {
        vm.expectRevert(StylusMLDSAVerifier.NoCode.selector);
        new StylusMLDSAVerifier(makeAddr("empty"));
    }

    function test_isStaticcall_stubCannotWrite() public {
        // StylusStub never writes; this asserts the adapter is `view` by calling it via staticcall.
        stub.setMode(StylusStub_TESTONLY.Mode.True);
        (bool ok, bytes memory ret) =
            address(adapter).staticcall(abi.encodeCall(StylusMLDSAVerifier.verify, (pk, msg32, sig)));
        assertTrue(ok);
        assertTrue(abi.decode(ret, (bool)));
    }
}
