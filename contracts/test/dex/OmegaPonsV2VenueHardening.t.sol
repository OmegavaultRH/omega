// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {OmegaPonsV2Venue} from "../../src/dex/venues/OmegaPonsV2Venue.sol";
import {MockPonsFactory, MockPonsCurve} from "./mocks/PonsMocks.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockWETH9} from "./mocks/UniversalMocks.sol";
import {FeeOnTransferERC20} from "../../src/mocks/FeeOnTransferERC20.sol";

/// Factory stand-in that answers whatever raw words it was given for a token (malformed / mismatched records).
contract RawPonsFactory_TESTONLY {
    mapping(address => bytes) internal raw;

    function setRaw(address token, bytes calldata r) external {
        raw[token] = r;
    }

    function setLaunch(address token, address curve) external {
        uint256[15] memory w;
        w[0] = uint256(uint160(token));
        w[1] = uint256(uint160(curve));
        w[14] = 1; // exists; pairToken 0 = native ETH; phase 0
        raw[token] = abi.encode(w);
    }

    fallback(bytes calldata data) external returns (bytes memory) {
        require(bytes4(data[:4]) == bytes4(keccak256("getLaunchedToken(address)")), "sel");
        return raw[abi.decode(data[4:], (address))];
    }
}

/// transferFrom does not consume the allowance (so a forgotten approval reset would be visible).
contract NoDecrementLaunch_TESTONLY is MockERC20 {
    constructor() MockERC20("no-decrement launch (test)", "NDL", 18) {}

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        require(allowance[from][msg.sender] >= amount, "allowance");
        _transfer(from, to, amount);
        return true;
    }
}

/// Pre-audit hardening: the venue is called directly with this test as the
/// adapter, to pin the factory-record parsing, stray-balance isolation, fee-on-transfer refusal and allowance cleanup
/// that the end-to-end suite could not observe (Gambit survivors).
contract OmegaPonsV2VenueHardeningTest is Test {
    MockWETH9 internal w9;
    MockPonsFactory internal pons;
    OmegaPonsV2Venue internal pv;
    MockERC20 internal plt;
    MockPonsCurve internal curve;

    function setUp() public {
        w9 = new MockWETH9();
        pons = new MockPonsFactory();
        (plt, curve) = pons.launch(address(0), 1.68 ether, 1_000_000_000e18, 714_285_714e18);
        pv = new OmegaPonsV2Venue(address(this), address(pons), address(w9));
        vm.deal(address(this), 100 ether);
        w9.deposit{value: 50 ether}();
        w9.approve(address(pv), type(uint256).max);
        plt.approve(address(pv), type(uint256).max);
    }

    receive() external payable {}

    // ------------------------------------------------------------------ factory record parsing

    function test_launchOf_shortRecord_isNotALaunch() public {
        RawPonsFactory_TESTONLY f = new RawPonsFactory_TESTONLY();
        OmegaPonsV2Venue v = new OmegaPonsV2Venue(address(this), address(f), address(w9));
        address t = makeAddr("token");
        f.setRaw(t, abi.encode(uint256(uint160(t)), uint256(1)));
        (address c, address p, uint256 phase, bool exists) = v.launchOf(t);
        assertEq(c, address(0));
        assertEq(p, address(0));
        assertEq(phase, 0);
        assertFalse(exists);
        // A full record is parsed.
        f.setLaunch(t, address(curve));
        (c,,, exists) = v.launchOf(t);
        assertEq(c, address(curve));
        assertTrue(exists);
    }

    function test_launchOf_recordForAnotherToken_isNotALaunch() public {
        RawPonsFactory_TESTONLY f = new RawPonsFactory_TESTONLY();
        OmegaPonsV2Venue v = new OmegaPonsV2Venue(address(this), address(f), address(w9));
        address t = makeAddr("token");
        address other = makeAddr("other");
        uint256[15] memory w;
        w[0] = uint256(uint160(other));
        w[1] = uint256(uint160(address(curve)));
        w[14] = 1;
        f.setRaw(t, abi.encode(w));
        (address c,,, bool exists) = v.launchOf(t);
        assertEq(c, address(0));
        assertFalse(exists);
    }

    // ------------------------------------------------------------------ stray balances are never used or counted

    function test_strayBalances_untouched_buyAndSell() public {
        plt.transfer(address(pv), 0); // no-op, keeps the token warm
        w9.transfer(address(pv), 1 ether); // stray WETH (tokenIn of a buy)
        vm.prank(address(curve));
        plt.transfer(address(pv), 5e18); // stray launch tokens (tokenOut of a buy)
        vm.deal(address(pv), 0.3 ether); // forced ETH

        uint256 amt = 0.01 ether;
        (uint256 expected,) = curve.quoteBuy(amt);
        uint256 got = pv.swapExactIn(address(w9), address(plt), amt, abi.encode(address(curve)));
        assertEq(got, expected, "only the curve output");
        assertEq(plt.balanceOf(address(this)), expected);
        assertEq(w9.balanceOf(address(pv)), 1 ether, "stray WETH untouched");
        assertEq(plt.balanceOf(address(pv)), 5e18, "stray tokens untouched");
        assertEq(address(pv).balance, 0.3 ether, "forced ETH untouched");

        uint256 sellOut = curve.quoteSell(got);
        uint256 back = pv.swapExactIn(address(plt), address(w9), got, abi.encode(address(curve)));
        assertEq(back, sellOut);
        assertEq(w9.balanceOf(address(pv)), 1 ether);
        assertEq(plt.balanceOf(address(pv)), 5e18);
        assertEq(address(pv).balance, 0.3 ether);
    }

    // ------------------------------------------------------------------ input must arrive in full

    function test_feeOnTransferLaunchToken_sellRefused() public {
        RawPonsFactory_TESTONLY f = new RawPonsFactory_TESTONLY();
        FeeOnTransferERC20 fot = new FeeOnTransferERC20(100);
        MockPonsCurve c = new MockPonsCurve(address(fot), address(0), 1.68 ether, 1_000_000_000e18, 714_285_714e18);
        f.setLaunch(address(fot), address(c));
        OmegaPonsV2Venue v = new OmegaPonsV2Venue(address(this), address(f), address(w9));
        fot.mint(address(this), 1e24);
        fot.approve(address(v), type(uint256).max);
        vm.deal(address(c), 10 ether);
        vm.expectRevert(abi.encodeWithSelector(OmegaPonsV2Venue.PartialFill.selector, uint256(0)));
        v.swapExactIn(address(fot), address(w9), 1e18, abi.encode(address(c)));
    }

    // ------------------------------------------------------------------ allowance cleanup

    function test_sell_clearsAllowance_whenCurveLeavesIt() public {
        RawPonsFactory_TESTONLY f = new RawPonsFactory_TESTONLY();
        NoDecrementLaunch_TESTONLY t = new NoDecrementLaunch_TESTONLY();
        MockPonsCurve c = new MockPonsCurve(address(t), address(0), 1.68 ether, 1_000_000_000e18, 714_285_714e18);
        f.setLaunch(address(t), address(c));
        OmegaPonsV2Venue v = new OmegaPonsV2Venue(address(this), address(f), address(w9));
        t.mint(address(this), 1e24);
        t.approve(address(v), type(uint256).max);
        vm.deal(address(c), 10 ether);
        uint256 out = v.swapExactIn(address(t), address(w9), 1e21, abi.encode(address(c)));
        assertGt(out, 0);
        assertEq(t.allowance(address(v), address(c)), 0, "venue leaves no allowance to the curve");
    }
}
