// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {OmegaPrivacyPool} from "../../src/privacy/OmegaPrivacyPool.sol";
import {IFeeSink} from "../../src/privacy/interfaces/IFeeSink.sol";
import {
    IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawVerifier, IRagequitVerifier
} from "../../src/privacy/interfaces/IPoseidon.sol";
import {PrivacyPoolBase} from "../../src/privacy/PrivacyPoolBase.sol";
import {PreimageRagequitVerifier, preimageRagequit} from "./RagequitTestSupport.sol";
import {PoseidonBytecode} from "../../src/privacy/generated/PoseidonBytecode.sol";
import {WithdrawVerifier} from "../../src/privacy/generated/WithdrawVerifier.sol";
import {MockFeeSink} from "./PrivacyMocks.sol";

/// Drives deposits, ragequits (on-chain computable spends) and fee flushes with many actors.
/// Proof-based withdrawals are covered by the fixture tests (proofs cannot be generated inside the fuzzer).
contract PoolHandler is Test {
    OmegaPrivacyPool public pool;
    IPoseidon2 public h2;
    IPoseidon1 public h1;
    IPoseidon3 public h3;
    uint256 public ghostUnspent;
    uint256 public ghostFeesFlushed;

    struct Note {
        address owner;
        uint256 value;
        uint256 label;
        uint256 nullifier;
        uint256 secret;
        bool spent;
    }

    Note[] public notes;
    uint256 internal salt;

    constructor(OmegaPrivacyPool p, IPoseidon1 _h1, IPoseidon2 _h2, IPoseidon3 _h3) {
        pool = p;
        h1 = _h1;
        h2 = _h2;
        h3 = _h3;
    }

    function _rq(Note storage nt) internal view returns (uint256[24] memory, uint256[5] memory) {
        return preimageRagequit(h1, h2, h3, pool, nt.owner, nt.value, nt.label, nt.nullifier, nt.secret);
    }

    function deposit(uint256 actorSeed, uint256 amount) external {
        address actor = address(uint160(uint256(keccak256(abi.encode("actor", actorSeed % 8))) | 1));
        amount = bound(amount, 1, 1_000 ether);
        salt++;
        uint256 n = uint256(keccak256(abi.encode("n", salt))) % pool.SNARK_SCALAR_FIELD();
        uint256 s = uint256(keccak256(abi.encode("s", salt))) % pool.SNARK_SCALAR_FIELD();
        uint256 pre = h2.poseidon([n, s]);
        uint256 fee = amount * pool.VETTING_FEE_BPS() / 10_000;
        if (amount - fee == 0) return;
        vm.deal(actor, amount);
        vm.prank(actor);
        pool.deposit{value: amount}(address(0), amount, pre);
        uint256 label = uint256(keccak256(abi.encodePacked(pool.SCOPE(), pool.depositNonce()))) % pool.SNARK_SCALAR_FIELD();
        notes.push(Note(actor, amount - fee, label, n, s, false));
        ghostUnspent += amount - fee;
    }

    function ragequit(uint256 idx) external {
        if (notes.length == 0) return;
        Note storage nt = notes[idx % notes.length];
        if (nt.spent) return;
        (uint256[24] memory rq, uint256[5] memory pub) = _rq(nt);
        vm.prank(nt.owner);
        pool.ragequit(rq, pub);
        nt.spent = true;
        ghostUnspent -= nt.value;
    }

    function ragequitTwice(uint256 idx) external {
        if (notes.length == 0) return;
        Note storage nt = notes[idx % notes.length];
        if (!nt.spent) return;
        (uint256[24] memory rq, uint256[5] memory pub) = _rq(nt);
        vm.prank(nt.owner);
        try pool.ragequit(rq, pub) {
            revert("double ragequit succeeded");
        } catch {}
    }

    function flush() external {
        uint256 f = pool.accruedFees();
        if (f == 0) return;
        pool.flushFees();
        ghostFeesFlushed += f;
    }
}

contract OmegaPrivacyPoolInvariantTest is Test {
    OmegaPrivacyPool internal pool;
    PoolHandler internal handler;
    MockFeeSink internal sink;

    function setUp() public {
        IPoseidon1 h1 = IPoseidon1(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_1));
        IPoseidon2 h2 = IPoseidon2(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_2));
        IPoseidon3 h3 = IPoseidon3(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_3));
        sink = new MockFeeSink();
        pool = new OmegaPrivacyPool(
            // minimum deposit 1 wei keeps the fuzzed deposit domain identical to before the RT-08 change
            address(0), 50, IFeeSink(address(sink)), makeAddr("postman"), 1, h1, h2, h3,
            IWithdrawVerifier(address(new WithdrawVerifier())),
            IRagequitVerifier(address(new PreimageRagequitVerifier(h1, h2, h3))), address(0)
        );
        handler = new PoolHandler(pool, h1, h2, h3);
        targetContract(address(handler));
    }

    /// pool balance >= sum of unspent note values (+ fees not yet flushed)
    function invariant_balanceCoversUnspentNotes() public view {
        assertGe(address(pool).balance, handler.ghostUnspent() + pool.accruedFees());
    }

    /// the pool's own liability counter equals the independently tracked sum of unspent notes
    function invariant_liabilityCounterExact() public view {
        assertEq(pool.totalNoteValue(), handler.ghostUnspent());
    }

    /// fees only ever leave via the sink, in aggregate
    function invariant_feesConserved() public view {
        assertEq(sink.totalNative(), handler.ghostFeesFlushed());
        assertEq(address(pool).balance, pool.totalNoteValue() + pool.accruedFees());
    }

    function testFuzz_depositFeeMath(uint128 amount) public {
        vm.assume(amount > 1);
        uint256 fee = uint256(amount) * 50 / 10_000;
        vm.assume(amount - fee > 0);
        vm.deal(address(this), amount);
        pool.deposit{value: amount}(address(0), amount, uint256(keccak256(abi.encode(amount))) % pool.SNARK_SCALAR_FIELD() | 1);
        assertEq(pool.totalNoteValue() + pool.accruedFees(), amount);
        assertEq(address(pool).balance, amount);
    }
}
