// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {VaultTestBase} from "../../vault/VaultTestBase.sol";
import {OmegaVault} from "../../../src/vault/OmegaVault.sol";
import {OmegaVaultTypes as T} from "../../../src/vault/OmegaVaultTypes.sol";
import {MockVerifier_TESTONLY} from "../../vault/mocks/MockVerifier_TESTONLY.sol";

/// Handler: an honest device (signs only what the owner wants), the honest recovery key, and an attacker who holds
/// its own registered (but never enrolled) ML-DSA key, sees every honest signature and can call anything.
contract RT4VaultHandler is Test {
    OmegaVault public vault;
    MockVerifier_TESTONLY internal mock;
    VaultTestBase.Key internal honest; // current honest signing device
    VaultTestBase.Key internal rec;
    VaultTestBase.Key internal atk;
    VaultTestBase.Key[4] internal fresh; // honest keys for recovery / enrollment (each used once)
    uint256 internal freshUsed;
    address[3] internal payees = [makeAddr("payee-1"), makeAddr("payee-2"), makeAddr("payee-3")];
    address internal relayer = makeAddr("rt4-relayer");
    address internal thief = makeAddr("rt4-thief");

    // ghosts
    uint256 public honestOut; // ETH the owner signed away (transfers + fees)
    uint256 public deposits;
    uint256 public authorizedActions; // successful signed actions (nonce must equal this)
    uint256 public attackerSuccesses;
    T.Action internal lastA;
    T.Auth internal lastAuth;
    bool internal haveLast;

    constructor(
        OmegaVault v,
        MockVerifier_TESTONLY m,
        VaultTestBase.Key memory h,
        VaultTestBase.Key memory r,
        VaultTestBase.Key memory a,
        VaultTestBase.Key[4] memory f
    ) {
        vault = v;
        mock = m;
        honest = h;
        rec = r;
        atk = a;
        for (uint256 i = 0; i < 4; i++) fresh[i] = f[i];
        vm.deal(thief, 10 ether);
    }

    function _sig(VaultTestBase.Key memory k, bytes32 digest) internal pure returns (bytes memory) {
        return abi.encodePacked(keccak256(abi.encode("OMEGA_MOCK_PQ_TESTONLY", k.secret, abi.encodePacked(digest))), new bytes(3277));
    }

    function _transfer(VaultTestBase.Key memory k, uint256 amount, address to, uint256 maxFee)
        internal
        view
        returns (T.Action memory a)
    {
        a.actionType = T.TRANSFER;
        a.deviceKeyHash = k.kh;
        a.amount = amount;
        a.recipient = to;
        a.maxFee = maxFee;
        a.nonce = vault.nonce();
        a.expiry = uint64(block.timestamp + 1 hours);
    }

    // ------------------------------------------------------------ honest owner
    function honestTransfer(uint256 amount, uint256 p, uint256 fee) public {
        amount = bound(amount, 1, 1 ether);
        fee = bound(fee, 0, 0.001 ether);
        if (address(vault).balance < amount + fee || !vault.isDeviceActive(honest.kh)) return;
        T.Action memory a = _transfer(honest, amount, payees[p % 3], fee);
        T.Auth memory au = T.Auth(honest.pk, _sig(honest, vault.actionDigest(a)), fee);
        vm.prank(relayer);
        vault.transfer(a, au);
        honestOut += amount + fee;
        authorizedActions++;
        lastA = a;
        lastAuth = au;
        haveLast = true;
    }

    function deposit(uint96 amount) public {
        amount = uint96(bound(amount, 1, 5 ether));
        vm.deal(address(this), amount);
        (bool ok,) = address(vault).call{value: amount}("");
        require(ok);
        deposits += amount;
    }

    // ------------------------------------------------------------ attacker
    function attackerSignsOwnTransfer(uint256 amount) public {
        T.Action memory a = _transfer(atk, bound(amount, 1, 1 ether), thief, 0);
        T.Auth memory au = T.Auth(atk.pk, _sig(atk, vault.actionDigest(a)), 0);
        vm.prank(thief);
        try vault.transfer(a, au) {
            attackerSuccesses++;
        } catch {}
    }

    /// The owner signs a payment; the attacker front-runs with an edited copy (recipient, amount, fee, signer key).
    function attackerEditsHonestSignature(uint256 amount, uint8 field, uint256 fee) public {
        if (!vault.isDeviceActive(honest.kh)) return;
        T.Action memory a = _transfer(honest, bound(amount, 1, 0.5 ether), payees[0], 0.0001 ether);
        bytes memory sig = _sig(honest, vault.actionDigest(a));
        uint8 f = field % 5;
        if (f == 0) a.recipient = thief;
        else if (f == 1) a.amount = a.amount + 1;
        else if (f == 2) a.maxFee = 1 ether;
        else if (f == 3) a.feeRecipient = thief;
        else a.asset = address(0xdead);
        T.Auth memory au = T.Auth(honest.pk, sig, bound(fee, 0, 2 ether));
        vm.prank(thief);
        try vault.transfer(a, au) {
            attackerSuccesses++;
        } catch {}
    }

    /// Fee above the signed maxFee with an untouched action.
    function attackerInflatesFee(uint256 amount, uint256 fee) public {
        if (!vault.isDeviceActive(honest.kh)) return;
        T.Action memory a = _transfer(honest, bound(amount, 1, 0.5 ether), payees[1], 0.0001 ether);
        T.Auth memory au = T.Auth(honest.pk, _sig(honest, vault.actionDigest(a)), bound(fee, 0.0001 ether + 1, 5 ether));
        vm.prank(thief);
        try vault.transfer(a, au) {
            attackerSuccesses++;
        } catch {}
    }

    function attackerReplaysLast() public {
        if (!haveLast) return;
        vm.prank(thief);
        try vault.transfer(lastA, lastAuth) {
            attackerSuccesses++;
        } catch {}
    }

    /// Recovery with the attacker's key as "recovery key", or the honest recovery signature re-targeted.
    function attackerRecovery(bool retarget) public {
        if (_pending()) return;
        VaultTestBase.Key memory signer = retarget ? rec : atk;
        T.RecoveryRequest memory r = T.RecoveryRequest(atk.kh, keccak256("c"), vault.recoveryNonce(), uint64(block.timestamp + 600));
        bytes memory sig = _sig(signer, vault.recoveryDigest(r));
        if (retarget) {
            // the honest recovery key signed a request for a DIFFERENT new device; the attacker swaps in its own key
            T.RecoveryRequest memory honestR = T.RecoveryRequest(fresh[0].kh, keccak256("c"), vault.recoveryNonce(), uint64(block.timestamp + 600));
            sig = _sig(rec, vault.recoveryDigest(honestR));
        }
        T.KeyProof memory rp = T.KeyProof(signer.pk, sig);
        T.KeyProof memory np = T.KeyProof(atk.pk, _sig(atk, vault.possessionDigest(T.ROLE_DEVICE, atk.kh, keccak256("c"))));
        vm.prank(thief);
        try vault.initiateRecovery(r, rp, np) {
            attackerSuccesses++;
        } catch {}
    }

    function anyoneFinalizes() public {
        vm.prank(thief);
        try vault.finalizeRecovery() {
            // only an honest recovery can be pending (see invariant); the new honest device takes over
            for (uint256 i = 0; i < 4; i++) {
                if (vault.isDeviceActive(fresh[i].kh)) honest = fresh[i];
            }
        } catch {}
    }

    /// Arbitrary calldata from the attacker (random selector + payload).
    function attackerRawCall(bytes4 sel, bytes calldata payload, uint256 value) public {
        value = bound(value, 0, 1 ether);
        vm.prank(thief);
        (bool ok,) = address(vault).call{value: value}(abi.encodePacked(sel, payload));
        if (ok && value > 0 && sel == bytes4(0)) deposits += value; // plain ETH with empty-ish data
        else if (ok && value > 0) deposits += value;
    }

    // ------------------------------------------------------------ honest recovery (lost device) and cancel
    function honestRecovery() public {
        if (_pending() || freshUsed >= 4) return;
        VaultTestBase.Key memory nk = fresh[freshUsed++];
        T.RecoveryRequest memory r = T.RecoveryRequest(nk.kh, keccak256(abi.encode("ch", freshUsed)), vault.recoveryNonce(), uint64(block.timestamp + 600));
        T.KeyProof memory rp = T.KeyProof(rec.pk, _sig(rec, vault.recoveryDigest(r)));
        T.KeyProof memory np = T.KeyProof(nk.pk, _sig(nk, vault.possessionDigest(T.ROLE_DEVICE, nk.kh, r.challengeHash)));
        vm.prank(relayer);
        vault.initiateRecovery(r, rp, np);
    }

    function honestCancelsRecovery() public {
        (bytes32 pendingKey, uint64 pendingAt) = vault.pendingRecovery();
        if (pendingAt == 0 || !vault.isDeviceActive(honest.kh)) return;
        T.Action memory a;
        a.actionType = T.CANCEL_RECOVERY;
        a.deviceKeyHash = honest.kh;
        a.dataHash = pendingKey;
        a.nonce = vault.nonce();
        a.expiry = uint64(block.timestamp + 1 hours);
        vm.prank(relayer);
        vault.cancelRecovery(a, T.Auth(honest.pk, _sig(honest, vault.actionDigest(a)), 0));
        authorizedActions++;
    }

    function _pending() internal view returns (bool) {
        (, uint64 at) = vault.pendingRecovery();
        return at != 0;
    }

    function warp(uint32 dt) public {
        vm.warp(block.timestamp + bound(dt, 1, 10 days));
    }

    function attackerKey() external view returns (bytes32) {
        return atk.kh;
    }

    function recoveryKey() external view returns (bytes32) {
        return rec.kh;
    }

    function freshKey(uint256 i) external view returns (bytes32) {
        return fresh[i].kh;
    }
}

