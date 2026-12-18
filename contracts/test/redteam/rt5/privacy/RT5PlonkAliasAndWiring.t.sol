// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PrivacyTestBase} from "../../../privacy/PrivacyTestBase.sol";
import {PrivacyPoolBase} from "../../../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../../../src/privacy/OmegaPrivacyPool.sol";
import {IFeeSink} from "../../../../src/privacy/interfaces/IFeeSink.sol";
import {IWithdrawVerifier, IRagequitVerifier} from "../../../../src/privacy/interfaces/IPoseidon.sol";
import {WithdrawVerifier} from "../../../../src/privacy/generated/WithdrawVerifier.sol";
import {RagequitVerifier} from "../../../../src/privacy/generated/RagequitVerifier.sol";
import {WithdrawPQVerifier} from "../../../../src/privacy/generated/WithdrawPQVerifier.sol";
import {RT5RawTemplateRagequitVerifier} from "./RT5RawTemplateRagequitVerifier.sol";

/// Verifier stand-ins with broken return data (pool must not treat them as success).
contract RT5SilentVerifier {
    fallback() external {} // returns nothing
}

contract RT5NonBoolVerifier {
    fallback() external {
        assembly {
            mstore(0, 2)
            return(0, 32)
        }
    }
}

contract RT5ShortVerifier {
    fallback() external {
        assembly {
            mstore(0, 1)
            return(31, 1) // one byte 0x01
        }
    }
}

/// Mock governed fee config: one cold SLOAD, like OmegaFeeConfig.feeBps.
contract RT5FeeConfig {
    mapping(bytes32 => uint16) public fee;

    function set(bytes32 p, uint16 b) external {
        fee[p] = b;
    }

    function feeBps(bytes32 p) external view returns (uint16) {
        return fee[p];
    }
}

contract RT5Sink is IFeeSink {
    function receivePoolFees(address, uint256) external payable {}
}

