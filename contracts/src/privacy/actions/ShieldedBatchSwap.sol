// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// =====================================================================================================
//  EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS.  Local prototype (stretch), not reviewed, not audited.
// =====================================================================================================

import {IShieldedAction, IShieldedPool, IShieldedPoolRegistry} from "../interfaces/IShieldedAction.sol";
import {OmegaSwapFeeAdapter} from "../../dex/OmegaSwapFeeAdapter.sol";
import {ShieldedExit} from "./ShieldedExit.sol";

/// @title ShieldedBatchSwap
/// @notice Batched shielded swaps. A spent note becomes an INTENT for the current epoch (input asset, router, fee
///         tier and output pool define the batch). After the epoch ends, anyone executes the batch as ONE swap
///         through OmegaSwapFeeAdapter (same router allowlist, fee and token policy as every Omega swap), and the
///         output is split pro-rata into new notes, one per intent. Individual intents are not separately visible
///         in the DEX swap and share one execution time, which blurs per-user timing and gives one MEV surface.
/// @dev Unlike the other adapters this contract HOLDS funds between calls (escrowed intents, undeliverable outputs).
///      Accounting: `escrowed[token]` is the exact amount owed to intents; balance >= escrowed always (tested).
///      Liveness: each intent has a minimum output; the executor may exclude intents whose minimum it cannot meet
///      (they are refunded at once). Intents of a batch that is not executed within REFUND_DELAY after its epoch
///      are refunded into their source pool with the intent's refund precommitment. Every delivery that fails
///      (e.g. a precommitment front-run) falls back to the refund precommitment, and stays retryable by anyone.
///      Every note it deposits (outputs, refunds, fallbacks) records the intent's exit commitment, so the exit owner
///      can always ragequit it through this contract (ShieldedExit) even if the ASP never approves it.
///      ERC-20 pools only (no native ETH). No owner, no admin, no sweep.
contract ShieldedBatchSwap is IShieldedAction, ShieldedExit {
    uint256 public constant MAX_INTENTS = 32;
    uint256 internal constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    IShieldedPoolRegistry public immutable POOL_REGISTRY;
    OmegaSwapFeeAdapter public immutable FEE_ADAPTER;
    uint64 public immutable EPOCH_LENGTH;
    uint64 public immutable REFUND_DELAY;

    struct IntentData {
        uint64 epoch; // must equal the current epoch when the spend lands (else the spend reverts, note unspent)
        address router;
        uint24 poolFee;
        address outputPool;
        uint256 minAmountOut; // minimum output for THIS intent (pro-rata share), > 0
        uint256 outputPrecommitment;
        uint256 refundPrecommitment; // used for refunds and as the fallback for a failed output deposit
        bytes32 exitCommitment; // keccak256(abi.encode(exitOwner, salt)): ragequit path for every note of this intent
    }

    struct Intent {
        address sourcePool;
        uint256 amountIn;
        uint256 minAmountOut;
        uint256 outputPrecommitment;
        uint256 refundPrecommitment;
        uint8 state; // 0 pending, 1 delivered, 2 owed output (retry), 3 owed refund (retry)
        uint256 owed; // amount still owed when state is 2 or 3
        bytes32 exitCommitment;
    }

    struct Batch {
        address tokenIn;
        address tokenOut;
        address outputPool;
        address router;
        uint24 poolFee;
        uint64 epoch;
        bool executed;
        uint256 totalIn;
    }

    mapping(bytes32 batchId => Batch) public batches;
    mapping(bytes32 batchId => Intent[]) internal _intents;
    mapping(address token => uint256) public escrowed;
    uint256 public nonce;
    uint256 private _lock = 1;

    event IntentAdded(bytes32 indexed batchId, uint256 index, address indexed sourcePool, uint256 amountIn);
    event BatchExecuted(bytes32 indexed batchId, uint256 totalIn, uint256 totalOut);
    event Delivered(bytes32 indexed batchId, uint256 index, address pool, uint256 amount, bool fallbackUsed);
    event Owed(bytes32 indexed batchId, uint256 index, uint256 amount, uint8 state);
    event OwedClaimed(bytes32 indexed batchId, uint256 index, address indexed exitOwner, uint256 amount);

    error Reentrancy();
    error UnknownPool(address pool);
    error WrongAsset();
    error NotFunded();
    error InvalidIntent();
    error WrongEpoch(uint64 expected, uint64 got);
    error BatchFull();
    error EpochNotOver();
    error ExecutionWindowClosed();
    error RefundNotYet();
    error AlreadyExecuted();
    error NothingIncluded();
    error BadIndex();
    error TransferFailed();
    error InvalidConfig();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(IShieldedPoolRegistry registry, OmegaSwapFeeAdapter feeAdapter, uint64 epochLength, uint64 refundDelay) {
        if (address(registry).code.length == 0 || address(feeAdapter).code.length == 0) revert InvalidConfig();
        if (epochLength < 1 minutes || epochLength > 1 days || refundDelay < epochLength || refundDelay > 7 days) {
            revert InvalidConfig();
        }
        POOL_REGISTRY = registry;
        FEE_ADAPTER = feeAdapter;
        EPOCH_LENGTH = epochLength;
        REFUND_DELAY = refundDelay;
    }

    function currentEpoch() public view returns (uint64) {
        return uint64(block.timestamp / EPOCH_LENGTH);
    }

    function batchId(uint64 epoch, address tokenIn, address router, uint24 poolFee, address outputPool)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(epoch, tokenIn, router, poolFee, outputPool));
    }

    function intents(bytes32 id) external view returns (Intent[] memory) {
        return _intents[id];
    }

    // ------------------------------------------------------------------ intake (pool callback)

    function onShieldedWithdraw(address asset, uint256 amount, bytes calldata data)
        external
        nonReentrant
        returns (bytes4)
    {
        if (!POOL_REGISTRY.isRegistered(msg.sender)) revert UnknownPool(msg.sender);
        if (IShieldedPool(msg.sender).ASSET() != asset || asset == address(0)) revert WrongAsset();
        if (amount == 0 || _bal(asset) < escrowed[asset] + amount) revert NotFunded();
        IntentData memory d = abi.decode(data, (IntentData));
        uint64 e = currentEpoch();
        if (d.epoch != e) revert WrongEpoch(e, d.epoch);
        if (
            d.minAmountOut == 0 || d.outputPrecommitment == 0 || d.outputPrecommitment >= R || d.refundPrecommitment == 0
                || d.refundPrecommitment >= R || d.refundPrecommitment == d.outputPrecommitment
                || d.exitCommitment == bytes32(0)
        ) revert InvalidIntent();
        if (!POOL_REGISTRY.isRegistered(d.outputPool)) revert UnknownPool(d.outputPool);
        address tokenOut = IShieldedPool(d.outputPool).ASSET();
        if (tokenOut == asset || tokenOut == address(0)) revert WrongAsset();
        // Red team 2 RT2-P-02: an intent whose refund (amount, into the source pool) or whose minimum share (into the
        // output pool) is below that pool's MIN_DEPOSIT could never be delivered as a note.
        if (amount < IShieldedPool(msg.sender).MIN_DEPOSIT() || d.minAmountOut < IShieldedPool(d.outputPool).MIN_DEPOSIT()) {
            revert InvalidIntent();
        }

        bytes32 id = batchId(e, asset, d.router, d.poolFee, d.outputPool);
        Batch storage b = batches[id];
        if (b.tokenIn == address(0)) {
            b.tokenIn = asset;
            b.tokenOut = tokenOut;
            b.outputPool = d.outputPool;
            b.router = d.router;
            b.poolFee = d.poolFee;
            b.epoch = e;
        }
        Intent[] storage list = _intents[id];
        if (list.length >= MAX_INTENTS) revert BatchFull();
        list.push(
            Intent(msg.sender, amount, d.minAmountOut, d.outputPrecommitment, d.refundPrecommitment, 0, 0, d.exitCommitment)
        );
        b.totalIn += amount;
        escrowed[asset] += amount;
        emit IntentAdded(id, list.length - 1, msg.sender, amount);
        return IShieldedAction.onShieldedWithdraw.selector;
    }

    // ------------------------------------------------------------------ execution (anyone)

    /// @param include one flag per intent; excluded intents are refunded immediately (to keep the batch live when an
    ///        intent's minimum cannot be met). The swap's minimum output is the tightest included intent's minimum.
    function execute(bytes32 id, bool[] calldata include) external nonReentrant returns (uint256 totalOut) {
        Batch storage b = batches[id];
        if (b.tokenIn == address(0)) revert BadIndex();
        if (b.executed) revert AlreadyExecuted();
        uint256 end = (uint256(b.epoch) + 1) * EPOCH_LENGTH;
        if (block.timestamp < end) revert EpochNotOver();
        if (block.timestamp >= end + REFUND_DELAY) revert ExecutionWindowClosed();
        Intent[] storage list = _intents[id];
        if (include.length != list.length) revert BadIndex();
        b.executed = true;

        (uint256 inTotal, uint256 minTotal) = _included(list, include);
        if (inTotal == 0) revert NothingIncluded();
        for (uint256 i = 0; i < list.length; i++) {
            if (!include[i]) _refund(id, i);
        }

        escrowed[b.tokenIn] -= inTotal;
        totalOut = _swap(b, inTotal, minTotal);
        escrowed[b.tokenOut] += totalOut;

        uint256 left = totalOut;
        uint256 last = type(uint256).max;
        for (uint256 i = 0; i < list.length; i++) if (include[i]) last = i;
        for (uint256 i = 0; i < list.length; i++) {
            if (!include[i]) continue;
            uint256 share = i == last ? left : totalOut * list[i].amountIn / inTotal;
            left -= share;
            list[i].state = 2;
            list[i].owed = share;
            _deliverOutput(id, i);
        }
        emit BatchExecuted(id, inTotal, totalOut);
    }

    /// @notice Refund every pending intent of a batch that was not executed in time (anyone).
    function refundExpired(bytes32 id) external nonReentrant {
        Batch storage b = batches[id];
        if (b.tokenIn == address(0) || b.executed) revert AlreadyExecuted();
        if (block.timestamp < (uint256(b.epoch) + 1) * EPOCH_LENGTH + REFUND_DELAY) revert RefundNotYet();
        b.executed = true;
        Intent[] storage list = _intents[id];
        for (uint256 i = 0; i < list.length; i++) _refund(id, i);
    }

    /// @notice Retry a delivery that failed earlier (anyone). Output deliveries retry output then refund precommitment.
    function retry(bytes32 id, uint256 i) external nonReentrant {
        Intent[] storage list = _intents[id];
        if (i >= list.length) revert BadIndex();
        uint8 s = list[i].state;
        if (s == 2) _deliverOutput(id, i);
        else if (s == 3) _deliverRefund(id, i);
        else revert BadIndex();
    }

    /// @notice Red team 2 RT2-P-01: the intent's exit owner takes an owed amount (state 2: output, state 3: refund)
    ///         directly, in public. Without this, a griefer who deposits with the intent's (public) precommitments
    ///         first, or a pool that closed deposits, left the amount owed forever (`retry` re-uses the same
    ///         precommitments). Also a still-pending intent (state 0) once its batch's execution window has closed
    ///         (its input, as a refund): a batch whose `execute` / `refundExpired` does not fit in one transaction
    ///         (32 deliveries measured at ~28.5M gas) cannot freeze it. Same trust and privacy trade-off as
    ///         `exitRagequit`: only msg.sender with keccak256(abi.encode(msg.sender, salt)) == the exit commitment.
    function claimOwed(bytes32 id, uint256 i, bytes32 salt) external nonReentrant {
        Intent[] storage list = _intents[id];
        if (i >= list.length) revert BadIndex();
        Intent storage it = list[i];
        uint8 s = it.state;
        if (s == 1) revert BadIndex();
        if (exitCommitmentFor(msg.sender, salt) != it.exitCommitment) revert NotExitOwner();
        Batch storage b = batches[id];
        if (s == 0) {
            if (block.timestamp < (uint256(b.epoch) + 1) * EPOCH_LENGTH + REFUND_DELAY) revert RefundNotYet();
            it.owed = it.amountIn;
        }
        address token = s == 2 ? b.tokenOut : b.tokenIn;
        uint256 amt = it.owed;
        _settle(it, token);
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, msg.sender, amt));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
        emit OwedClaimed(id, i, msg.sender, amt);
    }

    // ------------------------------------------------------------------ internal

    function _included(Intent[] storage list, bool[] calldata include)
        private
        view
        returns (uint256 inTotal, uint256 minTotal)
    {
        for (uint256 i = 0; i < list.length; i++) if (include[i]) inTotal += list[i].amountIn;
        // share_i = totalOut * a_i / A >= m_i  <=>  totalOut >= ceil(m_i * A / a_i)
        for (uint256 i = 0; i < list.length; i++) {
            if (!include[i]) continue;
            uint256 need = (list[i].minAmountOut * inTotal + list[i].amountIn - 1) / list[i].amountIn;
            if (need > minTotal) minTotal = need;
        }
    }

    function _swap(Batch storage b, uint256 amountIn, uint256 minOut) private returns (uint256 out) {
        OmegaSwapFeeAdapter fa = FEE_ADAPTER;
        uint256 outBefore = _bal(b.tokenOut);
        OmegaSwapFeeAdapter.SwapQuote memory q = OmegaSwapFeeAdapter.SwapQuote({
            user: address(this),
            router: b.router,
            tokenIn: b.tokenIn,
            tokenOut: b.tokenOut,
            poolFee: b.poolFee,
            amountIn: amountIn,
            feeBps: fa.FEE_BPS(),
            feeAmount: fa.quoteFee(amountIn),
            minAmountOut: minOut,
            recipient: address(this),
            nonce: ++nonce,
            deadline: uint64(block.timestamp)
        });
        _approve(b.tokenIn, address(fa), amountIn);
        (out,) = fa.swap(q, "");
        _approve(b.tokenIn, address(fa), 0);
        if (_bal(b.tokenOut) - outBefore != out) revert NotFunded();
    }

    function _refund(bytes32 id, uint256 i) private {
        Intent storage it = _intents[id][i];
        if (it.state != 0) return;
        it.state = 3;
        it.owed = it.amountIn;
        _deliverRefund(id, i);
    }

    function _deliverOutput(bytes32 id, uint256 i) private {
        Batch storage b = batches[id];
        Intent storage it = _intents[id][i];
        uint256 amt = it.owed;
        if (_tryDeposit(b.outputPool, b.tokenOut, amt, it.outputPrecommitment, it.exitCommitment)) {
            _settle(it, b.tokenOut);
            emit Delivered(id, i, b.outputPool, amt, false);
        } else if (_tryDeposit(b.outputPool, b.tokenOut, amt, it.refundPrecommitment, it.exitCommitment)) {
            _settle(it, b.tokenOut);
            emit Delivered(id, i, b.outputPool, amt, true);
        } else {
            emit Owed(id, i, amt, 2);
        }
    }

    function _deliverRefund(bytes32 id, uint256 i) private {
        Batch storage b = batches[id];
        Intent storage it = _intents[id][i];
        uint256 amt = it.owed;
        if (_tryDeposit(it.sourcePool, b.tokenIn, amt, it.refundPrecommitment, it.exitCommitment)) {
            _settle(it, b.tokenIn);
            emit Delivered(id, i, it.sourcePool, amt, true);
        } else {
            emit Owed(id, i, amt, 3);
        }
    }

    function _settle(Intent storage it, address token) private {
        escrowed[token] -= it.owed;
        it.owed = 0;
        it.state = 1;
    }

    /// @dev A failed deposit (reused precommitment, below minimum, deposits closed) must not block other intents.
    function _tryDeposit(address pool, address token, uint256 amount, uint256 pre, bytes32 exitCommitment)
        private
        returns (bool ok)
    {
        _approve(token, pool, amount);
        try IShieldedPool(pool).deposit(token, amount, pre) {
            ok = true;
        } catch {
            ok = false;
        }
        _approve(token, pool, 0);
        if (ok) _registerExit(pool, exitCommitment);
    }

    function _bal(address token) private view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!ok || ret.length < 32) revert TransferFailed();
        return abi.decode(ret, (uint256));
    }

    function _approve(address token, address spender, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0x095ea7b3, spender, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
