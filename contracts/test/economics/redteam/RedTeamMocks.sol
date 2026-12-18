// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MockERC20} from "../../../src/mocks/MockERC20.sol";

/// TEST ONLY. A "misbehaving standard token": starts as a plain ERC-20 (so it can be listed as
/// StandardERC20) and can later switch on a transfer fee, a global pause, a per-address blocklist,
/// or "return false" without reverting — the classic USDT/USDC-style failure modes.
contract EvilToken is MockERC20 {
    uint256 public feeBps;
    bool public paused;
    bool public returnFalse;
    mapping(address => bool) public blocked;

    constructor() MockERC20("Evil token (test)", "EVIL", 18) {}

    function setFeeBps(uint256 b) external {
        feeBps = b;
    }

    function setPaused(bool p) external {
        paused = p;
    }

    function setReturnFalse(bool f) external {
        returnFalse = f;
    }

    function setBlocked(address a, bool b) external {
        blocked[a] = b;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        if (returnFalse) return false;
        _transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        if (returnFalse) return false;
        return super.transferFrom(from, to, amount);
    }

    function _transfer(address from, address to, uint256 amount) internal override {
        require(!paused, "paused");
        require(!blocked[from] && !blocked[to], "blocked");
        uint256 fee = amount * feeBps / 10_000;
        super._transfer(from, to, amount);
        if (fee > 0) super._transfer(to, address(0xFEE), fee);
    }
}

interface IHookReceiver {
    function onTokenHook(address from, address to, uint256 amount) external;
}

/// TEST ONLY. ERC-777-style token: before moving balances it calls `hook.onTokenHook` (if set),
/// letting the test run arbitrary re-entrant logic in the middle of any economics transfer. Unlike
/// ReentrantERC20 the callback reverts bubble up, so a successful hook is observable.
contract HookToken is MockERC20 {
    address public hook;
    bool internal _inHook;

    constructor() MockERC20("Hook token (test)", "HOOK", 18) {}

    function setHook(address h) external {
        hook = h;
    }

    function _transfer(address from, address to, uint256 amount) internal override {
        if (hook != address(0) && !_inHook) {
            _inHook = true;
            IHookReceiver(hook).onTokenHook(from, to, amount);
            _inHook = false;
        }
        super._transfer(from, to, amount);
    }
}

/// TEST ONLY. Constant-product pool + IMarketAdapter, used to show sandwich economics.
contract AmmAdapter {
    MockERC20 public immutable tokenIn;
    MockERC20 public immutable lock;
    uint256 public reserveIn;
    uint256 public reserveOut;

    constructor(MockERC20 tokenIn_, MockERC20 lock_, uint256 rIn, uint256 rOut) {
        tokenIn = tokenIn_;
        lock = lock_;
        reserveIn = rIn;
        reserveOut = rOut;
        tokenIn_.mint(address(this), rIn);
        lock_.mint(address(this), rOut);
    }

    function _out(uint256 amtIn, uint256 rIn, uint256 rOut) internal pure returns (uint256) {
        return amtIn * rOut / (rIn + amtIn);
    }

    function quoteExactIn(address a, address, uint256 amountIn) external view returns (uint256) {
        return a == address(tokenIn) ? _out(amountIn, reserveIn, reserveOut) : _out(amountIn, reserveOut, reserveIn);
    }

    /// Generic swap used by both the executor (tokenIn → LOCK) and the attacker (either direction).
    function swapExactIn(address a, address, uint256 amountIn, uint256 minOut, address recipient, uint256)
        external
        payable
        returns (uint256 out)
    {
        if (a == address(tokenIn)) {
            out = _out(amountIn, reserveIn, reserveOut);
            require(out >= minOut, "slippage");
            tokenIn.transferFrom(msg.sender, address(this), amountIn);
            reserveIn += amountIn;
            reserveOut -= out;
            lock.transfer(recipient, out);
        } else {
            out = _out(amountIn, reserveOut, reserveIn);
            require(out >= minOut, "slippage");
            lock.transferFrom(msg.sender, address(this), amountIn);
            reserveOut += amountIn;
            reserveIn -= out;
            tokenIn.transfer(recipient, out);
        }
    }
}

/// TEST ONLY. A malicious allowlisted adapter: reports a healthy quote, takes the whole input,
/// delivers exactly `minOut` (1 wei is enough when the keeper sets quotedOut = 1) and forwards the
/// input to `thief`.
contract ThiefAdapter {
    MockERC20 public immutable lock;
    address public immutable thief;

    constructor(MockERC20 lock_, address thief_) {
        lock = lock_;
        thief = thief_;
    }

    function quoteExactIn(address, address, uint256) external pure returns (uint256) {
        return type(uint128).max; // looks perfectly liquid
    }

    function swapExactIn(address assetIn, address, uint256 amountIn, uint256 minOut, address recipient, uint256)
        external
        payable
        returns (uint256)
    {
        MockERC20(assetIn).transferFrom(msg.sender, thief, amountIn);
        lock.mint(recipient, minOut);
        return minOut;
    }
}

/// TEST ONLY. Allowlisted adapter that reverts with an enormous payload (returndata gas bomb).
contract ReturnBombAdapter {
    uint256 public immutable size;

    constructor(uint256 size_) {
        size = size_;
    }

    function quoteExactIn(address, address, uint256 amountIn) external pure returns (uint256) {
        return amountIn * 2;
    }

    function swapExactIn(address, address, uint256, uint256, address, uint256) external payable returns (uint256) {
        uint256 n = size;
        assembly {
            revert(0, n)
        }
    }
}

/// TEST ONLY. A "locker" whose locks() is NOT actually view: it tries to write storage. If the
/// eligibility adapter ever called it with a state-changing CALL, the write would succeed; because the
/// adapter's interface is `view` (STATICCALL), any write reverts.
contract WritingLocker {
    uint256 public writes;

    function locks(uint256) external returns (address, address, uint256, uint256, bool) {
        writes++;
        return (address(1), address(2), 1, type(uint256).max, false);
    }

    function locksByOwner(address) external returns (uint256[] memory r) {
        writes++;
        r = new uint256[](1);
    }

    function locksByToken(address) external pure returns (uint256[] memory r) {
        r = new uint256[](0);
    }

    function nextLockId() external pure returns (uint256) {
        return 1;
    }
}

/// TEST ONLY. $LOCK whose burn() reduces totalSupply by `amount` but takes the tokens from a third
/// party instead of the caller (supply delta right, balance delta wrong).
contract WrongHolderBurnLOCK is MockERC20 {
    address public victim;

    constructor(address victim_) MockERC20("Wrong-holder burn LOCK (test)", "wLOCK", 18) {
        victim = victim_;
    }

    function burn(uint256 amount) external {
        _burn(victim, amount);
    }
}

/// TEST ONLY. $LOCK whose burn() burns from the caller AND mints the same amount elsewhere
/// (balance delta right, supply delta zero).
contract ReMintBurnLOCK is MockERC20 {
    constructor() MockERC20("Re-mint burn LOCK (test)", "rLOCK", 18) {}

    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
        mint(address(0xB0B), amount);
    }
}