/// Red team round 5 (2026-12-16), PLONK switch.
///
/// The fixture file rt5_alias_proofs.json is produced by a PATCHED snarkjs 0.7.6 prover
/// (scratch script forge_alias.cjs: the Fiat-Shamir transcript absorbs public signal i as the 32-byte value x + r
/// instead of x). Everything else is the honest witness and the real ragequit_main.zkey.
/// It showed that the snarkjs PLONK verifier template ACCEPTS a public signal >= r when the prover builds the
/// transcript for it (RT5RawTemplateRagequitVerifier, the unpatched template). Fix: scripts/export-solidity.js now
/// inserts checkField on every public signal, so the generated verifiers reject these proofs themselves; the pools'
/// InvalidPublicSignal check stays as the first layer.
contract RT5PlonkAliasAndWiringTest is PrivacyTestBase {
    uint256 internal constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    OmegaPrivacyPool internal pool;
    RagequitVerifier internal rq;
    string internal ax;

    function setUp() public {
        _baseSetUp();
        rq = RagequitVerifier(address(rqVerifier));
        pool = _deployPool(_addr("poolNative"), address(0), IWithdrawVerifier(address(new WithdrawVerifier())));
        ax = vm.readFile("test/redteam/rt5/privacy/rt5_alias_proofs.json");
    }

    function _alias(string memory k) internal view returns (uint256[24] memory proof, uint256[5] memory pub) {
        uint256[] memory x = vm.parseJsonUintArray(ax, string.concat(".", k, ".proof"));
        for (uint256 i = 0; i < 24; i++) proof[i] = x[i];
        uint256[] memory p = vm.parseJsonUintArray(ax, string.concat(".", k, ".pub"));
        for (uint256 i = 0; i < 5; i++) pub[i] = p[i];
    }

    function _depositAllNative() internal {
        for (uint256 i = 0; i < 3; i++) {
            string memory p = string.concat(".native.deposits[", vm.toString(i), "]");
            address who = vm.parseJsonAddress(fx, string.concat(p, ".depositor"));
            uint256 amount = _u(string.concat(p, ".amount"));
            vm.deal(who, amount);
            vm.prank(who);
            pool.deposit{value: amount}(address(0), amount, _u(string.concat(p, ".precommitment")));
        }
    }

    /// The forged proof for nullifierHash + r verifies on the RAW snarkjs template (the finding) ...
    function test_forgedAliasedNullifierProof_isAcceptedByRawTemplate() public {
        RT5RawTemplateRagequitVerifier raw = new RT5RawTemplateRagequitVerifier();
        (uint256[24] memory proof, uint256[5] memory pub) = _alias("carol");
        assertGe(pub[1], R, "signal is out of field");
        assertTrue(raw.verifyProof(proof, pub), "raw template accepts nullifierHash + r with a matching transcript");
        // the honest reduced signal does NOT verify with this proof (transcript differs)
        pub[1] -= R;
        assertFalse(raw.verifyProof(proof, pub));
        (proof, pub) = _alias("bob");
        assertTrue(raw.verifyProof(proof, pub), "second note too");
        (proof, pub) = _alias("carolCommitment");
        assertGe(pub[0], R);
        assertTrue(raw.verifyProof(proof, pub), "commitment + r accepted as well");
    }

    /// ... and is rejected by the generated (post-processed) RagequitVerifier itself (defence in depth).
    function test_forgedAliasProofs_rejectedByGeneratedVerifier() public view {
        string[3] memory ks = ["carol", "bob", "carolCommitment"];
        for (uint256 i = 0; i < 3; i++) {
            (uint256[24] memory proof, uint256[5] memory pub) = _alias(ks[i]);
            assertFalse(rq.verifyProof(proof, pub), "generated verifier rejects the aliased signal");
        }
        // the honest proofs still verify
        (uint256[24] memory hp, uint256[5] memory hpub) = _rqFix(".native.ragequits.carol");
        assertTrue(rq.verifyProof(hp, hpub));
    }

    /// Every public signal of every generated verifier is bounded: honest proof + r on any one signal (and the
    /// boundary value r itself) is false, never a revert, never true.
    function test_generatedVerifiers_rejectEverySignalAtOrAboveR() public {
        (uint256[24] memory hp,) = _rqFix(".native.ragequits.carol");
        for (uint256 i = 0; i < 5; i++) {
            (, uint256[5] memory p) = _rqFix(".native.ragequits.carol");
            p[i] += R;
            assertFalse(rq.verifyProof(hp, p));
            p[i] = R;
            assertFalse(rq.verifyProof(hp, p));
            p[i] = type(uint256).max;
            assertFalse(rq.verifyProof(hp, p));
        }
        WithdrawVerifier wv = new WithdrawVerifier();
        WFix memory f = _w(".native.withdrawals.fullNoChange");
        uint256[6] memory w6 = _pub6(f);
        assertTrue(wv.verifyProof(f.proof, w6));
        for (uint256 i = 0; i < 6; i++) {
            uint256[6] memory p = _pub6(f); // fresh copy (memory arrays alias on assignment)
            p[i] += R;
            assertFalse(wv.verifyProof(f.proof, p));
        }
        WithdrawPQVerifier pv = new WithdrawPQVerifier();
        WFix memory g = _w(".pq.withdrawals.partial");
        uint256[7] memory w7 = _pub7(g);
        assertTrue(pv.verifyProof(g.proof, w7));
        for (uint256 i = 0; i < 7; i++) {
            uint256[7] memory p = _pub7(g);
            p[i] += R;
            assertFalse(pv.verifyProof(g.proof, p));
        }
    }

    /// Double ragequit through an aliased nullifier: refused by the pool (first layer) and by the verifier.
    function test_forgedAliasedNullifier_doubleRagequit_refusedByPool() public {
        _depositAllNative();
        address carol = vm.parseJsonAddress(fx, ".native.deposits[2].depositor");
        (uint256[24] memory hp, uint256[5] memory hpub) = _rqFix(".native.ragequits.carol");
        uint256 poolBefore = address(pool).balance;
        vm.prank(carol);
        pool.ragequit(hp, hpub);
        assertEq(poolBefore - address(pool).balance, hpub[2]);

        (uint256[24] memory proof, uint256[5] memory pub) = _alias("carol");
        assertFalse(rq.verifyProof(proof, pub), "verifier alone refuses it now");
        assertFalse(pool.spentNullifiers(pub[1]), "fresh mapping key");
        vm.prank(carol);
        vm.expectRevert(PrivacyPoolBase.InvalidPublicSignal.selector);
        pool.ragequit(proof, pub);
    }

    function test_forgedAliasedCommitment_refusedByPool() public {
        _depositAllNative();
        address carol = vm.parseJsonAddress(fx, ".native.deposits[2].depositor");
        (uint256[24] memory proof, uint256[5] memory pub) = _alias("carolCommitment");
        vm.prank(carol);
        vm.expectRevert(PrivacyPoolBase.InvalidPublicSignal.selector);
        pool.ragequit(proof, pub);
    }

    /// The real fixture proofs verify through the pool with the generated verifiers (ABI layout of uint256[24]).
    function test_realFixtureProofs_verifyThroughPool() public {
        _depositAllNative();
        vm.prank(postman);
        pool.setAspRoot(_u(".native.aspRoot"), bytes32("asp"));
        WFix memory f = _w(".native.withdrawals.fullNoChange");
        uint256 nh = f.pub[1];
        vm.prank(f.w.processor);
        pool.withdraw(f.w, f.proof, _pub6(f));
        assertTrue(pool.spentNullifiers(nh));
        // fullNoChange spent carol's note: her ragequit must now fail; bob's real ragequit proof works
        (uint256[24] memory hp, uint256[5] memory hpub) = _rqFix(".native.ragequits.carol");
        vm.prank(vm.parseJsonAddress(fx, ".native.deposits[2].depositor"));
        vm.expectRevert(PrivacyPoolBase.NullifierSpent.selector);
        pool.ragequit(hp, hpub);
        (hp, hpub) = _rqFix(".native.ragequits.bob");
        vm.prank(vm.parseJsonAddress(fx, ".native.deposits[1].depositor"));
        pool.ragequit(hp, hpub);
    }

    /// Verifiers returning nothing / non-bool / short data are never success.
    function test_brokenVerifierReturnData_isNeverSuccess() public {
        address[3] memory vs =
            [address(new RT5SilentVerifier()), address(new RT5NonBoolVerifier()), address(new RT5ShortVerifier())];
        WFix memory f = _w(".native.withdrawals.fullNoChange");
        for (uint256 i = 0; i < 3; i++) {
            address at = address(uint160(0xBEEF00 + i));
            deployCodeTo(
                "OmegaPrivacyPool.sol:OmegaPrivacyPool",
                abi.encode(
                    address(0), FEE_BPS, IFeeSink(address(sink)), postman, MIN_DEPOSIT, h1, h2, h3,
                    IWithdrawVerifier(vs[i]), IRagequitVerifier(vs[i]), address(0)
                ),
                at
            );
            OmegaPrivacyPool p = OmegaPrivacyPool(payable(at));
            (uint256[24] memory hp, uint256[5] memory hpub) = _rqFix(".native.ragequits.carol");
            vm.expectRevert();
            p.ragequit(hp, hpub);
            vm.prank(f.w.processor);
            vm.expectRevert();
            p.withdraw(f.w, f.proof, _pub6(f));
        }
        // an EOA verifier is refused at construction
        vm.expectRevert(PrivacyPoolBase.InvalidConfig.selector);
        new OmegaPrivacyPool(
            address(0), FEE_BPS, IFeeSink(address(sink)), postman, MIN_DEPOSIT, h1, h2, h3,
            IWithdrawVerifier(makeAddr("eoa-verifier")), IRagequitVerifier(address(rq)), address(0)
        );
    }

    /// 63/64 gas griefing of the fail-open fee read: search a gas window where the config staticcall runs out of
    /// gas but the deposit still completes (fee would silently be 0). Expected: no such window.
    function test_feeConfigFailOpen_gasGriefing_noWindow() public {
        RT5FeeConfig cfg = new RT5FeeConfig();
        RT5Sink s = new RT5Sink();
        bytes32 prod = keccak256("POOL_DEPOSIT");
        cfg.set(prod, 100);
        OmegaPrivacyPool gp = new OmegaPrivacyPool(
            address(0), 0, IFeeSink(address(s)), postman, MIN_DEPOSIT, h1, h2, h3,
            IWithdrawVerifier(address(rq)), IRagequitVerifier(address(rq)), address(cfg)
        );
        address u = makeAddr("griefer");
        vm.deal(u, 1000 ether);
        uint256 zeroFee;
        uint256 ok;
        for (uint256 g = 30_000; g < 3_000_000; g += 1_000) {
            vm.prank(u);
            try gp.deposit{value: 1 ether, gas: g}(address(0), 1 ether, 1000 + g) {
                ok++;
                if (gp.accruedFees() == 0) zeroFee++;
                break;
            } catch {}
        }
        assertGt(ok, 0, "deposit never succeeded in range");
        assertEq(zeroFee, 0, "gas window found where fee read fails open");
        assertEq(gp.accruedFees(), 1 ether / 100);
    }
}
