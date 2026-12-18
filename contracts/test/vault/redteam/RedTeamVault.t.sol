// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {VaultTestBase} from "../VaultTestBase.sol";
import {console} from "forge-std/console.sol";
import {OmegaVault} from "../../../src/vault/OmegaVault.sol";
import {OmegaVaultFactory} from "../../../src/vault/OmegaVaultFactory.sol";
import {OmegaVaultTypes as T} from "../../../src/vault/OmegaVaultTypes.sol";
import {OmegaPQKeyCheck} from "../../../src/vault/OmegaPQKeyCheck.sol";
import {MLDSA65Verifier} from "../../../src/vault/MLDSA65Verifier.sol";
import {IPQVerifier} from "../../../src/vault/IPQVerifier.sol";
import {TestToken, ReentrantToken, NoReturnToken} from "../mocks/Tokens_TESTONLY.sol";
import {TestNFT_TESTONLY} from "../mocks/NFTs_TESTONLY.sol";
import {CallTarget_TESTONLY} from "../mocks/Targets_TESTONLY.sol";
import {
    ERC777Like_TESTONLY,
    ERC677Like_TESTONLY,
    ERC1155Like_TESTONLY,
    ERC721WithAllowanceView_TESTONLY,
    Hybrid404_TESTONLY,
    GasBurnerERC165_TESTONLY,
    ReturnBombERC165_TESTONLY,
    ReturnBombRecipient_TESTONLY
} from "./RedTeamMocks_TESTONLY.sol";

/// @notice TEST ONLY harness: exposes OmegaPQKeyCheck on calldata.
contract KeyCheckHarness_TESTONLY {
    function largeT1Count(bytes calldata pk) external pure returns (uint256) {
        return OmegaPQKeyCheck.largeT1Count(pk);
    }

    function isAcceptable(bytes calldata pk) external pure returns (bool) {
        return OmegaPQKeyCheck.isAcceptable(pk);
    }
}

