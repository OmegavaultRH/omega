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
import {Roles} from "../../../src/economics/lib/Roles.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {MockLOCK} from "../../../src/mocks/MockLOCK.sol";
import {MockMarketAdapter} from "../../../src/mocks/MockMarketAdapter.sol";
import {MerkleHelper} from "../utils/MerkleHelper.sol";

/// Red-team invariant handler: random receipts (incl. 1-3 wei dust receipts and retries), refunds by the
/// right and wrong parties, product re-pointing attacks, settlements (incl. duplicated keys), donations
/// to every contract, buybacks + burns, root proposals (honest, over-allocated, zero-eligible), vetoes,
/// claims, cross-epoch/cross-asset proof replays, expiry, retained re-allocation, team withdrawals and
/// role chaos (stranger grants, admin trying to remove the guardian, random renounces) and buyback
/// configuration chaos (RT-06/RT-07: instant keeper grants, guardian removal, unscheduled markets, 1-wei quotes).
contract RedTeamHandler is Test {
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
        address admin;
        address keeper;
        address publisher;
        address guardian;
        address policyAdmin;
        address teamOperator;
        address attacker;
        address donor;
        bytes32 product;
        address buybackGuardian;
    }

    Deps internal d;
    address[] public assets;
    address[3] public users;

    bytes32[] public keys;
    uint256 public firstEpoch;
    uint256[] public rootedEpochs;
    mapping(uint256 => bool) public rooted;
    mapping(uint256 => mapping(address => uint256[3])) internal _leafAmt;
    mapping(uint256 => bytes32[]) internal _leaves;
    mapping(uint256 => mapping(address => mapping(uint256 => bool))) internal _paid;

    // ghosts
    mapping(address => uint256) public ghostCollected;
    mapping(address => uint256) public ghostRefunded;
    mapping(address => uint256) public ghostClaimed;
    mapping(address => mapping(address => uint256)) public donated; // asset => target => amount
    uint256 public violations; // any forbidden action that succeeded
    uint256 public ridCounter = 5_000_000;
    uint256 public okSettles;
    uint256 public okClaims;
    uint256 public okBuybacks;
    uint256 public okRefunds;
    uint256 public blockedAttacks;
    uint256 public okExpires;
    uint256 public okReallocs;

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

    function _bal(address asset, address who) internal view returns (uint256) {
        return asset == NATIVE ? who.balance : MockERC20(asset).balanceOf(who);
    }

    // ------------------------------------------------------------------ intake

    function collect(uint256 assetSeed, uint256 amount, uint256 flags) external {
        if (flags % 9 == 0 && keys.length > 0) {
            FeeCollector.Receipt memory r = d.collector.getReceipt(keys[flags % keys.length]);
            (, bool created) = d.collector.collect(d.product, r.receiptId, r.asset, r.amount);
            if (created) violations++;
            return;
        }
        address asset = _asset(assetSeed);
        amount = flags % 3 == 0 ? bound(amount, 1, 3) : bound(amount, 1, asset == NATIVE ? 1_000 ether : 1e27);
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
        ghostCollected[asset] += amount;
    }

    function refund(uint256 seed) external {
        if (keys.length == 0) return;
        bytes32 k = keys[seed % keys.length];
        FeeCollector.Receipt memory r = d.collector.getReceipt(k);
        if (r.status != FeeCollector.ReceiptStatus.Received) return;
        d.collector.refund(k, address(this));
        ghostRefunded[r.asset] += r.amount;
        okRefunds++;
    }

    /// Product manager re-points the product to the attacker, who tries to refund every pending receipt.
    function repointAttack(uint256 seed) external {
        if (keys.length == 0) return;
        vm.prank(d.admin);
        d.collector.registerProduct(d.product, d.attacker, keccak256("attack"));
        uint256 n = keys.length < 8 ? keys.length : 8;
        for (uint256 i = 0; i < n; ++i) {
            bytes32 k = keys[(seed % keys.length + i) % keys.length];
            vm.prank(d.attacker);
            try d.collector.refund(k, d.attacker) {
                violations++;
            } catch {
                blockedAttacks++;
            }
        }
        vm.prank(d.admin);
        d.collector.registerProduct(d.product, address(this), keccak256("restored"));
    }

    function settle(uint256 assetSeed, uint256 maxCount, uint256 dupSeed) external {
        address asset = _asset(assetSeed);
        maxCount = bound(maxCount, 1, 16);
        vm.warp(block.timestamp + d.router.SETTLEMENT_DELAY());
        bytes32[] memory batch = new bytes32[](maxCount + 1);
        uint256 n;
        for (uint256 i = 0; i < keys.length && n < maxCount; ++i) {
            FeeCollector.Receipt memory r = d.collector.getReceipt(keys[i]);
            if (r.asset == asset && r.status == FeeCollector.ReceiptStatus.Received) batch[n++] = keys[i];
        }
        if (n == 0) return;
        if (dupSeed % 5 == 0) {
            batch[n++] = batch[0]; // duplicate key: whole batch must revert
            assembly ("memory-safe") {
                mstore(batch, n)
            }
            try d.router.settle(asset, batch) {
                violations++;
            } catch {
                blockedAttacks++;
            }
            return;
        }
        assembly ("memory-safe") {
            mstore(batch, n)
        }
        d.router.settle(asset, batch);
        okSettles++;
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, secs % 5 == 0 ? 120 days : 8 days));
    }

    /// Unsolicited transfers to any contract (the "donation / inflation" family).
    function donate(uint256 assetSeed, uint256 targetSeed, uint256 amount) external {
        address asset = _asset(assetSeed);
        address[7] memory targets = [
            address(d.collector),
            address(d.router),
            address(d.reserve),
            address(d.distributor),
            address(d.team),
            address(d.executor),
            address(d.burnVerifier)
        ];
        address t = targets[targetSeed % 7];
        amount = bound(amount, 1, 1e24);
        if (asset == NATIVE) vm.deal(t, t.balance + amount);
        else MockERC20(asset).mint(t, amount);
        donated[asset][t] += amount;
    }

    // ------------------------------------------------------------------ buyback

    function buyback(uint256 assetSeed, uint256 amount, uint256 modeSeed) external {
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
            okBuybacks++;
            if (modeSeed % 2 == 0) d.burnVerifier.burn(pid);
            else d.burnVerifier.tryBurn(pid);
        }
    }

    // ------------------------------------------------------------------ rewards

    function publishRoot(uint256 epochSeed, uint256 kind) external {
        uint256 cur = d.distributor.currentEpoch();
        if (cur <= firstEpoch) return;
        uint256 e = firstEpoch + (epochSeed % (cur - firstEpoch));
        if (rooted[e]) return;
        bytes32 root;
        uint256 weight;
        if (kind % 5 == 0) {
            // zero eligible supply
            delete _leaves[e];
            for (uint256 a = 0; a < assets.length; ++a) {
                for (uint256 u = 0; u < 3; ++u) _leafAmt[e][assets[a]][u] = 0;
            }
        } else {
            bool over = kind % 5 == 1; // over-allocated root (publisher error / compromise)
            bytes32[] memory leaves = new bytes32[](3 * assets.length);
            uint256 n;
            for (uint256 a = 0; a < assets.length; ++a) {
                uint256 f = d.distributor.funding(e, assets[a]);
                for (uint256 u = 0; u < 3; ++u) {
                    uint256 amt = f * (u + 1) / (over ? 3 : 6);
                    _leafAmt[e][assets[a]][u] = amt;
                    leaves[n++] = d.distributor.leafHash(e, users[u], assets[a], amt);
                }
            }
            _leaves[e] = leaves;
            root = MerkleHelper.root(leaves);
            weight = 6;
        }
        vm.prank(d.publisher);
        d.distributor.proposeRoot(e, root, weight, keccak256(abi.encode("snapshot", e)));
        rooted[e] = true;
        rootedEpochs.push(e);
        if (kind % 3 != 0) vm.warp(block.timestamp + d.distributor.CHALLENGE_WINDOW()); // else leave veto window open
    }

    function veto(uint256 epochSeed) external {
        if (rootedEpochs.length == 0) return;
        uint256 i = epochSeed % rootedEpochs.length;
        uint256 e = rootedEpochs[i];
        RewardDistributor.EpochRoot memory r = d.distributor.getRoot(e);
        if (!r.proposed || block.timestamp >= r.activatesAt) return;
        vm.prank(d.guardian);
        d.distributor.vetoRoot(e, keccak256("veto"));
        rooted[e] = false;
        rootedEpochs[i] = rootedEpochs[rootedEpochs.length - 1];
        rootedEpochs.pop();
    }

    /// Scans rooted epochs from a random start for a leaf to claim, warping to activation if needed. With
    /// probability 1/3 it deliberately re-submits an already-paid leaf. Double payment is tracked by the
    /// handler's own ledger (`_paid`), not by the contract's `hasClaimed`.
    function claim(uint256 epochSeed, uint256 userSeed, uint256) external {
        uint256 n = rootedEpochs.length;
        if (n == 0) return;
        bool wantRepeat = userSeed % 3 == 0;
        for (uint256 i = 0; i < n; ++i) {
            uint256 e = rootedEpochs[(epochSeed % n + i) % n];
            if (_leaves[e].length == 0) continue;
            for (uint256 j = 0; j < 3 * assets.length; ++j) {
                uint256 idx = (userSeed % (3 * assets.length) + j) % (3 * assets.length);
                uint256 a = idx / 3;
                uint256 u = idx % 3;
                address asset = assets[a];
                uint256 amt = _leafAmt[e][asset][u];
                if (amt == 0 || _paid[e][asset][u] != wantRepeat) continue;
                RewardDistributor.EpochRoot memory r = d.distributor.getRoot(e);
                if (block.timestamp < r.activatesAt) vm.warp(r.activatesAt);
                bytes32[] memory proof = MerkleHelper.proof(_leaves[e], idx);
                try d.distributor.claim(e, users[u], asset, amt, proof) {
                    if (_paid[e][asset][u]) violations++;
                    _paid[e][asset][u] = true;
                    ghostClaimed[asset] += amt;
                    okClaims++;
                } catch {}
                return;
            }
        }
    }

    /// Replay a valid (proof, amount) under another epoch or another asset: must never pay.
    function replay(uint256 epochSeed, uint256 otherSeed, uint256 userSeed, uint256 assetSeed) external {
        if (rootedEpochs.length == 0) return;
        uint256 e = rootedEpochs[epochSeed % rootedEpochs.length];
        uint256 u = userSeed % 3;
        uint256 a = assetSeed % assets.length;
        uint256 amt = _leafAmt[e][assets[a]][u];
        if (amt == 0 || _leaves[e].length == 0) return;
        bytes32[] memory proof = MerkleHelper.proof(_leaves[e], a * 3 + u);
        uint256 e2 = otherSeed % 2 == 0 ? e + 1 + (otherSeed % 3) : e;
        address asset2 = e2 == e ? assets[(a + 1 + otherSeed % (assets.length - 1)) % assets.length] : assets[a];
        try d.distributor.claim(e2, users[u], asset2, amt, proof) {
            violations++;
        } catch {
            blockedAttacks++;
        }
    }

    function expire(uint256 epochSeed, uint256 assetSeed) external {
        if (rootedEpochs.length == 0) return;
        uint256 e = rootedEpochs[epochSeed % rootedEpochs.length];
        try d.distributor.expireUnclaimed(e, _asset(assetSeed)) {
            okExpires++;
        } catch {}
    }

    function retainZero(uint256 epochSeed, uint256 assetSeed) external {
        if (rootedEpochs.length == 0) return;
        uint256 e = rootedEpochs[epochSeed % rootedEpochs.length];
        try d.distributor.retainZeroEligible(e, _asset(assetSeed)) {} catch {}
    }

    function reallocate(uint256 assetSeed, uint256 amount, uint256 ahead) external {
        address asset = _asset(assetSeed);
        uint256 r = d.distributor.retained(asset);
        if (r == 0) return;
        amount = bound(amount, 1, r);
        uint256 target = d.distributor.currentEpoch() + (ahead % 3);
        vm.prank(d.policyAdmin);
        d.distributor.reallocateRetained(asset, amount, target);
        okReallocs++;
    }

    // ------------------------------------------------------------------ team

    function teamWithdraw(uint256 assetSeed, uint256 amount) external {
        address asset = _asset(assetSeed);
        uint256 avail = d.team.accounted(asset);
        if (avail == 0) return;
        amount = bound(amount, 1, avail);
        vm.prank(d.teamOperator);
        d.team.withdraw(asset, amount);
    }

    // ------------------------------------------------------------------ role chaos

    function roleChaos(uint256 seed) external {
        Roles[7] memory cs = [
            Roles(address(d.collector)),
            Roles(address(d.reserve)),
            Roles(address(d.executor)),
            Roles(address(d.burnVerifier)),
            Roles(address(d.distributor)),
            Roles(address(d.team)),
            Roles(address(d.distributor))
        ];
        Roles c = cs[seed % 7];
        bytes32[6] memory roles = [
            bytes32(0),
            keccak256("ROOT_PUBLISHER_ROLE"),
            keccak256("ROOT_GUARDIAN_ROLE"),
            keccak256("KEEPER_ROLE"),
            keccak256("TEAM_OPERATOR_ROLE"),
            keccak256("PRODUCT_MANAGER_ROLE")
        ];
        bytes32 role = roles[(seed / 7) % 6];
        uint256 action = (seed / 42) % 4;
        if (action == 0) {
            vm.prank(d.attacker);
            try c.grantRole(role, d.attacker) {
                violations++;
            } catch {
                blockedAttacks++;
            }
        } else if (action == 1) {
            vm.prank(d.attacker);
            try c.revokeRole(role, d.guardian) {
                violations++;
            } catch {
                blockedAttacks++;
            }
        } else if (action == 2) {
            // The admin must not be able to remove or out-vote the guardian.
            bytes32 g = keccak256("ROOT_GUARDIAN_ROLE");
            vm.prank(d.admin);
            try d.distributor.revokeRole(g, d.guardian) {
                violations++;
            } catch {
                blockedAttacks++;
            }
        } else {
            vm.prank(d.attacker);
            c.renounceRole(role); // no-op: attacker holds nothing
        }
    }

    // ------------------------------------------------------------------ buyback configuration chaos (RT-06/RT-07)

    function buybackConfigChaos(uint256 seed, uint256 amount) external {
        BuybackExecutor e = d.executor;
        uint256 action = seed % 4;
        if (action == 0) {
            // A compromised admin grants itself / the attacker the keeper role instantly.
            vm.prank(d.admin);
            try e.grantRole(keccak256("KEEPER_ROLE"), d.attacker) {
                violations++;
            } catch {
                blockedAttacks++;
            }
        } else if (action == 1) {
            // ... or removes the buyback guardian (the veto on the delay).
            vm.prank(d.admin);
            try e.revokeRole(keccak256("BUYBACK_GUARDIAN_ROLE"), d.buybackGuardian) {
                violations++;
            } catch {
                blockedAttacks++;
            }
        } else if (action == 2) {
            // ... or approves a market without waiting for the delay.
            vm.prank(d.admin);
            try e.executeMarket(d.attacker, assets[seed % assets.length], address(uint160(seed)), 0) {
                violations++;
            } catch {
                blockedAttacks++;
            }
        } else {
            // A malicious keeper quotes 1 wei for a real batch on an approved market.
            address asset = _asset(seed / 4);
            uint256 avail = d.reserve.reserved(asset);
            if (avail < 1_000) return;
            amount = bound(amount, 1_000, avail);
            BuybackExecutor.Quote memory q = BuybackExecutor.Quote({
                adapter: address(d.market),
                assetIn: asset,
                amountIn: amount,
                quotedOut: 1,
                minOut: 1,
                issuedAt: uint64(block.timestamp),
                expiry: uint64(block.timestamp + 5 minutes)
            });
            vm.prank(d.keeper);
            try e.executeBuyback(q) {
                violations++;
            } catch {
                blockedAttacks++;
            }
        }
    }

    // ------------------------------------------------------------------ views

    function rootedLength() external view returns (uint256) {
        return rootedEpochs.length;
    }
}
