// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Relay protocol depository (EVM), reduced to the two deposit functions the Omega Relay fee wrapper calls.
///         Checked read-only against the live Robinhood Chain depository 0x4cd0…bc31 (selectors 0x49290c1c / 0xe8017952,
///         Solady Ownable + EIP-712 `execute` for allocator-signed withdrawals) and on a local fork: the deposit events
///         `RelayNativeDeposit(from, amount, id)` / `RelayErc20Deposit(from, token, amount, id)` carry the `depositor`
///         ARGUMENT as `from` (msg.sender only when depositor == 0). ERC-20 deposits pull `amount` from msg.sender.
interface IRelayDepository {
    function depositNative(address depositor, bytes32 id) external payable;
    function depositErc20(address depositor, address token, uint256 amount, bytes32 id) external;
}
