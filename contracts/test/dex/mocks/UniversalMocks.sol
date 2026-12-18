// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {MockV3Router} from "./MockV3Router.sol";
import {IERC20Like} from "../../../src/economics/interfaces/IERC20Like.sol";
import {IOmegaFeeConfig} from "../../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {
    IV3SwapRouterPath,
    IV4PoolManagerSwap,
    IV4UnlockCallback,
    IOmegaSwapVenue
} from "../../../src/dex/interfaces/IUniversalVenues.sol";

/// TEST ONLY mocks for OmegaUniversalSwapAdapter. None of them is a substitute for the real venues: the fork test
/// (test/fork/UniversalSwapFork.t.sol) runs the adapter against the deployed SwapRouter02 and v4 PoolManager.

contract MockFeeConfig is IOmegaFeeConfig {
    mapping(bytes32 => uint16) public fee;

    function set(bytes32 product, uint16 bps) external {
        fee[product] = bps;
    }

    function feeBps(bytes32 product) external view returns (uint16) {
        return fee[product];
    }
}

contract MockWETH9 is MockERC20 {
    constructor() MockERC20("Mock Wrapped Ether (test)", "tWETH9", 18) {}

    function deposit() external payable {
        mint(msg.sender, msg.value);
    }

    function withdraw(uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        totalSupply -= amount;
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "eth");
    }

    receive() external payable {
        mint(msg.sender, msg.value);
    }
}

/// @notice MockV3Router plus SwapRouter02-style `exactInput` along a packed path (each hop uses the mock pools).
contract MockV3PathRouter is MockV3Router, IV3SwapRouterPath {
    function quotePath(bytes memory path, uint256 amountIn) public view returns (uint256 out) {
        out = amountIn;
        uint256 hops = (path.length - 20) / 23;
        for (uint256 i = 0; i < hops; ++i) {
            (address a, uint24 f, address b) = _hop(path, i);
            out = quoteExactInputSingle(a, b, f, out);
        }
    }

    function exactInput(ExactInputParams calldata p) external payable returns (uint256 amountOut) {
        require(msg.value == 0, "native");
        uint256 hops = (p.path.length - 20) / 23;
        require(hops >= 1 && p.path.length == 20 + 23 * hops, "path");
        (address first,,) = _hop(p.path, 0);
        (bool ok, bytes memory data) =
            first.call(abi.encodeCall(IERC20Like.transferFrom, (msg.sender, address(this), p.amountIn)));
        require(ok && (data.length == 0 || abi.decode(data, (bool))), "STF");
        amountOut = p.amountIn;
        address last;
        for (uint256 i = 0; i < hops; ++i) {
            (address a, uint24 f, address b) = _hop(p.path, i);
            uint256 o = quoteExactInputSingle(a, b, f, amountOut);
            _move(a, b, f, amountOut, o);
            amountOut = o;
            last = b;
        }
        require(amountOut >= p.amountOutMinimum, "Too little received");
        (ok, data) = last.call(abi.encodeCall(IERC20Like.transfer, (p.recipient, amountOut)));
        require(ok && (data.length == 0 || abi.decode(data, (bool))), "ST");
    }

    function _move(address a, address b, uint24 f, uint256 inAmt, uint256 outAmt) internal {
        (bytes32 k, bool inLower) = _key(a, b, f);
        Pool storage pl = pools[k];
        if (inLower) {
            pl.reserveA += inAmt;
            pl.reserveB -= outAmt;
        } else {
            pl.reserveB += inAmt;
            pl.reserveA -= outAmt;
        }
    }

    function _hop(bytes memory path, uint256 i) internal pure returns (address a, uint24 f, address b) {
        uint256 o = i * 23;
        assembly {
            let p := add(add(path, 32), o)
            a := shr(96, mload(p))
            f := shr(232, mload(add(p, 20)))
            b := shr(96, mload(add(p, 23)))
        }
    }
}

