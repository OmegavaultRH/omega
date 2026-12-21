// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {OmegaAgentWalletV2} from "../../src/agents/OmegaAgentWalletV2.sol";

/// Across SpokePool deposit entry points with the live selectors (packages/chain/src/across.ts): depositV3 (0x7b939232,
/// addresses) and deposit (0xad5425c6, bytes32 addresses). Decoded by hand (twelve arguments do not fit the stack).
/// Pulls the input token (or takes msg.value for native) and records who gets the output and who gets the refund.
contract MockSpokePool {
    bytes4 public constant DEPOSIT_V3 = 0x7b939232;
    bytes4 public constant DEPOSIT = 0xad5425c6;
    address public lastDepositor;
    address public lastRecipient;
    uint256 public deposits;

    receive() external payable {
        revert("no plain ETH");
    }

    fallback() external payable {
        require(msg.sig == DEPOSIT_V3 || msg.sig == DEPOSIT, "selector");
        address token = address(uint160(uint256(bytes32(msg.data[68:100]))));
        uint256 amount = uint256(bytes32(msg.data[132:164]));
        if (msg.value == 0) require(MockERC20(token).transferFrom(msg.sender, address(this), amount), "pull");
        else require(msg.value == amount, "value");
        lastDepositor = address(uint160(uint256(bytes32(msg.data[4:36]))));
        lastRecipient = address(uint160(uint256(bytes32(msg.data[36:68]))));
        ++deposits;
    }
}

/// PrivacyPoolBase.deposit(asset, value, precommitment): native (asset 0, msg.value) or ERC-20 (pulls value).
contract MockPrivacyPool {
    address public immutable ASSET;
    mapping(uint256 => bool) public used;
    mapping(uint256 => address) public depositorOf;

    constructor(address asset) {
        ASSET = asset;
    }

    function deposit(address asset, uint256 value, uint256 precommitment) external payable returns (uint256) {
        require(asset == ASSET, "asset");
        require(!used[precommitment], "reused");
        used[precommitment] = true;
        depositorOf[precommitment] = msg.sender;
        if (asset == address(0)) require(msg.value == value, "value");
        else require(MockERC20(asset).transferFrom(msg.sender, address(this), value), "pull");
        return uint256(keccak256(abi.encode(precommitment, value)));
    }
}

/// A target that re-enters the wallet or pulls with a leftover allowance.
contract MaliciousTargetV2 {
    OmegaAgentWalletV2 public w;
    uint8 public mode;

    function set(OmegaAgentWalletV2 w_, uint8 m) external {
        w = w_;
        mode = m;
    }

    /// mode 1: re-enter execute; 2: withdraw; 3: setCap; 4: send the ETH back; 5: pull tokens; 6: re-enter
    /// approveProposal.
    function poke(address token, uint256 amount) external payable {
        if (mode == 1) {
            w.execute(_noop());
        } else if (mode == 2) {
            w.withdraw(address(0), address(this), 1);
        } else if (mode == 3) {
            w.setCap(address(0), type(uint128).max, type(uint128).max, 1 days);
        } else if (mode == 4) {
            (bool ok,) = address(w).call{value: msg.value}("");
            require(ok);
        } else if (mode == 5) {
            MockERC20(token).transferFrom(address(w), address(this), amount);
        } else if (mode == 6) {
            w.approveProposal(bytes32(amount), _noop());
        }
    }

    function _noop() internal view returns (OmegaAgentWalletV2.Call[] memory c) {
        c = new OmegaAgentWalletV2.Call[](1);
        c[0] = OmegaAgentWalletV2.Call(address(this), 0, abi.encodeCall(this.noop, ()));
    }

    function noop() external {}

    receive() external payable {}
}

/// A contract owner (stands in for a Safe or an Omega vault: any contract that can make plain calls).
contract ContractOwner {
    address public immutable admin;
    bool public open;

    constructor() {
        admin = msg.sender;
    }

    /// open: anyone may make it call (used to test that the wallet's lock stops an owner call from inside a batch).
    function setOpen(bool o) external {
        require(msg.sender == admin, "admin");
        open = o;
    }

    function call(address target, uint256 value, bytes calldata data) external returns (bytes memory) {
        require(open || msg.sender == admin, "admin");
        (bool ok, bytes memory ret) = target.call{value: value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }

    receive() external payable {}
}
