// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {UniversalFixture} from "./UniversalFixture.sol";
import {OmegaTokenRiskProbe} from "../../src/dex/lens/OmegaTokenRiskProbe.sol";
import {IV4PoolManagerSwap} from "../../src/dex/interfaces/IUniversalVenues.sol";

/// @notice The probe is never deployed: it is etched at a synthetic address, exactly like the eth_call state
///         override the TypeScript risk check uses.
contract OmegaTokenRiskProbeTest is UniversalFixture {
    OmegaTokenRiskProbe internal probe;

    function setUp() public override {
        super.setUp();
        address at = address(uint160(uint256(keccak256("omega.token-risk-probe"))));
        vm.etch(at, type(OmegaTokenRiskProbe).runtimeCode);
        vm.deal(at, 10 ether);
        probe = OmegaTokenRiskProbe(payable(at));
    }

    function test_cleanToken_roundTripOk() public {
        OmegaTokenRiskProbe.Result memory r =
            probe.probeV3(address(w9), address(v3), address(meme), _path2(address(w9), address(meme)), _path2(address(meme), address(w9)), 0.01 ether);
        assertTrue(r.buyOk);
        assertEq(r.bought, r.reportedBuy, "no buy tax");
        assertTrue(r.transferOk);
        assertEq(r.transferReceived, r.transferSent);
        assertTrue(r.sellOk);
        assertGt(r.soldFor, 0.0088 ether); // 90% sold back (10% went to the transfer test), two 0.3% LP fees
    }

    function test_honeypot_cannotSell() public {
        OmegaTokenRiskProbe.Result memory r = probe.probeV3(
            address(w9), address(v3), address(honey), _path2(address(w9), address(honey)), _path2(address(honey), address(w9)), 0.01 ether
        );
        assertTrue(r.buyOk);
        assertFalse(r.transferOk, "wallet transfer blocked");
        assertFalse(r.sellOk, "sell blocked");
        assertGt(r.sellError.length, 0);
    }

    function test_feeOnTransfer_taxMeasured() public {
        OmegaTokenRiskProbe.Result memory r =
            probe.probeV3(address(w9), address(v3), address(fot), _path2(address(w9), address(fot)), _path2(address(fot), address(w9)), 0.01 ether);
        assertTrue(r.buyOk);
        assertEq(r.bought, r.reportedBuy - r.reportedBuy * 500 / 10_000, "5% buy tax visible");
        assertEq(r.transferReceived, r.transferSent - r.transferSent * 500 / 10_000);
    }

    function test_v4Native_roundTrip() public {
        IV4PoolManagerSwap.PoolKey memory k = _key(address(0), address(meme), address(0));
        OmegaTokenRiskProbe.Result memory r = probe.probeV4Native(address(pm), k, 0.01 ether);
        assertTrue(r.buyOk);
        assertEq(r.bought, r.reportedBuy);
        assertTrue(r.sellOk);
        assertGt(r.soldFor, 0);
    }

    function test_noPool_buyFails_reported() public {
        OmegaTokenRiskProbe.Result memory r =
            probe.probeV3(address(w9), address(v3), address(meme2), abi.encodePacked(address(w9), uint24(500), address(meme2)), "", 0.01 ether);
        assertFalse(r.buyOk);
        assertFalse(r.sellOk);
    }
}
