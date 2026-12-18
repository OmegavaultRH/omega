// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ShieldedActionsFixture} from "./ShieldedActionsFixture.sol";
import {ShieldedBatchSwap} from "../../../src/privacy/actions/ShieldedBatchSwap.sol";
import {IShieldedPoolRegistry, IShieldedRagequitPool} from "../../../src/privacy/interfaces/IShieldedAction.sol";
import {PrivacyPoolBase} from "../../../src/privacy/PrivacyPoolBase.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {ShieldedExit} from "../../../src/privacy/actions/ShieldedExit.sol";

contract ShieldedBatchSwapTest is ShieldedActionsFixture {
    ShieldedBatchSwap internal batch;
    uint64 internal constant EPOCH = 10 minutes;
    uint64 internal constant REFUND = 1 hours;

    function setUp() public override {
        super.setUp();
        batch = new ShieldedBatchSwap(IShieldedPoolRegistry(address(preg)), adapter, EPOCH, REFUND);
    }

    function _intent(uint256 minOut, string memory tag) internal view returns (bytes memory) {
        return abi.encode(
            ShieldedBatchSwap.IntentData({
                epoch: batch.currentEpoch(),
                router: address(v3router),
                poolFee: POOL_FEE,
                outputPool: address(poolUsdc),
                minAmountOut: minOut,
                outputPrecommitment: _pre(string.concat(tag, "/out")),
                refundPrecommitment: _pre(string.concat(tag, "/refund")),
                exitCommitment: EXIT_C
            })
        );
    }

    function _id() internal view returns (bytes32) {
        return batch.batchId(batch.currentEpoch(), address(weth), address(v3router), POOL_FEE, address(poolUsdc));
    }

    function _all(uint256 n) internal pure returns (bool[] memory b) {
        b = new bool[](n);
        for (uint256 i = 0; i < n; i++) b[i] = true;
    }

    function _escrowMatches() internal view {
        assertGe(weth.balanceOf(address(batch)), batch.escrowed(address(weth)));
        assertGe(usdc.balanceOf(address(batch)), batch.escrowed(address(usdc)));
    }

    function test_batch_threeIntents_oneSwap_proRataNotes() public {
        bytes32 id = _id();
        uint256[3] memory amts = [uint256(1 ether), 2 ether, 0.5 ether];
        for (uint256 i = 0; i < 3; i++) {
            _spend(poolWeth, _w(address(batch), 0, _intent(1_000e6 * amts[i] / 1 ether, vm.toString(i))), amts[i]);
        }
        assertEq(batch.escrowed(address(weth)), 3.5 ether);
        vm.expectRevert(ShieldedBatchSwap.EpochNotOver.selector);
        batch.execute(id, _all(3));

        vm.warp((uint256(batch.currentEpoch()) + 1) * EPOCH);
        uint256 total = 3.5 ether;
        uint256 expOut = v3router.quoteExactInputSingle(address(weth), address(usdc), POOL_FEE, total - total * FEE_BPS / 10_000);
        uint256 s0 = expOut * amts[0] / total;
        uint256 s1 = expOut * amts[1] / total;
        vm.expectEmit(address(batch));
        emit ShieldedBatchSwap.Delivered(id, 0, address(poolUsdc), s0, false);
        vm.expectEmit(address(batch));
        emit ShieldedBatchSwap.Delivered(id, 1, address(poolUsdc), s1, false);
        vm.expectEmit(address(batch));
        emit ShieldedBatchSwap.Delivered(id, 2, address(poolUsdc), expOut - s0 - s1, false);
        uint256 out = batch.execute(id, _all(3));
        assertEq(out, expOut);
        assertEq(weth.balanceOf(address(collector)), total * FEE_BPS / 10_000, "one Omega fee on the batch");
        assertTrue(adapter.nonceUsed(address(batch), 1), "one swap through the fee adapter");
        assertFalse(adapter.nonceUsed(address(batch), 2), "only one swap");
        ShieldedBatchSwap.Intent[] memory its = batch.intents(id);
        for (uint256 i = 0; i < 3; i++) {
            assertEq(its[i].state, 1, "delivered");
            assertTrue(poolUsdc.usedPrecommitments(its[i].outputPrecommitment));
        }
        assertEq(batch.escrowed(address(weth)), 0);
        assertEq(batch.escrowed(address(usdc)), 0);
        assertEq(weth.balanceOf(address(batch)), 0);
        assertEq(usdc.balanceOf(address(batch)), 0);
        vm.expectRevert(ShieldedBatchSwap.AlreadyExecuted.selector);
        batch.execute(id, _all(3));
    }

    function test_batch_wrongEpochRevertsSpend() public {
        bytes memory d = abi.encode(
            ShieldedBatchSwap.IntentData(batch.currentEpoch() + 1, address(v3router), POOL_FEE, address(poolUsdc), 1, 5, 6, EXIT_C)
        );
        _spendExpect(poolWeth, _w(address(batch), 0, d), 1 ether,
            abi.encodeWithSelector(ShieldedBatchSwap.WrongEpoch.selector, batch.currentEpoch(), batch.currentEpoch() + 1));
    }

    function test_batch_greedyIntentExcluded_refundedToSourcePool() public {
        bytes32 id = _id();
        _spend(poolWeth, _w(address(batch), 0, _intent(1_000e6, "honest")), 1 ether);
        _spend(poolWeth, _w(address(batch), 0, _intent(1_000_000e6, "greedy")), 1 ether); // impossible minimum
        vm.warp((uint256(batch.currentEpoch()) + 1) * EPOCH);
        vm.expectRevert(bytes("Too little received"));
        batch.execute(id, _all(2));
        bool[] memory inc = new bool[](2);
        inc[0] = true;
        batch.execute(id, inc);
        ShieldedBatchSwap.Intent[] memory its = batch.intents(id);
        assertEq(its[0].state, 1);
        assertEq(its[1].state, 1);
        assertTrue(poolWeth.usedPrecommitments(its[1].refundPrecommitment), "greedy intent refunded as a WETH note");
        _escrowMatches();
        assertEq(weth.balanceOf(address(batch)), 0);
    }

    function test_batch_notExecuted_refundAfterDelay() public {
        bytes32 id = _id();
        _spend(poolWeth, _w(address(batch), 0, _intent(1e6, "a")), 1 ether); // RT2-P-02: minimum >= output MIN_DEPOSIT
        uint64 e = batch.currentEpoch();
        vm.warp((uint256(e) + 1) * EPOCH + REFUND - 1);
        vm.expectRevert(ShieldedBatchSwap.RefundNotYet.selector);
        batch.refundExpired(id);
        vm.warp((uint256(e) + 1) * EPOCH + REFUND);
        vm.expectRevert(ShieldedBatchSwap.ExecutionWindowClosed.selector);
        batch.execute(id, _all(1));
        batch.refundExpired(id);
        assertTrue(poolWeth.usedPrecommitments(batch.intents(id)[0].refundPrecommitment));
        assertEq(weth.balanceOf(address(batch)), 0);
    }

    /// A griefer front-runs an intent's output precommitment: that intent falls back to its refund precommitment;
    /// the others are unaffected. If both are taken, the output stays owed and retryable; nothing is lost.
    function test_batch_frontRunOutputPrecommitment_fallsBack() public {
        bytes32 id = _id();
        _spend(poolWeth, _w(address(batch), 0, _intent(100e6, "x")), 1 ether);
        _spend(poolWeth, _w(address(batch), 0, _intent(100e6, "y")), 1 ether);
        // griefer takes x's output precommitment and y's output AND refund precommitments
        usdc.mint(address(this), 10e6);
        usdc.approve(address(poolUsdc), 10e6);
        poolUsdc.deposit(address(usdc), 2e6, _pre("x/out"));
        poolUsdc.deposit(address(usdc), 2e6, _pre("y/out"));
        poolUsdc.deposit(address(usdc), 2e6, _pre("y/refund"));
        vm.warp((uint256(batch.currentEpoch()) + 1) * EPOCH);
        batch.execute(id, _all(2));
        ShieldedBatchSwap.Intent[] memory its = batch.intents(id);
        assertEq(its[0].state, 1, "x delivered via refund precommitment");
        assertEq(its[1].state, 2, "y owed");
        assertGt(its[1].owed, 0);
        assertEq(usdc.balanceOf(address(batch)), its[1].owed);
        assertEq(batch.escrowed(address(usdc)), its[1].owed);
        vm.expectRevert(ShieldedBatchSwap.BadIndex.selector);
        batch.retry(id, 0);
        batch.retry(id, 1); // still blocked: stays owed, nothing moves
        assertEq(batch.intents(id)[1].state, 2);
        _escrowMatches();
    }

    function _intentN(uint256 minOut, uint256 outPre, uint256 refundPre) internal view returns (bytes memory) {
        return abi.encode(
            ShieldedBatchSwap.IntentData(batch.currentEpoch(), address(v3router), POOL_FEE, address(poolUsdc), minOut, outPre, refundPre, EXIT_C)
        );
    }

    uint256 internal constant N1 = 101;
    uint256 internal constant S1 = 102;
    uint256 internal constant N2 = 201;
    uint256 internal constant S2 = 202;

    /// Batch output notes and refund notes both keep a ragequit path for the intent's exit owner.
    function test_batch_outputAndRefundNotes_exitRagequit() public {
        bytes32 id = _id();
        _spend(poolWeth, _w(address(batch), 0, _intentN(1e6, h2.poseidon([N1, S1]), _pre("r1"))), 1 ether);
        _spend(poolWeth, _w(address(batch), 0, _intentN(1_000_000e6, _pre("o2"), h2.poseidon([N2, S2]))), 1 ether); // excluded
        vm.warp((uint256(batch.currentEpoch()) + 1) * EPOCH);
        bool[] memory inc = new bool[](2);
        inc[0] = true;
        uint256 usdcNonce = poolUsdc.depositNonce();
        uint256 wethNonce = poolWeth.depositNonce();
        uint256 out = batch.execute(id, inc);
        _exitRefundNote(wethNonce + 1);
        _exitOutputNote(usdcNonce + 1, out);
        _escrowMatches();
        assertEq(weth.balanceOf(address(batch)), 0);
        assertEq(usdc.balanceOf(address(batch)), 0);
    }

    function _exitRefundNote(uint256 nonce_) internal {
        uint256 label = uint256(keccak256(abi.encodePacked(poolWeth.SCOPE(), nonce_))) % poolWeth.SNARK_SCALAR_FIELD();
        uint256 value = 1 ether - 1 ether * VET_BPS / 10_000;
        (uint256[24] memory ep, uint256[5] memory epub) =
            _exitArgs(poolWeth, address(batch), value, label, N2, S2);
        vm.prank(makeAddr("not-owner"));
        vm.expectRevert(ShieldedExit.NotExitOwner.selector);
        batch.exitRagequit(address(poolWeth), ep, epub, EXIT_SALT);
        vm.prank(exitOwner);
        batch.exitRagequit(address(poolWeth), ep, epub, EXIT_SALT);
        assertEq(weth.balanceOf(exitOwner), value);
    }

    function _exitOutputNote(uint256 nonce_, uint256 out) internal {
        uint256 label = uint256(keccak256(abi.encodePacked(poolUsdc.SCOPE(), nonce_))) % poolUsdc.SNARK_SCALAR_FIELD();
        uint256 value = out - out * VET_BPS / 10_000;
        (uint256[24] memory ep, uint256[5] memory epub) =
            _exitArgs(poolUsdc, address(batch), value, label, N1, S1);
        vm.prank(exitOwner);
        batch.exitRagequit(address(poolUsdc), ep, epub, EXIT_SALT);
        assertEq(usdc.balanceOf(exitOwner), value);
    }

    function test_batch_zeroExitCommitmentRefused() public {
        bytes memory d = abi.encode(
            ShieldedBatchSwap.IntentData(batch.currentEpoch(), address(v3router), POOL_FEE, address(poolUsdc), 1, 5, 6, bytes32(0))
        );
        _spendExpect(poolWeth, _w(address(batch), 0, d), 1 ether, abi.encodeWithSelector(ShieldedBatchSwap.InvalidIntent.selector));
    }

    function test_batch_rejectsBadIntentsAndCallers() public {
        bytes memory d = abi.encode(
            ShieldedBatchSwap.IntentData(batch.currentEpoch(), address(v3router), POOL_FEE, address(poolUsdc), 0, 5, 6, EXIT_C)
        );
        _spendExpect(poolWeth, _w(address(batch), 0, d), 1 ether, abi.encodeWithSelector(ShieldedBatchSwap.InvalidIntent.selector));
        d = abi.encode(ShieldedBatchSwap.IntentData(batch.currentEpoch(), address(v3router), POOL_FEE, address(poolUsdc), 1, 5, 5, EXIT_C));
        _spendExpect(poolWeth, _w(address(batch), 0, d), 1 ether, abi.encodeWithSelector(ShieldedBatchSwap.InvalidIntent.selector));
        d = abi.encode(ShieldedBatchSwap.IntentData(batch.currentEpoch(), address(v3router), POOL_FEE, address(poolEth2), 1, 5, 6, EXIT_C));
        _spendExpect(poolWeth, _w(address(batch), 0, d), 1 ether, abi.encodeWithSelector(ShieldedBatchSwap.WrongAsset.selector));
        d = abi.encode(ShieldedBatchSwap.IntentData(batch.currentEpoch(), address(v3router), POOL_FEE, address(poolUsdc), 1, 5, 6, EXIT_C));
        // native pools: the batch contract has no receive(), so the pool's payment itself fails (fail closed)
        _spendExpect(poolEth, _w(address(batch), 0, d), 1 ether, abi.encodeWithSelector(PrivacyPoolBase.TransferFailed.selector));
        // stray tokens do not count as funding an intent
        weth.mint(address(batch), 1 ether);
        vm.expectRevert(abi.encodeWithSelector(ShieldedBatchSwap.UnknownPool.selector, address(this)));
        batch.onShieldedWithdraw(address(weth), 1 ether, d);
    }
}
