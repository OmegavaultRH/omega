// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {FeeWrappersFixture} from "./FeeWrappersFixture.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {OmegaAcrossFeeWrapper} from "../../src/fees/OmegaAcrossFeeWrapper.sol";
import {OmegaCanonicalWithdrawFeeWrapper} from "../../src/fees/OmegaCanonicalWithdrawFeeWrapper.sol";
import {OmegaL1BridgeFeeWrapper} from "../../src/fees/OmegaL1BridgeFeeWrapper.sol";
import {OmegaTransferFeeRouter} from "../../src/fees/OmegaTransferFeeRouter.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockWrappedNative} from "./FeeWrapperMocks.sol";

/// Random sends / deposits / withdrawals through every wrapper while the fee owner raises (through the timelock),
/// lowers and zeroes rates. Ghost accounting proves that every unit the user paid is either the fee (in a sink) or
/// was forwarded, and that the user was never charged above the rate they signed.
contract FeeWrapperHandler is Test {
    OmegaFeeConfig internal cfg;
    OmegaAcrossFeeWrapper internal across;
    OmegaCanonicalWithdrawFeeWrapper internal cw;
    OmegaL1BridgeFeeWrapper internal l1w;
    OmegaTransferFeeRouter internal tr;
    MockERC20 internal usdc;
    MockERC20 internal l2tok;
    MockWrappedNative internal wn;
    address internal l1tok;
    address internal owner;
    address internal user = makeAddr("hUser");

    uint256 public ghostFees; // sum of fees the wrappers reported
    uint256 public ghostPaid; // sum of gross amounts users paid
    uint256 public ghostForwarded; // sum of net amounts forwarded
    uint256 public calls;
    uint256 public overCharged; // must stay 0

    bytes32[4] internal products = [keccak256("BRIDGE_ACROSS"), keccak256("BRIDGE_OFFICIAL"), keccak256("STEALTH_SEND"), keccak256("PUBLIC_SEND")];

    constructor(OmegaFeeConfig c, OmegaAcrossFeeWrapper a, OmegaCanonicalWithdrawFeeWrapper w, OmegaL1BridgeFeeWrapper l, OmegaTransferFeeRouter t) {
        cfg = c;
        across = a;
        cw = w;
        l1w = l;
        tr = t;
    }

    function init(MockERC20 u, MockERC20 l2, MockWrappedNative n, address l1, address o) external {
        require(owner == address(0), "once");
        usdc = u;
        l2tok = l2;
        wn = n;
        l1tok = l1;
        owner = o;
        usdc.mint(user, 1e40);
        l2tok.mint(user, 1e40);
        vm.deal(user, 1e40);
        vm.startPrank(user);
        usdc.approve(address(across), type(uint256).max);
        usdc.approve(address(tr), type(uint256).max);
        usdc.approve(address(l1w), type(uint256).max);
        l2tok.approve(address(cw), type(uint256).max);
        vm.stopPrank();
    }

    function _book(uint256 gross, uint256 net, bytes32 product, uint16 signed) internal {
        uint256 fee = gross - net;
        ghostFees += fee;
        ghostPaid += gross;
        ghostForwarded += net;
        if (fee * 10_000 > gross * uint256(signed) || fee * 10_000 > gross * uint256(cfg.feeBps(product))) ++overCharged;
        ++calls;
    }

    function changeFee(uint256 which, uint16 bps, bool apply_) external {
        bytes32 p = products[which % 4];
        bps = uint16(bound(bps, 0, 100));
        vm.prank(owner);
        cfg.setFee(p, bps);
        if (apply_) {
            (, uint64 eta) = cfg.pendingFee(p);
            if (eta != 0) {
                vm.warp(eta);
                cfg.applyFee(p);
            }
        }
    }

    function zeroAll() external {
        vm.prank(owner);
        cfg.zeroAll();
    }

    function acrossErc20(uint96 amt, uint16 signed) external {
        amt = uint96(bound(amt, 1e3, 1e30));
        signed = uint16(bound(signed, 0, 100));
        bytes32 p = products[0];
        if (cfg.feeBps(p) > signed) return;
        OmegaAcrossFeeWrapper.AcrossDeposit memory d = OmegaAcrossFeeWrapper.AcrossDeposit(
            user, address(usdc), address(usdc), amt, 1, 1, address(0), uint32(block.timestamp), uint32(block.timestamp + 1 hours), 0
        );
        vm.prank(user);
        uint256 net = across.deposit(d, signed, uint64(block.timestamp + 1));
        _book(amt, net, p, signed);
    }

    function acrossNative(uint96 amt, uint16 signed) external {
        amt = uint96(bound(amt, 1e3, 1e30));
        signed = uint16(bound(signed, 0, 100));
        bytes32 p = products[0];
        if (cfg.feeBps(p) > signed) return;
        OmegaAcrossFeeWrapper.AcrossDeposit memory d = OmegaAcrossFeeWrapper.AcrossDeposit(
            user, address(wn), address(usdc), amt, 1, 1, address(0), uint32(block.timestamp), uint32(block.timestamp + 1 hours), 0
        );
        vm.prank(user);
        uint256 net = across.deposit{value: amt}(d, signed, uint64(block.timestamp + 1));
        _book(amt, net, p, signed);
    }

    function withdraw(uint96 amt, uint16 signed, bool native) external {
        amt = uint96(bound(amt, 1e3, 1e30));
        signed = uint16(bound(signed, 0, 100));
        bytes32 p = products[1];
        if (cfg.feeBps(p) > signed) return;
        vm.prank(user);
        uint256 net = native
            ? cw.withdrawEth{value: amt}(user, signed, uint64(block.timestamp))
            : cw.withdrawErc20(l1tok, amt, user, signed, uint64(block.timestamp));
        _book(amt, net, p, signed);
    }

    function l1Deposit(uint96 amt, uint16 signed, bool native) external {
        amt = uint96(bound(amt, 1e3, 1e30));
        signed = uint16(bound(signed, 0, 100));
        bytes32 p = products[1];
        if (cfg.feeBps(p) > signed) return;
        OmegaL1BridgeFeeWrapper.RetryableGas memory g = OmegaL1BridgeFeeWrapper.RetryableGas(1e13, 50_000, 1e8);
        uint256 gv = 1e13 + 50_000 * 1e8;
        uint256 fee = uint256(amt) * cfg.feeBps(p) / 10_000;
        vm.prank(user);
        if (native) l1w.depositEth{value: amt + gv}(user, amt, g, signed, uint64(block.timestamp));
        else l1w.depositErc20{value: gv}(address(usdc), amt, user, g, signed, uint64(block.timestamp));
        _book(amt, amt - fee, p, signed);
    }

    function send(uint96 amt, uint16 signed, bool native) external {
        amt = uint96(bound(amt, 1e3, 1e30));
        signed = uint16(bound(signed, 0, 100));
        if (cfg.feeBps(products[3]) > signed) return;
        address asset = native ? address(0) : address(usdc);
        vm.prank(user);
        uint256 got = tr.send{value: native ? amt : 0}(asset, amt, makeAddr("hRecipient"), signed, uint64(block.timestamp));
        _book(amt, got, products[3], signed);
    }

    function sendStealth(uint96 amt, uint16 signed, bool native) external {
        amt = uint96(bound(amt, 1e3, 1e30));
        signed = uint16(bound(signed, 0, 100));
        if (cfg.feeBps(products[2]) > signed) return;
        address asset = native ? address(0) : address(usdc);
        bytes memory eph = abi.encodePacked(bytes1(0x03), bytes32(uint256(amt)));
        vm.prank(user);
        uint256 got = tr.sendStealth{value: native ? amt : 0}(asset, amt, makeAddr("hStealth"), eph, 1, true, signed, uint64(block.timestamp));
        _book(amt, got, products[2], signed);
    }
}

