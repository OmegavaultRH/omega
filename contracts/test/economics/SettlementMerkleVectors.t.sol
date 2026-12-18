// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {RewardDistributor} from "../../src/economics/RewardDistributor.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {Economics} from "../../src/economics/lib/Economics.sol";

/// @notice Cross-language check: Merkle trees built by services/settlement (TypeScript) must be
///         claimable on the real RewardDistributor. For every case in
///         services/settlement/test-vectors/merkle.json the distributor is deployed at the vector's
///         address on the vector's chain id, the epoch is funded, the vector root is published, and
///         every leaf is claimed with its vector proof. Tampered amounts and replays must fail.
contract SettlementMerkleVectorsTest is Test {
    string internal json;
    address internal admin = makeAddr("admin");
    address internal publisher = makeAddr("publisher");

    uint256 internal constant ORIGIN = 1 hours;
    uint256 internal constant LEN = 1 days;
    uint256 internal constant CHALLENGE = 1 days;

    function setUp() public {
        json = vm.readFile(string.concat(vm.projectRoot(), "/../services/settlement/test-vectors/merkle.json"));
    }

    function test_settlementVectorsClaimOnChain() public {
        uint256 n;
        while (vm.keyExistsJson(json, string.concat(".cases[", vm.toString(n), "]"))) {
            _runCase(string.concat(".cases[", vm.toString(n), "]"));
            ++n;
        }
        assertGt(n, 0, "no vector cases");
    }

    function _runCase(string memory c) internal {
        uint256 snap = vm.snapshotState();
        vm.chainId(vm.parseUint(vm.parseJsonString(json, string.concat(c, ".chainId"))));
        address distAddr = vm.parseJsonAddress(json, string.concat(c, ".distributor"));
        uint256 epoch = vm.parseUint(vm.parseJsonString(json, string.concat(c, ".epoch")));
        bytes32 root = vm.parseJsonBytes32(json, string.concat(c, ".root"));

        deployCodeTo(
            "RewardDistributor.sol:RewardDistributor", abi.encode(admin, CHALLENGE, ORIGIN, LEN, uint256(0)), distAddr
        );
        RewardDistributor d = RewardDistributor(payable(distAddr));
        vm.startPrank(admin);
        d.bindRouter(address(this));
        d.grantRole(d.ROOT_PUBLISHER_ROLE(), publisher);
        d.grantRole(d.ROOT_GUARDIAN_ROLE(), makeAddr("guardian")); // proposeRoot requires a guardian (red-team RT-05)
        vm.stopPrank();

        uint256 count;
        while (vm.keyExistsJson(json, string.concat(c, ".leaves[", vm.toString(count), "]"))) ++count;

        // Fund each asset for the epoch with exactly the sum of its leaves.
        vm.warp(d.epochStart(epoch) + 1);
        for (uint256 i; i < count; ++i) {
            (address asset, uint256 amount) = _assetAmount(c, i);
            if (asset == Economics.NATIVE) {
                vm.deal(address(this), amount);
                d.onAllocation{value: amount}(asset, amount);
            } else {
                if (asset.code.length == 0) {
                    deployCodeTo("src/mocks/MockERC20.sol:MockERC20", abi.encode("Vector token", "VEC", uint8(6)), asset);
                }
                MockERC20(asset).mint(distAddr, amount);
                d.onAllocation(asset, amount);
            }
        }
        assertEq(d.epochAt(block.timestamp), epoch);

        vm.warp(d.epochEnd(epoch));
        vm.prank(publisher);
        d.proposeRoot(epoch, root, 1, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE);

        for (uint256 i; i < count; ++i) {
            string memory l = string.concat(c, ".leaves[", vm.toString(i), "]");
            (address asset, uint256 amount) = _assetAmount(c, i);
            address account = vm.parseJsonAddress(json, string.concat(l, ".account"));
            bytes32[] memory proof = vm.parseJsonBytes32Array(json, string.concat(l, ".proof"));

            assertEq(d.leafHash(epoch, account, asset, amount), vm.parseJsonBytes32(json, string.concat(l, ".leaf")), "leaf");

            vm.expectRevert(RewardDistributor.InvalidProof.selector);
            d.claim(epoch, account, asset, amount + 1, proof);

            uint256 before = asset == Economics.NATIVE ? account.balance : MockERC20(asset).balanceOf(account);
            d.claim(epoch, account, asset, amount, proof);
            uint256 afterBal = asset == Economics.NATIVE ? account.balance : MockERC20(asset).balanceOf(account);
            assertEq(afterBal - before, amount, "paid");

            vm.expectRevert(abi.encodeWithSelector(RewardDistributor.AlreadyClaimed.selector, epoch, account, asset));
            d.claim(epoch, account, asset, amount, proof);
        }
        // Every funded unit was claimed: the tree and the funding agree exactly.
        for (uint256 i; i < count; ++i) {
            (address asset,) = _assetAmount(c, i);
            assertEq(d.available(epoch, asset), 0, "remainder");
        }
        vm.revertToState(snap);
    }

    function _assetAmount(string memory c, uint256 i) internal view returns (address asset, uint256 amount) {
        string memory l = string.concat(c, ".leaves[", vm.toString(i), "]");
        asset = vm.parseJsonAddress(json, string.concat(l, ".asset"));
        amount = vm.parseUint(vm.parseJsonString(json, string.concat(l, ".amount")));
    }
}
