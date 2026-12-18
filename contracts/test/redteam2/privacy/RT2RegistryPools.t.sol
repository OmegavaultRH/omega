// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Red team 2 (2026-12-15), privacy track: permissionless registry, pool/adapter trust boundaries.

import {RegistryFixture} from "../../privacy/PrivacyPoolRegistry.t.sol";
import {PrivacyPoolRegistry} from "../../../src/privacy/PrivacyPoolRegistry.sol";
import {PrivacyPoolBase} from "../../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../../src/privacy/OmegaPrivacyPool.sol";
import {ShieldedSendAdapter, IERC5564Announcer} from "../../../src/privacy/actions/ShieldedSendAdapter.sol";
import {ShieldedExit} from "../../../src/privacy/actions/ShieldedExit.sol";
import {IShieldedPoolRegistry, IShieldedRagequitPool} from "../../../src/privacy/interfaces/IShieldedAction.sol";
import {preimageRagequit} from "../../privacy/RagequitTestSupport.sol";
import {IOmegaFeeConfig} from "../../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {IWithdrawVerifier, IWithdrawPQVerifier} from "../../../src/privacy/interfaces/IPoseidon.sol";
import {TestOnlyAcceptAllWithdrawVerifier, TestOnlyAcceptAllWithdrawPQVerifier} from "../../privacy/PrivacyMocks.sol";

