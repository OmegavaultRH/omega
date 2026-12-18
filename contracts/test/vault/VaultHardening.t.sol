// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {KeyCheckHarness_TESTONLY} from "./redteam/RedTeamVault.t.sol";
import {VaultTestBase} from "./VaultTestBase.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {OmegaVaultTypes as T} from "../../src/vault/OmegaVaultTypes.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";

/// Pre-audit hardening: the length rule of OmegaPQKeyCheck must hold on
/// its own, also for blobs whose coefficients would pass the degenerate-key rule (Gambit survivor).
contract VaultHardeningTest is Test {
    KeyCheckHarness_TESTONLY internal kc;

    function setUp() public {
        kc = new KeyCheckHarness_TESTONLY();
    }

    function _strongBlob(uint256 len) internal pure returns (bytes memory pk) {
        pk = new bytes(len);
        // every 10-bit coefficient = 0x155 = 341, inside [64, 959]: bytes repeat 0x55
        for (uint256 i = 0; i < len; ++i) pk[i] = 0x55;
    }

    function test_keyCheck_lengthRule_isIndependent() public view {
        assertTrue(kc.isAcceptable(_strongBlob(1952)), "a strong 1952-byte key is accepted");
        assertGe(kc.largeT1Count(_strongBlob(1952)), 1536);
        assertFalse(kc.isAcceptable(_strongBlob(1953)), "one byte too long");
        assertFalse(kc.isAcceptable(_strongBlob(1951)), "one byte too short");
        assertFalse(kc.isAcceptable(_strongBlob(2592)), "ML-DSA-87 length");
        assertFalse(kc.isAcceptable(_strongBlob(1312)), "ML-DSA-44 length");
    }
}

/// Recovery nonce: every initiateRecovery consumes exactly the nonce it was signed for, also after a cancellation, so a
/// cancelled request (or any older one) can never be replayed.
contract VaultRecoveryNonceHardeningTest is VaultTestBase {
    function _req(Key memory newDev, bytes32 challenge)
        internal
        view
        returns (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np)
    {
        r = T.RecoveryRequest(newDev.kh, challenge, vault.recoveryNonce(), uint64(block.timestamp + 1 days));
        rp = T.KeyProof(rec.pk, _sig(rec, _recoveryDigest(address(vault), vault.recoveryKeyHash(), r)));
        np = T.KeyProof(newDev.pk, _sig(newDev, _possession(address(vault), T.ROLE_DEVICE, newDev.kh, challenge)));
    }

    function _cancel(bytes32 pending) internal {
        T.Action memory c = _base(vault, dev1, T.CANCEL_RECOVERY);
        c.dataHash = pending;
        vault.cancelRecovery(c, _auth(vault, dev1, c));
    }

    function test_recoveryNonce_advancesOncePerRequest_acrossCancels() public {
        assertEq(vault.recoveryNonce(), 0);
        (T.RecoveryRequest memory r1, T.KeyProof memory rp1, T.KeyProof memory np1) = _req(dev3, keccak256("rc1"));
        vault.initiateRecovery(r1, rp1, np1);
        assertEq(vault.recoveryNonce(), 1);
        _cancel(dev3.kh);

        (T.RecoveryRequest memory r2, T.KeyProof memory rp2, T.KeyProof memory np2) = _req(dev3, keccak256("rc2"));
        assertEq(r2.recoveryNonce, 1);
        vault.initiateRecovery(r2, rp2, np2);
        assertEq(vault.recoveryNonce(), 2, "second request consumes nonce 1");
        _cancel(dev3.kh);

        vm.expectRevert(OmegaVault.BadNonce.selector);
        vault.initiateRecovery(r2, rp2, np2);
        vm.expectRevert(OmegaVault.BadNonce.selector);
        vault.initiateRecovery(r1, rp1, np1);
    }
}

