// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {console} from "forge-std/console.sol";
import {VaultTestBase} from "./VaultTestBase.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {OmegaVaultTypes as T} from "../../src/vault/OmegaVaultTypes.sol";
import {
    TestNFT_TESTONLY,
    ReentrantNFT_TESTONLY,
    AcceptingNFTReceiver_TESTONLY,
    RevertingNFTReceiver_TESTONLY,
    WrongMagicNFTReceiver_TESTONLY,
    NoHookContract_TESTONLY,
    NftSelectorTarget_TESTONLY,
    ReentrantNFTReceiver_TESTONLY
} from "./mocks/NFTs_TESTONLY.sol";

/// @notice TRANSFER_NFT (action type 9), onERC721Received and the ERC-721 EXECUTE denylist.
contract OmegaVaultNFTTest is VaultTestBase {
    TestNFT_TESTONLY internal nft;
    uint256 internal constant ID = 42;

    function setUp() public override {
        super.setUp();
        nft = new TestNFT_TESTONLY();
        nft.mint(creator, ID);
        vm.prank(creator);
        nft.safeTransferFrom(creator, address(vault), ID); // deposit through the receiver check
    }

    function _nftAction(OmegaVault v, Key memory signer, address token, uint256 id, address to)
        internal
        view
        returns (T.Action memory a)
    {
        a = _base(v, signer, T.TRANSFER_NFT);
        a.asset = token;
        a.amount = id;
        a.recipient = to;
    }

    // =========================================================== receiving

    function test_receive_safeTransferAndSafeMint() public {
        assertEq(nft.ownerOf(ID), address(vault));
        vm.expectEmit(address(vault));
        emit OmegaVault.NftReceived(address(nft), address(this), address(0), 7);
        nft.safeMint(address(vault), 7);
        assertEq(nft.ownerOf(7), address(vault));
        assertEq(vault.nonce(), 0);
    }

    /// A position minted to the vault inside an allowlisted EXECUTE (reentrancy lock held) is accepted:
    /// the hook is intentionally not nonReentrant.
    function test_receive_duringExecute_lockHeld() public {
        _allow(vault, dev1, address(nft), TestNFT_TESTONLY.safeMint.selector, true);
        bytes memory data = abi.encodeCall(TestNFT_TESTONLY.safeMint, (address(vault), 9));
        T.Action memory a = _base(vault, dev1, T.EXECUTE);
        a.target = address(nft);
        a.dataHash = keccak256(data);
        vault.execute(a, _auth(vault, dev1, a), data);
        assertEq(nft.ownerOf(9), address(vault));
    }

    // =========================================================== happy path

    function test_transferNft_toEOA() public {
        T.Action memory a = _nftAction(vault, dev1, address(nft), ID, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectEmit(address(vault));
        emit OmegaVault.Authorized(0, T.TRANSFER_NFT, dev1.kh, _actionDigest(address(vault), a));
        vm.expectEmit(address(vault));
        emit OmegaVault.NftTransferred(address(nft), alice, ID);
        vm.prank(relayer); // anyone may submit
        vault.transferNft(a, au);
        assertEq(nft.ownerOf(ID), alice);
        assertEq(nft.balanceOf(address(vault)), 0);
        assertEq(vault.nonce(), 1);
    }

    function test_transferNft_toAcceptingContract_receiverChecked() public {
        AcceptingNFTReceiver_TESTONLY r = new AcceptingNFTReceiver_TESTONLY();
        T.Action memory a = _nftAction(vault, dev1, address(nft), ID, address(r));
        vault.transferNft(a, _auth(vault, dev1, a));
        assertEq(nft.ownerOf(ID), address(r));
        assertEq(r.lastToken(), address(nft));
        assertEq(r.lastOperator(), address(vault));
        assertEq(r.lastFrom(), address(vault));
        assertEq(r.lastId(), ID);
    }

    function test_transferNft_tokenIdZeroAndFee() public {
        nft.mint(address(vault), 0);
        T.Action memory a = _nftAction(vault, dev1, address(nft), 0, alice);
        a.maxFee = 0.01 ether;
        uint256 before = relayer.balance;
        vm.prank(relayer);
        vault.transferNft(a, _authFee(vault, dev1, a, 0.01 ether));
        assertEq(nft.ownerOf(0), alice);
        assertEq(relayer.balance - before, 0.01 ether);
    }

    function test_transferNft_notOwnedReverts_nonceRestored() public {
        T.Action memory a = _nftAction(vault, dev1, address(nft), 999, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(bytes("owner"));
        vault.transferNft(a, au);
        assertEq(vault.nonce(), 0);
    }

    // =========================================================== authorization

    function test_transferNft_replayRejected() public {
        T.Action memory a = _nftAction(vault, dev1, address(nft), ID, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        vault.transferNft(a, au);
        vm.prank(alice);
        nft.safeTransferFrom(alice, address(vault), ID); // NFT back in the vault
        vm.expectRevert(OmegaVault.BadNonce.selector);
        vault.transferNft(a, au);
        assertEq(nft.ownerOf(ID), address(vault));
        // Same fields with the nonce bumped, but the old signature: digest differs.
        a.nonce = 1;
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transferNft(a, au);
    }

    function test_transferNft_wrongChainRejected() public {
        T.Action memory a = _nftAction(vault, dev1, address(nft), ID, alice);
        T.Auth memory au = _auth(vault, dev1, a); // signed for chain 46630
        vm.chainId(4663);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transferNft(a, au);
        assertEq(nft.ownerOf(ID), address(vault));
    }

    function test_transferNft_wrongVaultRejected() public {
        OmegaVault other = _createVault(dev1, rec, DELAY, bytes32("salt-1"));
        T.Action memory a = _nftAction(vault, dev1, address(nft), ID, alice);
        T.Auth memory au = T.Auth(dev1.pk, _sig(dev1, _actionDigest(address(other), a)), 0);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transferNft(a, au);
    }

    function test_transferNft_expiredRejected_expiryInclusive() public {
        T.Action memory a = _nftAction(vault, dev1, address(nft), ID, alice);
        a.expiry = uint64(block.timestamp);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.warp(block.timestamp + 1);
        vm.expectRevert(OmegaVault.Expired.selector);
        vault.transferNft(a, au);
        vm.warp(block.timestamp - 1); // exactly at expiry: still valid
        vault.transferNft(a, au);
        assertEq(nft.ownerOf(ID), alice);
    }

    function test_transferNft_wrongSignerRejected() public {
        // Registered key, not enrolled in this vault.
        T.Action memory a = _nftAction(vault, attacker, address(nft), ID, alice);
        T.Auth memory au = _auth(vault, attacker, a);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.transferNft(a, au);
        // Claims dev1 but signed with the attacker's secret.
        a = _nftAction(vault, dev1, address(nft), ID, alice);
        au = T.Auth(dev1.pk, _sig(attacker, _actionDigest(address(vault), a)), 0);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transferNft(a, au);
        // Claims dev1, presents attacker's key.
        au = T.Auth(attacker.pk, _sig(attacker, _actionDigest(address(vault), a)), 0);
        vm.expectRevert(OmegaVault.KeyMismatch.selector);
        vault.transferNft(a, au);
        // The recovery key is not a device key.
        a = _nftAction(vault, rec, address(nft), ID, alice);
        au = _auth(vault, rec, a);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.transferNft(a, au);
        assertEq(nft.ownerOf(ID), address(vault));
        assertEq(vault.nonce(), 0);
    }

    function test_transferNft_revokedDeviceRejected_presignedDies() public {
        _enroll(vault, dev1, dev2, keccak256("c2"));
        // dev2 pre-signs an NFT transfer for nonce 2, then gets revoked at nonce 1.
        T.Action memory a = _nftAction(vault, dev2, address(nft), ID, alice);
        a.nonce = 2;
        T.Auth memory au = _auth(vault, dev2, a);
        _revoke(vault, dev1, dev2.kh);
        assertEq(vault.nonce(), 2);
        vm.expectRevert(OmegaVault.DeviceNotActive.selector);
        vault.transferNft(a, au);
        assertEq(nft.ownerOf(ID), address(vault));
    }

    function test_transferNft_classicalOwnerCannot() public {
        T.Action memory a = _nftAction(vault, dev1, address(nft), ID, creator);
        T.Auth memory au = T.Auth(dev1.pk, new bytes(3309), 0);
        vm.prank(creator);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transferNft(a, au);
        // The classical wallet cannot pull it via the ERC-721 contract either (no approval exists).
        vm.prank(creator);
        vm.expectRevert(bytes("auth"));
        nft.transferFrom(address(vault), creator, ID);
    }

    // =========================================================== canonical form

    function test_transferNft_nonCanonicalRejected() public {
        T.Action memory a;
        // wrong entry point / type
        a = _nftAction(vault, dev1, address(nft), ID, alice);
        a.actionType = T.TRANSFER;
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.WrongActionType.selector);
        vault.transferNft(a, au);
        a = _nftAction(vault, dev1, address(nft), ID, alice);
        au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.WrongActionType.selector);
        vault.transfer(a, au);
        // non-zero unused fields, zero / self token
        for (uint256 i; i < 5; i++) {
            a = _nftAction(vault, dev1, address(nft), ID, alice);
            if (i == 0) a.target = address(0xBEEF);
            if (i == 1) a.dataHash = bytes32(uint256(1));
            if (i == 2) a.extra = bytes32(uint256(1));
            if (i == 3) a.asset = address(0);
            if (i == 4) a.asset = address(vault);
            au = _auth(vault, dev1, a);
            vm.expectRevert(OmegaVault.NonCanonical.selector);
            vault.transferNft(a, au);
        }
        // recipient zero / vault
        a = _nftAction(vault, dev1, address(nft), ID, address(0));
        au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.InvalidRecipient.selector);
        vault.transferNft(a, au);
        a = _nftAction(vault, dev1, address(nft), ID, address(vault));
        au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.InvalidRecipient.selector);
        vault.transferNft(a, au);
        // token without code
        a = _nftAction(vault, dev1, address(0xdead), ID, alice);
        au = _auth(vault, dev1, a);
        vm.expectRevert(OmegaVault.NotAContract.selector);
        vault.transferNft(a, au);
        assertEq(vault.nonce(), 0);
    }

    /// Any single non-canonical mutation is rejected before authorization; nonce and custody unchanged.
    function testFuzz_transferNft_canonicalization(uint8 which, uint256 v) public {
        T.Action memory a = _nftAction(vault, dev1, address(nft), ID, alice);
        uint8 w = which % 7;
        if (w == 0) a.target = address(uint160(bound(v, 1, type(uint160).max)));
        if (w == 1) a.dataHash = bytes32(bound(v, 1, type(uint256).max));
        if (w == 2) a.extra = bytes32(bound(v, 1, type(uint256).max));
        if (w == 3) a.asset = v % 2 == 0 ? address(0) : address(vault);
        if (w == 4) a.recipient = v % 2 == 0 ? address(0) : address(vault);
        if (w == 5) a.actionType = uint8(bound(v, 0, 8)); // every other type, including 0
        if (w == 6) a.actionType = uint8(bound(v, 10, 255));
        T.Auth memory au = _auth(vault, dev1, a); // validly signed for the mutated payload
        (bool ok,) = address(vault).call(abi.encodeCall(OmegaVault.transferNft, (a, au)));
        assertFalse(ok);
        assertEq(vault.nonce(), 0);
        assertEq(nft.ownerOf(ID), address(vault));
    }

    /// Every token id is accepted in canonical form, and is bound by the signature.
    function testFuzz_transferNft_anyTokenId(uint256 id, uint256 otherId) public {
        vm.assume(id != ID && otherId != id);
        nft.mint(address(vault), id);
        T.Action memory a = _nftAction(vault, dev1, address(nft), id, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        T.Action memory swapped = _nftAction(vault, dev1, address(nft), otherId, alice); // fresh copy, not an alias
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transferNft(swapped, au);
        vault.transferNft(a, au);
        assertEq(nft.ownerOf(id), alice);
    }

    // =========================================================== recipients that reject

    function test_transferNft_rejectingRecipients() public {
        address[3] memory bad = [
            address(new RevertingNFTReceiver_TESTONLY()),
            address(new WrongMagicNFTReceiver_TESTONLY()),
            address(new NoHookContract_TESTONLY())
        ];
        for (uint256 i; i < bad.length; i++) {
            T.Action memory a = _nftAction(vault, dev1, address(nft), ID, bad[i]);
            T.Auth memory au = _auth(vault, dev1, a);
            (bool ok,) = address(vault).call(abi.encodeCall(OmegaVault.transferNft, (a, au)));
            assertFalse(ok);
            assertEq(nft.ownerOf(ID), address(vault));
            assertEq(vault.nonce(), 0);
        }
    }

    // =========================================================== reentrancy

    function test_transferNft_maliciousTokenCannotReenter() public {
        ReentrantNFT_TESTONLY rn = new ReentrantNFT_TESTONLY();
        rn.mint(address(vault), 1);
        rn.mint(address(vault), 2);
        T.Action memory first = _nftAction(vault, dev1, address(rn), 1, alice);
        T.Action memory second = _nftAction(vault, dev1, address(rn), 2, alice);
        second.nonce = 1;
        rn.setHook(address(vault), abi.encodeCall(OmegaVault.transferNft, (second, _auth(vault, dev1, second))));
        vault.transferNft(first, _auth(vault, dev1, first));
        assertTrue(rn.hookAttempted());
        assertFalse(rn.hookSucceeded());
        assertEq(bytes4(rn.hookRevertData()), OmegaVault.Reentrancy.selector);
        assertEq(rn.ownerOf(1), alice);
        assertEq(rn.ownerOf(2), address(vault));
        assertEq(vault.nonce(), 1);
    }

    function test_transferNft_maliciousTokenCannotReenterOtherEntryPoints() public {
        ReentrantNFT_TESTONLY rn = new ReentrantNFT_TESTONLY();
        rn.mint(address(vault), 1);
        T.Action memory first = _nftAction(vault, dev1, address(rn), 1, alice);
        T.Action memory second = _transferAction(vault, dev1, address(0), 50 ether, alice);
        second.nonce = 1;
        rn.setHook(address(vault), abi.encodeCall(OmegaVault.transfer, (second, _auth(vault, dev1, second))));
        vault.transferNft(first, _auth(vault, dev1, first));
        assertFalse(rn.hookSucceeded());
        assertEq(bytes4(rn.hookRevertData()), OmegaVault.Reentrancy.selector);
        assertEq(alice.balance, 0);
    }

    function test_transferNft_maliciousRecipientCannotReenter() public {
        ReentrantNFTReceiver_TESTONLY rr = new ReentrantNFTReceiver_TESTONLY();
        nft.mint(address(vault), 2);
        T.Action memory first = _nftAction(vault, dev1, address(nft), ID, address(rr));
        T.Action memory second = _nftAction(vault, dev1, address(nft), 2, address(rr));
        second.nonce = 1;
        rr.set(address(vault), abi.encodeCall(OmegaVault.transferNft, (second, _auth(vault, dev1, second))));
        vault.transferNft(first, _auth(vault, dev1, first));
        assertTrue(rr.attempted());
        assertFalse(rr.succeeded());
        assertEq(bytes4(rr.revertData()), OmegaVault.Reentrancy.selector);
        assertEq(nft.ownerOf(ID), address(rr));
        assertEq(nft.ownerOf(2), address(vault));
    }

    // =========================================================== EXECUTE denylist

    function test_execute_nftSelectorsDenied() public {
        NftSelectorTarget_TESTONLY t = new NftSelectorTarget_TESTONLY();
        bytes[] memory empty = new bytes[](0);
        bytes[6] memory calls = [
            abi.encodeWithSelector(bytes4(0x23b872dd), address(vault), alice, ID),
            abi.encodeWithSelector(bytes4(0x42842e0e), address(vault), alice, ID),
            abi.encodeWithSelector(bytes4(0xb88d4fde), address(vault), alice, ID, bytes("")),
            abi.encodeWithSelector(bytes4(0xac9650d8), empty),
            abi.encodeWithSelector(bytes4(0x095ea7b3), alice, ID),
            abi.encodeWithSelector(bytes4(0xa22cb465), alice, true)
        ];
        address[2] memory targets = [address(nft), address(t)];
        for (uint256 j; j < targets.length; j++) {
            for (uint256 i; i < calls.length; i++) {
                bytes4 sel = bytes4(calls[i]);
                assertTrue(vault.isForbiddenSelector(sel));
                // 1) cannot be allowlisted
                T.Action memory p = _base(vault, dev1, T.SET_CALL_PERMISSION);
                p.target = targets[j];
                p.extra = bytes32(sel);
                p.amount = 1;
                T.Auth memory pau = _auth(vault, dev1, p);
                vm.expectRevert(OmegaVault.ForbiddenSelector.selector);
                vault.setCallPermission(p, pau);
                // 2) so a validly signed EXECUTE is refused
                T.Action memory a = _base(vault, dev1, T.EXECUTE);
                a.target = targets[j];
                a.dataHash = keccak256(calls[i]);
                T.Auth memory au = _auth(vault, dev1, a);
                vm.expectRevert(OmegaVault.CallNotAllowed.selector);
                vault.execute(a, au, calls[i]);
            }
        }
        assertEq(nft.ownerOf(ID), address(vault));
        assertEq(vault.nonce(), 0);
    }

    // =========================================================== onERC721Received is inert

    function _snapshot() internal view returns (bytes32) {
        (bytes32 nk, uint64 ea) = vault.pendingRecovery();
        return keccak256(
            abi.encode(
                vault.nonce(),
                vault.recoveryNonce(),
                vault.deviceEpoch(),
                vault.activeDeviceCount(),
                vault.recoveryKeyHash(),
                vault.recoveryDelay(),
                nk,
                ea,
                vault.isDeviceActive(dev1.kh),
                address(vault).balance
            )
        );
    }

    function testFuzz_onERC721Received_arbitraryCallerNoStateChange(
        address caller,
        address operator,
        address from,
        uint256 id,
        bytes calldata data
    ) public {
        bytes32 before = _snapshot();
        vm.record();
        vm.recordLogs();
        vm.prank(caller);
        bytes4 r = vault.onERC721Received(operator, from, id, data);
        (, bytes32[] memory writes) = vm.accesses(address(vault));
        assertEq(writes.length, 0, "storage written");
        assertEq(r, OmegaVault.onERC721Received.selector);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].emitter, address(vault));
        assertEq(logs[0].topics[0], OmegaVault.NftReceived.selector);
        assertEq(logs[0].topics[1], bytes32(uint256(uint160(caller))));
        assertEq(_snapshot(), before);
    }

    /// A spoofed "receipt" grants nothing: the claimed operator/from get no authority and no NFT is
    /// created; the vault still cannot move a token it does not own.
    function test_onERC721Received_spoofedReceiptGrantsNothing() public {
        vm.prank(address(nft));
        vault.onERC721Received(creator, creator, 777, "");
        T.Action memory a = _nftAction(vault, dev1, address(nft), 777, creator);
        T.Auth memory au = _auth(vault, dev1, a);
        vm.expectRevert(bytes("owner"));
        vault.transferNft(a, au);
        // the classical wallet named as `from` still has no authority
        a = _nftAction(vault, dev1, address(nft), ID, creator);
        au = T.Auth(dev1.pk, new bytes(3309), 0);
        vm.prank(creator);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transferNft(a, au);
    }

    // =========================================================== gas

    function test_gasProbe_transferNft() public {
        T.Action memory a = _nftAction(vault, dev1, address(nft), ID, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        bytes32 digest = _actionDigest(address(vault), a);
        uint256 g0 = gasleft();
        mock.verify(au.pubkey, abi.encodePacked(digest), au.signature);
        uint256 mockGas = g0 - gasleft();
        g0 = gasleft();
        vault.transferNft(a, au);
        uint256 total = g0 - gasleft();
        console.log("transferNft execution gas incl. mock verify", total);
        console.log("mock verify gas (external call)", mockGas);
        console.log("transferNft vault logic gas excl. verifier", total - mockGas);
        console.log("calldata bytes", abi.encodeCall(OmegaVault.transferNft, (a, au)).length);
        assertLt(total - mockGas, 160_000);
    }
}
