// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Red team 2 (2026-12-15), privacy track: RT2-P-07 and its fix (circuit revision 2, ragequit by proof).
//
// RT2-P-07 (Medium, conditional): `ragequit(value, label, nullifier, secret)` published the note's COMPLETE witness.
// If the label was in the pool's current ASP set, anyone who saw that calldata before inclusion (RPC provider,
// sequencer, public mempool), or in a REVERTED ragequit / exitRagequit, could prove a normal withdrawal of the same
// note to themselves first. The PoC proved it with a real Groth16 withdraw proof made from the revealed witness.
//
// Fix: `ragequit(proof, pub)` with pub = [commitment, nullifierHash, value, label, context]. The proof shows
// knowledge of the preimage; nullifier and secret never reach the chain; the context binds the depositor.
//
//  - RT2RagequitFixedTest: always on, REAL PLONK ragequit proofs from circuits/fixtures/privacy_fixtures.json.
//  - RT2RagequitFfiTest: opt-in (OMEGA_RT2_FFI=1 forge test --ffi), proves at runtime through
//    test/privacy/scripts/shielded-prover.cjs and repeats the original PoC's steps against the fixed pool.

import {Test} from "forge-std/Test.sol";
import {PrivacyTestBase} from "../../privacy/PrivacyTestBase.sol";
import {PrivacyPoolBase} from "../../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../../src/privacy/OmegaPrivacyPool.sol";
import {IFeeSink} from "../../../src/privacy/interfaces/IFeeSink.sol";
import {
    IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawVerifier, IRagequitVerifier
} from "../../../src/privacy/interfaces/IPoseidon.sol";
import {PoseidonBytecode} from "../../../src/privacy/generated/PoseidonBytecode.sol";
import {WithdrawVerifier} from "../../../src/privacy/generated/WithdrawVerifier.sol";
import {RagequitVerifier} from "../../../src/privacy/generated/RagequitVerifier.sol";

