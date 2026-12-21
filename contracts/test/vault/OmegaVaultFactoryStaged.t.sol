// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, Vm, console} from "forge-std/Test.sol";
import {VaultTestBase} from "./VaultTestBase.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {OmegaVaultFactory} from "../../src/vault/OmegaVaultFactory.sol";
import {OmegaVaultFactoryStaged} from "../../src/vault/OmegaVaultFactoryStaged.sol";
import {OmegaVaultTypes as T} from "../../src/vault/OmegaVaultTypes.sol";
import {IPQVerifier} from "../../src/vault/IPQVerifier.sol";
import {MLDSA65Verifier} from "../../src/vault/MLDSA65Verifier.sol";

/// @notice OmegaVaultFactoryStaged with the TEST ONLY mock verifier: protocol logic and every attack.
contract OmegaVaultFactoryStagedTest is VaultTestBase {
    OmegaVaultFactoryStaged internal sf;
    address internal other = makeAddr("otherAccount"); // an attacker with no keys, copying what it sees
    bytes32 internal constant CH = keccak256("staged-challenge");

    function setUp() public override {
        super.setUp();
        sf = new OmegaVaultFactoryStaged(IPQVerifier(address(mock)));
    }

    // ---------------------------------------------------------------- helpers (independent digests)

    function _vp(Key memory d, Key memory r, uint64 delay, bytes32 salt)
        internal
        pure
        returns (OmegaVaultFactoryStaged.VaultParams memory p)
    {
        p = OmegaVaultFactoryStaged.VaultParams(d.kh, r.kh, CH, delay, salt);
    }

    function _bound(address who, bytes32 challenge) internal pure returns (bytes32) {
        return keccak256(abi.encode(keccak256("OmegaStagedVaultCreation(address creator,bytes32 challenge)"), who, challenge));
    }

    function _predict(address f, OmegaVaultFactoryStaged.VaultParams memory p) internal view returns (address) {
        bytes32 salt = keccak256(abi.encode(p.deviceKeyHash, p.recoveryKeyHash, p.recoveryDelay, p.userSalt));
        bytes32 ih = keccak256(
            abi.encodePacked(type(OmegaVault).creationCode, abi.encode(address(mock), p.deviceKeyHash, p.recoveryKeyHash, p.recoveryDelay))
        );
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), f, salt, ih)))));
    }

    function _proof(Key memory k, uint8 role, address who, OmegaVaultFactoryStaged.VaultParams memory p)
        internal
        view
        returns (T.KeyProof memory)
    {
        return T.KeyProof(k.pk, _sig(k, _possession(_predict(address(sf), p), role, k.kh, _bound(who, p.challenge))));
    }

    function _submit(address who, OmegaVaultFactoryStaged.VaultParams memory p, uint8 role, T.KeyProof memory pr)
        internal
        returns (address)
    {
        vm.prank(who);
        return sf.submitProof(p, role, pr);
    }

    function _copy(OmegaVaultFactoryStaged.VaultParams memory p)
        internal
        pure
        returns (OmegaVaultFactoryStaged.VaultParams memory)
    {
        return OmegaVaultFactoryStaged.VaultParams(p.deviceKeyHash, p.recoveryKeyHash, p.challenge, p.recoveryDelay, p.userSalt);
    }

    function _roles(address who, OmegaVaultFactoryStaged.VaultParams memory p) internal view returns (uint8 r) {
        (, r,) = sf.stageOf(who, p);
    }

    // ---------------------------------------------------------------- happy paths

    function test_deviceThenRecovery_deploysTheSameVault() public {
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("s1"));
        address predicted = sf.predictVault(dev2.kh, rec.kh, DELAY, bytes32("s1"));
        assertEq(predicted, _predict(address(sf), p), "same CREATE2 derivation as OmegaVaultFactory");
        assertEq(sf.possessionDigest(creator, p, T.ROLE_DEVICE), _possession(predicted, T.ROLE_DEVICE, dev2.kh, _bound(creator, CH)));
        assertEq(sf.stagedChallengeHash(creator, CH), _bound(creator, CH));

        vm.recordLogs();
        assertEq(_submit(creator, p, T.ROLE_DEVICE, _proof(dev2, T.ROLE_DEVICE, creator, p)), address(0));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], OmegaVaultFactoryStaged.KeyProven.selector);
        (uint64 started, uint8 roles, uint64 exp) = sf.stageOf(creator, p);
        assertEq(started, block.timestamp);
        assertEq(roles, 2);
        assertEq(exp, block.timestamp + 1 days);
        assertEq(predicted.code.length, 0);
        assertFalse(sf.isVault(predicted));

        address v = _submit(creator, p, T.ROLE_RECOVERY, _proof(rec, T.ROLE_RECOVERY, creator, p));
        assertEq(v, predicted);
        assertTrue(sf.isVault(v));
        assertEq(sf.vaultCount(), 1);
        assertEq(sf.vaultAt(0), v);
        assertEq(_roles(creator, p), 0, "stage deleted");
        OmegaVault vault_ = OmegaVault(payable(v));
        assertEq(vault_.factory(), address(sf));
        assertEq(address(vault_.verifier()), address(mock));
        assertTrue(vault_.isDeviceActive(dev2.kh));
        assertFalse(vault_.isDeviceActive(rec.kh));
        assertEq(vault_.recoveryKeyHash(), rec.kh);
        assertEq(vault_.recoveryDelay(), DELAY);
    }

    function test_recoveryFirst_orderDoesNotMatter() public {
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("s2"));
        assertEq(_submit(creator, p, T.ROLE_RECOVERY, _proof(rec, T.ROLE_RECOVERY, creator, p)), address(0));
        assertEq(_roles(creator, p), 4);
        address v = _submit(creator, p, T.ROLE_DEVICE, _proof(dev2, T.ROLE_DEVICE, creator, p));
        assertEq(v, sf.predictVault(dev2.kh, rec.kh, DELAY, bytes32("s2")));
    }

    function test_counterfactualDepositIsSafe() public {
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("cf"));
        address predicted = sf.predictVault(dev2.kh, rec.kh, DELAY, bytes32("cf"));
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        (bool ok,) = predicted.call{value: 1 ether}("");
        assertTrue(ok);
        _submit(creator, p, T.ROLE_DEVICE, _proof(dev2, T.ROLE_DEVICE, creator, p));
        address v = _submit(creator, p, T.ROLE_RECOVERY, _proof(rec, T.ROLE_RECOVERY, creator, p));
        assertEq(v, predicted);
        assertEq(v.balance, 1 ether);
    }

    function test_vaultWorksAfterStagedCreation() public {
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("w"));
        _submit(creator, p, T.ROLE_DEVICE, _proof(dev2, T.ROLE_DEVICE, creator, p));
        OmegaVault v = OmegaVault(payable(_submit(creator, p, T.ROLE_RECOVERY, _proof(rec, T.ROLE_RECOVERY, creator, p))));
        vm.deal(address(v), 2 ether);
        T.Action memory a = _transferAction(v, dev2, address(0), 1 ether, alice);
        vm.prank(relayer);
        v.transfer(a, _auth(v, dev2, a));
        assertEq(alice.balance, 1 ether);
    }

    function test_delayBoundsMatchOmegaVault() public {
        OmegaVault probe = new OmegaVault(IPQVerifier(address(mock)), dev1.kh, rec.kh, 0);
        assertEq(probe.MIN_RECOVERY_DELAY(), 0);
        assertEq(probe.MAX_RECOVERY_DELAY(), 90 days);
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, 90 days, bytes32("max"));
        _submit(creator, p, T.ROLE_DEVICE, _proof(dev2, T.ROLE_DEVICE, creator, p));
        assertTrue(_submit(creator, p, T.ROLE_RECOVERY, _proof(rec, T.ROLE_RECOVERY, creator, p)) != address(0));
        p = _vp(dev2, rec, 0, bytes32("zero"));
        _submit(creator, p, T.ROLE_DEVICE, _proof(dev2, T.ROLE_DEVICE, creator, p));
        assertTrue(_submit(creator, p, T.ROLE_RECOVERY, _proof(rec, T.ROLE_RECOVERY, creator, p)) != address(0));
    }

    // ---------------------------------------------------------------- attacks: creator binding

    /// A proof copied from the creator's pending transaction is worthless to anyone else.
    function test_attack_copiedProofFromMempool_rejected() public {
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("a1"));
        T.KeyProof memory d = _proof(dev2, T.ROLE_DEVICE, creator, p);
        T.KeyProof memory r = _proof(rec, T.ROLE_RECOVERY, creator, p);
        vm.prank(other);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(p, T.ROLE_DEVICE, d);
        vm.prank(other);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(p, T.ROLE_RECOVERY, r);
        // The creator is unaffected.
        _submit(creator, p, T.ROLE_DEVICE, d);
        assertTrue(_submit(creator, p, T.ROLE_RECOVERY, r) != address(0));
    }

    /// Nobody can finish, add to or cancel someone else's stage.
    function test_attack_cannotFinishOrCancelAnothersStage() public {
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("a2"));
        _submit(creator, p, T.ROLE_DEVICE, _proof(dev2, T.ROLE_DEVICE, creator, p));
        T.KeyProof memory r = _proof(rec, T.ROLE_RECOVERY, creator, p);
        vm.prank(other);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(p, T.ROLE_RECOVERY, r);
        assertEq(_roles(other, p), 0, "the other account has no stage");
        vm.prank(other);
        vm.expectRevert(OmegaVaultFactoryStaged.NoStage.selector);
        sf.cancelStage(p);
        assertEq(_roles(creator, p), 2, "creator's stage intact");
        assertTrue(_submit(creator, p, T.ROLE_RECOVERY, r) != address(0));
    }

    /// A stage cannot be completed into a vault with other parameters: params are in the stage id and in both digests.
    function test_attack_paramsChangedBetweenSteps() public {
        OmegaVaultFactoryStaged.VaultParams memory a = _vp(dev2, rec, DELAY, bytes32("pA"));
        OmegaVaultFactoryStaged.VaultParams memory b = _vp(dev2, rec, 1 days, bytes32("pA")); // other delay
        _submit(creator, a, T.ROLE_DEVICE, _proof(dev2, T.ROLE_DEVICE, creator, a));
        // Recovery proof for b (valid for b) only lands in b's stage: nothing deploys.
        assertEq(_submit(creator, b, T.ROLE_RECOVERY, _proof(rec, T.ROLE_RECOVERY, creator, b)), address(0));
        assertEq(_roles(creator, a), 2);
        assertEq(_roles(creator, b), 4);
        // A proof for a submitted with b's parameters (salt / delay / challenge / other recovery key) fails.
        T.KeyProof memory ra = _proof(rec, T.ROLE_RECOVERY, creator, a);
        OmegaVaultFactoryStaged.VaultParams memory c = _copy(a);
        c.userSalt = bytes32("other-salt");
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(c, T.ROLE_RECOVERY, ra);
        c = _copy(a);
        c.challenge = keccak256("other-challenge");
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(c, T.ROLE_RECOVERY, ra);
        c = _copy(a);
        c.deviceKeyHash = dev3.kh; // swap the device key under a recorded recovery proof
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(c, T.ROLE_RECOVERY, ra);
        c = _copy(a);
        c.recoveryKeyHash = attacker.kh; // a key the attacker holds, with the creator's device proof elsewhere
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.KeyMismatch.selector);
        sf.submitProof(c, T.ROLE_RECOVERY, ra);
        // The original pair still completes into exactly a's vault.
        assertEq(_submit(creator, a, T.ROLE_RECOVERY, ra), sf.predictVault(dev2.kh, rec.kh, DELAY, bytes32("pA")));
    }

    /// Replays into another vault, role, chain or factory, and the one-transaction factory's proofs, all fail.
    function test_attack_replays_otherVaultAndRole() public {
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("r"));
        address predicted = sf.predictVault(dev2.kh, rec.kh, DELAY, bytes32("r"));
        // Proof for another vault (other salt).
        OmegaVaultFactoryStaged.VaultParams memory q = _vp(dev2, rec, DELAY, bytes32("r2"));
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(p, T.ROLE_DEVICE, _proof(dev2, T.ROLE_DEVICE, creator, q));
        // Role confusion: the recovery key's proof made with ROLE_DEVICE, submitted for the recovery role.
        T.KeyProof memory wrongRole =
            T.KeyProof(rec.pk, _sig(rec, _possession(predicted, T.ROLE_DEVICE, rec.kh, _bound(creator, CH))));
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(p, T.ROLE_RECOVERY, wrongRole);
        // The device key's proof submitted as the recovery role: key mismatch.
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.KeyMismatch.selector);
        sf.submitProof(p, T.ROLE_RECOVERY, _proof(dev2, T.ROLE_DEVICE, creator, p));
    }

    function test_attack_replays_legacyFactoryOtherFactoryOtherChain() public {
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("r"));
        address predicted = sf.predictVault(dev2.kh, rec.kh, DELAY, bytes32("r"));
        // A one-transaction OmegaVaultFactory proof (raw challenge, no creator) for this address.
        T.KeyProof memory legacy = T.KeyProof(dev2.pk, _sig(dev2, _possession(predicted, T.ROLE_DEVICE, dev2.kh, CH)));
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(p, T.ROLE_DEVICE, legacy);
        // A proof for the same parameters on another staged factory (other address => other vault address).
        OmegaVaultFactoryStaged sf2 = new OmegaVaultFactoryStaged(IPQVerifier(address(mock)));
        T.KeyProof memory onSf2 = T.KeyProof(
            dev2.pk, _sig(dev2, _possession(_predict(address(sf2), p), T.ROLE_DEVICE, dev2.kh, _bound(creator, CH)))
        );
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(p, T.ROLE_DEVICE, onSf2);
        // A proof made on another chain.
        T.KeyProof memory d = _proof(dev2, T.ROLE_DEVICE, creator, p);
        uint256 cid = block.chainid;
        vm.chainId(8453);
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(p, T.ROLE_DEVICE, d);
        vm.chainId(cid);
    }

    function test_attack_replays_duplicateAndAfterCreation() public {
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("r"));
        T.KeyProof memory d = _proof(dev2, T.ROLE_DEVICE, creator, p);
        // Same proof twice in one stage.
        _submit(creator, p, T.ROLE_DEVICE, d);
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.AlreadyProven.selector);
        sf.submitProof(p, T.ROLE_DEVICE, d);
        // After creation: nothing more for that address (another stage for it can never complete).
        _submit(creator, p, T.ROLE_RECOVERY, _proof(rec, T.ROLE_RECOVERY, creator, p));
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.AlreadyDeployed.selector);
        sf.submitProof(p, T.ROLE_DEVICE, d);
    }

    /// The address cannot be squatted: a second legitimate creator's stage for the same keys can't complete once the
    /// vault exists, and the deployed vault is exactly the configured one either way.
    function test_attack_squatting_onlyIdenticalVault() public {
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("sq"));
        _submit(relayer, p, T.ROLE_DEVICE, _proof(dev2, T.ROLE_DEVICE, relayer, p));
        _submit(creator, p, T.ROLE_DEVICE, _proof(dev2, T.ROLE_DEVICE, creator, p));
        address v = _submit(creator, p, T.ROLE_RECOVERY, _proof(rec, T.ROLE_RECOVERY, creator, p));
        T.KeyProof memory r = _proof(rec, T.ROLE_RECOVERY, relayer, p);
        vm.prank(relayer);
        vm.expectRevert(OmegaVaultFactoryStaged.AlreadyDeployed.selector);
        sf.submitProof(p, T.ROLE_RECOVERY, r);
        assertTrue(OmegaVault(payable(v)).isDeviceActive(dev2.kh));
    }

    // ---------------------------------------------------------------- expiry and cancel

    function test_staleStageExpires() public {
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("ttl"));
        T.KeyProof memory d = _proof(dev2, T.ROLE_DEVICE, creator, p);
        T.KeyProof memory r = _proof(rec, T.ROLE_RECOVERY, creator, p);
        _submit(creator, p, T.ROLE_DEVICE, d);
        vm.warp(block.timestamp + 1 days + 1);
        (uint64 started, uint8 roles, uint64 exp) = sf.stageOf(creator, p);
        assertEq(started, 0);
        assertEq(roles, 0);
        assertEq(exp, 0);
        // The recovery proof starts a fresh stage instead of completing the stale one.
        assertEq(_submit(creator, p, T.ROLE_RECOVERY, r), address(0));
        assertEq(_roles(creator, p), 4);
        assertTrue(_submit(creator, p, T.ROLE_DEVICE, d) != address(0));
    }

    function test_stageStillLiveAtTtl() public {
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("ttl2"));
        _submit(creator, p, T.ROLE_DEVICE, _proof(dev2, T.ROLE_DEVICE, creator, p));
        vm.warp(block.timestamp + 1 days);
        assertTrue(_submit(creator, p, T.ROLE_RECOVERY, _proof(rec, T.ROLE_RECOVERY, creator, p)) != address(0));
    }

    function test_cancelStage() public {
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("cx"));
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.NoStage.selector);
        sf.cancelStage(p);
        _submit(creator, p, T.ROLE_DEVICE, _proof(dev2, T.ROLE_DEVICE, creator, p));
        vm.expectEmit(true, true, true, true, address(sf));
        emit OmegaVaultFactoryStaged.StageCancelled(sf.stageId(creator, p), creator, sf.predictVault(dev2.kh, rec.kh, DELAY, bytes32("cx")));
        vm.prank(creator);
        sf.cancelStage(p);
        assertEq(_roles(creator, p), 0);
        assertEq(_submit(creator, p, T.ROLE_RECOVERY, _proof(rec, T.ROLE_RECOVERY, creator, p)), address(0), "no deploy after cancel");
    }

    // ---------------------------------------------------------------- input validation

    function test_rejectsBadInput() public {
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("bad"));
        T.KeyProof memory d = _proof(dev2, T.ROLE_DEVICE, creator, p);
        vm.startPrank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidRole.selector);
        sf.submitProof(p, 0, d);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidRole.selector);
        sf.submitProof(p, 3, d);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidRole.selector);
        sf.submitProof(p, 8, d);
        OmegaVaultFactoryStaged.VaultParams memory q = _copy(p);
        q.challenge = 0;
        vm.expectRevert(OmegaVaultFactoryStaged.NonCanonical.selector);
        sf.submitProof(q, T.ROLE_DEVICE, d);
        q = _copy(p);
        q.recoveryKeyHash = dev2.kh;
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidParams.selector);
        sf.submitProof(q, T.ROLE_DEVICE, d);
        q = _copy(p);
        q.recoveryKeyHash = 0;
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidParams.selector);
        sf.submitProof(q, T.ROLE_DEVICE, d);
        q = _copy(p);
        q.recoveryDelay = 90 days + 1;
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidParams.selector);
        sf.submitProof(q, T.ROLE_DEVICE, d);
        T.KeyProof memory x = T.KeyProof(d.pubkey, d.signature);
        x.signature = new bytes(3308);
        vm.expectRevert(OmegaVaultFactoryStaged.MalformedSignature.selector);
        sf.submitProof(p, T.ROLE_DEVICE, x);
        x = T.KeyProof(d.pubkey, d.signature);
        x.pubkey = new bytes(1951);
        vm.expectRevert(OmegaVaultFactoryStaged.MalformedPublicKey.selector);
        sf.submitProof(p, T.ROLE_DEVICE, x);
        // Degenerate key anyone can sign for (VR-03), even when it is the key the parameters name.
        x = T.KeyProof(d.pubkey, d.signature);
        x.pubkey = new bytes(1952);
        q = _copy(p);
        q.deviceKeyHash = keccak256(x.pubkey);
        vm.expectRevert(OmegaVaultFactoryStaged.DegeneratePublicKey.selector);
        sf.submitProof(q, T.ROLE_DEVICE, x);
        vm.stopPrank();
        assertEq(_roles(creator, p), 0);
    }

    function test_requiresVerifierCode() public {
        vm.expectRevert(OmegaVaultFactoryStaged.NonCanonical.selector);
        new OmegaVaultFactoryStaged(IPQVerifier(address(0x1234)));
    }

    /// Fuzz: for any account other than the creator, the creator's proofs never verify.
    function testFuzz_onlyCreatorCanUseItsProofs(address who) public {
        vm.assume(who != creator);
        OmegaVaultFactoryStaged.VaultParams memory p = _vp(dev2, rec, DELAY, bytes32("fz"));
        T.KeyProof memory d = _proof(dev2, T.ROLE_DEVICE, creator, p);
        vm.prank(who);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(p, T.ROLE_DEVICE, d);
    }
}

