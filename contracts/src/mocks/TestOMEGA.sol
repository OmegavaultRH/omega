// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MockERC20} from "./MockERC20.sol";

/// @title TestOMEGA — TEST-ONLY placeholder for $OMEGA. NOT the $OMEGA token.
/// @notice $OMEGA does not exist and its parameters are pending founder approval (blocker B-002).
///         This contract has no supply policy, no allocation and no value. Local tests only.
contract TestOMEGA is MockERC20 {
    constructor() MockERC20("TestOMEGA (test only, no value)", "tOMEGA", 18) {}
}
