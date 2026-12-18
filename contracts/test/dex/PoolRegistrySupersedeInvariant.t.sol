// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {EconomicsFixture} from "../economics/utils/EconomicsFixture.sol";
import {PoolRegistry} from "../../src/dex/PoolRegistry.sol";
import {V4MinimalTypes} from "../../src/dex/v4/V4MinimalTypes.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockV3Factory, MockStateView} from "./mocks/DexMocks.sol";

/// Random listing / verification / attestation / hide / unhide / supersede over a small key set, so that keys
/// get re-listed and superseded repeatedly. `supersede` is wrapped with a before/after balance check of every
/// tracked holder (ETH, WETH, USDC).
contract RegistryHandler is Test {
    PoolRegistry internal pools;
    MockERC20 internal weth;
    MockERC20 internal usdc;
    address internal verifier;
    address internal guardian;
    address[] internal holders;
    address[4] internal actors = [address(0xA11CE), address(0xB0B), address(0xCA401), address(0xD0D0)];
    V4MinimalTypes.PoolKey[] internal keys;
    bytes32[] public ids;

    uint256 public ghostSupersedes;
    uint256 public ghostBalanceChanges;
    uint256 public ghostHistoryMismatch;
    uint256 public ghostRelists;

    constructor(
        PoolRegistry p,
        MockStateView sv,
        MockERC20 w,
        MockERC20 u,
        address verifier_,
        address guardian_,
        address[] memory holders_
    ) {
        pools = p;
        weth = w;
        usdc = u;
        verifier = verifier_;
        guardian = guardian_;
        holders = holders_;
        (address a, address b) = address(w) < address(u) ? (address(w), address(u)) : (address(u), address(w));
        for (uint256 i; i < 3; ++i) {
            V4MinimalTypes.PoolKey memory k = V4MinimalTypes.PoolKey(a, b, uint24(500 + i), int24(10), address(0));
            sv.setPrice(V4MinimalTypes.toId(k), 1 << 96);
            keys.push(k);
            ids.push(p.listingId(PoolRegistry.Venue.UniswapV4, V4MinimalTypes.toId(k)));
        }
    }

    function _id(uint256 s) internal view returns (bytes32) {
        return ids[s % ids.length];
    }

    function list(uint256 actorSeed, uint256 keySeed, uint16 bps) external {
        V4MinimalTypes.PoolKey memory k = keys[keySeed % keys.length];
        address who = actors[actorSeed % actors.length];
        bps = uint16(bound(bps, 0, pools.MAX_CREATOR_FEE_BPS()));
        bool hadHistory = pools.archivedListingsOf(_id(keySeed)).length > 0;
        vm.warp(block.timestamp + pools.LISTING_COOLDOWN());
        vm.prank(who);
        try pools.listV4Pool(k, keccak256(abi.encode(who)), bps, bps == 0 ? address(0) : who) {
            if (hadHistory) ghostRelists++;
        } catch {}
    }

    function proposeVerification(uint256 s) external {
        vm.prank(verifier);
        try pools.proposeVerification(_id(s), keccak256("e")) {} catch {}
    }

    function proposeAttestation(uint256 s) external {
        vm.prank(verifier);
        try pools.proposeCreatorAttestation(_id(s), keccak256("a")) {} catch {}
    }

    function finalize(uint256 s) external {
        vm.warp(block.timestamp + pools.VERIFY_DELAY());
        try pools.finalizeVerification(_id(s)) {} catch {}
        try pools.finalizeCreatorAttestation(_id(s)) {} catch {}
    }

    function hide(uint256 s) external {
        vm.prank(guardian);
        try pools.hide(_id(s), bytes32(s)) {} catch {}
    }

    function unhide(uint256 s) external {
        vm.prank(guardian);
        try pools.unhide(_id(s), bytes32(s)) {} catch {}
    }

    function supersede(uint256 s) external {
        bytes32 id = _id(s);
        PoolRegistry.Listing memory before = pools.getListing(id);
        uint256 n = holders.length;
        uint256[] memory b = new uint256[](3 * n);
        for (uint256 i; i < n; ++i) {
            b[i] = holders[i].balance;
            b[n + i] = weth.balanceOf(holders[i]);
            b[2 * n + i] = usdc.balanceOf(holders[i]);
        }
        vm.prank(guardian);
        try pools.supersede(id, bytes32(s)) returns (bytes32 archiveId) {
            ghostSupersedes++;
            PoolRegistry.ArchivedListing memory a = pools.getArchivedListing(archiveId);
            if (a.listing.creator != before.creator || a.listing.listedAt != before.listedAt || a.canonicalId != id) {
                ghostHistoryMismatch++;
            }
        } catch {}
        for (uint256 i; i < n; ++i) {
            if (
                holders[i].balance != b[i] || weth.balanceOf(holders[i]) != b[n + i]
                    || usdc.balanceOf(holders[i]) != b[2 * n + i]
            ) ghostBalanceChanges++;
        }
    }

    /// Strangers send tokens to the registry; this must not interact with supersede.
    function donate(uint96 amt) external {
        weth.mint(address(pools), uint256(amt) % 1e18);
    }

    function idCount() external view returns (uint256) {
        return ids.length;
    }
}