contract RT2RagequitFixedTest is PrivacyTestBase {
    OmegaPrivacyPool internal pool;
    address internal attacker = makeAddr("attacker");

    function setUp() public {
        _baseSetUp();
        pool = _deployPool(_addr("poolNative"), address(0), IWithdrawVerifier(address(new WithdrawVerifier())));
        for (uint256 i = 0; i < 3; i++) {
            string memory p = string.concat(".native.deposits[", vm.toString(i), "]");
            address who = vm.parseJsonAddress(fx, string.concat(p, ".depositor"));
            uint256 amount = _u(string.concat(p, ".amount"));
            vm.deal(who, amount);
            vm.prank(who);
            pool.deposit{value: amount}(address(0), amount, _u(string.concat(p, ".precommitment")));
        }
        // The condition of RT2-P-07: every label, including the victim's, is ASP-approved.
        vm.prank(postman);
        pool.setAspRoot(_u(".native.aspRoot"), bytes32("asp"));
    }

    /// The red team's PoC, replayed against the fix. The victim's ragequit reverts (sent from the wrong account) and
    /// its calldata is public. It no longer contains the note's nullifier, secret or precommitment, and nothing in it
    /// lets anyone else take the note: not a replay, not a relabelled replay as another depositor, not a withdrawal.
    /// The victim's own ragequit then succeeds.
    function test_RT2_P07_fixed_observedRagequitCalldataIsUseless_realProof() public {
        address carol = _addr("carol");
        uint256 value = _u(".native.deposits[2].value");
        (uint256[24] memory proof, uint256[5] memory pub) = _rqFix(".native.ragequits.carol");
        bytes memory calldata_ = abi.encodeCall(OmegaPrivacyPool.ragequit, (proof, pub));

        // 1. the victim's transaction reverts; its calldata is now public
        vm.prank(makeAddr("carol-other-account"));
        (bool ok,) = address(pool).call(calldata_);
        assertFalse(ok, "ragequit from the wrong account must revert");

        // 2. the calldata carries no secret note data (only commitment, nullifier hash, value, label, context)
        uint256[3] memory secrets = [
            _u(".native.deposits[2].nullifier"), _u(".native.deposits[2].secret"), _u(".native.deposits[2].precommitment")
        ];
        for (uint256 off = 4; off + 32 <= calldata_.length; off += 32) {
            uint256 word;
            assembly {
                word := mload(add(add(calldata_, 32), off))
            }
            for (uint256 k = 0; k < 3; k++) assertTrue(word != secrets[k], "calldata leaks the note witness");
        }

        // 3a. a front-runner replays the observed calldata as itself
        vm.prank(attacker);
        vm.expectRevert(PrivacyPoolBase.NotDepositor.selector);
        pool.ragequit(proof, pub);

        // 3b. ... or becomes a depositor itself and relabels the proof to its own label and context
        vm.deal(attacker, 1 ether);
        vm.prank(attacker);
        pool.deposit{value: 1 ether}(address(0), 1 ether, 424242);
        uint256 attackerLabel = uint256(keccak256(abi.encodePacked(pool.SCOPE(), uint256(4)))) % pool.SNARK_SCALAR_FIELD();
        assertEq(pool.depositors(attackerLabel), attacker);
        uint256[5] memory forged = [pub[0], pub[1], pub[2], pub[3], pub[4]]; // copy (memory arrays alias)
        forged[3] = attackerLabel;
        forged[4] = pool.ragequitContext(attacker);
        vm.prank(attacker);
        vm.expectRevert(PrivacyPoolBase.InvalidProof.selector);
        pool.ragequit(proof, forged);
        // ... keeping the victim's label but its own context does not pass the depositor check either
        forged = [pub[0], pub[1], pub[2], pub[3], pub[4]];
        forged[4] = pool.ragequitContext(attacker);
        vm.prank(attacker);
        vm.expectRevert(PrivacyPoolBase.NotDepositor.selector);
        pool.ragequit(proof, forged);

        // 3c. ... or turns what it saw into a withdrawal of the approved note to itself
        PrivacyPoolBase.Withdrawal memory w = PrivacyPoolBase.Withdrawal({
            processor: attacker, recipient: attacker, feeRecipient: address(0), relayFee: 0, data: ""
        });
        uint256[6] memory wpub =
            [uint256(0), pub[1], pub[2], pool.currentRoot(), pool.aspRoot(), pool.computeContext(w)];
        vm.prank(attacker);
        vm.expectRevert(PrivacyPoolBase.InvalidProof.selector);
        pool.withdraw(w, proof, wpub);

        // 4. the victim's own ragequit still works and pays the victim
        assertFalse(pool.spentNullifiers(pub[1]));
        vm.prank(carol);
        pool.ragequit(proof, pub);
        assertEq(carol.balance, value, "victim was not paid");
        assertEq(attacker.balance, 0, "attacker gained something");
        assertTrue(pool.spentNullifiers(pub[1]));
    }

    /// The same proof cannot be used in another pool (context binds the pool address and scope).
    function test_RT2_P07_fixed_proofIsPoolBound_realProof() public {
        OmegaPrivacyPool sibling =
            _deployPool(address(0xA0B0C0), address(0), IWithdrawVerifier(address(new WithdrawVerifier())));
        (uint256[24] memory proof, uint256[5] memory pub) = _rqFix(".native.ragequits.carol");
        vm.prank(_addr("carol"));
        vm.expectRevert(PrivacyPoolBase.NotDepositor.selector); // the label is unknown there
        sibling.ragequit(proof, pub);
    }
}

