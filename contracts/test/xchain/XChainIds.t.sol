// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {XChain} from "../../src/xchain/XChain.sol";

/// Fixed vectors shared with packages/chain/src/xchain.test.ts: the TypeScript client must compute the same intent and
/// message ids as the contracts. Synthetic addresses only.
contract XChainIdsTest is Test {
    function vectorIntent() internal pure returns (XChain.Intent memory) {
        return XChain.Intent({
            srcChainId: 4663,
            srcEndpoint: 0x00000000000000000000000000000000000A11cE,
            dstChainId: 1,
            dstEndpoint: 0x0000000000000000000000000000000000000B0b,
            nonce: 7,
            depositor: 0x000000000000000000000000000000000000dEaD,
            inputAsset: address(0),
            inputAmount: 999_000_000_000_000_000,
            feeAmount: 1_000_000_000_000_000,
            outputAsset: 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2,
            outputAmount: 995_000_000_000_000_000,
            recipient: 0x000000000000000000000000000000000000bEEF,
            fillDeadline: 1_800_003_600
        });
    }

    bytes32 internal constant INTENT_ID = 0x6a94c6657cdc1aaed1531a8e9032c15ec14acdb3dc7a6b525c7ddfd90de06111;
    bytes32 internal constant MESSAGE_ID = 0xbee2a07ffd8f88dcb526feba5ea132df5df957c1c971caa084a8a2619491bd45;

    function test_domainTags() public pure {
        assertEq(XChain.INTENT_DOMAIN, keccak256("OMEGA_XCHAIN_INTENT_V0"));
        assertEq(XChain.MESSAGE_DOMAIN, keccak256("OMEGA_XCHAIN_V0"));
    }

    function test_intentIdVector() public pure {
        assertEq(XChain.intentId(vectorIntent()), INTENT_ID);
    }

    function test_messageIdVector() public pure {
        bytes memory payload = abi.encode(uint8(1), INTENT_ID, address(0x000000000000000000000000000000000000c0DE));
        assertEq(
            XChain.messageId(1, 0x0000000000000000000000000000000000000B0b, 4663, 0x00000000000000000000000000000000000A11cE, 3, keccak256(payload)),
            MESSAGE_ID
        );
    }

    function testFuzz_idsChangeWithEveryDomainField(uint256 chainA, uint256 chainB, address a, address b) public pure {
        vm.assume(chainA != chainB && a != b);
        bytes32 ph = keccak256("p");
        assertTrue(XChain.messageId(chainA, a, chainB, b, 1, ph) != XChain.messageId(chainB, a, chainA, b, 1, ph));
        assertTrue(XChain.messageId(chainA, a, chainB, b, 1, ph) != XChain.messageId(chainA, b, chainB, a, 1, ph));
        assertTrue(XChain.messageId(chainA, a, chainB, b, 1, ph) != XChain.messageId(chainA, a, chainB, b, 2, ph));
        XChain.Intent memory x = vectorIntent();
        XChain.Intent memory y = vectorIntent();
        y.srcChainId = chainA == x.srcChainId ? chainB : chainA;
        assertTrue(XChain.intentId(x) != XChain.intentId(y));
    }
}
