// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {VaultTestBase} from "./VaultTestBase.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {OmegaVaultTypes as T} from "../../src/vault/OmegaVaultTypes.sol";
import {OmegaSafeERC20} from "../../src/vault/OmegaSafeERC20.sol";
import {
    TestToken,
    FalseReturnToken,
    NoReturnToken,
    FeeOnTransferToken,
    ReentrantToken
} from "./mocks/Tokens_TESTONLY.sol";
import {
    CallTarget_TESTONLY,
    ReentrantRecipient_TESTONLY,
    RejectingRecipient_TESTONLY
} from "./mocks/Targets_TESTONLY.sol";

contract OmegaVaultTest is VaultTestBase {
    TestToken internal token;
    CallTarget_TESTONLY internal target;

    function setUp() public override {
        super.setUp();
        token = new TestToken();
        token.mint(address(vault), 1_000e18);
        target = new CallTarget_TESTONLY();
    }

    // =========================================================== deposits

    function test_depositNative_fromAnyone() public {
        vm.deal(creator, 5 ether);
        uint256 before = address(vault).balance;
        vm.prank(creator);
        (bool ok,) = address(vault).call{value: 5 ether}("");
        assertTrue(ok);
        assertEq(address(vault).balance, before + 5 ether);
    }

    function test_depositERC20_fromClassicalWallet() public {
        token.mint(creator, 50e18);
        vm.startPrank(creator);
        token.approve(address(vault), 50e18);
        vault.depositERC20(address(token), 50e18);
        vm.stopPrank();
        assertEq(token.balanceOf(address(vault)), 1_050e18);
        assertEq(vault.nonce(), 0, "deposits do not touch the nonce");
    }

    // =========================================================== transfers

    function test_transferNative() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 3 ether, alice);
        vm.prank(relayer);
        vault.transfer(a, _auth(vault, dev1, a));
        assertEq(alice.balance, 3 ether);
        assertEq(vault.nonce(), 1);
    }

    function test_transferERC20() public {
        T.Action memory a = _transferAction(vault, dev1, address(token), 10e18, alice);
        vault.transfer(a, _auth(vault, dev1, a));
        assertEq(token.balanceOf(alice), 10e18);
        assertEq(token.balanceOf(address(vault)), 990e18);
    }

    function test_transfer_toSelfOrZeroRejected() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1, address(vault));
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.InvalidRecipient.selector);
        vault.transfer(a, au);
        a.recipient = address(0);
        au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.InvalidRecipient.selector);
        vault.transfer(a, au);
    }

    function test_transfer_rejectingRecipientReverts() public {
        RejectingRecipient_TESTONLY r = new RejectingRecipient_TESTONLY();
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, address(r));
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.NativeTransferFailed.selector);
        vault.transfer(a, au);
        assertEq(vault.nonce(), 0, "failed action does not consume nonce");
    }

    // =========================================================== replay & domain binding

    function test_replay_sameNonceRejected() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        vault.transfer(a, au);
        vm.expectRevert(OmegaVault.BadNonce.selector);
        vault.transfer(a, au);
        assertEq(alice.balance, 1 ether);
    }

    function test_replay_futureNonceRejected() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        a.nonce = 5;
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.BadNonce.selector);
        vault.transfer(a, au);
    }

    function test_replay_resubmitWithAdjustedNonceFailsSignature() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        vault.transfer(a, au);
        a.nonce = 1; // attacker bumps the nonce but cannot re-sign
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transfer(a, au);
    }

    function test_crossChainReplay() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, dev1, a); // signed for chain 46630
        vm.chainId(4663);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transfer(a, au);
        vm.chainId(46630);
        vault.transfer(a, au);
        assertEq(alice.balance, 1 ether);
    }

    function test_wrongVault() public {
        OmegaVault v2 = _createVault(dev1, rec, DELAY, bytes32("salt-1")); // same device in two vaults
        vm.deal(address(v2), 10 ether);
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        v2.transfer(a, au);
        assertEq(address(v2).balance, 10 ether);
    }

    function test_expired() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.warp(a.expiry + 1);
        vm.expectRevert(OmegaVault.Expired.selector);
        vault.transfer(a, au);
    }

    function test_expiryIsInclusive() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.warp(a.expiry);
        vault.transfer(a, au);
    }

    // =========================================================== malformed inputs

    function test_malformedSignatureLength() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        bytes memory good = au.signature;
        au.signature = _slice(good, 3308);
        vm.expectRevert(OmegaVault.MalformedSignature.selector);
        vault.transfer(a, au);
        au.signature = bytes.concat(good, hex"00");
        vm.expectRevert(OmegaVault.MalformedSignature.selector);
        vault.transfer(a, au);
        au.signature = "";
        vm.expectRevert(OmegaVault.MalformedSignature.selector);
        vault.transfer(a, au);
    }

    function test_malformedPubkeyLength() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        au.pubkey = _slice(dev1.pk, 1951);
        vm.expectRevert(OmegaVault.MalformedPublicKey.selector);
        vault.transfer(a, au);
    }

    function test_bitFlippedSignatureRejected() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        au.signature[0] ^= 0x01;
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transfer(a, au);
        au.signature[0] ^= 0x01;
        au.signature[3308] ^= 0x80; // padding region (would be the hint bytes in ML-DSA)
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transfer(a, au);
    }

    function test_pubkeyNotMatchingDeclaredHash() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        au.pubkey = dev2.pk;
        vm.expectRevert(OmegaVault.KeyMismatch.selector);
        vault.transfer(a, au);
    }

    function test_unknownDeviceRejected() public {
        T.Action memory a = _transferAction(vault, attacker, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, attacker, a);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.transfer(a, au);
    }

    function test_wrongActionTypeForEntryPoint() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        a.actionType = T.APPROVE;
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.WrongActionType.selector);
        vault.transfer(a, au);
    }

    function test_nonCanonicalFieldsRejected() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        a.extra = bytes32(uint256(1));
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.NonCanonical.selector);
        vault.transfer(a, au);
    }

    // =========================================================== classical-only attempts

    /// The user's classical wallet (vault creator, gas payer, depositor) has NO authority.
    function test_classicalOwnerCannotWithdraw() public {
        vm.startPrank(creator);
        // 1. Self-made key that was never enrolled.
        T.Action memory a = _transferAction(vault, attacker, address(0), 100 ether, creator);
        T.Auth memory au = _auth(vault, attacker, a);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.transfer(a, au);
        // 2. Correct (public) device pubkey, but a signature the creator can produce without the PQ key.
        a = _transferAction(vault, dev1, address(0), 100 ether, creator);
        au = T.Auth(dev1.pk, abi.encodePacked(keccak256("ecdsa-ish"), new bytes(3277)), 0);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transfer(a, au);
        // 3. ERC-20 and approve.
        a = _transferAction(vault, dev1, address(token), 1e18, creator);
        au.signature = new bytes(3309);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transfer(a, au);
        vm.stopPrank();
        assertEq(address(vault).balance, 100 ether);
        assertEq(token.balanceOf(address(vault)), 1_000e18);
    }

    function test_classicalOwnerCannotEnroll() public {
        vm.startPrank(creator);
        // Creator tries to enroll the attacker key with a self-made "authorization".
        T.Action memory a = _base(vault, dev1, T.ENROLL_DEVICE);
        a.dataHash = attacker.kh;
        a.extra = CHALLENGE;
        T.KeyProof memory pop = T.KeyProof(
            attacker.pk, _sig(attacker, _possession(address(vault), T.ROLE_DEVICE, attacker.kh, CHALLENGE))
        );
        T.Auth memory au = T.Auth(dev1.pk, new bytes(3309), 0);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.enrollDevice(a, au, pop);
        // Attacker key signs its own enrollment.
        a.deviceKeyHash = attacker.kh;
        au = _auth(vault, attacker, a);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.enrollDevice(a, au, pop);
        vm.stopPrank();
        assertFalse(vault.isDeviceActive(attacker.kh));
    }

    function test_classicalOwnerCannotTouchRecovery() public {
        vm.startPrank(creator);
        vm.expectRevert(OmegaVault.NoPendingRecovery.selector);
        vault.finalizeRecovery();
        T.Action memory a = _base(vault, dev1, T.CANCEL_RECOVERY);
        vm.expectRevert(OmegaVault.NoPendingRecovery.selector);
        vault.cancelRecovery(a, T.Auth(dev1.pk, new bytes(3309), 0));
        vm.stopPrank();
    }

    function test_noAdminSurface() public {
        string[8] memory fns = [
            "owner()",
            "admin()",
            "upgradeTo(address)",
            "pause()",
            "setVerifier(address)",
            "transferOwnership(address)",
            "initialize(bytes32)",
            "emergencyWithdraw(address)"
        ];
        for (uint256 i; i < fns.length; i++) {
            vm.prank(creator);
            (bool ok,) = address(vault).call(abi.encodeWithSignature(fns[i], address(creator)));
            assertFalse(ok, fns[i]);
            (ok,) = address(factory).call(abi.encodeWithSignature(fns[i], address(creator)));
            assertFalse(ok, fns[i]);
        }
        assertEq(address(vault.verifier()), address(mock));
    }

    // =========================================================== device enrollment

    function test_enroll_thenNewDeviceCanAct() public {
        _enroll(vault, dev1, dev2, keccak256("c1"));
        assertTrue(vault.isDeviceActive(dev2.kh));
        assertEq(vault.activeDeviceCount(), 2);
        T.Action memory a = _transferAction(vault, dev2, address(0), 1 ether, alice);
        vault.transfer(a, _auth(vault, dev2, a));
        assertEq(alice.balance, 1 ether);
    }

    function test_enroll_requiresPossessionProof() public {
        T.Action memory a = _base(vault, dev1, T.ENROLL_DEVICE);
        a.dataHash = dev2.kh;
        a.extra = keccak256("c1");
        T.Auth memory au = _auth(vault, dev1, a);
        // PoP over a different challenge.
        T.KeyProof memory pop =
            T.KeyProof(dev2.pk, _sig(dev2, _possession(address(vault), T.ROLE_DEVICE, dev2.kh, keccak256("c2"))));
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.enrollDevice(a, au, pop);
        // PoP signed by another key.
        pop = T.KeyProof(dev2.pk, _sig(dev3, _possession(address(vault), T.ROLE_DEVICE, dev2.kh, keccak256("c1"))));
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.enrollDevice(a, au, pop);
        // PoP with the recovery role (role confusion).
        pop = T.KeyProof(dev2.pk, _sig(dev2, _possession(address(vault), T.ROLE_RECOVERY, dev2.kh, keccak256("c1"))));
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.enrollDevice(a, au, pop);
        // PoP for another vault.
        pop = T.KeyProof(dev2.pk, _sig(dev2, _possession(address(0xBEEF), T.ROLE_DEVICE, dev2.kh, keccak256("c1"))));
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.enrollDevice(a, au, pop);
        // Proof key differs from the hash the device approved.
        pop = T.KeyProof(dev3.pk, _sig(dev3, _possession(address(vault), T.ROLE_DEVICE, dev3.kh, keccak256("c1"))));
        vm.expectRevert(OmegaVault.KeyMismatch.selector);
        vault.enrollDevice(a, au, pop);
        assertFalse(vault.isDeviceActive(dev2.kh));
        assertEq(vault.nonce(), 0);
    }

    function test_enroll_zeroChallengeRejected() public {
        T.Action memory a = _base(vault, dev1, T.ENROLL_DEVICE);
        a.dataHash = dev2.kh;
        T.KeyProof memory pop =
            T.KeyProof(dev2.pk, _sig(dev2, _possession(address(vault), T.ROLE_DEVICE, dev2.kh, bytes32(0))));
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.NonCanonical.selector);
        vault.enrollDevice(a, au, pop);
    }

    function test_enroll_duplicateAndRecoveryKeyRejected() public {
        _enroll(vault, dev1, dev2, keccak256("c1"));
        T.Action memory a = _base(vault, dev1, T.ENROLL_DEVICE);
        a.dataHash = dev2.kh;
        a.extra = keccak256("c2");
        T.KeyProof memory pop =
            T.KeyProof(dev2.pk, _sig(dev2, _possession(address(vault), T.ROLE_DEVICE, dev2.kh, keccak256("c2"))));
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.KeyAlreadyKnown.selector);
        vault.enrollDevice(a, au, pop);

        a.dataHash = rec.kh;
        pop = T.KeyProof(rec.pk, _sig(rec, _possession(address(vault), T.ROLE_DEVICE, rec.kh, keccak256("c2"))));
        au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.InvalidKeyHash.selector);
        vault.enrollDevice(a, au, pop);
    }

    function test_enroll_pairingPayloadReplayRejected() public {
        T.Action memory a = _base(vault, dev1, T.ENROLL_DEVICE);
        a.dataHash = dev2.kh;
        a.extra = keccak256("c1");
        T.KeyProof memory pop =
            T.KeyProof(dev2.pk, _sig(dev2, _possession(address(vault), T.ROLE_DEVICE, dev2.kh, keccak256("c1"))));
        T.Auth memory au = _auth(vault, dev1, a);
        vault.enrollDevice(a, au, pop);
        vm.expectRevert(OmegaVault.KeyAlreadyKnown.selector);
        vault.enrollDevice(a, au, pop);
    }

    // =========================================================== revocation

    function test_revokedDeviceCannotAuthorize() public {
        _enroll(vault, dev1, dev2, keccak256("c1"));
        _revoke(vault, dev1, dev2.kh);
        assertFalse(vault.isDeviceActive(dev2.kh));
        (uint8 status,) = vault.deviceInfo(dev2.kh);
        assertEq(status, 2);
        T.Action memory a = _transferAction(vault, dev2, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, dev2, a);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.transfer(a, au);
    }

    /// A payload pre-signed by a device before it was revoked is dead after revocation.
    function test_revoke_presignedPayloadDies() public {
        _enroll(vault, dev1, dev2, keccak256("c1"));
        // dev2 (about to be stolen) pre-signs a drain for the nonce AFTER the revocation.
        T.Action memory drain = _transferAction(vault, dev2, address(0), 100 ether, alice);
        drain.nonce = vault.nonce() + 1;
        T.Auth memory drainAuth = _auth(vault, dev2, drain);
        _revoke(vault, dev1, dev2.kh);
        assertEq(vault.nonce(), drain.nonce);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.transfer(drain, drainAuth);
    }

    /// A revocation consumes the nonce: any other payload signed for that nonce is invalidated.
    function test_revoke_invalidatesCompetingPayloadAtSameNonce() public {
        _enroll(vault, dev1, dev2, keccak256("c1"));
        T.Action memory drain = _transferAction(vault, dev2, address(0), 100 ether, alice);
        T.Auth memory drainAuth = _auth(vault, dev2, drain);
        _revoke(vault, dev1, dev2.kh); // lands first
        vm.expectRevert(OmegaVault.BadNonce.selector);
        vault.transfer(drain, drainAuth);
    }

    function test_revokedKeyCannotBeReenrolled() public {
        _enroll(vault, dev1, dev2, keccak256("c1"));
        _revoke(vault, dev1, dev2.kh);
        T.Action memory a = _base(vault, dev1, T.ENROLL_DEVICE);
        a.dataHash = dev2.kh;
        a.extra = keccak256("c9");
        T.KeyProof memory pop =
            T.KeyProof(dev2.pk, _sig(dev2, _possession(address(vault), T.ROLE_DEVICE, dev2.kh, keccak256("c9"))));
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.KeyAlreadyKnown.selector);
        vault.enrollDevice(a, au, pop);
    }

    function test_revoke_lastDeviceRejected() public {
        T.Action memory a = _base(vault, dev1, T.REVOKE_DEVICE);
        a.dataHash = dev1.kh;
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.LastDevice.selector);
        vault.revokeDevice(a, au);
    }

    function test_revoke_self() public {
        _enroll(vault, dev1, dev2, keccak256("c1"));
        _revoke(vault, dev2, dev2.kh);
        assertFalse(vault.isDeviceActive(dev2.kh));
        assertTrue(vault.isDeviceActive(dev1.kh));
        assertEq(vault.activeDeviceCount(), 1);
    }

    function test_revoke_unknownOrInactiveRejected() public {
        _enroll(vault, dev1, dev2, keccak256("c1"));
        T.Action memory a = _base(vault, dev1, T.REVOKE_DEVICE);
        a.dataHash = dev3.kh;
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.revokeDevice(a, au);
    }

    // =========================================================== recovery

    function _recoveryReq(Key memory newDev, bytes32 challenge)
        internal
        view
        returns (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np)
    {
        r = T.RecoveryRequest(newDev.kh, challenge, vault.recoveryNonce(), uint64(block.timestamp + 1 days));
        rp = T.KeyProof(rec.pk, _sig(rec, _recoveryDigest(address(vault), vault.recoveryKeyHash(), r)));
        np = T.KeyProof(newDev.pk, _sig(newDev, _possession(address(vault), T.ROLE_DEVICE, newDev.kh, challenge)));
    }

    function test_recovery_timelockThenFinalize() public {
        _enroll(vault, dev1, dev2, keccak256("c1"));
        (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np) = _recoveryReq(dev3, keccak256("rc"));
        vm.prank(relayer);
        vault.initiateRecovery(r, rp, np);
        (bytes32 pendingKey, uint64 executeAfter) = vault.pendingRecovery();
        assertEq(pendingKey, dev3.kh);
        assertEq(executeAfter, block.timestamp + DELAY);

        // Devices keep working during the delay.
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        vault.transfer(a, _auth(vault, dev1, a));

        vm.warp(executeAfter - 1);
        vm.expectRevert(OmegaVault.RecoveryNotReady.selector);
        vault.finalizeRecovery();
        vm.warp(executeAfter);
        vault.finalizeRecovery();

        assertFalse(vault.isDeviceActive(dev1.kh));
        assertFalse(vault.isDeviceActive(dev2.kh));
        assertTrue(vault.isDeviceActive(dev3.kh));
        assertEq(vault.activeDeviceCount(), 1);
        assertEq(vault.deviceEpoch(), 1);

        // Old device fails, new device works.
        a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.transfer(a, au);
        a = _transferAction(vault, dev3, address(0), 1 ether, alice);
        vault.transfer(a, _auth(vault, dev3, a));
        assertEq(alice.balance, 2 ether);
    }

    function test_recovery_noDelayFinalizesAtOnce() public {
        vault = _createVault(dev1, rec, 0, bytes32("salt-nodelay"));
        vm.deal(address(vault), 2 ether);
        (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np) = _recoveryReq(dev3, keccak256("rc0"));
        vm.prank(relayer);
        vault.initiateRecovery(r, rp, np);
        (, uint64 executeAfter) = vault.pendingRecovery();
        assertEq(executeAfter, block.timestamp, "no waiting time");
        vault.finalizeRecovery(); // same block
        assertFalse(vault.isDeviceActive(dev1.kh));
        assertTrue(vault.isDeviceActive(dev3.kh));
    }

    function test_recovery_cancelByAnyDevice() public {
        _enroll(vault, dev1, dev2, keccak256("c1"));
        (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np) = _recoveryReq(dev3, keccak256("rc"));
        vault.initiateRecovery(r, rp, np);
        T.Action memory c = _base(vault, dev2, T.CANCEL_RECOVERY);
        c.dataHash = dev3.kh;
        vault.cancelRecovery(c, _auth(vault, dev2, c));
        (, uint64 executeAfter) = vault.pendingRecovery();
        assertEq(executeAfter, 0);
        vm.warp(block.timestamp + DELAY + 1);
        vm.expectRevert(OmegaVault.NoPendingRecovery.selector);
        vault.finalizeRecovery();
        // The same signed recovery request cannot be replayed (recovery nonce consumed).
        vm.warp(r.expiry - 1 > block.timestamp ? r.expiry - 1 : block.timestamp);
        vm.expectRevert();
        vault.initiateRecovery(r, rp, np);
    }

    function test_recovery_requestReplayRejected() public {
        (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np) = _recoveryReq(dev3, keccak256("rc"));
        vault.initiateRecovery(r, rp, np);
        T.Action memory c = _base(vault, dev1, T.CANCEL_RECOVERY);
        c.dataHash = dev3.kh;
        vault.cancelRecovery(c, _auth(vault, dev1, c));
        vm.expectRevert(OmegaVault.BadNonce.selector);
        vault.initiateRecovery(r, rp, np);
    }

    function test_recovery_cancelMustNameThePendingKey() public {
        (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np) = _recoveryReq(dev3, keccak256("rc"));
        vault.initiateRecovery(r, rp, np);
        T.Action memory c = _base(vault, dev1, T.CANCEL_RECOVERY);
        c.dataHash = dev2.kh;
        T.Auth memory au = _auth(vault, dev1, c);
        vm.expectRevert(OmegaVault.NonCanonical.selector);
        vault.cancelRecovery(c, au);
    }

    function test_recovery_classicalCannotCancel() public {
        (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np) = _recoveryReq(dev3, keccak256("rc"));
        vault.initiateRecovery(r, rp, np);
        T.Action memory c = _base(vault, dev1, T.CANCEL_RECOVERY);
        c.dataHash = dev3.kh;
        vm.prank(creator);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.cancelRecovery(c, T.Auth(dev1.pk, new bytes(3309), 0));
    }

    function test_recovery_wrongKeyOrSignatureRejected() public {
        (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np) = _recoveryReq(dev3, keccak256("rc"));
        // Device key instead of recovery key.
        T.KeyProof memory bad = T.KeyProof(dev1.pk, _sig(dev1, _recoveryDigest(address(vault), dev1.kh, r)));
        vm.expectRevert(OmegaVault.KeyMismatch.selector);
        vault.initiateRecovery(r, bad, np);
        // Right key, signature over different request.
        T.RecoveryRequest memory r2 = T.RecoveryRequest(attacker.kh, r.challengeHash, r.recoveryNonce, r.expiry);
        bad = T.KeyProof(rec.pk, _sig(rec, _recoveryDigest(address(vault), rec.kh, r2)));
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.initiateRecovery(r, bad, np);
        // Expired request.
        vm.warp(r.expiry + 1);
        vm.expectRevert(OmegaVault.Expired.selector);
        vault.initiateRecovery(r, rp, np);
    }

    function test_recovery_alreadyPending() public {
        (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np) = _recoveryReq(dev3, keccak256("rc"));
        vault.initiateRecovery(r, rp, np);
        (r, rp, np) = _recoveryReq(dev2, keccak256("rc2"));
        vm.expectRevert(OmegaVault.RecoveryAlreadyPending.selector);
        vault.initiateRecovery(r, rp, np);
    }

    function test_recovery_newDeviceMustProvePossession() public {
        (T.RecoveryRequest memory r, T.KeyProof memory rp,) = _recoveryReq(dev3, keccak256("rc"));
        T.KeyProof memory np =
            T.KeyProof(dev3.pk, _sig(dev3, _possession(address(vault), T.ROLE_DEVICE, dev3.kh, keccak256("other"))));
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.initiateRecovery(r, rp, np);
    }

    function test_rotateRecovery_clearsPendingAndOldKeyStops() public {
        (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np) = _recoveryReq(dev3, keccak256("rc"));
        vault.initiateRecovery(r, rp, np);
        Key memory rec2 = _key("recovery-2");
        T.Action memory a = _base(vault, dev1, T.ROTATE_RECOVERY);
        a.dataHash = rec2.kh;
        a.amount = 3 days;
        a.extra = keccak256("rot");
        T.KeyProof memory pop =
            T.KeyProof(rec2.pk, _sig(rec2, _possession(address(vault), T.ROLE_RECOVERY, rec2.kh, keccak256("rot"))));
        vault.rotateRecovery(a, _auth(vault, dev1, a), pop);
        assertEq(vault.recoveryKeyHash(), rec2.kh);
        assertEq(vault.recoveryDelay(), 3 days);
        (, uint64 ea) = vault.pendingRecovery();
        assertEq(ea, 0);
        // Old recovery key can no longer start recovery.
        (r, rp, np) = _recoveryReq(dev2, keccak256("rc3"));
        rp = T.KeyProof(rec.pk, _sig(rec, _recoveryDigest(address(vault), rec.kh, r)));
        vm.expectRevert(OmegaVault.KeyMismatch.selector);
        vault.initiateRecovery(r, rp, np);
    }

    function test_rotateRecovery_delayBoundsAndRole() public {
        Key memory rec2 = _key("recovery-2");
        T.Action memory a = _base(vault, dev1, T.ROTATE_RECOVERY);
        a.dataHash = rec2.kh;
        a.amount = 91 days; // above MAX_RECOVERY_DELAY
        a.extra = keccak256("rot");
        T.KeyProof memory pop =
            T.KeyProof(rec2.pk, _sig(rec2, _possession(address(vault), T.ROLE_RECOVERY, rec2.kh, keccak256("rot"))));
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.InvalidDelay.selector);
        vault.rotateRecovery(a, au, pop);
        a.amount = 7 days;
        au = _auth(vault, dev1, a);
        // Device-role possession proof cannot be used for the recovery role.
        pop = T.KeyProof(rec2.pk, _sig(rec2, _possession(address(vault), T.ROLE_DEVICE, rec2.kh, keccak256("rot"))));
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.rotateRecovery(a, au, pop);
    }

    // =========================================================== reentrancy

    function test_reentrantToken_cannotReenter() public {
        ReentrantToken rt = new ReentrantToken();
        rt.mint(address(vault), 100e18);
        // A second, validly signed action for the next nonce, which the token tries to run mid-transfer.
        T.Action memory first = _transferAction(vault, dev1, address(rt), 1e18, alice);
        T.Action memory second = _transferAction(vault, dev1, address(0), 50 ether, alice);
        second.nonce = 1;
        rt.setHook(address(vault), abi.encodeCall(OmegaVault.transfer, (second, _auth(vault, dev1, second))));
        vault.transfer(first, _auth(vault, dev1, first));
        assertTrue(rt.hookAttempted());
        assertFalse(rt.hookSucceeded());
        assertEq(bytes4(rt.hookRevertData()), OmegaVault.Reentrancy.selector);
        assertEq(alice.balance, 0);
        assertEq(vault.nonce(), 1);
    }

    function test_reentrantNativeRecipient_cannotReenter() public {
        ReentrantRecipient_TESTONLY rr = new ReentrantRecipient_TESTONLY();
        T.Action memory first = _transferAction(vault, dev1, address(0), 1 ether, address(rr));
        T.Action memory second = _transferAction(vault, dev1, address(0), 50 ether, address(rr));
        second.nonce = 1;
        rr.set(address(vault), abi.encodeCall(OmegaVault.transfer, (second, _auth(vault, dev1, second))));
        vault.transfer(first, _auth(vault, dev1, first));
        assertTrue(rr.attempted());
        assertFalse(rr.succeeded());
        assertEq(bytes4(rr.revertData()), OmegaVault.Reentrancy.selector);
        assertEq(address(rr).balance, 1 ether);
    }

    function test_reentrantDeposit_blocked() public {
        ReentrantToken rt = new ReentrantToken();
        rt.mint(creator, 10e18);
        rt.setHook(address(vault), abi.encodeCall(OmegaVault.depositERC20, (address(rt), 1)));
        vm.startPrank(creator);
        rt.approve(address(vault), type(uint256).max);
        vault.depositERC20(address(rt), 5e18);
        vm.stopPrank();
        assertFalse(rt.hookSucceeded());
    }

    // =========================================================== token edge cases

    function test_falseReturnToken_reverts() public {
        FalseReturnToken ft = new FalseReturnToken();
        ft.mint(address(vault), 10e18);
        T.Action memory a = _transferAction(vault, dev1, address(ft), 1e18, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(abi.encodeWithSelector(OmegaSafeERC20.TokenCallFailed.selector, address(ft)));
        vault.transfer(a, au);
        assertEq(vault.nonce(), 0);
    }

    function test_noReturnToken_transferAndApprove() public {
        NoReturnToken nt = new NoReturnToken();
        nt.mint(address(vault), 10e18);
        T.Action memory a = _transferAction(vault, dev1, address(nt), 1e18, alice);
        vault.transfer(a, _auth(vault, dev1, a));
        assertEq(nt.balanceOf(alice), 1e18);
        // non-zero -> non-zero approve works through forceApprove reset.
        _approve(address(nt), relayer, 5);
        _approve(address(nt), relayer, 7);
        assertEq(nt.allowance(address(vault), relayer), 7);
    }

    function test_tokenWithoutCode_reverts() public {
        T.Action memory a = _transferAction(vault, dev1, address(0xdead), 1, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(abi.encodeWithSelector(OmegaSafeERC20.NotAContract.selector, address(0xdead)));
        vault.transfer(a, au);
    }

    function test_feeOnTransfer_depositAndWithdraw() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        fot.mint(creator, 100e18);
        vm.startPrank(creator);
        fot.approve(address(vault), 100e18);
        vm.expectEmit(true, true, false, true, address(vault));
        emit OmegaVault.Deposited(creator, address(fot), 100e18, 99e18);
        vault.depositERC20(address(fot), 100e18);
        vm.stopPrank();
        assertEq(fot.balanceOf(address(vault)), 99e18);
        T.Action memory a = _transferAction(vault, dev1, address(fot), 50e18, alice);
        vault.transfer(a, _auth(vault, dev1, a));
        assertEq(fot.balanceOf(address(vault)), 49e18, "vault debited the signed amount");
        assertEq(fot.balanceOf(alice), 49.5e18, "recipient receives amount minus token fee");
        // Cannot spend more than held: no unbacked liability.
        a = _transferAction(vault, dev1, address(fot), 50e18, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(abi.encodeWithSelector(OmegaSafeERC20.TokenCallFailed.selector, address(fot)));
        vault.transfer(a, au);
    }

    // =========================================================== approvals

    function _approve(address tkn, address spender, uint256 amount) internal {
        T.Action memory a = _base(vault, dev1, T.APPROVE);
        a.asset = tkn;
        a.recipient = spender;
        a.amount = amount;
        vault.approve(a, _auth(vault, dev1, a));
    }

    function test_approveExactThenRevoke() public {
        _approve(address(token), relayer, 25e18);
        assertEq(token.allowance(address(vault), relayer), 25e18);
        vm.prank(relayer);
        token.transferFrom(address(vault), relayer, 10e18);
        assertEq(token.allowance(address(vault), relayer), 15e18);
        _approve(address(token), relayer, 0); // revoke
        assertEq(token.allowance(address(vault), relayer), 0);
        vm.prank(relayer);
        vm.expectRevert(bytes("allowance"));
        token.transferFrom(address(vault), relayer, 1);
    }

    function test_unlimitedApprovalRejected() public {
        T.Action memory a = _base(vault, dev1, T.APPROVE);
        a.asset = address(token);
        a.recipient = relayer;
        a.amount = type(uint256).max;
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.UnlimitedApproval.selector);
        vault.approve(a, au);
    }

    function test_approveNativeOrSelfRejected() public {
        T.Action memory a = _base(vault, dev1, T.APPROVE);
        a.recipient = relayer;
        a.amount = 1;
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.NonCanonical.selector);
        vault.approve(a, au);
        a.asset = address(token);
        a.recipient = address(vault);
        au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.InvalidRecipient.selector);
        vault.approve(a, au);
    }

    // =========================================================== restricted execute

    function _execAction(address tgt, bytes memory data, uint256 value) internal view returns (T.Action memory a) {
        a = _base(vault, dev1, T.EXECUTE);
        a.target = tgt;
        a.amount = value;
        a.dataHash = keccak256(data);
    }

    function test_execute_allowlisted() public {
        _allow(vault, dev1, address(target), CallTarget_TESTONLY.store.selector, true);
        bytes memory data = abi.encodeCall(CallTarget_TESTONLY.store, (42));
        T.Action memory a = _execAction(address(target), data, 0.5 ether);
        bytes memory ret = vault.execute(a, _auth(vault, dev1, a), data);
        assertEq(abi.decode(ret, (uint256)), 84);
        assertEq(target.stored(), 42);
        assertEq(target.lastCaller(), address(vault));
        assertEq(target.lastValue(), 0.5 ether);
    }

    function test_execute_notAllowlisted() public {
        bytes memory data = abi.encodeCall(CallTarget_TESTONLY.store, (42));
        T.Action memory a = _execAction(address(target), data, 0);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.CallNotAllowed.selector);
        vault.execute(a, au, data);
    }

    function test_allowlistBypass_otherSelectorSameTarget() public {
        _allow(vault, dev1, address(target), CallTarget_TESTONLY.store.selector, true);
        bytes memory data = abi.encodeCall(CallTarget_TESTONLY.other, (1));
        T.Action memory a = _execAction(address(target), data, 0);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.CallNotAllowed.selector);
        vault.execute(a, au, data);
    }

    function test_allowlistBypass_sameSelectorOtherTarget() public {
        _allow(vault, dev1, address(target), CallTarget_TESTONLY.store.selector, true);
        CallTarget_TESTONLY t2 = new CallTarget_TESTONLY();
        bytes memory data = abi.encodeCall(CallTarget_TESTONLY.store, (1));
        T.Action memory a = _execAction(address(t2), data, 0);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.CallNotAllowed.selector);
        vault.execute(a, au, data);
    }

    function test_allowlistBypass_calldataSwap() public {
        _allow(vault, dev1, address(target), CallTarget_TESTONLY.store.selector, true);
        bytes memory signedData = abi.encodeCall(CallTarget_TESTONLY.store, (1));
        bytes memory swapped = abi.encodeCall(CallTarget_TESTONLY.store, (999));
        T.Action memory a = _execAction(address(target), signedData, 0);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.NonCanonical.selector);
        vault.execute(a, au, swapped);
        // Swapping dataHash too breaks the signature.
        a.dataHash = keccak256(swapped);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.execute(a, au, swapped);
    }

    function test_allowlistBypass_shortCalldata() public {
        _allow(vault, dev1, address(target), CallTarget_TESTONLY.store.selector, true);
        bytes memory data = hex"6057";
        T.Action memory a = _execAction(address(target), data, 0);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.CallNotAllowed.selector);
        vault.execute(a, au, data);
    }

    function test_allowlist_forbiddenSelectorsAndTargets() public {
        bytes4[8] memory sels = [
            bytes4(0x095ea7b3),
            0x39509351,
            0xa22cb465,
            0xd505accf,
            0x8fcbaf0c,
            0x87517c45,
            0x23b872dd,
            0xa9059cbb
        ];
        for (uint256 i; i < sels.length; i++) {
            T.Action memory a = _base(vault, dev1, T.SET_CALL_PERMISSION);
            a.target = address(token);
            a.extra = bytes32(sels[i]);
            a.amount = 1;
            T.Auth memory au = _auth(vault, dev1, a);
            vm.expectRevert(OmegaVault.ForbiddenSelector.selector);
            vault.setCallPermission(a, au);
        }
        address[3] memory bad = [address(vault), address(mock), address(0x1234)];
        for (uint256 i; i < bad.length; i++) {
            T.Action memory a = _base(vault, dev1, T.SET_CALL_PERMISSION);
            a.target = bad[i];
            a.extra = bytes32(CallTarget_TESTONLY.store.selector);
            a.amount = 1;
            T.Auth memory au = _auth(vault, dev1, a);
            vm.expectRevert(OmegaVault.ForbiddenTarget.selector);
            vault.setCallPermission(a, au);
        }
    }

    function test_allowlist_nonCanonicalSelectorEncoding() public {
        T.Action memory a = _base(vault, dev1, T.SET_CALL_PERMISSION);
        a.target = address(target);
        a.extra = bytes32(CallTarget_TESTONLY.store.selector) | bytes32(uint256(1));
        a.amount = 1;
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.NonCanonical.selector);
        vault.setCallPermission(a, au);
        a.extra = bytes32(CallTarget_TESTONLY.store.selector);
        a.amount = 2;
        au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.NonCanonical.selector);
        vault.setCallPermission(a, au);
    }

    function test_allowlist_disallowAfterAllow() public {
        _allow(vault, dev1, address(target), CallTarget_TESTONLY.store.selector, true);
        _allow(vault, dev1, address(target), CallTarget_TESTONLY.store.selector, false);
        bytes memory data = abi.encodeCall(CallTarget_TESTONLY.store, (42));
        T.Action memory a = _execAction(address(target), data, 0);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.CallNotAllowed.selector);
        vault.execute(a, au, data);
    }

    function test_execute_failingCallBubbles() public {
        _allow(vault, dev1, address(target), CallTarget_TESTONLY.boom.selector, true);
        bytes memory data = abi.encodeCall(CallTarget_TESTONLY.boom, ());
        T.Action memory a = _execAction(address(target), data, 0);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(abi.encodeWithSelector(OmegaVault.CallFailed.selector, abi.encodeWithSignature("Error(string)", "boom")));
        vault.execute(a, au, data);
        assertEq(vault.nonce(), 1 + 0, "only the allowlist action consumed a nonce");
    }

    // =========================================================== fees

    function test_fee_paidToSubmitter() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        a.maxFee = 0.01 ether;
        vm.prank(relayer);
        vault.transfer(a, _authFee(vault, dev1, a, 0.004 ether));
        assertEq(relayer.balance, 0.004 ether);
    }

    function test_fee_boundRecipientCannotBeFrontRun() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        a.maxFee = 0.01 ether;
        a.feeRecipient = relayer;
        address frontRunner = makeAddr("frontRunner");
        vm.prank(frontRunner);
        vault.transfer(a, _authFee(vault, dev1, a, 0.01 ether));
        assertEq(relayer.balance, 0.01 ether);
        assertEq(frontRunner.balance, 0);
    }

    function test_fee_aboveMaxRejected() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        a.maxFee = 0.01 ether;
        T.Auth memory au = _authFee(vault, dev1, a, 0.01 ether + 1);
        vm.expectRevert(OmegaVault.FeeTooHigh.selector);
        vault.transfer(a, au);
    }

    // =========================================================== digest vector (cross-language)

    /// Fixed vector for packages/crypto. Expected digest computed independently with `cast`
    /// (see docs/key-lifecycle.md §6.5). Verifying contract address fixed via vm.etch.
    function test_digestVector_matchesSpec() public {
        address fixedVault = 0x00000000000000000000000000000000000A11cE;
        vm.etch(fixedVault, address(vault).code);
        vm.chainId(46630);
        T.Action memory a;
        a.actionType = T.TRANSFER;
        a.deviceKeyHash = 0x1111111111111111111111111111111111111111111111111111111111111111;
        a.asset = address(0);
        a.amount = 1 ether;
        a.recipient = 0x2222222222222222222222222222222222222222;
        a.maxFee = 0;
        a.feeRecipient = address(0);
        a.nonce = 7;
        a.expiry = 1_900_000_000;
        bytes32 got = OmegaVault(payable(fixedVault)).actionDigest(a);
        assertEq(got, _actionDigest(fixedVault, a), "matches independent field-by-field encoding");
        assertEq(got, DIGEST_VECTOR_1, "matches cast-computed vector");
        assertEq(
            OmegaVault(payable(fixedVault)).domainSeparator(), DOMAIN_VECTOR_1, "domain separator vector"
        );
    }

    bytes32 internal constant DOMAIN_VECTOR_1 = 0xeacba95f4690155a2f761990eea3bb63e239dbbdf277e4dbb6d8d27cc46beda7;
    bytes32 internal constant DIGEST_VECTOR_1 = 0x19ef67fdb715460ee09376abee27ce8c6bfc439c019a57ef16d866f2b112bf24;

    // =========================================================== fuzz

    /// Any single-field mutation of a signed action must fail (signature or canonical checks).
    function testFuzz_mutatedFieldRejected(uint8 which, uint256 v) public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        a.maxFee = 0.01 ether;
        T.Auth memory au = _auth(vault, dev1, a);
        which = which % 11;
        if (which == 0) a.actionType = uint8(bound(v, 2, 255));
        else if (which == 1) a.deviceKeyHash = dev2.kh;
        else if (which == 2) a.asset = address(token);
        else if (which == 3) a.amount = a.amount == v ? v - 1 : v;
        else if (which == 4) a.recipient = address(uint160(bound(v, 1, type(uint160).max))) == alice ? relayer : address(uint160(bound(v, 1, type(uint160).max)));
        else if (which == 5) a.target = address(uint160(bound(v, 1, type(uint160).max)));
        else if (which == 6) a.dataHash = bytes32(bound(v, 1, type(uint256).max));
        else if (which == 7) a.extra = bytes32(bound(v, 1, type(uint256).max));
        else if (which == 8) a.maxFee = a.maxFee == v ? v + 1 : v;
        else if (which == 9) a.feeRecipient = address(uint160(bound(v, 1, type(uint160).max)));
        else a.expiry = uint64(bound(v, block.timestamp, type(uint64).max)) == a.expiry ? a.expiry + 1 : uint64(bound(v, block.timestamp, type(uint64).max));
        uint256 before = address(vault).balance;
        (bool ok,) = address(vault).call(abi.encodeCall(OmegaVault.transfer, (a, au)));
        assertFalse(ok);
        assertEq(address(vault).balance, before);
        assertEq(vault.nonce(), 0);
    }

    /// Conservation: vault balance + recipient balance is constant; amounts beyond balance revert.
    function testFuzz_transferConservation(uint256 amount, uint256 fee) public {
        amount = bound(amount, 0, 150 ether);
        fee = bound(fee, 0, 1 ether);
        T.Action memory a = _transferAction(vault, dev1, address(0), amount, alice);
        a.maxFee = fee;
        T.Auth memory au = _authFee(vault, dev1, a, fee);
        uint256 total = address(vault).balance;
        vm.prank(relayer);
        (bool ok,) = address(vault).call(abi.encodeCall(OmegaVault.transfer, (a, au)));
        if (amount + fee > total) {
            assertFalse(ok);
            assertEq(address(vault).balance, total);
        } else {
            assertTrue(ok);
            assertEq(alice.balance, amount);
            assertEq(relayer.balance, fee);
            assertEq(address(vault).balance + alice.balance + relayer.balance, total);
        }
    }

    function testFuzz_expiry(uint64 expiry, uint32 dt) public {
        expiry = uint64(bound(expiry, block.timestamp, block.timestamp + 365 days));
        T.Action memory a = _transferAction(vault, dev1, address(0), 1, alice);
        a.expiry = expiry;
        T.Auth memory au = _auth(vault, dev1, a);
        vm.warp(block.timestamp + dt);
        (bool ok,) = address(vault).call(abi.encodeCall(OmegaVault.transfer, (a, au)));
        assertEq(ok, block.timestamp <= expiry);
    }

    function testFuzz_randomSignatureNeverAuthorizes(bytes32 seed) public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        bytes memory sig = abi.encodePacked(seed, new bytes(3277));
        (bool ok,) = address(vault).call(abi.encodeCall(OmegaVault.transfer, (a, T.Auth(dev1.pk, sig, 0))));
        assertFalse(ok);
    }

    // =========================================================== helpers

    function _slice(bytes memory b, uint256 n) internal pure returns (bytes memory out) {
        out = new bytes(n);
        for (uint256 i; i < n; i++) {
            out[i] = b[i];
        }
    }
}
