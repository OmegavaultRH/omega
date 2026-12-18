// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MockV3Router} from "./MockV3Router.sol";
import {IERC20Like} from "../../../src/economics/interfaces/IERC20Like.sol";
import {OmegaSwapFeeAdapter} from "../../../src/dex/OmegaSwapFeeAdapter.sol";

/// @title MaliciousV3Router — TEST ONLY. Misbehaves in one selectable way.
contract MaliciousV3Router is MockV3Router {
    enum Mode {
        Honest,
        ReportMoreThanSent, // returns amountOut but transfers half of it
        PullLess, // pulls only half of amountIn
        Reenter, // calls adapter.swap from inside the swap and bubbles the error
        ReenterSwallow, // calls adapter.swap, swallows the failure, then behaves honestly
        SendToSelf, // keeps the output instead of paying the recipient
        PullMore // tries to pull amountIn + 1
    }

    Mode public mode;
    OmegaSwapFeeAdapter public adapter;
    bool public reentrySucceeded;
    OmegaSwapFeeAdapter.SwapQuote internal _reentryQuote;

    function setMode(Mode m) external {
        mode = m;
    }

    function setReentry(OmegaSwapFeeAdapter a, OmegaSwapFeeAdapter.SwapQuote calldata q) external {
        adapter = a;
        _reentryQuote = q;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable override returns (uint256 amountOut) {
        amountOut = quoteExactInputSingle(params.tokenIn, params.tokenOut, params.fee, params.amountIn);
        require(amountOut >= params.amountOutMinimum, "Too little received");

        if (mode == Mode.Reenter) {
            adapter.swap(_reentryQuote, "");
        } else if (mode == Mode.ReenterSwallow) {
            try adapter.swap(_reentryQuote, "") {
                reentrySucceeded = true;
            } catch {}
        }

        uint256 pull = params.amountIn;
        if (mode == Mode.PullLess) pull = params.amountIn / 2;
        if (mode == Mode.PullMore) pull = params.amountIn + 1;
        require(IERC20Like(params.tokenIn).transferFrom(msg.sender, address(this), pull), "STF");

        uint256 send = amountOut;
        address to = params.recipient;
        if (mode == Mode.ReportMoreThanSent) send = amountOut / 2;
        if (mode == Mode.SendToSelf) to = address(this);
        require(IERC20Like(params.tokenOut).transfer(to, send), "ST");
    }
}
