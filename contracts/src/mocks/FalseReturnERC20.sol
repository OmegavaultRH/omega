// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MockERC20} from "./MockERC20.sol";

/// @title FalseReturnERC20 — TEST ONLY. transfer/transferFrom return false and move nothing.
contract FalseReturnERC20 is MockERC20 {
    constructor() MockERC20("False Token (test)", "FALSE", 18) {}

    function transfer(address, uint256) public pure override returns (bool) {
        return false;
    }

    function transferFrom(address, address, uint256) public pure override returns (bool) {
        return false;
    }
}
