// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MockERC20} from "../../src/mocks/MockERC20.sol";

/// TEST ONLY stand-ins for the third-party contracts the fee wrappers call. Each records what it was asked and pulls
/// or keeps funds the way the real contract does, so the tests can check who ends up as beneficiary.

contract MockWrappedNative is MockERC20 {
    constructor() MockERC20("Wrapped Ether (test)", "tWETH9", 18) {}

    function deposit() external payable {
        mint(msg.sender, msg.value);
    }

    function withdraw(uint256 a) external {
        _burn(msg.sender, a);
        (bool ok,) = msg.sender.call{value: a}("");
        require(ok, "eth");
    }
}

/// Across SpokePool: depositV3 pulls `inputAmount` from msg.sender (or takes msg.value for native) and records the
/// depositor (the refund address) given by the caller.
contract MockSpokePool {
    address public immutable wrappedNativeToken;
    uint256 public shortPull; // pull this much less than asked (leftover test)

    struct Dep {
        address depositor;
        address recipient;
        address inputToken;
        address outputToken;
        uint256 inputAmount;
        uint256 outputAmount;
        uint256 destinationChainId;
        uint256 value;
        address caller;
    }

    Dep internal last;
    uint256 public count;

    function lastDep() external view returns (Dep memory) {
        return last;
    }

    constructor(address wn) {
        wrappedNativeToken = wn;
    }

    function setShortPull(uint256 s) external {
        shortPull = s;
    }

    struct V3Args {
        address depositor;
        address recipient;
        address inputToken;
        address outputToken;
        uint256 inputAmount;
        uint256 outputAmount;
        uint256 destinationChainId;
        address exclusiveRelayer;
        uint32 quoteTimestamp;
        uint32 fillDeadline;
        uint32 exclusivityDeadline;
    }

    /// depositV3 (selector 0x7b939232), decoded by hand to keep the mock small.
    fallback() external payable {
        require(msg.sig == bytes4(0x7b939232), "selector");
        V3Args memory a = abi.decode(msg.data[4:356], (V3Args));
        (,,,,,,,,,,, bytes memory message) = abi.decode(
            msg.data[4:], (address, address, address, address, uint256, uint256, uint256, address, uint32, uint32, uint32, bytes)
        );
        require(message.length == 0, "msg");
        if (msg.value != 0) {
            require(a.inputToken == wrappedNativeToken && msg.value == a.inputAmount, "native");
        } else {
            MockERC20(a.inputToken).transferFrom(msg.sender, address(this), a.inputAmount - shortPull);
        }
        last = Dep(a.depositor, a.recipient, a.inputToken, a.outputToken, a.inputAmount, a.outputAmount, a.destinationChainId, msg.value, msg.sender);
        ++count;
    }

    receive() external payable {}
}

/// ArbSys(0x64) stand-in for withdrawEth (keeps the ETH, as the precompile burns it).
contract MockArbSysW {
    address public lastDestination;
    uint256 public lastValue;
    address public lastCaller;

    function withdrawEth(address destination) external payable returns (uint256) {
        lastDestination = destination;
        lastValue = msg.value;
        lastCaller = msg.sender;
        return 1;
    }
}

/// Child-chain gateway that BURNS from the caller like the standard gateway (no allowance needed).
contract MockBurnGateway {
    address public lastTo;
    uint256 public lastAmount;
    address public lastFrom;

    function burn(address token, address from, uint256 amount, address to) external {
        BurnableMock(token).burnFrom(from, amount);
        lastTo = to;
        lastAmount = amount;
        lastFrom = from;
    }
}

contract BurnableMock is MockERC20 {
    constructor() MockERC20("L2 token (test)", "tL2", 18) {}

    function burnFrom(address from, uint256 a) external {
        _burn(from, a);
    }
}

contract MockL2RouterW {
    mapping(address => address) public l2Of;
    MockBurnGateway public immutable gateway = new MockBurnGateway();

    function setRoute(address l1, address l2) external {
        l2Of[l1] = l2;
    }

    function calculateL2TokenAddress(address l1) external view returns (address) {
        return l2Of[l1];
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
        gateway.burn(l2Of[l1Token], msg.sender, amount, to);
        return "";
    }
}

/// Ethereum Inbox: unsafeCreateRetryableTicket records the ticket and requires full funding like ArbOS would.
contract MockInbox {
    struct Ticket {
        address to;
        uint256 l2CallValue;
        uint256 maxSubmissionCost;
        address excessFeeRefundAddress;
        address callValueRefundAddress;
        uint256 gasLimit;
        uint256 maxFeePerGas;
        uint256 value;
        address sender;
    }

    Ticket internal last;
    uint256 public count;

    function lastTicket() external view returns (Ticket memory) {
        return last;
    }
    uint256 public submissionFee = 1e12;

    function calculateRetryableSubmissionFee(uint256, uint256) external view returns (uint256) {
        return submissionFee;
    }

    function unsafeCreateRetryableTicket(
        address to,
        uint256 l2CallValue,
        uint256 maxSubmissionCost,
        address excessFeeRefundAddress,
        address callValueRefundAddress,
        uint256 gasLimit,
        uint256 maxFeePerGas,
        bytes calldata
    ) external payable returns (uint256) {
        require(maxSubmissionCost >= submissionFee, "InsufficientSubmissionCost");
        require(msg.value >= l2CallValue + maxSubmissionCost + gasLimit * maxFeePerGas, "underfunded");
        last = Ticket(to, l2CallValue, maxSubmissionCost, excessFeeRefundAddress, callValueRefundAddress, gasLimit, maxFeePerGas, msg.value, msg.sender);
        return ++count;
    }
}

/// L1 gateway that escrows with transferFrom (as L1ERC20Gateway does).
contract MockL1Gateway {
    address public lastFrom;
    address public lastTo;
    uint256 public lastAmount;

    function escrow(address token, address from, uint256 amount, address to) external {
        MockERC20(token).transferFrom(from, address(this), amount);
        lastFrom = from;
        lastTo = to;
        lastAmount = amount;
    }
}

contract MockL1RouterW {
    MockL1Gateway public immutable standard = new MockL1Gateway();
    MockL1Gateway public immutable custom = new MockL1Gateway();
    mapping(address => bool) public isCustom;
    uint256 public lastValue;

    function setCustom(address t, bool c) external {
        isCustom[t] = c;
    }

    function getGateway(address t) public view returns (address) {
        return isCustom[t] ? address(custom) : address(standard);
    }

    function outboundTransfer(address token, address to, uint256 amount, uint256 maxGas, uint256 gasPriceBid, bytes calldata data)
        external
        payable
        returns (bytes memory)
    {
        (uint256 sub,) = abi.decode(data, (uint256, bytes));
        require(msg.value == sub + maxGas * gasPriceBid, "WRONG_ETH_VALUE");
        lastValue = msg.value;
        MockL1Gateway(getGateway(token)).escrow(token, msg.sender, amount, to);
        return "";
    }
}

/// A fee config that answers any rate (to test the wrappers' own ceiling).
contract RogueFeeConfig {
    uint16 public bps;

    function set(uint16 b) external {
        bps = b;
    }

    function feeBps(bytes32) external view returns (uint16) {
        return bps;
    }
}

/// A recipient that re-enters the router when it receives ETH.
contract ReentrantReceiver {
    address public target;
    bytes public payload;
    bool public reentered;
    bool public reentryOk;

    function arm(address t, bytes calldata p) external {
        target = t;
        payload = p;
    }

    receive() external payable {
        if (target != address(0) && !reentered) {
            reentered = true;
            (reentryOk,) = target.call(payload);
        }
    }
}
