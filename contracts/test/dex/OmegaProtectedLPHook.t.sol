// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {VaultTestBase} from "../vault/VaultTestBase.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {OmegaVaultTypes as T} from "../../src/vault/OmegaVaultTypes.sol";
import {OmegaProtectedLPHook} from "../../src/dex/v4/OmegaProtectedLPHook.sol";
import {OmegaProtectedLiquidityRouter} from "../../src/dex/v4/OmegaProtectedLiquidityRouter.sol";
import {V4MinimalTypes, IVaultRegistryMinimal, IPoolManagerMinimal} from "../../src/dex/v4/V4MinimalTypes.sol";
import {MockPoolManager} from "./mocks/MockPoolManager.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";

/// An unlocker that is NOT the Omega router and tries to touch a protected position directly.
contract RogueLocker {
    MockPoolManager internal pm;
    V4MinimalTypes.PoolKey internal key;
    bytes32 internal salt;
    int256 internal delta;

    constructor(MockPoolManager pm_) {
        pm = pm_;
    }

    function run(V4MinimalTypes.PoolKey calldata k, bytes32 s, int256 d) external {
        key = k;
        salt = s;
        delta = d;
        pm.unlock("");
    }

    function unlockCallback(bytes calldata) external returns (bytes memory) {
        pm.modifyLiquidity(key, V4MinimalTypes.ModifyLiquidityParams(-60, 60, delta, salt), "");
        return "";
    }
}

