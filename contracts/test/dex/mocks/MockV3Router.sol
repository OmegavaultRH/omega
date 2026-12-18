// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IV3SwapRouterMinimal} from "../../../src/dex/interfaces/IV3SwapRouterMinimal.sol";
import {IERC20Like} from "../../../src/economics/interfaces/IERC20Like.sol";

/// @title MockV3Router — TEST ONLY. Reproduces the SwapRouter02 `exactInputSingle` contract surface:
///        - pool must exist for (tokenIn, tokenOut, fee) with fee in {100, 500, 3000, 10000};
///        - pulls exactly `amountIn` from msg.sender with transferFrom (reverts "STF" like TransferHelper);
///        - LP fee is fee/1e6 of the input (v3 fee units), price is constant-product x·y=k over its reserves
///          (a v3 pool inside one tick range behaves like this with virtual reserves);
///        - recipient address(1) = msg.sender, address(2) = router (SwapRouter02 Constants);
///        - reverts "Too little received" if out < amountOutMinimum; no deadline argument.
///        sqrtPriceLimitX96 != 0 is refused (real router would allow partial fills).
contract MockV3Router is IV3SwapRouterMinimal {
    struct Pool {
        uint256 reserveA; // reserve of the lower-address token
        uint256 reserveB;
        bool exists;
    }

    mapping(bytes32 => Pool) public pools;

    function _key(address a, address b, uint24 fee) internal pure returns (bytes32, bool) {
        bool aLower = a < b;
        (address t0, address t1) = aLower ? (a, b) : (b, a);
        return (keccak256(abi.encode(t0, t1, fee)), aLower);
    }

    /// @dev Tokens must already be held by the router (test mints them here).
    function seedPool(address tokenA, address tokenB, uint24 fee, uint256 amountA, uint256 amountB) external {
        require(fee == 100 || fee == 500 || fee == 3000 || fee == 10000, "fee tier");
        (bytes32 k, bool aLower) = _key(tokenA, tokenB, fee);
        Pool storage p = pools[k];
        p.exists = true;
        if (aLower) {
            p.reserveA += amountA;
            p.reserveB += amountB;
        } else {
            p.reserveA += amountB;
            p.reserveB += amountA;
        }
    }

    function quoteExactInputSingle(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn)
        public
        view
        returns (uint256)
    {
        (bytes32 k, bool inLower) = _key(tokenIn, tokenOut, fee);
        Pool storage p = pools[k];
        require(p.exists, "no pool");
        (uint256 rIn, uint256 rOut) = inLower ? (p.reserveA, p.reserveB) : (p.reserveB, p.reserveA);
        uint256 inAfterFee = amountIn * (1_000_000 - fee) / 1_000_000;
        return rOut * inAfterFee / (rIn + inAfterFee);
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable virtual returns (uint256 amountOut) {
        require(msg.value == 0, "native");
        require(params.sqrtPriceLimitX96 == 0, "mock: no price limit");
        require(params.amountIn > 0, "AS");
        amountOut = quoteExactInputSingle(params.tokenIn, params.tokenOut, params.fee, params.amountIn);
        require(amountOut >= params.amountOutMinimum, "Too little received");

        (bool ok, bytes memory data) = params.tokenIn.call(
            abi.encodeCall(IERC20Like.transferFrom, (msg.sender, address(this), params.amountIn))
        );
        require(ok && (data.length == 0 || abi.decode(data, (bool))), "STF");

        (bytes32 k, bool inLower) = _key(params.tokenIn, params.tokenOut, params.fee);
        Pool storage p = pools[k];
        if (inLower) {
            p.reserveA += params.amountIn;
            p.reserveB -= amountOut;
        } else {
            p.reserveB += params.amountIn;
            p.reserveA -= amountOut;
        }

        address to = params.recipient == address(1) ? msg.sender : params.recipient == address(2) ? address(this) : params.recipient;
        (ok, data) = params.tokenOut.call(abi.encodeCall(IERC20Like.transfer, (to, amountOut)));
        require(ok && (data.length == 0 || abi.decode(data, (bool))), "ST");
    }
}
