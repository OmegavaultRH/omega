// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// TEST-ONLY mocks for shielded actions. Never deploy.

import {IShieldedAction} from "../../../src/privacy/interfaces/IShieldedAction.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";

/// Stand-in for PrivacyPoolRegistry.isRegistered (the real registry is covered by PrivacyPoolRegistry.t.sol).
contract MockPoolRegistry {
    mapping(address => bool) public isRegistered;

    function set(address pool, bool on) external {
        isRegistered[pool] = on;
    }
}

/// Always reverts in the callback.
contract RevertingAdapter is IShieldedAction {
    error AdapterSaysNo();

    receive() external payable {}

    function onShieldedWithdraw(address, uint256, bytes calldata) external pure returns (bytes4) {
        revert AdapterSaysNo();
    }
}

/// Returns a wrong magic value.
contract WrongMagicAdapter is IShieldedAction {
    receive() external payable {}

    function onShieldedWithdraw(address, uint256, bytes calldata) external pure returns (bytes4) {
        return 0x12345678;
    }
}

/// Tries every pool entry point from inside the callback, records the outcomes, then succeeds.
contract ReenteringAdapter is IShieldedAction {
    address public pool;
    bytes[] internal payloads;
    bool[] public okResults;
    bytes[] internal revertData;

    function arm(address p, bytes[] calldata ps) external {
        pool = p;
        delete payloads;
        for (uint256 i = 0; i < ps.length; i++) payloads.push(ps[i]);
    }

    receive() external payable {}

    function onShieldedWithdraw(address, uint256, bytes calldata) external returns (bytes4) {
        for (uint256 i = 0; i < payloads.length; i++) {
            (bool ok, bytes memory ret) = pool.call(payloads[i]);
            okResults.push(ok);
            revertData.push(ret);
        }
        return IShieldedAction.onShieldedWithdraw.selector;
    }

    function revertAt(uint256 i) external view returns (bytes memory) {
        return revertData[i];
    }

    function results() external view returns (bool[] memory) {
        return okResults;
    }
}

/// Minimal WETH9: deposit / withdraw / ERC-20.
contract MockWETH9 is MockERC20 {
    constructor() MockERC20("Wrapped Ether (test)", "tWETH9", 18) {}

    function deposit() external payable {
        _mintTo(msg.sender, msg.value);
    }

    function withdraw(uint256 amount) external {
        _burnFrom(msg.sender, amount);
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "eth");
    }

    function _mintTo(address to, uint256 amount) internal {
        mint(to, amount);
    }

    function _burnFrom(address from, uint256 amount) internal {
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount;
        totalSupply -= amount;
    }

    receive() external payable {
        _mintTo(msg.sender, msg.value);
    }
}

/// ArbSys(0x64) stand-in: records withdrawEth calls and keeps the ETH (as the real precompile burns it).
contract MockArbSys {
    struct Call {
        address destination;
        uint256 value;
    }

    Call[] public calls;

    function withdrawEth(address destination) external payable returns (uint256) {
        calls.push(Call(destination, msg.value));
        return calls.length;
    }

    function count() external view returns (uint256) {
        return calls.length;
    }
}

/// L2 gateway stand-in: pulls the L2 token from the sender (custom-gateway style) and records the L1 leg.
contract MockL2Gateway {
    uint256 public shortfall; // pull this much LESS than asked (to test the adapter's exact-amount check)
    address public lastTo;
    uint256 public lastAmount;

    function setShortfall(uint256 s) external {
        shortfall = s;
    }

    function pull(address token, address from, uint256 amount, address to) external {
        MockERC20(token).transferFrom(from, address(this), amount - shortfall);
        lastTo = to;
        lastAmount = amount - shortfall;
    }
}

contract MockL2GatewayRouter {
    mapping(address l1 => address l2) public l2Of;
    MockL2Gateway public immutable gateway = new MockL2Gateway();

    function setRoute(address l1, address l2) external {
        l2Of[l1] = l2;
    }

    function calculateL2TokenAddress(address l1Token) external view returns (address) {
        return l2Of[l1Token];
    }

    function getGateway(address) external view returns (address) {
        return address(gateway);
    }

    function outboundTransfer(address l1Token, address to, uint256 amount, bytes calldata data)
        external
        payable
        returns (bytes memory)
    {
        require(data.length == 0, "EXTRA_DATA_DISABLED");
        address l2 = l2Of[l1Token];
        require(l2 != address(0), "NO_ROUTE");
        gateway.pull(l2, msg.sender, amount, to);
        return "";
    }
}

/// ERC-5564 announcer stand-in with the singleton's event.
contract MockAnnouncer {
    event Announcement(
        uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata
    );

    function announce(uint256 schemeId, address stealthAddress, bytes memory ephemeralPubKey, bytes memory metadata)
        external
    {
        emit Announcement(schemeId, stealthAddress, msg.sender, ephemeralPubKey, metadata);
    }
}
