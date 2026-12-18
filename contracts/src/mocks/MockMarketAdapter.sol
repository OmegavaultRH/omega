// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MockERC20} from "./MockERC20.sol";

/// @title MockMarketAdapter — TEST ONLY mock DEX implementing IMarketAdapter.
/// @notice Pays out by minting the (mock) output token at `rate` (out per 1e18 in).
///         Modes simulate honest and malicious markets.
contract MockMarketAdapter {
    address internal constant NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;

    enum Mode {
        Honest,
        ShortChange, // delivers `shortBps` less than quoted, ignores minOut
        Revert, // always reverts on swap
        PartialPull, // pulls only half of amountIn
        LyingQuote // quotes high, delivers at rate/2 ignoring minOut
    }

    Mode public mode;
    uint256 public rate; // output per 1e18 input
    uint256 public shortBps = 2_000;

    constructor(uint256 rate_) {
        rate = rate_;
    }

    receive() external payable {}

    function setMode(Mode m) external {
        mode = m;
    }

    function setRate(uint256 r) external {
        rate = r;
    }

    function quoteExactIn(address, address, uint256 amountIn) external view returns (uint256) {
        return amountIn * rate / 1e18;
    }

    function swapExactIn(address assetIn, address assetOut, uint256 amountIn, uint256 minOut, address recipient, uint256 deadline)
        external
        payable
        returns (uint256 out)
    {
        require(block.timestamp <= deadline, "deadline");
        require(mode != Mode.Revert, "market unavailable");
        uint256 pull = mode == Mode.PartialPull ? amountIn / 2 : amountIn;
        if (assetIn == NATIVE) {
            require(msg.value == amountIn, "value");
        } else {
            require(MockERC20(assetIn).transferFrom(msg.sender, address(this), pull), "pull");
        }
        out = amountIn * rate / 1e18;
        if (mode == Mode.ShortChange) {
            out = out * (10_000 - shortBps) / 10_000;
        } else if (mode == Mode.LyingQuote) {
            out = out / 2;
        } else {
            require(out >= minOut, "slippage");
        }
        MockERC20(assetOut).mint(recipient, out);
    }
}
