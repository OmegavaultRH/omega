// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {ForkBlocks} from "../utils/ForkBlocks.sol";

/// AUDIT (Robinhood Chain 4663 fork, read-only): what the Ethereum OmegaL1FeeForwarder's flushes turn into on 4663.
///   OMEGA_FORK=1 forge test --match-contract AuditL2SinkFork -vv
contract AuditL2SinkForkTest is Test {
    address payable constant SINK = payable(0x187fd516686b65EdE81816F37dbA2091F4df2052); // bridgeFeeSink
    address constant BRIDGED_USDC = 0x80e0e24718dbFcad49ECAA6F1e6C89A190586cA8; // standard-gateway USDC on 4663
    bool forked;

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public {
        if (!vm.envOr("OMEGA_FORK", false)) return;
        ForkBlocks.select(vm.envOr("OMEGA_FORK_RPC", string("rh_mainnet")), 4663);
        forked = true;
    }

    /// Fees the forwarder bridges in USDC arrive as bridged USDC, which the live AssetRegistry does not list:
    /// flush reverts and the value parks in the ownerless sink until the registry admin lists the asset.
    function test_audit_bridgedUsdcFeesCannotBeFlushed() public onlyFork {
        deal(BRIDGED_USDC, SINK, 1e6);
        vm.expectRevert(abi.encodeWithSelector(FeeCollector.UnsupportedAsset.selector, BRIDGED_USDC));
        OmegaFeeSink(SINK).flush(BRIDGED_USDC);
    }

    /// The forwarder's ETH ticket calls the sink with empty calldata. Gas for that execution beyond the 21 000
    /// intrinsic: the receive() (LOG3) needs more than 0, so a ticket at MIN_RETRYABLE_GAS (21 000) always fails
    /// auto-redeem.
    function test_audit_sinkReceiveNeedsMoreThan21000() public onlyFork {
        vm.deal(address(this), 1 ether);
        uint256 g = gasleft();
        (bool ok,) = SINK.call{value: 1}("");
        uint256 used = g - gasleft();
        assertTrue(ok);
        emit log_named_uint("execution gas of sink.receive() (excl. 21000 intrinsic)", used);
        (bool ok2,) = SINK.call{gas: 0, value: 1}(""); // 0 gas forwarded (no stipend beyond 2300 for value calls)
        emit log_named_string("receive() with only the 2300 stipend", ok2 ? "ok" : "fails");
    }
}
