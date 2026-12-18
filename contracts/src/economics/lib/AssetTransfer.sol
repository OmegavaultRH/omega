// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Economics} from "./Economics.sol";
import {IERC20Like} from "../interfaces/IERC20Like.sol";

/// @title AssetTransfer — safe ERC-20 / native transfers.
/// @notice Treats a call as failed if it reverts, returns `false`, returns malformed data, or targets
///         an address without code. Tokens that return nothing on success (USDT-style) are accepted.
library AssetTransfer {
    error TokenCallFailed(address token);
    error NativeTransferFailed(address to);

    function balanceOf(address asset, address who) internal view returns (uint256) {
        if (asset == Economics.NATIVE) return who.balance;
        return IERC20Like(asset).balanceOf(who);
    }

    function send(address asset, address to, uint256 amount) internal {
        if (asset == Economics.NATIVE) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert NativeTransferFailed(to);
        } else {
            safeTransfer(asset, to, amount);
        }
    }

    function safeTransfer(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(abi.encodeCall(IERC20Like.transfer, (to, amount)));
        _check(token, ok, data);
    }

    function safeTransferFrom(address token, address from, address to, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(abi.encodeCall(IERC20Like.transferFrom, (from, to, amount)));
        _check(token, ok, data);
    }

    function safeApprove(address token, address spender, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(abi.encodeCall(IERC20Like.approve, (spender, amount)));
        _check(token, ok, data);
    }

    function _check(address token, bool ok, bytes memory data) private view {
        if (!ok) revert TokenCallFailed(token);
        if (data.length == 0) {
            if (token.code.length == 0) revert TokenCallFailed(token);
        } else {
            if (data.length != 32 || abi.decode(data, (uint256)) != 1) revert TokenCallFailed(token);
        }
    }
}
