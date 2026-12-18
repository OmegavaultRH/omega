// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {VaultTestBase} from "./VaultTestBase.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {OmegaVaultFactory} from "../../src/vault/OmegaVaultFactory.sol";
import {OmegaVaultTypes as T} from "../../src/vault/OmegaVaultTypes.sol";
import {IPQVerifier} from "../../src/vault/IPQVerifier.sol";

contract OmegaVaultFactoryTest is VaultTestBase {
    function _params(Key memory d, Key memory r, uint64 delay, bytes32 salt, address predicted)
        internal
        view
        returns (OmegaVaultFactory.CreateParams memory p)
    {
        p.device = T.KeyProof(d.pk, _sig(d, _possession(predicted, T.ROLE_DEVICE, d.kh, CHALLENGE)));
        p.recovery = T.KeyProof(r.pk, _sig(r, _possession(predicted, T.ROLE_RECOVERY, r.kh, CHALLENGE)));
        p.challengeHash = CHALLENGE;
        p.recoveryDelay = delay;
        p.userSalt = salt;
    }

    function test_createAndRegistry() public {
        assertTrue(factory.isVault(address(vault)));
        assertEq(factory.vaultCount(), 1);
        assertEq(factory.vaultAt(0), address(vault));
        assertEq(vault.factory(), address(factory));
        assertTrue(vault.isDeviceActive(dev1.kh));
        assertFalse(vault.isDeviceActive(rec.kh), "recovery key is not a device");
        assertEq(vault.recoveryKeyHash(), rec.kh);
        assertEq(vault.recoveryDelay(), DELAY);
        assertEq(vault.nonce(), 0);
    }

    function test_predictMatchesAndCounterfactualDepositIsSafe() public {
        address predicted = factory.predictVault(dev2.kh, rec.kh, DELAY, bytes32("cf"));
        vm.deal(creator, 1 ether);
        vm.prank(creator);
        (bool ok,) = predicted.call{value: 1 ether}(""); // deposit before deployment
        assertTrue(ok);
        OmegaVault v = _createVault(dev2, rec, DELAY, bytes32("cf"));
        assertEq(address(v), predicted);
        assertEq(address(v).balance, 1 ether);
    }

    function test_frontRunCreationOnlyDeploysIdenticalVault() public {
        address predicted = factory.predictVault(dev2.kh, rec.kh, DELAY, bytes32("x"));
        OmegaVaultFactory.CreateParams memory p = _params(dev2, rec, DELAY, bytes32("x"), predicted);
        vm.prank(makeAddr("frontRunner"));
        address v = factory.createVault(p);
        assertEq(v, predicted);
        assertTrue(OmegaVault(payable(v)).isDeviceActive(dev2.kh));
        vm.prank(creator);
        vm.expectRevert(); // CREATE2 collision
        factory.createVault(p);
    }

    function test_rejectsBadPossessionProofs() public {
        address predicted = factory.predictVault(dev2.kh, rec.kh, DELAY, bytes32("p"));
        OmegaVaultFactory.CreateParams memory p = _params(dev2, rec, DELAY, bytes32("p"), predicted);
        // Device PoP signed by someone else.
        p.device.signature = _sig(attacker, _possession(predicted, T.ROLE_DEVICE, dev2.kh, CHALLENGE));
        vm.expectRevert(OmegaVaultFactory.InvalidSignature.selector);
        factory.createVault(p);
        // Recovery PoP with device role (role confusion).
        p = _params(dev2, rec, DELAY, bytes32("p"), predicted);
        p.recovery.signature = _sig(rec, _possession(predicted, T.ROLE_DEVICE, rec.kh, CHALLENGE));
        vm.expectRevert(OmegaVaultFactory.InvalidSignature.selector);
        factory.createVault(p);
        // PoP bound to a different vault address.
        p = _params(dev2, rec, DELAY, bytes32("p"), address(0xBEEF));
        vm.expectRevert(OmegaVaultFactory.InvalidSignature.selector);
        factory.createVault(p);
        // PoP bound to another chain.
        p = _params(dev2, rec, DELAY, bytes32("p"), predicted);
        vm.chainId(4663);
        vm.expectRevert(OmegaVaultFactory.InvalidSignature.selector);
        factory.createVault(p);
    }

    function test_rejectsMalformedKeysAndZeroChallenge() public {
        address predicted = factory.predictVault(dev2.kh, rec.kh, DELAY, bytes32("m"));
        OmegaVaultFactory.CreateParams memory p = _params(dev2, rec, DELAY, bytes32("m"), predicted);
        p.challengeHash = 0;
        vm.expectRevert(OmegaVaultFactory.NonCanonical.selector);
        factory.createVault(p);
        p = _params(dev2, rec, DELAY, bytes32("m"), predicted);
        p.device.pubkey = new bytes(1951);
        vm.expectRevert(OmegaVaultFactory.MalformedPublicKey.selector);
        factory.createVault(p);
        p = _params(dev2, rec, DELAY, bytes32("m"), predicted);
        p.recovery.signature = new bytes(3308);
        vm.expectRevert(OmegaVaultFactory.MalformedSignature.selector);
        factory.createVault(p);
    }

    function test_vaultConstructorRejectsBadConfig() public {
        IPQVerifier v = IPQVerifier(address(mock));
        // No waiting time is allowed (owner 2026-12-17); more than 90 days is not.
        new OmegaVault(v, dev1.kh, rec.kh, 0);
        vm.expectRevert(OmegaVault.InvalidDelay.selector);
        new OmegaVault(v, dev1.kh, rec.kh, 91 days);
        vm.expectRevert(OmegaVault.InvalidKeyHash.selector);
        new OmegaVault(v, dev1.kh, dev1.kh, DELAY);
        vm.expectRevert(OmegaVault.InvalidKeyHash.selector);
        new OmegaVault(v, bytes32(0), rec.kh, DELAY);
        vm.expectRevert(OmegaVault.InvalidKeyHash.selector);
        new OmegaVault(IPQVerifier(address(0)), dev1.kh, rec.kh, DELAY);
    }

    function test_factoryRequiresVerifierCode() public {
        vm.expectRevert(OmegaVaultFactory.NonCanonical.selector);
        new OmegaVaultFactory(IPQVerifier(address(0x1234)));
    }

    function test_sameKeysDifferentSaltAreIndependentVaults() public {
        OmegaVault v2 = _createVault(dev1, rec, DELAY, bytes32("salt-2"));
        assertTrue(address(v2) != address(vault));
        assertTrue(v2.domainSeparator() != vault.domainSeparator());
    }
}
