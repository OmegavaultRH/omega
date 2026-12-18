// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {XChainFixture} from "../../xchain/XChainFixture.sol";
import {XChain} from "../../../src/xchain/XChain.sol";

/// Round 3 red team (track A): differential check of the intent and message ids against the TypeScript client.
/// xchain-id-vectors.txt (and the readable .json next to it) are written by
/// packages/chain/src/xchainDifferential.test.ts: 96 seeded random intents and messages, edge values included. Every
/// id is recomputed here with XChain and the endpoint's own intentIdOf view.
/// Line format: 13 intent fields, intentId, kind, repayTo, payloadHash, srcChainId, srcContract, dstChainId,
/// dstContract, srcNonce, messageId.
contract RT3XChainIdsDifferentialTest is XChainFixture {
    string internal constant FILE = "test/redteam3/xchain/xchain-id-vectors.txt";

    function _intent(string[] memory f) internal pure returns (XChain.Intent memory it) {
        it.srcChainId = vm.parseUint(f[0]);
        it.srcEndpoint = vm.parseAddress(f[1]);
        it.dstChainId = vm.parseUint(f[2]);
        it.dstEndpoint = vm.parseAddress(f[3]);
        it.nonce = vm.parseUint(f[4]);
        it.depositor = vm.parseAddress(f[5]);
        it.inputAsset = vm.parseAddress(f[6]);
        it.inputAmount = vm.parseUint(f[7]);
        it.feeAmount = vm.parseUint(f[8]);
        it.outputAsset = vm.parseAddress(f[9]);
        it.outputAmount = vm.parseUint(f[10]);
        it.recipient = vm.parseAddress(f[11]);
        it.fillDeadline = uint64(vm.parseUint(f[12]));
    }

    function test_RT3_differential_intentAndMessageIds_matchTypeScript() public {
        uint256 n;
        for (string memory line = vm.readLine(FILE); bytes(line).length != 0; line = vm.readLine(FILE)) {
            string[] memory f = vm.split(line, ",");
            assertEq(f.length, 23, "fields per line");
            XChain.Intent memory it = _intent(f);
            bytes32 id = vm.parseBytes32(f[13]);
            assertEq(XChain.intentId(it), id, string.concat("intent id #", vm.toString(n)));
            assertEq(l2.intentIdOf(it), id, string.concat("endpoint intentIdOf #", vm.toString(n)));
            _checkMessage(f, id, n);
            ++n;
        }
        assertEq(n, 96, "all vectors read");
    }

    function _checkMessage(string[] memory f, bytes32 id, uint256 n) internal pure {
        bytes32 ph = keccak256(abi.encode(uint8(vm.parseUint(f[14])), id, vm.parseAddress(f[15])));
        assertEq(ph, vm.parseBytes32(f[16]), string.concat("payload #", vm.toString(n)));
        bytes32 mid = XChain.messageId(vm.parseUint(f[17]), vm.parseAddress(f[18]), vm.parseUint(f[19]), vm.parseAddress(f[20]), vm.parseUint(f[21]), ph);
        assertEq(mid, vm.parseBytes32(f[22]), string.concat("message id #", vm.toString(n)));
    }
}
