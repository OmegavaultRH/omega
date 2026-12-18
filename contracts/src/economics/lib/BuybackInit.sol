// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BuybackExecutor} from "../BuybackExecutor.sol";

/// @notice An empty BuybackExecutor.InitialConfig: no constructor-time roles, markets or caps (everything later goes
///         through the delayed schedule / execute path).
function noInitialConfig() pure returns (BuybackExecutor.InitialConfig memory c) {}
