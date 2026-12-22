// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {OmegaL1FeeForwarder} from "../../src/fees/OmegaL1FeeForwarder.sol";
import {OmegaL1BridgeFeeWrapper} from "../../src/fees/OmegaL1BridgeFeeWrapper.sol";
import {IArbInboxRetryable} from "../../src/fees/interfaces/IFeeWrapperExternals.sol";

/// @title Ethereum fee phase dry run — behaviour of the DEPLOYED Ethereum-side fee contracts on a LOCAL anvil fork of
///        Ethereum (script/deploy/fork-dryrun.sh step 8). Everything runs in forge's EVM on top of the fork.
///        OMEGA_ETH_DRYRUN_RPC=http://127.0.0.1:<port> OMEGA_DEPLOY_CONFIG=deploy/fork-dryrun.ethereum.config.json \
///        OMEGA_DEPLOYMENT=deployments/fork-dryrun/1-ethereum-fees-dryrun.json forge test --match-contract EthereumFeesDryRun
contract EthereumFeesDryRunTest is Test {
    bytes32 internal constant INBOX_MSG = keccak256("InboxMessageDelivered(uint256,bytes)");
    bool internal active;
    string internal cfg;
    string internal dep;

    modifier onlyDryRun() {
        if (!active) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public {
        string memory rpc = vm.envOr("OMEGA_ETH_DRYRUN_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc); // latest on purpose: the contracts under test were just deployed on the local dry-run node
        require(block.chainid == 1, "expects a fork of Ethereum");
        cfg = vm.readFile(vm.envString("OMEGA_DEPLOY_CONFIG"));
        dep = vm.readFile(vm.envString("OMEGA_DEPLOYMENT"));
        active = true;
    }

    function _word(bytes memory m, uint256 i) internal pure returns (uint256 v) {
        assembly {
            v := mload(add(add(m, 32), mul(i, 32)))
        }
    }

    function _last(Vm.Log[] memory logs, address inbox) internal pure returns (bytes memory m) {
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter == inbox && logs[i].topics[0] == INBOX_MSG) m = abi.decode(logs[i].data, (bytes));
        }
    }

    function test_ethDryrun_depositThenFlush() public onlyDryRun {
        OmegaL1BridgeFeeWrapper w = OmegaL1BridgeFeeWrapper(payable(vm.parseJsonAddress(dep, ".l1BridgeFeeWrapper")));
        OmegaL1FeeForwarder f = OmegaL1FeeForwarder(payable(vm.parseJsonAddress(dep, ".l1FeeForwarder")));
        OmegaFeeConfig fc = OmegaFeeConfig(vm.parseJsonAddress(dep, ".l1FeeConfig"));
        address inbox = vm.parseJsonAddress(cfg, ".fees.inbox");
        assertEq(fc.feeBps(keccak256("BRIDGE_OFFICIAL")), vm.parseJsonUint(cfg, ".fees.starting.BRIDGE_OFFICIAL"));

        address u = makeAddr("eth-dryrun-user");
        vm.deal(u, 5 ether);
        uint256 bf = block.basefee == 0 ? 30 gwei : block.basefee;
        OmegaL1BridgeFeeWrapper.RetryableGas memory g = OmegaL1BridgeFeeWrapper.RetryableGas({
            maxSubmissionCost: IArbInboxRetryable(inbox).calculateRetryableSubmissionFee(0, bf) * 4,
            gasLimit: 100_000,
            maxFeePerGas: 0.2 gwei
        });
        uint256 gv = g.maxSubmissionCost + g.gasLimit * g.maxFeePerGas;
        uint256 f0 = address(f).balance;
        vm.recordLogs();
        vm.prank(u);
        w.depositEth{value: 1 ether + gv}(u, 1 ether, g, 10, uint64(block.timestamp + 600));
        bytes memory m = _last(vm.getRecordedLogs(), inbox);
        assertEq(address(uint160(_word(m, 0))), u, "deposit goes to the user's own L2 address");
        assertEq(_word(m, 1), 0.999 ether);
        assertEq(address(uint160(_word(m, 5))), u, "expiry refund to the user, not an alias");
        assertEq(address(f).balance - f0, 0.001 ether);

        uint256 bal = address(f).balance;
        vm.recordLogs();
        f.flushEth{value: gv}(g.maxSubmissionCost, g.gasLimit, g.maxFeePerGas);
        m = _last(vm.getRecordedLogs(), inbox);
        assertEq(address(uint160(_word(m, 0))), vm.parseJsonAddress(cfg, ".fees.l2FeeSink"), "fees go to the 4663 bridge sink");
        assertEq(_word(m, 1), bal);
        assertEq(address(f).balance, 0);
    }
}
