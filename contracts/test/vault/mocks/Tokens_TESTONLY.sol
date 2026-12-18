// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice TEST ONLY tokens for vault tests.
contract TestToken {
    string public name = "Test";
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
        totalSupply += a;
    }

    function approve(address s, uint256 a) external virtual returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) external virtual returns (bool) {
        _move(msg.sender, to, a);
        return true;
    }

    function transferFrom(address f, address to, uint256 a) external virtual returns (bool) {
        uint256 al = allowance[f][msg.sender];
        require(al >= a, "allowance");
        if (al != type(uint256).max) allowance[f][msg.sender] = al - a;
        _move(f, to, a);
        return true;
    }

    function _move(address f, address to, uint256 a) internal virtual {
        require(balanceOf[f] >= a, "balance");
        balanceOf[f] -= a;
        balanceOf[to] += a;
    }
}

/// @notice Returns false instead of reverting on transfer.
contract FalseReturnToken is TestToken {
    function transfer(address, uint256) external pure override returns (bool) {
        return false;
    }
}

/// @notice USDT-style: no return value; refuses non-zero -> non-zero approve.
contract NoReturnToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
    }

    function transfer(address to, uint256 a) external {
        require(balanceOf[msg.sender] >= a);
        balanceOf[msg.sender] -= a;
        balanceOf[to] += a;
    }

    function transferFrom(address f, address to, uint256 a) external {
        require(allowance[f][msg.sender] >= a && balanceOf[f] >= a);
        allowance[f][msg.sender] -= a;
        balanceOf[f] -= a;
        balanceOf[to] += a;
    }

    function approve(address s, uint256 a) external {
        require(a == 0 || allowance[msg.sender][s] == 0, "usdt-approve");
        allowance[msg.sender][s] = a;
    }
}

/// @notice Burns 1% on every transfer.
contract FeeOnTransferToken is TestToken {
    function _move(address f, address to, uint256 a) internal override {
        require(balanceOf[f] >= a, "balance");
        uint256 fee = a / 100;
        balanceOf[f] -= a;
        balanceOf[to] += a - fee;
        totalSupply -= fee;
    }
}

/// @notice Calls back into an arbitrary target during transfer (reentrancy probe).
contract ReentrantToken is TestToken {
    address public hookTarget;
    bytes public hookData;
    bool public hookAttempted;
    bool public hookSucceeded;
    bytes public hookRevertData;

    function setHook(address t, bytes calldata d) external {
        hookTarget = t;
        hookData = d;
    }

    function _move(address f, address to, uint256 a) internal override {
        super._move(f, to, a);
        if (hookTarget != address(0) && !hookAttempted) {
            hookAttempted = true;
            (bool ok, bytes memory r) = hookTarget.call(hookData);
            hookSucceeded = ok;
            hookRevertData = r;
        }
    }
}
