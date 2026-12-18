// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "../economics/utils/EconomicsFixture.sol";
import {PoolRegistry} from "../../src/dex/PoolRegistry.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {MockV3Factory, MockStateView} from "./mocks/DexMocks.sol";

/// RT-DEX-03 fix (ADR-003 §5.4, amended 2026-12-14): creator fee honoured only after a timelocked creator
/// attestation; guardian `supersede` archives a hidden listing and frees the pool key. RT-DEX-05:
/// `isVerifiedAndActive`.
contract PoolRegistrySupersedeTest is EconomicsFixture {
    uint64 internal constant VERIFY_DELAY = 3 days;
    uint64 internal constant COOLDOWN = 1 hours;

    PoolRegistry internal pools; // creator-fee ceiling 10%
    MockV3Factory internal v3f;
    MockStateView internal sv;
    address internal verifier = makeAddr("verifier");
    address internal listingGuardian = makeAddr("listingGuardian");
    address internal creator = makeAddr("creator");
    address internal v3pool;

    function setUp() public override {
        super.setUp();
        v3f = new MockV3Factory();
        sv = new MockStateView();
        pools = new PoolRegistry(admin, registry, address(v3f), address(sv), 1_000, VERIFY_DELAY, COOLDOWN);
        vm.startPrank(admin);
        pools.grantRole(pools.VERIFIER_ROLE(), verifier);
        pools.grantRole(pools.LISTING_GUARDIAN_ROLE(), listingGuardian);
        vm.stopPrank();
        v3pool = v3f.createPool(address(weth), address(usdc), 500);
    }

    function _list(address who, uint16 bps) internal returns (bytes32 id) {
        vm.prank(who);
        id = pools.listV3Pool(v3pool, keccak256(abi.encode("terms", who)), bps, bps == 0 ? address(0) : who);
    }

    function _attest(bytes32 id) internal {
        vm.prank(verifier);
        pools.proposeCreatorAttestation(id, keccak256("attestation"));
        vm.warp(block.timestamp + VERIFY_DELAY);
        pools.finalizeCreatorAttestation(id);
    }

    // ---------------------------------------------------------------- creator attestation

    function test_creatorFee_zeroUntilAttested_thenHonoured() public {
        bytes32 id = _list(creator, 750);
        assertEq(pools.getListing(id).creatorFeeBps, 750); // the claim as listed
        (uint16 bps, address r) = pools.effectiveCreatorFee(id);
        assertEq(bps, 0);
        assertEq(r, address(0));

        vm.prank(verifier);
        vm.expectEmit(true, true, true, true, address(pools));
        emit PoolRegistry.CreatorAttestationProposed(
            id, creator, keccak256("attestation"), uint64(block.timestamp + VERIFY_DELAY), verifier
        );
        pools.proposeCreatorAttestation(id, keccak256("attestation"));
        uint64 eta = pools.getListing(id).creatorAttestEta;
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.CreatorAttestationTimelocked.selector, eta));
        pools.finalizeCreatorAttestation(id);
        assertEq(pools.effectiveCreatorFeeBps(id), 0); // pending is not attested

        vm.warp(eta);
        vm.expectEmit(true, true, false, true, address(pools));
        emit PoolRegistry.CreatorAttested(id, creator, keccak256("attestation"));
        vm.prank(stranger); // anyone finalizes after the public delay
        pools.finalizeCreatorAttestation(id);
        (bps, r) = pools.effectiveCreatorFee(id);
        assertEq(bps, 750);
        assertEq(r, creator);
        assertTrue(pools.getListing(id).creatorAttested);
        assertEq(pools.getListing(id).creatorAttestationHash, keccak256("attestation"));

        vm.prank(verifier);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.CreatorAlreadyAttested.selector, id));
        pools.proposeCreatorAttestation(id, keccak256("again"));
    }

    function test_creatorAttestation_rolesCancelRevoke() public {
        bytes32 id = _list(creator, 750);
        bytes32 role = pools.VERIFIER_ROLE();
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, role, creator));
        pools.proposeCreatorAttestation(id, bytes32(0));
        vm.prank(admin); // the admin cannot attest without the role
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, role, admin));
        pools.proposeCreatorAttestation(id, bytes32(0));

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.NoPendingCreatorAttestation.selector, id));
        pools.finalizeCreatorAttestation(id);

        vm.prank(verifier);
        pools.proposeCreatorAttestation(id, keccak256("a"));
        vm.prank(stranger);
        vm.expectRevert(PoolRegistry.NotVerifierOrGuardian.selector);
        pools.cancelCreatorAttestation(id);
        vm.prank(listingGuardian);
        pools.cancelCreatorAttestation(id);
        vm.warp(block.timestamp + VERIFY_DELAY);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.NoPendingCreatorAttestation.selector, id));
        pools.finalizeCreatorAttestation(id);

        _attest(id);
        assertEq(pools.effectiveCreatorFeeBps(id), 750);
        vm.prank(stranger);
        vm.expectRevert(PoolRegistry.NotVerifierOrGuardian.selector);
        pools.revokeCreatorAttestation(id, keccak256("r"));
        vm.expectEmit(true, false, true, true, address(pools));
        emit PoolRegistry.CreatorAttestationRevoked(id, keccak256("r"), listingGuardian);
        vm.prank(listingGuardian);
        pools.revokeCreatorAttestation(id, keccak256("r"));
        assertEq(pools.effectiveCreatorFeeBps(id), 0);
    }

    /// Hiding clears the attestation (like verification); unhiding does not restore it, and a hidden listing
    /// can neither be proposed nor finalized.
    function test_creatorAttestation_hideClears_unhideDoesNotRestore() public {
        bytes32 id = _list(creator, 750);
        _attest(id);
        vm.prank(listingGuardian);
        pools.hide(id, keccak256("h"));
        assertEq(pools.effectiveCreatorFeeBps(id), 0);
        assertFalse(pools.getListing(id).creatorAttested);
        vm.prank(verifier);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.ListingIsHidden.selector, id));
        pools.proposeCreatorAttestation(id, keccak256("a"));
        vm.prank(listingGuardian);
        pools.unhide(id, keccak256("u"));
        assertEq(pools.effectiveCreatorFeeBps(id), 0);

        // pending attestation + hide: cannot be finalized
        vm.prank(verifier);
        pools.proposeCreatorAttestation(id, keccak256("a2"));
        vm.prank(listingGuardian);
        pools.hide(id, keccak256("h2"));
        vm.warp(block.timestamp + VERIFY_DELAY);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.NoPendingCreatorAttestation.selector, id));
        pools.finalizeCreatorAttestation(id);
    }

    function test_effectiveCreatorFee_unknownListingIsZero() public view {
        (uint16 bps, address r) = pools.effectiveCreatorFee(keccak256("nope"));
        assertEq(bps, 0);
        assertEq(r, address(0));
    }

    // ---------------------------------------------------------------- supersede

    function test_supersede_onlyGuardian_onlyHidden_knownListing() public {
        bytes32 id = _list(creator, 0);
        bytes32 role = pools.LISTING_GUARDIAN_ROLE();
        vm.prank(verifier);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, role, verifier));
        pools.supersede(id, bytes32(0));
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, role, admin));
        pools.supersede(id, bytes32(0));

        vm.startPrank(listingGuardian);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.ListingNotHidden.selector, id));
        pools.supersede(id, bytes32(0));
        bytes32 unknown = keccak256("unknown");
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.UnknownListing.selector, unknown));
        pools.supersede(unknown, bytes32(0));
        vm.stopPrank();
    }

    function test_supersede_archivesRecord_emitsEvents_freesKey() public {
        bytes32 id = _list(creator, 500);
        PoolRegistry.Listing memory before = pools.getListing(id);
        vm.prank(listingGuardian);
        pools.hide(id, keccak256("hide"));

        bytes32 expectedArchive = pools.archivedListingId(id, 0);
        vm.expectEmit(true, true, true, true, address(pools));
        emit PoolRegistry.ListingArchived(expectedArchive, id, 0, creator);
        vm.expectEmit(true, true, true, true, address(pools));
        emit PoolRegistry.ListingSuperseded(id, expectedArchive, keccak256("why"), listingGuardian);
        vm.prank(listingGuardian);
        bytes32 archiveId = pools.supersede(id, keccak256("why"));
        assertEq(archiveId, expectedArchive);

        PoolRegistry.ArchivedListing memory a = pools.getArchivedListing(archiveId);
        assertEq(a.canonicalId, id);
        assertEq(a.version, 0);
        assertEq(a.supersededAt, block.timestamp);
        assertEq(a.supersededBy, listingGuardian);
        assertEq(a.reasonHash, keccak256("why"));
        assertEq(a.listing.creator, before.creator);
        assertEq(a.listing.creatorTermsHash, before.creatorTermsHash);
        assertEq(a.listing.creatorFeeBps, before.creatorFeeBps);
        assertEq(a.listing.creatorFeeRecipient, before.creatorFeeRecipient);
        assertEq(a.listing.listedAt, before.listedAt);
        assertEq(a.listing.pool, before.pool);
        assertTrue(a.listing.hidden);

        // key freed
        assertEq(uint8(pools.getListing(id).venue), uint8(PoolRegistry.Venue.None));
        assertFalse(pools.isActive(id));
        assertFalse(pools.isVerifiedAndActive(id));
        (uint16 bps,) = pools.effectiveCreatorFee(id);
        assertEq(bps, 0);
        // nothing left to act on under the freed key
        vm.prank(listingGuardian);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.UnknownListing.selector, id));
        pools.unhide(id, bytes32(0));

        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.UnknownArchivedListing.selector, keccak256("x")));
        pools.getArchivedListing(keccak256("x"));
    }

    /// A key can be superseded several times; every record is kept, oldest first, under distinct archive ids.
    function test_supersede_repeated_keepsFullHistory() public {
        address[3] memory who = [creator, alice, bob];
        bytes32 id;
        for (uint256 i; i < 3; ++i) {
            id = _list(who[i], 0);
            vm.startPrank(listingGuardian);
            pools.hide(id, bytes32(i));
            pools.supersede(id, bytes32(i));
            vm.stopPrank();
        }
        bytes32[] memory hist = pools.archivedListingsOf(id);
        assertEq(hist.length, 3);
        for (uint256 i; i < 3; ++i) {
            assertEq(hist[i], pools.archivedListingId(id, uint32(i)));
            PoolRegistry.ArchivedListing memory a = pools.getArchivedListing(hist[i]);
            assertEq(a.listing.creator, who[i]);
            assertEq(a.version, i);
        }
        assertEq(pools.listingCount(), 1); // the index lists the key once
        assertEq(pools.listingAt(0), id);
        // relist once more: fresh, unverified, unattested record
        id = _list(carol, 1_000);
        PoolRegistry.Listing memory l = pools.getListing(id);
        assertEq(l.creator, carol);
        assertFalse(l.verified);
        assertFalse(l.creatorAttested);
        assertEq(l.verifyEta, 0);
        assertEq(l.creatorAttestEta, 0);
        assertEq(pools.effectiveCreatorFeeBps(id), 0);
        assertEq(pools.listingCount(), 1);
    }

    /// An attestation belongs to the record, not the pool key: it never carries over to the next lister.
    function test_supersede_attestationDoesNotCarryOver() public {
        bytes32 id = _list(creator, 1_000);
        _attest(id);
        vm.startPrank(listingGuardian);
        pools.hide(id, bytes32(0));
        pools.supersede(id, bytes32(0));
        vm.stopPrank();
        _list(alice, 1_000);
        assertEq(pools.effectiveCreatorFeeBps(id), 0);
    }

    /// Supersede moves no value: every balance the registry could conceivably touch is unchanged.
    function test_supersede_movesNoFunds() public {
        bytes32 id = _list(creator, 0);
        weth.mint(address(pools), 7); // stray tokens sent to the registry stay where they are
        address[5] memory who = [address(pools), address(collector), creator, listingGuardian, address(reserve)];
        uint256[15] memory b;
        for (uint256 i; i < 5; ++i) {
            b[i] = who[i].balance;
            b[5 + i] = weth.balanceOf(who[i]);
            b[10 + i] = usdc.balanceOf(who[i]);
        }
        vm.startPrank(listingGuardian);
        pools.hide(id, bytes32(0));
        pools.supersede(id, bytes32(0));
        vm.stopPrank();
        for (uint256 i; i < 5; ++i) {
            assertEq(who[i].balance, b[i]);
            assertEq(weth.balanceOf(who[i]), b[5 + i]);
            assertEq(usdc.balanceOf(who[i]), b[10 + i]);
        }
    }

    // ---------------------------------------------------------------- RT-DEX-05 combined view

    function test_isVerifiedAndActive_requiresBoth() public {
        bytes32 id = _list(creator, 0);
        assertTrue(pools.isActive(id));
        assertFalse(pools.isVerifiedAndActive(id)); // active, not verified
        vm.prank(verifier);
        pools.proposeVerification(id, keccak256("e"));
        vm.warp(block.timestamp + VERIFY_DELAY);
        pools.finalizeVerification(id);
        assertTrue(pools.isVerifiedAndActive(id));

        vm.prank(admin);
        registry.delistAsset(address(weth)); // token policy fails
        assertTrue(pools.getListing(id).verified);
        assertFalse(pools.isVerifiedAndActive(id));
        vm.prank(admin);
        registry.listAsset(address(weth), AssetRegistry.TokenClass.StandardERC20, 7);
        assertTrue(pools.isVerifiedAndActive(id));

        vm.prank(listingGuardian);
        pools.hide(id, bytes32(0)); // hidden (also clears verified)
        assertFalse(pools.isVerifiedAndActive(id));
        assertFalse(pools.isVerifiedAndActive(keccak256("unknown")));
    }
}
