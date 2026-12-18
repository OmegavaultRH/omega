// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {OmegaProtectedLPHook} from "../../../src/dex/v4/OmegaProtectedLPHook.sol";
import {OmegaProtectedLiquidityRouter} from "../../../src/dex/v4/OmegaProtectedLiquidityRouter.sol";
import {V4MinimalTypes, IVaultRegistryMinimal, IPoolManagerMinimal} from "../../../src/dex/v4/V4MinimalTypes.sol";
import {ReentrancyGuard} from "../../../src/economics/lib/ReentrancyGuard.sol";
import {MockPoolManager} from "../mocks/MockPoolManager.sol";
import {MockVaultRegistry} from "../mocks/DexMocks.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";

/// A third-party hook (beforeAddLiquidity only) on an UNPROTECTED pool that a vault chooses to use through the
/// Omega router. During the callback it tries every re-entry path into the router and the PoolManager.
contract ReenteringHook {
    OmegaProtectedLiquidityRouter public router;
    MockPoolManager public pm;
    address public victim;
    V4MinimalTypes.PoolKey internal victimKey;
    bytes public errRouterAdd;
    bytes public errUnlockCallback;
    bytes public errUnlock;
    bytes public errTake;
    bool public anySucceeded;

    function configure(OmegaProtectedLiquidityRouter r, MockPoolManager p, address v, V4MinimalTypes.PoolKey calldata k) external {
        router = r;
        pm = p;
        victim = v;
        victimKey = k;
    }

    function beforeAddLiquidity(
        address,
        V4MinimalTypes.PoolKey calldata key,
        V4MinimalTypes.ModifyLiquidityParams calldata,
        bytes calldata
    ) external returns (bytes4) {
        try router.addLiquidity(key, -60, 60, 1, 1, 1, uint64(block.timestamp)) {
            anySucceeded = true;
        } catch (bytes memory e) {
            errRouterAdd = e;
        }
        // forge callback data that would pull the victim vault's leftover allowance into the pool
        OmegaProtectedLiquidityRouter.CallbackData memory cb =
            OmegaProtectedLiquidityRouter.CallbackData(victim, victimKey, -60, 60, 500, type(uint256).max, type(uint256).max);
        try router.unlockCallback(abi.encode(cb)) {
            anySucceeded = true;
        } catch (bytes memory e) {
            errUnlockCallback = e;
        }
        try pm.unlock(abi.encode(cb)) {
            anySucceeded = true;
        } catch (bytes memory e) {
            errUnlock = e;
        }
        try pm.take(key.currency0, address(this), 1) {
            anySucceeded = true;
        } catch (bytes memory e) {
            errTake = e;
        }
        return this.beforeAddLiquidity.selector;
    }
}

