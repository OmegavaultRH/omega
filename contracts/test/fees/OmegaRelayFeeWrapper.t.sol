// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {FeeWrappersFixture} from "./FeeWrappersFixture.sol";
import {OmegaFeeWrapperBase} from "../../src/fees/OmegaFeeWrapperBase.sol";
import {OmegaRelayFeeWrapper} from "../../src/fees/OmegaRelayFeeWrapper.sol";
import {IRelayDepository} from "../../src/fees/interfaces/IRelayDepository.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {FeeOnTransferERC20} from "../../src/mocks/FeeOnTransferERC20.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";

interface IERC20T {
    function transferFrom(address, address, uint256) external returns (bool);
}

/// TEST ONLY: behaves like the live Relay depository 0x4cd0…bc31 (checked on a fork): the event names the `depositor`
/// argument (msg.sender only when it is zero); ERC-20 deposits pull `amount` from msg.sender.
contract MockRelayDepository {
    event RelayNativeDeposit(address from, uint256 amount, bytes32 id);
    event RelayErc20Deposit(address from, address token, uint256 amount, bytes32 id);

    address public lastFrom;
    uint256 public lastAmount;
    bytes32 public lastId;
    address public lastToken;
    uint256 public pullShort;

    function setPullShort(uint256 s) external {
        pullShort = s;
    }

    function depositNative(address depositor, bytes32 id) external payable {
        lastFrom = depositor == address(0) ? msg.sender : depositor;
        (lastAmount, lastId, lastToken) = (msg.value, id, address(0));
        emit RelayNativeDeposit(lastFrom, msg.value, id);
    }

    function depositErc20(address depositor, address token, uint256 amount, bytes32 id) external {
        lastFrom = depositor == address(0) ? msg.sender : depositor;
        (lastAmount, lastId, lastToken) = (amount, id, token);
        IERC20T(token).transferFrom(msg.sender, address(this), amount - pullShort);
        emit RelayErc20Deposit(lastFrom, token, amount, id);
    }
}

/// Re-enters the wrapper from the ETH refund.
contract ReenterOnRefund {
    OmegaRelayFeeWrapper internal w;
    bool internal armed;

    constructor(OmegaRelayFeeWrapper w_) {
        w = w_;
    }

    function go(bytes32 id, uint256 amt) external payable {
        armed = true;
        w.depositNative{value: msg.value}(id, amt, 100, uint64(block.timestamp + 60));
    }

    receive() external payable {
        if (armed) {
            armed = false;
            w.depositNative{value: msg.value}(bytes32(uint256(7)), 1000, 100, uint64(block.timestamp + 60));
        }
    }
}

contract RejectsEth {
    function go(OmegaRelayFeeWrapper w, bytes32 id, uint256 amt) external payable {
        w.depositNative{value: msg.value}(id, amt, 100, uint64(block.timestamp + 60));
    }
}