contract PoolRegistrySupersedeInvariantTest is EconomicsFixture {
    PoolRegistry internal pools;
    RegistryHandler internal handler;
    MockStateView internal sv;
    address internal verifier = makeAddr("verifier");
    address internal listingGuardian = makeAddr("listingGuardian");
    address[] internal holders;
    uint256 internal collectorWeth;
    uint256 internal collectorUsdc;

    function setUp() public override {
        super.setUp();
        sv = new MockStateView();
        pools = new PoolRegistry(admin, registry, address(new MockV3Factory()), address(sv), 1_000, 3 days, 1 hours);
        vm.startPrank(admin);
        pools.grantRole(pools.VERIFIER_ROLE(), verifier);
        pools.grantRole(pools.LISTING_GUARDIAN_ROLE(), listingGuardian);
        vm.stopPrank();

        holders.push(address(pools));
        holders.push(address(collector));
        holders.push(address(router));
        holders.push(address(reserve));
        holders.push(address(distributor));
        holders.push(address(team));
        holders.push(listingGuardian);
        holders.push(verifier);
        holders.push(address(0xA11CE));
        holders.push(address(0xB0B));
        holders.push(address(0xCA401));
        holders.push(address(0xD0D0));
        for (uint256 i; i < holders.length; ++i) {
            if (holders[i].code.length == 0) vm.deal(holders[i], 1 ether + i);
            weth.mint(holders[i], 1e18 + i);
            usdc.mint(holders[i], 1e6 + i);
        }
        handler = new RegistryHandler(pools, sv, weth, usdc, verifier, listingGuardian, holders);
        collectorWeth = weth.balanceOf(address(collector));
        collectorUsdc = usdc.balanceOf(address(collector));
        targetContract(address(handler));
    }

    /// Superseding never changes any balance (checked around every supersede call).
    function invariant_supersedeNeverChangesBalances() public view {
        assertEq(handler.ghostBalanceChanges(), 0);
    }

    /// Nothing in the campaign moves value out of the economics contracts or the registry.
    function invariant_economicsBalancesUntouched() public view {
        assertEq(weth.balanceOf(address(collector)), collectorWeth);
        assertEq(usdc.balanceOf(address(collector)), collectorUsdc);
        assertEq(address(pools).balance, 0);
    }

    /// The archive is the full history: each superseded record matches what it replaced, and the archive size
    /// equals the number of successful supersedes.
    function invariant_archiveIsCompleteHistory() public view {
        assertEq(handler.ghostHistoryMismatch(), 0);
        uint256 total;
        for (uint256 i; i < handler.idCount(); ++i) {
            bytes32 id = handler.ids(i);
            bytes32[] memory hist = pools.archivedListingsOf(id);
            total += hist.length;
            for (uint256 v; v < hist.length; ++v) {
                PoolRegistry.ArchivedListing memory a = pools.getArchivedListing(hist[v]);
                assertEq(a.canonicalId, id);
                assertEq(a.version, v);
                assertTrue(a.listing.hidden); // only hidden listings are ever superseded
            }
        }
        assertEq(total, handler.ghostSupersedes());
    }

    /// A non-zero effective creator fee implies an attested, visible listing.
    function invariant_creatorFeeOnlyWhenAttested() public view {
        for (uint256 i; i < handler.idCount(); ++i) {
            bytes32 id = handler.ids(i);
            (uint16 bps, address r) = pools.effectiveCreatorFee(id);
            PoolRegistry.Listing memory l = pools.getListing(id);
            if (bps != 0 || r != address(0)) {
                assertTrue(l.creatorAttested);
                assertFalse(l.hidden);
            }
            if (pools.isVerifiedAndActive(id)) assertTrue(l.verified && pools.isActive(id));
        }
    }

    /// Non-vacuity: a fixed sequence reaches supersede, re-listing and an honoured attested fee.
    function test_handlerSequence_reachesSupersedeAndRelist() public {
        handler.list(0, 0, 500);
        handler.proposeAttestation(0);
        handler.finalize(0);
        (uint16 bps,) = pools.effectiveCreatorFee(handler.ids(0));
        assertEq(bps, 500);
        handler.hide(0);
        handler.supersede(0);
        handler.list(1, 0, 0);
        assertEq(handler.ghostSupersedes(), 1);
        assertEq(handler.ghostRelists(), 1);
        assertEq(handler.ghostBalanceChanges(), 0);
        invariant_archiveIsCompleteHistory();
        invariant_creatorFeeOnlyWhenAttested();
    }
}
