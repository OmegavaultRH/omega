// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EconomicsFixture} from "../economics/utils/EconomicsFixture.sol";
import {PoolRegistry} from "../../src/dex/PoolRegistry.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";
import {V4MinimalTypes} from "../../src/dex/v4/V4MinimalTypes.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {FeeOnTransferERC20} from "../../src/mocks/FeeOnTransferERC20.sol";
import {MockV3Factory, MockV3Pool, MockStateView} from "./mocks/DexMocks.sol";

contract PoolRegistryTest is EconomicsFixture {
    uint64 internal constant VERIFY_DELAY = 3 days;
    uint64 internal constant COOLDOWN = 1 hours;

    PoolRegistry internal pools;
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
        pools = new PoolRegistry(admin, registry, address(v3f), address(sv), 0, VERIFY_DELAY, COOLDOWN);
        vm.startPrank(admin);
        pools.grantRole(pools.VERIFIER_ROLE(), verifier);
        pools.grantRole(pools.LISTING_GUARDIAN_ROLE(), listingGuardian);
        vm.stopPrank();
        v3pool = v3f.createPool(address(weth), address(usdc), 500);
    }

    function _v4key(address hooks) internal view returns (V4MinimalTypes.PoolKey memory k) {
        (address a, address b) = address(weth) < address(usdc) ? (address(weth), address(usdc)) : (address(usdc), address(weth));
        k = V4MinimalTypes.PoolKey(a, b, 3000, 60, hooks);
    }

    // ---------------------------------------------------------------- listing

    function test_listV3_permissionless_defaultsUnverifiedZeroCreatorFee() public {
        vm.prank(creator);
        bytes32 id = pools.listV3Pool(v3pool, keccak256("terms v1"), 0, address(0));
        PoolRegistry.Listing memory l = pools.getListing(id);
        assertEq(uint8(l.venue), uint8(PoolRegistry.Venue.UniswapV3));
        assertEq(l.pool, v3pool);
        assertEq(l.creator, creator);
        assertEq(l.creatorFeeBps, 0);
        assertEq(l.creatorFeeRecipient, address(0));
        assertFalse(l.verified);
        assertFalse(l.hidden);
        assertEq(l.creatorTermsHash, keccak256("terms v1"));
        assertTrue(pools.isActive(id));
        assertEq(pools.listingCount(), 1);
        assertEq(pools.listingAt(0), id);
    }

    function test_listV3_rejectsNonCanonicalPool() public {
        MockV3Pool fake = new MockV3Pool(address(weth), address(usdc), 500); // not created by the factory
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.PoolNotCanonical.selector, address(fake)));
        pools.listV3Pool(address(fake), 0, 0, address(0));

        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.NotAPool.selector, stranger));
        pools.listV3Pool(stranger, 0, 0, address(0));
    }

    function test_listV3_tokenPolicy_unlistedAndFeeOnTransferRejected() public {
        MockERC20 spam = new MockERC20("Spam (test)", "SPAM", 18);
        address p = v3f.createPool(address(spam), address(usdc), 3000);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.TokenNotSupported.selector, address(spam)));
        pools.listV3Pool(p, 0, 0, address(0));

        FeeOnTransferERC20 fot = new FeeOnTransferERC20(100);
        vm.prank(admin);
        vm.expectRevert(); // AssetRegistry refuses the FeeOnTransfer class, so it can never become listable
        registry.listAsset(address(fot), AssetRegistry.TokenClass.FeeOnTransfer, 1);
        address p2 = v3f.createPool(address(fot), address(usdc), 3000);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.TokenNotSupported.selector, address(fot)));
        pools.listV3Pool(p2, 0, 0, address(0));
    }

    function test_listV3_nativeSentinelIsNotListable() public view {
        assertFalse(pools.isTokenListable(NATIVE)); // listed in AssetRegistry, but class Native, not StandardERC20
    }

    function test_spam_duplicateRejected() public {
        vm.prank(creator);
        bytes32 id = pools.listV3Pool(v3pool, 0, 0, address(0));
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.AlreadyListed.selector, id));
        pools.listV3Pool(v3pool, keccak256("other terms"), 0, address(0));
    }

    function test_spam_creatorCooldown() public {
        address p2 = v3f.createPool(address(weth), address(usdc), 3000);
        address p3 = v3f.createPool(address(weth), address(usdc), 10000);
        vm.prank(creator);
        pools.listV3Pool(v3pool, 0, 0, address(0));
        uint64 next = uint64(block.timestamp) + COOLDOWN;
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.CreatorCooldown.selector, next));
        pools.listV3Pool(p2, 0, 0, address(0));
        vm.prank(bob); // other creators are not blocked
        pools.listV3Pool(p2, 0, 0, address(0));
        vm.warp(next);
        vm.prank(creator);
        pools.listV3Pool(p3, 0, 0, address(0));
        assertEq(pools.listingCount(), 3);
    }

    function test_listV4_requiresInitializedSortedErc20Pool() public {
        V4MinimalTypes.PoolKey memory k = _v4key(address(0));
        bytes32 poolId = keccak256(abi.encode(k));
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.PoolNotInitialized.selector, poolId));
        pools.listV4Pool(k, 0, 0, address(0));

        sv.setPrice(poolId, 79228162514264337593543950336);
        vm.prank(creator);
        bytes32 id = pools.listV4Pool(k, 0, 0, address(0));
        assertEq(pools.getListing(id).poolRef, poolId);
        assertEq(id, pools.listingId(PoolRegistry.Venue.UniswapV4, poolId));

        V4MinimalTypes.PoolKey memory bad = V4MinimalTypes.PoolKey(k.currency1, k.currency0, 3000, 60, address(0));
        vm.prank(bob);
        vm.expectRevert(PoolRegistry.UnsortedOrNativeCurrencies.selector);
        pools.listV4Pool(bad, 0, 0, address(0));
        V4MinimalTypes.PoolKey memory native = V4MinimalTypes.PoolKey(address(0), k.currency1, 3000, 60, address(0));
        vm.prank(bob);
        vm.expectRevert(PoolRegistry.UnsortedOrNativeCurrencies.selector);
        pools.listV4Pool(native, 0, 0, address(0));
    }

    function test_listV4_recordsCustomHook() public {
        V4MinimalTypes.PoolKey memory k = _v4key(address(0x2A00));
        sv.setPrice(keccak256(abi.encode(k)), 1 << 96);
        vm.prank(creator);
        bytes32 id = pools.listV4Pool(k, 0, 0, address(0));
        assertEq(pools.getListing(id).hooks, address(0x2A00));
    }

    function test_delistedTokenMakesPoolInactive() public {
        vm.prank(creator);
        bytes32 id = pools.listV3Pool(v3pool, 0, 0, address(0));
        vm.prank(admin);
        registry.delistAsset(address(usdc));
        assertFalse(pools.isActive(id));
    }

    // ---------------------------------------------------------------- creator fee field

    function test_creatorFee_zeroCeilingUntilPolicyApproved() public {
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.CreatorFeeTooHigh.selector, uint16(1), uint16(0)));
        pools.listV3Pool(v3pool, 0, 1, creator);
    }

    function test_creatorFee_cappedAndNeedsRecipient_whenPolicyAllows() public {
        PoolRegistry p = new PoolRegistry(admin, registry, address(v3f), address(sv), 1000, VERIFY_DELAY, COOLDOWN);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.CreatorFeeTooHigh.selector, uint16(1001), uint16(1000)));
        p.listV3Pool(v3pool, 0, 1001, creator);
        vm.prank(creator);
        vm.expectRevert(PoolRegistry.CreatorFeeRecipientRequired.selector);
        p.listV3Pool(v3pool, 0, 500, address(0));
        vm.prank(creator);
        bytes32 id = p.listV3Pool(v3pool, keccak256("terms"), 500, creator);
        assertEq(p.getListing(id).creatorFeeBps, 500);

        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.CreatorFeeTooHigh.selector, uint16(2001), uint16(2000)));
        new PoolRegistry(admin, registry, address(v3f), address(sv), 2001, VERIFY_DELAY, COOLDOWN);
    }

    /// The registry is a pure metadata contract: it never holds or routes value, so a creator share can
    /// never be carved from FeeCollector receipts or the 40/50/10 split.
    function test_creatorFee_touchesNoEconomicsState() public {
        PoolRegistry p = new PoolRegistry(admin, registry, address(v3f), address(sv), 1000, VERIFY_DELAY, COOLDOWN);
        uint256 count = collector.receiptCount();
        vm.prank(creator);
        p.listV3Pool(v3pool, keccak256("terms"), 1000, creator);
        assertEq(collector.receiptCount(), count);
        assertEq(address(p).balance, 0);
        (bool ok,) = address(p).call{value: 1}("");
        assertFalse(ok); // no receive / fallback: cannot even hold ETH
    }

    // ---------------------------------------------------------------- verified flag (timelocked, constrained)

    function test_verify_onlyVerifier_timelocked_finalizedByAnyone() public {
        vm.prank(creator);
        bytes32 id = pools.listV3Pool(v3pool, 0, 0, address(0));

        bytes32 role = pools.VERIFIER_ROLE();
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, role, creator));
        pools.proposeVerification(id, keccak256("evidence"));
        vm.prank(admin); // even the admin cannot verify without the role
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, role, admin));
        pools.proposeVerification(id, keccak256("evidence"));

        vm.prank(verifier);
        pools.proposeVerification(id, keccak256("evidence"));
        uint64 eta = pools.getListing(id).verifyEta;
        assertEq(eta, block.timestamp + VERIFY_DELAY);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.VerificationTimelocked.selector, eta));
        pools.finalizeVerification(id);
        assertFalse(pools.getListing(id).verified);

        vm.warp(eta);
        vm.prank(stranger);
        pools.finalizeVerification(id);
        assertTrue(pools.getListing(id).verified);
        assertEq(pools.getListing(id).evidenceHash, keccak256("evidence"));
    }

    function test_verify_cancelAndRevoke() public {
        vm.prank(creator);
        bytes32 id = pools.listV3Pool(v3pool, 0, 0, address(0));
        vm.prank(verifier);
        pools.proposeVerification(id, keccak256("e"));
        vm.prank(listingGuardian);
        pools.cancelVerification(id);
        vm.warp(block.timestamp + VERIFY_DELAY);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.NoPendingVerification.selector, id));
        pools.finalizeVerification(id);

        vm.prank(verifier);
        pools.proposeVerification(id, keccak256("e2"));
        vm.warp(block.timestamp + VERIFY_DELAY);
        pools.finalizeVerification(id);
        vm.prank(stranger);
        vm.expectRevert(PoolRegistry.NotVerifierOrGuardian.selector);
        pools.revokeVerification(id, keccak256("r"));
        vm.prank(listingGuardian);
        pools.revokeVerification(id, keccak256("r"));
        assertFalse(pools.getListing(id).verified);
    }

    function test_hide_clearsVerification_blocksReverify_neverDeletes() public {
        vm.prank(creator);
        bytes32 id = pools.listV3Pool(v3pool, 0, 0, address(0));
        vm.prank(verifier);
        pools.proposeVerification(id, keccak256("e"));
        vm.prank(listingGuardian);
        pools.hide(id, keccak256("scam report #1"));
        PoolRegistry.Listing memory l = pools.getListing(id);
        assertTrue(l.hidden);
        assertFalse(l.verified);
        assertEq(l.verifyEta, 0);
        assertFalse(pools.isActive(id));
        assertEq(l.creator, creator); // record kept

        vm.prank(verifier);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.ListingIsHidden.selector, id));
        pools.proposeVerification(id, keccak256("e"));

        vm.prank(listingGuardian);
        pools.unhide(id, keccak256("appeal accepted"));
        assertTrue(pools.isActive(id));
        // re-listing a hidden/unhidden pool is still a duplicate
        vm.warp(block.timestamp + COOLDOWN);
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.AlreadyListed.selector, id));
        pools.listV3Pool(v3pool, 0, 0, address(0));
    }

    function test_constructorBounds() public {
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.VerifyDelayTooShort.selector, uint64(1 days)));
        new PoolRegistry(admin, registry, address(v3f), address(sv), 0, 1 days, COOLDOWN);
        PoolRegistry noV4 = new PoolRegistry(admin, registry, address(v3f), address(0), 0, VERIFY_DELAY, COOLDOWN);
        vm.expectRevert(PoolRegistry.VenueDisabled.selector);
        noV4.listV4Pool(_v4key(address(0)), 0, 0, address(0));
    }

    function testFuzz_listingIdUnique(bytes32 a, bytes32 b) public view {
        vm.assume(a != b);
        assertTrue(pools.listingId(PoolRegistry.Venue.UniswapV3, a) != pools.listingId(PoolRegistry.Venue.UniswapV3, b));
        assertTrue(pools.listingId(PoolRegistry.Venue.UniswapV3, a) != pools.listingId(PoolRegistry.Venue.UniswapV4, a));
    }
}