/// RED TEAM (DEX track) — v4 protected-LP hook PoC and its router, against Omega's MockPoolManager.
contract RedteamHookTest is Test {
    MockPoolManager internal pm;
    OmegaProtectedLiquidityRouter internal lpRouter;
    OmegaProtectedLPHook internal hook;
    MockVaultRegistry internal vaults;
    MockERC20 internal tA;
    MockERC20 internal tB;
    V4MinimalTypes.PoolKey internal key;
    address internal constant HOOK_ADDR = address(uint160(0x4444 << 144) | uint160(0x2A00));
    address internal victimVault = makeAddr("victimVault");
    address internal attackerVault = makeAddr("attackerVault");

    function setUp() public {
        pm = new MockPoolManager();
        lpRouter = new OmegaProtectedLiquidityRouter(IPoolManagerMinimal(address(pm)));
        vaults = new MockVaultRegistry();
        vaults.set(victimVault, true);
        vaults.set(attackerVault, true);
        deployCodeTo(
            "OmegaProtectedLPHook.sol:OmegaProtectedLPHook", abi.encode(address(pm), address(lpRouter), address(vaults)), HOOK_ADDR
        );
        hook = OmegaProtectedLPHook(HOOK_ADDR);
        MockERC20 x = new MockERC20("X", "X", 18);
        MockERC20 y = new MockERC20("Y", "Y", 18);
        (tA, tB) = address(x) < address(y) ? (x, y) : (y, x);
        key = V4MinimalTypes.PoolKey(address(tA), address(tB), 3000, 60, HOOK_ADDR);
        pm.initialize(key, 1 << 96);
        for (uint256 i; i < 2; ++i) {
            address v = i == 0 ? victimVault : attackerVault;
            tA.mint(v, 10_000);
            tB.mint(v, 10_000);
            vm.startPrank(v);
            tA.approve(address(lpRouter), 10_000); // deliberately larger than needed: leftover allowance
            tB.approve(address(lpRouter), 10_000);
            vm.stopPrank();
        }
        vm.prank(victimVault);
        lpRouter.addLiquidity(key, -60, 60, 1_000, 1_000, 1_000, uint64(block.timestamp));
    }

    // ------------------------------------------------------------------ permission bits

    /// Any address whose low 14 bits are not exactly beforeInitialize|beforeAdd|beforeRemove is refused, so the
    /// hook can never be deployed with beforeSwap / *ReturnDelta permissions (no delta abuse possible).
    function testFuzz_RT_hookFlagsMustMatchExactly(uint16 flagsSeed, uint64 high) public {
        uint160 flags = uint160(flagsSeed) & V4MinimalTypes.ALL_HOOK_MASK;
        vm.assume(flags != hook.REQUIRED_FLAGS());
        address at = address((uint160(high) << 96) | (uint160(0x77) << 20) | flags);
        vm.expectRevert();
        this.deployAt(at);
    }

    function deployAt(address at) external {
        deployCodeTo(
            "OmegaProtectedLPHook.sol:OmegaProtectedLPHook", abi.encode(address(pm), address(lpRouter), address(vaults)), at
        );
    }

    function test_RT_requiredFlagsHaveNoSwapOrDeltaBits() public view {
        uint160 f = hook.REQUIRED_FLAGS();
        assertEq(f & (V4MinimalTypes.BEFORE_SWAP_FLAG | V4MinimalTypes.AFTER_SWAP_FLAG), 0);
        assertEq(
            f
                & (
                    V4MinimalTypes.BEFORE_SWAP_RETURNS_DELTA_FLAG | V4MinimalTypes.AFTER_SWAP_RETURNS_DELTA_FLAG
                        | V4MinimalTypes.AFTER_ADD_LIQUIDITY_RETURNS_DELTA_FLAG
                        | V4MinimalTypes.AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA_FLAG
                ),
            0
        );
        assertEq(f & (V4MinimalTypes.BEFORE_DONATE_FLAG | V4MinimalTypes.AFTER_DONATE_FLAG), 0);
    }

    // ------------------------------------------------------------------ access control

    function testFuzz_RT_onlyPoolManagerMayCallHook(address caller) public {
        vm.assume(caller != address(pm));
        V4MinimalTypes.ModifyLiquidityParams memory p =
            V4MinimalTypes.ModifyLiquidityParams(-60, 60, 1, bytes32(uint256(uint160(attackerVault))));
        vm.startPrank(caller);
        vm.expectRevert(OmegaProtectedLPHook.NotPoolManager.selector);
        hook.beforeInitialize(caller, key, 1 << 96);
        vm.expectRevert(OmegaProtectedLPHook.NotPoolManager.selector);
        hook.beforeAddLiquidity(address(lpRouter), key, p, "");
        vm.expectRevert(OmegaProtectedLPHook.NotPoolManager.selector);
        hook.beforeRemoveLiquidity(address(lpRouter), key, p, "");
        vm.expectRevert(OmegaProtectedLiquidityRouter.NotPoolManager.selector);
        lpRouter.unlockCallback("");
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ RT-DEX-07 dynamic fee (fixed)

    function test_RT_DEX_07_dynamicFeeKeyRefused() public {
        V4MinimalTypes.PoolKey memory k = key;
        k.fee = V4MinimalTypes.DYNAMIC_FEE_FLAG;
        k.tickSpacing = 10;
        vm.expectRevert(
            abi.encodeWithSelector(
                MockPoolManager.HookCallFailed.selector,
                abi.encodeWithSelector(OmegaProtectedLPHook.DynamicFeeUnsupported.selector, k.fee)
            )
        );
        pm.initialize(k, 1 << 96);
        k.fee = 500; // static fees still work
        pm.initialize(k, 1 << 96);
    }

    // ------------------------------------------------------------------ draining vaults / LPs

    /// A third party crafting callback data for the victim vault (which holds a leftover router allowance).
    function test_RT_cannotPullVictimLeftoverAllowance() public {
        uint256 a0 = tA.balanceOf(victimVault);
        OmegaProtectedLiquidityRouter.CallbackData memory cb =
            OmegaProtectedLiquidityRouter.CallbackData(victimVault, key, -60, 60, 5_000, 10_000, 10_000);
        vm.prank(attackerVault);
        vm.expectRevert(OmegaProtectedLiquidityRouter.NotPoolManager.selector);
        lpRouter.unlockCallback(abi.encode(cb));

        // the attacker vault adding liquidity only ever pays from itself
        vm.prank(attackerVault);
        lpRouter.addLiquidity(key, -60, 60, 2_000, 2_000, 2_000, uint64(block.timestamp));
        assertEq(tA.balanceOf(victimVault), a0);
        assertEq(tA.balanceOf(attackerVault), 8_000);
        // and removing more than its own position fails (positions are salted per vault)
        vm.prank(attackerVault);
        vm.expectRevert(MockPoolManager.InsufficientLiquidity.selector);
        lpRouter.removeLiquidity(key, -60, 60, 2_001, 0, 0, uint64(block.timestamp));
        // the victim's position is intact and withdrawable only to the victim
        vm.prank(victimVault);
        lpRouter.removeLiquidity(key, -60, 60, 1_000, 1_000, 1_000, uint64(block.timestamp));
        assertEq(tA.balanceOf(victimVault), a0 + 1_000);
        assertEq(tA.balanceOf(address(lpRouter)), 0);
    }

    /// Reentrancy through unlock callbacks: a third-party hook on a pool the vault uses through the Omega
    /// router tries router.addLiquidity, router.unlockCallback (forged victim data), PoolManager.unlock and take.
    function test_RT_reentrancyThroughUnlockCallback_allBlocked() public {
        ReenteringHook rh = ReenteringHook(address(uint160(0x9999 << 144) | uint160(V4MinimalTypes.BEFORE_ADD_LIQUIDITY_FLAG)));
        deployCodeTo("RedteamHook.t.sol:ReenteringHook", "", address(rh));
        V4MinimalTypes.PoolKey memory k2 = V4MinimalTypes.PoolKey(address(tA), address(tB), 500, 10, address(rh));
        pm.initialize(k2, 1 << 96);
        rh.configure(lpRouter, pm, victimVault, key);

        uint256 v0 = tA.balanceOf(victimVault);
        vm.prank(attackerVault);
        lpRouter.addLiquidity(k2, -60, 60, 100, 100, 100, uint64(block.timestamp));

        assertFalse(rh.anySucceeded());
        assertEq(bytes4(rh.errRouterAdd()), ReentrancyGuard.Reentrancy.selector);
        assertEq(bytes4(rh.errUnlockCallback()), OmegaProtectedLiquidityRouter.NotPoolManager.selector);
        assertEq(bytes4(rh.errUnlock()), MockPoolManager.AlreadyUnlocked.selector);
        assertEq(bytes4(rh.errTake()), MockPoolManager.ManagerLocked.selector);
        assertEq(tA.balanceOf(victimVault), v0);
    }

    /// Liquidity griefing: a non-vault (or a vault through any other unlocker) cannot add dust positions or
    /// remove anyone's liquidity in a protected pool.
    function test_RT_nonVaultCannotGriefProtectedPool() public {
        address eoa = makeAddr("eoa");
        tA.mint(eoa, 100);
        tB.mint(eoa, 100);
        vm.startPrank(eoa);
        tA.approve(address(lpRouter), 100);
        tB.approve(address(lpRouter), 100);
        vm.expectRevert();
        lpRouter.addLiquidity(key, -60, 60, 1, 1, 1, uint64(block.timestamp));
        vm.stopPrank();
    }
}