contract RT2RegistryPoolsTest is RegistryFixture {
    PrivacyPoolRegistry internal reg;
    ShieldedSendAdapter internal send;
    address internal attacker = makeAddr("attacker");
    address internal attackerPostman = makeAddr("attackerPostman");
    address internal relayer = makeAddr("relayer");

    function setUp() public {
        _baseRegistrySetUp();
        reg = _newRegistry(
            IWithdrawVerifier(address(new TestOnlyAcceptAllWithdrawVerifier())),
            IWithdrawPQVerifier(address(new TestOnlyAcceptAllWithdrawPQVerifier()))
        );
        send = new ShieldedSendAdapter(
            IShieldedPoolRegistry(address(reg)), IERC5564Announcer(address(0)), IOmegaFeeConfig(address(0)), address(0)
        );
    }

    function _cfg(address postman_) internal view returns (PrivacyPoolRegistry.PoolConfig memory) {
        return PrivacyPoolRegistry.PoolConfig({
            asset: address(0), vettingFeeBps: 0, feeSink: address(sink), aspPostman: postman_, minDeposit: 0.01 ether
        });
    }

    function _spend(OmegaPrivacyPool p, PrivacyPoolBase.Withdrawal memory w, uint256 value, uint256 nh) internal {
        uint256[6] memory pub = [0, nh, value, p.currentRoot(), p.aspRoot(), p.computeContext(w)];
        uint256[24] memory proof;
        vm.prank(w.processor);
        p.withdraw(w, proof, pub);
    }

    /// RT2-P-04 (Low, design): pool creation is permissionless, so `isRegistered` is NOT a vetting signal. An
    /// attacker creates a registered pool for the same asset with ITSELF as ASP postman, approves its own (e.g.
    /// stolen) deposit, and spends it through ShieldedSendAdapter MODE_NOTE into the OFFICIAL pool. The new note's
    /// on-chain depositor is the adapter, exactly like an honest private send. Funds are never at risk, but an
    /// official ASP that approves adapter-created labels without tracing the source pool launders the deposit.
    function test_RT2_P04_attackerPostmanPool_feedsOfficialPool() public {
        OmegaPrivacyPool official = OmegaPrivacyPool(payable(reg.createPool(_cfg(postman))));
        vm.prank(attacker);
        OmegaPrivacyPool dirty = OmegaPrivacyPool(payable(reg.createPool(_cfg(attackerPostman))));
        assertTrue(reg.isRegistered(address(dirty)), "attacker pool is registered");
        assertEq(reg.getPool(address(dirty)).asset, reg.getPool(address(official)).asset);

        vm.deal(attacker, 10 ether);
        vm.prank(attacker);
        dirty.deposit{value: 10 ether}(address(0), 10 ether, 777);
        vm.prank(attackerPostman);
        dirty.setAspRoot(12345, "self-approved"); // the attacker's own association set

        bytes memory data = send.encodeNote(address(official), 888, keccak256(abi.encode(attacker, bytes32("s"))), 100);
        PrivacyPoolBase.Withdrawal memory w = PrivacyPoolBase.Withdrawal({
            processor: relayer, recipient: address(send), feeRecipient: relayer, relayFee: 0, data: data
        });
        uint256 nonceBefore = official.depositNonce();
        _spend(dirty, w, 9.95 ether, 4242);

        uint256 label = uint256(keccak256(abi.encodePacked(official.SCOPE(), nonceBefore + 1))) % official.SNARK_SCALAR_FIELD();
        assertEq(official.depositors(label), address(send), "official note's depositor is the adapter, not the attacker");
        assertEq(official.totalNoteValue(), 9.95 ether - 9.95 ether * 50 / 10_000);
        // Defence that DOES hold: the official postman alone decides; the label is not spendable until it approves it,
        // and only the attacker-chosen exit owner can ragequit it (publicly).
        assertEq(send.exitCommitmentOf(address(official), label), keccak256(abi.encode(attacker, bytes32("s"))));
    }

    /// RT2-P-05 (Info): front-running the founder's `createPool` with the exact intended config (official postman)
    /// makes the founder's transaction revert DuplicatePool. The squatted pool is the identical contract (same CREATE2
    /// address the registry predicts, same immutables); `creator` is only a record and grants nothing. Deploy scripts
    /// do not create pools, so the 80-step deploy is unaffected; the post-deploy runbook must treat DuplicatePool as
    /// "pool already exists, use latestPool(configKey)".
    function test_RT2_P05_createPoolSquatting_isHarmless() public {
        PrivacyPoolRegistry.PoolConfig memory c = _cfg(postman);
        address predicted = reg.predictPoolAddress(PrivacyPoolRegistry.PoolKind.Classical, c);
        vm.prank(attacker);
        address squat = reg.createPool(c);
        assertEq(squat, predicted, "same address the founder expected");
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.DuplicatePool.selector, squat));
        reg.createPool(c);
        assertEq(reg.latestPool(reg.configKey(PrivacyPoolRegistry.PoolKind.Classical, c)), squat);
        assertEq(OmegaPrivacyPool(payable(squat)).ASP_POSTMAN(), postman);
        assertEq(reg.getPool(squat).creator, attacker);
        // The pool has no owner surface: the creator cannot even set the ASP root.
        vm.prank(attacker);
        vm.expectRevert(PrivacyPoolBase.NotPostman.selector);
        OmegaPrivacyPool(payable(squat)).setAspRoot(1, "");
    }

    /// RT2-P-06 (defence): an exit registered by one adapter cannot be used through another adapter, a fake pool, or
    /// by someone replaying the exit owner's (public) salt from the mempool.
    function test_RT2_P06_exitCommitmentIsAdapterPoolAndOwnerBound() public {
        OmegaPrivacyPool official = OmegaPrivacyPool(payable(reg.createPool(_cfg(postman))));
        vm.deal(address(this), 1 ether);
        official.deposit{value: 1 ether}(address(0), 1 ether, 777);
        vm.prank(postman);
        official.setAspRoot(5, "");
        address owner_ = makeAddr("exitOwner");
        bytes32 salt = bytes32("salt");
        uint256 label;
        uint256 value = 0.5 ether - 0.5 ether * 50 / 10_000;
        uint256[24] memory ep;
        uint256[5] memory pub;
        {
            uint256 n = 11;
            uint256 s = 22;
            bytes memory data =
                send.encodeNote(address(official), h2.poseidon([n, s]), keccak256(abi.encode(owner_, salt)), 100);
            PrivacyPoolBase.Withdrawal memory w = PrivacyPoolBase.Withdrawal({
                processor: relayer, recipient: address(send), feeRecipient: relayer, relayFee: 0, data: data
            });
            uint256 nonceBefore = official.depositNonce();
            _spend(official, w, 0.5 ether, 99);
            label = uint256(keccak256(abi.encodePacked(official.SCOPE(), nonceBefore + 1))) % official.SNARK_SCALAR_FIELD();
            (ep, pub) = _exitArgs(official, address(send), value, label, n, s);
        }

        // another adapter instance (same code) has no record
        ShieldedSendAdapter other = new ShieldedSendAdapter(
            IShieldedPoolRegistry(address(reg)), IERC5564Announcer(address(0)), IOmegaFeeConfig(address(0)), address(0)
        );
        vm.prank(owner_);
        vm.expectRevert(ShieldedExit.NoExitCommitment.selector);
        other.exitRagequit(address(official), ep, pub, salt);
        // mempool copy by a front-runner
        vm.prank(attacker);
        vm.expectRevert(ShieldedExit.NotExitOwner.selector);
        send.exitRagequit(address(official), ep, pub, salt);
        // a fake "pool" address with the same label
        vm.prank(owner_);
        vm.expectRevert(ShieldedExit.NoExitCommitment.selector);
        send.exitRagequit(address(this), ep, pub, salt);
        // the real owner
        vm.prank(owner_);
        send.exitRagequit(address(official), ep, pub, salt);
        assertEq(owner_.balance, value);
        // single use
        vm.prank(owner_);
        vm.expectRevert(ShieldedExit.NoExitCommitment.selector);
        send.exitRagequit(address(official), ep, pub, salt);
    }

    function _exitArgs(OmegaPrivacyPool p, address adapter, uint256 value, uint256 label, uint256 n, uint256 s)
        internal
        view
        returns (uint256[24] memory ep, uint256[5] memory pub)
    {
        uint256[24] memory rq;
        (rq, pub) = preimageRagequit(h1, h2, h3, p, adapter, value, label, n, s);
        ep = rq;
    }
}
