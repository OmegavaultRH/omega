// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Red team 2 (2026-12-15), privacy track: ShieldedBatchSwap liveness / freeze attacks.

import {ShieldedActionsFixture} from "../../privacy/actions/ShieldedActionsFixture.sol";
import {ShieldedBatchSwap} from "../../../src/privacy/actions/ShieldedBatchSwap.sol";
import {IShieldedPoolRegistry} from "../../../src/privacy/interfaces/IShieldedAction.sol";
import {ShieldedExit} from "../../../src/privacy/actions/ShieldedExit.sol";

contract RT2BatchSwapTest is ShieldedActionsFixture {
    ShieldedBatchSwap internal batch;
    uint64 internal constant EPOCH = 10 minutes;
    uint64 internal constant REFUND = 1 hours;
    address internal attacker = makeAddr("attacker");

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

    /// Griefer deposits MIN_DEPOSIT with a victim's (public) precommitment so the batch's deposit reverts
    /// PrecommitmentReused. The precommitments are in the victim's withdrawal calldata.
    function _squat(address pool, uint256 pre) internal {
        if (pool == address(poolUsdc)) {
            usdc.mint(attacker, 1e6);
            vm.startPrank(attacker);
            usdc.approve(pool, 1e6);
            poolUsdc.deposit(address(usdc), 1e6, pre);
            vm.stopPrank();
        } else {
            weth.mint(attacker, 0.01 ether);
            vm.startPrank(attacker);
            weth.approve(pool, 0.01 ether);
            poolWeth.deposit(address(weth), 0.01 ether, pre);
            vm.stopPrank();
        }
    }

    /// RT2-P-01 (output path): squatting BOTH the output and refund precommitment in the output pool (2 x 1 USDC)
    /// leaves the victim's whole swap output "owed" with no way to ever deliver it: `retry` re-uses the same two
    /// precommitments, and no exit commitment is registered because no note was created. Before the fix the
    /// funds stayed in the batch contract forever. After the fix the intent's exit owner claims them.
    function test_RT2_P01_doubleSquat_outputOwedForever_exitOwnerClaims() public {
        bytes32 id = _id();
        _spend(poolWeth, _w(address(batch), 0, _intent(1_000e6, "victim")), 10 ether);
        _squat(address(poolUsdc), _pre("victim/out"));
        _squat(address(poolUsdc), _pre("victim/refund"));
        vm.warp((uint256(batch.currentEpoch()) + 1) * EPOCH);
        uint256 out = batch.execute(id, _all(1));
        assertGt(out, 20_000e6, "victim's output");
        ShieldedBatchSwap.Intent memory it = batch.intents(id)[0];
        assertEq(it.state, 2, "owed");
        assertEq(it.owed, out);
        // Retrying any number of times, at any time later, never delivers.
        for (uint256 k = 0; k < 3; k++) {
            vm.warp(block.timestamp + 365 days);
            batch.retry(id, 0);
            assertEq(batch.intents(id)[0].state, 2, "still owed");
        }
        assertEq(usdc.balanceOf(address(batch)), out, "frozen in the batch contract");

        // Fix: only the exit owner (commitment from the intent) can claim; a stranger or a wrong salt cannot.
        vm.prank(attacker);
        vm.expectRevert(ShieldedExit.NotExitOwner.selector);
        batch.claimOwed(id, 0, EXIT_SALT);
        vm.prank(exitOwner);
        vm.expectRevert(ShieldedExit.NotExitOwner.selector);
        batch.claimOwed(id, 0, bytes32("wrong"));
        vm.prank(exitOwner);
        batch.claimOwed(id, 0, EXIT_SALT);
        assertEq(usdc.balanceOf(exitOwner), out, "exit owner got the full owed output");
        assertEq(batch.escrowed(address(usdc)), 0);
        assertEq(usdc.balanceOf(address(batch)), 0);
        assertEq(batch.intents(id)[0].state, 1);
        vm.prank(exitOwner);
        vm.expectRevert(ShieldedBatchSwap.BadIndex.selector);
        batch.claimOwed(id, 0, EXIT_SALT); // no double claim
        vm.expectRevert(ShieldedBatchSwap.BadIndex.selector);
        batch.retry(id, 0);
    }

    /// RT2-P-01 (refund path): one squat of the refund precommitment in the SOURCE pool, then the batch is never
    /// executed (or the attacker executes it excluding the victim). The refund can never be deposited.
    function test_RT2_P01_refundSquat_refundOwedForever_exitOwnerClaims() public {
        bytes32 id = _id();
        _spend(poolWeth, _w(address(batch), 0, _intent(1_000e6, "victim")), 10 ether);
        _squat(address(poolWeth), _pre("victim/refund"));
        uint64 e = batch.currentEpoch();
        vm.warp((uint256(e) + 1) * EPOCH + REFUND);
        batch.refundExpired(id);
        assertEq(batch.intents(id)[0].state, 3, "refund owed");
        vm.warp(block.timestamp + 365 days);
        batch.retry(id, 0);
        assertEq(batch.intents(id)[0].state, 3, "still owed");
        assertEq(weth.balanceOf(address(batch)), 10 ether, "frozen");
        // Pending (state 0) or delivered intents cannot be claimed.
        vm.prank(exitOwner);
        batch.claimOwed(id, 0, EXIT_SALT);
        assertEq(weth.balanceOf(exitOwner), 10 ether);
        assertEq(batch.escrowed(address(weth)), 0);
    }

    /// RT2-P-01 (attacker as executor): with a second (attacker) intent in the batch, the attacker executes and
    /// excludes the victim right after squatting the victim's refund precommitment.
    function test_RT2_P01_executorExcludesVictim_afterSquat() public {
        bytes32 id = _id();
        _spend(poolWeth, _w(address(batch), 0, _intent(1_000e6, "victim")), 10 ether);
        _spend(poolWeth, _w(address(batch), 0, _intent(1e6, "attacker")), 0.01 ether);
        _squat(address(poolWeth), _pre("victim/refund"));
        vm.warp((uint256(batch.currentEpoch()) + 1) * EPOCH);
        bool[] memory inc = new bool[](2);
        inc[1] = true;
        vm.prank(attacker);
        batch.execute(id, inc);
        assertEq(batch.intents(id)[0].state, 3);
        vm.prank(exitOwner);
        batch.claimOwed(id, 0, EXIT_SALT);
        assertEq(weth.balanceOf(exitOwner), 10 ether);
    }

    /// RT2-P-01b: `execute` and `refundExpired` settle every intent of a batch in ONE transaction. A full batch
    /// (MAX_INTENTS = 32 deliveries) measured ~28.5M gas cold (forge --isolate), close to Arbitrum's 32M per-tx
    /// limit; real pools / routers cost more. If neither fits, every intent stays pending forever. Fix: after the
    /// execution window each pending intent's exit owner can take its input back alone (claimOwed, state 0).
    function test_RT2_P01b_pendingIntentClaimableAfterWindowOnly() public {
        bytes32 id = _id();
        _spend(poolWeth, _w(address(batch), 0, _intent(1_000e6, "a")), 1 ether);
        _spend(poolWeth, _w(address(batch), 0, _intent(1_000e6, "b")), 2 ether);
        uint64 e = batch.currentEpoch();
        vm.warp((uint256(e) + 1) * EPOCH + REFUND - 1); // still executable: no claim of a pending intent
        vm.prank(exitOwner);
        vm.expectRevert(ShieldedBatchSwap.RefundNotYet.selector);
        batch.claimOwed(id, 0, EXIT_SALT);
        vm.warp((uint256(e) + 1) * EPOCH + REFUND);
        vm.prank(attacker);
        vm.expectRevert(ShieldedExit.NotExitOwner.selector);
        batch.claimOwed(id, 0, EXIT_SALT);
        vm.prank(exitOwner);
        batch.claimOwed(id, 0, EXIT_SALT);
        assertEq(weth.balanceOf(exitOwner), 1 ether);
        assertEq(batch.intents(id)[0].state, 1);
        batch.refundExpired(id); // the other intent is refunded as a note; the claimed one is skipped
        assertEq(batch.intents(id)[1].state, 1);
        assertEq(weth.balanceOf(address(batch)), 0);
        assertEq(batch.escrowed(address(weth)), 0);
    }

    /// RT2-P-02: no attacker needed. An intent whose amount is below the SOURCE pool's MIN_DEPOSIT, or whose
    /// minimum output is below the OUTPUT pool's MIN_DEPOSIT, could be accepted and then never be delivered
    /// (every deposit reverts BelowMinimumDeposit). Fixed at intake: such intents revert (note unspent).
    function test_RT2_P02_intentBelowPoolMinimumsRefusedAtIntake() public {
        // amount 0.005 WETH < poolWeth MIN_DEPOSIT 0.01 WETH: its refund could never be deposited.
        _spendExpect(
            poolWeth,
            _w(address(batch), 0, _intent(1e6, "tiny")),
            0.005 ether,
            abi.encodeWithSelector(ShieldedBatchSwap.InvalidIntent.selector)
        );
        // minAmountOut 0.5 USDC < poolUsdc MIN_DEPOSIT 1 USDC: a share near the minimum could never be deposited.
        _spendExpect(
            poolWeth,
            _w(address(batch), 0, _intent(0.5e6, "lowmin")),
            1 ether,
            abi.encodeWithSelector(ShieldedBatchSwap.InvalidIntent.selector)
        );
        // At the boundary both are accepted.
        _spend(poolWeth, _w(address(batch), 0, _intent(1e6, "edge")), 0.01 ether);
    }

    /// RT2-P-03 (Low, accepted): MAX_INTENTS = 32 per batch id. A griefer fills a batch with 32 minimum-size intents
    /// (its own notes; it gets them back as output or refund), so later spends into that batch id revert BatchFull
    /// (note unspent). Users can pick another fee tier / router / next epoch. Cost: 32 x MIN_DEPOSIT locked for one
    /// epoch plus fees and gas.
    function test_RT2_P03_batchFullGriefing() public {
        for (uint256 i = 0; i < 32; i++) {
            _spend(poolWeth, _w(address(batch), 0, _intent(1e6, string.concat("g", vm.toString(i)))), 0.01 ether);
        }
        _spendExpect(
            poolWeth,
            _w(address(batch), 0, _intent(1_000e6, "victim")),
            1 ether,
            abi.encodeWithSelector(ShieldedBatchSwap.BatchFull.selector)
        );
    }
}