/// Authorization of the device-gated vault entry points that the original suite only exercised with valid payloads
/// (Gambit survivors: rotateRecovery without `_authorize`, approve without its action-type check, ...).
contract VaultAuthHardeningTest is VaultTestBase {
    function _rotation(Key memory signer, Key memory newRec) internal view returns (T.Action memory a, T.KeyProof memory pop) {
        a = _base(vault, signer, T.ROTATE_RECOVERY);
        a.dataHash = newRec.kh;
        a.amount = 3 days;
        a.extra = keccak256("rot");
        pop = T.KeyProof(newRec.pk, _sig(newRec, _possession(address(vault), T.ROLE_RECOVERY, newRec.kh, keccak256("rot"))));
    }

    /// ROTATE_RECOVERY swaps the key that can take the vault over after the delay: it must be device-authorized.
    function test_rotateRecovery_requiresActiveDevice() public {
        Key memory rec2 = _key("recovery-2");
        // signed by a registered key that is not a device of this vault
        (T.Action memory a, T.KeyProof memory pop) = _rotation(attacker, rec2);
        T.Auth memory au = _auth(vault, attacker, a);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.rotateRecovery(a, au, pop);
        // names dev1 but the signature is the attacker's
        (a, pop) = _rotation(dev1, rec2);
        au = T.Auth(dev1.pk, _sig(attacker, _actionDigest(address(vault), a)), 0);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.rotateRecovery(a, au, pop);
        // presents the attacker's public key for dev1's key hash
        au = T.Auth(attacker.pk, _sig(attacker, _actionDigest(address(vault), a)), 0);
        vm.expectRevert(OmegaVault.KeyMismatch.selector);
        vault.rotateRecovery(a, au, pop);
        assertEq(vault.recoveryKeyHash(), rec.kh, "recovery key unchanged");
        assertEq(vault.nonce(), 0);
        // the genuine payload works once, then is dead
        au = _auth(vault, dev1, a);
        vault.rotateRecovery(a, au, pop);
        assertEq(vault.recoveryKeyHash(), rec2.kh);
        assertEq(vault.nonce(), 1);
        vm.expectRevert(OmegaVault.BadNonce.selector);
        vault.rotateRecovery(a, au, pop);
    }

    /// A device-signed TRANSFER payload submitted to approve() must not become an approval.
    function test_approve_refusesOtherActionTypes() public {
        MockERC20 token = new MockERC20("t", "t", 18);
        token.mint(address(vault), 100e18);
        T.Action memory a = _transferAction(vault, dev1, address(token), 5e18, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.WrongActionType.selector);
        vault.approve(a, au);
        assertEq(token.allowance(address(vault), alice), 0);
        assertEq(vault.nonce(), 0);
    }

    function test_possessionProof_wrongLength_malformed() public {
        Key memory rec2 = _key("recovery-2");
        (T.Action memory a, T.KeyProof memory pop) = _rotation(dev1, rec2);
        pop.signature = new bytes(100);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.MalformedSignature.selector);
        vault.rotateRecovery(a, au, pop);
    }

    function _req(Key memory newDev, bytes32 challenge)
        internal
        view
        returns (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np)
    {
        r = T.RecoveryRequest(newDev.kh, challenge, vault.recoveryNonce(), uint64(block.timestamp + 1 days));
        rp = T.KeyProof(rec.pk, _sig(rec, _recoveryDigest(address(vault), vault.recoveryKeyHash(), r)));
        np = T.KeyProof(newDev.pk, _sig(newDev, _possession(address(vault), T.ROLE_DEVICE, newDev.kh, challenge)));
    }

    /// Recovery cannot name the recovery key itself or an existing device as the "new" device.
    function test_initiateRecovery_refusesKnownKeys() public {
        (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np) = _req(dev1, keccak256("c"));
        vm.expectRevert(OmegaVault.KeyAlreadyKnown.selector);
        vault.initiateRecovery(r, rp, np);
        (r, rp, np) = _req(rec, keccak256("c"));
        vm.expectRevert(OmegaVault.KeyAlreadyKnown.selector);
        vault.initiateRecovery(r, rp, np);
        assertEq(vault.recoveryNonce(), 0);
    }

    /// Each finalized recovery starts a new device epoch; devices of earlier epochs stay dead.
    function test_secondRecovery_bumpsEpochAgain() public {
        (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np) = _req(dev2, keccak256("c1"));
        vault.initiateRecovery(r, rp, np);
        vm.warp(block.timestamp + DELAY);
        vault.finalizeRecovery();
        assertEq(vault.deviceEpoch(), 1);
        assertTrue(vault.isDeviceActive(dev2.kh));

        (r, rp, np) = _req(dev3, keccak256("c2"));
        vault.initiateRecovery(r, rp, np);
        vm.warp(block.timestamp + DELAY);
        vault.finalizeRecovery();
        assertEq(vault.deviceEpoch(), 2);
        assertTrue(vault.isDeviceActive(dev3.kh));
        assertFalse(vault.isDeviceActive(dev2.kh), "epoch-1 device dies at epoch 2");
        assertFalse(vault.isDeviceActive(dev1.kh));
        assertEq(vault.activeDeviceCount(), 1);
    }
    /// Each device-gated entry point refuses a payload signed for another action type.
    function test_entryPoints_refuseWrongActionType() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        T.KeyProof memory kp;
        vm.expectRevert(OmegaVault.WrongActionType.selector);
        vault.enrollDevice(a, au, kp);
        vm.expectRevert(OmegaVault.WrongActionType.selector);
        vault.revokeDevice(a, au);
        vm.expectRevert(OmegaVault.WrongActionType.selector);
        vault.setCallPermission(a, au);
        vm.expectRevert(OmegaVault.WrongActionType.selector);
        vault.cancelRecovery(a, au);
        vm.expectRevert(OmegaVault.WrongActionType.selector);
        vault.rotateRecovery(a, au, kp);
        assertEq(vault.nonce(), 0);
    }

    function test_rotateRecovery_keyMismatch_andKnownDevice() public {
        Key memory rec2 = _key("recovery-2");
        (T.Action memory a, T.KeyProof memory pop) = _rotation(dev1, rec2);
        a.dataHash = dev3.kh; // names another key than the one proven
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.KeyMismatch.selector);
        vault.rotateRecovery(a, au, pop);
        // an active device cannot become the recovery key
        (a, pop) = _rotation(dev1, dev1);
        au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.InvalidKeyHash.selector);
        vault.rotateRecovery(a, au, pop);
    }

    function test_initiateRecovery_inputChecks() public {
        (T.RecoveryRequest memory r, T.KeyProof memory rp, T.KeyProof memory np) = _req(dev3, keccak256("c"));
        T.RecoveryRequest memory r0 = T.RecoveryRequest(r.newDeviceKeyHash, bytes32(0), r.recoveryNonce, r.expiry);
        vm.expectRevert(OmegaVault.NonCanonical.selector);
        vault.initiateRecovery(r0, rp, np);
        T.KeyProof memory shortSig = T.KeyProof(rp.pubkey, new bytes(64));
        vm.expectRevert(OmegaVault.MalformedSignature.selector);
        vault.initiateRecovery(r, shortSig, np);
        // the possession proof is for a different key than the request names
        (,, T.KeyProof memory npOther) = _req(dev2, keccak256("c"));
        vm.expectRevert(OmegaVault.KeyMismatch.selector);
        vault.initiateRecovery(r, rp, npOther);
        assertEq(vault.recoveryNonce(), 0);
    }
}
