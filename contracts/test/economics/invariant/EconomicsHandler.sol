// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Economics} from "../../../src/economics/lib/Economics.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {RevenueRouter} from "../../../src/economics/RevenueRouter.sol";
import {BuybackReserve} from "../../../src/economics/BuybackReserve.sol";
import {BuybackExecutor} from "../../../src/economics/BuybackExecutor.sol";
import {BurnVerifier} from "../../../src/economics/BurnVerifier.sol";
import {RewardDistributor} from "../../../src/economics/RewardDistributor.sol";
import {TeamTreasuryLedger} from "../../../src/economics/TeamTreasuryLedger.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {MockLOCK} from "../../../src/mocks/MockLOCK.sol";
import {MockMarketAdapter} from "../../../src/mocks/MockMarketAdapter.sol";
import {MerkleHelper} from "../utils/MerkleHelper.sol";

/// Random receipts / retries / refunds / settlements / buybacks / burns / roots / claims / team
/// withdrawals across three assets (6-dec ERC-20, 18-dec ERC-20, native) and three users.
contract EconomicsHandler is Test {
    address internal constant NATIVE = Economics.NATIVE;

    struct Deps {
        FeeCollector collector;
        RevenueRouter router;
        BuybackReserve reserve;
        BuybackExecutor executor;
        BurnVerifier burnVerifier;
        RewardDistributor distributor;
        TeamTreasuryLedger team;
        MockLOCK lock;
        MockMarketAdapter market;
        address keeper;
        address publisher;
        address teamOperator;
        bytes32 product;
    }

    Deps internal d;
    address[] public assets;
    address[3] public users;

    bytes32[] public keys;
    mapping(bytes32 => address) public keyAsset;
    mapping(bytes32 => bytes32) public keyRid;

    uint256 public firstEpoch;
    uint256[] public rootedEpochs;
    mapping(uint256 => bool) public rooted;
    // epoch => asset => user index => leaf amount
    mapping(uint256 => mapping(address => uint256[3])) internal _leafAmt;
    mapping(uint256 => bytes32[]) internal _leaves;

    // ghosts
    mapping(address => uint256) public ghostCollected;
    mapping(address => uint256) public ghostRefunded;
    mapping(address => uint256) public ghostClaimed;
    mapping(address => uint256) public ghostTeamWithdrawn;
    uint256 public doubleClaimSucceeded;
    uint256 public ridCounter = 1_000_000;
    uint256 public calls;
    uint256 public okClaims;
    uint256 public okSettles;
    uint256 public okBuybacks;
    uint256 public failedBuybacks;
    uint256 public okRefunds;

    constructor(Deps memory deps, address[] memory assets_, address[3] memory users_) {
        d = deps;
        assets = assets_;
        users = users_;
        firstEpoch = deps.distributor.currentEpoch();
    }

    receive() external payable {}

    function _asset(uint256 seed) internal view returns (address) {
        return assets[seed % assets.length];
    }

    // ---------------------------------------------------------------- actions

    function collect(uint256 assetSeed, uint256 amount, uint256 retrySeed) external {
        calls++;
        if (retrySeed % 7 == 0 && keys.length > 0) {
            bytes32 k = keys[retrySeed % keys.length];
            FeeCollector.Receipt memory r = d.collector.getReceipt(k);
            (, bool created) = d.collector.collect(d.product, r.receiptId, r.asset, r.amount);
            assertFalse(created, "retry must be a no-op");
            return;
        }
        address asset = _asset(assetSeed);
        amount = bound(amount, 1, asset == NATIVE ? 1_000 ether : 1e27);
        bytes32 rid = bytes32(++ridCounter);
        bytes32 key;
        if (asset == NATIVE) {
            vm.deal(address(this), address(this).balance + amount);
            (key,) = d.collector.collect{value: amount}(d.product, rid, asset, amount);
        } else {
            MockERC20(asset).mint(address(this), amount);
            MockERC20(asset).approve(address(d.collector), amount);
            (key,) = d.collector.collect(d.product, rid, asset, amount);
        }
        keys.push(key);
        keyAsset[key] = asset;
        ghostCollected[asset] += amount;
    }

    function refund(uint256 seed) external {
        calls++;
        if (keys.length == 0) return;
        for (uint256 i = 0; i < keys.length; ++i) {
            bytes32 k = keys[(seed % keys.length + i) % keys.length];
            FeeCollector.Receipt memory r = d.collector.getReceipt(k);
            if (r.status == FeeCollector.ReceiptStatus.Received) {
                d.collector.refund(k, address(this));
                ghostRefunded[r.asset] += r.amount;
                okRefunds++;
                return;
            }
        }
    }

    function settle(uint256 assetSeed, uint256 maxCount) external {
        calls++;
        address asset = _asset(assetSeed);
        maxCount = bound(maxCount, 1, 12);
        vm.warp(block.timestamp + d.router.SETTLEMENT_DELAY());
        bytes32[] memory batch = new bytes32[](maxCount);
        uint256 n;
        for (uint256 i = 0; i < keys.length && n < maxCount; ++i) {
            FeeCollector.Receipt memory r = d.collector.getReceipt(keys[i]);
            if (r.asset == asset && r.status == FeeCollector.ReceiptStatus.Received) batch[n++] = keys[i];
        }
        if (n == 0) return;
        assembly ("memory-safe") {
            mstore(batch, n)
        }
        d.router.settle(asset, batch);
        okSettles++;
    }

    function warp(uint256 secs) external {
        calls++;
        vm.warp(block.timestamp + bound(secs, 1, 4 days));
    }

    function buyback(uint256 assetSeed, uint256 amount, uint256 modeSeed) external {
        calls++;
        address asset = _asset(assetSeed);
        uint256 avail = d.reserve.reserved(asset);
        if (avail == 0) return;
        amount = bound(amount, 1, avail);
        uint256 out = d.market.quoteExactIn(asset, address(d.lock), amount);
        if (out == 0) return;
        d.market.setMode(modeSeed % 4 == 0 ? MockMarketAdapter.Mode.ShortChange : MockMarketAdapter.Mode.Honest);
        BuybackExecutor.Quote memory q = BuybackExecutor.Quote({
            adapter: address(d.market),
            assetIn: asset,
            amountIn: amount,
            quotedOut: out,
            minOut: out,
            issuedAt: uint64(block.timestamp),
            expiry: uint64(block.timestamp + 5 minutes)
        });
        vm.prank(d.keeper);
        (bool ok, uint256 pid) = d.executor.executeBuyback(q);
        if (ok) {
            d.burnVerifier.burn(pid);
            okBuybacks++;
        } else {
            failedBuybacks++;
        }
    }

    function publishRoot(uint256 epochSeed) external {
        calls++;
        uint256 cur = d.distributor.currentEpoch();
        if (cur <= firstEpoch) return;
        uint256 e = firstEpoch + (epochSeed % (cur - firstEpoch)); // closed epochs only
        if (rooted[e]) return;
        bytes32[] memory leaves = new bytes32[](3 * assets.length);
        uint256 n;
        for (uint256 a = 0; a < assets.length; ++a) {
            uint256 f = d.distributor.funding(e, assets[a]);
            for (uint256 u = 0; u < 3; ++u) {
                uint256 amt = f * (u + 1) / 6; // weights 1:2:3
                _leafAmt[e][assets[a]][u] = amt;
                leaves[n++] = d.distributor.leafHash(e, users[u], assets[a], amt);
            }
        }
        _leaves[e] = leaves;
        vm.prank(d.publisher);
        d.distributor.proposeRoot(e, MerkleHelper.root(leaves), 6, keccak256(abi.encode("snapshot", e)));
        rooted[e] = true;
        rootedEpochs.push(e);
        vm.warp(block.timestamp + d.distributor.CHALLENGE_WINDOW());
    }

    function claim(uint256 epochSeed, uint256 userSeed, uint256 assetSeed) external {
        calls++;
        if (rootedEpochs.length == 0) return;
        uint256 e = rootedEpochs[epochSeed % rootedEpochs.length];
        if (!d.distributor.isRootActive(e)) return;
        uint256 u = userSeed % 3;
        uint256 a = assetSeed % assets.length;
        address asset = assets[a];
        uint256 amt = _leafAmt[e][asset][u];
        if (amt == 0) return;
        bytes32[] memory proof = MerkleHelper.proof(_leaves[e], a * 3 + u);
        bool already = d.distributor.hasClaimed(e, users[u], asset);
        try d.distributor.claim(e, users[u], asset, amt, proof) {
            if (already) doubleClaimSucceeded++;
            ghostClaimed[asset] += amt;
            okClaims++;
        } catch {
            assertTrue(already, "first valid claim must succeed");
        }
    }

    function teamWithdraw(uint256 assetSeed, uint256 amount) external {
        calls++;
        address asset = _asset(assetSeed);
        uint256 avail = d.team.accounted(asset);
        if (avail == 0) return;
        amount = bound(amount, 1, avail);
        vm.prank(d.teamOperator);
        d.team.withdraw(asset, amount);
        ghostTeamWithdrawn[asset] += amount;
    }

    // ---------------------------------------------------------------- views for invariants

    function keysLength() external view returns (uint256) {
        return keys.length;
    }

    function rootedLength() external view returns (uint256) {
        return rootedEpochs.length;
    }

    function assetsLength() external view returns (uint256) {
        return assets.length;
    }
}
