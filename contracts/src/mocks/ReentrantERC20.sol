// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MockERC20} from "./MockERC20.sol";

/// @title ReentrantERC20 — TEST ONLY. On transfer/transferFrom, calls an armed target once (before
///        moving balances) and records whether the re-entrant call succeeded. Does not bubble reverts.
contract ReentrantERC20 is MockERC20 {
    address public target;
    bytes public payload;
    bool public armed;
    bool public lastCallSucceeded;
    bytes public lastReturnData;
    uint256 public reentryAttempts;

    constructor() MockERC20("Reentrant Token (test)", "REENT", 18) {}

    function arm(address target_, bytes calldata payload_) external {
        target = target_;
        payload = payload_;
        armed = true;
    }

    function _transfer(address from, address to, uint256 amount) internal override {
        if (armed) {
            armed = false;
            reentryAttempts++;
            (bool ok, bytes memory ret) = target.call(payload);
            lastCallSucceeded = ok;
            lastReturnData = ret;
        }
        super._transfer(from, to, amount);
    }
}
