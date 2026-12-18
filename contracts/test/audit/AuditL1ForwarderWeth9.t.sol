// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {OmegaL1FeeForwarder} from "../../src/fees/OmegaL1FeeForwarder.sol";
import {IArbInboxRetryable, IL1GatewayRouterOut} from "../../src/fees/interfaces/IFeeWrapperExternals.sol";

/// WETH9-faithful withdraw: `msg.sender.transfer(wad)` forwards only the 2 300-gas stipend (mainnet WETH 0xC02a…6Cc2).
/// The repo's MockWrappedNative uses `.call{value}` with all gas, so it cannot catch a stipend problem.
contract Weth9Like {
    mapping(address => uint256) public balanceOf;

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        balanceOf[msg.sender] -= a;
        balanceOf[to] += a;
        return true;
    }

    function withdraw(uint256 wad) external {
        require(balanceOf[msg.sender] >= wad);
        balanceOf[msg.sender] -= wad;
        payable(msg.sender).transfer(wad);
    }
}

contract Dummy {}

contract AuditL1ForwarderWeth9Test is Test {
    function test_unwrapWeth_withWeth9Stipend() public {
        Weth9Like weth = new Weth9Like();
        address inbox = address(new Dummy());
        OmegaL1FeeForwarder fwd = new OmegaL1FeeForwarder(
            IArbInboxRetryable(inbox), IL1GatewayRouterOut(address(0)), address(0), address(weth), makeAddr("l2sink")
        );
        vm.deal(address(this), 1 ether);
        weth.deposit{value: 1 ether}();
        weth.transfer(address(fwd), 1 ether);
        uint256 g = gasleft();
        fwd.unwrapWeth();
        emit log_named_uint("unwrapWeth gas", g - gasleft());
        assertEq(address(fwd).balance, 1 ether, "receive() fits in the 2300 stipend");
    }
}
