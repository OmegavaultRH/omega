// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {TestNFT_TESTONLY} from "./NFTs_TESTONLY.sol";
import {TestToken} from "./Tokens_TESTONLY.sol";

/// @notice TEST ONLY stand-in for the Uniswap v3 NonfungiblePositionManager, reduced to what LP_WITHDRAW touches,
///         with the same authorization and ordering rules as the real one (periphery v1.0):
///         - decreaseLiquidity / collect / burn: `isAuthorizedForToken` (owner, approved, operator);
///         - decreaseLiquidity: liquidity > 0, deadline, slippage floors, adds to tokensOwed;
///         - collect: at least one cap > 0, recipient 0 => the NPM itself (sweepable by anyone);
///         - burn: liquidity == 0 and nothing owed.
///         Pool math is replaced by a fixed rate: removing L liquidity owes L token0 and 2L token1.
///         The real contract is exercised in test/fork/ProtectedLiquidityFork.t.sol.
contract MockPositionManager_TESTONLY is TestNFT_TESTONLY {
    struct DecreaseLiquidityParams {
        uint256 tokenId;
        uint128 liquidity;
        uint256 amount0Min;
        uint256 amount1Min;
        uint256 deadline;
    }

    struct CollectParams {
        uint256 tokenId;
        address recipient;
        uint128 amount0Max;
        uint128 amount1Max;
    }

    struct Pos {
        uint128 liquidity;
        uint128 owed0;
        uint128 owed1;
    }

    TestToken public immutable token0;
    TestToken public immutable token1;
    mapping(uint256 => Pos) public positions;
    bytes4[] public callLog;

    constructor() {
        token0 = new TestToken();
        token1 = new TestToken();
    }

    function callCount() external view returns (uint256) {
        return callLog.length;
    }

    /// Test helper: a position with `liquidity` (backed 1:2 by reserves held here) and `fees` owed in each token.
    function mintPosition(address to, uint256 id, uint128 liquidity, uint128 fees) external {
        _mintTo(to, id);
        positions[id] = Pos(liquidity, fees, fees);
        token0.mint(address(this), uint256(liquidity) + fees);
        token1.mint(address(this), 2 * uint256(liquidity) + fees);
    }

    function _mintTo(address to, uint256 id) internal {
        require(to != address(0) && ownerOf[id] == address(0), "mint");
        ownerOf[id] = to;
        balanceOf[to] += 1;
        emit Transfer(address(0), to, id);
    }

    modifier isAuthorizedForToken(uint256 tokenId) {
        address o = ownerOf[tokenId];
        require(msg.sender == o || getApproved[tokenId] == msg.sender || isApprovedForAll[o][msg.sender], "Not approved");
        _;
    }

    function decreaseLiquidity(DecreaseLiquidityParams calldata p)
        external
        payable
        isAuthorizedForToken(p.tokenId)
        returns (uint256 amount0, uint256 amount1)
    {
        require(block.timestamp <= p.deadline, "Transaction too old");
        require(p.liquidity > 0);
        Pos storage pos = positions[p.tokenId];
        require(pos.liquidity >= p.liquidity);
        amount0 = p.liquidity;
        amount1 = 2 * uint256(p.liquidity);
        require(amount0 >= p.amount0Min && amount1 >= p.amount1Min, "Price slippage check");
        pos.liquidity -= p.liquidity;
        pos.owed0 += uint128(amount0);
        pos.owed1 += uint128(amount1);
        callLog.push(this.decreaseLiquidity.selector);
    }

    function collect(CollectParams calldata p)
        external
        payable
        isAuthorizedForToken(p.tokenId)
        returns (uint256 amount0, uint256 amount1)
    {
        require(p.amount0Max > 0 || p.amount1Max > 0);
        address recipient = p.recipient == address(0) ? address(this) : p.recipient;
        Pos storage pos = positions[p.tokenId];
        amount0 = p.amount0Max > pos.owed0 ? pos.owed0 : p.amount0Max;
        amount1 = p.amount1Max > pos.owed1 ? pos.owed1 : p.amount1Max;
        pos.owed0 -= uint128(amount0);
        pos.owed1 -= uint128(amount1);
        if (recipient != address(this)) {
            if (amount0 > 0) token0.transfer(recipient, amount0);
            if (amount1 > 0) token1.transfer(recipient, amount1);
        }
        callLog.push(this.collect.selector);
    }

    function burn(uint256 tokenId) external payable isAuthorizedForToken(tokenId) {
        Pos memory pos = positions[tokenId];
        require(pos.liquidity == 0 && pos.owed0 == 0 && pos.owed1 == 0, "Not cleared");
        delete positions[tokenId];
        address o = ownerOf[tokenId];
        balanceOf[o] -= 1;
        delete ownerOf[tokenId];
        delete getApproved[tokenId];
        emit Transfer(o, address(0), tokenId);
        callLog.push(this.burn.selector);
    }
}
