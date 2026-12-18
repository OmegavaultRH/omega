// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Roles} from "../economics/lib/Roles.sol";
import {ReentrancyGuard} from "../economics/lib/ReentrancyGuard.sol";
import {AssetTransfer} from "../economics/lib/AssetTransfer.sol";
import {AssetRegistry} from "../economics/AssetRegistry.sol";
import {FeeCollector} from "../economics/FeeCollector.sol";
import {IV3SwapRouterMinimal} from "./interfaces/IV3SwapRouterMinimal.sol";
import {IERC20Allowance} from "./interfaces/IERC20Allowance.sol";

/// @title OmegaSwapFeeAdapter — EXPERIMENTAL / LOCAL ONLY. Not deployed, not independently reviewed.
/// @notice Wraps ONE exact-input single-pool swap through an allowlisted Uniswap-v3-style router
///         (SwapRouter02 `exactInputSingle`) and takes an explicitly quoted Omega service fee in the input
///         token, which goes to the FeeCollector as one Receipt. See docs/adr/ADR-003-dex.md §5.
///
///         What the user signs (EIP-712 `SwapQuote`) or submits directly: router, tokens, pool fee tier,
///         gross `amountIn`, `feeBps` (must equal the immutable FEE_BPS), the exact `feeAmount`
///         (= floor(amountIn·FEE_BPS/10000)), `minAmountOut`, `recipient`, `nonce`, `deadline`.
///         Swapped amount = amountIn − feeAmount. Nothing about the fee is hidden or computed later.
///
///         Guarantees enforced here (each one tested in test/dex/OmegaSwapFeeAdapter.t.sol):
///         - Receipt id = keccak256(RECEIPT_DOMAIN, chainid, user, nonce, quoteHash): deterministic, so a
///           retry of the same quote maps to the same receipt; the per-user nonce is consumed on success, so
///           a retry after success reverts (`NonceAlreadyUsed`) and a failed attempt leaves nothing behind.
///         - Deadline and minAmountOut, measured as the recipient's actual balance increase.
///         - Recipient is the one in the quote; zero, SwapRouter02 sentinels (1, 2), this adapter, the
///           router and the FeeCollector are refused.
///         - No arbitrary calldata: the adapter encodes the only call it makes.
///         - Exact approvals only, reset to 0 after each use.
///         - Token policy from the economics AssetRegistry: input must be a fee asset of class
///           StandardERC20; output must be a listed StandardERC20. Fee-on-transfer behaviour is also caught at
///           runtime by balance-delta checks (input pull, output delivery, fee intake).
///         - The adapter holds no user funds after a call: its input-token balance is unchanged.
///         - Every swap, including one whose fee rounds to 0, requires the FeeCollector intake to be open and
///           this adapter to be the active adapter of PRODUCT_ID (red-team RT-DEX-01).
///
///         Not supported in this PoC: native ETH, multi-hop, exact-output, price-limit partial fills,
///         Permit2, Universal Router. Privacy: a swap through this adapter is a PUBLIC DEX swap.
contract OmegaSwapFeeAdapter is Roles, ReentrancyGuard {
    using AssetTransfer for address;

    bytes32 public constant ROUTER_MANAGER_ROLE = keccak256("ROUTER_MANAGER_ROLE");
    bytes32 public constant ROUTER_GUARDIAN_ROLE = keccak256("ROUTER_GUARDIAN_ROLE");

    /// @notice Hard ceiling for FEE_BPS, fixed in code: 1.00%.
    uint16 public constant MAX_FEE_BPS_CEILING = 100;
    uint256 public constant BPS = 10_000;
    /// RT-DEX-06: a signed quote may not be valid for longer than this (the SDK uses 30 min; this is the hard cap).
    uint64 public constant MAX_QUOTE_LIFETIME = 1 hours;
    /// @notice Minimum delay before a proposed router can be enabled.
    uint64 public constant MIN_ROUTER_DELAY = 2 days;

    bytes32 public constant RECEIPT_DOMAIN = keccak256("OMEGA_DEX_SWAP_RECEIPT_V0");
    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "SwapQuote(address user,address router,address tokenIn,address tokenOut,uint24 poolFee,uint256 amountIn,uint16 feeBps,uint256 feeAmount,uint256 minAmountOut,address recipient,uint256 nonce,uint64 deadline)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    uint256 private constant SECP256K1_HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    struct SwapQuote {
        address user; // pays amountIn; must be msg.sender or have signed the quote
        address router; // must be enabled in the allowlist
        address tokenIn;
        address tokenOut;
        uint24 poolFee; // Uniswap v3 fee tier of the pool to use
        uint256 amountIn; // gross input pulled from `user` (includes the fee)
        uint16 feeBps; // must equal FEE_BPS (disclosed, signed)
        uint256 feeAmount; // must equal floor(amountIn * FEE_BPS / 10000)
        uint256 minAmountOut; // minimum the recipient must actually receive
        address recipient;
        uint256 nonce; // unordered per-user nonce
        uint64 deadline; // unix seconds, inclusive
    }

    FeeCollector public immutable collector;
    AssetRegistry public immutable registry;
    bytes32 public immutable PRODUCT_ID;
    uint16 public immutable FEE_BPS;
    uint64 public immutable ROUTER_DELAY;
    uint256 private immutable _CACHED_CHAIN_ID;
    bytes32 private immutable _CACHED_DOMAIN;

    mapping(address router => bool) public routerEnabled;
    mapping(address router => uint64) public routerEta; // 0 = no pending proposal
    mapping(address user => mapping(uint256 nonce => bool)) public nonceUsed;

    event RouterProposed(address indexed router, uint64 eta);
    event RouterProposalCancelled(address indexed router);
    event RouterEnabled(address indexed router);
    event RouterDisabled(address indexed router, address indexed by);
    event NonceCancelled(address indexed user, uint256 indexed nonce);
    event SwapExecuted(
        bytes32 indexed quoteHash,
        bytes32 indexed receiptId,
        address indexed router,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 feeAmount,
        uint256 amountOut,
        address recipient
    );

    error FeeBpsTooHigh(uint16 feeBps);
    error RouterDelayTooShort(uint64 delay);
    error RouterNotEnabled(address router);
    error RouterNotProposed(address router);
    error RouterTimelocked(address router, uint64 eta);
    error RouterAlreadyEnabled(address router);
    error QuoteExpired(uint64 deadline);
    error NonceAlreadyUsed(address user, uint256 nonce);
    error BadSignature();
    error FeeMismatch(uint16 quotedBps, uint256 quotedAmount, uint256 expectedAmount);
    error InvalidRecipient(address recipient);
    error InvalidTokens();
    error TokenNotSupported(address token);
    error ZeroAmount();
    error NoSlippageProtection();
    error DeadlineTooFar(uint64 deadline, uint64 maxDeadline);
    error InputTransferMismatch(uint256 expected, uint256 received);
    error RouterLeftInput(uint256 leftover);
    error OutputMismatch(uint256 reported, uint256 delivered);
    error InsufficientOutput(uint256 delivered, uint256 minAmountOut);
    error DuplicateReceipt(bytes32 receiptId);
    error AdapterBalanceChanged(uint256 before, uint256 after_);

    constructor(
        address admin,
        FeeCollector collector_,
        bytes32 productId,
        uint16 feeBps,
        uint64 routerDelay
    ) Roles(admin) {
        if (address(collector_) == address(0)) revert ZeroAddress();
        if (feeBps > MAX_FEE_BPS_CEILING) revert FeeBpsTooHigh(feeBps);
        if (routerDelay < MIN_ROUTER_DELAY) revert RouterDelayTooShort(routerDelay);
        collector = collector_;
        registry = collector_.registry();
        PRODUCT_ID = productId;
        FEE_BPS = feeBps;
        ROUTER_DELAY = routerDelay;
        _CACHED_CHAIN_ID = block.chainid;
        _CACHED_DOMAIN = _buildDomain();
    }

    // ---------------------------------------------------------------- router allowlist (timelocked add)

    function proposeRouter(address router) external onlyRole(ROUTER_MANAGER_ROLE) {
        if (router == address(0) || router.code.length == 0) revert ZeroAddress();
        if (routerEnabled[router]) revert RouterAlreadyEnabled(router);
        uint64 eta = uint64(block.timestamp) + ROUTER_DELAY;
        routerEta[router] = eta;
        emit RouterProposed(router, eta);
    }

    function cancelRouterProposal(address router) external {
        if (!hasRole(ROUTER_MANAGER_ROLE, msg.sender) && !hasRole(ROUTER_GUARDIAN_ROLE, msg.sender)) {
            revert MissingRole(ROUTER_GUARDIAN_ROLE, msg.sender);
        }
        if (routerEta[router] == 0) revert RouterNotProposed(router);
        routerEta[router] = 0;
        emit RouterProposalCancelled(router);
    }

    /// @notice Anyone may finalize a proposal once its timelock has passed (the decision was public).
    function enableRouter(address router) external {
        uint64 eta = routerEta[router];
        if (eta == 0) revert RouterNotProposed(router);
        if (block.timestamp < eta) revert RouterTimelocked(router, eta);
        routerEta[router] = 0;
        routerEnabled[router] = true;
        emit RouterEnabled(router);
    }

    /// @notice Immediate removal, by the manager or a guardian. Removal can only reduce risk.
    function disableRouter(address router) external {
        if (!hasRole(ROUTER_MANAGER_ROLE, msg.sender) && !hasRole(ROUTER_GUARDIAN_ROLE, msg.sender)) {
            revert MissingRole(ROUTER_GUARDIAN_ROLE, msg.sender);
        }
        routerEnabled[router] = false;
        routerEta[router] = 0;
        emit RouterDisabled(router, msg.sender);
    }

    // ---------------------------------------------------------------- user

    /// @notice Invalidate a signed-but-unused quote.
    function cancelNonce(uint256 nonce) external {
        if (nonceUsed[msg.sender][nonce]) revert NonceAlreadyUsed(msg.sender, nonce);
        nonceUsed[msg.sender][nonce] = true;
        emit NonceCancelled(msg.sender, nonce);
    }

    /// @notice Execute `q`. If msg.sender != q.user, `signature` must be q.user's EIP-712 ECDSA signature
    ///         (65 bytes, low-s). Smart accounts (e.g. an OmegaVault via EXECUTE) call directly.
    function swap(SwapQuote calldata q, bytes calldata signature)
        external
        nonReentrant
        returns (uint256 amountOut, bytes32 receiptId)
    {
        bytes32 qh = quoteHash(q);
        _validate(q, qh, signature);
        nonceUsed[q.user][q.nonce] = true;
        receiptId = computeReceiptId(q.user, q.nonce, qh);

        uint256 balBefore = q.tokenIn.balanceOf(address(this));
        amountOut = _pullAndSwap(q, balBefore);
        _collectFee(q.tokenIn, receiptId, q.feeAmount);

        // 6. Nothing of the user's stays here.
        uint256 balAfter = q.tokenIn.balanceOf(address(this));
        if (balAfter != balBefore) revert AdapterBalanceChanged(balBefore, balAfter);

        _emitExecuted(q, qh, receiptId, amountOut);
    }

    function _emitExecuted(SwapQuote calldata q, bytes32 qh, bytes32 receiptId, uint256 amountOut) private {
        emit SwapExecuted(qh, receiptId, q.router, q.tokenIn, q.tokenOut, q.amountIn, q.feeAmount, amountOut, q.recipient);
    }

    function _pullAndSwap(SwapQuote calldata q, uint256 balBefore) private returns (uint256 amountOut) {
        address tokenIn = q.tokenIn;
        // 1. Pull the gross input; any transfer tax shows up as a mismatch.
        tokenIn.safeTransferFrom(q.user, address(this), q.amountIn);
        uint256 got = tokenIn.balanceOf(address(this)) - balBefore;
        if (got != q.amountIn) revert InputTransferMismatch(q.amountIn, got);

        // 2. Swap the net amount with an exact allowance, then reset it.
        uint256 outBefore = q.tokenOut.balanceOf(q.recipient);
        uint256 swapAmount = q.amountIn - q.feeAmount;
        tokenIn.safeApprove(q.router, swapAmount);
        amountOut = IV3SwapRouterMinimal(q.router).exactInputSingle(
            IV3SwapRouterMinimal.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: q.tokenOut,
                fee: q.poolFee,
                recipient: q.recipient,
                amountIn: swapAmount,
                amountOutMinimum: q.minAmountOut,
                sqrtPriceLimitX96: 0
            })
        );
        if (IERC20Allowance(tokenIn).allowance(address(this), q.router) != 0) tokenIn.safeApprove(q.router, 0);

        // 3. The router must have consumed exactly the net input.
        uint256 left = tokenIn.balanceOf(address(this)) - balBefore;
        if (left != q.feeAmount) revert RouterLeftInput(left);

        // 4. Output is measured where it must land.
        uint256 delivered = q.tokenOut.balanceOf(q.recipient) - outBefore;
        if (delivered != amountOut) revert OutputMismatch(amountOut, delivered);
        if (delivered < q.minAmountOut) revert InsufficientOutput(delivered, q.minAmountOut);
    }

    /// @dev 5. Fee to the FeeCollector: one receipt, exact allowance (FeeCollector re-checks the delta).
    ///      A zero fee (amountIn too small for FEE_BPS to round above 0) creates no receipt.
    function _collectFee(address tokenIn, bytes32 receiptId, uint256 feeAmount) private {
        if (feeAmount == 0) return;
        tokenIn.safeApprove(address(collector), feeAmount);
        (, bool created) = collector.collect(PRODUCT_ID, receiptId, tokenIn, feeAmount);
        if (!created) revert DuplicateReceipt(receiptId);
        if (IERC20Allowance(tokenIn).allowance(address(this), address(collector)) != 0) {
            tokenIn.safeApprove(address(collector), 0);
        }
    }

    // ---------------------------------------------------------------- views

    function quoteFee(uint256 amountIn) public view returns (uint256) {
        return amountIn * FEE_BPS / BPS;
    }

    function computeReceiptId(address user, uint256 nonce, bytes32 qh) public view returns (bytes32) {
        return keccak256(abi.encode(RECEIPT_DOMAIN, block.chainid, user, nonce, qh));
    }

    function domainSeparator() public view returns (bytes32) {
        return block.chainid == _CACHED_CHAIN_ID ? _CACHED_DOMAIN : _buildDomain();
    }

    function quoteHash(SwapQuote calldata q) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            bytes.concat(
                abi.encode(QUOTE_TYPEHASH, q.user, q.router, q.tokenIn, q.tokenOut, q.poolFee, q.amountIn),
                abi.encode(q.feeBps, q.feeAmount, q.minAmountOut, q.recipient, q.nonce, q.deadline)
            )
        );
        return keccak256(abi.encodePacked(hex"1901", domainSeparator(), structHash));
    }

    // ---------------------------------------------------------------- internal

    function _validate(SwapQuote calldata q, bytes32 qh, bytes calldata signature) private view {
        if (block.timestamp > q.deadline) revert QuoteExpired(q.deadline);
        if (!routerEnabled[q.router]) revert RouterNotEnabled(q.router);
        if (nonceUsed[q.user][q.nonce]) revert NonceAlreadyUsed(q.user, q.nonce);
        if (q.amountIn == 0) revert ZeroAmount();
        uint256 expectedFee = quoteFee(q.amountIn);
        if (q.feeBps != FEE_BPS || q.feeAmount != expectedFee) revert FeeMismatch(q.feeBps, q.feeAmount, expectedFee);
        if (q.amountIn == q.feeAmount) revert ZeroAmount();
        if (q.tokenIn == q.tokenOut || q.tokenIn == address(0) || q.tokenOut == address(0)) revert InvalidTokens();
        address r = q.recipient;
        if (
            uint160(r) <= 2 || r == address(this) || r == q.router || r == address(collector)
                || r == q.tokenIn || r == q.tokenOut
        ) revert InvalidRecipient(r);
        if (registry.CHAIN_ID() != block.chainid) revert TokenNotSupported(q.tokenIn);
        if (!registry.isFeeAsset(q.tokenIn) || !_isStandard(q.tokenIn)) revert TokenNotSupported(q.tokenIn);
        if (!_isStandard(q.tokenOut)) revert TokenNotSupported(q.tokenOut);
        // Red-team RT-DEX-01: a swap whose fee rounds to 0 never reaches collect(), so the intake state is
        // checked here for EVERY swap: a paused FeeCollector, a deactivated product or a product re-pointed to
        // another adapter stops all swaps through this adapter, not only fee-bearing ones.
        if (collector.paused()) revert FeeCollector.IntakeIsPaused();
        FeeCollector.Product memory p = collector.getProduct(PRODUCT_ID);
        if (!p.active || p.adapter != address(this)) revert FeeCollector.NotProductAdapter(PRODUCT_ID, address(this));
        if (msg.sender != q.user) {
            if (_recover(qh, signature) != q.user) revert BadSignature();
        }
        // RT-DEX-06: refuse quotes without slippage protection or with a far-future deadline, even when signed.
        // Checked after the signature so a relayer altering a signed field still gets BadSignature.
        if (q.minAmountOut == 0) revert NoSlippageProtection();
        if (q.deadline > block.timestamp + MAX_QUOTE_LIFETIME)
            revert DeadlineTooFar(q.deadline, uint64(block.timestamp + MAX_QUOTE_LIFETIME));
    }

    function _isStandard(address token) private view returns (bool) {
        AssetRegistry.AssetConfig memory c = registry.getAsset(token);
        return c.listed && c.tokenClass == AssetRegistry.TokenClass.StandardERC20;
    }

    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address signer) {
        if (sig.length != 65) revert BadSignature();
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > SECP256K1_HALF_N || (v != 27 && v != 28)) revert BadSignature();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert BadSignature();
    }

    function _buildDomain() private view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("OmegaSwapFeeAdapter"), keccak256("0"), block.chainid, address(this))
        );
    }
}
