// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {DeployEconomicsLocal} from "../../script/DeployEconomicsLocal.s.sol";

contract DeployScriptTest is Test {
    function test_refusesRobinhoodMainnet() public {
        DeployEconomicsLocal s = new DeployEconomicsLocal();
        vm.chainId(4663);
        vm.expectRevert(abi.encodeWithSelector(DeployEconomicsLocal.RefusedChain.selector, 4663));
        s.run();
    }

    function test_refusesRobinhoodTestnetAndOthers() public {
        DeployEconomicsLocal s = new DeployEconomicsLocal();
        vm.chainId(46630);
        vm.expectRevert(abi.encodeWithSelector(DeployEconomicsLocal.RefusedChain.selector, 46630));
        s.run();
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(DeployEconomicsLocal.RefusedChain.selector, 1));
        s.run();
    }
}
