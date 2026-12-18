// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "./utils/EconomicsFixture.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";

/// Checks the shared vector file test/economics/vectors/revenue-split.json (also consumed by the TS
/// package for parity) against the real FeeCollector → RevenueRouter → bucket pipeline.
contract RevenueSplitVectorsTest is EconomicsFixture {
    string internal json;

    function setUp() public override {
        super.setUp();
        json = vm.readFile(string.concat(vm.projectRoot(), "/test/economics/vectors/revenue-split.json"));
    }

    function _u(string memory key, uint256 i) internal view returns (uint256) {
        return vm.parseUint(vm.parseJsonStringArray(json, key)[i]);
    }

    function test_vectors_header() public view {
        assertEq(vm.parseJsonString(json, ".policy"), "cumulative-floor");
        assertEq(vm.parseUint(vm.parseJsonString(json, ".bps.buyback")), router.BUYBACK_BPS());
        assertEq(vm.parseUint(vm.parseJsonString(json, ".bps.rewards")), router.REWARDS_BPS());
        assertEq(vm.parseUint(vm.parseJsonString(json, ".bps.team")), router.TEAM_BPS());
        assertEq(vm.parseUint(vm.parseJsonString(json, ".bps.denominator")), router.BPS_DENOMINATOR());
    }

    function test_vectors_allCases() public {
        uint256 cases;
        while (vm.keyExistsJson(json, string.concat(".cases[", vm.toString(cases), "]"))) {
            _runCase(cases);
            ++cases;
        }
        assertGe(cases, 8);
    }

    function _runCase(uint256 c) internal {
        string memory p = string.concat(".cases[", vm.toString(c), "]");
        // Fresh assets per case so cumulative ledgers start at zero.
        MockERC20 a = new MockERC20("vecA", "A", 18);
        MockERC20 b = new MockERC20("vecB", "B", 18);
        vm.startPrank(admin);
        registry.listAsset(address(a), AssetRegistry.TokenClass.StandardERC20, 1);
        registry.listAsset(address(b), AssetRegistry.TokenClass.StandardERC20, 1);
        vm.stopPrank();
        // Native ledger is shared across cases: offset by what earlier cases settled.
        uint256 nativeBase = router.ledger(NATIVE).cumulativeSettled;

        string[] memory assets = vm.parseJsonStringArray(json, string.concat(p, ".assets"));
        for (uint256 i = 0; i < assets.length; ++i) {
            address asset = _asset(assets[i], a, b);
            uint256 amount = _u(string.concat(p, ".amounts"), i);
            uint256 rb = reserve.totalCredited(asset);
            uint256 rr = distributor.totalCredited(asset);
            uint256 rt = team.totalCredited(asset);
            _collectAndSettle(asset, amount);
            if (asset == NATIVE && nativeBase != 0) continue; // only checked when the native ledger starts clean
            string memory n = string.concat(vm.parseJsonString(json, string.concat(p, ".name")), " step ", vm.toString(i));
            assertEq(router.ledger(asset).cumulativeSettled, _u(string.concat(p, ".cumulative"), i), n);
            assertEq(reserve.totalCredited(asset), _u(string.concat(p, ".buyback"), i), n);
            assertEq(distributor.totalCredited(asset), _u(string.concat(p, ".rewards"), i), n);
            assertEq(team.totalCredited(asset), _u(string.concat(p, ".team"), i), n);
            assertEq(router.dust(asset), _u(string.concat(p, ".dust"), i), n);
            assertEq(reserve.totalCredited(asset) - rb, _u(string.concat(p, ".deltaBuyback"), i), n);
            assertEq(distributor.totalCredited(asset) - rr, _u(string.concat(p, ".deltaRewards"), i), n);
            assertEq(team.totalCredited(asset) - rt, _u(string.concat(p, ".deltaTeam"), i), n);
        }
    }

    function _asset(string memory s, MockERC20 a, MockERC20 b) internal pure returns (address) {
        bytes32 h = keccak256(bytes(s));
        if (h == keccak256("A")) return address(a);
        if (h == keccak256("B")) return address(b);
        if (h == keccak256("NATIVE")) return NATIVE;
        revert("unknown asset label");
    }
}
