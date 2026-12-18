// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {
    IV3SwapRouterPath,
    IV4PoolManagerSwap,
    IV4UnlockCallback,
    IWETH9Minimal
} from "../interfaces/IUniversalVenues.sol";

interface IERC20Probe {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
}

/// @title OmegaTokenRiskProbe — READ-ONLY SIMULATION LENS. NEVER DEPLOYED.
/// @notice Its runtime bytecode is placed at a synthetic address with an `eth_call` state override (code + ETH
///         balance), and the call result is read. Nothing is signed or sent; the chain state is not changed.
///         It answers: "if someone bought a small amount of this token and sold it right back, what would happen?"
///         - buy:   ETH -> WETH -> (Uniswap v3 path via SwapRouter02 | v4 hookless pool) -> token, measuring the token
///                  that ARRIVED versus what the venue reported (difference = transfer tax on buys);
///         - move:  a wallet-to-wallet transfer of part of it (some honeypots block those);
///         - sell:  token -> WETH back through the reverse route (a revert here = "could not sell it in a test").
///         No storage, no owner, no constructor state (immutables would not exist under a code override).
contract OmegaTokenRiskProbe is IV4UnlockCallback {
    struct Result {
        bool buyOk;
        uint256 reportedBuy; // what the venue said it sent
        uint256 bought; // what actually arrived
        bool transferOk;
        uint256 transferSent;
        uint256 transferReceived;
        bool sellOk;
        uint256 soldFor; // WETH back from the sell
        bytes buyError;
        bytes sellError;
    }

    address internal constant PEER = address(0x00000000000000000000000000000000000feE11);
    uint160 internal constant MIN_P1 = 4295128740;
    uint160 internal constant MAX_M1 = 1461446703485210103287273052203988822378723970341;

    error ProbeOnlySelf();

    /// @notice v3 round trip. `buyPath` must start with WETH and end with the token; `sellPath` the reverse.
    function probeV3(address weth, address router, address token, bytes calldata buyPath, bytes calldata sellPath, uint256 ethIn)
        external
        returns (Result memory r)
    {
        IWETH9Minimal(weth).deposit{value: ethIn}();
        IERC20Probe(weth).approve(router, ethIn);
        uint256 t0 = IERC20Probe(token).balanceOf(address(this));
        try IV3SwapRouterPath(router).exactInput(IV3SwapRouterPath.ExactInputParams(buyPath, address(this), ethIn, 0)) returns (
            uint256 out
        ) {
            r.buyOk = true;
            r.reportedBuy = out;
        } catch (bytes memory e) {
            r.buyError = e;
            return r;
        }
        r.bought = IERC20Probe(token).balanceOf(address(this)) - t0;
        _transferTest(token, r);
        uint256 have = IERC20Probe(token).balanceOf(address(this));
        if (have == 0) return r;
        uint256 w0 = IERC20Probe(weth).balanceOf(address(this));
        try IERC20Probe(token).approve(router, have) returns (bool) {} catch (bytes memory e) {
            r.sellError = e;
            return r;
        }
        try IV3SwapRouterPath(router).exactInput(IV3SwapRouterPath.ExactInputParams(sellPath, address(this), have, 0)) returns (
            uint256
        ) {
            r.sellOk = true;
            r.soldFor = IERC20Probe(weth).balanceOf(address(this)) - w0;
        } catch (bytes memory e) {
            r.sellError = e;
        }
    }

    /// @notice v4 round trip through one hookless pool whose currency0 is native ETH (address(0)) and currency1 the token.
    function probeV4Native(address pm, IV4PoolManagerSwap.PoolKey calldata key, uint256 ethIn) external returns (Result memory r) {
        address token = key.currency1;
        uint256 t0 = IERC20Probe(token).balanceOf(address(this));
        try IV4PoolManagerSwap(pm).unlock(abi.encode(key, true, ethIn)) returns (bytes memory ret) {
            r.buyOk = true;
            r.reportedBuy = abi.decode(ret, (uint256));
        } catch (bytes memory e) {
            r.buyError = e;
            return r;
        }
        r.bought = IERC20Probe(token).balanceOf(address(this)) - t0;
        _transferTest(token, r);
        uint256 have = IERC20Probe(token).balanceOf(address(this));
        if (have == 0) return r;
        uint256 e0 = address(this).balance;
        try IV4PoolManagerSwap(pm).unlock(abi.encode(key, false, have)) returns (bytes memory) {
            r.sellOk = true;
            r.soldFor = address(this).balance - e0;
        } catch (bytes memory e) {
            r.sellError = e;
        }
    }

    function unlockCallback(bytes calldata raw) external returns (bytes memory) {
        (IV4PoolManagerSwap.PoolKey memory key, bool buy, uint256 amount) =
            abi.decode(raw, (IV4PoolManagerSwap.PoolKey, bool, uint256));
        IV4PoolManagerSwap pm = IV4PoolManagerSwap(msg.sender);
        int256 d = pm.swap(
            key, IV4PoolManagerSwap.SwapParams(buy, -int256(amount), buy ? MIN_P1 : MAX_M1), ""
        );
        int128 a0 = int128(d >> 128);
        int128 a1 = int128(d);
        uint256 paid = uint256(uint128(-(buy ? a0 : a1)));
        uint256 got = uint256(uint128(buy ? a1 : a0));
        if (buy) {
            pm.settle{value: paid}();
            pm.take(key.currency1, address(this), got);
        } else {
            pm.sync(key.currency1);
            IERC20Probe(key.currency1).transfer(address(pm), paid);
            pm.settle();
            pm.take(address(0), address(this), got);
        }
        return abi.encode(got);
    }

    function _transferTest(address token, Result memory r) private {
        uint256 amt = r.bought / 10;
        if (amt == 0) return;
        uint256 p0 = IERC20Probe(token).balanceOf(PEER);
        try IERC20Probe(token).transfer(PEER, amt) returns (bool ok) {
            r.transferOk = ok;
            r.transferSent = amt;
            r.transferReceived = IERC20Probe(token).balanceOf(PEER) - p0;
        } catch {}
    }

    receive() external payable {}
}
