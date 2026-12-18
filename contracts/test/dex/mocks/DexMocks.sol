// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// TEST ONLY mocks for PoolRegistry and the protected-LP hook.

contract MockV3Pool {
    address public token0;
    address public token1;
    uint24 public fee;

    constructor(address a, address b, uint24 f) {
        (token0, token1) = a < b ? (a, b) : (b, a);
        fee = f;
    }
}

contract MockV3Factory {
    mapping(address => mapping(address => mapping(uint24 => address))) public getPool;

    function createPool(address a, address b, uint24 f) external returns (address pool) {
        pool = address(new MockV3Pool(a, b, f));
        getPool[a][b][f] = pool;
        getPool[b][a][f] = pool;
    }
}

contract MockStateView {
    mapping(bytes32 => uint160) public price;

    function setPrice(bytes32 poolId, uint160 sqrtPriceX96) external {
        price[poolId] = sqrtPriceX96;
    }

    function getSlot0(bytes32 poolId) external view returns (uint160, int24, uint24, uint24) {
        return (price[poolId], 0, 0, 0);
    }
}

contract MockVaultRegistry {
    mapping(address => bool) public isVault;

    function set(address a, bool v) external {
        isVault[a] = v;
    }
}
