// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IOmegaFeeConfig} from "../../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {Test} from "forge-std/Test.sol";
import {PrivacyPoolBase} from "../../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../../src/privacy/OmegaPrivacyPool.sol";
import {ShieldedSendAdapter, IERC5564Announcer} from "../../../src/privacy/actions/ShieldedSendAdapter.sol";
import {ShieldedActionBase} from "../../../src/privacy/actions/ShieldedActionBase.sol";
import {IShieldedPoolRegistry} from "../../../src/privacy/interfaces/IShieldedAction.sol";
import {IFeeSink} from "../../../src/privacy/interfaces/IFeeSink.sol";
import {IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawVerifier} from "../../../src/privacy/interfaces/IPoseidon.sol";
import {PoseidonBytecode} from "../../../src/privacy/generated/PoseidonBytecode.sol";
import {WithdrawVerifier} from "../../../src/privacy/generated/WithdrawVerifier.sol";
import {RagequitVerifier} from "../../../src/privacy/generated/RagequitVerifier.sol";
import {IShieldedRagequitPool} from "../../../src/privacy/interfaces/IShieldedAction.sol";
import {MockFeeSink} from "../PrivacyMocks.sol";
import {MockPoolRegistry, RevertingAdapter, WrongMagicAdapter, ReenteringAdapter} from "./ShieldedMocks.sol";
import {ShieldedExit as ShieldedExitT} from "../../../src/privacy/actions/ShieldedExit.sol";

