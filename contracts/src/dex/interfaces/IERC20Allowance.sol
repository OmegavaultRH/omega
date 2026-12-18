// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20Allowance {
    function allowance(address owner, address spender) external view returns (uint256);
}
