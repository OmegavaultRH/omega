// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {VaultTestBase} from "../../vault/VaultTestBase.sol";
import {OmegaVault} from "../../../src/vault/OmegaVault.sol";
import {OmegaVaultFactory} from "../../../src/vault/OmegaVaultFactory.sol";
import {OmegaVaultTypes as T} from "../../../src/vault/OmegaVaultTypes.sol";
import {IPQVerifier} from "../../../src/vault/IPQVerifier.sol";
import {MLDSA65Verifier} from "../../../src/vault/MLDSA65Verifier.sol";
import {CallTarget_TESTONLY} from "../../vault/mocks/Targets_TESTONLY.sol";
import {
    AeWethLike_TESTONLY,
    GatewayLike_TESTONLY,
    ERC6909Like_TESTONLY,
    Erc165Says721_TESTONLY,
    GasBurningVerifier_TESTONLY
} from "./RT2VaultMocks_TESTONLY.sol";
import {ForkBlocks} from "../../utils/ForkBlocks.sol";

/// @notice Red-team round 2 (2026-12-15) against OmegaVault / OmegaVaultFactory / MLDSA65Verifier.
///         Test IDs RT2-V-xx. Mock PQ verifier unless stated.
contract RT2VaultTest is VaultTestBase {
    address internal thief = makeAddr("rt2-thief");

    // ------------------------------------------------------------------ helpers

    function _allowAction(OmegaVault v, address target, bytes4 sel) internal view returns (T.Action memory a) {
        a = _base(v, dev1, T.SET_CALL_PERMISSION);
        a.target = target;
        a.extra = bytes32(sel);
        a.amount = 1;
    }

    /// Device-signed allowlist + EXECUTE. Returns false if the vault refuses at any step.
    function _tryAllowAndExec(address target, bytes memory data, uint256 value) internal returns (bool) {
        T.Action memory a = _allowAction(vault, target, bytes4(data));
        try vault.setCallPermission(a, _auth(vault, dev1, a)) {}
        catch {
            return false;
        }
        T.Action memory e = _base(vault, dev1, T.EXECUTE);
        e.target = target;
        e.amount = value;
        e.dataHash = keccak256(data);
        try vault.execute(e, _auth(vault, dev1, e), data) {
            return true;
        } catch {
            return false;
        }
    }

    // ================================================================== RT2-V-01 deny-list: chain exit primitives

    /// Selectors that move vault-held value out WITHOUT any approval (the callee debits msg.sender = vault), i.e.
    /// exactly what `transfer` 0xa9059cbb does, or that are token-standard transfer / operator primitives VR-01 missed.
    function _rt2Selectors() internal pure returns (bytes4[10] memory s) {
        s = [
            bytes4(0x205c2878), // aeWETH withdrawTo(address,uint256): WETH on 4663 (proxy -> 0xc6b8…947e) has it
            0x7b3a3c8b, // L2GatewayRouter outboundTransfer(address,address,uint256,bytes): bridgeBurn from msg.sender
            0xd2ce7d65, // outboundTransfer(address,address,uint256,uint256,uint256,bytes) (same, 6-arg overload)
            0x25e16063, // ArbSys withdrawEth(address): 0x…64 has code 0xfe on 4663, so it passes the code check
            0x928c169a, // ArbSys sendTxToL1(address,bytes): value + arbitrary L1 call from the vault's identity
            0x095bcdb6, // ERC-6909 transfer(address,uint256,uint256) (v4 PoolManager claims)
            0xfe99049a, // ERC-6909 transferFrom(address,address,uint256,uint256)
            0x426a8493, // ERC-6909 approve(address,uint256,uint256)
            0x558a7297, // ERC-6909 setOperator(address,bool): unlimited operator over every id
            0xbe45fd62 // ERC-223 transfer(address,uint256,bytes)
        ];
    }

    function test_RT2V01_chainExitAndErc6909SelectorsForbidden() public {
        bytes4[10] memory sels = _rt2Selectors();
        CallTarget_TESTONLY tgt = new CallTarget_TESTONLY();
        for (uint256 i; i < sels.length; i++) {
            assertTrue(vault.isForbiddenSelector(sels[i]), vm.toString(abi.encodePacked(sels[i])));
            T.Action memory a = _allowAction(vault, address(tgt), sels[i]);
            T.Auth memory au = _auth(vault, dev1, a);
            vm.expectRevert(OmegaVault.ForbiddenSelector.selector);
            vault.setCallPermission(a, au);
        }
    }

    /// PoC: WETH.withdrawTo(thief, all) through EXECUTE empties the vault's WETH as ETH to any address, outside the
    /// TRANSFER review screen. Before the fix this succeeded (thief +5 ETH).
    function test_RT2V01_aeWethWithdrawTo_drainBlocked() public {
        AeWethLike_TESTONLY weth = new AeWethLike_TESTONLY();
        weth.depositTo{value: 5 ether}(address(vault));
        bool ok = _tryAllowAndExec(address(weth), abi.encodeCall(AeWethLike_TESTONLY.withdrawTo, (thief, 5 ether)), 0);
        assertFalse(ok, "EXECUTE withdrawTo must be refused");
        assertEq(thief.balance, 0);
        assertEq(weth.balanceOf(address(vault)), 5 ether);
    }

    /// PoC: L2GatewayRouter.outboundTransfer burns the vault's bridged tokens (no approval) and credits an L1 address.
    function test_RT2V01_gatewayOutboundTransfer_drainBlocked() public {
        GatewayLike_TESTONLY gw = new GatewayLike_TESTONLY();
        gw.mint(address(vault), 1_000e6);
        bytes memory data = abi.encodeWithSelector(bytes4(0x7b3a3c8b), address(0xA11), thief, uint256(1_000e6), bytes(""));
        assertFalse(_tryAllowAndExec(address(gw), data, 0));
        assertEq(gw.l1Credit(thief), 0);
        assertEq(gw.l2Balance(address(vault)), 1_000e6);
    }

    /// PoC: ERC-6909 setOperator(thief, true) = unlimited operator over every claim id; thief then pulls them.
    function test_RT2V01_erc6909SetOperator_drainBlocked() public {
        ERC6909Like_TESTONLY c = new ERC6909Like_TESTONLY();
        c.mint(address(vault), 7, 1e18);
        assertFalse(_tryAllowAndExec(address(c), abi.encodeCall(ERC6909Like_TESTONLY.setOperator, (thief, true)), 0));
        vm.prank(thief);
        vm.expectRevert();
        c.transferFrom(address(vault), thief, 7, 1e18);
        assertEq(c.balanceOf(address(vault), 7), 1e18);
    }

    /// Fork PoC on a local anvil fork of 4663 with the REAL WETH (aeWETH proxy) and the REAL ArbSys / L2GatewayRouter
    /// addresses. Opt-in: anvil --fork-url https://rpc.mainnet.chain.robinhood.com --port 8820 &&
    ///   OMEGA_FORK=1 OMEGA_FORK_RPC=http://127.0.0.1:8820 forge test --match-test test_fork_RT2V01 -vv
    function test_fork_RT2V01_realWeth_withdrawTo_andBridgeTargets() public {
        if (!vm.envOr("OMEGA_FORK", false)) return;
        ForkBlocks.select(vm.envOr("OMEGA_FORK_RPC", string("rh_mainnet")), 4663);
        address WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
        address ARBSYS = 0x0000000000000000000000000000000000000064;
        address GATEWAY = 0x1E324B9316138CA9a73F960213621AD1aaf01B89;
        // fresh mock verifier + factory + vault on the fork (the mock is NOT a security component, see VaultTestBase)
        setUp();
        assertGt(ARBSYS.code.length, 0, "ArbSys has placeholder code on 4663, so SET_CALL_PERMISSION accepts it");
        vm.deal(address(this), 5 ether);
        (bool d,) = WETH.call{value: 5 ether}(abi.encodeWithSignature("depositTo(address)", address(vault)));
        assertTrue(d);
        uint256 t0 = thief.balance;
        bool ok = _tryAllowAndExec(WETH, abi.encodeWithSelector(bytes4(0x205c2878), thief, uint256(5 ether)), 0);
        assertFalse(ok, "real aeWETH withdrawTo via EXECUTE must be refused");
        assertEq(thief.balance, t0);
        // the bridge exits cannot even be allowlisted
        T.Action memory a = _allowAction(vault, ARBSYS, 0x25e16063);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.ForbiddenSelector.selector);
        vault.setCallPermission(a, au);
        a = _allowAction(vault, GATEWAY, 0x7b3a3c8b);
        au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.ForbiddenSelector.selector);
        vault.setCallPermission(a, au);
    }

    // ================================================================== RT2-V-02 relayer fee capture (feeRecipient 0)

    /// feeRecipient = 0 means "whoever submits". Anyone who sees the signed payload first (a copied relayer request,
    /// a leaked handoff) can submit it with fee = maxFee and keep the fee. Bounded by the signed maxFee; the action
    /// itself is unchanged. With a signed feeRecipient the copier gains nothing.
    function test_RT2V02_feeRecipientZero_copierTakesMaxFee_signedRecipientDefends() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        a.maxFee = 0.01 ether;
        T.Auth memory au = _authFee(vault, dev1, a, 0.01 ether);
        vm.prank(thief);
        vault.transfer(a, au);
        assertEq(thief.balance, 0.01 ether, "copier kept the relayer fee");

        T.Action memory b = _transferAction(vault, dev1, address(0), 1 ether, alice);
        b.maxFee = 0.01 ether;
        b.feeRecipient = relayer;
        T.Auth memory bu = _authFee(vault, dev1, b, 0.01 ether);
        vm.prank(thief);
        vault.transfer(b, bu);
        assertEq(thief.balance, 0.01 ether, "nothing more for the copier");
        assertEq(relayer.balance, 0.01 ether);
    }

    // ================================================================== RT2-V-03 ERC-165 probe starvation

    /// APPROVE probes ERC-165 with a 30,000-gas staticcall and treats failure as "not an NFT". If a submitter could
    /// pick a gas limit that starves the probe (63/64 rule) but still completes, NotFungible would be bypassed.
    /// The probe runs BEFORE the ~7.2M-gas ML-DSA verify, so at probe time far more than 30,000 x 64/63 is left.
    /// Sweep: no gas limit yields a successful APPROVE of a token that reports ERC-721.
    function test_RT2V03_erc165ProbeCannotBeStarvedByGasLimit() public {
        GasBurningVerifier_TESTONLY gv = new GasBurningVerifier_TESTONLY(IPQVerifier(address(mock)), 7_000_000);
        factory = new OmegaVaultFactory(IPQVerifier(address(gv)));
        OmegaVault v = _createVault(dev1, rec, DELAY, bytes32("rt2-v03"));
        Erc165Says721_TESTONLY tok = new Erc165Says721_TESTONLY();
        T.Action memory a = _base(v, dev1, T.APPROVE);
        a.asset = address(tok);
        a.recipient = thief;
        a.amount = 5;
        T.Auth memory au = _auth(v, dev1, a);
        bytes memory cd = abi.encodeCall(OmegaVault.approve, (a, au));
        uint256 successes;
        for (uint256 g = 20_000; g <= 7_400_000; g += 36_500) {
            (bool ok,) = address(v).call{gas: g}(cd);
            if (ok) successes++;
        }
        assertEq(successes, 0);
        assertEq(tok.allowance(address(v), thief), 0);
        // with ample gas it is the probe that refuses it
        vm.expectRevert(OmegaVault.NotFungible.selector);
        v.approve(a, au);
    }

    // ================================================================== RT2-V-04 cross-factory / cross-version replay

    /// Possession proofs are bound to the CREATE2 address, which includes the factory address. A second factory
    /// (a redeploy, another version, the same verifier) cannot reuse proofs published for the first one.
    function test_RT2V04_possessionProofsDoNotReplayAcrossFactories() public {
        OmegaVaultFactory f2 = new OmegaVaultFactory(IPQVerifier(address(mock)));
        address p1 = factory.predictVault(dev1.kh, rec.kh, DELAY, bytes32("x"));
        address p2 = f2.predictVault(dev1.kh, rec.kh, DELAY, bytes32("x"));
        assertTrue(p1 != p2);
        OmegaVaultFactory.CreateParams memory p;
        p.device = T.KeyProof(dev1.pk, _sig(dev1, _possession(p1, T.ROLE_DEVICE, dev1.kh, CHALLENGE)));
        p.recovery = T.KeyProof(rec.pk, _sig(rec, _possession(p1, T.ROLE_RECOVERY, rec.kh, CHALLENGE)));
        p.challengeHash = CHALLENGE;
        p.recoveryDelay = DELAY;
        p.userSalt = bytes32("x");
        vm.expectRevert(OmegaVaultFactory.InvalidSignature.selector);
        f2.createVault(p);
        factory.createVault(p); // valid where it was made
        // and an action digest signed for vault 1 is useless on the twin vault of factory 2
        p.device.signature = _sig(dev1, _possession(p2, T.ROLE_DEVICE, dev1.kh, CHALLENGE));
        p.recovery.signature = _sig(rec, _possession(p2, T.ROLE_RECOVERY, rec.kh, CHALLENGE));
        OmegaVault v2 = OmegaVault(payable(f2.createVault(p)));
        vm.deal(address(v2), 1 ether);
        OmegaVault v1 = OmegaVault(payable(p1));
        T.Action memory a = _transferAction(v1, dev1, address(0), 1 ether, thief);
        T.Auth memory au = _auth(v1, dev1, a);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        v2.transfer(a, au);
    }

    // ================================================================== RT2-V-05 stolen recovery key

    /// A stolen recovery key can re-initiate after every cancel (each cancel costs the user a device signature and
    /// ~7M gas). ROTATE_RECOVERY ends it: the old recovery key is dead and the pending request is cleared.
    function test_RT2V05_stolenRecoveryKey_reinitiateLoop_endedByRotate() public {
        for (uint256 i; i < 3; i++) {
            T.RecoveryRequest memory r = T.RecoveryRequest(attacker.kh, keccak256(abi.encode("c", i)), vault.recoveryNonce(), uint64(block.timestamp + 1 days));
            vault.initiateRecovery(
                r,
                T.KeyProof(rec.pk, _sig(rec, _recoveryDigest(address(vault), rec.kh, r))),
                T.KeyProof(attacker.pk, _sig(attacker, _possession(address(vault), T.ROLE_DEVICE, attacker.kh, r.challengeHash)))
            );
            T.Action memory c = _base(vault, dev1, T.CANCEL_RECOVERY);
            c.dataHash = attacker.kh;
            vault.cancelRecovery(c, _auth(vault, dev1, c));
        }
        // re-initiate once more, then the user rotates the recovery key
        T.RecoveryRequest memory r2 = T.RecoveryRequest(attacker.kh, bytes32("c9"), vault.recoveryNonce(), uint64(block.timestamp + 1 days));
        vault.initiateRecovery(
            r2,
            T.KeyProof(rec.pk, _sig(rec, _recoveryDigest(address(vault), rec.kh, r2))),
            T.KeyProof(attacker.pk, _sig(attacker, _possession(address(vault), T.ROLE_DEVICE, attacker.kh, r2.challengeHash)))
        );
        Key memory rec2 = _key("recovery-2");
        T.Action memory ro = _base(vault, dev1, T.ROTATE_RECOVERY);
        ro.dataHash = rec2.kh;
        ro.amount = 3 days;
        ro.extra = bytes32("rot");
        vault.rotateRecovery(
            ro, _auth(vault, dev1, ro), T.KeyProof(rec2.pk, _sig(rec2, _possession(address(vault), T.ROLE_RECOVERY, rec2.kh, ro.extra)))
        );
        (, uint64 executeAfter) = vault.pendingRecovery();
        assertEq(executeAfter, 0, "pending attacker recovery cleared");
        vm.warp(block.timestamp + 90 days);
        vm.expectRevert(OmegaVault.NoPendingRecovery.selector);
        vault.finalizeRecovery();
        T.RecoveryRequest memory r3 = T.RecoveryRequest(attacker.kh, bytes32("c10"), vault.recoveryNonce(), uint64(block.timestamp + 1 days));
        T.KeyProof memory oldRec = T.KeyProof(rec.pk, _sig(rec, _recoveryDigest(address(vault), rec.kh, r3)));
        T.KeyProof memory nd =
            T.KeyProof(attacker.pk, _sig(attacker, _possession(address(vault), T.ROLE_DEVICE, attacker.kh, r3.challengeHash)));
        vm.expectRevert(OmegaVault.KeyMismatch.selector);
        vault.initiateRecovery(r3, oldRec, nd);
    }

    // ================================================================== RT2-V-06 worst-case verify gas (real verifier)

    /// Relayer / block-gas griefing: the only free inputs in a vault signature are c̃ (48 B), z and the hints. A
    /// random c̃ makes SampleInBall + the full w'1 recomputation run (no early exit) and fail at the final compare;
    /// this is the most expensive path an attacker can force without breaking SHAKE. Malformed z / hints exit early.
    /// Two verifies per tx (createVault, ENROLL, initiateRecovery) must stay far below the 32M per-tx limit.
    function test_RT2V06_worstCaseVerifyGas_realVerifier() public {
        MLDSA65Verifier ver = new MLDSA65Verifier();
        string memory j = vm.readFile(string.concat(vm.projectRoot(), "/test/vault/vectors/mldsa65-noble.json"));
        bytes memory pk = vm.parseJsonBytes(j, ".vectors[0].pk");
        bytes memory m = vm.parseJsonBytes(j, ".vectors[0].msg");
        bytes memory sig = vm.parseJsonBytes(j, ".vectors[0].sig");
        assertTrue(ver.verify(pk, m, sig));
        uint256 maxGas;
        for (uint256 i; i < 6; i++) {
            bytes memory s = bytes.concat(sig); // copy
            bytes32 r = keccak256(abi.encode("ctilde", i));
            for (uint256 k; k < 32; k++) s[k] = r[k];
            uint256 g0 = gasleft();
            bool ok = ver.verify(pk, m, s);
            uint256 used = g0 - gasleft();
            assertFalse(ok);
            if (used > maxGas) maxGas = used;
        }
        // malformed z (out of range in the first coefficient): early reject, cheap
        bytes memory bad = bytes.concat(sig);
        bad[48] = 0xff;
        bad[49] = 0xff;
        bad[50] = 0x0f;
        uint256 g1 = gasleft();
        assertFalse(ver.verify(pk, m, bad));
        uint256 badGas = g1 - gasleft();
        emit log_named_uint("max verify gas, random c-tilde", maxGas);
        emit log_named_uint("verify gas, malformed z", badGas);
        assertLt(maxGas, 9_500_000);
        assertLt(2 * maxGas + 1_000_000, 32_000_000);
    }
}