/// @notice RED TEAM PoCs and regression tests for OmegaVault / OmegaVaultFactory.
///         Test IDs VR-xx. Mock PQ verifier unless stated.
contract RedTeamVaultTest is VaultTestBase {
    address internal thief = makeAddr("thief");
    KeyCheckHarness_TESTONLY internal kc;

    function setUp() public override {
        super.setUp();
        kc = new KeyCheckHarness_TESTONLY();
    }

    // ------------------------------------------------------------------ helpers

    function _allowAction(address target, bytes4 sel) internal view returns (T.Action memory a) {
        a = _base(vault, dev1, T.SET_CALL_PERMISSION);
        a.target = target;
        a.extra = bytes32(sel);
        a.amount = 1;
    }

    function _exec(address target, bytes memory data) internal returns (bytes memory) {
        T.Action memory a = _base(vault, dev1, T.EXECUTE);
        a.target = target;
        a.dataHash = keccak256(data);
        return vault.execute(a, _auth(vault, dev1, a), data);
    }

    function _approveAction(address asset, address spender, uint256 amount) internal view returns (T.Action memory a) {
        a = _base(vault, dev1, T.APPROVE);
        a.asset = asset;
        a.recipient = spender;
        a.amount = amount;
    }

    // ================================================================== VR-01 EXECUTE denylist gaps

    /// Token-standard transfer / approval primitives that are equivalent to TRANSFER / APPROVE /
    /// TRANSFER_NFT must not be allowlistable (threat model A13: no unlimited approval via the vault).
    function test_VR01_tokenStandardSelectorsAreForbidden() public {
        bytes4[17] memory sels = [
            bytes4(0xf242432a), // ERC-1155 safeTransferFrom
            0x2eb2c2d6, // ERC-1155 safeBatchTransferFrom
            0x9bd9bbc6, // ERC-777 send
            0x62ad1b83, // ERC-777 operatorSend
            0x959b8c3f, // ERC-777 authorizeOperator (unlimited operator = unlimited approval)
            0x4000aea0, // ERC-677 / ERC-1363 transferAndCall(address,uint256,bytes)
            0x1296ee62, // ERC-1363 transferAndCall(address,uint256)
            0xd8fbe994, // ERC-1363 transferFromAndCall(address,address,uint256)
            0xc1d34b89, // ERC-1363 transferFromAndCall(address,address,uint256,bytes)
            0x3177029f, // ERC-1363 approveAndCall(address,uint256)
            0xcae9ca51, // approveAndCall(address,uint256,bytes)
            0xd73dd623, // increaseApproval(address,uint256) (pre-OZ-v2 tokens)
            0x5ae401dc, // multicall(uint256,bytes[]) (SwapRouter02, self-delegatecall)
            0x1f0464d1, // multicall(bytes32,bytes[]) (SwapRouter02, self-delegatecall)
            0x2b67b570, // Permit2 permit(address,PermitSingle,bytes)
            0x2a2d80d1, // Permit2 permit(address,PermitBatch,bytes)
            0x00000000 // zero selector (VR-05: client refuses it; fallback-routed calls)
        ];
        CallTarget_TESTONLY tgt = new CallTarget_TESTONLY();
        for (uint256 i; i < sels.length; i++) {
            assertTrue(vault.isForbiddenSelector(sels[i]), vm.toString(abi.encodePacked(sels[i])));
            T.Action memory a = _allowAction(address(tgt), sels[i]);
            T.Auth memory au = _auth(vault, dev1, a);
            vm.expectRevert(OmegaVault.ForbiddenSelector.selector);
            vault.setCallPermission(a, au);
        }
    }

    function _tsForbidden() internal view returns (bytes4[] memory out) {
        string memory j = vm.readFile(string.concat(vm.projectRoot(), "/../packages/crypto/test-vectors/auth-payload.json"));
        string[] memory xs = vm.parseJsonStringArray(j, ".spec.forbiddenExecuteSelectors");
        out = new bytes4[](xs.length);
        for (uint256 i; i < xs.length; i++) {
            out[i] = bytes4(vm.parseBytes(xs[i]));
        }
    }

    /// VR-04 parity: the TypeScript client's FORBIDDEN_EXECUTE_SELECTORS (from the shared vector file)
    /// and OmegaVault.isForbiddenSelector agree on every listed selector ...
    function test_VR04_forbiddenSelectorParity_listed() public view {
        bytes4[] memory f = _tsForbidden();
        assertEq(f.length, 41); // 31 + 10 (red-team RT2-V-01)
        for (uint256 i; i < f.length; i++) {
            assertTrue(vault.isForbiddenSelector(f[i]), vm.toString(abi.encodePacked(f[i])));
        }
    }

    /// ... and on random selectors (so the contract forbids nothing the client would build).
    function testFuzz_VR04_forbiddenSelectorParity(bytes4 s) public view {
        bytes4[] memory f = _tsForbidden();
        bool listed;
        for (uint256 i; i < f.length; i++) {
            if (f[i] == s) listed = true;
        }
        assertEq(vault.isForbiddenSelector(s), listed);
    }

    /// PoC (pre-fix): allowlist ERC-777 authorizeOperator, then one EXECUTE makes the thief an
    /// operator with unlimited power; the thief drains without any further device signature.
    function test_VR01_erc777AuthorizeOperator_drainBlocked() public {
        ERC777Like_TESTONLY t777 = new ERC777Like_TESTONLY();
        t777.mint(address(vault), 1_000e18);
        T.Action memory a = _allowAction(address(t777), ERC777Like_TESTONLY.authorizeOperator.selector);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.ForbiddenSelector.selector);
        vault.setCallPermission(a, au);
        assertEq(t777.balanceOf(address(vault)), 1_000e18);
    }

    /// PoC (pre-fix): ERC-677 transferAndCall moves tokens through EXECUTE, outside the TRANSFER screen.
    function test_VR01_erc677TransferAndCall_blocked() public {
        ERC677Like_TESTONLY t677 = new ERC677Like_TESTONLY();
        T.Action memory a = _allowAction(address(t677), ERC677Like_TESTONLY.transferAndCall.selector);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.ForbiddenSelector.selector);
        vault.setCallPermission(a, au);
    }

    /// ERC-1155: the vault has no onERC1155Received, so it cannot receive 1155s via safe transfers;
    /// the transfer selectors are now denied anyway (defense in depth, consistent with the 721 rules).
    function test_VR01_erc1155TransferSelectors_blocked() public {
        ERC1155Like_TESTONLY t1155 = new ERC1155Like_TESTONLY();
        T.Action memory a = _allowAction(address(t1155), ERC1155Like_TESTONLY.safeTransferFrom.selector);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.ForbiddenSelector.selector);
        vault.setCallPermission(a, au);
    }

    /// Refuted: allowlisting is keyed on (target, selector); the vault never delegatecalls, the target
    /// cannot be the vault or the verifier, and EOAs are refused. The factory is allowed but grants nothing.
    function test_execute_targetFactory_grantsNothing() public {
        bytes4 sel = OmegaVaultFactory.vaultCount.selector;
        T.Action memory a = _allowAction(address(factory), sel);
        vault.setCallPermission(a, _auth(vault, dev1, a));
        bytes memory r = _exec(address(factory), abi.encodeWithSelector(sel));
        assertEq(abi.decode(r, (uint256)), 1);
    }

    function test_execute_selectorFromFirst4BytesOnly() public {
        CallTarget_TESTONLY tgt = new CallTarget_TESTONLY();
        T.Action memory a = _allowAction(address(tgt), CallTarget_TESTONLY.store.selector);
        vault.setCallPermission(a, _auth(vault, dev1, a));
        // 3-byte calldata, and a forbidden selector whose suffix looks like `store`: both refused.
        bytes memory short3 = hex"6057361d";
        assembly {
            mstore(short3, 3)
        }
        T.Action memory e = _base(vault, dev1, T.EXECUTE);
        e.target = address(tgt);
        e.dataHash = keccak256(short3);
        T.Auth memory au = _auth(vault, dev1, e);
        vm.expectRevert(OmegaVault.CallNotAllowed.selector);
        vault.execute(e, au, short3);
    }

    // ================================================================== VR-02 APPROVE on non-fungible

    /// PoC (pre-fix): an ERC-721 that also answers `allowance()` passes the vault's pre-read, and
    /// APPROVE "allowance 7" approves token id 7: the spender takes the NFT.
    function test_VR02_approveOnERC721_refused() public {
        ERC721WithAllowanceView_TESTONLY nft = new ERC721WithAllowanceView_TESTONLY();
        nft.mint(address(vault), 7);
        T.Action memory a = _approveAction(address(nft), thief, 7);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.NotFungible.selector);
        vault.approve(a, au);
        assertEq(nft.getApproved(7), address(0));
    }

    /// The standard ERC-721 mock (no allowance view, no ERC-165) is refused as well.
    function test_VR02_approveOnPlainERC721_refused() public {
        TestNFT_TESTONLY nft = new TestNFT_TESTONLY();
        nft.mint(address(vault), 1);
        T.Action memory a = _approveAction(address(nft), thief, 1);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(); // TokenCallFailed: no allowance() on a plain ERC-721
        vault.approve(a, au);
        assertEq(nft.getApproved(1), address(0));
    }

    function test_VR02_approveOnERC1155_refused() public {
        ERC1155Like_TESTONLY t = new ERC1155Like_TESTONLY();
        T.Action memory a = _approveAction(address(t), thief, 1);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.NotFungible.selector);
        vault.approve(a, au);
    }

    /// PoC (pre-fix): an ERC-404-style hybrid without ERC-165 approves NFT id 3 when asked for
    /// "allowance 3". The post-condition allowance(vault, spender) == amount refuses it.
    function test_VR02_approveOnHybrid404_refused() public {
        Hybrid404_TESTONLY h = new Hybrid404_TESTONLY();
        h.mintNft(thief);
        h.mintNft(thief);
        uint256 id = h.mintNft(address(vault)); // id 3
        T.Action memory a = _approveAction(address(h), thief, id);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.AllowanceMismatch.selector);
        vault.approve(a, au);
        assertEq(h.getApproved(id), address(0));
        // A real ERC-20-range amount still works on the hybrid.
        a = _approveAction(address(h), thief, 1_000);
        vault.approve(a, _auth(vault, dev1, a));
        assertEq(h.allowance(address(vault), thief), 1_000);
    }

    function test_VR02_erc20ApproveUnchanged() public {
        TestToken t = new TestToken();
        T.Action memory a = _approveAction(address(t), alice, 5e18);
        vault.approve(a, _auth(vault, dev1, a));
        assertEq(t.allowance(address(vault), alice), 5e18);
        a = _approveAction(address(t), alice, 7e18); // non-zero -> non-zero (reset first)
        vault.approve(a, _auth(vault, dev1, a));
        assertEq(t.allowance(address(vault), alice), 7e18);
        a = _approveAction(address(t), alice, 0);
        vault.approve(a, _auth(vault, dev1, a));
        assertEq(t.allowance(address(vault), alice), 0);
        NoReturnToken u = new NoReturnToken(); // USDT-style
        a = _approveAction(address(u), alice, 3);
        vault.approve(a, _auth(vault, dev1, a));
    }

    /// The ERC-165 probe is gas-bounded and copies at most 32 bytes of return data.
    function test_VR02_erc165ProbeGasBounded() public {
        // baseline: plain ERC-20 without supportsInterface (both probes revert cheaply)
        TestToken plain = new TestToken();
        T.Action memory a = _approveAction(address(plain), alice, 1);
        T.Auth memory au = _auth(vault, dev1, a);
        uint256 before = gasleft();
        vault.approve(a, au);
        uint256 base = before - gasleft();

        GasBurnerERC165_TESTONLY g = new GasBurnerERC165_TESTONLY();
        a = _approveAction(address(g), alice, 1);
        au = _auth(vault, dev1, a);
        before = gasleft();
        vault.approve(a, au);
        uint256 used = before - gasleft();
        assertEq(g.allowance(address(vault), alice), 1);
        assertLt(used, base + 2 * 30_000 + 5_000, "each probe is capped at 30k gas");

        ReturnBombERC165_TESTONLY rb = new ReturnBombERC165_TESTONLY();
        a = _approveAction(address(rb), alice, 1);
        au = _auth(vault, dev1, a);
        before = gasleft();
        vm.expectRevert(OmegaVault.NotFungible.selector); // returns word 1 => treated as "supports"
        vault.approve(a, au);
        assertLt(before - gasleft(), base, "refused before signature verification; return data not copied");
    }

    // ================================================================== VR-03 degenerate PQ keys

    struct DegKey {
        bytes32 keyHash;
        string name;
        bytes pk;
        bytes transferDigest;
        bytes transferSig;
    }

    function _degenerate() internal view returns (DegKey[] memory) {
        string memory j =
            vm.readFile(string.concat(vm.projectRoot(), "/test/vault/redteam/vectors/degenerate-keys.json"));
        return abi.decode(
            vm.parseJsonTypeArray(
                j, ".keys", "DegKey(bytes32 keyHash,string name,bytes pk,bytes transferDigest,bytes transferSig)"
            ),
            (DegKey[])
        );
    }

    /// The REAL verifier (correctly, per FIPS 204) accepts signatures that were produced from the public
    /// key alone: for these keys the secret key is public knowledge.
    function test_VR03_realVerifierAcceptsSignatureFromPublicDataOnly() public {
        MLDSA65Verifier v = new MLDSA65Verifier();
        DegKey[] memory ks = _degenerate();
        assertEq(ks.length, 2);
        for (uint256 i; i < ks.length; i++) {
            assertTrue(v.verify(ks[i].pk, ks[i].transferDigest, ks[i].transferSig), ks[i].name);
            assertFalse(kc.isAcceptable(ks[i].pk), ks[i].name);
        }
    }

    /// Impact: a vault whose device key is degenerate (deployed without the factory here, because the
    /// factory now refuses it) is drained by anyone, with the real ML-DSA-65 verifier.
    function test_VR03_vaultWithDegenerateDeviceKey_isDrainableByAnyone() public {
        MLDSA65Verifier v = new MLDSA65Verifier();
        DegKey memory k = _degenerate()[0];
        vm.chainId(46630);
        address at = address(0xde9e0001);
        deployCodeTo("OmegaVault.sol:OmegaVault", abi.encode(v, k.keyHash, keccak256("any recovery"), uint64(7 days)), at);
        vm.deal(at, 5 ether);
        T.Action memory a;
        a.actionType = T.TRANSFER;
        a.deviceKeyHash = k.keyHash;
        a.amount = 1 ether;
        a.recipient = address(0xa77ac4e5);
        a.expiry = 1_800_003_600;
        assertEq(OmegaVault(payable(at)).actionDigest(a), bytes32(k.transferDigest));
        vm.prank(thief);
        OmegaVault(payable(at)).transfer(a, T.Auth(k.pk, k.transferSig, 0));
        assertEq(address(0xa77ac4e5).balance, 1 ether);
    }

    function _registerDegenerate(uint256 i) internal returns (Key memory k) {
        k.pk = _degenerate()[i].pk;
        k.kh = keccak256(k.pk);
        k.secret = keccak256(abi.encodePacked("degenerate", i));
        mock.register(k.pk, k.secret);
    }

    function test_VR03_factoryRefusesDegenerateKeys() public {
        for (uint256 i; i < 2; i++) {
            Key memory d = _registerDegenerate(i);
            vm.expectRevert(OmegaVaultFactory.DegeneratePublicKey.selector);
            this.createVaultExt(d, rec, bytes32(i + 100));
            vm.expectRevert(OmegaVaultFactory.DegeneratePublicKey.selector);
            this.createVaultExt(dev2, d, bytes32(i + 200));
        }
    }

    function createVaultExt(Key memory d, Key memory r, bytes32 salt) external returns (OmegaVault) {
        return _createVault(d, r, DELAY, salt);
    }

    function test_VR03_enrollRotateAndRecoveryRefuseDegenerateKeys() public {
        Key memory d = _registerDegenerate(0);
        bytes32 ch = keccak256("ch");
        // ENROLL_DEVICE
        T.Action memory a = _base(vault, dev1, T.ENROLL_DEVICE);
        a.dataHash = d.kh;
        a.extra = ch;
        T.Auth memory au = _auth(vault, dev1, a);
        T.KeyProof memory pop = T.KeyProof(d.pk, _sig(d, _possession(address(vault), T.ROLE_DEVICE, d.kh, ch)));
        vm.expectRevert(OmegaVault.DegeneratePublicKey.selector);
        vault.enrollDevice(a, au, pop);
        // ROTATE_RECOVERY
        a = _base(vault, dev1, T.ROTATE_RECOVERY);
        a.dataHash = d.kh;
        a.extra = ch;
        a.amount = 3 days;
        au = _auth(vault, dev1, a);
        pop = T.KeyProof(d.pk, _sig(d, _possession(address(vault), T.ROLE_RECOVERY, d.kh, ch)));
        vm.expectRevert(OmegaVault.DegeneratePublicKey.selector);
        vault.rotateRecovery(a, au, pop);
        // initiateRecovery with a degenerate new device key
        T.RecoveryRequest memory r = T.RecoveryRequest(d.kh, ch, vault.recoveryNonce(), uint64(block.timestamp + 1 days));
        T.KeyProof memory rp = T.KeyProof(rec.pk, _sig(rec, _recoveryDigest(address(vault), vault.recoveryKeyHash(), r)));
        T.KeyProof memory np = T.KeyProof(d.pk, _sig(d, _possession(address(vault), T.ROLE_DEVICE, d.kh, ch)));
        vm.expectRevert(OmegaVault.DegeneratePublicKey.selector);
        vault.initiateRecovery(r, rp, np);
    }

    /// Every real (noble) key in the repo passes; the threshold has a wide margin.
    function test_VR03_keyCheck_realKeysPass() public view {
        string memory j = vm.readFile(string.concat(vm.projectRoot(), "/../packages/crypto/test-vectors/auth-payload.json"));
        for (uint256 i; i < 2; i++) {
            bytes memory pk = vm.parseJsonBytes(j, string.concat(".keys[", vm.toString(i), "].publicKey"));
            uint256 n = kc.largeT1Count(pk);
            assertGt(n, 1200);
            assertTrue(kc.isAcceptable(pk));
        }
        bytes memory c = vm.readFileBinary(string.concat(vm.projectRoot(), "/test/vault/redteam/vectors/mldsa65-diff.bin"));
        uint256 p = 9;
        uint256 minLarge = type(uint256).max;
        for (uint256 r; r < 256; r++) {
            bytes memory pk = new bytes(1952);
            assembly {
                mcopy(add(pk, 0x20), add(add(c, 0x20), p), 1952)
            }
            uint256 n = kc.largeT1Count(pk);
            if (n < minLarge) minLarge = n;
            p += 1952 + 3309;
            p += 1 + uint256(uint8(c[p]));
            p += 2 + (uint256(uint8(c[p])) << 8 | uint8(c[p + 1]));
            p += 1 + 4 * uint256(uint8(c[p]));
        }
        assertGt(minLarge, 1200, "every noble key has > 1200 large t1 coefficients (threshold 768)");
    }

    /// Boundary: exactly 768 large coefficients pass, 767 fail. t1 packing is 10-bit little-endian.
    function test_VR03_keyCheck_boundary() public view {
        assertTrue(kc.isAcceptable(_pkWithLarge(768)));
        assertFalse(kc.isAcceptable(_pkWithLarge(767)));
        assertFalse(kc.isAcceptable(new bytes(1952)));
        assertFalse(kc.isAcceptable(new bytes(1951)));
        bytes memory full = _pkWithLarge(1536);
        uint256 g = gasleft();
        assertEq(kc.largeT1Count(full), 1536);
        console.log("OmegaPQKeyCheck.largeT1Count gas (incl. external call)", g - gasleft());
    }

    /// Builds a pk whose first `n` t1 coefficients are 64 or 959 (alternating, both "large" edges) and
    /// the rest are 63 or 960 (both "small" edges).
    function _pkWithLarge(uint256 n) internal pure returns (bytes memory pk) {
        pk = new bytes(1952);
        for (uint256 i; i < 1536; i++) {
            uint256 c = i < n ? (i % 2 == 0 ? 64 : 959) : (i % 2 == 0 ? 63 : 960);
            for (uint256 b; b < 10; b++) {
                if ((c >> b) & 1 == 1) {
                    uint256 bit = i * 10 + b;
                    pk[32 + bit / 8] = bytes1(uint8(pk[32 + bit / 8]) | uint8(1 << (bit % 8)));
                }
            }
        }
    }

    function testFuzz_VR03_randomKeysAccepted(bytes32 seed) public view {
        bytes memory pk = new bytes(1952);
        for (uint256 i; i < 61; i++) {
            bytes32 w = keccak256(abi.encode(seed, i));
            assembly {
                mstore(add(add(pk, 0x20), shl(5, i)), w)
            }
        }
        assertTrue(kc.isAcceptable(pk));
    }

    // ================================================================== authorization (refuted)

    /// ABI decoding rejects dirty high bits, so a uint8 actionType of 0x0101 cannot alias type 1.
    function test_dirtyActionTypeBitsRejected() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        bytes memory cd = abi.encodeCall(OmegaVault.transfer, (a, au));
        // actionType is the first word of the (static) Action tuple, right after the selector
        cd[4 + 30] = 0x01;
        (bool ok,) = address(vault).call(cd);
        assertFalse(ok);
        // and an address field with dirty upper bytes (recipient = word 4)
        cd = abi.encodeCall(OmegaVault.transfer, (a, au));
        cd[4 + 4 * 32] = 0xff;
        (ok,) = address(vault).call(cd);
        assertFalse(ok);
        assertEq(vault.nonce(), 0);
    }

    /// A possession proof or recovery request signature can never authorize an action (different
    /// typehash => different digest); a recovery key can never act as a device.
    function test_crossTypeSignatureReuseRejected() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        bytes32 pos = _possession(address(vault), T.ROLE_DEVICE, dev1.kh, CHALLENGE);
        T.Auth memory au = T.Auth(dev1.pk, _sig(dev1, pos), 0);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transfer(a, au);
        // recovery key signs a perfectly valid action digest
        a.deviceKeyHash = rec.kh;
        au = T.Auth(rec.pk, _sig(rec, _actionDigest(address(vault), a)), 0);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.transfer(a, au);
    }

    /// Every non-canonical field, for every action type, is refused even when the signature covers it.
    function testFuzz_unusedFieldsMustBeZero(uint8 typeSeed, uint8 fieldSeed, uint256 v) public {
        v = bound(v, 2, type(uint160).max);
        uint8 t = uint8(bound(typeSeed, 1, 9));
        // allowed fields per type: bit0 asset, bit1 amount, bit2 recipient, bit3 target, bit4 dataHash, bit5 extra
        uint8[10] memory allowed = [0, 7, 7, 26, 48, 16, 42, 16, 50, 7];
        // pick the next field this type must leave zero (red team round 4: was vm.assume, which hit forge's
        // 65,536-rejection limit in 200,000-run campaigns; every type has at least one such field)
        uint8 f = uint8(bound(fieldSeed, 0, 5));
        while ((allowed[t] >> f) & 1 != 0) f = (f + 1) % 6;
        T.Action memory a = _base(vault, dev1, t);
        if (f == 0) a.asset = address(uint160(v));
        else if (f == 1) a.amount = v;
        else if (f == 2) a.recipient = address(uint160(v));
        else if (f == 3) a.target = address(uint160(v));
        else if (f == 4) a.dataHash = bytes32(v);
        else a.extra = bytes32(v);
        T.Auth memory au = _auth(vault, dev1, a);
        T.KeyProof memory kp;
        bool ok;
        bytes memory ret;
        if (t == T.TRANSFER) (ok, ret) = address(vault).call(abi.encodeCall(OmegaVault.transfer, (a, au)));
        else if (t == T.APPROVE) (ok, ret) = address(vault).call(abi.encodeCall(OmegaVault.approve, (a, au)));
        else if (t == T.EXECUTE) (ok, ret) = address(vault).call(abi.encodeCall(OmegaVault.execute, (a, au, hex"12345678")));
        else if (t == T.ENROLL_DEVICE) (ok, ret) = address(vault).call(abi.encodeCall(OmegaVault.enrollDevice, (a, au, kp)));
        else if (t == T.REVOKE_DEVICE) (ok, ret) = address(vault).call(abi.encodeCall(OmegaVault.revokeDevice, (a, au)));
        else if (t == T.SET_CALL_PERMISSION) (ok, ret) = address(vault).call(abi.encodeCall(OmegaVault.setCallPermission, (a, au)));
        else if (t == T.CANCEL_RECOVERY) (ok, ret) = address(vault).call(abi.encodeCall(OmegaVault.cancelRecovery, (a, au)));
        else if (t == T.ROTATE_RECOVERY) (ok, ret) = address(vault).call(abi.encodeCall(OmegaVault.rotateRecovery, (a, au, kp)));
        else (ok, ret) = address(vault).call(abi.encodeCall(OmegaVault.transferNft, (a, au)));
        assertFalse(ok);
        assertEq(bytes4(ret), OmegaVault.NonCanonical.selector);
        assertEq(vault.nonce(), 0);
    }

    function test_nonceGapAndExpiryBoundary() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1, alice);
        a.nonce = 1;
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.BadNonce.selector);
        vault.transfer(a, au);
        a.nonce = 0;
        a.expiry = uint64(block.timestamp);
        vault.transfer(a, _auth(vault, dev1, a)); // inclusive
        a = _transferAction(vault, dev1, address(0), 1, alice);
        a.expiry = uint64(block.timestamp - 1);
        au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.Expired.selector);
        vault.transfer(a, au);
    }

    /// Revoke race: two devices sign the same nonce; whichever lands first wins, the other is dead.
    /// The thief's pre-signed payload dies once REVOKE executes (status checked at execution).
    function test_revokeRace_singleNonceDecides() public {
        _enroll(vault, dev1, dev2, keccak256("c2"));
        T.Action memory steal = _transferAction(vault, dev2, address(0), 50 ether, thief);
        T.Auth memory stealAuth = _auth(vault, dev2, steal);
        T.Action memory rv = _base(vault, dev1, T.REVOKE_DEVICE);
        rv.dataHash = dev2.kh;
        vault.revokeDevice(rv, _auth(vault, dev1, rv));
        vm.expectRevert(OmegaVault.BadNonce.selector);
        vault.transfer(steal, stealAuth);
        steal.nonce = vault.nonce();
        stealAuth = _auth(vault, dev2, steal);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.transfer(steal, stealAuth);
    }

    /// Info (VR-08): enrolling the pending recovery key as a device blocks finalize until a device
    /// cancels. Only an active device can do this, and a device can always cancel anyway.
    function test_recovery_pendingKeyEnrolledBlocksFinalizeUntilCancel() public {
        bytes32 ch = keccak256("rc");
        T.RecoveryRequest memory r = T.RecoveryRequest(dev3.kh, ch, 0, uint64(block.timestamp + 1 days));
        vault.initiateRecovery(
            r,
            T.KeyProof(rec.pk, _sig(rec, _recoveryDigest(address(vault), rec.kh, r))),
            T.KeyProof(dev3.pk, _sig(dev3, _possession(address(vault), T.ROLE_DEVICE, dev3.kh, ch)))
        );
        _enroll(vault, dev1, dev3, keccak256("c3"));
        vm.warp(block.timestamp + DELAY);
        vm.expectRevert(OmegaVault.KeyAlreadyKnown.selector);
        vault.finalizeRecovery();
        T.Action memory c = _base(vault, dev1, T.CANCEL_RECOVERY);
        c.dataHash = dev3.kh;
        vault.cancelRecovery(c, _auth(vault, dev1, c));
        (, uint64 ea) = vault.pendingRecovery();
        assertEq(ea, 0);
    }

    // ================================================================== reentrancy (refuted)

    /// A hooked token re-enters every external entry point during a TRANSFER: all are refused.
    function test_reentrancy_everyEntryPointFromTokenHook() public {
        T.Action memory dummy = _base(vault, dev1, T.TRANSFER);
        T.Auth memory au;
        T.KeyProof memory kp;
        T.RecoveryRequest memory rr;
        bytes[10] memory calls = [
            abi.encodeCall(OmegaVault.transfer, (dummy, au)),
            abi.encodeCall(OmegaVault.approve, (dummy, au)),
            abi.encodeCall(OmegaVault.execute, (dummy, au, hex"00000000")),
            abi.encodeCall(OmegaVault.enrollDevice, (dummy, au, kp)),
            abi.encodeCall(OmegaVault.revokeDevice, (dummy, au)),
            abi.encodeCall(OmegaVault.setCallPermission, (dummy, au)),
            abi.encodeCall(OmegaVault.transferNft, (dummy, au)),
            abi.encodeCall(OmegaVault.initiateRecovery, (rr, kp, kp)),
            abi.encodeCall(OmegaVault.finalizeRecovery, ()),
            abi.encodeCall(OmegaVault.depositERC20, (address(0), 0))
        ];
        for (uint256 i; i < calls.length; i++) {
            ReentrantToken t = new ReentrantToken();
            t.mint(address(vault), 10);
            t.setHook(address(vault), calls[i]);
            T.Action memory a = _transferAction(vault, dev1, address(t), 1, alice);
            vault.transfer(a, _auth(vault, dev1, a));
            assertTrue(t.hookAttempted());
            assertFalse(t.hookSucceeded());
            assertEq(bytes4(t.hookRevertData()), OmegaVault.Reentrancy.selector);
        }
    }

    /// onERC721Received is callable by anyone with any arguments and changes nothing but an event.
    function test_onERC721Received_spoofChangesNothing() public {
        uint256 n = vault.nonce();
        vm.prank(thief);
        bytes4 r = vault.onERC721Received(thief, thief, 1, hex"deadbeef");
        assertEq(r, OmegaVault.onERC721Received.selector);
        assertEq(vault.nonce(), n);
        assertTrue(vault.isDeviceActive(dev1.kh));
        assertEq(vault.activeDeviceCount(), 1);
    }

    // ================================================================== factory (refuted)

    /// Front-running createVault with the copied calldata deploys the identical vault; the victim's
    /// transaction reverts, but the vault exists with exactly the victim's configuration.
    function test_factory_frontRunDeploysIdenticalVault() public {
        address predicted = factory.predictVault(dev2.kh, rec.kh, DELAY, bytes32("victim"));
        OmegaVaultFactory.CreateParams memory p;
        p.device = T.KeyProof(dev2.pk, _sig(dev2, _possession(predicted, T.ROLE_DEVICE, dev2.kh, CHALLENGE)));
        p.recovery = T.KeyProof(rec.pk, _sig(rec, _possession(predicted, T.ROLE_RECOVERY, rec.kh, CHALLENGE)));
        p.challengeHash = CHALLENGE;
        p.recoveryDelay = DELAY;
        p.userSalt = bytes32("victim");
        vm.prank(thief);
        address v = factory.createVault(p);
        assertEq(v, predicted);
        OmegaVault ov = OmegaVault(payable(v));
        assertTrue(ov.isDeviceActive(dev2.kh));
        assertEq(ov.recoveryKeyHash(), rec.kh);
        vm.prank(creator);
        vm.expectRevert();
        factory.createVault(p);
        // The proofs are bound to the predicted address: another salt (another address) is refused.
        p.userSalt = bytes32("other");
        vm.expectRevert(OmegaVaultFactory.InvalidSignature.selector);
        factory.createVault(p);
    }

    // ================================================================== fees (refuted / accepted)

    /// The fee transfer does not copy the recipient's return data into memory beyond what solc does
    /// for `(bool ok,) = to.call{value}("")`; the cost is bounded by the recipient's own gas use and is
    /// paid by the submitter, and feeRecipient is signed by the device.
    function test_fee_returnBombRecipient_costBounded() public {
        ReturnBombRecipient_TESTONLY rb = new ReturnBombRecipient_TESTONLY();
        T.Action memory a = _transferAction(vault, dev1, address(0), 1, alice);
        a.maxFee = 1e15;
        a.feeRecipient = address(rb);
        T.Auth memory au = _authFee(vault, dev1, a, 1e15);
        uint256 g = gasleft();
        vault.transfer(a, au);
        g -= gasleft();
        emit log_named_uint("transfer with 200 kB return-bomb fee recipient, gas", g);
        assertEq(address(rb).balance, 1e15);
    }
}
