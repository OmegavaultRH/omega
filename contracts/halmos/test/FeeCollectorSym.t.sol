// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SymTest} from "./SVM.sol";
import {SymERC20} from "./SymERC20.sol";
import {FeeCollector} from "omega/economics/FeeCollector.sol";
import {AssetRegistry} from "omega/economics/AssetRegistry.sol";

/// FeeCollector accounting, proved inductively over arbitrary (symbolic) storage of the collector, the registry and
/// the token, for an arbitrary caller and arbitrary calldata:
///   (I1) received == pending + settled + refunded          (conservation, per asset)
///   (I2) balance(collector) >= pending                     (backing of unsettled fees)
///   (I3) a Settled or Refunded receipt never changes again  (no double settle / settle-after-refund / double refund)
contract FeeCollectorSym is Test, SymTest {
    FeeCollector internal fc;
    AssetRegistry internal reg;
    SymERC20 internal tok;

    function setUp() public {
        reg = new AssetRegistry(address(0xA11CE));
        fc = new FeeCollector(address(0xA11CE), reg);
        tok = new SymERC20();
        svm.enableSymbolicStorage(address(fc));
        svm.enableSymbolicStorage(address(reg));
        svm.enableSymbolicStorage(address(tok));
    }

    function _inv() internal view returns (bool) {
        FeeCollector.AssetTotals memory t = fc.totals(address(tok));
        return t.received == t.pending + t.settled + t.refunded && tok.balanceOf(address(fc)) >= t.pending;
    }

    function check_accountingIsInductive(address caller, uint256 value) public {
        FeeCollector.AssetTotals memory t = fc.totals(address(tok));
        // no overflow in the assumption itself
        vm.assume(t.pending <= type(uint128).max && t.settled <= type(uint128).max && t.refunded <= type(uint128).max);
        vm.assume(_inv());
        vm.assume(caller != address(fc));
        bytes memory data = svm.createCalldata("FeeCollector");
        vm.deal(caller, value);
        vm.prank(caller);
        (bool ok,) = address(fc).call{value: value}(data);
        ok;
        assertTrue(_inv(), "fee accounting broken");
    }

    function check_finalReceiptIsFinal(bytes32 key, address caller) public {
        FeeCollector.Receipt memory r0 = fc.getReceipt(key);
        vm.assume(r0.status == FeeCollector.ReceiptStatus.Settled || r0.status == FeeCollector.ReceiptStatus.Refunded);
        vm.assume(caller != address(fc));
        bytes memory data = svm.createCalldata("FeeCollector");
        vm.prank(caller);
        (bool ok,) = address(fc).call(data);
        ok;
        FeeCollector.Receipt memory r1 = fc.getReceipt(key);
        assertEq(uint8(r1.status), uint8(r0.status), "final receipt changed status");
        assertEq(r1.amount, r0.amount);
        assertEq(r1.asset, r0.asset);
    }
}