/// End-to-end with the REAL OmegaVault + OmegaVaultFactory (test-only mock PQ verifier from the vault track)
/// and Omega's own MockPoolManager. v4-core is NOT used (not installed); see ADR-003 §7.
contract OmegaProtectedLPHookTest is VaultTestBase {
    MockPoolManager internal pm;
    OmegaProtectedLiquidityRouter internal lpRouter;
    OmegaProtectedLPHook internal hook;
    MockERC20 internal tA;
    MockERC20 internal tB;
    V4MinimalTypes.PoolKey internal key;
    bytes32 internal poolId;

    address internal constant HOOK_ADDR = address(uint160(0x4444 << 144) | uint160(0x2A00));
    int24 internal constant TL = -60;
    int24 internal constant TU = 60;

    function setUp() public override {
        super.setUp();
        pm = new MockPoolManager();
        lpRouter = new OmegaProtectedLiquidityRouter(IPoolManagerMinimal(address(pm)));
        deployCodeTo(
            "OmegaProtectedLPHook.sol:OmegaProtectedLPHook",
            abi.encode(address(pm), address(lpRouter), address(factory)),
            HOOK_ADDR
        );
        hook = OmegaProtectedLPHook(HOOK_ADDR);

        MockERC20 x = new MockERC20("Token X (test)", "TX", 18);
        MockERC20 y = new MockERC20("Token Y (test)", "TY", 18);
        (tA, tB) = address(x) < address(y) ? (x, y) : (y, x);
        key = V4MinimalTypes.PoolKey(address(tA), address(tB), 3000, 60, HOOK_ADDR);
        poolId = keccak256(abi.encode(key));
        pm.initialize(key, 1 << 96);

        tA.mint(address(vault), 10_000);
        tB.mint(address(vault), 10_000);
        _allow(vault, dev1, address(lpRouter), OmegaProtectedLiquidityRouter.addLiquidity.selector, true);
        _allow(vault, dev1, address(lpRouter), OmegaProtectedLiquidityRouter.removeLiquidity.selector, true);
    }

    // ---------------------------------------------------------------- helpers

    function _approve(OmegaVault v, Key memory signer, address token, uint256 amount) internal {
        T.Action memory a = _base(v, signer, T.APPROVE);
        a.asset = token;
        a.recipient = address(lpRouter);
        a.amount = amount;
        v.approve(a, _auth(v, signer, a));
    }

    function _exec(OmegaVault v, Key memory signer, bytes memory data) internal returns (bytes memory) {
        T.Action memory a = _base(v, signer, T.EXECUTE);
        a.target = address(lpRouter);
        a.dataHash = keccak256(data);
        vm.prank(relayer); // anyone may submit; authority is the PQ signature
        return v.execute(a, _auth(v, signer, a), data);
    }

    function _execExpectRevert(OmegaVault v, Key memory signer, bytes memory data, bytes memory inner) internal {
        T.Action memory a = _base(v, signer, T.EXECUTE);
        a.target = address(lpRouter);
        a.dataHash = keccak256(data);
        T.Auth memory auth = _auth(v, signer, a);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(OmegaVault.CallFailed.selector, inner));
        v.execute(a, auth, data);
    }

    function _addData(uint128 liq, uint256 max0, uint256 max1) internal view returns (bytes memory) {
        return abi.encodeCall(
            OmegaProtectedLiquidityRouter.addLiquidity, (key, TL, TU, liq, max0, max1, uint64(block.timestamp + 600))
        );
    }

    function _removeData(uint128 liq, uint256 min0, uint256 min1) internal view returns (bytes memory) {
        return abi.encodeCall(
            OmegaProtectedLiquidityRouter.removeLiquidity, (key, TL, TU, liq, min0, min1, uint64(block.timestamp + 600))
        );
    }

    function _salt(address v) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(v)));
    }

    function _liq(address v) internal view returns (uint256) {
        return pm.positionLiquidity(pm.positionKey(poolId, address(lpRouter), TL, TU, _salt(v)));
    }

    function _addFromVault(uint128 liq) internal {
        _approve(vault, dev1, address(tA), liq);
        _approve(vault, dev1, address(tB), liq);
        _exec(vault, dev1, _addData(liq, liq, liq));
    }

    // ---------------------------------------------------------------- interface compatibility

    function test_hookSelectorsMatchV4IHooks() public pure {
        assertEq(OmegaProtectedLPHook.beforeInitialize.selector, bytes4(0xdc98354e));
        assertEq(OmegaProtectedLPHook.beforeAddLiquidity.selector, bytes4(0x259982e5));
        assertEq(OmegaProtectedLPHook.beforeRemoveLiquidity.selector, bytes4(0x21d0ee70));
    }

    function test_hookAddressMustEncodeExactlyItsPermissions() public {
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        uint160 flags = uint160(predicted) & V4MinimalTypes.ALL_HOOK_MASK;
        vm.assume(flags != hook.REQUIRED_FLAGS());
        vm.expectRevert(abi.encodeWithSelector(OmegaProtectedLPHook.HookAddressFlagsMismatch.selector, flags));
        new OmegaProtectedLPHook(address(pm), address(lpRouter), IVaultRegistryMinimal(address(factory)));
        assertEq(uint160(HOOK_ADDR) & V4MinimalTypes.ALL_HOOK_MASK, hook.REQUIRED_FLAGS());
    }

    // ---------------------------------------------------------------- happy path: PQ-authorized add/remove

    function test_vault_addAndRemove_withPQAuthorization() public {
        _addFromVault(1_000);
        assertEq(_liq(address(vault)), 1_000);
        assertEq(tA.balanceOf(address(vault)), 9_000);
        assertEq(tB.balanceOf(address(pm)), 1_000);
        assertEq(tA.allowance(address(vault), address(lpRouter)), 0); // exact approval fully used

        _exec(vault, dev1, _removeData(400, 400, 400));
        assertEq(_liq(address(vault)), 600);
        assertEq(tA.balanceOf(address(vault)), 9_400);
        assertEq(tB.balanceOf(address(vault)), 9_400);
        // router never keeps anything
        assertEq(tA.balanceOf(address(lpRouter)), 0);
        assertEq(tB.balanceOf(address(lpRouter)), 0);
    }

    function test_withdraw_requiresValidDeviceSignature() public {
        _addFromVault(1_000);
        bytes memory data = _removeData(1_000, 0, 0);
        T.Action memory a = _base(vault, dev1, T.EXECUTE);
        a.target = address(lpRouter);
        a.dataHash = keccak256(data);

        // signature by a key that is not an enrolled device
        T.Auth memory forged = T.Auth(dev1.pk, _sig(attacker, _actionDigest(address(vault), a)), 0);
        vm.prank(relayer);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.execute(a, forged, data);

        // valid signature, but over different calldata (e.g. relayer swaps in other params)
        T.Auth memory auth = _auth(vault, dev1, a);
        vm.prank(relayer);
        vm.expectRevert(OmegaVault.NonCanonical.selector);
        vault.execute(a, auth, _removeData(1_000, 0, 1));

        // revoked device cannot withdraw
        _enroll(vault, dev1, dev2, keccak256("c2"));
        _revoke(vault, dev2, dev1.kh);
        a = _base(vault, dev1, T.EXECUTE);
        a.target = address(lpRouter);
        a.dataHash = keccak256(data);
        T.Auth memory stale = _auth(vault, dev1, a);
        vm.prank(relayer);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.execute(a, stale, data);

        assertEq(_liq(address(vault)), 1_000);
        _exec(vault, dev2, data); // the active device can
        assertEq(_liq(address(vault)), 0);
        assertEq(tA.balanceOf(address(vault)), 10_000);
    }

    // ---------------------------------------------------------------- policy enforcement

    function test_nonVault_cannotAddToProtectedPool() public {
        tA.mint(alice, 100);
        tB.mint(alice, 100);
        vm.startPrank(alice);
        tA.approve(address(lpRouter), 100);
        tB.approve(address(lpRouter), 100);
        vm.expectRevert(
            abi.encodeWithSelector(
                MockPoolManager.HookCallFailed.selector,
                abi.encodeWithSelector(OmegaProtectedLPHook.OwnerNotVault.selector, alice)
            )
        );
        lpRouter.addLiquidity(key, TL, TU, 100, 100, 100, uint64(block.timestamp + 60));
        vm.stopPrank();
    }

    function test_otherUnlocker_cannotTouchVaultPosition() public {
        _addFromVault(1_000);
        RogueLocker rogue = new RogueLocker(pm);
        vm.expectRevert(
            abi.encodeWithSelector(
                MockPoolManager.HookCallFailed.selector,
                abi.encodeWithSelector(OmegaProtectedLPHook.NotProtectedRouter.selector, address(rogue))
            )
        );
        rogue.run(key, _salt(address(vault)), -1_000);
        assertEq(_liq(address(vault)), 1_000);
    }

    function test_anotherVault_cannotRemoveSomeoneElsesPosition() public {
        _addFromVault(1_000);
        OmegaVault v2 = _createVault(attacker, rec, DELAY, bytes32("attacker-vault"));
        _allow(v2, attacker, address(lpRouter), OmegaProtectedLiquidityRouter.removeLiquidity.selector, true);
        bytes memory data = _removeData(1_000, 0, 0);
        T.Action memory a = _base(v2, attacker, T.EXECUTE);
        a.target = address(lpRouter);
        a.dataHash = keccak256(data);
        T.Auth memory auth = _auth(v2, attacker, a);
        // salt = v2, which has no liquidity in that range
        vm.expectRevert(
            abi.encodeWithSelector(
                OmegaVault.CallFailed.selector, abi.encodeWithSelector(MockPoolManager.InsufficientLiquidity.selector)
            )
        );
        v2.execute(a, auth, data);
        assertEq(_liq(address(vault)), 1_000);
    }

    function test_hookCallbacks_onlyFromPoolManager() public {
        V4MinimalTypes.ModifyLiquidityParams memory p = V4MinimalTypes.ModifyLiquidityParams(TL, TU, 1, _salt(address(vault)));
        vm.expectRevert(OmegaProtectedLPHook.NotPoolManager.selector);
        hook.beforeAddLiquidity(address(lpRouter), key, p, "");
        vm.expectRevert(OmegaProtectedLPHook.NotPoolManager.selector);
        hook.beforeRemoveLiquidity(address(lpRouter), key, p, "");
        vm.expectRevert(OmegaProtectedLiquidityRouter.NotPoolManager.selector);
        lpRouter.unlockCallback("");
    }

    function test_malformedSaltRejected() public {
        bytes32 dirty = bytes32(uint256(1) << 200 | uint256(uint160(address(vault))));
        V4MinimalTypes.ModifyLiquidityParams memory p = V4MinimalTypes.ModifyLiquidityParams(TL, TU, 1, dirty);
        vm.prank(address(pm));
        vm.expectRevert(abi.encodeWithSelector(OmegaProtectedLPHook.MalformedSalt.selector, dirty));
        hook.beforeAddLiquidity(address(lpRouter), key, p, "");
    }

    function test_initialize_rejectsNativeOrForeignKey() public {
        V4MinimalTypes.PoolKey memory nativeKey = V4MinimalTypes.PoolKey(address(0), address(tB), 3000, 60, HOOK_ADDR);
        vm.expectRevert(
            abi.encodeWithSelector(
                MockPoolManager.HookCallFailed.selector,
                abi.encodeWithSelector(OmegaProtectedLPHook.NativeCurrencyUnsupported.selector)
            )
        );
        pm.initialize(nativeKey, 1 << 96);

        V4MinimalTypes.PoolKey memory other = V4MinimalTypes.PoolKey(address(tA), address(tB), 500, 10, address(0x1234));
        vm.prank(address(pm));
        vm.expectRevert(OmegaProtectedLPHook.WrongHook.selector);
        hook.beforeInitialize(address(this), other, 1 << 96);
    }

    // ---------------------------------------------------------------- router limits

    function test_router_slippageAndDeadline() public {
        _approve(vault, dev1, address(tA), 1_000);
        _approve(vault, dev1, address(tB), 1_000);
        // pays 1000 but max0 = 999
        _execExpectRevert(
            vault,
            dev1,
            _addData(1_000, 999, 1_000),
            abi.encodeWithSelector(OmegaProtectedLiquidityRouter.SlippageExceeded.selector, 1_000, 999)
        );
        assertEq(_liq(address(vault)), 0);

        bytes memory late = abi.encodeCall(
            OmegaProtectedLiquidityRouter.addLiquidity, (key, TL, TU, uint128(10), 10, 10, uint64(block.timestamp - 1))
        );
        _execExpectRevert(vault, dev1, late, abi.encodeWithSelector(OmegaProtectedLiquidityRouter.Expired.selector));
    }

    function test_router_removeMinOutEnforced() public {
        _addFromVault(1_000);
        _execExpectRevert(
            vault,
            dev1,
            _removeData(100, 101, 0),
            abi.encodeWithSelector(OmegaProtectedLiquidityRouter.SlippageExceeded.selector, 100, 101)
        );
        assertEq(_liq(address(vault)), 1_000);
    }

    function test_unprotectedPool_noHook_isUnaffected() public {
        // the router itself works on hook-less pools too; the protection is a property of the hook
        V4MinimalTypes.PoolKey memory plain = V4MinimalTypes.PoolKey(address(tA), address(tB), 500, 10, address(0));
        pm.initialize(plain, 1 << 96);
        tA.mint(alice, 50);
        tB.mint(alice, 50);
        vm.startPrank(alice);
        tA.approve(address(lpRouter), 50);
        tB.approve(address(lpRouter), 50);
        lpRouter.addLiquidity(plain, TL, TU, 50, 50, 50, uint64(block.timestamp + 60));
        vm.stopPrank();
        assertEq(tA.balanceOf(address(pm)), 50);
    }
}
