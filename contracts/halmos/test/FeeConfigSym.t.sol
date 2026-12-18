// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SymTest} from "./SVM.sol";
import {OmegaFeeConfig} from "omega/economics/OmegaFeeConfig.sol";

/// Inductive proof, for ALL reachable states, that no product fee (and no queued fee) can exceed 100 bps.
/// Base case: the constructor reverts on any initial bps > 100 (check_constructorCap).
/// Step: start from an arbitrary (fully symbolic) storage state in which product q satisfies the invariant, let an
/// arbitrary caller (owner, guardian or anyone) call ANY function of OmegaFeeConfig with arbitrary calldata at an
/// arbitrary time, and check the invariant still holds for q. q is symbolic, so this covers every product.
contract FeeConfigSym is Test, SymTest {
    OmegaFeeConfig internal cfg;
    address internal owner = address(0x1000);
    address internal guardian = address(0x2000);

    function setUp() public {
        bytes32[] memory p = new bytes32[](0);
        uint16[] memory b = new uint16[](0);
        address[] memory s = new address[](0);
        cfg = new OmegaFeeConfig(owner, guardian, address(0x3000), p, b, s);
        svm.enableSymbolicStorage(address(cfg));
    }

    function _pendingBps(bytes32 q) internal view returns (uint16) {
        bytes32 slot = keccak256(abi.encode(q, uint256(6)));
        return uint16(uint256(vm.load(address(cfg), slot)));
    }

    function check_feeCapIsInductive(bytes32 q, address caller, uint256 warpTo) public {
        vm.assume(cfg.feeBps(q) <= 100);
        vm.assume(_pendingBps(q) <= 100);
        vm.assume(warpTo >= block.timestamp && warpTo < type(uint64).max);
        vm.warp(warpTo);
        bytes memory data = svm.createCalldata("OmegaFeeConfig");
        vm.prank(caller);
        (bool ok,) = address(cfg).call(data);
        ok; // success or revert: the invariant must hold either way
        assertLe(cfg.feeBps(q), 100, "fee above cap");
        assertLe(_pendingBps(q), 100, "queued fee above cap");
    }

    function check_constructorCap(uint16 bps) public {
        bytes32[] memory p = new bytes32[](1);
        p[0] = keccak256("SWAP_STANDARD");
        uint16[] memory b = new uint16[](1);
        b[0] = bps;
        try new OmegaFeeConfig(owner, guardian, address(0x3000), p, b, new address[](0)) returns (OmegaFeeConfig c) {
            assertLe(c.feeBps(p[0]), 100);
        } catch {
            assertGt(bps, 100);
        }
    }

    /// An increase can never take effect before the timelock that was in force when it was queued.
    function check_increaseWaitsForTimelock(bytes32 q, uint16 bps, uint256 dt) public {
        vm.assume(q != bytes32(0));
        uint16 cur = cfg.feeBps(q);
        (, uint64 eta0) = cfg.pendingFee(q);
        vm.assume(eta0 == 0); // nothing queued for q yet
        uint64 tl = cfg.timelock();
        vm.assume(tl >= 24 hours && tl <= 14 days);
        vm.assume(block.timestamp + tl < type(uint64).max);
        vm.prank(cfg.owner());
        try cfg.setFee(q, bps) returns (uint64 eta) {
            if (bps > cur || !cfg.isProduct(q)) {
                assertEq(cfg.feeBps(q), cur, "increase applied instantly");
                assertEq(eta, block.timestamp + tl);
                vm.assume(dt < tl);
                vm.warp(block.timestamp + dt);
                try cfg.applyFee(q) {
                    assertTrue(false, "applied before eta");
                } catch {}
            }
        } catch {}
    }
}
