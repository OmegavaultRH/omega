// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {PrivacyTestBase} from "./PrivacyTestBase.sol";
import {PrivacyPoolBase} from "../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../src/privacy/OmegaPrivacyPool.sol";
import {IWithdrawVerifier} from "../../src/privacy/interfaces/IPoseidon.sol";
import {WithdrawVerifier} from "../../src/privacy/generated/WithdrawVerifier.sol";

/// Account code that refuses ETH (etched over a fixture address to model a depositor that cannot receive).
/// ERC-20 whose transferFrom returns false.
contract FalseReturnToken_TESTONLY {
    function balanceOf(address) external pure returns (uint256) {
        return 0;
    }

    function transferFrom(address, address, uint256) external pure returns (bool) {
        return false;
    }
}

/// Token without balanceOf: the pool cannot measure what it received.
contract NoBalanceOfToken_TESTONLY {
    function transferFrom(address, address, uint256) external pure returns (bool) {
        return true;
    }
}

contract RejectEth_TESTONLY {
    receive() external payable {
        revert("no ETH");
    }
}

/// Pre-audit hardening: kills the Gambit mutants of the PrivacyPoolBase
/// withdraw / ragequit path that survived the original suite. Real PLONK fixtures (circuits/fixtures).
contract PrivacyPoolHardeningTest is PrivacyTestBase {
    OmegaPrivacyPool internal pool;

    bytes32 internal constant DEPOSITED_TOPIC =
        keccak256("Deposited(address,uint256,uint256,uint256,uint256,uint32,uint256)");

    function setUp() public {
        _baseSetUp();
        pool = _deployPool(_addr("poolNative"), address(0), IWithdrawVerifier(address(new WithdrawVerifier())));
    }

    function _depositAll() internal {
        for (uint256 i = 0; i < 3; i++) {
            string memory p = string.concat(".native.deposits[", vm.toString(i), "]");
            address who = vm.parseJsonAddress(fx, string.concat(p, ".depositor"));
            uint256 amount = _u(string.concat(p, ".amount"));
            vm.deal(who, amount);
            vm.prank(who);
            pool.deposit{value: amount}(address(0), amount, _u(string.concat(p, ".precommitment")));
        }
        vm.prank(postman);
        pool.setAspRoot(_u(".native.aspRoot"), bytes32("asp-v0"));
    }

    /// The Deposited event carries the root the deposit produced (indexers rebuild the tree from it).
    function test_depositEvent_carriesNewRoot() public {
        address who = vm.parseJsonAddress(fx, ".native.deposits[0].depositor");
        uint256 amount = _u(".native.deposits[0].amount");
        vm.deal(who, amount);
        vm.recordLogs();
        vm.prank(who);
        pool.deposit{value: amount}(address(0), amount, _u(".native.deposits[0].precommitment"));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool seen;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].topics[0] != DEPOSITED_TOPIC) continue;
            (,,,, uint32 idx, uint256 root) = abi.decode(logs[i].data, (uint256, uint256, uint256, uint256, uint32, uint256));
            assertEq(idx, 0);
            assertEq(root, pool.currentRoot(), "event root == new current root");
            assertTrue(root != 0);
            seen = true;
        }
        assertTrue(seen);
    }

    /// Recipient 0 is refused with its own error, before any context or proof work.
    function test_withdraw_zeroRecipient_refused() public {
        _depositAll();
        WFix memory f = _w(".native.withdrawals.full");
        f.w.recipient = address(0);
        vm.prank(f.w.processor);
        vm.expectRevert(PrivacyPoolBase.InvalidRecipient.selector);
        pool.withdraw(f.w, f.proof, _pub6(f));
    }

    /// A relay fee above the withdrawn value is refused explicitly (the context is recomputed so that every earlier
    /// check passes and only the fee rule can trip).
    function test_withdraw_relayFeeAboveValue_refused() public {
        _depositAll();
        WFix memory f = _w(".native.withdrawals.full");
        f.w.relayFee = f.pub[2] + 1;
        f.pub[5] = pool.computeContext(f.w);
        vm.prank(f.w.processor);
        vm.expectRevert(PrivacyPoolBase.FeeExceedsValue.selector);
        pool.withdraw(f.w, f.proof, _pub6(f));
    }

    /// A depositor that cannot receive ETH cannot ragequit: the call reverts, so the nullifier stays unspent and the
    /// note's value stays in the pool (no burn, no stuck-but-spent note).
    function test_ragequit_nativePushFailure_reverts_noteUnspent() public {
        _depositAll();
        address carol = _addr("carol");
        vm.etch(carol, address(new RejectEth_TESTONLY()).code);
        uint256 v = _u(".native.deposits[2].value");
        uint256 tnv = pool.totalNoteValue();
        (uint256[24] memory rq, uint256[5] memory pub) = _rqFix(".native.ragequits.carol");
        assertEq(pub[2], v);
        vm.prank(carol);
        vm.expectRevert(PrivacyPoolBase.TransferFailed.selector);
        pool.ragequit(rq, pub);
        assertFalse(pool.spentNullifiers(_u(".native.deposits[2].nullifierHash")));
        assertEq(pool.totalNoteValue(), tnv);
    }

    /// A withdrawal whose recipient refuses ETH reverts as a whole (nothing spent).
    function test_withdraw_recipientRejectsEth_reverts() public {
        _depositAll();
        WFix memory f = _w(".native.withdrawals.full");
        vm.etch(f.w.recipient, address(new RejectEth_TESTONLY()).code);
        vm.prank(f.w.processor);
        vm.expectRevert(PrivacyPoolBase.TransferFailed.selector);
        pool.withdraw(f.w, f.proof, _pub6(f));
        assertFalse(pool.spentNullifiers(f.pub[1]));
    }
    /// ERC-20 pools fail closed on a token that refuses the pull or cannot report a balance.
    function test_erc20Pool_badTokens_transferFailed() public {
        IWithdrawVerifier v = IWithdrawVerifier(address(new WithdrawVerifier()));
        FalseReturnToken_TESTONLY f = new FalseReturnToken_TESTONLY();
        OmegaPrivacyPool p1 = _deployPool(makeAddr("poolFalse"), address(f), v);
        vm.expectRevert(PrivacyPoolBase.TransferFailed.selector);
        p1.deposit(address(f), MIN_DEPOSIT, 1);
        NoBalanceOfToken_TESTONLY nb = new NoBalanceOfToken_TESTONLY();
        OmegaPrivacyPool p2 = _deployPool(makeAddr("poolNoBal"), address(nb), v);
        vm.expectRevert(PrivacyPoolBase.TransferFailed.selector);
        p2.deposit(address(nb), MIN_DEPOSIT, 1);
        assertEq(p1.nextLeafIndex(), 0);
        assertEq(p2.nextLeafIndex(), 0);
    }
}
