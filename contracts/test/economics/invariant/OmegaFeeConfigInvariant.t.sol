// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {OmegaFeeConfig} from "../../../src/economics/OmegaFeeConfig.sol";

/// Random sequences of owner / guardian / anyone actions against OmegaFeeConfig. Ghost state tracks, per product,
/// the lowest rate that has been PUBLIC for at least the timelock ("announced floor"). Invariants:
///   1. every fee <= MAX_FEE_BPS (1 %), always;
///   2. a fee never rises above what was announced at least `timelock` earlier (no surprise increase);
///   3. a decrease by the owner is visible immediately (checked inside the handler);
///   4. the timelock stays within [24 h, 14 d].
contract FeeConfigHandler is Test {
    OmegaFeeConfig public cfg;
    address public owner;
    address public guardian;
    bytes32[] public pids;

    /// Fee value observed at the end of each previous call, and for an increase observed, the time its queue began.
    mapping(bytes32 => uint16) public lastSeen;
    mapping(bytes32 => uint256) public queuedAt;
    mapping(bytes32 => uint16) public queuedBps;
    mapping(bytes32 => uint64) public queuedDelay;
    uint256 public violations;
    uint256 public decreaseChecks;

    constructor(OmegaFeeConfig c, address o, address g) {
        cfg = c;
        owner = o;
        guardian = g;
        pids = c.products();
        for (uint256 i = 0; i < pids.length; ++i) lastSeen[pids[i]] = c.feeBps(pids[i]);
    }

    function _pid(uint256 i) internal view returns (bytes32) {
        return pids[i % pids.length];
    }

    function _observe() internal {
        for (uint256 i = 0; i < pids.length; ++i) {
            bytes32 p = pids[i];
            uint16 now_ = cfg.feeBps(p);
            if (now_ > lastSeen[p]) {
                // An increase became visible: it must be exactly a queued value whose timelock has fully passed.
                if (queuedAt[p] == 0 || now_ != queuedBps[p] || block.timestamp < queuedAt[p] + queuedDelay[p]) {
                    ++violations;
                }
                queuedAt[p] = 0;
            }
            lastSeen[p] = now_;
        }
    }

    function setFee(uint256 i, uint16 bps) external {
        bytes32 p = _pid(i);
        bps = uint16(bound(bps, 0, 100));
        uint16 before = cfg.feeBps(p);
        vm.prank(owner);
        uint64 eta = cfg.setFee(p, bps);
        if (eta == 0) {
            ++decreaseChecks;
            if (cfg.feeBps(p) != bps || bps > before) ++violations; // decreases are immediate
        } else {
            queuedAt[p] = block.timestamp;
            queuedBps[p] = bps;
            queuedDelay[p] = cfg.timelock();
        }
        _observe();
    }

    function applyFee(uint256 i) external {
        bytes32 p = _pid(i);
        (, uint64 eta) = cfg.pendingFee(p);
        if (eta == 0 || block.timestamp < eta) return;
        cfg.applyFee(p);
        _observe();
    }

    function cancelFee(uint256 i, bool byGuardian) external {
        bytes32 p = _pid(i);
        (, uint64 eta) = cfg.pendingFee(p);
        if (eta == 0) return;
        vm.prank(byGuardian ? guardian : owner);
        cfg.cancelFee(p);
        queuedAt[p] = 0;
        _observe();
    }

    function zeroAll() external {
        vm.prank(guardian);
        cfg.zeroAll();
        for (uint256 i = 0; i < pids.length; ++i) queuedAt[pids[i]] = 0;
        _observe();
    }

    function setTimelock(uint64 d) external {
        d = uint64(bound(d, 24 hours, 14 days));
        vm.prank(owner);
        cfg.setTimelock(d);
        _observe();
    }

    function applyTimelock() external {
        uint64 eta = cfg.pendingTimelockEta();
        if (eta == 0 || block.timestamp < eta) return;
        cfg.applyTimelock();
        _observe();
    }

    function warp(uint32 dt) external {
        vm.warp(block.timestamp + bound(dt, 1, 20 days));
        _observe();
    }
}

contract OmegaFeeConfigInvariantTest is Test {
    OmegaFeeConfig internal cfg;
    FeeConfigHandler internal h;

    function setUp() public {
        vm.warp(1_800_000_000);
        bytes32[] memory p = new bytes32[](6);
        uint16[] memory b = new uint16[](6);
        (p[0], b[0]) = (keccak256("SWAP_STANDARD"), 30);
        (p[1], b[1]) = (keccak256("SWAP_STABLE"), 10);
        (p[2], b[2]) = (keccak256("SWAP_SHIELDED"), 50);
        (p[3], b[3]) = (keccak256("POOL_DEPOSIT"), 25);
        (p[4], b[4]) = (keccak256("RELAY_MARGIN"), 10);
        (p[5], b[5]) = (keccak256("BRIDGE_FAST"), 10);
        address o = makeAddr("owner");
        address g = makeAddr("guardian");
        cfg = new OmegaFeeConfig(o, g, address(0), p, b, new address[](0));
        h = new FeeConfigHandler(cfg, o, g);
        targetContract(address(h));
    }

    function invariant_feeNeverAboveCap() public view {
        bytes32[] memory ps = cfg.products();
        for (uint256 i = 0; i < ps.length; ++i) {
            assertLe(cfg.feeBps(ps[i]), cfg.MAX_FEE_BPS());
            (uint16 pb,) = cfg.pendingFee(ps[i]);
            assertLe(pb, cfg.MAX_FEE_BPS());
        }
    }

    function invariant_noIncreaseBeforeTimelock_decreasesImmediate() public view {
        assertEq(h.violations(), 0);
    }

    function invariant_timelockWithinBounds() public view {
        assertGe(cfg.timelock(), cfg.MIN_TIMELOCK());
        assertLe(cfg.timelock(), cfg.MAX_TIMELOCK());
    }
}
