// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {DexFixture} from "../DexFixture.sol";
import {PoolRegistry} from "../../../src/dex/PoolRegistry.sol";
import {OmegaSwapFeeAdapter} from "../../../src/dex/OmegaSwapFeeAdapter.sol";
import {V4MinimalTypes} from "../../../src/dex/v4/V4MinimalTypes.sol";
import {MockV3Factory, MockStateView} from "../mocks/DexMocks.sol";
import {Roles} from "../../../src/economics/lib/Roles.sol";
import {AssetRegistry} from "../../../src/economics/AssetRegistry.sol";

/// A contract that claims to be the canonical WETH/USDC 500 pool.
contract LyingPool {
    address public token0;
    address public token1;
    uint24 public fee;

    constructor(address a, address b, uint24 f) {
        (token0, token1) = a < b ? (a, b) : (b, a);
        fee = f;
    }
}

/// Returns malformed ABI data (64-byte answers) for every pool getter.
contract MalformedPool {
    fallback() external {
        assembly {
            mstore(0, 1)
            mstore(32, 2)
            return(0, 64)
        }
    }
}

/// Answers differently depending on remaining gas (a "stateless liar"): it still cannot pass the factory check.
contract GasLiarPool {
    address internal a;
    address internal b;

    constructor(address a_, address b_) {
        (a, b) = a_ < b_ ? (a_, b_) : (b_, a_);
    }

    function token0() external view returns (address) {
        return gasleft() % 2 == 0 ? a : b;
    }

    function token1() external view returns (address) {
        return gasleft() % 2 == 0 ? b : a;
    }

    function fee() external pure returns (uint24) {
        return 500;
    }
}

