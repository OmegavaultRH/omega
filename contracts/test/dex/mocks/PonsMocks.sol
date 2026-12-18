// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {IERC20Like} from "../../../src/economics/interfaces/IERC20Like.sol";

/// @notice Pons v2 curve stand-in: constant product over (virtual + real) reserves, fees taken off the input on buys
///         and off the output on sells, snipe tax keyed on the recipient, partial fill + refund when sold out.
contract MockPonsCurve {
    address public immutable token;
    address public immutable pairToken; // address(0) = native ETH
    uint256 public quoteReserve;
    uint256 public tokenReserve;
    uint256 public sellable;
    uint256 public feeBps = 100;
    uint256 public creatorTaxBps;
    uint256 public snipeBps;
    bool public readyToGraduate;
    uint256 public sellPullShortfall; // test hook: pull less than tokensIn on sell

    constructor(address token_, address pair_, uint256 virtualQuote, uint256 tokens, uint256 sellable_) {
        token = token_;
        pairToken = pair_;
        quoteReserve = virtualQuote;
        tokenReserve = tokens;
        sellable = sellable_;
    }

    function set(uint256 creatorTax, uint256 snipe, bool ready, uint256 shortfall) external {
        (creatorTaxBps, snipeBps, readyToGraduate, sellPullShortfall) = (creatorTax, snipe, ready, shortfall);
    }

    function currentSnipeTaxBps(address) external view returns (uint256) {
        return snipeBps;
    }

    function getReserves() external view returns (uint256, uint256) {
        return (quoteReserve, tokenReserve);
    }

    function quoteBuy(uint256 quoteIn) public view returns (uint256 out, uint256 used) {
        uint256 net = quoteIn - quoteIn * (feeBps + creatorTaxBps + snipeBps) / 10_000;
        out = tokenReserve * net / (quoteReserve + net);
        used = quoteIn;
        if (out > sellable) {
            out = sellable;
            uint256 netNeeded = quoteReserve * out / (tokenReserve - out) + 1;
            used = netNeeded * 10_000 / (10_000 - feeBps - creatorTaxBps - snipeBps) + 1;
        }
    }

    function quoteSell(uint256 tokensIn) public view returns (uint256) {
        uint256 gross = quoteReserve * tokensIn / (tokenReserve + tokensIn);
        return gross - gross * (feeBps + creatorTaxBps) / 10_000;
    }

    function buy(uint256 quoteIn, uint256 minOut, address recipient) external payable returns (uint256 out) {
        require(!readyToGraduate, "CurveGraduated");
        if (pairToken == address(0)) require(msg.value == quoteIn, "value");
        else require(IERC20Like(pairToken).transferFrom(msg.sender, address(this), quoteIn), "pull");
        uint256 used;
        (out, used) = quoteBuy(quoteIn);
        require(out >= minOut, "slippage");
        uint256 net = used - used * (feeBps + creatorTaxBps + snipeBps) / 10_000;
        quoteReserve += net;
        tokenReserve -= out;
        sellable -= out;
        MockERC20(token).transfer(recipient, out);
        if (used < quoteIn) {
            if (pairToken == address(0)) {
                (bool ok,) = msg.sender.call{value: quoteIn - used}("");
                require(ok, "refund");
            } else {
                IERC20Like(pairToken).transfer(msg.sender, quoteIn - used);
            }
        }
    }

    function sell(uint256 tokensIn, uint256 minOut, address recipient) external returns (uint256 out) {
        require(!readyToGraduate, "CurveGraduated");
        uint256 pulled = tokensIn - sellPullShortfall;
        require(IERC20Like(token).transferFrom(msg.sender, address(this), pulled), "pull");
        out = quoteSell(pulled);
        require(out >= minOut, "slippage");
        uint256 gross = quoteReserve * pulled / (tokenReserve + pulled);
        quoteReserve -= gross;
        tokenReserve += pulled;
        sellable += pulled;
        if (pairToken == address(0)) {
            (bool ok,) = recipient.call{value: out}("");
            require(ok, "send");
        } else {
            IERC20Like(pairToken).transfer(recipient, out);
        }
    }

    receive() external payable {}
}

/// @notice Pons v2 factory stand-in: `getLaunchedToken` returns the documented 15-field struct.
contract MockPonsFactory {
    struct Launch {
        address token;
        address curve;
        address deployer;
        address creatorFeeRecipient;
        address pairToken;
        uint256 graduationThreshold;
        uint24 poolFee;
        int24 tickSpacing;
        uint256 creatorTaxBps;
        bool buybackEnabled;
        uint8 phase;
        uint256 sweptQuote;
        uint256 sweptTokens;
        uint256 sweptAt;
        bool exists;
    }

    mapping(address => Launch) internal launches;

    function launch(address pair, uint256 virtualQuote, uint256 supply, uint256 sellable)
        external
        returns (MockERC20 t, MockPonsCurve c)
    {
        t = new MockERC20("Pons launch (test)", "PLT", 18);
        c = new MockPonsCurve(address(t), pair, virtualQuote, supply, sellable);
        t.mint(address(c), supply);
        launches[address(t)] = Launch(address(t), address(c), msg.sender, msg.sender, pair, 4.2 ether, 0, 200, 0, false, 0, 0, 0, 0, true);
    }

    function setPhase(address token, uint8 phase) external {
        launches[token].phase = phase;
    }

    function getLaunchedToken(address token) external view returns (Launch memory) {
        return launches[token];
    }
}
