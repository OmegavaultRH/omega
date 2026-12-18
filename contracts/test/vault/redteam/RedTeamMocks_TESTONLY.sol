// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {TestToken} from "../mocks/Tokens_TESTONLY.sol";
import {TestNFT_TESTONLY} from "../mocks/NFTs_TESTONLY.sol";

/// @notice TEST ONLY. ERC-777-style operator surface on top of an ERC-20 (authorizeOperator grants an
///         operator unlimited power over the holder's balance; operatorSend / send move tokens).
contract ERC777Like_TESTONLY is TestToken {
    mapping(address => mapping(address => bool)) public isOperatorFor;

    function authorizeOperator(address op) external {
        isOperatorFor[msg.sender][op] = true;
    }

    function operatorSend(address from, address to, uint256 a, bytes calldata, bytes calldata) external {
        require(isOperatorFor[from][msg.sender], "not operator");
        _move(from, to, a);
    }

    function send(address to, uint256 a, bytes calldata) external {
        _move(msg.sender, to, a);
    }
}

/// @notice TEST ONLY. ERC-677 / ERC-1363 style transfer-and-call / approve-and-call.
contract ERC677Like_TESTONLY is TestToken {
    function transferAndCall(address to, uint256 a, bytes calldata) external returns (bool) {
        _move(msg.sender, to, a);
        return true;
    }

    function approveAndCall(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function increaseApproval(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] += a;
        return true;
    }
}

/// @notice TEST ONLY. Minimal ERC-1155 transfer surface (no receiver hooks; balances only).
contract ERC1155Like_TESTONLY {
    mapping(uint256 => mapping(address => uint256)) public balanceOf;

    function mint(address to, uint256 id, uint256 a) external {
        balanceOf[id][to] += a;
    }

    function safeTransferFrom(address from, address to, uint256 id, uint256 a, bytes calldata) external {
        require(from == msg.sender, "auth");
        balanceOf[id][from] -= a;
        balanceOf[id][to] += a;
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0xd9b67a26 || id == 0x01ffc9a7;
    }
}

/// @notice TEST ONLY. ERC-721 that advertises ERC-165 and ALSO answers `allowance(owner, spender)`
///         (returns 0), so the vault's pre-change `allowance` read succeeds and APPROVE reaches
///         `approve(spender, amount)`, which this contract interprets as a token id approval.
contract ERC721WithAllowanceView_TESTONLY is TestNFT_TESTONLY {
    function allowance(address, address) external pure returns (uint256) {
        return 0;
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x80ac58cd || id == 0x01ffc9a7;
    }
}

/// @notice TEST ONLY. ERC-404-style hybrid ("Pandora v1"): ERC-20 balances + ERC-721 ids 1..minted.
///         approve(spender, x) with 0 < x <= minted approves NFT id x; otherwise sets an ERC-20
///         allowance. It does NOT implement ERC-165, so interface detection cannot catch it.
contract Hybrid404_TESTONLY is TestToken {
    uint256 public minted;
    mapping(uint256 => address) public ownerOf;
    mapping(uint256 => address) public getApproved;

    function mintNft(address to) external returns (uint256 id) {
        id = ++minted;
        ownerOf[id] = to;
    }

    function approve(address s, uint256 amountOrId) external override returns (bool) {
        if (amountOrId <= minted && amountOrId > 0) {
            require(ownerOf[amountOrId] == msg.sender, "not owner");
            getApproved[amountOrId] = s;
        } else {
            allowance[msg.sender][s] = amountOrId;
        }
        return true;
    }

    function nftTransferFrom(address from, address to, uint256 id) external {
        require(ownerOf[id] == from && (msg.sender == from || getApproved[id] == msg.sender), "auth");
        delete getApproved[id];
        ownerOf[id] = to;
    }
}

/// @notice TEST ONLY. supportsInterface burns all gas it gets (bounded-gas ERC-165 probe check).
contract GasBurnerERC165_TESTONLY is TestToken {
    function supportsInterface(bytes4) external pure returns (bool) {
        while (true) {}
        return true;
    }
}

/// @notice TEST ONLY. Answers supportsInterface with a huge return payload (return-bomb probe).
contract ReturnBombERC165_TESTONLY is TestToken {
    function supportsInterface(bytes4) external pure returns (bool) {
        assembly {
            mstore(0, 1)
            return(0, 20000)
        }
    }
}

/// @notice TEST ONLY. Fee recipient that returns a large payload from receive (return-bomb probe).
contract ReturnBombRecipient_TESTONLY {
    receive() external payable {
        assembly {
            return(0, 200000)
        }
    }
}
