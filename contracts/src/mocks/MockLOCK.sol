// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MockERC20} from "./MockERC20.sol";

/// @title MockLOCK — TEST ONLY stand-in for $LOCK (real address unknown, blocker B-001).
///        burn() destroys the caller's tokens and reduces totalSupply. Public mint for tests.
contract MockLOCK is MockERC20 {
    bool public burnDisabled;

    constructor() MockERC20("Mock LOCK (test only)", "tLOCK", 18) {}

    function burn(uint256 amount) external {
        require(!burnDisabled, "burn disabled");
        _burn(msg.sender, amount);
    }

    /// @notice Test hook to simulate a token whose burn temporarily fails.
    function setBurnDisabled(bool v) external {
        burnDisabled = v;
    }
}

/// @title FakeBurnLOCK — TEST ONLY. burn() moves tokens to a hidden address and leaves totalSupply
///        unchanged, i.e. a "burn" that is not a supply reduction. Used to prove BurnVerifier rejects it.
contract FakeBurnLOCK is MockERC20 {
    constructor() MockERC20("Fake-burn LOCK (test only)", "fLOCK", 18) {}

    function burn(uint256 amount) external {
        _transfer(msg.sender, address(0xBEEF), amount);
    }
}
