// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SymTest} from "./SVM.sol";
import {SymERC20} from "./SymERC20.sol";
import {OmegaVault} from "omega/vault/OmegaVault.sol";
import {IPQVerifier} from "omega/vault/IPQVerifier.sol";
import {OmegaVaultTypes as T} from "omega/vault/OmegaVaultTypes.sol";

/// ML-DSA stand-in: accepts exactly one (key hash, 32-byte message) pair, i.e. "the device signed this one digest".
contract OneSignatureVerifier {
    bytes32 public keyHash;
    bytes32 public signed;

    function set(bytes32 k, bytes32 d) external {
        keyHash = k;
        signed = d;
    }

    function verify(bytes calldata pk, bytes calldata m, bytes calldata) external view returns (bool) {
        return keccak256(pk) == keyHash && m.length == 32 && bytes32(m) == signed;
    }
}

contract RejectAll {
    function verify(bytes calldata, bytes calldata, bytes calldata) external pure returns (bool) {
        return false;
    }
}

/// OmegaVault (the bytecode the live factory deploys), symbolic:
///   (V1) with a verifier that accepts NO signature, no call by anyone with any calldata moves ETH or tokens out of
///        the vault, or changes its nonce, device epoch or recovery key;
///   (V2) with a verifier that accepts exactly one signed digest D = actionDigest(A) for a symbolic action A, a
///        successful transfer() with an independent symbolic action moves exactly A.amount to A.recipient and at most
///        A.maxFee to A.feeRecipient (or the submitter if 0): the executed payload is the signed payload;
///   (V3) the same signature can never be used twice (nonce).
contract VaultSym is Test, SymTest {
    OmegaVault internal vault;
    SymERC20 internal tok;
    bytes32 internal constant DEVICE = keccak256("device-key");
    bytes32 internal constant RECOVERY = keccak256("recovery-key");

    function _deploy(address verifier) internal {
        vault = new OmegaVault(IPQVerifier(verifier), DEVICE, RECOVERY, 2 days);
        tok = new SymERC20();
        vm.deal(address(vault), 100 ether);
        svm.enableSymbolicStorage(address(tok));
    }

    function check_noSignatureNoEffect(address caller, uint256 value) public {
        _deploy(address(new RejectAll()));
        svm.enableSymbolicStorage(address(vault));
        // a pending recovery can only exist after a valid recovery-key signature (initiateRecovery); finalizing it
        // is permissionless by design and moves no funds, so start from a state without one
        (, uint64 pendingAfter) = vault.pendingRecovery();
        vm.assume(pendingAfter == 0);
        uint256 eth0 = address(vault).balance;
        uint256 tok0 = tok.balanceOf(address(vault));
        uint256 n0 = vault.nonce();
        uint64 e0 = vault.deviceEpoch();
        bytes32 rk0 = vault.recoveryKeyHash();
        vm.assume(caller != address(vault));
        vm.assume(value < 1e30);
        bytes memory data = svm.createCalldata("OmegaVault");
        vm.deal(caller, value);
        vm.prank(caller);
        (bool ok,) = address(vault).call{value: value}(data);
        ok;
        assertGe(address(vault).balance, eth0, "ETH left the vault without a signature");
        assertGe(tok.balanceOf(address(vault)), tok0, "tokens left the vault without a signature");
        assertEq(vault.nonce(), n0);
        assertEq(vault.deviceEpoch(), e0);
        assertEq(vault.recoveryKeyHash(), rk0);
    }

    function _signed(T.Action memory A) internal returns (OneSignatureVerifier v) {
        v = new OneSignatureVerifier();
        _deploy(address(v));
        A.deviceKeyHash = DEVICE;
        v.set(DEVICE, this.digestOf(A));
    }

    function digestOf(T.Action calldata a) external view returns (bytes32) {
        return vault.actionDigest(a);
    }

    function _auth(uint256 fee) internal view returns (T.Auth memory au) {
        au.pubkey = svm.createBytes(1952, "pk");
        au.signature = svm.createBytes(3309, "sig");
        au.fee = fee;
    }

    function check_executedPayloadIsSignedPayload(T.Action memory A, T.Action memory B, uint256 fee, address submitter)
        public
    {
        A.actionType = T.TRANSFER;
        A.asset = address(0);
        _signed(A);
        // the verifier's key must be the device's: the device key bytes hash to DEVICE (modelled by keyHash check)
        T.Auth memory au = _auth(fee);
        vm.assume(keccak256(au.pubkey) == DEVICE);
        vm.assume(submitter != address(vault) && B.recipient != address(vault));
        vm.assume(submitter.balance == 0 && B.recipient.balance == 0 && B.feeRecipient.balance == 0);
        uint256 v0 = address(vault).balance;
        vm.prank(submitter);
        try vault.transfer(B, au) {
            uint256 spent = v0 - address(vault).balance;
            assertEq(B.recipient, A.recipient);
            assertEq(B.amount, A.amount);
            assertEq(B.asset, A.asset);
            assertLe(fee, A.maxFee);
            assertEq(B.feeRecipient, A.feeRecipient);
            assertEq(spent, A.amount + fee);
        } catch {}
    }

    function check_signatureUsableOnce(T.Action memory A, uint256 fee) public {
        A.actionType = T.TRANSFER;
        A.asset = address(0);
        _signed(A);
        T.Auth memory au = _auth(fee);
        vm.assume(keccak256(au.pubkey) == DEVICE);
        vm.assume(A.recipient != address(vault));
        try vault.transfer(A, au) {
            try vault.transfer(A, au) {
                assertTrue(false, "same signature accepted twice");
            } catch {}
        } catch {}
    }
}
