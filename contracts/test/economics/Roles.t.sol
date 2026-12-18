// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";
import {ReentrancyGuard} from "../../src/economics/lib/ReentrancyGuard.sol";
import {MerkleProofLib} from "../../src/economics/lib/MerkleProofLib.sol";
import {Economics} from "../../src/economics/lib/Economics.sol";
import {MerkleHelper} from "./utils/MerkleHelper.sol";

contract RolesHarness is Roles, ReentrancyGuard {
    bytes32 public constant OP = keccak256("OP");
    uint256 public hits;

    constructor(address a) Roles(a) {}

    function guarded() external onlyRole(OP) {
        hits++;
    }

    function reenter() external nonReentrant {
        this.reenter();
    }

    function verify(bytes32[] calldata proof, bytes32 root, bytes32 leaf) external pure returns (bool) {
        return MerkleProofLib.verify(proof, root, leaf);
    }
}

contract RolesTest is Test {
    RolesHarness internal h;
    address internal admin = makeAddr("admin");
    address internal op = makeAddr("op");

    function setUp() public {
        h = new RolesHarness(admin);
    }

    function test_constitutionConstants() public pure {
        assertEq(Economics.BUYBACK_BPS, 4000);
        assertEq(Economics.REWARDS_BPS, 5000);
        assertEq(Economics.TEAM_BPS, 1000);
        assertEq(Economics.BUYBACK_BPS + Economics.REWARDS_BPS + Economics.TEAM_BPS, Economics.BPS_DENOMINATOR);
    }

    function test_constructorZeroAdmin() public {
        vm.expectRevert(Roles.ZeroAddress.selector);
        new RolesHarness(address(0));
    }

    function test_grantRevokeRenounce() public {
        bytes32 r = h.OP();
        vm.expectEmit(address(h));
        emit Roles.RoleGranted(r, op, admin);
        vm.prank(admin);
        h.grantRole(r, op);
        assertTrue(h.hasRole(r, op));
        vm.prank(op);
        h.guarded();
        assertEq(h.hits(), 1);

        vm.expectEmit(address(h));
        emit Roles.RoleRevoked(r, op, admin);
        vm.prank(admin);
        h.revokeRole(r, op);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, r, op));
        vm.prank(op);
        h.guarded();

        vm.prank(admin);
        h.grantRole(r, op);
        vm.prank(op);
        h.renounceRole(r);
        assertFalse(h.hasRole(r, op));
    }

    function test_grant_onlyAdmin_andNonZero() public {
        bytes32 r = h.OP();
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, bytes32(0), op));
        vm.prank(op);
        h.grantRole(r, op);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, bytes32(0), op));
        vm.prank(op);
        h.revokeRole(r, admin);
        vm.expectRevert(Roles.ZeroAddress.selector);
        vm.prank(admin);
        h.grantRole(r, address(0));
    }

    function test_adminRenounceIsPermanent() public {
        vm.prank(admin);
        h.renounceRole(bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, bytes32(0), admin));
        vm.prank(admin);
        h.grantRole(bytes32(0), admin);
    }

    function test_reentrancyGuard() public {
        vm.expectRevert(ReentrancyGuard.Reentrancy.selector);
        h.reenter();
    }

    function testFuzz_merkle_allLeavesVerify(uint8 n, uint256 seed) public view {
        n = uint8(bound(n, 1, 40));
        bytes32[] memory leaves = new bytes32[](n);
        for (uint256 i = 0; i < n; ++i) leaves[i] = keccak256(abi.encode(seed, i));
        bytes32 root = MerkleHelper.root(leaves);
        for (uint256 i = 0; i < n; ++i) {
            assertTrue(h.verify(MerkleHelper.proof(leaves, i), root, leaves[i]));
        }
        assertFalse(h.verify(MerkleHelper.proof(leaves, 0), root, keccak256("not a leaf")));
    }
}
