// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SymTest} from "./SVM.sol";
import {OmegaPrivacyPool} from "omega/privacy/OmegaPrivacyPool.sol";
import {PrivacyPoolBase} from "omega/privacy/PrivacyPoolBase.sol";
import {IFeeSink} from "omega/privacy/interfaces/IFeeSink.sol";
import {
    IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawVerifier, IRagequitVerifier
} from "omega/privacy/interfaces/IPoseidon.sol";

contract HashMock {
    uint256 constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    function poseidon(uint256[1] calldata x) external pure returns (uint256) {
        return uint256(keccak256(abi.encode(x))) % R;
    }

    function poseidon(uint256[2] calldata x) external pure returns (uint256) {
        return uint256(keccak256(abi.encode(x))) % R;
    }

    function poseidon(uint256[3] calldata x) external pure returns (uint256) {
        return uint256(keccak256(abi.encode(x))) % R;
    }
}

/// The WORST possible verifier: it accepts every proof. Properties proved with it hold even if the circuit or the
/// trusted setup were broken, i.e. they come from the pool's own bookkeeping.
contract AcceptAll {
    function verifyProof(uint256[24] calldata, uint256[6] calldata)
        external
        pure
        returns (bool)
    {
        return true;
    }

    function verifyProof(uint256[24] calldata, uint256[5] calldata)
        external
        pure
        returns (bool)
    {
        return true;
    }
}

contract SinkMock {
    function receivePoolFees(address, uint256) external payable {}
}

/// Privacy pool bookkeeping, inductive over arbitrary (symbolic) pool storage, any caller, any calldata, with a
/// verifier that accepts everything:
///   (P1) a spent nullifier hash stays spent, and no successful withdraw or ragequit uses it again;
///   (P2) a successful ragequit is sent by depositors[label] and pays only that address;
///   (P3) balance >= totalNoteValue + accruedFees (native pool).
contract PrivacySym is Test, SymTest {
    OmegaPrivacyPool internal pool;
    address internal postman = address(0x5000);

    function setUp() public {
        HashMock h = new HashMock();
        AcceptAll v = new AcceptAll();
        pool = new OmegaPrivacyPool(
            address(0),
            50,
            IFeeSink(address(new SinkMock())),
            postman,
            0.01 ether,
            IPoseidon1(address(h)),
            IPoseidon2(address(h)),
            IPoseidon3(address(h)),
            IWithdrawVerifier(address(v)),
            IRagequitVerifier(address(v)),
            address(0)
        );
        svm.enableSymbolicStorage(address(pool));
    }

    function _concreteTree() internal view {
        // Slots written by the constructor (tree zeros, filledSubtrees, root, leaf index 0) stay concrete under
        // enableSymbolicStorage; everything else (mappings: nullifiers, depositors, commitments, totals) is symbolic.
        assertEq(pool.nextLeafIndex(), 0);
    }

    function check_spentNullifierStaysSpent(uint256 k, address caller, uint256 value) public {
        vm.assume(pool.spentNullifiers(k));
        _concreteTree();
        vm.assume(caller != address(pool));
        bytes memory data = svm.createCalldata("OmegaPrivacyPool");
        vm.deal(caller, value);
        vm.prank(caller);
        (bool ok,) = address(pool).call{value: value}(data);
        ok;
        assertTrue(pool.spentNullifiers(k), "nullifier unspent again");
    }

    function check_withdrawCannotReuseNullifier(
        PrivacyPoolBase.Withdrawal calldata w,
        uint256[24] calldata proof,
        uint256[6] calldata pub
    ) public {
        vm.assume(pool.spentNullifiers(pub[1]));
        _concreteTree();
        vm.prank(w.processor);
        try pool.withdraw(w, proof, pub) {
            assertTrue(false, "withdraw reused a spent nullifier");
        } catch {}
    }

    function check_ragequitOnlyByDepositor(address caller, uint256[24] calldata proof, uint256[5] calldata pub)
        public
    {
        address dep = pool.depositors(pub[3]);
        bool spentBefore = pool.spentNullifiers(pub[1]);
        vm.assume(caller != address(pool));
        uint256 callerBefore = caller.balance;
        uint256 poolBefore = address(pool).balance;
        vm.prank(caller);
        try pool.ragequit(proof, pub) {
            assertEq(caller, dep, "ragequit by someone other than the depositor");
            assertFalse(spentBefore, "ragequit of a spent note");
            assertTrue(pool.spentNullifiers(pub[1]));
            assertEq(poolBefore - address(pool).balance, pub[2]);
            assertEq(caller.balance - callerBefore, pub[2]);
        } catch {}
    }

    function check_solvent(address caller, uint256 value) public {
        uint256 bal = address(pool).balance;
        uint256 tnv = pool.totalNoteValue();
        uint256 fees = pool.accruedFees();
        vm.assume(tnv <= type(uint128).max && fees <= type(uint128).max && value <= type(uint128).max);
        vm.assume(bal >= tnv + fees);
        _concreteTree();
        vm.assume(caller != address(pool));
        bytes memory data = svm.createCalldata("OmegaPrivacyPool");
        vm.deal(caller, value);
        vm.prank(caller);
        (bool ok,) = address(pool).call{value: value}(data);
        ok;
        assertGe(address(pool).balance, pool.totalNoteValue() + pool.accruedFees(), "pool insolvent");
    }
}
