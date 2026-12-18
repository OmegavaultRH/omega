// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// TEST-ONLY mocks for the privacy pool tests. Never deploy.

import {IFeeSink} from "../../src/privacy/interfaces/IFeeSink.sol";
import {IPoolPQVerifier} from "../../src/privacy/interfaces/IPoolPQVerifier.sol";

contract MockERC20 {
    string public name = "Mock";
    string public symbol = "MOCK";
    uint8 public decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) public virtual returns (bool) {
        _move(msg.sender, to, a);
        return true;
    }

    function transferFrom(address f, address to, uint256 a) public virtual returns (bool) {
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

/// Takes a 1 % fee on every transfer.
contract FeeOnTransferToken is MockERC20 {
    function _move(address f, address to, uint256 a) internal override {
        require(balanceOf[f] >= a, "balance");
        uint256 fee = a / 100;
        balanceOf[f] -= a;
        balanceOf[to] += a - fee;
        balanceOf[address(0xdead)] += fee;
    }
}

/// Calls back into a target during transfer / transferFrom and records whether the reentrant call succeeded.
contract ReentrantToken is MockERC20 {
    address public target;
    bytes public payload;
    bool public attempted;
    bool public reentered;
    bytes public lastRevert;

    function arm(address t, bytes calldata p) external {
        target = t;
        payload = p;
    }

    function _move(address f, address to, uint256 a) internal override {
        super._move(f, to, a);
        if (target != address(0) && !attempted) {
            attempted = true;
            (bool ok, bytes memory ret) = target.call(payload);
            reentered = ok;
            lastRevert = ret;
        }
    }
}

/// Native recipient that tries to re-enter the pool on receive.
contract ReentrantRecipient {
    address public target;
    bytes public payload;
    bool public attempted;
    bool public reentered;
    bytes public lastRevert;

    function arm(address t, bytes calldata p) external {
        target = t;
        payload = p;
    }

    receive() external payable {
        if (target != address(0) && !attempted) {
            attempted = true;
            (bool ok, bytes memory ret) = target.call(payload);
            reentered = ok;
            lastRevert = ret;
        }
    }
}

/// TEST-ONLY governed fee config: OmegaFeeConfig.feeBps(product) with one value for every product (default 50 bps).
contract MockGovernedFeeConfig {
    uint16 public bps;

    constructor(uint16 b) {
        bps = b;
    }

    function setBps(uint16 b) external {
        bps = b;
    }

    function feeBps(bytes32) external view returns (uint16) {
        return bps;
    }
}

contract MockFeeSink is IFeeSink {
    uint256 public calls;
    address public lastAsset;
    uint256 public lastAmount;
    uint256 public totalNative;

    function receivePoolFees(address asset, uint256 amount) external payable {
        calls++;
        lastAsset = asset;
        lastAmount = amount;
        totalNative += msg.value;
    }
}

/// TEST-ONLY stand-in for the ML-DSA Stylus verifier. NOT a signature scheme: a "signature" is
/// keccak256(abi.encode(publicKey, message)). It only lets tests exercise the binding logic of the pool.
contract TestOnlyMockPQVerifier is IPoolPQVerifier {
    function verify(bytes calldata publicKey, bytes calldata message, bytes calldata signature)
        external
        pure
        returns (bool)
    {
        return signature.length == 32 && bytes32(signature) == keccak256(abi.encode(publicKey, message));
    }

    function sign(bytes memory publicKey, bytes memory message) external pure returns (bytes memory) {
        return abi.encodePacked(keccak256(abi.encode(publicKey, message)));
    }
}

/// TEST-ONLY: accepts every proof. Used by the registry tests to exercise the pool's withdrawal checks on
/// registry-created pools (whose CREATE2 addresses differ from the fixture addresses the real proofs bind to).
/// Proof soundness is covered by the fixture tests with the real verifier. Never deploy.
contract TestOnlyAcceptAllWithdrawVerifier {
    function verifyProof(uint256[24] calldata, uint256[6] calldata)
        external
        pure
        returns (bool)
    {
        return true;
    }
}

/// TEST-ONLY: accepts every proof of the PQ-bound circuit (7 public signals). Same purpose as
/// TestOnlyAcceptAllWithdrawVerifier, for registry-created QuantumAuthPrivacyPools. The ML-DSA spend
/// authorization is still checked (TestOnlyMockPQVerifier binds key + message). Never deploy.
contract TestOnlyAcceptAllWithdrawPQVerifier {
    function verifyProof(uint256[24] calldata, uint256[7] calldata)
        external
        pure
        returns (bool)
    {
        return true;
    }
}
