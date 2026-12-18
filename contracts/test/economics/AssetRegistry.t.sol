// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "./utils/EconomicsFixture.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {FeeOnTransferERC20} from "../../src/mocks/FeeOnTransferERC20.sol";
import {RebasingERC20} from "../../src/mocks/RebasingERC20.sol";

contract NotAToken {
    function ping() external pure returns (uint256) {
        return 1;
    }
}

contract AssetRegistryTest is EconomicsFixture {
    MockERC20 internal dai;

    function setUp() public override {
        super.setUp();
        dai = new MockERC20("Mock DAI (test)", "tDAI", 18);
    }

    function test_constructor_pinsChainAndAdmin() public view {
        assertEq(registry.CHAIN_ID(), block.chainid);
        assertTrue(registry.hasRole(registry.DEFAULT_ADMIN_ROLE(), admin));
    }

    function test_constructor_revertsZeroAdmin() public {
        vm.expectRevert(Roles.ZeroAddress.selector);
        new AssetRegistry(address(0));
    }

    function test_listStandard_recordsConfig() public {
        vm.expectEmit(address(registry));
        emit AssetRegistry.AssetListed(address(dai), AssetRegistry.TokenClass.StandardERC20, 18, 1);
        vm.prank(admin);
        registry.listAsset(address(dai), AssetRegistry.TokenClass.StandardERC20, 1);
        AssetRegistry.AssetConfig memory c = registry.getAsset(address(dai));
        assertTrue(c.listed);
        assertEq(c.decimals, 18);
        assertEq(c.flags, 1);
        assertEq(c.listedAt, block.timestamp);
        assertTrue(registry.isFeeAsset(address(dai)));
        assertFalse(registry.isBuybackInput(address(dai)));
        assertFalse(registry.isRewardPayout(address(dai)));
    }

    function test_listedNativeAndUsdc() public view {
        assertTrue(registry.isFeeAsset(NATIVE));
        assertEq(registry.getAsset(NATIVE).decimals, 18);
        assertEq(registry.getAsset(address(usdc)).decimals, 6);
        assertEq(registry.assets().length, 3);
    }

    function test_list_revertsWithoutRole() public {
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, registry.ASSET_MANAGER_ROLE(), stranger));
        vm.prank(stranger);
        registry.listAsset(address(dai), AssetRegistry.TokenClass.StandardERC20, 1);
    }

    function test_list_revertsInvalidFlags() public {
        vm.startPrank(admin);
        vm.expectRevert(abi.encodeWithSelector(AssetRegistry.InvalidFlags.selector, uint16(0)));
        registry.listAsset(address(dai), AssetRegistry.TokenClass.StandardERC20, 0);
        vm.expectRevert(abi.encodeWithSelector(AssetRegistry.InvalidFlags.selector, uint16(8)));
        registry.listAsset(address(dai), AssetRegistry.TokenClass.StandardERC20, 8);
        vm.stopPrank();
    }

    function test_list_revertsAlreadyListed() public {
        vm.expectRevert(abi.encodeWithSelector(AssetRegistry.AlreadyListed.selector, address(usdc)));
        vm.prank(admin);
        registry.listAsset(address(usdc), AssetRegistry.TokenClass.StandardERC20, 1);
    }

    function test_list_nativeClassRequiresSentinel() public {
        vm.expectRevert(
            abi.encodeWithSelector(AssetRegistry.UnsupportedTokenClass.selector, address(dai), AssetRegistry.TokenClass.Native)
        );
        vm.prank(admin);
        registry.listAsset(address(dai), AssetRegistry.TokenClass.Native, 1);
    }

    function test_list_standardClassRejectsSentinelAndZero() public {
        vm.startPrank(admin);
        registry.delistAsset(NATIVE);
        vm.expectRevert(
            abi.encodeWithSelector(
                AssetRegistry.UnsupportedTokenClass.selector, NATIVE, AssetRegistry.TokenClass.StandardERC20
            )
        );
        registry.listAsset(NATIVE, AssetRegistry.TokenClass.StandardERC20, 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                AssetRegistry.UnsupportedTokenClass.selector, address(0), AssetRegistry.TokenClass.StandardERC20
            )
        );
        registry.listAsset(address(0), AssetRegistry.TokenClass.StandardERC20, 1);
        vm.stopPrank();
    }

    function test_list_rejectsEOA() public {
        vm.expectRevert(abi.encodeWithSelector(AssetRegistry.NotAContract.selector, stranger));
        vm.prank(admin);
        registry.listAsset(stranger, AssetRegistry.TokenClass.StandardERC20, 1);
    }

    function test_list_rejectsNonErc20Contract() public {
        NotAToken t = new NotAToken();
        vm.expectRevert(abi.encodeWithSelector(AssetRegistry.NotAnERC20.selector, address(t)));
        vm.prank(admin);
        registry.listAsset(address(t), AssetRegistry.TokenClass.StandardERC20, 1);
    }

    function test_list_rejectsFeeOnTransferClass() public {
        FeeOnTransferERC20 t = new FeeOnTransferERC20(100);
        vm.expectRevert(
            abi.encodeWithSelector(
                AssetRegistry.UnsupportedTokenClass.selector, address(t), AssetRegistry.TokenClass.FeeOnTransfer
            )
        );
        vm.prank(admin);
        registry.listAsset(address(t), AssetRegistry.TokenClass.FeeOnTransfer, 1);
    }

    function test_list_rejectsRebasingClass() public {
        RebasingERC20 t = new RebasingERC20();
        vm.expectRevert(
            abi.encodeWithSelector(AssetRegistry.UnsupportedTokenClass.selector, address(t), AssetRegistry.TokenClass.Rebasing)
        );
        vm.prank(admin);
        registry.listAsset(address(t), AssetRegistry.TokenClass.Rebasing, 1);
    }

    function test_list_rejectsUnsupportedClass() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                AssetRegistry.UnsupportedTokenClass.selector, address(dai), AssetRegistry.TokenClass.Unsupported
            )
        );
        vm.prank(admin);
        registry.listAsset(address(dai), AssetRegistry.TokenClass.Unsupported, 1);
    }

    function test_setFlags() public {
        vm.expectEmit(address(registry));
        emit AssetRegistry.AssetFlagsUpdated(address(usdc), 7, 4);
        vm.prank(admin);
        registry.setFlags(address(usdc), 4);
        assertFalse(registry.isFeeAsset(address(usdc)));
        assertFalse(registry.isBuybackInput(address(usdc)));
        assertTrue(registry.isRewardPayout(address(usdc)));
    }

    function test_setFlags_reverts() public {
        vm.startPrank(admin);
        vm.expectRevert(abi.encodeWithSelector(AssetRegistry.NotListed.selector, address(dai)));
        registry.setFlags(address(dai), 1);
        vm.expectRevert(abi.encodeWithSelector(AssetRegistry.InvalidFlags.selector, uint16(0)));
        registry.setFlags(address(usdc), 0);
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, registry.ASSET_MANAGER_ROLE(), stranger));
        vm.prank(stranger);
        registry.setFlags(address(usdc), 1);
    }

    function test_delist_andRelist() public {
        vm.startPrank(admin);
        registry.delistAsset(address(usdc));
        assertFalse(registry.isFeeAsset(address(usdc)));
        vm.expectRevert(abi.encodeWithSelector(AssetRegistry.NotListed.selector, address(usdc)));
        registry.delistAsset(address(usdc));
        registry.listAsset(address(usdc), AssetRegistry.TokenClass.StandardERC20, 1);
        vm.stopPrank();
        assertTrue(registry.isFeeAsset(address(usdc)));
        assertEq(registry.assets().length, 3, "relisting does not duplicate history");
    }

    function test_delist_revertsWithoutRole() public {
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, registry.ASSET_MANAGER_ROLE(), stranger));
        vm.prank(stranger);
        registry.delistAsset(address(usdc));
    }

    function test_wrongChain_disablesEverything() public {
        uint256 original = block.chainid;
        vm.chainId(4663);
        assertFalse(registry.isFeeAsset(address(usdc)));
        assertFalse(registry.isBuybackInput(address(usdc)));
        assertFalse(registry.isRewardPayout(address(usdc)));
        vm.expectRevert(abi.encodeWithSelector(AssetRegistry.WrongChain.selector, original, uint256(4663)));
        vm.prank(admin);
        registry.listAsset(address(dai), AssetRegistry.TokenClass.StandardERC20, 1);
    }
}