contract OmegaFeeWrappersInvariantTest is FeeWrappersFixture {
    FeeWrapperHandler internal h;

    function setUp() public override {
        super.setUp();
        h = new FeeWrapperHandler(cfg, across, cw, l1w, tr);
        h.init(usdc, l2tok, wn, l1tok, feeOwner);
        targetContract(address(h));
        bytes4[] memory sel = new bytes4[](8);
        sel[0] = FeeWrapperHandler.changeFee.selector;
        sel[1] = FeeWrapperHandler.zeroAll.selector;
        sel[2] = FeeWrapperHandler.acrossErc20.selector;
        sel[3] = FeeWrapperHandler.acrossNative.selector;
        sel[4] = FeeWrapperHandler.withdraw.selector;
        sel[5] = FeeWrapperHandler.l1Deposit.selector;
        sel[6] = FeeWrapperHandler.send.selector;
        sel[7] = FeeWrapperHandler.sendStealth.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: sel}));
    }

    function _sinkTotal() internal view returns (uint256 t) {
        address[3] memory s = [address(bridgeSink), address(paySink), address(fwd)];
        for (uint256 i = 0; i < 3; ++i) {
            t += usdc.balanceOf(s[i]) + l2tok.balanceOf(s[i]) + s[i].balance;
        }
    }

    /// Wrappers never keep anything and never leave an allowance behind.
    function invariant_wrappersHoldNothing() public view {
        address[4] memory w = [address(across), address(cw), address(l1w), address(tr)];
        for (uint256 i = 0; i < 4; ++i) {
            assertEq(usdc.balanceOf(w[i]), 0);
            assertEq(l2tok.balanceOf(w[i]), 0);
            assertEq(w[i].balance, 0);
            assertEq(usdc.allowance(w[i], address(spoke)), 0);
            assertEq(usdc.allowance(w[i], address(l1r.standard())), 0);
            assertEq(l2tok.allowance(w[i], address(l2r.gateway())), 0);
        }
    }

    /// Every fee reached a sink, and paid = fee + forwarded.
    function invariant_conservation() public view {
        assertEq(_sinkTotal(), h.ghostFees());
        assertEq(h.ghostPaid(), h.ghostFees() + h.ghostForwarded());
    }

    /// Never more than the signed maximum, never more than the live rate, never above 1 %.
    function invariant_neverOvercharged() public view {
        assertEq(h.overCharged(), 0);
        assertLe(h.ghostFees() * 10_000, h.ghostPaid() * 100);
    }

    function afterInvariant() external view {
        assertGt(h.calls(), 0, "campaign made fee-wrapper calls");
    }
}
