// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPQVerifier} from "../../../src/vault/IPQVerifier.sol";

/// @notice TEST ONLY. Arbitrum-style aeWETH: `withdrawTo(account, amount)` burns the CALLER's WETH and sends ETH to
///         `account`. No approval is involved, so it is a transfer of vault-held WETH (same as `transfer`).
contract AeWethLike_TESTONLY {
    mapping(address => uint256) public balanceOf;

    function depositTo(address to) external payable {
        balanceOf[to] += msg.value;
    }

    function withdrawTo(address account, uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        (bool ok,) = account.call{value: amount}("");
        require(ok, "eth");
    }
}

/// @notice TEST ONLY. Arbitrum L2GatewayRouter-style `outboundTransfer`: the gateway burns the CALLER's bridged token
///         (bridgeBurn, no approval) and queues an L2->L1 message paying `to` on L1.
contract GatewayLike_TESTONLY {
    mapping(address => uint256) public l2Balance;
    mapping(address => uint256) public l1Credit;

    function mint(address to, uint256 a) external {
        l2Balance[to] += a;
    }

    function outboundTransfer(address, address to, uint256 amount, bytes calldata) external payable returns (bytes memory) {
        l2Balance[msg.sender] -= amount;
        l1Credit[to] += amount;
        return "";
    }
}

/// @notice TEST ONLY. Minimal ERC-6909 (the Uniswap v4 PoolManager claim-token standard).
contract ERC6909Like_TESTONLY {
    mapping(address => mapping(uint256 => uint256)) public balanceOf;
    mapping(address => mapping(address => bool)) public isOperator;
    mapping(address => mapping(address => mapping(uint256 => uint256))) public allowance;

    function mint(address to, uint256 id, uint256 a) external {
        balanceOf[to][id] += a;
    }

    function setOperator(address op, bool ok) external returns (bool) {
        isOperator[msg.sender][op] = ok;
        return true;
    }

    function approve(address s, uint256 id, uint256 a) external returns (bool) {
        allowance[msg.sender][s][id] = a;
        return true;
    }

    function transfer(address to, uint256 id, uint256 a) external returns (bool) {
        balanceOf[msg.sender][id] -= a;
        balanceOf[to][id] += a;
        return true;
    }

    function transferFrom(address f, address to, uint256 id, uint256 a) external returns (bool) {
        if (msg.sender != f && !isOperator[f][msg.sender]) allowance[f][msg.sender][id] -= a;
        balanceOf[f][id] -= a;
        balanceOf[to][id] += a;
        return true;
    }
}

/// @notice TEST ONLY. ERC-20 that ALSO reports ERC-721 via ERC-165 and behaves like an ERC-20 for approve/allowance.
///         Only the ERC-165 probe in OmegaVault.approve refuses it, so it isolates that probe for the gas test.
contract Erc165Says721_TESTONLY {
    mapping(address => mapping(address => uint256)) public allowance;

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x80ac58cd || id == 0x01ffc9a7;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }
}

/// @notice TEST ONLY. Wraps a verifier and burns `burn` gas first, to model the real ML-DSA-65 cost (~7.2M gas)
///         that runs AFTER the ERC-165 probe in OmegaVault.approve.
contract GasBurningVerifier_TESTONLY is IPQVerifier {
    IPQVerifier public immutable inner;
    uint256 public immutable burn;

    constructor(IPQVerifier inner_, uint256 burn_) {
        inner = inner_;
        burn = burn_;
    }

    function verify(bytes calldata pk, bytes calldata m, bytes calldata s) external view returns (bool) {
        uint256 stop = gasleft() - burn;
        while (gasleft() > stop) {}
        return inner.verify(pk, m, s);
    }
}
