// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {FeeCollector} from "../../../src/economics/FeeCollector.sol";
import {AssetRegistry} from "../../../src/economics/AssetRegistry.sol";
import {ForkBlocks} from "../../utils/ForkBlocks.sol";

/// Paxos-style stablecoin with the issuer powers USDG has on Robinhood Chain (freeze, wipeFrozenAddress, pause).
contract IssuerToken {
    string public constant name = "Issuer Dollar";
    uint8 public constant decimals = 6;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => bool) public isFrozen;
    bool public paused;
    address public immutable issuer = msg.sender;

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
        totalSupply += a;
    }

    function freeze(address a) external {
        require(msg.sender == issuer);
        isFrozen[a] = true;
    }

    function unfreeze(address a) external {
        require(msg.sender == issuer);
        isFrozen[a] = false;
    }

    function wipeFrozenAddress(address a) external {
        require(msg.sender == issuer && isFrozen[a]);
        totalSupply -= balanceOf[a];
        balanceOf[a] = 0;
    }

    function pause() external {
        require(msg.sender == issuer);
        paused = true;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        _move(msg.sender, to, a);
        return true;
    }

    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        allowance[f][msg.sender] -= a;
        _move(f, to, a);
        return true;
    }

    function _move(address f, address to, uint256 a) internal {
        require(!paused && !isFrozen[f] && !isFrozen[to], "frozen");
        balanceOf[f] -= a;
        balanceOf[to] += a;
    }
}

interface IFacetLookup {
    function getFacet(bytes4) external view returns (address);
}

/// Red team round 4, RT4-E-01 (Low, live core, no code change possible): the USDG issuer can freeze and WIPE the
/// FeeCollector's USDG. FeeCollector.releaseForSettlement requires balance >= pending for the whole asset, so after a
/// partial wipe EVERY USDG receipt (also ones collected later) can never settle: the remaining USDG is stuck too.
/// There is no admin path to write the shortfall off (by design: no owner can move fees). Proof below on the deployed
/// code's logic with an issuer-token stand-in, plus a fork check that live USDG really exposes these powers.
contract RT4IssuerFreezeTest is Test {
    bytes32 internal constant PRODUCT = keccak256("rt4.product");
    AssetRegistry internal reg;
    FeeCollector internal fc;
    IssuerToken internal usd;
    address internal admin = makeAddr("rt4-admin");
    address internal sink = makeAddr("rt4-sink");
    address internal router = makeAddr("rt4-router");

    function setUp() public {
        reg = new AssetRegistry(admin);
        fc = new FeeCollector(admin, reg);
        usd = new IssuerToken();
        vm.startPrank(admin);
        reg.grantRole(reg.ASSET_MANAGER_ROLE(), admin);
        reg.listAsset(address(usd), AssetRegistry.TokenClass.StandardERC20, 1);
        fc.grantRole(fc.PRODUCT_MANAGER_ROLE(), admin);
        fc.registerProduct(PRODUCT, sink, bytes32(0));
        fc.bindRouter(router);
        vm.stopPrank();
        usd.mint(sink, 1_000e6);
        vm.prank(sink);
        usd.approve(address(fc), type(uint256).max);
    }

    function _collect(bytes32 rid, uint256 a) internal returns (bytes32 key) {
        vm.prank(sink);
        (key,) = fc.collect(PRODUCT, rid, address(usd), a);
    }

    function _release(bytes32 k) internal returns (bool ok, bytes memory ret) {
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = k;
        vm.prank(router);
        (ok, ret) = address(fc).call(abi.encodeCall(FeeCollector.releaseForSettlement, (address(usd), keys, block.timestamp, 1)));
    }

    function test_RT4E01_wipe_locksEveryUsdgReceiptForever() public {
        bytes32 k1 = _collect("r1", 100e6);
        bytes32 k2 = _collect("r2", 100e6);
        // control: before the incident a receipt settles
        bytes32 k0 = _collect("r0", 10e6);
        (bool ok0,) = _release(k0);
        assertTrue(ok0, "control settle");
        // the issuer freezes the collector, wipes it, and later unfreezes it
        usd.freeze(address(fc));
        usd.wipeFrozenAddress(address(fc));
        usd.unfreeze(address(fc));
        assertEq(usd.balanceOf(address(fc)), 0);
        // new fees keep arriving after the incident ...
        bytes32 k3 = _collect("r3", 50e6);
        assertEq(usd.balanceOf(address(fc)), 50e6);
        // ... but nothing settles any more, old or new: balance 50 < pending 250
        for (uint256 i = 0; i < 3; i++) {
            bytes32 k = i == 0 ? k1 : i == 1 ? k2 : k3;
            (bool ok, bytes memory ret) = _release(k);
            assertFalse(ok);
            assertEq(bytes4(ret), FeeCollector.BackingShortfall.selector);
        }
        // and no role can write the shortfall off: refund is only for the receipt's adapter (the sink, which never calls
        // it), and refunding still needs the tokens
        FeeCollector.AssetTotals memory t = fc.totals(address(usd));
        assertEq(t.pending, 250e6);
        assertEq(t.received, t.pending + t.settled + t.refunded);
    }

    function test_RT4E01_pause_blocksIntakeAndSettlementWhilePaused() public {
        bytes32 k1 = _collect("r1", 100e6);
        usd.pause();
        (bool ok,) = _release(k1);
        assertFalse(ok, "settle while the issuer paused");
        vm.prank(sink);
        vm.expectRevert();
        fc.collect(PRODUCT, "r2", address(usd), 1e6);
    }

    /// Opt-in fork check (OMEGA_FORK=1): live USDG on 4663 exposes pause / freeze / wipeFrozenAddress.
    function test_fork_RT4E01_liveUsdgHasIssuerPowers() public {
        if (!vm.envOr("OMEGA_FORK", false)) {
            vm.skip(true);
            return;
        }
        ForkBlocks.select(vm.envOr("OMEGA_FORK_RPC", string("rh_mainnet")), 4663);
        address usdg = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
        IFacetLookup d = IFacetLookup(usdg);
        assertTrue(d.getFacet(bytes4(keccak256("pause()"))) != address(0), "pause");
        assertTrue(d.getFacet(bytes4(keccak256("freeze(address)"))) != address(0), "freeze");
        assertTrue(d.getFacet(bytes4(keccak256("wipeFrozenAddress(address)"))) != address(0), "wipe");
    }
}