/// Opt-in: OMEGA_RT2_FFI=1 forge test --ffi --match-path test/redteam2/privacy/RT2RagequitPreimage.t.sol
contract RT2RagequitFfiTest is Test {
    uint256 internal constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    IPoseidon2 internal h2;
    OmegaPrivacyPool internal pool;
    address internal postman = makeAddr("postman");
    address internal victim = makeAddr("victim");
    address internal attacker = makeAddr("attacker");

    function setUp() public {
        IPoseidon1 h1 = IPoseidon1(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_1));
        h2 = IPoseidon2(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_2));
        IPoseidon3 h3 = IPoseidon3(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_3));
        pool = new OmegaPrivacyPool(
            address(0), 0, IFeeSink(address(0)), postman, 0.01 ether, h1, h2, h3,
            IWithdrawVerifier(address(new WithdrawVerifier())), IRagequitVerifier(address(new RagequitVerifier())),
            address(0)
        );
    }

    /// Original PoC steps against the fixed pool, with a runtime proof: the victim's reverted ragequit reveals only
    /// [commitment, nullifierHash, value, label, context]; the attacker cannot reuse it; the victim exits.
    function test_RT2_P07_fixed_ragequitProofCannotBeFrontRun_realProof() public {
        if (!vm.envOr("OMEGA_RT2_FFI", false)) {
            vm.skip(true);
            return;
        }
        uint256 n = uint256(keccak256("rt2-victim-nullifier")) % R;
        uint256 s = uint256(keccak256("rt2-victim-secret")) % R;
        vm.deal(victim, 1 ether);
        uint256 pre = h2.poseidon([n, s]);
        vm.prank(victim);
        uint256 commitment = pool.deposit{value: 1 ether}(address(0), 1 ether, pre);
        uint256 label = uint256(keccak256(abi.encodePacked(pool.SCOPE(), uint256(1)))) % R;
        uint256 aspRoot = _root1(label);
        vm.prank(postman);
        pool.setAspRoot(aspRoot, "approved");

        (uint256[24] memory proof, uint256[5] memory pub) =
            _proveRagequit(1 ether, label, n, s, pool.ragequitContext(victim));
        assertEq(pub[0], commitment);

        // 1. reverted ragequit (wrong account): public calldata
        vm.expectRevert(PrivacyPoolBase.NotDepositor.selector);
        vm.prank(makeAddr("victim-other-account"));
        pool.ragequit(proof, pub);
        // 2. the attacker has only the proof; replaying it fails
        vm.expectRevert(PrivacyPoolBase.NotDepositor.selector);
        vm.prank(attacker);
        pool.ragequit(proof, pub);
        // a proof the attacker makes for itself with a guessed witness does not open the victim's commitment
        (uint256[24] memory p2, uint256[5] memory pub2) =
            _proveRagequit(1 ether, label, n ^ 1, s, pool.ragequitContext(attacker));
        assertTrue(pub2[0] != commitment);
        vm.expectRevert(PrivacyPoolBase.NotDepositor.selector);
        vm.prank(attacker);
        pool.ragequit(p2, pub2);
        // 3. the victim exits
        vm.prank(victim);
        pool.ragequit(proof, pub);
        assertEq(victim.balance, 1 ether);
        assertEq(attacker.balance, 0);
    }

    function _proveRagequit(uint256 value, uint256 label, uint256 n, uint256 s, uint256 context)
        internal
        returns (uint256[24] memory proof, uint256[5] memory pub)
    {
        string memory json = string.concat(
            '{"value":"', vm.toString(value), '","label":"', vm.toString(label), '","nullifier":"', vm.toString(n),
            '","secret":"', vm.toString(s), '","context":"', vm.toString(context), '"}'
        );
        string[] memory cmd = new string[](4);
        cmd[0] = "node";
        cmd[1] = "test/privacy/scripts/shielded-prover.cjs";
        cmd[2] = "prove-ragequit";
        cmd[3] = json;
        (proof, pub) = abi.decode(vm.ffi(cmd), (uint256[24], uint256[5]));
    }

    /// Root of a depth-20 Poseidon tree holding one leaf (same zero values as the pool).
    function _root1(uint256 leaf) internal view returns (uint256 h) {
        h = leaf;
        for (uint256 lvl = 0; lvl < 20; lvl++) {
            h = h2.poseidon([h, pool.zeros(lvl)]);
        }
    }
}