/// Shielded actions with REAL PLONK proofs (circuits/build zkeys) from
/// test/privacy/fixtures/shielded_fixtures.json (`node test/privacy/scripts/shielded-prover.cjs fixtures`).
/// Pools and adapters sit at the fixed addresses the proofs' contexts commit to.
contract ShieldedActionsProofsTest is Test {
    uint256 internal constant FEE_BPS = 50;
    uint256 internal constant MIN_DEPOSIT = 0.01 ether;

    string internal fx;
    IPoseidon1 internal h1;
    IPoseidon2 internal h2;
    IPoseidon3 internal h3;
    MockFeeSink internal sink;
    MockPoolRegistry internal reg;
    address internal postman = makeAddr("postman");
    OmegaPrivacyPool internal source;
    OmegaPrivacyPool internal target;
    ShieldedSendAdapter internal send;
    WithdrawVerifier internal verifier;
    RagequitVerifier internal rqVerifier;

    struct P {
        PrivacyPoolBase.Withdrawal w;
        uint256[24] proof;
        uint256[6] pub;
    }

    function setUp() public {
        fx = vm.readFile("test/privacy/fixtures/shielded_fixtures.json");
        assertEq(vm.parseJsonUint(fx, ".chainId"), block.chainid);
        h1 = IPoseidon1(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_1));
        h2 = IPoseidon2(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_2));
        h3 = IPoseidon3(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_3));
        sink = new MockFeeSink();
        reg = new MockPoolRegistry();
        verifier = new WithdrawVerifier();
        rqVerifier = new RagequitVerifier();
        source = _pool(_a("source"));
        target = _pool(_a("target"));
        deployCodeTo("ShieldedSendAdapter.sol:ShieldedSendAdapter", abi.encode(address(reg), address(0), address(0), address(0)), _a("sendAdapter"));
        send = ShieldedSendAdapter(payable(_a("sendAdapter")));
        deployCodeTo("ShieldedMocks.sol:RevertingAdapter", _a("revertingAdapter"));
        reg.set(address(source), true);
        reg.set(address(target), true);

        address depositor = _a("depositor");
        for (uint256 i = 0; i < 4; i++) {
            string memory k = string.concat(".notes[", vm.toString(i), "]");
            uint256 amount = vm.parseJsonUint(fx, string.concat(k, ".amount"));
            uint256 pre = vm.parseJsonUint(fx, string.concat(k, ".precommitment"));
            vm.deal(depositor, amount);
            vm.prank(depositor);
            uint256 c = source.deposit{value: amount}(address(0), amount, pre);
            assertEq(c, vm.parseJsonUint(fx, string.concat(k, ".commitment")), "commitment != JS");
        }
        vm.prank(postman);
        source.setAspRoot(vm.parseJsonUint(fx, ".aspRoot"), bytes32("asp"));
    }

    // ------------------------------------------------------------------ helpers
    function _a(string memory k) internal view returns (address) {
        return vm.parseJsonAddress(fx, string.concat(".addresses.", k));
    }

    function _pool(address at) internal returns (OmegaPrivacyPool) {
        deployCodeTo(
            "OmegaPrivacyPool.sol:OmegaPrivacyPool",
            abi.encode(address(0), FEE_BPS, IFeeSink(address(sink)), postman, MIN_DEPOSIT, h1, h2, h3, verifier, rqVerifier, address(0)),
            at
        );
        return OmegaPrivacyPool(payable(at));
    }

    function _p(string memory name) internal view returns (P memory f) {
        string memory k = string.concat(".proofs.", name);
        f.w = PrivacyPoolBase.Withdrawal({
            processor: vm.parseJsonAddress(fx, string.concat(k, ".processor")),
            recipient: vm.parseJsonAddress(fx, string.concat(k, ".recipient")),
            feeRecipient: vm.parseJsonAddress(fx, string.concat(k, ".feeRecipient")),
            relayFee: vm.parseJsonUint(fx, string.concat(k, ".relayFee")),
            data: vm.parseJsonBytes(fx, string.concat(k, ".data"))
        });
        uint256[] memory pr = vm.parseJsonUintArray(fx, string.concat(k, ".proof"));
        uint256[] memory pub = vm.parseJsonUintArray(fx, string.concat(k, ".pub"));
        for (uint256 i = 0; i < 24; i++) f.proof[i] = pr[i];
        for (uint256 i = 0; i < 6; i++) f.pub[i] = pub[i];
    }

    /// Real ragequit proof (circuit revision 2) from `.ragequits.<name>`.
    function _rq(string memory name) internal view returns (uint256[24] memory proof, uint256[5] memory pub) {
        string memory k = string.concat(".ragequits.", name);
        uint256[] memory pr = vm.parseJsonUintArray(fx, string.concat(k, ".proof"));
        uint256[] memory pp = vm.parseJsonUintArray(fx, string.concat(k, ".pub"));
        for (uint256 i = 0; i < 24; i++) proof[i] = pr[i];
        for (uint256 i = 0; i < 5; i++) pub[i] = pp[i];
    }

    function _asExitProof(uint256[24] memory p)
        internal
        pure
        returns (uint256[24] memory e)
    {
        e = p;
    }

    function _run(P memory f) internal {
        vm.prank(f.w.processor);
        source.withdraw(f.w, f.proof, f.pub);
    }

    function _expect(P memory f, bytes memory err) internal {
        vm.prank(f.w.processor);
        vm.expectRevert(err);
        source.withdraw(f.w, f.proof, f.pub);
    }

    function _solvent(OmegaPrivacyPool p) internal view {
        assertGe(address(p).balance, p.totalNoteValue() + p.accruedFees(), "insolvent");
    }

    // ------------------------------------------------------------------ happy paths

    /// Relayed private send into another pool: the recipient's note appears in `target`, the relayer is paid,
    /// the adapter keeps nothing, the source note is spent.
    function test_realProof_sendToOtherPool() public {
        P memory f = _p("sendToTarget");
        uint256 recipientPre = vm.parseJsonUint(fx, ".recipients.bob");
        uint256 relayerBefore = f.w.feeRecipient.balance;
        uint256 targetBefore = address(target).balance;
        uint256 withdrawn = f.pub[2];
        vm.expectEmit(address(source));
        emit PrivacyPoolBase.ShieldedActionExecuted(address(send), withdrawn - f.w.relayFee, keccak256(f.w.data));
        _run(f);
        assertTrue(source.spentNullifiers(f.pub[1]));
        assertTrue(target.usedPrecommitments(recipientPre), "recipient note not created");
        assertEq(address(target).balance - targetBefore, withdrawn - f.w.relayFee);
        assertEq(f.w.feeRecipient.balance - relayerBefore, f.w.relayFee);
        assertEq(address(send).balance, 0, "adapter retained ETH");
        assertEq(target.depositors(uint256(keccak256(abi.encodePacked(target.SCOPE(), uint256(1)))) % source.SNARK_SCALAR_FIELD()), address(send));
        _solvent(source);
        _solvent(target);
    }

    /// Re-deposit into the SAME pool from inside the callback (lock state ACTION_CALLBACK lets only deposit in).
    function test_realProof_sendIntoSamePool() public {
        P memory f = _p("sendSamePool");
        uint32 leavesBefore = source.nextLeafIndex();
        uint256 liabilityBefore = source.totalNoteValue();
        _run(f);
        assertEq(source.nextLeafIndex(), leavesBefore + 2, "change note + recipient note");
        assertTrue(source.usedPrecommitments(vm.parseJsonUint(fx, ".recipients.carol")));
        uint256 withdrawn = f.pub[2];
        uint256 fee = withdrawn * FEE_BPS / 10_000;
        assertEq(source.totalNoteValue(), liabilityBefore - withdrawn + (withdrawn - fee));
        assertEq(address(send).balance, 0);
        _solvent(source);
    }

    function test_realProof_sendToStealthAddress() public {
        P memory f = _p("sendStealth");
        address stealth = _a("stealth");
        uint256 amount = f.pub[2] - f.w.relayFee;
        bytes memory meta = abi.encodePacked(
            bytes1(0x5a), bytes4(0xeeeeeeee), address(0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE), amount
        );
        vm.expectEmit(address(send));
        emit ShieldedSendAdapter.Announcement(1, stealth, address(send), abi.encodePacked(bytes1(0x02), bytes32(0x1111111111111111111111111111111111111111111111111111111111111111)), meta);
        _run(f);
        assertEq(stealth.balance, amount);
        assertEq(address(send).balance, 0);
        _solvent(source);
    }

    // ------------------------------------------------------------------ failure leaves the note unspent

    function test_realProof_revertingAdapterLeavesNoteUnspent_thenRagequitWorks() public {
        P memory f = _p("revertingAdapter");
        uint256 bal = address(source).balance;
        uint256 liab = source.totalNoteValue();
        uint32 leaves = source.nextLeafIndex();
        _expect(f, abi.encodeWithSelector(RevertingAdapter.AdapterSaysNo.selector));
        assertFalse(source.spentNullifiers(f.pub[1]), "note spent although the action reverted");
        assertEq(address(source).balance, bal);
        assertEq(source.totalNoteValue(), liab);
        assertEq(source.nextLeafIndex(), leaves);
        // The depositor's ragequit escape hatch is untouched.
        (uint256[24] memory rq, uint256[5] memory rqPub) = _rq("depositorNote3");
        assertEq(rqPub[3], vm.parseJsonUint(fx, ".notes[3].label"));
        address depositor = _a("depositor");
        uint256 before = depositor.balance;
        vm.prank(depositor);
        source.ragequit(rq, rqPub);
        assertEq(depositor.balance - before, vm.parseJsonUint(fx, ".notes[3].value"));
        _solvent(source);
    }

    function test_realProof_wrongMagicReverts() public {
        P memory f = _p("revertingAdapter");
        deployCodeTo("ShieldedMocks.sol:WrongMagicAdapter", _a("revertingAdapter"));
        _expect(f, abi.encodeWithSelector(PrivacyPoolBase.ShieldedActionFailed.selector));
        assertFalse(source.spentNullifiers(f.pub[1]));
    }

    function test_realProof_dataToEoaRejected() public {
        P memory f = _p("eoaWithData");
        _expect(f, abi.encodeWithSelector(PrivacyPoolBase.InvalidRecipient.selector));
    }

    /// Inside the callback: withdraw, ragequit and flushFees hit the lock; deposit is allowed.
    function test_realProof_callbackCanOnlyDeposit() public {
        P memory f = _p("revertingAdapter");
        deployCodeTo("ShieldedMocks.sol:ReenteringAdapter", _a("revertingAdapter"));
        ReenteringAdapter r = ReenteringAdapter(payable(_a("revertingAdapter")));
        P memory other = _p("sendToTarget");
        bytes[] memory calls = new bytes[](4);
        calls[0] = abi.encodeCall(OmegaPrivacyPool.withdraw, (other.w, other.proof, other.pub));
        (uint256[24] memory rq, uint256[5] memory rqPub) = _rq("depositorNote3");
        calls[1] = abi.encodeCall(OmegaPrivacyPool.ragequit, (rq, rqPub));
        calls[2] = abi.encodeCall(PrivacyPoolBase.flushFees, ());
        calls[3] = abi.encodeCall(PrivacyPoolBase.deposit, (address(0), 0, 777)); // reaches deposit's own checks
        r.arm(address(source), calls);
        _run(f);
        bool[] memory ok = r.results();
        bytes memory reent = abi.encodeWithSelector(PrivacyPoolBase.Reentrancy.selector);
        for (uint256 i = 0; i < 3; i++) {
            assertFalse(ok[i]);
            assertEq(r.revertAt(i), reent, "expected Reentrancy");
        }
        assertFalse(ok[3]);
        assertEq(r.revertAt(3), abi.encodeWithSelector(PrivacyPoolBase.InvalidValue.selector), "deposit passed the lock");
        _solvent(source);
    }

    // ------------------------------------------------------------------ binding: tamper, strip, replay, redirect

    /// Fresh copy each time (memory structs alias).
    function _tamperExpect(P memory, bytes memory data) internal {
        P memory t = _p("sendToTarget");
        t.w.data = data;
        _expect(t, abi.encodeWithSelector(PrivacyPoolBase.ContextMismatch.selector));
        t.pub[5] = source.computeContext(t.w); // a relayer recomputing the context still fails the proof
        _expect(t, abi.encodeWithSelector(PrivacyPoolBase.InvalidProof.selector));
    }

    function test_realProof_tamperingAnyDataFieldBreaksContext() public {
        P memory f = _p("sendToTarget");
        ShieldedSendAdapter.SendAction memory a = abi.decode(f.w.data, (ShieldedSendAdapter.SendAction));
        _tamperExpect(f, _encSend(2, a.pool, a.precommitment, a.stealthAddress, a.ephemeralPubKey, a.viewTag, a.exitCommitment));
        _tamperExpect(f, _encSend(a.mode, address(source), a.precommitment, a.stealthAddress, a.ephemeralPubKey, a.viewTag, a.exitCommitment));
        _tamperExpect(f, _encSend(a.mode, a.pool, a.precommitment + 1, a.stealthAddress, a.ephemeralPubKey, a.viewTag, a.exitCommitment));
        _tamperExpect(f, _encSend(a.mode, a.pool, a.precommitment, address(0xbad), a.ephemeralPubKey, a.viewTag, a.exitCommitment));
        _tamperExpect(f, _encSend(a.mode, a.pool, a.precommitment, a.stealthAddress, hex"02", a.viewTag, a.exitCommitment));
        _tamperExpect(f, _encSend(a.mode, a.pool, a.precommitment, a.stealthAddress, a.ephemeralPubKey, 1, a.exitCommitment));
        // a relayer substituting its own exit owner (to ragequit the recipient's note later) breaks the context
        _tamperExpect(f, _encSend(a.mode, a.pool, a.precommitment, a.stealthAddress, a.ephemeralPubKey, a.viewTag, keccak256(abi.encode(f.w.processor, bytes32(0)))));
        _tamperExpect(f, bytes.concat(f.w.data, hex"00")); // trailing byte
        _tamperExpect(f, ""); // relayer strips the action: funds would go to the adapter as a plain payment
        // untampered still works afterwards
        _run(_p("sendToTarget"));
    }

    function test_realProof_recipientSwapToAnotherAdapterFails() public {
        P memory f = _p("sendToTarget");
        ShieldedSendAdapter other = new ShieldedSendAdapter(IShieldedPoolRegistry(address(reg)), IERC5564Announcer(address(0)), IOmegaFeeConfig(address(0)), address(0));
        f.w.recipient = address(other);
        _expect(f, abi.encodeWithSelector(PrivacyPoolBase.ContextMismatch.selector));
        f.pub[5] = source.computeContext(f.w);
        _expect(f, abi.encodeWithSelector(PrivacyPoolBase.InvalidProof.selector));
    }

    function test_realProof_replayAndFrontRunImpossible() public {
        P memory f = _p("sendToTarget");
        vm.prank(makeAddr("frontrunner"));
        vm.expectRevert(PrivacyPoolBase.NotProcessor.selector);
        source.withdraw(f.w, f.proof, f.pub);
        _run(f);
        _expect(f, abi.encodeWithSelector(PrivacyPoolBase.NullifierSpent.selector));
        // same proof against the target pool: different pool address / scope in the context
        vm.prank(f.w.processor);
        vm.expectRevert(PrivacyPoolBase.ContextMismatch.selector);
        target.withdraw(f.w, f.proof, f.pub);
    }

    function test_actionDataLengthBounded() public {
        P memory f = _p("sendToTarget");
        f.w.data = new bytes(source.MAX_ACTION_DATA() + 1);
        _expect(f, abi.encodeWithSelector(PrivacyPoolBase.ActionDataTooLong.selector));
    }

    function test_adapterRejectsUnregisteredCaller() public {
        vm.deal(address(send), 1 ether);
        vm.expectRevert(abi.encodeWithSelector(ShieldedActionBase.UnknownPool.selector, address(this)));
        send.onShieldedWithdraw(address(0), 1 ether, "");
    }

    function _encSend(uint8 m, address p, uint256 pre, address s, bytes memory e, uint8 t, bytes32 x)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encode(ShieldedSendAdapter.SendAction(m, p, pre, s, e, t, x, 100));
    }

    // ------------------------------------------------------------------ exit path for action-created notes

    /// The target pool's ASP root is NEVER set (the ASP never approves anything), so the recipient's new note
    /// cannot be withdrawn with a proof. Its exit owner still gets the full value through the adapter's ragequit.
    function test_realProof_aspNeverApproves_exitOwnerRagequitsFullValue() public {
        P memory f = _p("sendToTarget");
        _run(f);
        assertEq(target.aspRoot(), 0, "ASP never approved anything in the target pool");
        uint256 amount = f.pub[2] - f.w.relayFee;
        uint256 value = amount - amount * FEE_BPS / 10_000;
        uint256 label = uint256(keccak256(abi.encodePacked(target.SCOPE(), uint256(1)))) % source.SNARK_SCALAR_FIELD();
        assertEq(target.depositors(label), address(send));
        assertEq(send.exitCommitmentOf(address(target), label), vm.parseJsonBytes32(fx, ".exit.commitment"));
        bytes32 salt = vm.parseJsonBytes32(fx, ".exit.salt");
        address owner = _a("exitOwner");
        // circuit revision 2 (RT2-P-07): a ragequit proof made for depositor = the adapter; no nullifier / secret
        (uint256[24] memory rq, uint256[5] memory pub) = _rq("exitBob");
        uint256[24] memory ep = _asExitProof(rq);
        assertEq(pub[2], value);
        assertEq(pub[3], label);
        assertEq(pub[4], target.ragequitContext(address(send)));

        // the pool's own ragequit is closed to everyone but the depositor (the adapter)
        vm.prank(owner);
        vm.expectRevert(PrivacyPoolBase.NotDepositor.selector);
        target.ragequit(rq, pub);
        // anyone else, even with the observed proof and the right salt, cannot use the exit
        vm.prank(makeAddr("thief"));
        vm.expectRevert(ShieldedExitT.NotExitOwner.selector);
        send.exitRagequit(address(target), ep, pub, salt);
        // wrong salt
        vm.prank(owner);
        vm.expectRevert(ShieldedExitT.NotExitOwner.selector);
        send.exitRagequit(address(target), ep, pub, bytes32(uint256(salt) ^ 1));
        // a proof whose context names another depositor (here: the exit owner) is refused by the pool
        uint256[5] memory wrongCtx = [pub[0], pub[1], pub[2], pub[3], pub[4]]; // copy (memory arrays alias)
        wrongCtx[4] = target.ragequitContext(owner);
        vm.prank(owner);
        vm.expectRevert(PrivacyPoolBase.ContextMismatch.selector);
        send.exitRagequit(address(target), ep, wrongCtx, salt);
        // an inflated value breaks the proof
        uint256[5] memory inflated = [pub[0], pub[1], pub[2], pub[3], pub[4]]; // copy (memory arrays alias)
        inflated[2] = value + 1;
        vm.prank(owner);
        vm.expectRevert(PrivacyPoolBase.InvalidProof.selector);
        send.exitRagequit(address(target), ep, inflated, salt);

        uint256 liab = target.totalNoteValue();
        vm.prank(owner);
        send.exitRagequit(address(target), ep, pub, salt);
        assertEq(owner.balance, value, "exit owner did not receive the full note value");
        assertEq(address(send).balance, 0, "adapter retained funds");
        assertEq(target.totalNoteValue(), liab - value);
        assertEq(send.exitCommitmentOf(address(target), label), bytes32(0));
        vm.prank(owner);
        vm.expectRevert(ShieldedExitT.NoExitCommitment.selector);
        send.exitRagequit(address(target), ep, pub, salt);
        _solvent(target);
    }
}
