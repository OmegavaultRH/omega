// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice TEST ONLY execute target.
contract CallTarget_TESTONLY {
    uint256 public stored;
    address public lastCaller;
    uint256 public lastValue;

    function store(uint256 v) external payable returns (uint256) {
        stored = v;
        lastCaller = msg.sender;
        lastValue = msg.value;
        return v * 2;
    }

    function other(uint256 v) external {
        stored = v + 1000;
    }

    function boom() external pure {
        revert("boom");
    }

    /// Same selector as transfer(address,uint256) so the denylist can be probed.
    function transfer(address, uint256) external pure returns (bool) {
        return true;
    }
}

/// @notice Native recipient that tries to reenter the vault on receive.
contract ReentrantRecipient_TESTONLY {
    address public target;
    bytes public data;
    bool public attempted;
    bool public succeeded;
    bytes public revertData;

    function set(address t, bytes calldata d) external {
        target = t;
        data = d;
    }

    receive() external payable {
        if (target != address(0) && !attempted) {
            attempted = true;
            (bool ok, bytes memory r) = target.call(data);
            succeeded = ok;
            revertData = r;
        }
    }
}

/// @notice Rejects native transfers.
contract RejectingRecipient_TESTONLY {
    receive() external payable {
        revert("no");
    }
}

/// @notice Emulates the Stylus program ABI for adapter tests. Configurable return behaviour.
contract StylusStub_TESTONLY {
    enum Mode {
        True,
        False,
        Revert,
        Short,
        NonCanonical
    }

    Mode public mode;
    bytes32 public lastArgsHash;

    function setMode(Mode m) external {
        mode = m;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        require(bytes4(input[:4]) == bytes4(keccak256("verify(bytes,bytes,bytes)")), "selector");
        (bytes memory pk, bytes memory msg_, bytes memory sig) = abi.decode(input[4:], (bytes, bytes, bytes));
        // Can't write state under STATICCALL; compute only.
        pk;
        msg_;
        sig;
        if (mode == Mode.True) return abi.encode(true);
        if (mode == Mode.False) return abi.encode(false);
        if (mode == Mode.Revert) revert("stylus-down");
        if (mode == Mode.Short) return hex"01";
        return abi.encode(uint256(2));
    }
}
