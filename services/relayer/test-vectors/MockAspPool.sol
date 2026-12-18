// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// Test double for services/relayer tests ONLY: the PrivacyPoolBase surface the relay and the ASP postman touch
/// (Deposited, ASP_POSTMAN, aspRoot, setAspRoot, SCOPE, spentNullifiers, withdraw signature). No proof check, no funds.
contract MockAspPool {
    struct Withdrawal { address processor; address recipient; address feeRecipient; uint256 relayFee; bytes data; }

    address public immutable ASP_POSTMAN;
    uint256 public constant SCOPE = 12345;
    uint256 public aspRoot;
    uint32 private leaves;
    mapping(uint256 => bool) public spentNullifiers;

    event Deposited(address indexed depositor, uint256 commitment, uint256 label, uint256 value, uint256 precommitment, uint32 leafIndex, uint256 root);
    event AspRootUpdated(uint256 root, bytes32 metadata);

    constructor(address postman) { ASP_POSTMAN = postman; }

    function deposit(uint256 label) external { emit Deposited(msg.sender, 1, label, 1, 1, leaves++, 1); }

    function setAspRoot(uint256 root, bytes32 metadata) external {
        require(msg.sender == ASP_POSTMAN, "NotPostman");
        require(root != 0, "InvalidRoot");
        aspRoot = root;
        emit AspRootUpdated(root, metadata);
    }

    function withdraw(Withdrawal calldata w, uint256[24] calldata, uint256[6] calldata pub) external {
        require(msg.sender == w.processor, "NotProcessor");
        require(pub[4] != 0 && pub[4] == aspRoot, "UnknownAspRoot");
        require(!spentNullifiers[pub[1]], "NullifierSpent");
        spentNullifiers[pub[1]] = true;
    }
}
