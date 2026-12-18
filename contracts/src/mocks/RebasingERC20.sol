// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title RebasingERC20 — TEST ONLY. Balances are shares × index; `rebase` changes every balance.
contract RebasingERC20 {
    string public constant name = "Rebasing Token (test)";
    string public constant symbol = "REB";
    uint8 public constant decimals = 18;
    uint256 public index = 1e18;
    uint256 public totalShares;
    mapping(address => uint256) public sharesOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function totalSupply() external view returns (uint256) {
        return totalShares * index / 1e18;
    }

    function balanceOf(address a) public view returns (uint256) {
        return sharesOf[a] * index / 1e18;
    }

    function mint(address to, uint256 amount) external {
        uint256 s = amount * 1e18 / index;
        sharesOf[to] += s;
        totalShares += s;
    }

    /// @notice Multiply every balance by num/den.
    function rebase(uint256 num, uint256 den) external {
        index = index * num / den;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(allowance[from][msg.sender] >= amount, "allowance");
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) private {
        uint256 s = amount * 1e18 / index;
        require(sharesOf[from] >= s, "balance");
        sharesOf[from] -= s;
        sharesOf[to] += s;
    }
}