contract OmegaRelayFeeWrapperTest is FeeWrappersFixture {
    bytes32 internal constant P_FAST = keccak256("BRIDGE_FAST");
    bytes32 internal constant ID = keccak256("relay order 1");

    MockRelayDepository internal dep;
    OmegaRelayFeeWrapper internal rw;

    function setUp() public override {
        super.setUp();
        dep = new MockRelayDepository();
        rw = new OmegaRelayFeeWrapper(IOmegaFeeConfig(address(cfg)), address(bridgeSink), IRelayDepository(address(dep)));
        vm.prank(user);
        usdc.approve(address(rw), type(uint256).max);
    }

    function test_constructor_refusesNoCode() public {
        vm.expectRevert(OmegaFeeWrapperBase.InvalidConfig.selector);
        new OmegaRelayFeeWrapper(IOmegaFeeConfig(address(cfg)), address(bridgeSink), IRelayDepository(makeAddr("eoa")));
        vm.expectRevert(OmegaFeeWrapperBase.InvalidConfig.selector);
        new OmegaRelayFeeWrapper(IOmegaFeeConfig(address(cfg)), makeAddr("eoa2"), IRelayDepository(address(dep)));
    }

    function test_immutables() public view {
        assertEq(address(rw.DEPOSITORY()), address(dep));
        assertEq(address(rw.FEE_CONFIG()), address(cfg));
        assertEq(rw.FEE_SINK(), address(bridgeSink));
        assertEq(rw.FEE_PRODUCT(), P_FAST);
        assertEq(rw.MAX_FEE_BPS(), 100);
    }

    function test_native_exactDeposit_feeOnTop_userIsDepositor() public {
        uint256 amt = 1 ether;
        (uint256 fee, uint16 bps, uint256 total) = rw.quoteFee(amt);
        assertEq(bps, 10);
        assertEq(fee, 1e15);
        assertEq(total, amt + fee);
        uint256 sinkBefore = address(bridgeSink).balance;
        uint256 userBefore = user.balance;
        vm.prank(user);
        uint256 got = rw.depositNative{value: total}(ID, amt, 10, _dl());
        assertEq(got, fee);
        assertEq(dep.lastFrom(), user, "Relay credits the user, not the wrapper");
        assertEq(dep.lastAmount(), amt, "deposit is exactly the order amount");
        assertEq(dep.lastId(), ID);
        assertEq(address(dep).balance, amt);
        assertEq(address(bridgeSink).balance - sinkBefore, fee);
        assertEq(userBefore - user.balance, total);
        assertEq(address(rw).balance, 0);
    }

    function test_native_excessReturned_whenRateLowerThanSigned() public {
        uint256 amt = 2 ether;
        uint256 sent = amt + amt * 100 / 10_000; // signed at the 1% ceiling, live rate 0.10%
        uint256 userBefore = user.balance;
        vm.prank(user);
        rw.depositNative{value: sent}(ID, amt, 100, _dl());
        assertEq(userBefore - user.balance, amt + amt * 10 / 10_000, "only deposit + live fee leaves the wallet");
        assertEq(address(rw).balance, 0);
    }

    function test_native_refusesUnderpayment() public {
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.NativeValueMismatch.selector, 1 ether + 1e15, 1 ether));
        rw.depositNative{value: 1 ether}(ID, 1 ether, 10, _dl());
    }

    function test_refusesRateAboveSigned() public {
        _raise(P_FAST, 20);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.FeeAboveSigned.selector, 20, 10));
        rw.depositNative{value: 2 ether}(ID, 1 ether, 10, _dl());
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.FeeAboveSigned.selector, 20, 10));
        rw.depositErc20(address(usdc), 1e6, ID, 10, _dl());
    }

    function test_zeroRate_depositsWithoutFee() public {
        vm.prank(feeOwner);
        cfg.setFee(P_FAST, 0); // decreases are instant
        vm.prank(user);
        uint256 fee = rw.depositNative{value: 1 ether}(ID, 1 ether, 0, _dl());
        assertEq(fee, 0);
        assertEq(dep.lastAmount(), 1 ether);
    }

    function test_refusesExpired_zeroId_zeroAmount() public {
        vm.warp(1_000_000);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeWrapperBase.Expired.selector, uint64(999_999)));
        rw.depositNative{value: 1 ether}(ID, 0.5 ether, 10, 999_999);
        vm.prank(user);
        vm.expectRevert(OmegaRelayFeeWrapper.ZeroOrderId.selector);
        rw.depositNative{value: 1 ether}(bytes32(0), 0.5 ether, 10, _dl());
        vm.prank(user);
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAmount.selector);
        rw.depositNative{value: 1 ether}(ID, 0, 10, _dl());
        vm.prank(user);
        vm.expectRevert(OmegaRelayFeeWrapper.ZeroOrderId.selector);
        rw.depositErc20(address(usdc), 1e6, bytes32(0), 10, _dl());
        vm.prank(user);
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAmount.selector);
        rw.depositErc20(address(usdc), 0, ID, 10, _dl());
        vm.prank(user);
        vm.expectRevert(OmegaFeeWrapperBase.ZeroAddress.selector);
        rw.depositErc20(address(0), 1e6, ID, 10, _dl());
    }

    function test_erc20_exactDeposit_feeToSink_allowanceReset() public {
        uint256 amt = 1_000e6;
        uint256 fee = amt * 10 / 10_000;
        uint256 userBefore = usdc.balanceOf(user);
        vm.prank(user);
        rw.depositErc20(address(usdc), amt, ID, 10, _dl());
        assertEq(dep.lastFrom(), user);
        assertEq(dep.lastToken(), address(usdc));
        assertEq(dep.lastAmount(), amt);
        assertEq(usdc.balanceOf(address(dep)), amt);
        assertEq(usdc.balanceOf(address(bridgeSink)), fee);
        assertEq(userBefore - usdc.balanceOf(user), amt + fee);
        assertEq(usdc.balanceOf(address(rw)), 0);
        assertEq(usdc.allowance(address(rw), address(dep)), 0);
    }

    function test_erc20_refusesFeeOnTransfer() public {
        FeeOnTransferERC20 fot = new FeeOnTransferERC20(100);
        fot.mint(user, 1e24);
        vm.startPrank(user);
        fot.approve(address(rw), type(uint256).max);
        uint256 due = 1e18 + 1e15;
        vm.expectRevert(abi.encodeWithSelector(OmegaRelayFeeWrapper.InexactTransfer.selector, due, due - due / 100));
        rw.depositErc20(address(fot), 1e18, ID, 10, _dl());
        vm.stopPrank();
    }

    function test_erc20_refusesNonPayable() public {
        (bool ok,) = address(rw).call{value: 1}(abi.encodeCall(rw.depositErc20, (address(usdc), 1e6, ID, 10, _dl())));
        assertFalse(ok, "depositErc20 is not payable");
    }

    function test_erc20_depositoryShortPull_reverts() public {
        dep.setPullShort(1);
        vm.prank(user);
        vm.expectRevert(); // leftover tokens: RetainedFunds (or allowance left)
        rw.depositErc20(address(usdc), 1e6, ID, 10, _dl());
    }

    function test_refundReentry_blocked() public {
        ReenterOnRefund r = new ReenterOnRefund(rw);
        vm.deal(address(r), 0);
        vm.expectRevert(OmegaRelayFeeWrapper.RefundFailed.selector);
        r.go{value: 2 ether}(ID, 1 ether);
    }

    function test_refundToRejectingCaller_reverts_butExactPaysFine() public {
        RejectsEth r = new RejectsEth();
        vm.deal(address(this), 10 ether);
        vm.expectRevert(OmegaRelayFeeWrapper.RefundFailed.selector);
        r.go{value: 2 ether}(rw, ID, 1 ether);
        r.go{value: 1 ether + 1e15}(rw, ID, 1 ether); // nothing to return: works
        assertEq(dep.lastFrom(), address(r));
    }

    function test_unsolicitedEth_refused() public {
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(rw).call{value: 1}("");
        assertFalse(ok);
    }

    function test_feeReachesCollectorOnFlush() public {
        vm.prank(user);
        rw.depositNative{value: 1 ether + 1e15}(ID, 1 ether, 10, _dl());
        bridgeSink.flush(address(0));
        assertEq(address(bridgeSink).balance, 0);
    }

    function testFuzz_native(uint96 amt, uint16 bps, uint96 extra) public {
        amt = uint96(bound(amt, 1, 1e24));
        bps = uint16(bound(bps, 0, 100));
        if (bps > 10) _raise(P_FAST, bps);
        else {
            vm.prank(feeOwner);
            cfg.setFee(P_FAST, bps);
        }
        uint256 fee = uint256(amt) * bps / 10_000;
        uint256 sent = uint256(amt) + fee + bound(extra, 0, 1e18);
        vm.deal(user, sent);
        uint256 sinkBefore = address(bridgeSink).balance;
        vm.prank(user);
        rw.depositNative{value: sent}(ID, amt, 100, uint64(block.timestamp + 60));
        assertEq(dep.lastAmount(), amt);
        assertEq(dep.lastFrom(), user);
        assertEq(address(bridgeSink).balance - sinkBefore, fee);
        assertEq(user.balance, sent - amt - fee);
        assertEq(address(rw).balance, 0);
    }

    function testFuzz_erc20(uint96 amt, uint16 bps) public {
        amt = uint96(bound(amt, 1, 1e24));
        bps = uint16(bound(bps, 0, 100));
        if (bps > 10) _raise(P_FAST, bps);
        else {
            vm.prank(feeOwner);
            cfg.setFee(P_FAST, bps);
        }
        uint256 fee = uint256(amt) * bps / 10_000;
        uint256 before = usdc.balanceOf(user);
        vm.prank(user);
        rw.depositErc20(address(usdc), amt, ID, uint16(bps), uint64(block.timestamp + 60));
        assertEq(dep.lastAmount(), amt);
        assertEq(before - usdc.balanceOf(user), uint256(amt) + fee);
        assertEq(usdc.balanceOf(address(rw)), 0);
        assertEq(usdc.allowance(address(rw), address(dep)), 0);
    }
}
