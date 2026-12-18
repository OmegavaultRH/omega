// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {OmegaVaultFactory} from "../../src/vault/OmegaVaultFactory.sol";
import {OmegaVaultTypes as T} from "../../src/vault/OmegaVaultTypes.sol";
import {IPQVerifier} from "../../src/vault/IPQVerifier.sol";
import {MockVerifier_TESTONLY} from "./mocks/MockVerifier_TESTONLY.sol";

/// @notice Shared harness. Keys are TEST ONLY mock keys (see MockVerifier_TESTONLY).
abstract contract VaultTestBase is Test {
    struct Key {
        bytes pk;
        bytes32 kh;
        bytes32 secret;
    }

    MockVerifier_TESTONLY internal mock;
    OmegaVaultFactory internal factory;
    OmegaVault internal vault;

    Key internal dev1;
    Key internal dev2;
    Key internal dev3;
    Key internal rec;
    Key internal attacker;

    address internal creator = makeAddr("creatorEOA"); // the user's classical wallet
    address internal relayer = makeAddr("relayer");
    address internal alice = makeAddr("alice");
    uint64 internal constant DELAY = 7 days;
    bytes32 internal constant CHALLENGE = keccak256("pairing-challenge-0");

    function setUp() public virtual {
        vm.chainId(46630);
        vm.warp(1_800_000_000);
        mock = new MockVerifier_TESTONLY();
        factory = new OmegaVaultFactory(IPQVerifier(address(mock)));
        dev1 = _key("device-1");
        dev2 = _key("device-2");
        dev3 = _key("device-3");
        rec = _key("recovery");
        attacker = _key("attacker"); // registered key that is NOT enrolled in any vault
        vault = _createVault(dev1, rec, DELAY, bytes32("salt-0"));
        vm.deal(address(vault), 100 ether);
    }

    // ---------------------------------------------------------------- keys & signing

    function _key(string memory label) internal returns (Key memory k) {
        // 1,952 pseudo-random bytes: t1 looks like a real key's, so OmegaPQKeyCheck accepts it
        // (an all-zero t1 is a degenerate key anyone can sign for and is refused, red-team VR-03).
        k.pk = new bytes(1952);
        for (uint256 i; i < 61; i++) {
            bytes32 w = keccak256(abi.encodePacked(label, i));
            bytes memory pk = k.pk;
            assembly {
                mstore(add(add(pk, 0x20), shl(5, i)), w)
            }
        }
        k.kh = keccak256(k.pk);
        k.secret = keccak256(abi.encodePacked("secret:", label));
        mock.register(k.pk, k.secret);
    }

    function _sig(Key memory k, bytes32 digest) internal pure returns (bytes memory) {
        return abi.encodePacked(keccak256(abi.encode("OMEGA_MOCK_PQ_TESTONLY", k.secret, abi.encodePacked(digest))), new bytes(3277));
    }

    function _createVault(Key memory device, Key memory recovery, uint64 delay, bytes32 userSalt)
        internal
        returns (OmegaVault)
    {
        address predicted = factory.predictVault(device.kh, recovery.kh, delay, userSalt);
        OmegaVaultFactory.CreateParams memory p;
        p.device = T.KeyProof(device.pk, _sig(device, _possession(predicted, T.ROLE_DEVICE, device.kh, CHALLENGE)));
        p.recovery =
            T.KeyProof(recovery.pk, _sig(recovery, _possession(predicted, T.ROLE_RECOVERY, recovery.kh, CHALLENGE)));
        p.challengeHash = CHALLENGE;
        p.recoveryDelay = delay;
        p.userSalt = userSalt;
        vm.prank(creator);
        return OmegaVault(payable(factory.createVault(p)));
    }

    // ---------------------------------------------------------------- digests (independent re-implementation)

    function _domain(address v) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("OMEGA PQ Vault"),
                keccak256("1"),
                block.chainid,
                v
            )
        );
    }

    function _actionDigest(address v, T.Action memory a) internal view returns (bytes32) {
        bytes32 th = keccak256(
            "OmegaVaultAction(uint8 actionType,bytes32 deviceKeyHash,address asset,uint256 amount,address recipient,address target,bytes32 dataHash,bytes32 extra,uint256 maxFee,address feeRecipient,uint256 nonce,uint64 expiry)"
        );
        bytes32 sh = keccak256(
            bytes.concat(
                abi.encode(th, a.actionType, a.deviceKeyHash, a.asset, a.amount, a.recipient, a.target),
                abi.encode(a.dataHash, a.extra, a.maxFee, a.feeRecipient, a.nonce, a.expiry)
            )
        );
        return keccak256(abi.encodePacked(hex"1901", _domain(v), sh));
    }

    function _possession(address v, uint8 role, bytes32 kh, bytes32 challenge) internal view returns (bytes32) {
        bytes32 sh = keccak256(
            abi.encode(keccak256("OmegaKeyPossession(uint8 role,bytes32 keyHash,bytes32 challengeHash)"), role, kh, challenge)
        );
        return keccak256(abi.encodePacked(hex"1901", _domain(v), sh));
    }

    function _recoveryDigest(address v, bytes32 rkh, T.RecoveryRequest memory r) internal view returns (bytes32) {
        bytes32 sh = keccak256(
            abi.encode(
                keccak256(
                    "OmegaVaultRecovery(bytes32 recoveryKeyHash,bytes32 newDeviceKeyHash,bytes32 challengeHash,uint256 recoveryNonce,uint64 expiry)"
                ),
                rkh,
                r.newDeviceKeyHash,
                r.challengeHash,
                r.recoveryNonce,
                r.expiry
            )
        );
        return keccak256(abi.encodePacked(hex"1901", _domain(v), sh));
    }

    // ---------------------------------------------------------------- action builders

    function _base(OmegaVault v, Key memory signer, uint8 t) internal view returns (T.Action memory a) {
        a.actionType = t;
        a.deviceKeyHash = signer.kh;
        a.nonce = v.nonce();
        a.expiry = uint64(block.timestamp + 1 hours);
    }

    function _transferAction(OmegaVault v, Key memory signer, address asset, uint256 amount, address to)
        internal
        view
        returns (T.Action memory a)
    {
        a = _base(v, signer, T.TRANSFER);
        a.asset = asset;
        a.amount = amount;
        a.recipient = to;
    }

    function _auth(OmegaVault v, Key memory signer, T.Action memory a) internal view returns (T.Auth memory) {
        return T.Auth(signer.pk, _sig(signer, _actionDigest(address(v), a)), 0);
    }

    function _authFee(OmegaVault v, Key memory signer, T.Action memory a, uint256 fee)
        internal
        view
        returns (T.Auth memory)
    {
        return T.Auth(signer.pk, _sig(signer, _actionDigest(address(v), a)), fee);
    }

    function _enroll(OmegaVault v, Key memory signer, Key memory newKey, bytes32 challenge) internal {
        T.Action memory a = _base(v, signer, T.ENROLL_DEVICE);
        a.dataHash = newKey.kh;
        a.extra = challenge;
        T.KeyProof memory pop =
            T.KeyProof(newKey.pk, _sig(newKey, _possession(address(v), T.ROLE_DEVICE, newKey.kh, challenge)));
        v.enrollDevice(a, _auth(v, signer, a), pop);
    }

    function _revoke(OmegaVault v, Key memory signer, bytes32 target) internal {
        T.Action memory a = _base(v, signer, T.REVOKE_DEVICE);
        a.dataHash = target;
        v.revokeDevice(a, _auth(v, signer, a));
    }

    function _allow(OmegaVault v, Key memory signer, address target, bytes4 sel, bool allow) internal {
        T.Action memory a = _base(v, signer, T.SET_CALL_PERMISSION);
        a.target = target;
        a.extra = bytes32(sel);
        a.amount = allow ? 1 : 0;
        v.setCallPermission(a, _auth(v, signer, a));
    }
}