/// Red team round 4: vault invariant campaign (the vault had unit, fuzz and symbolic tests but no stateful suite).
/// The ML-DSA verifier is the keyed TEST-ONLY mock (unforgeable without the key's secret), so every property below is
/// about the vault's own logic; the real verifier is covered by the ACVP / cross-language vectors and the symbolic
/// suite (contracts/halmos).
contract RT4VaultInvariantTest is VaultTestBase {
    RT4VaultHandler internal h;
    uint256 internal start;

    function setUp() public override {
        super.setUp();
        Key[4] memory f = [_key("fresh-0"), _key("fresh-1"), _key("fresh-2"), _key("fresh-3")];
        h = new RT4VaultHandler(vault, mock, dev1, rec, attacker, f);
        start = address(vault).balance;
        targetContract(address(h));
        excludeSender(address(vault));
    }

    /// ETH only leaves through payments the owner signed: balance == start + deposits - signed payments (+ fees).
    function invariant_vault_ethMovesOnlyBySignedPayments() public view {
        assertEq(address(vault).balance, start + h.deposits() - h.honestOut());
    }

    function invariant_vault_attackerNeverSucceeds() public view {
        assertEq(h.attackerSuccesses(), 0);
        assertFalse(vault.isDeviceActive(h.attackerKey()));
    }

    function invariant_vault_nonceCountsAuthorizedActions() public view {
        assertEq(vault.nonce(), h.authorizedActions());
    }

    function invariant_vault_atLeastOneDeviceAndRecoveryKeyFixed() public view {
        assertGe(vault.activeDeviceCount(), 1);
        assertEq(vault.recoveryKeyHash(), h.recoveryKey());
        (bytes32 nk, uint64 at) = vault.pendingRecovery();
        if (at != 0) {
            bool honestTarget = nk == h.freshKey(0) || nk == h.freshKey(1) || nk == h.freshKey(2) || nk == h.freshKey(3);
            assertTrue(honestTarget, "pending recovery to a key the recovery holder did not sign for");
        }
    }
}
