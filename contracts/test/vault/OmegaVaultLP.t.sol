// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {VaultTestBase} from "./VaultTestBase.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {OmegaVaultTypes as T} from "../../src/vault/OmegaVaultTypes.sol";
import {MockPositionManager_TESTONLY} from "./mocks/PositionManager_TESTONLY.sol";
import {TestToken} from "./mocks/Tokens_TESTONLY.sol";

/// @notice LP_WITHDRAW (action type 10): protected-liquidity exits on exactly the signed terms. Uses the TEST-ONLY
///         mock verifier and position manager; the real ML-DSA-65 verifier and the real Uniswap v3
///         NonfungiblePositionManager are exercised in test/fork/ProtectedLiquidityFork.t.sol and
///         test/vault/CrossLanguageVectors.t.sol.
contract OmegaVaultLPTest is VaultTestBase {
    MockPositionManager_TESTONLY internal npm;
    TestToken internal t0;
    TestToken internal t1;
    uint256 internal constant ID = 7;
    uint128 internal constant L = 1_000_000;
    uint128 internal constant FEES = 500;
    uint128 internal constant MAX = type(uint128).max;

    function setUp() public override {
        super.setUp();
        npm = new MockPositionManager_TESTONLY();
        t0 = npm.token0();
        t1 = npm.token1();
        npm.mintPosition(creator, ID, L, FEES);
        vm.prank(creator);
        npm.safeTransferFrom(creator, address(vault), ID); // the user moves the position into the vault
        assertEq(npm.ownerOf(ID), address(vault));
    }

    function _terms(uint128 liquidity, uint256 min0, uint256 min1, uint128 max0, uint128 max1, bool burn_)
        internal
        view
        returns (T.LpWithdraw memory p)
    {
        p = T.LpWithdraw(liquidity, min0, min1, liquidity == 0 ? 0 : block.timestamp + 10 minutes, max0, max1, burn_);
    }

    function _hash(T.LpWithdraw memory p) internal pure returns (bytes32) {
        // independent re-implementation of OmegaVaultTypes.lpTermsHash
        return keccak256(
            abi.encode(
                keccak256(
                    "OmegaLpWithdraw(uint128 liquidity,uint256 amount0Min,uint256 amount1Min,uint256 deadline,uint128 amount0Max,uint128 amount1Max,bool burn)"
                ),
                p.liquidity,
                p.amount0Min,
                p.amount1Min,
                p.deadline,
                p.amount0Max,
                p.amount1Max,
                p.burn
            )
        );
    }

    function _lp(OmegaVault v, Key memory signer, address to, T.LpWithdraw memory p)
        internal
        view
        returns (T.Action memory a)
    {
        a = _base(v, signer, T.LP_WITHDRAW);
        a.asset = address(npm);
        a.amount = ID;
        a.recipient = to;
        a.dataHash = _hash(p);
    }

    /// Memory structs alias on assignment; tampering needs real copies.
    function _cp(T.Action memory a) internal pure returns (T.Action memory) {
        return abi.decode(abi.encode(a), (T.Action));
    }

    function _cpt(T.LpWithdraw memory p) internal pure returns (T.LpWithdraw memory) {
        return abi.decode(abi.encode(p), (T.LpWithdraw));
    }

    function _fullExit() internal view returns (T.LpWithdraw memory) {
        return _terms(L, L, 2 * uint256(L), MAX, MAX, true);
    }

    // =========================================================== happy paths

    function test_lp_fullExitToVault_decreaseCollectBurn() public {
        T.LpWithdraw memory p = _fullExit();
        T.Action memory a = _lp(vault, dev1, address(vault), p);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectEmit(address(vault));
        emit OmegaVault.Authorized(0, T.LP_WITHDRAW, dev1.kh, _actionDigest(address(vault), a));
        vm.expectEmit(address(vault));
        emit OmegaVault.LiquidityWithdrawn(address(npm), ID, address(vault), L, L + FEES, 2 * uint256(L) + FEES, true);
        vm.prank(relayer); // anyone may submit
        (uint256 got0, uint256 got1) = vault.withdrawLiquidity(a, au, p);
        assertEq(got0, L + FEES);
        assertEq(got1, 2 * uint256(L) + FEES);
        assertEq(t0.balanceOf(address(vault)), L + FEES, "principal + fees stay in the vault");
        assertEq(t1.balanceOf(address(vault)), 2 * uint256(L) + FEES);
        assertEq(npm.ownerOf(ID), address(0), "position burned");
        assertEq(npm.callCount(), 3);
        assertEq(npm.callLog(0), MockPositionManager_TESTONLY.decreaseLiquidity.selector);
        assertEq(npm.callLog(1), MockPositionManager_TESTONLY.collect.selector);
        assertEq(npm.callLog(2), MockPositionManager_TESTONLY.burn.selector);
        assertEq(vault.nonce(), 1);
    }

    function test_lp_collectFeesOnly_toExplicitRecipient_withFee() public {
        T.LpWithdraw memory p = _terms(0, 0, 0, MAX, 100, false);
        T.Action memory a = _lp(vault, dev1, alice, p);
        a.maxFee = 0.01 ether;
        uint256 r0 = relayer.balance;
        vm.prank(relayer);
        vault.withdrawLiquidity(a, _authFee(vault, dev1, a, 0.004 ether), p);
        assertEq(t0.balanceOf(alice), FEES);
        assertEq(t1.balanceOf(alice), 100, "amount1Max cap respected");
        assertEq(npm.ownerOf(ID), address(vault), "position stays protected");
        (uint128 liq,,) = npm.positions(ID);
        assertEq(liq, L, "no liquidity removed");
        assertEq(relayer.balance - r0, 0.004 ether);
        assertEq(npm.callCount(), 1);
    }

    function test_lp_partialDecreaseWithoutCollect_owedStaysInPosition() public {
        T.LpWithdraw memory p = _terms(L / 4, 0, 0, 0, 0, false);
        T.Action memory a = _lp(vault, dev1, address(vault), p);
        vault.withdrawLiquidity(a, _auth(vault, dev1, a), p);
        (uint128 liq, uint128 o0,) = npm.positions(ID);
        assertEq(liq, L - L / 4);
        assertEq(o0, FEES + L / 4);
        assertEq(t0.balanceOf(address(vault)), 0);
    }

    // =========================================================== tampering

    /// A relayer holding a valid signed payload changes one field at a time. Every change is refused and burns
    /// no nonce; the untouched payload then executes.
    function test_lp_everyTamperedFieldReverts() public {
        T.LpWithdraw memory p = _fullExit();
        T.Action memory a = _lp(vault, dev1, address(vault), p);
        T.Auth memory au = _auth(vault, dev1, a);
        MockPositionManager_TESTONLY other = new MockPositionManager_TESTONLY();
        T.Action memory x;
        T.LpWithdraw memory q;

        // ---- action fields (all inside the signed digest)
        x = _cp(a);
        x.asset = address(other);
        _expectRevert(x, au, p, OmegaVault.InvalidSignature.selector);
        x = _cp(a);
        x.amount = ID + 1;
        _expectRevert(x, au, p, OmegaVault.InvalidSignature.selector);
        x = _cp(a);
        x.recipient = makeAddr("thief");
        _expectRevert(x, au, p, OmegaVault.InvalidSignature.selector);
        x = _cp(a);
        x.maxFee = 1 ether;
        _expectRevert(x, _authFee(vault, dev1, a, 0), p, OmegaVault.InvalidSignature.selector);
        x = _cp(a);
        x.feeRecipient = makeAddr("feeThief");
        _expectRevert(x, au, p, OmegaVault.InvalidSignature.selector);
        x = _cp(a);
        x.expiry = a.expiry + 1;
        _expectRevert(x, au, p, OmegaVault.InvalidSignature.selector);
        x = _cp(a);
        x.nonce = 1;
        _expectRevert(x, au, p, OmegaVault.BadNonce.selector);
        x = _cp(a);
        x.deviceKeyHash = dev2.kh;
        _expectRevert(x, au, p, OmegaVault.KeyMismatch.selector);
        x = _cp(a);
        x.actionType = T.TRANSFER_NFT;
        _expectRevert(x, au, p, OmegaVault.WrongActionType.selector);
        // fee above the signed maximum
        _expectRevert(a, _authFee(vault, dev1, a, 1), p, OmegaVault.FeeTooHigh.selector);

        // ---- terms fields (bound through dataHash)
        q = _cpt(p);
        q.liquidity = L - 1;
        _expectRevert(a, au, q, OmegaVault.TermsMismatch.selector);
        q = _cpt(p);
        q.amount0Min = 0;
        _expectRevert(a, au, q, OmegaVault.TermsMismatch.selector);
        q = _cpt(p);
        q.amount1Min = 0;
        _expectRevert(a, au, q, OmegaVault.TermsMismatch.selector);
        q = _cpt(p);
        q.deadline = p.deadline + 1;
        _expectRevert(a, au, q, OmegaVault.TermsMismatch.selector);
        q = _cpt(p);
        q.amount0Max = 1;
        _expectRevert(a, au, q, OmegaVault.TermsMismatch.selector);
        q = _cpt(p);
        q.amount1Max = 1;
        _expectRevert(a, au, q, OmegaVault.TermsMismatch.selector);
        q = _cpt(p);
        q.burn = false;
        _expectRevert(a, au, q, OmegaVault.TermsMismatch.selector);
        // ... and recomputing dataHash for tampered terms breaks the signature instead
        q = _cpt(p);
        q.amount0Min = 0;
        x = _cp(a);
        x.dataHash = _hash(q);
        _expectRevert(x, au, q, OmegaVault.InvalidSignature.selector);

        // ---- signature itself
        T.Auth memory bad = _auth(vault, dev1, a);
        bad.signature[5] ^= 0x01;
        _expectRevert(a, bad, p, OmegaVault.InvalidSignature.selector);
        _expectRevert(a, T.Auth(attacker.pk, _sig(attacker, _actionDigest(address(vault), a)), 0), p, OmegaVault.KeyMismatch.selector);

        assertEq(vault.nonce(), 0, "no tampered attempt consumed the nonce");
        assertEq(npm.ownerOf(ID), address(vault));
        vault.withdrawLiquidity(a, au, p);
        assertEq(npm.ownerOf(ID), address(0));
    }

    function _expectRevert(T.Action memory a, T.Auth memory au, T.LpWithdraw memory p, bytes4 err) internal {
        vm.prank(relayer);
        vm.expectRevert(err);
        vault.withdrawLiquidity(a, au, p);
    }

    // =========================================================== replay / domain

    function test_lp_replayCrossVaultCrossChainExpiry() public {
        T.LpWithdraw memory p = _terms(L / 2, 0, 0, MAX, MAX, false);
        T.Action memory a = _lp(vault, dev1, address(vault), p);
        T.Auth memory au = _auth(vault, dev1, a);
        // another vault controlled by the same device key, holding its own position
        OmegaVault v2 = _createVault(dev1, rec, DELAY, bytes32("salt-lp-2"));
        npm.mintPosition(address(v2), ID + 1, L, 0);
        T.Action memory a2 = _cp(a);
        a2.amount = ID + 1; // even pointing at v2's own position the signature (bound to vault 1) fails
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        v2.withdrawLiquidity(a, au, p);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        v2.withdrawLiquidity(a2, au, p);
        // other chain id
        uint256 cid = block.chainid;
        vm.chainId(4663);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.withdrawLiquidity(a, au, p);
        vm.chainId(cid);
        // expired
        uint256 t = block.timestamp;
        vm.warp(a.expiry + 1);
        vm.expectRevert(OmegaVault.Expired.selector);
        vault.withdrawLiquidity(a, au, p);
        vm.warp(t);
        // executes once, then the identical payload is a replay
        vault.withdrawLiquidity(a, au, p);
        vm.expectRevert(OmegaVault.BadNonce.selector);
        vault.withdrawLiquidity(a, au, p);
    }

    function test_lp_revokedOrUnknownDeviceRefused() public {
        _enroll(vault, dev1, dev2, keccak256("c2"));
        T.LpWithdraw memory p = _fullExit();
        T.Action memory a = _lp(vault, attacker, address(vault), p);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.withdrawLiquidity(a, _auth(vault, attacker, a), p);
        _revoke(vault, dev1, dev2.kh);
        a = _lp(vault, dev2, address(vault), p);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.withdrawLiquidity(a, _auth(vault, dev2, a), p);
    }

    // =========================================================== canonical form

    function test_lp_recipientRules() public {
        T.LpWithdraw memory p = _fullExit();
        T.Action memory a = _lp(vault, dev1, address(0), p);
        vm.expectRevert(OmegaVault.InvalidRecipient.selector); // v3 NPM would keep the tokens (sweepable by anyone)
        vault.withdrawLiquidity(a, _auth(vault, dev1, a), p);
        a = _lp(vault, dev1, address(npm), p);
        vm.expectRevert(OmegaVault.InvalidRecipient.selector); // same: tokens left in the NPM
        vault.withdrawLiquidity(a, _auth(vault, dev1, a), p);
    }

    function test_lp_nonCanonicalActionAndTerms() public {
        T.LpWithdraw memory p = _fullExit();
        T.Action memory a = _lp(vault, dev1, address(vault), p);
        T.Action memory x = _cp(a);
        x.target = address(npm);
        _expectRevert(x, _auth(vault, dev1, x), p, OmegaVault.NonCanonical.selector);
        x = _cp(a);
        x.extra = bytes32(uint256(1));
        _expectRevert(x, _auth(vault, dev1, x), p, OmegaVault.NonCanonical.selector);
        x = _cp(a);
        x.asset = address(vault);
        _expectRevert(x, _auth(vault, dev1, x), p, OmegaVault.NonCanonical.selector);
        x = _cp(a);
        x.asset = address(0);
        _expectRevert(x, _auth(vault, dev1, x), p, OmegaVault.NonCanonical.selector);
        x = _cp(a);
        x.asset = makeAddr("eoaManager");
        _expectRevert(x, _auth(vault, dev1, x), p, OmegaVault.NotAContract.selector);

        T.LpWithdraw[5] memory bad;
        bad[0] = _terms(0, 1, 0, MAX, MAX, false); // floor without a decrease
        bad[1] = _terms(0, 0, 0, MAX, MAX, false);
        bad[1].deadline = block.timestamp + 1; // deadline without a decrease
        bad[2] = _fullExit();
        bad[2].deadline = 0; // decrease without deadline
        bad[3] = _fullExit();
        bad[3].deadline = a.expiry + 1; // deadline outlives the authorization
        bad[4] = _terms(0, 0, 0, 0, 0, false); // nothing to do
        for (uint256 i; i < bad.length; i++) {
            x = _lp(vault, dev1, address(vault), bad[i]);
            _expectRevert(x, _auth(vault, dev1, x), bad[i], OmegaVault.NonCanonical.selector);
        }
        assertEq(vault.nonce(), 0);
    }

    function test_lp_slippageAndDeadlineEnforcedAtomically() public {
        T.LpWithdraw memory p = _terms(L, L + 1, 0, MAX, MAX, false); // floor above what the position yields
        T.Action memory a = _lp(vault, dev1, address(vault), p);
        vm.expectRevert(bytes("Price slippage check"));
        vault.withdrawLiquidity(a, _auth(vault, dev1, a), p);
        p = _terms(L, 0, 0, MAX, MAX, false);
        a = _lp(vault, dev1, address(vault), p);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.warp(p.deadline + 1); // still before the action expiry (1 h), after the decrease deadline (10 min)
        vm.expectRevert(bytes("Transaction too old"));
        vault.withdrawLiquidity(a, au, p);
        assertEq(vault.nonce(), 0, "a failed exit rolls back the nonce too");
    }

    // =========================================================== nobody else can touch the position

    function test_lp_thirdPartiesCannotTouchPosition() public {
        address[3] memory who = [makeAddr("thief"), relayer, creator]; // creator = the user's own classical wallet
        for (uint256 i; i < who.length; i++) {
            vm.startPrank(who[i]);
            vm.expectRevert(bytes("Not approved"));
            npm.decreaseLiquidity(MockPositionManager_TESTONLY.DecreaseLiquidityParams(ID, 1, 0, 0, block.timestamp));
            vm.expectRevert(bytes("Not approved"));
            npm.collect(MockPositionManager_TESTONLY.CollectParams(ID, who[i], MAX, MAX));
            vm.expectRevert(bytes("Not approved"));
            npm.burn(ID);
            vm.expectRevert(bytes("auth"));
            npm.transferFrom(address(vault), who[i], ID);
            vm.expectRevert(bytes("auth"));
            npm.safeTransferFrom(address(vault), who[i], ID);
            vm.stopPrank();
        }
    }

    /// The v3 exit selectors (and every transfer / approval primitive) can never be allowlisted for EXECUTE,
    /// so the only vault-originated decrease/collect/burn is LP_WITHDRAW with decoded terms.
    function test_lp_executeCannotReachExitSelectors() public {
        bytes4[7] memory sels = [
            MockPositionManager_TESTONLY.decreaseLiquidity.selector,
            MockPositionManager_TESTONLY.collect.selector,
            MockPositionManager_TESTONLY.burn.selector,
            bytes4(0xac9650d8), // multicall(bytes[])
            bytes4(0x095ea7b3), // approve
            bytes4(0xa22cb465), // setApprovalForAll
            bytes4(0x23b872dd) // transferFrom
        ];
        assertEq(sels[0], bytes4(0x0c49ccbe));
        assertEq(sels[1], bytes4(0xfc6f7865));
        assertEq(sels[2], bytes4(0x42966c68));
        for (uint256 i; i < sels.length; i++) {
            assertTrue(vault.isForbiddenSelector(sels[i]));
            T.Action memory a = _base(vault, dev1, T.SET_CALL_PERMISSION);
            a.target = address(npm);
            a.extra = bytes32(sels[i]);
            a.amount = 1;
            T.Auth memory au = _auth(vault, dev1, a);
            vm.expectRevert(OmegaVault.ForbiddenSelector.selector);
            vault.setCallPermission(a, au);
        }
        // adding liquidity (mint / increaseLiquidity) stays allowlistable
        assertFalse(vault.isForbiddenSelector(0x88316456));
        assertFalse(vault.isForbiddenSelector(0x219f5d17));
    }

    /// An LP_WITHDRAW payload cannot be redirected into another action entry point.
    function test_lp_actionTypeIsBoundToEntryPoint() public {
        T.LpWithdraw memory p = _fullExit();
        T.Action memory a = _lp(vault, dev1, address(vault), p);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.WrongActionType.selector);
        vault.transferNft(a, au);
        vm.expectRevert(OmegaVault.WrongActionType.selector);
        vault.transfer(a, au);
        vm.expectRevert(OmegaVault.WrongActionType.selector);
        vault.execute(a, au, hex"0c49ccbe");
        // the position still leaves only through TRANSFER_NFT (type 9)
        T.Action memory t = _base(vault, dev1, T.TRANSFER_NFT);
        t.asset = address(npm);
        t.amount = ID;
        t.recipient = alice;
        vault.transferNft(t, _auth(vault, dev1, t));
        assertEq(npm.ownerOf(ID), alice);
    }
}