/// @notice OmegaVaultFactoryStaged with the REAL MLDSA65Verifier and real ML-DSA-65 proofs (TEST KEYS from
///         test/vault/scripts/gen-staged-fixture.mjs, noble post-quantum 0.8.0): digests, creation, and the gas of each
///         step against Base's per-transaction cap of 2^24 = 16,777,216 gas (EIP-7825; forge does not enforce it).
contract OmegaVaultFactoryStagedMLDSATest is Test {
    uint256 internal constant TX_GAS_CAP = 16_777_216;
    uint256 internal constant STEP_BUDGET = 12_000_000; // every step must stay this far below the cap

    string internal fx;
    MLDSA65Verifier internal verifier;
    OmegaVaultFactoryStaged internal sf;
    OmegaVaultFactoryStaged.VaultParams internal p;
    address internal creator;
    address internal other;

    function setUp() public {
        fx = vm.readFile(string.concat(vm.projectRoot(), "/test/vault/vectors/staged-factory-fixture.json"));
        vm.chainId(vm.parseJsonUint(fx, ".chainId"));
        vm.warp(1_800_000_000);
        deployCodeTo("MLDSA65Verifier.sol:MLDSA65Verifier", vm.parseJsonAddress(fx, ".verifier"));
        verifier = MLDSA65Verifier(vm.parseJsonAddress(fx, ".verifier"));
        deployCodeTo("OmegaVaultFactoryStaged.sol:OmegaVaultFactoryStaged", abi.encode(verifier), vm.parseJsonAddress(fx, ".factory"));
        sf = OmegaVaultFactoryStaged(vm.parseJsonAddress(fx, ".factory"));
        creator = vm.parseJsonAddress(fx, ".creator");
        other = vm.parseJsonAddress(fx, ".other");
        p = OmegaVaultFactoryStaged.VaultParams(
            vm.parseJsonBytes32(fx, ".deviceKeyHash"),
            vm.parseJsonBytes32(fx, ".recoveryKeyHash"),
            vm.parseJsonBytes32(fx, ".challenge"),
            uint64(vm.parseJsonUint(fx, ".recoveryDelay")),
            vm.parseJsonBytes32(fx, ".userSalt")
        );
    }

    function _proof(string memory pk, string memory sig) internal view returns (T.KeyProof memory) {
        return T.KeyProof(vm.parseJsonBytes(fx, pk), vm.parseJsonBytes(fx, sig));
    }

    /// Intrinsic gas of a transaction with this calldata: 21,000 + 16 / 4 per non-zero / zero byte, or the EIP-7623
    /// floor (21,000 + 40 / 10 per byte) when that is higher than calldata + execution.
    function _txGas(bytes memory cd, uint256 exec) internal pure returns (uint256 std, uint256 floor_) {
        uint256 nz;
        for (uint256 i; i < cd.length; i++) if (cd[i] != 0) nz++;
        std = 21_000 + 16 * nz + 4 * (cd.length - nz) + exec;
        floor_ = 21_000 + 40 * nz + 10 * (cd.length - nz);
    }

    function _step(address who, uint8 role, T.KeyProof memory pr, string memory label) internal returns (address v, uint256 total) {
        bytes memory cd = abi.encodeCall(OmegaVaultFactoryStaged.submitProof, (p, role, pr));
        vm.prank(who);
        uint256 g = gasleft();
        v = sf.submitProof(p, role, pr);
        g -= gasleft();
        (uint256 std, uint256 floor_) = _txGas(cd, g);
        total = std > floor_ ? std : floor_;
        console.log(label);
        console.log("  execution gas", g);
        console.log("  transaction gas incl. 21k + calldata", total, "calldata bytes", cd.length);
        assertLt(total, STEP_BUDGET, "step within budget");
        assertLt(total, TX_GAS_CAP, "step below Base's 2^24 per-transaction cap");
    }

    function test_fixtureMatchesContracts() public view {
        assertEq(keccak256(type(OmegaVault).creationCode), vm.parseJsonBytes32(fx, ".vaultCreationCodeHash"), "OmegaVault bytecode changed: rerun gen-staged-fixture.mjs");
        assertEq(sf.predictVault(p.deviceKeyHash, p.recoveryKeyHash, p.recoveryDelay, p.userSalt), vm.parseJsonAddress(fx, ".vault"));
        assertEq(sf.stagedChallengeHash(creator, p.challenge), vm.parseJsonBytes32(fx, ".stagedChallengeHash"));
        assertEq(sf.possessionDigest(creator, p, T.ROLE_DEVICE), vm.parseJsonBytes32(fx, ".deviceDigest"));
        assertEq(sf.possessionDigest(creator, p, T.ROLE_RECOVERY), vm.parseJsonBytes32(fx, ".recoveryDigest"));
        assertEq(keccak256(vm.parseJsonBytes(fx, ".devicePk")), p.deviceKeyHash);
        assertEq(keccak256(vm.parseJsonBytes(fx, ".recoveryPk")), p.recoveryKeyHash);
    }

    function test_realMldsa_twoSteps_gasPerStep() public {
        (address v1, uint256 g1) = _step(creator, T.ROLE_DEVICE, _proof(".devicePk", ".deviceSig"), "step 1: submitProof(device)");
        assertEq(v1, address(0));
        (address v2, uint256 g2) = _step(creator, T.ROLE_RECOVERY, _proof(".recoveryPk", ".recoverySig"), "step 2: submitProof(recovery) + deploy");
        assertEq(v2, vm.parseJsonAddress(fx, ".vault"));
        assertTrue(sf.isVault(v2));
        assertEq(address(OmegaVault(payable(v2)).verifier()), address(verifier));
        assertTrue(OmegaVault(payable(v2)).isDeviceActive(p.deviceKeyHash));
        console.log("largest step", g1 > g2 ? g1 : g2, "Base cap", TX_GAS_CAP);
    }

    function test_realMldsa_recoveryFirst_gasPerStep() public {
        _step(creator, T.ROLE_RECOVERY, _proof(".recoveryPk", ".recoverySig"), "step 1: submitProof(recovery)");
        (address v,) = _step(creator, T.ROLE_DEVICE, _proof(".devicePk", ".deviceSig"), "step 2: submitProof(device) + deploy");
        assertEq(v, vm.parseJsonAddress(fx, ".vault"));
    }

    function test_realMldsa_creatorBinding() public {
        // The creator's real proof is rejected for anyone else ...
        T.KeyProof memory d = _proof(".devicePk", ".deviceSig");
        vm.prank(other);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(p, T.ROLE_DEVICE, d);
        // ... and a proof made for `other` is rejected for the creator, accepted only in other's own stage.
        T.KeyProof memory dOther = _proof(".devicePk", ".deviceSigForOther");
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(p, T.ROLE_DEVICE, dOther);
        vm.prank(other);
        assertEq(sf.submitProof(p, T.ROLE_DEVICE, dOther), address(0));
        (, uint8 rolesOther,) = sf.stageOf(other, p);
        (, uint8 rolesCreator,) = sf.stageOf(creator, p);
        assertEq(rolesOther, 2);
        assertEq(rolesCreator, 0);
        // A real signature over a flipped digest fails (the real verifier, not the mock).
        T.KeyProof memory bad = _proof(".recoveryPk", ".recoverySig");
        bad.signature[100] = bad.signature[100] ^ 0x01;
        vm.prank(creator);
        vm.expectRevert(OmegaVaultFactoryStaged.InvalidSignature.selector);
        sf.submitProof(p, T.ROLE_RECOVERY, bad);
    }

    /// For comparison: the one-transaction OmegaVaultFactory verifies both proofs in one transaction.
    function test_realMldsa_oneTransactionFactoryWouldExceedTheCap() public {
        T.KeyProof memory d = _proof(".devicePk", ".deviceSig");
        bytes memory msgD = abi.encodePacked(vm.parseJsonBytes32(fx, ".deviceDigest"));
        uint256 g = gasleft();
        assertTrue(verifier.verify(d.pubkey, msgD, d.signature));
        g -= gasleft();
        console.log("one ML-DSA-65 verification (gas)", g);
        assertGt(2 * g, 12_000_000, "two verifications alone are most of the cap");
    }
}
