// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SymTest} from "./SVM.sol";
import {SymERC20} from "./SymERC20.sol";
import {OmegaXChainEndpoint} from "omega/xchain/OmegaXChainEndpoint.sol";
import {OmegaXChainEndpointL2} from "omega/xchain/OmegaXChainEndpointL2.sol";
import {IOmegaFeeConfig} from "omega/economics/interfaces/IOmegaFeeConfig.sol";

contract XFeeCfg {
    function feeBps(bytes32) external pure returns (uint16) {
        return 10;
    }
}

contract XSink {
    function receivePoolFees(address, uint256) external payable {}
}

contract XArbSys {
    function sendTxToL1(address, bytes calldata) external payable returns (uint256) {
        return 1;
    }
}

/// Omega bridge endpoint, proved inductively over arbitrary (symbolic) storage, any caller, any calldata:
///   (X1) an escrow that is Released or Refunded never changes again: never paid twice, refund XOR payout;
///   (X2) a destination fill record (Filled / Cancelled) never changes again: FILLED XOR CANCELLED per intent;
///   (X3) an escrow only leaves Open through exactly one of release / refund, and the endpoint's token balance stays
///        >= totalEscrowed + feesAccrued + totalOwed (every liability is backed).
contract XChainSym is Test, SymTest {
    OmegaXChainEndpointL2 internal ep;
    SymERC20 internal tok;

    function setUp() public {
        vm.etch(address(0x64), address(new XArbSys()).code);
        OmegaXChainEndpoint.EndpointConfig memory c = OmegaXChainEndpoint.EndpointConfig({
            owner: address(0x1000),
            guardian: address(0x2000),
            feeConfig: IOmegaFeeConfig(address(new XFeeCfg())),
            feeSink: address(new XSink()),
            peerChainId: 1,
            initialPeer: address(0x9999),
            refundGrace: 10 days,
            configDelay: 2 days
        });
        ep = new OmegaXChainEndpointL2(c, new OmegaXChainEndpoint.AssetLimit[](0));
        tok = new SymERC20();
        svm.enableSymbolicStorage(address(ep));
        svm.enableSymbolicStorage(address(tok));
    }

    function _escrow(bytes32 id) internal view returns (OmegaXChainEndpoint.EscrowStatus s, uint128 amount, uint128 fee) {
        (s,,,, amount, fee) = ep.escrows(id);
    }

    function _call(address caller, uint256 value) internal {
        _call(caller, value, false);
    }

    /// excludeOpen: `open` writes escrows[intentId(intent)] where the intent commits to ++intakeNonce. In a reachable
    /// state every existing escrow was written under a smaller nonce, so `open` can never land on it (keccak
    /// injectivity); fully symbolic storage cannot express that history, so `open` is covered by check_openUsesFreshNonce.
    function _call(address caller, uint256 value, bool excludeOpen) internal {
        vm.assume(caller != address(ep));
        bytes memory data = svm.createCalldata("OmegaXChainEndpointL2");
        if (excludeOpen) vm.assume(bytes4(data) != OmegaXChainEndpoint.open.selector);
        vm.deal(caller, value);
        vm.prank(caller);
        (bool ok,) = address(ep).call{value: value}(data);
        ok;
    }

    function check_settledEscrowIsFinal(bytes32 id, address caller, uint256 value, uint256 t) public {
        (OmegaXChainEndpoint.EscrowStatus s0, uint128 a0, uint128 f0) = _escrow(id);
        vm.assume(s0 == OmegaXChainEndpoint.EscrowStatus.Released || s0 == OmegaXChainEndpoint.EscrowStatus.Refunded);
        vm.assume(t >= block.timestamp && t < type(uint64).max);
        vm.warp(t);
        _call(caller, value, true);
        (OmegaXChainEndpoint.EscrowStatus s1, uint128 a1, uint128 f1) = _escrow(id);
        assertEq(uint8(s1), uint8(s0), "settled escrow changed");
        assertEq(a1, a0);
        assertEq(f1, f0);
    }

    /// `open` either reverts or increments intakeNonce by exactly one (the nonce the new intent id commits to).
    function check_openUsesFreshNonce(OmegaXChainEndpoint.OpenParams calldata p, address caller, uint256 value) public {
        uint256 n0 = ep.intakeNonce();
        vm.assume(caller != address(ep));
        vm.deal(caller, value);
        vm.prank(caller);
        try ep.open{value: value}(p) returns (bytes32) {
            assertEq(ep.intakeNonce(), n0 + 1, "open reused a nonce");
        } catch {
            assertEq(ep.intakeNonce(), n0);
        }
    }

    function check_fillRecordIsFinal(bytes32 id, address caller, uint256 value, uint256 t) public {
        (OmegaXChainEndpoint.FillStatus s0, address filler0,, address repay0) = ep.fills(id);
        vm.assume(s0 != OmegaXChainEndpoint.FillStatus.None);
        vm.assume(t >= block.timestamp && t < type(uint64).max);
        vm.warp(t);
        _call(caller, value);
        (OmegaXChainEndpoint.FillStatus s1, address filler1,, address repay1) = ep.fills(id);
        assertEq(uint8(s1), uint8(s0), "fill record changed kind");
        assertEq(filler1, filler0);
        assertEq(repay1, repay0);
    }

    function check_openEscrowLeavesOnceAndLiabilitiesBacked(bytes32 id, address caller, uint256 value, uint256 t) public {
        (OmegaXChainEndpoint.EscrowStatus s0,,,,,) = ep.escrows(id);
        address asset = address(tok);
        uint256 E = ep.totalEscrowed(asset);
        uint256 Fa = ep.feesAccrued(asset);
        uint256 O = ep.totalOwed(asset);
        vm.assume(E <= type(uint128).max && Fa <= type(uint128).max && O <= type(uint128).max);
        vm.assume(tok.balanceOf(address(ep)) >= E + Fa + O);
        vm.assume(t >= block.timestamp && t < type(uint64).max);
        vm.warp(t);
        _call(caller, value);
        (OmegaXChainEndpoint.EscrowStatus s1,,,,,) = ep.escrows(id);
        if (s0 == OmegaXChainEndpoint.EscrowStatus.Open) {
            assertTrue(
                s1 == OmegaXChainEndpoint.EscrowStatus.Open || s1 == OmegaXChainEndpoint.EscrowStatus.Released
                    || s1 == OmegaXChainEndpoint.EscrowStatus.Refunded
            );
        }
        assertGe(
            tok.balanceOf(address(ep)),
            ep.totalEscrowed(asset) + ep.feesAccrued(asset) + ep.totalOwed(asset),
            "liabilities not backed"
        );
    }
}
