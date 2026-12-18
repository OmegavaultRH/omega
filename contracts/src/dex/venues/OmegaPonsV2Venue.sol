// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "../../economics/lib/ReentrancyGuard.sol";
import {AssetTransfer} from "../../economics/lib/AssetTransfer.sol";
import {IOmegaSwapVenue, IWETH9Minimal} from "../interfaces/IUniversalVenues.sol";

/// @notice Pons v2 bonding curve (per token), as documented by Pons (`/developers/trading.md`) and checked on 4663.
interface IPonsV2Curve {
    function buy(uint256 quoteIn, uint256 minTokensOut, address recipient) external payable returns (uint256);
    function sell(uint256 tokensIn, uint256 minQuoteOut, address recipient) external returns (uint256);
    function readyToGraduate() external view returns (bool);
    function currentSnipeTaxBps(address recipient) external view returns (uint256);
}

/// @title OmegaPonsV2Venue
/// @notice IOmegaSwapVenue wrapper that lets OmegaUniversalSwapAdapter (KIND_VENUE legs) trade a token that is
///         still on its Pons v2 bonding curve. The OMEGA fee is NOT taken here: the adapter takes it in WETH (or
///         the pair token, if that is a fee asset) as a separate FeeCollector transfer, exactly like any other leg.
///         Pons' own 1% fee and the token's creator tax are charged by the curve and are part of the quote.
/// @dev Safety rules, all enforced on every call:
///      - only the configured adapter may call (it pulls `amountIn` from the adapter and sends output back to it);
///      - the curve must be the one the configured Pons v2 FACTORY reports for the launch token
///        (`getLaunchedToken(token).curve`, `exists`), still in phase 0 (on the curve) and not ready to graduate;
///      - buys are refused while a snipe tax is active (Pons charges up to 99% in the first 3 s after launch);
///      - a buy must consume the whole input (Pons partially fills and refunds the rest when the curve sells out;
///        this venue reverts instead, so the adapter's exact-input accounting stays exact);
///      - nothing is left behind: no token, WETH or ETH balance and no allowance after a call.
///      Minimum outputs passed to the curve are 1; the adapter enforces the user's signed minimum at the recipient.
contract OmegaPonsV2Venue is IOmegaSwapVenue, ReentrancyGuard {
    using AssetTransfer for address;

    address public immutable adapter;
    address public immutable factory;
    address public immutable WETH;

    /// @dev Curve currently being called, the only address (besides WETH) allowed to send ETH here.
    address private _activeCurve;

    error NotAdapter();
    error NotOnCurve(address token);
    error WrongCurve(address expected, address given);
    error PairMismatch();
    error SnipeTaxActive(uint256 bps);
    error PartialFill(uint256 refunded);
    error NoOutput();
    error UnexpectedEth();
    error ZeroAddress();

    constructor(address adapter_, address factory_, address weth_) {
        if (adapter_ == address(0) || factory_ == address(0) || weth_ == address(0)) revert ZeroAddress();
        adapter = adapter_;
        factory = factory_;
        WETH = weth_;
    }

    receive() external payable {
        if (msg.sender != WETH && (msg.sender != _activeCurve || _activeCurve == address(0))) revert UnexpectedEth();
    }

    /// @notice What the factory says about `token`: curve, pair token (address(0) = native ETH), phase, exists.
    function launchOf(address token) public view returns (address curve, address pairToken, uint256 phase, bool exists) {
        (bool ok, bytes memory r) = factory.staticcall(abi.encodeWithSignature("getLaunchedToken(address)", token));
        if (!ok || r.length < 15 * 32) return (address(0), address(0), 0, false);
        uint256[15] memory w = abi.decode(r, (uint256[15]));
        // (token, curve, deployer, creatorFeeRecipient, pairToken, graduationThreshold, poolFee, tickSpacing,
        //  creatorTaxBps, buybackEnabled, phase, sweptQuote, sweptTokens, sweptAt, exists)
        if (address(uint160(w[0])) != token) return (address(0), address(0), 0, false);
        return (address(uint160(w[1])), address(uint160(w[4])), w[10], w[14] == 1);
    }

    /// @inheritdoc IOmegaSwapVenue
    /// @param data abi.encode(address curve)
    function swapExactIn(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata data)
        external
        nonReentrant
        returns (uint256 amountOut)
    {
        if (msg.sender != adapter) revert NotAdapter();
        address curve = abi.decode(data, (address));
        // Exactly one side is the launch token, the other the curve's quote asset (WETH stands in for native ETH).
        (address quoteAsset, address launchToken, bool isBuy) = _sides(tokenIn, tokenOut, curve);

        uint256 inBefore = tokenIn.balanceOf(address(this));
        tokenIn.safeTransferFrom(msg.sender, address(this), amountIn);
        if (tokenIn.balanceOf(address(this)) - inBefore != amountIn) revert PartialFill(0);
        uint256 outBefore = tokenOut.balanceOf(address(this));
        if (isBuy) _buy(curve, quoteAsset, amountIn);
        else _sell(curve, quoteAsset, launchToken, amountIn);
        amountOut = tokenOut.balanceOf(address(this)) - outBefore;
        if (amountOut == 0) revert NoOutput();
        tokenOut.safeTransfer(msg.sender, amountOut);
        // The curve must have taken the whole input (no partial fill, no tokens stuck here).
        if (tokenIn.balanceOf(address(this)) != inBefore) revert PartialFill(tokenIn.balanceOf(address(this)) - inBefore);
    }

    function _sides(address tokenIn, address tokenOut, address curve)
        private
        view
        returns (address quoteAsset, address launchToken, bool isBuy)
    {
        (address c, address pair, uint256 phase, bool exists) = launchOf(tokenOut);
        isBuy = exists;
        launchToken = tokenOut;
        if (!exists) {
            (c, pair, phase, exists) = launchOf(tokenIn);
            launchToken = tokenIn;
        }
        if (!exists || phase != 0) revert NotOnCurve(launchToken);
        if (c != curve) revert WrongCurve(c, curve);
        quoteAsset = pair == address(0) ? WETH : pair;
        if ((isBuy ? tokenIn : tokenOut) != quoteAsset) revert PairMismatch();
        if (IPonsV2Curve(curve).readyToGraduate()) revert NotOnCurve(launchToken);
    }

    function _buy(address curve, address quoteAsset, uint256 amountIn) private {
        uint256 snipe = IPonsV2Curve(curve).currentSnipeTaxBps(address(this));
        if (snipe != 0) revert SnipeTaxActive(snipe);
        if (quoteAsset == WETH) {
            IWETH9Minimal(WETH).withdraw(amountIn);
            uint256 ethBefore = address(this).balance - amountIn;
            _activeCurve = curve;
            IPonsV2Curve(curve).buy{value: amountIn}(amountIn, 1, address(this));
            _activeCurve = address(0);
            uint256 refunded = address(this).balance - ethBefore;
            if (refunded != 0) revert PartialFill(refunded);
        } else {
            quoteAsset.safeApprove(curve, amountIn);
            IPonsV2Curve(curve).buy(amountIn, 1, address(this));
            _clearAllowance(quoteAsset, curve);
        }
    }

    function _sell(address curve, address quoteAsset, address launchToken, uint256 amountIn) private {
        launchToken.safeApprove(curve, amountIn);
        if (quoteAsset == WETH) {
            uint256 ethBefore = address(this).balance;
            _activeCurve = curve;
            IPonsV2Curve(curve).sell(amountIn, 1, address(this));
            _activeCurve = address(0);
            uint256 got = address(this).balance - ethBefore;
            if (got != 0) IWETH9Minimal(WETH).deposit{value: got}();
        } else {
            IPonsV2Curve(curve).sell(amountIn, 1, address(this));
        }
        _clearAllowance(launchToken, curve);
    }

    function _clearAllowance(address token, address spender) private {
        (bool ok, bytes memory r) = token.staticcall(abi.encodeWithSignature("allowance(address,address)", address(this), spender));
        if (ok && r.length >= 32 && abi.decode(r, (uint256)) != 0) token.safeApprove(spender, 0);
    }
}
