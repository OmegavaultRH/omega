// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// =====================================================================================================
//  EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS.  Local prototype, not reviewed, not audited.
// =====================================================================================================

import {ShieldedActionBase} from "./ShieldedActionBase.sol";
import {IShieldedPool, IShieldedPoolRegistry} from "../interfaces/IShieldedAction.sol";
import {OmegaSwapFeeAdapter} from "../../dex/OmegaSwapFeeAdapter.sol";
import {IOmegaFeeConfig} from "../../economics/interfaces/IOmegaFeeConfig.sol";
import {IWETH9Minimal} from "../../dex/interfaces/IUniversalVenues.sol";

/// @title ShieldedSwapAdapter
/// @notice Shielded swap: a note of pool A is spent straight into a Uniswap v3 swap (SwapRouter02
///         `exactInputSingle`) and the whole output is deposited into pool B with the user's new precommitment,
///         in the same transaction as the spend.
/// @dev The swap itself is executed by the existing OmegaSwapFeeAdapter (reuse, not a copy): this adapter is the
///      quote's `user` and `recipient`, calls it directly (no signature needed when msg.sender == user), and gets
///      exactly the same guarantees and economics as any other Omega swap:
///      - router must be in the fee adapter's timelocked allowlist (SwapRouter02 on 4663);
///      - Omega swap fee = floor(amount * FEE_BPS / 10000) in the input token, sent to the FeeCollector as one
///        Receipt under the fee adapter's PRODUCT_ID (then the usual 40/50/10 split downstream);
///      - token policy from the economics AssetRegistry (input: StandardERC20 fee asset; output: listed
///        StandardERC20); fee-on-transfer caught by balance deltas;
///      - minAmountOut != 0 and deadline <= now + MAX_QUOTE_LIFETIME (1 h), measured on actual delivery.
///      Governed shielded-swap fee (docs/economics/fees.md): the total Omega fee of a shielded swap is SWAP_SHIELDED
///      from OmegaFeeConfig (default 0.50 %). The fee adapter above is immutable and always takes its FEE_BPS
///      (the standard rate it was deployed with), so this adapter adds the difference as a surcharge:
///        surchargeBps = SWAP_SHIELDED > FEE_BPS ? SWAP_SHIELDED - FEE_BPS : 0
///      taken first, in the input asset, and sent to FEE_SINK (OmegaFeeSink → FeeCollector); the rest is swapped and the
///      fee adapter takes FEE_BPS of it. Effective rate = max(SWAP_SHIELDED, FEE_BPS) (to within rounding, slightly
///      below it because FEE_BPS applies to the remainder). The action's `maxFeeBps` (bound by the proof) must be >=
///      that effective rate, else the action reverts and the note stays unspent.
///      Native ETH pools are supported by wrapping to / unwrapping from WETH (WETH may be address(0) to disable).
///      Input and output must differ. The output token is the output pool's asset (WETH for a native pool).
///      The adapter keeps nothing: its input-asset balance drops by exactly `amount` and its output-token balance is
///      unchanged after every call (checked on-chain and in the invariant tests).
contract ShieldedSwapAdapter is ShieldedActionBase {
    OmegaSwapFeeAdapter public immutable FEE_ADAPTER;
    /// Wrapped native token used to swap native-ETH pools (Robinhood Chain 4663: packages/chain UNISWAP_V3_DEPLOYMENTS.weth).
    address public immutable WETH;
    /// Unordered nonces for the fee adapter (this adapter is the `user`). Never reused, never skipped on success.
    uint256 public nonce;
    bytes32 public constant FEE_PRODUCT = keccak256("SWAP_SHIELDED");

    struct SwapAction {
        address router; // must be enabled in FEE_ADAPTER
        uint24 poolFee; // Uniswap v3 fee tier
        uint256 minAmountOut; // > 0, minimum delivered output (in output-pool asset units)
        uint64 deadline; // unix seconds, inclusive, at most FEE_ADAPTER.MAX_QUOTE_LIFETIME ahead at execution
        address outputPool; // registered pool of the output asset
        uint256 outputPrecommitment; // user's precommitment for the new note in outputPool
        bytes32 exitCommitment; // keccak256(abi.encode(exitOwner, salt)): ragequit path for the new note (ShieldedExit)
        uint16 maxFeeBps; // highest total Omega fee (bps) the user accepts for this swap
    }

    /// The paying pool is in the same transaction's ShieldedActionExecuted / Withdrawn events.
    event ShieldedSwap(
        address indexed outputPool,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 feeAmount,
        uint256 amountOut,
        bytes32 receiptId
    );

    error SameToken();
    error NoSlippageProtection();
    error DeadlineTooFar(uint64 deadline, uint256 maxDeadline);
    error Expired(uint64 deadline);
    error NativeUnsupported();
    error OutputRetained(uint256 before, uint256 after_);

    constructor(
        IShieldedPoolRegistry registry,
        OmegaSwapFeeAdapter feeAdapter,
        address weth,
        IOmegaFeeConfig feeConfig,
        address feeSink
    ) ShieldedActionBase(registry, feeConfig, feeSink) {
        if (address(feeAdapter).code.length == 0) revert InvalidConfig();
        if (weth != address(0) && weth.code.length == 0) revert InvalidConfig();
        FEE_ADAPTER = feeAdapter;
        WETH = weth;
    }

    function encode(SwapAction calldata a) external pure returns (bytes memory) {
        return abi.encode(a);
    }

    /// @notice Current fee split for a shielded swap: surcharge taken here and the fee adapter's FEE_BPS, plus the
    ///         effective total (the value `maxFeeBps` must cover).
    function feeSplitBps() public view returns (uint16 surchargeBps, uint16 adapterBps, uint16 effectiveBps) {
        adapterBps = FEE_ADAPTER.FEE_BPS();
        uint16 total = _feeBps(FEE_PRODUCT);
        surchargeBps = total > adapterBps ? total - adapterBps : 0;
        effectiveBps = total > adapterBps ? total : adapterBps;
    }

    function _act(address, address asset, uint256 amount, bytes calldata data) internal override {
        SwapAction memory a = abi.decode(data, (SwapAction));
        // The base contract checks that exactly the original `amount` left this adapter (surcharge + swap input).
        amount = _chargeSurcharge(asset, amount, a.maxFeeBps);
        // Checked here as well as in the fee adapter, so the failure reason is explicit (fail closed either way).
        if (a.minAmountOut == 0) revert NoSlippageProtection();
        if (block.timestamp > a.deadline) revert Expired(a.deadline);
        uint256 maxDeadline = block.timestamp + FEE_ADAPTER.MAX_QUOTE_LIFETIME();
        if (a.deadline > maxDeadline) revert DeadlineTooFar(a.deadline, maxDeadline);

        address outAsset = _outputAsset(a.outputPool);
        address tokenIn = _wrapIfNative(asset, amount);
        address tokenOut = outAsset == NATIVE ? _weth() : outAsset;
        if (tokenIn == tokenOut) revert SameToken();

        uint256 outBefore = _balanceOf(tokenOut, address(this));
        uint256 amountOut = _swap(a, tokenIn, tokenOut, amount);
        if (_balanceOf(tokenOut, address(this)) - outBefore != amountOut) revert OutputRetained(outBefore, amountOut);

        if (outAsset == NATIVE) IWETH9Minimal(tokenOut).withdraw(amountOut);
        _depositInto(a.outputPool, outAsset, amountOut, a.outputPrecommitment, a.exitCommitment);
        if (_balanceOf(tokenOut, address(this)) != outBefore) {
            revert OutputRetained(outBefore, _balanceOf(tokenOut, address(this)));
        }
        // Native output: the unwrapped ETH went into the pool, so the base contract's native-balance check is
        // unaffected (input was an ERC-20 in that case, since input == output is refused).
    }

    /// @dev Checks the signed maximum, sends the surcharge to FEE_SINK and returns what is left to swap.
    function _chargeSurcharge(address asset, uint256 amount, uint16 maxFeeBps) private returns (uint256) {
        (uint16 surchargeBps,, uint16 effectiveBps) = feeSplitBps();
        if (effectiveBps > maxFeeBps) revert FeeAboveSigned(effectiveBps, maxFeeBps);
        return amount - _takeFee(FEE_PRODUCT, asset, amount, surchargeBps);
    }

    function _swap(SwapAction memory a, address tokenIn, address tokenOut, uint256 amount)
        private
        returns (uint256 amountOut)
    {
        OmegaSwapFeeAdapter fa = FEE_ADAPTER;
        uint256 feeAmount = fa.quoteFee(amount);
        OmegaSwapFeeAdapter.SwapQuote memory q = OmegaSwapFeeAdapter.SwapQuote({
            user: address(this),
            router: a.router,
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            poolFee: a.poolFee,
            amountIn: amount,
            feeBps: fa.FEE_BPS(),
            feeAmount: feeAmount,
            minAmountOut: a.minAmountOut,
            recipient: address(this),
            nonce: ++nonce,
            deadline: a.deadline
        });
        _approve(tokenIn, address(fa), amount);
        bytes32 receiptId;
        (amountOut, receiptId) = fa.swap(q, "");
        _approve(tokenIn, address(fa), 0);
        emit ShieldedSwap(a.outputPool, tokenIn, tokenOut, amount, feeAmount, amountOut, receiptId);
    }

    function _outputAsset(address outputPool) private view returns (address) {
        if (outputPool == address(0) || !POOL_REGISTRY.isRegistered(outputPool)) revert UnknownPool(outputPool);
        return IShieldedPool(outputPool).ASSET();
    }

    function _wrapIfNative(address asset, uint256 amount) private returns (address) {
        if (asset != NATIVE) return asset;
        address w = _weth();
        IWETH9Minimal(w).deposit{value: amount}();
        return w;
    }

    function _weth() private view returns (address w) {
        w = WETH;
        if (w == address(0)) revert NativeUnsupported();
    }
}
