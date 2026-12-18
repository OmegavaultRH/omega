// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title OmegaSafeERC20
/// @notice Minimal safe ERC-20 calls: accept tokens that return nothing (USDT-style), reject tokens
///         that return false, reject calls to addresses without code.
/// @dev Fee-on-transfer / rebasing tokens: the vault keeps NO internal balance accounting; it only
///      ever spends what `balanceOf(vault)` holds, so such tokens cannot create unbacked liabilities.
///      A withdrawal of `amount` debits the vault by `amount`; the recipient may receive less.
library OmegaSafeERC20 {
    error TokenCallFailed(address token);
    error NotAContract(address token);

    function safeTransfer(address token, address to, uint256 amount) internal {
        _call(token, abi.encodeWithSelector(0xa9059cbb, to, amount));
    }

    function safeTransferFrom(address token, address from, address to, uint256 amount) internal {
        _call(token, abi.encodeWithSelector(0x23b872dd, from, to, amount));
    }

    /// @notice Sets allowance to exactly `amount`. Resets to 0 first if a non-zero allowance exists
    ///         (needed for USDT-like tokens that refuse non-zero -> non-zero changes).
    function forceApprove(address token, address spender, uint256 amount) internal {
        if (allowance(token, address(this), spender) != 0) {
            _call(token, abi.encodeWithSelector(0x095ea7b3, spender, 0));
        }
        if (amount != 0) _call(token, abi.encodeWithSelector(0x095ea7b3, spender, amount));
    }

    function balanceOf(address token, address who) internal view returns (uint256) {
        if (token.code.length == 0) revert NotAContract(token);
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, who));
        if (!ok || ret.length < 32) revert TokenCallFailed(token);
        return abi.decode(ret, (uint256));
    }

    function allowance(address token, address owner, address spender) internal view returns (uint256) {
        if (token.code.length == 0) revert NotAContract(token);
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0xdd62ed3e, owner, spender));
        if (!ok || ret.length < 32) revert TokenCallFailed(token);
        return abi.decode(ret, (uint256));
    }

    function _call(address token, bytes memory data) private {
        if (token.code.length == 0) revert NotAContract(token);
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok) revert TokenCallFailed(token);
        if (ret.length != 0) {
            if (ret.length < 32 || abi.decode(ret, (uint256)) != 1) revert TokenCallFailed(token);
        }
    }
}
