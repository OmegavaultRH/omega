// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC721Receiver_TESTONLY {
    function onERC721Received(address operator, address from, uint256 tokenId, bytes calldata data)
        external
        returns (bytes4);
}

/// @notice TEST ONLY ERC-721 with the standard safe-transfer receiver check (EIP-721): a contract
///         recipient must return onERC721Received.selector, otherwise the transfer reverts.
contract TestNFT_TESTONLY {
    mapping(uint256 => address) public ownerOf;
    mapping(address => uint256) public balanceOf;
    mapping(uint256 => address) public getApproved;
    mapping(address => mapping(address => bool)) public isApprovedForAll;

    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);

    function mint(address to, uint256 id) external {
        require(to != address(0) && ownerOf[id] == address(0), "mint");
        ownerOf[id] = to;
        balanceOf[to] += 1;
        emit Transfer(address(0), to, id);
    }

    /// Like OpenZeppelin _safeMint: runs the receiver check on contract recipients.
    function safeMint(address to, uint256 id) external {
        require(to != address(0) && ownerOf[id] == address(0), "mint");
        ownerOf[id] = to;
        balanceOf[to] += 1;
        emit Transfer(address(0), to, id);
        _checkReceiver(msg.sender, address(0), to, id, "");
    }

    function approve(address spender, uint256 id) external {
        address o = ownerOf[id];
        require(msg.sender == o || isApprovedForAll[o][msg.sender], "approve");
        getApproved[id] = spender;
    }

    function setApprovalForAll(address op, bool ok) external {
        isApprovedForAll[msg.sender][op] = ok;
    }

    function transferFrom(address from, address to, uint256 id) public virtual {
        address o = ownerOf[id];
        require(o == from && o != address(0), "owner");
        require(to != address(0), "to");
        require(msg.sender == o || getApproved[id] == msg.sender || isApprovedForAll[o][msg.sender], "auth");
        delete getApproved[id];
        balanceOf[from] -= 1;
        balanceOf[to] += 1;
        ownerOf[id] = to;
        emit Transfer(from, to, id);
    }

    function safeTransferFrom(address from, address to, uint256 id) external {
        safeTransferFrom(from, to, id, "");
    }

    function safeTransferFrom(address from, address to, uint256 id, bytes memory data) public {
        transferFrom(from, to, id);
        _checkReceiver(msg.sender, from, to, id, data);
    }

    function _checkReceiver(address op, address from, address to, uint256 id, bytes memory data) internal {
        if (to.code.length == 0) return;
        bytes4 r = IERC721Receiver_TESTONLY(to).onERC721Received(op, from, id, data);
        require(r == IERC721Receiver_TESTONLY.onERC721Received.selector, "ERC721: unsafe recipient");
    }
}

/// @notice ERC-721 whose transfer calls back into an arbitrary target (reentrancy probe).
contract ReentrantNFT_TESTONLY is TestNFT_TESTONLY {
    address public hookTarget;
    bytes public hookData;
    bool public hookAttempted;
    bool public hookSucceeded;
    bytes public hookRevertData;

    function setHook(address t, bytes calldata d) external {
        hookTarget = t;
        hookData = d;
    }

    function transferFrom(address from, address to, uint256 id) public override {
        super.transferFrom(from, to, id);
        if (hookTarget != address(0) && !hookAttempted) {
            hookAttempted = true;
            (bool ok, bytes memory r) = hookTarget.call(hookData);
            hookSucceeded = ok;
            hookRevertData = r;
        }
    }
}

/// @notice Accepts any ERC-721 and records the last call.
contract AcceptingNFTReceiver_TESTONLY {
    address public lastToken;
    address public lastOperator;
    address public lastFrom;
    uint256 public lastId;

    function onERC721Received(address operator, address from, uint256 id, bytes calldata) external returns (bytes4) {
        lastToken = msg.sender;
        lastOperator = operator;
        lastFrom = from;
        lastId = id;
        return this.onERC721Received.selector;
    }
}

/// @notice Reverts in the receiver hook.
contract RevertingNFTReceiver_TESTONLY {
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        revert("no nfts");
    }
}

/// @notice Returns a wrong magic value.
contract WrongMagicNFTReceiver_TESTONLY {
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return 0xdeadbeef;
    }
}

/// @notice Has code but no receiver hook at all.
contract NoHookContract_TESTONLY {
    uint256 public x;
}

/// @notice Execute target exposing every ERC-721 selector the vault denylists (all no-ops).
contract NftSelectorTarget_TESTONLY {
    function transferFrom(address, address, uint256) external {}
    function safeTransferFrom(address, address, uint256) external {}
    function safeTransferFrom(address, address, uint256, bytes calldata) external {}
    function multicall(bytes[] calldata) external returns (bytes[] memory r) {}
    function approve(address, uint256) external {}
    function setApprovalForAll(address, bool) external {}
}

/// @notice Receiver that tries to call back into an arbitrary target from onERC721Received, then accepts.
contract ReentrantNFTReceiver_TESTONLY {
    address public target;
    bytes public data;
    bool public attempted;
    bool public succeeded;
    bytes public revertData;

    function set(address t, bytes calldata d) external {
        target = t;
        data = d;
    }

    function onERC721Received(address, address, uint256, bytes calldata) external returns (bytes4) {
        if (target != address(0) && !attempted) {
            attempted = true;
            (bool ok, bytes memory r) = target.call(data);
            succeeded = ok;
            revertData = r;
        }
        return this.onERC721Received.selector;
    }
}
