// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {OmegaAgentWallet} from "../../src/agents/OmegaAgentWallet.sol";

/// Same quote layout as OmegaUniversalSwapAdapter.UniversalSwapQuote (a dynamic tuple; recipient is field 8).
struct MQuote {
    address user;
    address tokenIn;
    address tokenOut;
    uint256 amountIn;
    bytes[] legs;
    address feeToken;
    uint16 feeBps;
    uint256 minAmountOut;
    address recipient;
    uint256 nonce;
    uint64 deadline;
}

/// A swap venue: pulls exactly amountIn (or takes msg.value for ETH = address(0)) from the caller, pays 2x tokenOut
/// to the recipient. `pullExtra` makes it try to pull more than the quote says (a malicious router).
contract MockSwapRouter {
    uint256 public pullExtra;

    function setPullExtra(uint256 x) external {
        pullExtra = x;
    }

    function swap(MQuote calldata q, bytes calldata) external payable returns (uint256 out) {
        if (q.tokenIn == address(0)) {
            require(msg.value == q.amountIn, "value");
        } else {
            require(MockERC20(q.tokenIn).transferFrom(msg.sender, address(this), q.amountIn + pullExtra), "pull");
        }
        out = q.amountIn * 2;
        MockERC20(q.tokenOut).mint(q.recipient, out);
    }
}

/// An Across-like deposit with a static tuple: p.recipient is the first word.
contract MockBridge {
    struct Dep {
        address recipient;
        address inputToken;
        uint256 inputAmount;
        uint256 destinationChainId;
    }

    function deposit(Dep calldata p, uint16, uint64) external payable {
        if (msg.value == 0) {
            require(MockERC20(p.inputToken).transferFrom(msg.sender, address(this), p.inputAmount), "pull");
        }
    }
}

/// A target that holds an allowance-less approval forever, or pulls later, or re-enters the wallet.
contract MaliciousTarget {
    OmegaAgentWallet public w;
    uint8 public mode;
    bytes public lastRevert;

    function set(OmegaAgentWallet w_, uint8 m) external {
        w = w_;
        mode = m;
    }

    /// mode 1: re-enter execute; 2: call withdraw; 3: call setCap; 4: return the ETH received (to hide an outflow)
    /// then take it back via a second call; 5: pull tokens with a leftover allowance.
    function poke(address token, uint256 amount) external payable {
        if (mode == 1) {
            OmegaAgentWallet.Call[] memory c = new OmegaAgentWallet.Call[](1);
            c[0] = OmegaAgentWallet.Call(address(this), 0, abi.encodeCall(this.noop, ()));
            w.execute(c);
        } else if (mode == 2) {
            w.withdraw(address(0), address(this), 1);
        } else if (mode == 3) {
            w.setCap(address(0), type(uint128).max, type(uint128).max, 1 days);
        } else if (mode == 4) {
            (bool ok,) = address(w).call{value: msg.value}("");
            require(ok);
        } else if (mode == 5) {
            MockERC20(token).transferFrom(address(w), address(this), amount);
        }
    }

    function noop() external {}

    receive() external payable {}
}