/// @notice Minimal v4 PoolManager stand-in with constant-product pools and flash accounting (unlock / swap / sync /
///         settle / take, CurrencyNotSettled at the end). Exact input only. Hooks are NOT executed.
contract MockV4SwapManager is IV4PoolManagerSwap {
    struct P {
        uint256 r0;
        uint256 r1;
        bool exists;
    }

    mapping(bytes32 => P) public pools;
    mapping(address => int256) public delta;
    address[] internal _touched;
    address public locker;
    address internal _synced;
    uint256 internal _syncedBal;
    bool internal _syncedSet;
    /// @dev Test knobs.
    bool public partialFill; // consume only half of the specified input
    bool public reenterOnSwap; // call unlockCallback of `reenterTarget` from inside swap
    address public reenterTarget;

    error ManagerLocked();
    error CurrencyNotSettled();

    function setPartialFill(bool v) external {
        partialFill = v;
    }

    function setReenter(address target) external {
        reenterOnSwap = target != address(0);
        reenterTarget = target;
    }

    function id(PoolKey memory k) public pure returns (bytes32) {
        return keccak256(abi.encode(k));
    }

    function seed(PoolKey calldata k, uint256 a0, uint256 a1) external payable {
        P storage p = pools[id(k)];
        p.exists = true;
        p.r0 += a0;
        p.r1 += a1;
    }

    function quote(PoolKey memory k, bool zeroForOne, uint256 amountIn) public view returns (uint256) {
        P storage p = pools[id(k)];
        require(p.exists, "no pool");
        (uint256 rin, uint256 rout) = zeroForOne ? (p.r0, p.r1) : (p.r1, p.r0);
        uint256 a = amountIn * (1_000_000 - k.fee) / 1_000_000;
        return rout * a / (rin + a);
    }

    function unlock(bytes calldata data) external returns (bytes memory r) {
        require(locker == address(0), "AlreadyUnlocked");
        locker = msg.sender;
        r = IV4UnlockCallback(msg.sender).unlockCallback(data);
        for (uint256 i = 0; i < _touched.length; ++i) {
            if (delta[_touched[i]] != 0) revert CurrencyNotSettled();
        }
        delete _touched;
        locker = address(0);
    }

    function swap(PoolKey calldata k, SwapParams calldata sp, bytes calldata) external returns (int256) {
        if (locker == address(0)) revert ManagerLocked();
        require(sp.amountSpecified < 0, "mock: exact input only");
        if (reenterOnSwap) {
            IV4UnlockCallback(reenterTarget).unlockCallback(abi.encode(uint256(1), bytes("")));
        }
        uint256 amountIn = uint256(-sp.amountSpecified);
        if (partialFill) amountIn /= 2;
        uint256 out = quote(k, sp.zeroForOne, amountIn);
        P storage p = pools[id(k)];
        if (sp.zeroForOne) {
            p.r0 += amountIn;
            p.r1 -= out;
        } else {
            p.r1 += amountIn;
            p.r0 -= out;
        }
        (address cin, address cout) = sp.zeroForOne ? (k.currency0, k.currency1) : (k.currency1, k.currency0);
        _acc(cin, -int256(amountIn));
        _acc(cout, int256(out));
        (int128 a0, int128 a1) =
            sp.zeroForOne ? (-int128(int256(amountIn)), int128(int256(out))) : (int128(int256(out)), -int128(int256(amountIn)));
        return int256((uint256(int256(a0)) << 128) | uint256(uint128(a1)));
    }

    function sync(address currency) external {
        _synced = currency;
        _syncedSet = true;
        _syncedBal = currency == address(0) ? 0 : IERC20Like(currency).balanceOf(address(this));
    }

    function settle() external payable returns (uint256 paid) {
        if (locker == address(0)) revert ManagerLocked();
        if (!_syncedSet || _synced == address(0)) {
            paid = msg.value;
            _acc(address(0), int256(paid));
        } else {
            require(msg.value == 0, "value");
            paid = IERC20Like(_synced).balanceOf(address(this)) - _syncedBal;
            _acc(_synced, int256(paid));
        }
        _syncedSet = false;
        _synced = address(0);
    }

    function take(address currency, address to, uint256 amount) external {
        if (locker == address(0)) revert ManagerLocked();
        _acc(currency, -int256(amount));
        if (currency == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            require(ok, "eth");
        } else {
            require(IERC20Like(currency).transfer(to, amount), "ST");
        }
    }

    function _acc(address c, int256 d) internal {
        if (delta[c] == 0) _touched.push(c);
        delta[c] += d;
    }

    receive() external payable {}
}

