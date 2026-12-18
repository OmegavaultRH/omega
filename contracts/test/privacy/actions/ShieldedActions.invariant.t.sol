// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ShieldedActionsFixture} from "./ShieldedActionsFixture.sol";
import {PrivacyPoolBase} from "../../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../../src/privacy/OmegaPrivacyPool.sol";
import {ShieldedSwapAdapter} from "../../../src/privacy/actions/ShieldedSwapAdapter.sol";
import {ShieldedSendAdapter} from "../../../src/privacy/actions/ShieldedSendAdapter.sol";
import {ShieldedBridgeAdapter} from "../../../src/privacy/actions/ShieldedBridgeAdapter.sol";
import {ShieldedBatchSwap} from "../../../src/privacy/actions/ShieldedBatchSwap.sol";
import {IShieldedPoolRegistry, IShieldedRagequitPool} from "../../../src/privacy/interfaces/IShieldedAction.sol";
import {MockERC20} from "../../../src/mocks/MockERC20.sol";
import {MockV3Router} from "../../dex/mocks/MockV3Router.sol";
import {IPoseidon1, IPoseidon2, IPoseidon3} from "../../../src/privacy/interfaces/IPoseidon.sol";
import {preimageRagequit} from "../RagequitTestSupport.sol";

/// Drives random shielded actions (successful and failing) plus stray donations to the adapters.
contract ShieldedHandler is Test {
    OmegaPrivacyPool[] internal pools; // [eth, eth2, weth, usdc, usdc2]
    ShieldedSwapAdapter internal swapA;
    ShieldedSendAdapter internal sendA;
    ShieldedBridgeAdapter internal bridgeA;
    MockV3Router internal router;
    address internal l1Usdc;
    uint256 internal seq = 10_000_000;

    // ghost: stray value sent straight to adapters (not note value; must stay untouched by actions)
    mapping(address adapter => mapping(address asset => uint256)) public donated;
    uint256 public okCount;
    uint256 public failCount;

    constructor(
        OmegaPrivacyPool[] memory p,
        ShieldedSwapAdapter s,
        ShieldedSendAdapter d,
        ShieldedBridgeAdapter b,
        MockV3Router r,
        address l1
    ) {
        pools = p;
        swapA = s;
        sendA = d;
        bridgeA = b;
        router = r;
        l1Usdc = l1;
    }

    function _spend(OmegaPrivacyPool p, address recipient, uint256 value, uint256 relayFee, bytes memory data)
        internal
        returns (bool ok)
    {
        PrivacyPoolBase.Withdrawal memory w = PrivacyPoolBase.Withdrawal({
            processor: address(this), recipient: recipient, feeRecipient: address(0xFEE), relayFee: relayFee, data: data
        });
        uint256[6] memory pub = [0, ++seq, value, p.currentRoot(), p.aspRoot(), p.computeContext(w)];
        uint256[24] memory proof;
        try p.withdraw(w, proof, pub) {
            okCount++;
            ok = true;
        } catch {
            failCount++;
            assertFalse(p.spentNullifiers(pub[1]), "failed action spent the note");
        }
    }

    function _value(OmegaPrivacyPool p, uint256 raw) internal view returns (uint256) {
        uint256 max = p.totalNoteValue() / 4;
        uint256 min = p.ASSET() == address(pools[3].ASSET()) ? 2e6 : 0.02 ether;
        if (max <= min) return min;
        return bound(raw, min, max);
    }

    function _pre() internal returns (uint256) {
        return uint256(keccak256(abi.encode("inv-pre", ++seq))) % 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    }

    function swap(uint8 route, uint256 raw, uint16 slipBps, bool badDeadline) external {
        route = uint8(bound(route, 0, 2));
        (OmegaPrivacyPool src, OmegaPrivacyPool dst) =
            route == 0 ? (pools[2], pools[3]) : route == 1 ? (pools[0], pools[4]) : (pools[3], pools[1]);
        uint256 value = _value(src, raw);
        uint256 fee = value * 30 / 10_000;
        address tin = src.ASSET() == address(0) ? swapA.WETH() : src.ASSET();
        address tout = dst.ASSET() == address(0) ? swapA.WETH() : dst.ASSET();
        uint256 q = router.quoteExactInputSingle(tin, tout, 500, value - fee);
        // slip > 10000 asks for MORE than the quote: must fail cleanly
        uint256 minOut = q * (10_000 + 200 - bound(slipBps, 0, 400)) / 10_000;
        if (minOut == 0) minOut = 1;
        uint64 dl = badDeadline ? uint64(block.timestamp + 2 hours) : uint64(block.timestamp + 10 minutes);
        bytes memory data = abi.encode(
            ShieldedSwapAdapter.SwapAction(address(router), 500, minOut, dl, address(dst), _pre(), keccak256(abi.encode(address(this), bytes32(seq))), 100)
        );
        _spend(src, address(swapA), value, 0, data);
    }

    // notes created by note-mode sends, with their secrets, so the exit path can be exercised
    struct ExitNote {
        address pool;
        uint256 value;
        uint256 label;
        uint256 nullifier;
        uint256 secret;
        bool used;
    }

    ExitNote[] internal exitNotes;
    IPoseidon2 public h2;
    IPoseidon1 public h1;
    IPoseidon3 public h3;
    uint256 public exitCount;

    function setPoseidon(IPoseidon1 a, IPoseidon2 h, IPoseidon3 c) external {
        require(address(h2) == address(0));
        h1 = a;
        h2 = h;
        h3 = c;
    }

    function send(uint8 which, uint256 raw, bool stealth) external {
        which = uint8(bound(which, 0, 1));
        OmegaPrivacyPool src = which == 0 ? pools[0] : pools[3];
        OmegaPrivacyPool dst = which == 0 ? pools[1] : pools[4];
        uint256 value = _value(src, raw);
        if (stealth) {
            bytes memory sd = abi.encode(
                ShieldedSendAdapter.SendAction(2, address(0), 0, address(uint160(0xABC000 + seq)), abi.encodePacked(bytes1(0x02), bytes32(seq)), 1, bytes32(0), 100)
            );
            _spend(src, address(sendA), value, value / 100, sd);
            return;
        }
        uint256 n = ++seq;
        uint256 s = ++seq;
        uint256 pre = h2.poseidon([n, s]);
        bytes memory data = abi.encode(
            ShieldedSendAdapter.SendAction(1, address(dst), pre, address(0), "", 0, keccak256(abi.encode(address(this), bytes32(n))), 100)
        );
        if (_spend(src, address(sendA), value, value / 100, data)) {
            uint256 amount = value - value / 100;
            uint256 label = uint256(keccak256(abi.encodePacked(dst.SCOPE(), dst.depositNonce()))) % 21888242871839275222246405745257275088548364400416034343698204186575808495617;
            exitNotes.push(ExitNote(address(dst), amount - amount * 50 / 10_000, label, n, s, false));
        }
    }

    /// The exit owner (this handler) ragequits an action-created note through the adapter and gets the full value.
    function exitRagequit(uint256 which) external {
        if (exitNotes.length == 0) return;
        ExitNote storage e = exitNotes[bound(which, 0, exitNotes.length - 1)];
        if (e.used) return;
        e.used = true;
        address asset = OmegaPrivacyPool(payable(e.pool)).ASSET();
        uint256 before = asset == address(0) ? address(this).balance : MockERC20(asset).balanceOf(address(this));
        (uint256[24] memory rq, uint256[5] memory pub) = preimageRagequit(
            h1, h2, h3, OmegaPrivacyPool(payable(e.pool)), address(sendA), e.value, e.label, e.nullifier, e.secret
        );
        sendA.exitRagequit(e.pool, rq, pub, bytes32(e.nullifier));
        uint256 got = (asset == address(0) ? address(this).balance : MockERC20(asset).balanceOf(address(this))) - before;
        assertEq(got, e.value, "exit owner did not get the full note value");
        exitCount++;
    }

    function bridge(bool erc20, uint256 raw, bool wrongToken) external {
        OmegaPrivacyPool src = erc20 ? pools[3] : pools[0];
        uint256 value = _value(src, raw);
        address l1Token = erc20 ? (wrongToken ? address(0xDEAD) : l1Usdc) : (wrongToken ? l1Usdc : address(0));
        _spend(src, address(bridgeA), value, 0, abi.encode(ShieldedBridgeAdapter.BridgeAction(address(0x1234), l1Token, 100)));
    }

    // ------------------------------------------------------------------ batch (holds funds by design)
    ShieldedBatchSwap public batch;
    bytes32[] internal batchIds;
    uint256 public batchExecuted;

    function setBatch(ShieldedBatchSwap b) external {
        require(address(batch) == address(0));
        batch = b;
    }

    function batchIntent(uint256 raw, bool greedy) external {
        OmegaPrivacyPool src = pools[2]; // WETH
        OmegaPrivacyPool dst = pools[3]; // USDC
        uint256 value = _value(src, raw);
        uint256 q = router.quoteExactInputSingle(src.ASSET(), dst.ASSET(), 500, value);
        uint256 minOut = greedy ? q * 10 : q * 90 / 100;
        if (minOut == 0) minOut = 1;
        bytes memory data = abi.encode(
            ShieldedBatchSwap.IntentData(
                batch.currentEpoch(), address(router), 500, address(dst), minOut, _pre(), _pre(), keccak256(abi.encode(address(this), bytes32(seq)))
            )
        );
        bytes32 id = batch.batchId(batch.currentEpoch(), src.ASSET(), address(router), 500, address(dst));
        if (batchIds.length == 0 || batchIds[batchIds.length - 1] != id) batchIds.push(id);
        _spend(src, address(batch), value, 0, data);
    }

    function batchWarp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 30 minutes));
    }

    function batchExecute(uint256 which, bool dropGreedy) external {
        if (batchIds.length == 0) return;
        bytes32 id = batchIds[bound(which, 0, batchIds.length - 1)];
        ShieldedBatchSwap.Intent[] memory its = batch.intents(id);
        bool[] memory inc = new bool[](its.length);
        for (uint256 i = 0; i < its.length; i++) {
            // greedy intents ask for >= 10x the quote; an honest executor drops them
            inc[i] = !dropGreedy || its[i].minAmountOut < router.quoteExactInputSingle(pools[2].ASSET(), pools[3].ASSET(), 500, its[i].amountIn) * 2;
        }
        try batch.execute(id, inc) {
            batchExecuted++;
        } catch {}
    }

    function batchRefund(uint256 which) external {
        if (batchIds.length == 0) return;
        try batch.refundExpired(batchIds[bound(which, 0, batchIds.length - 1)]) {} catch {}
    }

    function donate(uint8 who, uint8 asset, uint256 amount) external {
        address[3] memory ads = [address(swapA), address(sendA), address(bridgeA)];
        address a = ads[bound(who, 0, 2)];
        amount = bound(amount, 1, 1e18);
        uint8 k = uint8(bound(asset, 0, 2));
        if (k == 0) {
            vm.deal(address(this), amount);
            (bool ok,) = a.call{value: amount}("");
            require(ok);
            donated[a][address(0)] += amount;
        } else {
            address t = k == 1 ? pools[2].ASSET() : pools[3].ASSET();
            MockERC20(t).mint(a, amount);
            donated[a][t] += amount;
        }
    }

    receive() external payable {}
}