/// RED TEAM (DEX track) — PoolRegistry: permissions, griefing, spoofed pools, listing manipulation.
contract RedteamRegistryTest is DexFixture {
    PoolRegistry internal pools;
    PoolRegistry internal poolsWithCreatorFee; // a registry deployed with a non-zero creator-fee ceiling
    MockV3Factory internal v3f;
    MockStateView internal sv;
    address internal v3pool;
    address internal verifier = makeAddr("verifier");
    address internal listingGuardian = makeAddr("listingGuardian");
    address internal realCreator = makeAddr("realCreator");
    address internal squatter = makeAddr("squatter");

    function setUp() public override {
        super.setUp();
        v3f = new MockV3Factory();
        sv = new MockStateView();
        pools = new PoolRegistry(admin, registry, address(v3f), address(sv), 0, 3 days, 1 hours);
        poolsWithCreatorFee = new PoolRegistry(admin, registry, address(v3f), address(sv), 2_000, 3 days, 1 hours);
        vm.startPrank(admin);
        pools.grantRole(pools.VERIFIER_ROLE(), verifier);
        pools.grantRole(pools.LISTING_GUARDIAN_ROLE(), listingGuardian);
        poolsWithCreatorFee.grantRole(pools.LISTING_GUARDIAN_ROLE(), listingGuardian);
        poolsWithCreatorFee.grantRole(pools.VERIFIER_ROLE(), verifier);
        vm.stopPrank();
        v3pool = v3f.createPool(address(weth), address(usdc), 500);
    }

    // ------------------------------------------------------------------ RT-DEX-03 listing squatting (fixed)

    /// Regression (was the PoC): the first lister of an existing pool used to become its permanent "creator",
    /// and hiding the squatted listing blocked the pool forever. Now: hiding alone still keeps the record in
    /// place (hide is reversible), but the guardian can supersede the hidden listing, which archives it
    /// (still readable) and frees the pool key for the real creator.
    function test_RT_DEX_03_firstListerSquat_hiddenThenSuperseded_realCreatorLists() public {
        vm.prank(squatter);
        bytes32 id = pools.listV3Pool(v3pool, keccak256("scam terms"), 0, address(0));

        vm.prank(realCreator);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.AlreadyListed.selector, id));
        pools.listV3Pool(v3pool, keccak256("real terms"), 0, address(0));

        vm.prank(listingGuardian);
        pools.hide(id, keccak256("squatted"));
        assertFalse(pools.isActive(id));
        // Hidden is not superseded: the key stays occupied until the guardian supersedes.
        vm.prank(realCreator);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.AlreadyListed.selector, id));
        pools.listV3Pool(v3pool, keccak256("real terms"), 0, address(0));

        vm.prank(listingGuardian);
        bytes32 archiveId = pools.supersede(id, keccak256("squatted"));

        // History kept: the squatter's record is readable under its archive id.
        PoolRegistry.ArchivedListing memory a = pools.getArchivedListing(archiveId);
        assertEq(a.canonicalId, id);
        assertEq(a.listing.creator, squatter);
        assertEq(a.listing.creatorTermsHash, keccak256("scam terms"));
        assertTrue(a.listing.hidden);
        assertEq(a.supersededBy, listingGuardian);
        assertEq(pools.archivedListingsOf(id).length, 1);

        // The pool key is free: the real creator lists the same canonical pool under the same id.
        vm.prank(realCreator);
        bytes32 id2 = pools.listV3Pool(v3pool, keccak256("real terms"), 0, address(0));
        assertEq(id2, id);
        assertEq(pools.getListing(id).creator, realCreator);
        assertEq(pools.getListing(id).creatorTermsHash, keccak256("real terms"));
        assertFalse(pools.getListing(id).hidden);
        assertTrue(pools.isActive(id));
        assertEq(pools.listingCount(), 1); // the key is indexed once
        // unhide on the new record does not resurrect the squatter
        vm.prank(listingGuardian);
        pools.unhide(id, bytes32(0));
        assertEq(pools.getListing(id).creator, realCreator);
    }

    /// Regression (was the PoC): with a non-zero creator-fee ceiling, the squatter fixes a 20% recipient at
    /// listing. Now the listed terms are only a claim: the effective creator fee is 0 until a verifier
    /// attests the creator of that record, which the squatter cannot obtain; and the record can be superseded.
    function test_RT_DEX_03_squatterCreatorFee_notHonouredWithoutAttestation() public {
        vm.prank(squatter);
        bytes32 id = poolsWithCreatorFee.listV3Pool(v3pool, keccak256("terms"), 2_000, squatter);
        PoolRegistry.Listing memory l = poolsWithCreatorFee.getListing(id);
        assertEq(l.creatorFeeRecipient, squatter); // the claim is recorded as written
        assertEq(l.creatorFeeBps, 2_000);
        (uint16 bps, address recipient) = poolsWithCreatorFee.effectiveCreatorFee(id);
        assertEq(bps, 0);
        assertEq(recipient, address(0));
        assertEq(poolsWithCreatorFee.effectiveCreatorFeeBps(id), 0);
        // Not even years later, and not after verification of the pool itself.
        vm.prank(verifier);
        poolsWithCreatorFee.proposeVerification(id, keccak256("pool is canonical"));
        vm.warp(block.timestamp + 365 days);
        poolsWithCreatorFee.finalizeVerification(id);
        assertEq(poolsWithCreatorFee.effectiveCreatorFeeBps(id), 0);
        // The squatter cannot attest itself.
        bytes32 role = poolsWithCreatorFee.VERIFIER_ROLE();
        vm.prank(squatter);
        vm.expectRevert(abi.encodeWithSelector(Roles.MissingRole.selector, role, squatter));
        poolsWithCreatorFee.proposeCreatorAttestation(id, keccak256("trust me"));

        // Guardian hides and supersedes; the real creator lists and, once attested, gets its terms honoured.
        vm.startPrank(listingGuardian);
        poolsWithCreatorFee.hide(id, keccak256("squatted"));
        poolsWithCreatorFee.supersede(id, keccak256("squatted"));
        vm.stopPrank();
        vm.prank(realCreator);
        poolsWithCreatorFee.listV3Pool(v3pool, keccak256("real terms"), 500, realCreator);
        assertEq(poolsWithCreatorFee.effectiveCreatorFeeBps(id), 0);
        vm.prank(verifier);
        poolsWithCreatorFee.proposeCreatorAttestation(id, keccak256("deployer signature + factory tx"));
        vm.warp(block.timestamp + 3 days);
        poolsWithCreatorFee.finalizeCreatorAttestation(id);
        (bps, recipient) = poolsWithCreatorFee.effectiveCreatorFee(id);
        assertEq(bps, 500);
        assertEq(recipient, realCreator);
        // The archived squatter record never carries an honoured fee.
        bytes32 archiveId = poolsWithCreatorFee.archivedListingsOf(id)[0];
        assertFalse(poolsWithCreatorFee.getArchivedListing(archiveId).listing.creatorAttested);
    }

    // ------------------------------------------------------------------ RT-DEX-04 sybil spam

    /// Hypothesis: the per-creator cooldown is a per-address limit, so N fresh addresses list N pools in one
    /// block. For v4, pool keys are unbounded (any fee / tickSpacing / hook), so the listing set is unbounded.
    function test_RT_DEX_04_cooldownBypassedBySybils_v4Unbounded() public {
        (address a, address b) = address(weth) < address(usdc) ? (address(weth), address(usdc)) : (address(usdc), address(weth));
        uint256 n = 25;
        for (uint256 i; i < n; ++i) {
            V4MinimalTypes.PoolKey memory k =
                V4MinimalTypes.PoolKey(a, b, uint24(100 + i), int24(int256(1 + i)), address(uint160(0xdead0000 + i)));
            sv.setPrice(keccak256(abi.encode(k)), 1 << 96); // on 4663: PoolManager.initialize is permissionless
            vm.prank(address(uint160(0x5000 + i)));
            pools.listV4Pool(k, bytes32(0), 0, address(0));
        }
        assertEq(pools.listingCount(), n);
    }

    // ------------------------------------------------------------------ spoofed pools

    function test_RT_spoofedPools_rejected() public {
        LyingPool liar = new LyingPool(address(weth), address(usdc), 500);
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.PoolNotCanonical.selector, address(liar)));
        pools.listV3Pool(address(liar), bytes32(0), 0, address(0));

        MalformedPool mal = new MalformedPool();
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.NotAPool.selector, address(mal)));
        pools.listV3Pool(address(mal), bytes32(0), 0, address(0));

        GasLiarPool gl = new GasLiarPool(address(weth), address(usdc));
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.PoolNotCanonical.selector, address(gl)));
        pools.listV3Pool(address(gl), bytes32(0), 0, address(0));

        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.NotAPool.selector, address(0xBEEF)));
        pools.listV3Pool(address(0xBEEF), bytes32(0), 0, address(0));
    }

    /// v4: a key that was never initialized (StateView price 0) cannot be listed; native currency refused.
    function test_RT_v4_uninitializedOrNative_rejected() public {
        (address a, address b) = address(weth) < address(usdc) ? (address(weth), address(usdc)) : (address(usdc), address(weth));
        V4MinimalTypes.PoolKey memory k = V4MinimalTypes.PoolKey(a, b, 3000, 60, address(0));
        vm.expectRevert(abi.encodeWithSelector(PoolRegistry.PoolNotInitialized.selector, keccak256(abi.encode(k))));
        pools.listV4Pool(k, bytes32(0), 0, address(0));
        k.currency0 = address(0);
        vm.expectRevert(PoolRegistry.UnsortedOrNativeCurrencies.selector);
        pools.listV4Pool(k, bytes32(0), 0, address(0));
    }

    // ------------------------------------------------------------------ permissions

    function test_RT_rolesRequired() public {
        vm.prank(squatter);
        bytes32 id = pools.listV3Pool(v3pool, bytes32(0), 0, address(0));
        vm.startPrank(squatter);
        vm.expectRevert();
        pools.proposeVerification(id, bytes32(0));
        vm.expectRevert();
        pools.hide(id, bytes32(0));
        vm.expectRevert(PoolRegistry.NotVerifierOrGuardian.selector);
        pools.revokeVerification(id, bytes32(0));
        vm.expectRevert(PoolRegistry.NotVerifierOrGuardian.selector);
        pools.cancelVerification(id);
        vm.stopPrank();
        // admin without VERIFIER_ROLE cannot verify
        vm.prank(admin);
        vm.expectRevert();
        pools.proposeVerification(id, bytes32(0));
    }

    // ------------------------------------------------------------------ token policy changes after listing

    /// A token delisted (e.g. its proxy was upgraded to a taxed implementation) makes the listing inactive at
    /// once. A verification proposed before can still finalize: `verified` and `isActive` are independent, so
    /// clients must gate on isActive (RT-DEX-05, informational).
    function test_RT_DEX_05_delistedTokenInactive_butVerificationStillFinalizes() public {
        vm.prank(squatter);
        bytes32 id = pools.listV3Pool(v3pool, bytes32(0), 0, address(0));
        vm.prank(verifier);
        pools.proposeVerification(id, keccak256("evidence"));
        vm.prank(admin);
        registry.delistAsset(address(usdc));
        assertFalse(pools.isActive(id));
        vm.warp(block.timestamp + 3 days);
        pools.finalizeVerification(id);
        assertTrue(pools.getListing(id).verified);
        assertFalse(pools.isActive(id));
        // The combined view clients must use never shows this pool as verified (RT-DEX-05 fix).
        assertFalse(pools.isVerifiedAndActive(id));
        // Re-listing the token makes it verified-and-active again without any registry action.
        vm.prank(admin);
        registry.listAsset(address(usdc), AssetRegistry.TokenClass.StandardERC20, 7);
        assertTrue(pools.isVerifiedAndActive(id));
    }

    /// The registry is discovery only: the adapter does not consult it, so a guardian-hidden pool tier is still
    /// reachable through the adapter if the user signs that pool fee. (By design: pools are Uniswap's canonical
    /// pools for (tokenIn, tokenOut, fee); the registry cannot be spoofed into routing.)
    function test_RT_hiddenListing_doesNotAffectAdapterRouting() public {
        vm.prank(squatter);
        bytes32 id = pools.listV3Pool(v3pool, bytes32(0), 0, address(0));
        vm.prank(listingGuardian);
        pools.hide(id, keccak256("hidden"));
        OmegaSwapFeeAdapter.SwapQuote memory q = _wethToUsdc(1e18);
        vm.prank(trader);
        (uint256 out,) = adapter.swap(q, "");
        assertGt(out, 0);
    }

    /// The registry holds no funds and cannot receive ETH.
    function test_RT_registryHoldsNothing() public {
        vm.deal(squatter, 1 ether);
        vm.prank(squatter);
        (bool ok,) = address(pools).call{value: 1}("");
        assertFalse(ok);
    }
}
