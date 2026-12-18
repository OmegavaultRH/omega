// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {OmegaXChainDeployBase} from "../../../script/deploy/OmegaXChainDeployBase.sol";
import {OmegaFeeConfig} from "../../../src/economics/OmegaFeeConfig.sol";
import {OmegaXChainEndpoint} from "../../../src/xchain/OmegaXChainEndpoint.sol";
import {MockXFeeSink, MockInboxMessenger} from "../../xchain/XChainFixture.sol";

/// Exposes the add-on deploy base's real deploy and check code (the same code DeployOmegaXChain / VerifyOmegaXChain
/// run) to a test.
contract XChainDeployHarness is OmegaXChainDeployBase {
    function load() external {
        _loadConfig();
    }

    function deploy(XCore memory c) external returns (address) {
        return _deployEndpoint(c);
    }

    function check(XCore memory c, address e) external returns (uint256 failures, uint256 passes) {
        _checkXChain(c, e);
        return (checkFailures, checkPasses);
    }

    function followUps(XCore memory c, address e) external view {
        _logFollowUps(c, e);
    }

    function needsIntakePause(XCore memory c, address e) external view returns (bool) {
        return _needsIntakePause(c, e);
    }
}

/// RT3-D-01: RT2-D-01 (dust on precomputed CREATE addresses) repeated against the cross-chain add-on deployer.
/// RT3-X-03: the Ethereum-side deploy now prints a guardian pause action when it would accept intents at once.
contract RT3XChainDeployDustTest is Test {
    XChainDeployHarness internal h;
    OmegaXChainDeployBase.XCore internal core;

    function _setUpSide(string memory config, uint256 chainId, bool child) internal {
        vm.chainId(chainId);
        vm.setEnv("OMEGA_DEPLOY_CONFIG", config);
        h = new XChainDeployHarness();
        h.load();
        bytes32[] memory p = new bytes32[](0);
        uint16[] memory b = new uint16[](0);
        OmegaFeeConfig fc = new OmegaFeeConfig(address(0xc0ffee), address(0xbad01), address(0), p, b, new address[](0));
        core = OmegaXChainDeployBase.XCore({feeConfig: address(fc), feeSink: address(new MockXFeeSink()), feeCollector: address(0), child: child});
    }

    function test_RT3_D01_dustOnPrecomputedEndpoint_doesNotFailTheDeploy() public {
        _setUpSide("test/redteam3/deploy/rt3-xchain-child.config.json", 4663, true);
        vm.etch(address(0x64), hex"00"); // ArbSys address only needs to exist for the constant check
        address predicted = vm.computeCreateAddress(address(h), vm.getNonce(address(h)));
        // The griefer: 1 wei to the public future address of the endpoint.
        vm.deal(predicted, 1);
        address e = h.deploy(core);
        assertEq(e, predicted);
        (uint256 failures, uint256 passes) = h.check(core, e);
        assertEq(failures, 0, "a 1-wei donation must not fail the add-on deploy (ChecksFailed)");
        assertGt(passes, 15);
    }

    function test_RT3_D01_noDust_stillChecksEmpty() public {
        _setUpSide("test/redteam3/deploy/rt3-xchain-child.config.json", 4663, true);
        vm.etch(address(0x64), hex"00");
        address e = h.deploy(core);
        (uint256 failures, uint256 passes) = h.check(core, e);
        assertEq(failures, 0);
        assertGt(passes, 15);
        assertFalse(h.needsIntakePause(core, e), "child side: no pause action");
    }

    function test_RT3_X03_parentWithInitialPeer_printsGuardianPause() public {
        _setUpSide("test/redteam3/deploy/rt3-xchain-parent.config.json", 1, false);
        MockInboxMessenger inbox = new MockInboxMessenger();
        vm.etch(address(0x1b0c50), address(inbox).code);
        address e = h.deploy(core);
        assertEq(OmegaXChainEndpoint(payable(e)).peer(), address(0xa11ce));
        assertTrue(h.needsIntakePause(core, e), "parent side with a peer and limits: guardian pause printed");
        h.followUps(core, e);
    }
}
