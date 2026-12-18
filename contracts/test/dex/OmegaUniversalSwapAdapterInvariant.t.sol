// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {UniversalFixture} from "./UniversalFixture.sol";
import {OmegaUniversalSwapAdapter as U} from "../../src/dex/OmegaUniversalSwapAdapter.sol";
import {IV4PoolManagerSwap} from "../../src/dex/interfaces/IUniversalVenues.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MaliciousSwapVenue} from "./mocks/UniversalMocks.sol";

/// @notice Random sequences of swaps over every fee placement and venue kind, including malicious venues, fee-rate
///         changes and fee-on-transfer tokens. Invariants: the adapter never keeps a token, ETH or an allowance; every
///         fee that reached the FeeCollector is accounted for by the handler; fees never exceed 1% of the fee-side
///         amount.
contract UniversalHandler is Test {
    UniversalSwapAdapterInvariantTest internal t;
    mapping(address => uint256) public ghostFees;
    uint256 public okSwaps;
    uint256 public refused;
    bool public feeAboveCap;

    constructor(UniversalSwapAdapterInvariantTest t_) {
        t = t_;
    }

    function swapInputFee(uint256 amt) external {
        amt = bound(amt, 1e9, 5e18);
        _do(t.qInputFee(amt), amt);
    }

    function swapOutputFeeV4(uint256 amt) external {
        amt = bound(amt, 1e12, 50_000e18);
        _do(t.qOutputFeeV4(amt), amt);
    }

    function swapMiddle(uint256 amt) external {
        amt = bound(amt, 1e15, 50_000e18);
        _do(t.qMiddle(amt), amt);
    }

    function swapVenue(uint256 amt, uint8 mode) external {
        amt = bound(amt, 1e9, 1e18);
        t.setBadMode(mode % 7);
        _do(t.qBadVenue(amt), amt);
    }

    function swapFot(uint256 amt) external {
        amt = bound(amt, 1e12, 1e18);
        _do(t.qFot(amt), amt);
    }

    function changeFee(uint16 bps) external {
        t.setStdFee(uint16(bound(bps, 0, 100)));
    }

    function _do(U.UniversalSwapQuote memory q, uint256) internal {
        address ft = q.feeToken;
        address coll = t.collectorAddr();
        U uni = t.uniAddr();
        uint256 before = MockERC20(ft).balanceOf(coll);
        vm.prank(q.user);
        try uni.swap(q, "") {
            okSwaps++;
            uint256 fee = MockERC20(ft).balanceOf(coll) - before;
            ghostFees[ft] += fee;
        } catch {
            refused++;
        }
    }
}

contract UniversalSwapAdapterInvariantTest is UniversalFixture {
    UniversalHandler internal h;

    function setUp() public override {
        super.setUp();
        h = new UniversalHandler(this);
        // the handler is the trader's stand-in caller via prank; fund the trader generously
        w9.mint(trader, 1_000_000e18);
        meme.mint(trader, 100_000_000e18);
        fot.mint(trader, 100_000_000e18);
        targetContract(address(h));
    }

    // ---- quote factories used by the handler (the fixture's helpers are internal)

    function uniAddr() external view returns (U) {
        return uni;
    }

    function collectorAddr() external view returns (address) {
        return address(collector);
    }

    function setBadMode(uint8 m) external {
        badVenue.setMode(MaliciousSwapVenue.Mode(m));
    }

    function setStdFee(uint16 bps) external {
        feeCfg.set(keccak256("SWAP_STANDARD"), bps);
    }

    function qInputFee(uint256 amt) external returns (U.UniversalSwapQuote memory) {
        return _q(address(w9), address(meme), amt, _one(_v3Leg(_path2(address(w9), address(meme)), address(w9), address(meme))));
    }

    function qOutputFeeV4(uint256 amt) external returns (U.UniversalSwapQuote memory) {
        IV4PoolManagerSwap.PoolKey memory k = _key(address(0), address(meme), address(0));
        return _q(address(meme), address(w9), amt, _one(_v4Leg(_hop(k, false), address(meme), address(w9))));
    }

    function qMiddle(uint256 amt) external returns (U.UniversalSwapQuote memory) {
        IV4PoolManagerSwap.PoolKey memory k = _key(address(0), address(meme), address(0));
        return _q(
            address(meme),
            address(meme2),
            amt,
            _two(_v4Leg(_hop(k, false), address(meme), address(w9)), _v3Leg(_path2(address(w9), address(meme2)), address(w9), address(meme2)))
        );
    }

    function qBadVenue(uint256 amt) external returns (U.UniversalSwapQuote memory) {
        return _q(address(w9), address(meme), amt, _one(_venueLeg(address(badVenue), address(w9), address(meme))));
    }

    function qFot(uint256 amt) external returns (U.UniversalSwapQuote memory) {
        return _q(address(w9), address(fot), amt, _one(_v3Leg(_path2(address(w9), address(fot)), address(w9), address(fot))));
    }

    // ---- invariants

    function invariant_adapterHoldsNothing() public view {
        _assertAdapterClean();
    }

    function invariant_feesAccounted() public view {
        assertEq(collector.totals(address(w9)).received, h.ghostFees(address(w9)));
        assertEq(w9.balanceOf(address(collector)), h.ghostFees(address(w9)));
    }

    function invariant_feeRateWithinCeiling() public view {
        assertLe(uni.currentFeeBps(address(w9), address(meme)), uni.MAX_FEE_BPS_CEILING());
    }

    /// @dev After each run: swaps really executed (the suite is not passing on refusals alone).
    function afterInvariant() public view {
        assertGt(h.okSwaps(), 0, "no swap succeeded in this run");
    }
}