contract ShieldedActionsInvariantTest is ShieldedActionsFixture {
    ShieldedHandler internal handler;
    ShieldedBatchSwap internal batch;
    OmegaPrivacyPool[] internal all;

    function setUp() public override {
        super.setUp();
        all.push(poolEth);
        all.push(poolEth2);
        all.push(poolWeth);
        all.push(poolUsdc);
        all.push(poolUsdc2);
        handler = new ShieldedHandler(all, swapA, sendA, bridgeA, v3router, l1Usdc);
        batch = new ShieldedBatchSwap(IShieldedPoolRegistry(address(preg)), adapter, 10 minutes, 1 hours);
        handler.setBatch(batch);
        handler.setPoseidon(h1, h2, h3);
        targetContract(address(handler));
        bytes4[] memory sels = new bytes4[](9);
        sels[8] = ShieldedHandler.exitRagequit.selector;
        sels[0] = ShieldedHandler.swap.selector;
        sels[1] = ShieldedHandler.send.selector;
        sels[2] = ShieldedHandler.bridge.selector;
        sels[3] = ShieldedHandler.donate.selector;
        sels[4] = ShieldedHandler.batchIntent.selector;
        sels[5] = ShieldedHandler.batchWarp.selector;
        sels[6] = ShieldedHandler.batchExecute.selector;
        sels[7] = ShieldedHandler.batchRefund.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: sels}));
    }

    /// No adapter retains anything from an action: its balances equal exactly the stray donations.
    function invariant_adaptersRetainNothing() public view {
        address[3] memory ads = [address(swapA), address(sendA), address(bridgeA)];
        for (uint256 i = 0; i < 3; i++) {
            address a = ads[i];
            assertEq(a.balance, handler.donated(a, address(0)), "ETH retained");
            assertEq(weth.balanceOf(a), handler.donated(a, address(weth)), "WETH retained");
            assertEq(usdc.balanceOf(a), handler.donated(a, address(usdc)), "USDC retained");
            assertEq(weth9.balanceOf(a), 0, "WETH9 retained");
        }
    }

    /// The batch contract holds funds by design; it always holds at least what it owes intents.
    function invariant_batchEscrowCovered() public view {
        assertGe(weth.balanceOf(address(batch)), batch.escrowed(address(weth)), "batch WETH escrow uncovered");
        assertGe(usdc.balanceOf(address(batch)), batch.escrowed(address(usdc)), "batch USDC escrow uncovered");
        assertEq(weth.allowance(address(batch), address(adapter)), 0);
    }

    function invariant_poolsSolvent() public view {
        for (uint256 i = 0; i < all.length; i++) _solvent(all[i]);
    }

    function invariant_noLingeringAllowances() public view {
        address[3] memory ads = [address(swapA), address(sendA), address(bridgeA)];
        for (uint256 i = 0; i < 3; i++) {
            assertEq(weth.allowance(ads[i], address(adapter)), 0);
            assertEq(usdc.allowance(ads[i], address(adapter)), 0);
            assertEq(weth9.allowance(ads[i], address(adapter)), 0);
            for (uint256 j = 0; j < all.length; j++) {
                assertEq(usdc.allowance(ads[i], address(all[j])), 0);
                assertEq(weth.allowance(ads[i], address(all[j])), 0);
            }
        }
    }

    function afterInvariant() external {
        assertGt(handler.okCount(), 0, "no successful action exercised");
        emit log_named_uint("batches executed in this run", handler.batchExecuted());
        emit log_named_uint("exit ragequits in this run", handler.exitCount());
    }
}