/// @notice A well-behaved extension venue (stands in for a launchpad bonding curve wrapper): constant product.
contract MockSwapVenue is IOmegaSwapVenue {
    mapping(address => mapping(address => uint256)) public reserve; // reserve[tokenIn][tokenOut] = reserve of tokenIn

    function seed(address a, address b, uint256 ra, uint256 rb) external {
        reserve[a][b] += ra;
        reserve[b][a] += rb;
    }

    function quote(address tokenIn, address tokenOut, uint256 amountIn) public view returns (uint256) {
        uint256 rin = reserve[tokenIn][tokenOut];
        uint256 rout = reserve[tokenOut][tokenIn];
        return rout * amountIn / (rin + amountIn);
    }

    function swapExactIn(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata)
        external
        virtual
        returns (uint256 out)
    {
        out = quote(tokenIn, tokenOut, amountIn);
        require(IERC20Like(tokenIn).transferFrom(msg.sender, address(this), amountIn), "STF");
        reserve[tokenIn][tokenOut] += amountIn;
        reserve[tokenOut][tokenIn] -= out;
        require(IERC20Like(tokenOut).transfer(msg.sender, out), "ST");
    }
}

/// @notice An extension venue that misbehaves in one selectable way.
contract MaliciousSwapVenue is MockSwapVenue {
    enum Mode {
        Honest,
        PullLess,
        PullMore,
        SendNothing,
        SendElsewhere,
        Reenter,
        PullNothing
    }

    Mode public mode;
    address public reenterTarget;
    bytes public reenterData;
    bool public reentrySucceeded;
    address public sink = address(0xBEEF);

    function setMode(Mode m) external {
        mode = m;
    }

    function setReentry(address target, bytes calldata data) external {
        reenterTarget = target;
        reenterData = data;
    }

    function swapExactIn(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata)
        external
        override
        returns (uint256 out)
    {
        if (mode == Mode.Reenter) {
            (bool ok,) = reenterTarget.call(reenterData);
            reentrySucceeded = ok;
        }
        out = quote(tokenIn, tokenOut, amountIn);
        uint256 pull = mode == Mode.PullLess ? amountIn / 2 : mode == Mode.PullMore ? amountIn + 1 : amountIn;
        if (mode != Mode.PullNothing) {
            require(IERC20Like(tokenIn).transferFrom(msg.sender, address(this), pull), "STF");
        }
        if (mode == Mode.SendNothing) return out;
        address to = mode == Mode.SendElsewhere ? sink : msg.sender;
        require(IERC20Like(tokenOut).transfer(to, out), "ST");
    }
}

/// @notice Honeypot-style token: anyone can receive it, but transfers FROM a non-exempt holder revert (cannot sell).
contract HoneypotERC20 is MockERC20 {
    mapping(address => bool) public exempt;

    constructor() MockERC20("Honeypot (test)", "HONEY", 18) {}

    function setExempt(address a, bool v) external {
        exempt[a] = v;
    }

    function _transfer(address from, address to, uint256 amount) internal override {
        require(exempt[from], "HONEYPOT: sell disabled");
        super._transfer(from, to, amount);
    }
}

/// @notice Uniswap v2 pair stand-in: getReserves / swap with the standard 0.30% K check / reserves synced to balances.
contract MockV2Pair {
    address public token0;
    address public token1;
    uint112 internal r0;
    uint112 internal r1;

    constructor(address a, address b) {
        (token0, token1) = a < b ? (a, b) : (b, a);
    }

    function getReserves() external view returns (uint112, uint112, uint32) {
        return (r0, r1, 0);
    }

    function sync() public {
        r0 = uint112(IERC20Like(token0).balanceOf(address(this)));
        r1 = uint112(IERC20Like(token1).balanceOf(address(this)));
    }

    function swap(uint256 out0, uint256 out1, address to, bytes calldata) external {
        require(out0 > 0 || out1 > 0, "INSUFFICIENT_OUTPUT_AMOUNT");
        require(out0 < r0 && out1 < r1, "INSUFFICIENT_LIQUIDITY");
        if (out0 > 0) require(IERC20Like(token0).transfer(to, out0), "T0");
        if (out1 > 0) require(IERC20Like(token1).transfer(to, out1), "T1");
        uint256 b0 = IERC20Like(token0).balanceOf(address(this));
        uint256 b1 = IERC20Like(token1).balanceOf(address(this));
        uint256 in0 = b0 > r0 - out0 ? b0 - (r0 - out0) : 0;
        uint256 in1 = b1 > r1 - out1 ? b1 - (r1 - out1) : 0;
        require(in0 > 0 || in1 > 0, "INSUFFICIENT_INPUT_AMOUNT");
        require((b0 * 1000 - in0 * 3) * (b1 * 1000 - in1 * 3) >= uint256(r0) * r1 * 1_000_000, "K");
        sync();
    }
}

contract MockV2Factory {
    mapping(address => mapping(address => address)) public getPair;

    function createPair(address a, address b) external returns (address p) {
        p = address(new MockV2Pair(a, b));
        getPair[a][b] = p;
        getPair[b][a] = p;
    }
}
