// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {BurnVerifier} from "../../../src/economics/BurnVerifier.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";

/// TEST ONLY. Relay that forwards a call `n` frames deep and then does some work at the bottom, like a
/// token whose burn goes through hooks / a proxy / an external accounting module before it completes.
contract BurnHopRelay {
    uint256 public sink;

    function hop(uint256 n, uint256 work) external {
        if (n > 0) {
            this.hop(n - 1, work);
            return;
        }
        bytes32 h;
        for (uint256 i; i < work; ++i) {
            h = keccak256(abi.encode(h, i));
        }
        sink = uint256(h);
    }
}

/// TEST ONLY. $LOCK whose burn() succeeds only after a call chain `depth` frames deep below the token
/// (BurnVerifier > LOCK > relay > relay > ...). With enough gas it is an honest supply-reducing burn.
contract DeepBurnLOCK is MockERC20 {
    BurnHopRelay public immutable relay;
    uint256 public depth;
    uint256 public work;

    constructor() MockERC20("Deep-burn LOCK (test)", "dLOCK", 18) {
        relay = new BurnHopRelay();
    }

    function configure(uint256 depth_, uint256 work_) external {
        depth = depth_;
        work = work_;
    }

    function burn(uint256 amount) external {
        if (depth > 0) relay.hop(depth - 1, work);
        _burn(msg.sender, amount);
    }
}

/// Red team RT-08c — RT-08b class on `BurnVerifier.tryBurn`: a permissionless caller picks the gas so that a
/// burn which would succeed runs out of gas deep in the token's call chain, and `tryBurn` records a fake
/// `BurnAttemptFailed`. The sweep counts gas values where `tryBurn` returned (false) for a burn that
/// succeeds with enough gas. Measured with the old 1/63 check, over 256 gas values (20k..276k, step 1k):
/// depth 1 → 2, depth 2 → 10, depth 3 → 16, depth 4 → 20, depth 6 → 26 fake failures. With the 1/8 check
/// (same as BuybackExecutor) every depth gives 0. `depth` counts relay frames below the token, so depth 6
/// is 8 frames below `tryBurn` (burn > token > 6 relays).
contract RT_BurnGasTest is Test {
    address internal admin = makeAddr("admin");

    function _setup(uint256 depth, uint256 work) internal returns (BurnVerifier v, DeepBurnLOCK t) {
        t = new DeepBurnLOCK();
        t.configure(depth, work);
        v = new BurnVerifier(admin, address(t), BurnVerifier.BurnMethod.SupplyReducingBurn);
        vm.prank(admin);
        v.bindExecutor(address(this));
        t.mint(address(v), 1_000e18);
        v.queueBurn(1, 1_000e18);
    }

    /// Returns (fake failures, successes) over gas values [from, to) in `step`.
    function _sweep(BurnVerifier v, uint256 from, uint256 to, uint256 step)
        internal
        returns (uint256 fake, uint256 ok)
    {
        for (uint256 g = from; g < to; g += step) {
            uint256 snap = vm.snapshotState();
            (bool callOk, bytes memory ret) = address(v).call{gas: g}(abi.encodeCall(BurnVerifier.tryBurn, (1)));
            if (callOk) {
                (bool burned,) = abi.decode(ret, (bool, uint256));
                if (burned) ok++;
                else fake++;
            }
            vm.revertToState(snap);
        }
    }

    function _assertNoFakeFailure(uint256 depth) internal {
        (BurnVerifier v, DeepBurnLOCK t) = _setup(depth, 50);
        (uint256 fake, uint256 ok) = _sweep(v, 20_000, 20_000 + 256 * 1_000, 1_000);
        emit log_named_uint("depth", depth);
        emit log_named_uint("fake failures / 256", fake);
        emit log_named_uint("successes / 256", ok);
        assertEq(fake, 0, "OOG deep in the burn chain recorded as a burn failure");
        assertGt(ok, 0, "sweep never reached a successful burn");
        // With ample gas the same burn succeeds and is verified.
        (bool burned,) = v.tryBurn(1);
        assertTrue(burned);
        assertEq(v.queuedByPurchase(1), 0);
        assertEq(v.totalSupplyBurned(), 1_000e18);
        assertEq(t.balanceOf(address(v)), 0);
    }

    function test_RT08c_tryBurn_deepChain_depth1() public {
        _assertNoFakeFailure(1);
    }

    function test_RT08c_tryBurn_deepChain_depth2() public {
        _assertNoFakeFailure(2);
    }

    function test_RT08c_tryBurn_deepChain_depth3() public {
        _assertNoFakeFailure(3);
    }

    function test_RT08c_tryBurn_deepChain_depth4() public {
        _assertNoFakeFailure(4);
    }

    function test_RT08c_tryBurn_deepChain_depth6() public {
        _assertNoFakeFailure(6);
    }

    /// Dense sweep (step 97 gas, no aliasing with the 1k grid) at depth 4.
    function test_RT08c_tryBurn_denseSweep_depth4() public {
        (BurnVerifier v,) = _setup(4, 50);
        (uint256 fake, uint256 ok) = _sweep(v, 60_000, 260_000, 97);
        assertEq(fake, 0, "OOG deep in the burn chain recorded as a burn failure");
        assertGt(ok, 0);
    }

    /// Beyond the documented ~7-frame bound; measured to hold on the Foundry EVM as well (not relied upon).
    function test_RT08c_tryBurn_deepChain_depth10() public {
        _assertNoFakeFailure(10);
    }

    /// A genuine burn failure with plenty of gas is still recorded, and the $LOCK stays queued.
    function test_RT08c_genuineFailureStillRecorded() public {
        (BurnVerifier v, DeepBurnLOCK t) = _setup(3, 200);
        bytes memory reason = abi.encodeWithSignature("Error(string)", "burn paused");
        vm.mockCallRevert(address(t), abi.encodeWithSignature("burn(uint256)", 1_000e18), reason);
        vm.expectEmit(true, false, false, true, address(v));
        emit BurnVerifier.BurnAttemptFailed(1, reason);
        (bool burned,) = v.tryBurn{gas: 1_000_000}(1);
        assertFalse(burned);
        assertEq(v.queuedByPurchase(1), 1_000e18);
        assertEq(t.balanceOf(address(v)), 1_000e18);
    }
}
