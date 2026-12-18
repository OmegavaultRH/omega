// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Roles} from "../economics/lib/Roles.sol";
import {ReentrancyGuard} from "../economics/lib/ReentrancyGuard.sol";
import {AssetTransfer} from "../economics/lib/AssetTransfer.sol";
import {AssetRegistry} from "../economics/AssetRegistry.sol";
import {FeeCollector} from "../economics/FeeCollector.sol";
import {OmegaFeeSink} from "../economics/OmegaFeeSink.sol";
import {IOmegaFeeConfig} from "../economics/interfaces/IOmegaFeeConfig.sol";
import {IFeeSink} from "../privacy/interfaces/IFeeSink.sol";
import {IERC20Allowance} from "./interfaces/IERC20Allowance.sol";
import {OmegaUniversalSwapAdapter as U} from "./OmegaUniversalSwapAdapter.sol";
import {OmegaPonsV2Venue} from "./venues/OmegaPonsV2Venue.sol";
import {
    IV3SwapRouterPath,
    IV4PoolManagerSwap,
    IV4UnlockCallback,
    IOmegaSwapVenue,
    IWETH9Minimal,
    IUniswapV2FactoryMin,
    IUniswapV2PairMin
} from "./interfaces/IUniversalVenues.sol";

/// @title OmegaSwapRouter — any-token swaps with the Omega fee, venues fixed at deployment. ADD-ON.
/// @notice The same swap engine, quote (EIP-712 struct, types imported from OmegaUniversalSwapAdapter) and guarantees
///         as OmegaUniversalSwapAdapter (docs/adr/ADR-003-dex.md §9), with three differences:
///           1. VENUES AT DEPLOYMENT. The initial venues (Uniswap v3 SwapRouter02, v4 PoolManager, v2 factory, the
///              approved v4 hooks, and an OmegaPonsV2Venue created for this router) are enabled in the constructor.
///              They are public in the deployment transaction, so they need no waiting period. Every LATER addition
///              is proposed by VENUE_MANAGER_ROLE and waits VENUE_DELAY (>= 2 days); removal stays immediate.
///           2. FEE DESTINATION chosen at deployment: COLLECTOR mode calls FeeCollector.collect as its own product
///              (needs PRODUCT_MANAGER to register this router), or SINK mode transfers each fee to an existing
///              OmegaFeeSink (no governance action; anyone flushes the sink into the FeeCollector, then 40/50/10).
///              Every swap checks that the fee can still reach the FeeCollector (intake open, product active, the
///              expected adapter registered).
///           3. NATIVE ETH OUT: `swapToEth` delivers a WETH output as ETH (only the user may choose it).
///         The fee rate is read live from the governed OmegaFeeConfig (SWAP_STANDARD, or SWAP_STABLE between two
///         stable assets); the quote binds it; 1% hard ceiling in code. No owner of funds: no sweep, no upgrade.
///         The admin can only grant the venue roles; no role can move user funds or change the fee.
contract OmegaSwapRouter is Roles, ReentrancyGuard, IV4UnlockCallback {
    using AssetTransfer for address;

    bytes32 public constant VENUE_MANAGER_ROLE = keccak256("VENUE_MANAGER_ROLE");
    bytes32 public constant VENUE_GUARDIAN_ROLE = keccak256("VENUE_GUARDIAN_ROLE");

    /// @notice Hard ceiling, fixed in code, whatever the fee config says: 1.00%.
    uint16 public constant MAX_FEE_BPS_CEILING = 100;
    uint256 public constant BPS = 10_000;
    uint64 public constant MAX_QUOTE_LIFETIME = 1 hours;
    uint64 public constant MIN_VENUE_DELAY = 2 days;
    uint256 public constant MAX_LEGS = 2;
    uint256 public constant MAX_HOPS = 4;
    uint256 public constant MAX_STABLE_ASSETS = 8;
    uint256 public constant MAX_INITIAL_VENUES = 16;

    bytes32 public constant PRODUCT_SWAP_STANDARD = keccak256("SWAP_STANDARD");
    bytes32 public constant PRODUCT_SWAP_STABLE = keccak256("SWAP_STABLE");

    uint8 public constant KIND_V3 = 0;
    uint8 public constant KIND_V4 = 1;
    uint8 public constant KIND_VENUE = 2;
    /// @notice Allowlist kind for a v4 hook contract (not a leg kind).
    uint8 public constant KIND_V4_HOOK = 3;
    /// @notice Uniswap v2 leg; the allowlisted venue is the v2 FACTORY (pairs are resolved through it).
    uint8 public constant KIND_V2 = 4;
    /// @notice Highest static v4 LP fee accepted: 10% (v4 fee units are hundredths of a bip).
    uint24 public constant MAX_V4_LP_FEE = 100_000;
    uint24 internal constant V4_DYNAMIC_FEE_FLAG = 0x800000;

    // v4 TickMath bounds (public constants of v4-core TickMath); the limit is never the binding constraint because
    // every hop must fill completely.
    uint160 internal constant V4_MIN_SQRT_PRICE_PLUS_1 = 4295128740;
    uint160 internal constant V4_MAX_SQRT_PRICE_MINUS_1 = 1461446703485210103287273052203988822378723970341;

    bytes32 public constant RECEIPT_DOMAIN = keccak256("OMEGA_DEX_UNIVERSAL_SWAP_RECEIPT_V1");
    bytes32 public constant LEG_TYPEHASH =
        keccak256("Leg(uint8 kind,address venue,address tokenIn,address tokenOut,bytes data)");
    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "UniversalSwapQuote(address user,address tokenIn,address tokenOut,uint256 amountIn,Leg[] legs,address feeToken,uint16 feeBps,uint256 minAmountOut,address recipient,uint256 nonce,uint64 deadline)Leg(uint8 kind,address venue,address tokenIn,address tokenOut,bytes data)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    uint256 private constant SECP256K1_HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    FeeCollector public immutable collector;
    AssetRegistry public immutable registry;
    IOmegaFeeConfig public immutable feeConfig;
    /// @notice FeeCollector product this router collects under itself (COLLECTOR mode), or 0 in SINK mode.
    bytes32 public immutable PRODUCT_ID;
    /// @notice OmegaFeeSink that receives every fee (SINK mode), or address(0) in COLLECTOR mode. The sink deposits
    ///         its balance into the FeeCollector under its own product when anyone calls `flush`.
    address public immutable FEE_SINK;
    /// @notice The FeeCollector product the fees end up under: PRODUCT_ID, or the sink's PRODUCT_ID.
    bytes32 public immutable FEE_PRODUCT;
    address public immutable WETH;
    /// @notice The OmegaPonsV2Venue created for this router at deployment (address(0) if none).
    address public immutable PONS_V2_VENUE;
    uint64 public immutable VENUE_DELAY;
    uint256 private immutable _CACHED_CHAIN_ID;
    bytes32 private immutable _CACHED_DOMAIN;

    /// @notice Stable assets of this deployment, fixed at construction (no setter). A swap between two of them
    ///         uses the SWAP_STABLE fee product.
    mapping(address token => bool) public isStableAsset;

    mapping(address venue => bool) public venueEnabled;
    /// @notice kind + 1 of an enabled or proposed venue (0 = none).
    mapping(address venue => uint8) public venueKindPlusOne;
    mapping(address venue => uint64) public venueEta;
    mapping(address user => mapping(uint256 nonce => bool)) public nonceUsed;

    /// @dev The PoolManager currently being called by this adapter (set only around `unlock`).
    address private _activePoolManager;

    event VenueProposed(address indexed venue, uint8 indexed kind, uint64 eta);
    event VenueEnabled(address indexed venue, uint8 indexed kind);
    event VenueDisabled(address indexed venue, address indexed by);
    event NonceCancelled(address indexed user, uint256 indexed nonce);
    /// @notice The output of swap `receiptId` was delivered as native ETH (unwrapped WETH).
    event DeliveredAsEth(bytes32 indexed receiptId, address indexed recipient, uint256 amount);
    event UniversalSwapExecuted(
        bytes32 indexed quoteHash,
        bytes32 indexed receiptId,
        address indexed user,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        address feeToken,
        uint256 feeAmount,
        uint256 amountOut,
        address recipient
    );

    error FeeBpsTooHigh(uint16 feeBps);
    error VenueDelayTooShort(uint64 delay);
    error TooManyStableAssets();
    error BadKind(uint8 kind);
    error VenueNotEnabled(address venue, uint8 kind);
    error VenueNotProposed(address venue);
    error VenueTimelocked(address venue, uint64 eta);
    error VenueAlreadyEnabled(address venue);
    error QuoteExpired(uint64 deadline);
    error DeadlineTooFar(uint64 deadline, uint64 maxDeadline);
    error NonceAlreadyUsed(address user, uint256 nonce);
    error BadSignature();
    error FeeMismatch(uint16 quotedBps, uint16 currentBps);
    error FeeTokenMismatch(address quoted, address expected);
    error NoFeeAssetOnRoute();
    error InvalidRecipient(address recipient);
    error InvalidTokens();
    error InvalidRoute();
    error InvalidPath();
    error ZeroAmount();
    error NoSlippageProtection();
    error NativeValueMismatch();
    error InputTransferMismatch(uint256 expected, uint256 received);
    error LegInputMismatch(uint256 expected, uint256 consumed);
    error LegNoOutput();
    error V4PartialFill();
    error V4FeeTooHigh(uint24 fee);
    error NotPoolManager();
    error UnexpectedEther();
    error InsufficientOutput(uint256 delivered, uint256 minAmountOut);
    error DuplicateReceipt(bytes32 receiptId);
    error AdapterBalanceChanged(address token, uint256 before, uint256 after_);
    error AllowanceLeft(address token, address spender);
    error BadFeeDestination();
    error BadInitialVenues();
    error FeeTransferMismatch(uint256 expected, uint256 received);
    error EthDeliveryFailed();
    error NotWethOutput();

    /// @param productId   COLLECTOR mode: the FeeCollector product this router is registered as the adapter of
    ///                    (registration is a separate PRODUCT_MANAGER action). Must be 0 in SINK mode.
    /// @param feeSink     SINK mode: an OmegaFeeSink of `collector_` that is the active adapter of its product.
    ///                    Must be address(0) in COLLECTOR mode. Exactly one of productId / feeSink is set.
    /// @param venues      Venues enabled AT DEPLOYMENT (public in the deployment transaction, so no timelock):
    ///                    routers, PoolManagers, v2 factories, extension venues, v4 hooks; `kinds[i]` is each one's kind.
    ///                    Every later addition waits `venueDelay` (>= 2 days).
    /// @param ponsV2Factory  If non-zero, an OmegaPonsV2Venue bound to THIS router is created here and enabled as a
    ///                    KIND_VENUE venue (the venue only answers its own router, so it cannot be shared).
    constructor(
        address admin,
        FeeCollector collector_,
        IOmegaFeeConfig feeConfig_,
        bytes32 productId,
        address feeSink,
        address weth,
        address[] memory stableAssets_,
        uint64 venueDelay,
        address[] memory venues,
        uint8[] memory kinds,
        address ponsV2Factory
    ) Roles(admin) {
        if (address(collector_) == address(0) || address(feeConfig_) == address(0) || weth == address(0)) {
            revert ZeroAddress();
        }
        if ((productId == bytes32(0)) == (feeSink == address(0))) revert BadFeeDestination();
        if (venueDelay < MIN_VENUE_DELAY) revert VenueDelayTooShort(venueDelay);
        if (stableAssets_.length > MAX_STABLE_ASSETS) revert TooManyStableAssets();
        if (venues.length != kinds.length || venues.length > MAX_INITIAL_VENUES) revert BadInitialVenues();
        collector = collector_;
        registry = collector_.registry();
        feeConfig = feeConfig_;
        PRODUCT_ID = productId;
        FEE_SINK = feeSink;
        if (feeSink != address(0)) {
            // The sink must deposit into THIS collector and be the active adapter of its product.
            if (address(OmegaFeeSink(payable(feeSink)).COLLECTOR()) != address(collector_)) revert BadFeeDestination();
            bytes32 sp = OmegaFeeSink(payable(feeSink)).PRODUCT_ID();
            FeeCollector.Product memory p = collector_.getProduct(sp);
            if (!p.active || p.adapter != feeSink) revert BadFeeDestination();
            FEE_PRODUCT = sp;
        } else {
            FEE_PRODUCT = productId;
        }
        WETH = weth;
        VENUE_DELAY = venueDelay;
        for (uint256 i = 0; i < stableAssets_.length; ++i) {
            address st = stableAssets_[i];
            if (st == address(0) || isStableAsset[st]) revert InvalidTokens();
            isStableAsset[st] = true;
        }
        for (uint256 i = 0; i < venues.length; ++i) {
            _enableAtDeploy(venues[i], kinds[i]);
        }
        if (ponsV2Factory != address(0)) {
            address pv = address(new OmegaPonsV2Venue(address(this), ponsV2Factory, weth));
            PONS_V2_VENUE = pv;
            _enableAtDeploy(pv, KIND_VENUE);
        }
        _CACHED_CHAIN_ID = block.chainid;
        _CACHED_DOMAIN = _buildDomain();
    }

    function _enableAtDeploy(address venue, uint8 kind) private {
        if (kind > KIND_V2) revert BadKind(kind);
        if (venue == address(0) || venue.code.length == 0) revert ZeroAddress();
        if (venueKindPlusOne[venue] != 0) revert VenueAlreadyEnabled(venue);
        venueEnabled[venue] = true;
        venueKindPlusOne[venue] = kind + 1;
        emit VenueEnabled(venue, kind);
    }

    /// @dev ETH only arrives from WETH.withdraw or from the PoolManager this adapter is calling (v4 `take` of native).
    receive() external payable {
        if (msg.sender != WETH && (msg.sender != _activePoolManager || msg.sender == address(0))) revert UnexpectedEther();
    }

    // ---------------------------------------------------------------- venue allowlist (timelocked add)

    function proposeVenue(address venue, uint8 kind) external onlyRole(VENUE_MANAGER_ROLE) {
        if (kind > KIND_V2) revert BadKind(kind);
        if (venue == address(0) || venue.code.length == 0) revert ZeroAddress();
        if (venueEnabled[venue]) revert VenueAlreadyEnabled(venue);
        uint64 eta = uint64(block.timestamp) + VENUE_DELAY;
        venueEta[venue] = eta;
        venueKindPlusOne[venue] = kind + 1;
        emit VenueProposed(venue, kind, eta);
    }

    /// @notice Anyone may finalize a proposal once its timelock has passed (the decision was public).
    function enableVenue(address venue) external {
        uint64 eta = venueEta[venue];
        if (eta == 0) revert VenueNotProposed(venue);
        if (block.timestamp < eta) revert VenueTimelocked(venue, eta);
        venueEta[venue] = 0;
        venueEnabled[venue] = true;
        emit VenueEnabled(venue, venueKindPlusOne[venue] - 1);
    }

    /// @notice Immediate removal by the manager or a guardian; also cancels a pending proposal. Removal can only
    ///         reduce risk.
    function disableVenue(address venue) external {
        _onlyManagerOrGuardian();
        venueEnabled[venue] = false;
        venueEta[venue] = 0;
        venueKindPlusOne[venue] = 0;
        emit VenueDisabled(venue, msg.sender);
    }

    function _onlyManagerOrGuardian() private view {
        if (!hasRole(VENUE_MANAGER_ROLE, msg.sender) && !hasRole(VENUE_GUARDIAN_ROLE, msg.sender)) {
            revert MissingRole(VENUE_GUARDIAN_ROLE, msg.sender);
        }
    }

    function isVenue(address venue, uint8 kind) public view returns (bool) {
        return venueEnabled[venue] && venueKindPlusOne[venue] == kind + 1;
    }

    // ---------------------------------------------------------------- user

    function cancelNonce(uint256 nonce) external {
        if (nonceUsed[msg.sender][nonce]) revert NonceAlreadyUsed(msg.sender, nonce);
        nonceUsed[msg.sender][nonce] = true;
        emit NonceCancelled(msg.sender, nonce);
    }

    /// @notice Execute `q`. If msg.sender != q.user, `signature` must be q.user's EIP-712 signature (65 bytes, low-s).
    ///         With msg.value > 0 the caller must be q.user, tokenIn must be WETH and msg.value == amountIn: the ETH is
    ///         wrapped and used as the input. The output is delivered as the ERC-20 `tokenOut`.
    function swap(U.UniversalSwapQuote calldata q, bytes calldata signature)
        external
        payable
        nonReentrant
        returns (uint256 amountOut, bytes32 receiptId)
    {
        return _swap(q, signature, false);
    }

    /// @notice Same as `swap`, but a WETH output is delivered to the recipient as native ETH. Only q.user may call
    ///         (the choice is not part of the signed quote); `minAmountOut` is checked on the ETH the recipient got.
    function swapToEth(U.UniversalSwapQuote calldata q)
        external
        payable
        nonReentrant
        returns (uint256 amountOut, bytes32 receiptId)
    {
        if (msg.sender != q.user) revert BadSignature();
        if (q.tokenOut != WETH) revert NotWethOutput();
        return _swap(q, "", true);
    }

    function _swap(U.UniversalSwapQuote calldata q, bytes memory signature, bool toEth)
        private
        returns (uint256 amountOut, bytes32 receiptId)
    {
        bytes32 qh = quoteHash(q);
        U.FeeSide side = _validate(q, qh, signature);
        nonceUsed[q.user][q.nonce] = true;
        receiptId = computeReceiptId(q.user, q.nonce, qh);

        address mid = q.legs.length == 2 ? q.legs[0].tokenOut : address(0);
        uint256[4] memory snap = _snapshot(q.tokenIn, mid, q.tokenOut);

        uint256 amt = _pullInput(q);
        uint256 feeAmount;
        if (side == U.FeeSide.Input) (amt, feeAmount) = _takeFee(q.tokenIn, receiptId, amt, q.feeBps);
        amt = _runLeg(q.legs[0], amt);
        if (mid != address(0)) {
            if (side == U.FeeSide.Middle) (amt, feeAmount) = _takeFee(mid, receiptId, amt, q.feeBps);
            amt = _runLeg(q.legs[1], amt);
        }
        if (side == U.FeeSide.Output) (amt, feeAmount) = _takeFee(q.tokenOut, receiptId, amt, q.feeBps);
        if (toEth) {
            amountOut = _deliverEth(q.recipient, amt, q.minAmountOut);
            emit DeliveredAsEth(receiptId, q.recipient, amountOut);
        } else {
            amountOut = _deliver(q.tokenOut, q.recipient, amt, q.minAmountOut);
        }
        _checkClean(snap, q.tokenIn, mid, q.tokenOut);
        _emitExecuted(q, qh, receiptId, feeAmount, amountOut);
    }

    function _emitExecuted(
        U.UniversalSwapQuote calldata q,
        bytes32 qh,
        bytes32 receiptId,
        uint256 feeAmount,
        uint256 amountOut
    ) private {
        emit UniversalSwapExecuted(
            qh, receiptId, q.user, q.tokenIn, q.tokenOut, q.amountIn, q.feeToken, feeAmount, amountOut, q.recipient
        );
    }

    // ---------------------------------------------------------------- execution internals

    function _snapshot(address a, address b, address c) private view returns (uint256[4] memory s) {
        s[0] = a.balanceOf(address(this));
        s[1] = b == address(0) ? 0 : b.balanceOf(address(this));
        s[2] = c.balanceOf(address(this));
        s[3] = address(this).balance - msg.value;
    }

    function _checkClean(uint256[4] memory s, address a, address b, address c) private view {
        uint256 x = a.balanceOf(address(this));
        if (x != s[0]) revert AdapterBalanceChanged(a, s[0], x);
        if (b != address(0)) {
            x = b.balanceOf(address(this));
            if (x != s[1]) revert AdapterBalanceChanged(b, s[1], x);
        }
        x = c.balanceOf(address(this));
        if (x != s[2]) revert AdapterBalanceChanged(c, s[2], x);
        if (address(this).balance != s[3]) revert AdapterBalanceChanged(address(0), s[3], address(this).balance);
    }

    /// @return received the input actually received (a transfer tax on a non-fee input token is tolerated here; the
    ///         venue must still accept the reduced amount).
    function _pullInput(U.UniversalSwapQuote calldata q) private returns (uint256 received) {
        uint256 before = q.tokenIn.balanceOf(address(this));
        if (msg.value != 0) {
            IWETH9Minimal(WETH).deposit{value: msg.value}();
        } else {
            q.tokenIn.safeTransferFrom(q.user, address(this), q.amountIn);
        }
        received = q.tokenIn.balanceOf(address(this)) - before;
        if (received == 0 || received > q.amountIn) revert InputTransferMismatch(q.amountIn, received);
        // A fee asset is a listed standard ERC-20: it must arrive in full.
        if (received != q.amountIn && _isFeeAsset(q.tokenIn)) revert InputTransferMismatch(q.amountIn, received);
    }

    /// @dev Fee = floor(amount * feeBps / BPS), paid to the FeeCollector as one receipt with an exact, reset allowance.
    function _takeFee(address token, bytes32 receiptId, uint256 amount, uint16 feeBps)
        private
        returns (uint256 net, uint256 fee)
    {
        fee = amount * feeBps / BPS;
        net = amount - fee;
        if (net == 0) revert ZeroAmount();
        if (fee == 0) return (net, 0);
        if (FEE_SINK != address(0)) {
            // SINK mode: exact transfer to the OmegaFeeSink (measured), then its record call. Anyone may flush the
            // sink into the FeeCollector under FEE_PRODUCT; the per-swap fee stays visible in UniversalSwapExecuted.
            uint256 before = token.balanceOf(FEE_SINK);
            token.safeTransfer(FEE_SINK, fee);
            uint256 got = token.balanceOf(FEE_SINK) - before;
            if (got != fee) revert FeeTransferMismatch(fee, got);
            IFeeSink(FEE_SINK).receivePoolFees(token, fee);
        } else {
            token.safeApprove(address(collector), fee);
            (, bool created) = collector.collect(PRODUCT_ID, receiptId, token, fee);
            if (!created) revert DuplicateReceipt(receiptId);
            _resetAllowance(token, address(collector));
        }
    }

    function _resetAllowance(address token, address spender) private {
        if (IERC20Allowance(token).allowance(address(this), spender) != 0) {
            token.safeApprove(spender, 0);
            if (IERC20Allowance(token).allowance(address(this), spender) != 0) revert AllowanceLeft(token, spender);
        }
    }

    /// @dev One leg: the venue must consume exactly `amountIn` of leg.tokenIn from this adapter; the output is what
    ///      arrived here (measured).
    function _runLeg(U.Leg calldata leg, uint256 amountIn) private returns (uint256 out) {
        uint256 inBefore = leg.tokenIn.balanceOf(address(this));
        uint256 outBefore = leg.tokenOut.balanceOf(address(this));
        if (leg.kind == KIND_V3) {
            leg.tokenIn.safeApprove(leg.venue, amountIn);
            IV3SwapRouterPath(leg.venue).exactInput(
                IV3SwapRouterPath.ExactInputParams({
                    path: leg.data,
                    recipient: address(this),
                    amountIn: amountIn,
                    amountOutMinimum: 0 // the whole route is bound by minAmountOut, checked at the recipient
                })
            );
            _resetAllowance(leg.tokenIn, leg.venue);
        } else if (leg.kind == KIND_V4) {
            _activePoolManager = leg.venue;
            IV4PoolManagerSwap(leg.venue).unlock(abi.encode(amountIn, leg.data));
            _activePoolManager = address(0);
        } else if (leg.kind == KIND_V2) {
            _runV2(leg, amountIn);
        } else {
            leg.tokenIn.safeApprove(leg.venue, amountIn);
            IOmegaSwapVenue(leg.venue).swapExactIn(leg.tokenIn, leg.tokenOut, amountIn, leg.data);
            _resetAllowance(leg.tokenIn, leg.venue);
        }
        uint256 inAfter = leg.tokenIn.balanceOf(address(this));
        uint256 consumed = inBefore > inAfter ? inBefore - inAfter : 0;
        if (consumed != amountIn) revert LegInputMismatch(amountIn, consumed);
        uint256 outAfter = leg.tokenOut.balanceOf(address(this));
        out = outAfter > outBefore ? outAfter - outBefore : 0;
        if (out == 0) revert LegNoOutput();
    }

    /// @dev Uniswap v2 exact input along `path`, pairs resolved through the allowlisted factory (`leg.venue`). Same
    ///      math as UniswapV2Router02.swapExactTokensForTokensSupportingFeeOnTransferTokens: the input of each pair is
    ///      its balance above its reserve. Intermediate outputs go straight to the next pair; the last to this adapter.
    function _runV2(U.Leg calldata leg, uint256 amountIn) private {
        address[] memory path = abi.decode(leg.data, (address[]));
        IUniswapV2FactoryMin f = IUniswapV2FactoryMin(leg.venue);
        address pair = f.getPair(path[0], path[1]);
        leg.tokenIn.safeTransfer(pair, amountIn);
        for (uint256 i = 0; i + 1 < path.length; ++i) {
            address next = i + 2 < path.length ? f.getPair(path[i + 1], path[i + 2]) : address(this);
            _v2Hop(pair, path[i], path[i + 1], next);
            pair = next;
        }
    }

    function _v2Hop(address pair, address input, address output, address to) private {
        (uint256 r0, uint256 r1,) = IUniswapV2PairMin(pair).getReserves();
        bool inIs0 = input < output;
        (uint256 rIn, uint256 rOut) = inIs0 ? (r0, r1) : (r1, r0);
        uint256 aIn = input.balanceOf(pair) - rIn;
        uint256 aOut = aIn * 997 * rOut / (rIn * 1000 + aIn * 997);
        IUniswapV2PairMin(pair).swap(inIs0 ? 0 : aOut, inIs0 ? aOut : 0, to, "");
    }

    /// @notice v4 flash-accounting callback. Only the PoolManager this adapter is calling right now may call it.
    function unlockCallback(bytes calldata raw) external returns (bytes memory) {
        if (msg.sender != _activePoolManager || msg.sender == address(0)) revert NotPoolManager();
        (uint256 amountIn, bytes memory data) = abi.decode(raw, (uint256, bytes));
        U.V4Hop[] memory hops = abi.decode(data, (U.V4Hop[]));
        IV4PoolManagerSwap pm = IV4PoolManagerSwap(msg.sender);
        if (amountIn > uint256(uint128(type(int128).max))) revert ZeroAmount();
        uint256 amt = amountIn;
        for (uint256 i = 0; i < hops.length; ++i) {
            bool z = hops[i].zeroForOne;
            int256 d = pm.swap(
                hops[i].key,
                IV4PoolManagerSwap.SwapParams({
                    zeroForOne: z,
                    amountSpecified: -int256(amt),
                    sqrtPriceLimitX96: z ? V4_MIN_SQRT_PRICE_PLUS_1 : V4_MAX_SQRT_PRICE_MINUS_1
                }),
                ""
            );
            int128 a0 = int128(d >> 128);
            int128 a1 = int128(d);
            (int128 paid, int128 got) = z ? (a0, a1) : (a1, a0);
            if (paid != -int128(int256(amt)) || got <= 0) revert V4PartialFill();
            amt = uint256(uint128(got));
        }
        U.V4Hop memory first = hops[0];
        U.V4Hop memory last = hops[hops.length - 1];
        address cIn = first.zeroForOne ? first.key.currency0 : first.key.currency1;
        address cOut = last.zeroForOne ? last.key.currency1 : last.key.currency0;
        if (cIn == address(0)) {
            IWETH9Minimal(WETH).withdraw(amountIn);
            pm.settle{value: amountIn}();
        } else {
            pm.sync(cIn);
            cIn.safeTransfer(address(pm), amountIn);
            pm.settle();
        }
        pm.take(cOut, address(this), amt);
        if (cOut == address(0)) IWETH9Minimal(WETH).deposit{value: amt}();
        return "";
    }

    function _deliver(address token, address recipient, uint256 amount, uint256 minOut)
        private
        returns (uint256 delivered)
    {
        uint256 before = token.balanceOf(recipient);
        token.safeTransfer(recipient, amount);
        delivered = token.balanceOf(recipient) - before;
        if (delivered < minOut) revert InsufficientOutput(delivered, minOut);
    }

    /// @dev Unwrap `amount` WETH and send it to `recipient` as ETH; the recipient's ETH balance increase is checked.
    function _deliverEth(address recipient, uint256 amount, uint256 minOut) private returns (uint256 delivered) {
        IWETH9Minimal(WETH).withdraw(amount);
        uint256 before = recipient.balance;
        (bool ok,) = recipient.call{value: amount}("");
        if (!ok) revert EthDeliveryFailed();
        delivered = recipient.balance - before;
        if (delivered < minOut) revert InsufficientOutput(delivered, minOut);
    }

    // ---------------------------------------------------------------- validation

    function _validate(U.UniversalSwapQuote calldata q, bytes32 qh, bytes memory signature)
        private
        view
        returns (U.FeeSide side)
    {
        if (block.timestamp > q.deadline) revert QuoteExpired(q.deadline);
        if (nonceUsed[q.user][q.nonce]) revert NonceAlreadyUsed(q.user, q.nonce);
        if (q.amountIn == 0) revert ZeroAmount();
        if (msg.value != 0 && (msg.sender != q.user || q.tokenIn != WETH || msg.value != q.amountIn)) {
            revert NativeValueMismatch();
        }
        _validateRoute(q);
        side = _validateFee(q);
        _validateRecipient(q);
        // RT-DEX-01 carried over: intake state is checked for EVERY swap, including fee-rounds-to-zero ones.
        if (collector.paused()) revert FeeCollector.IntakeIsPaused();
        // The fee must be able to reach the FeeCollector: this router (COLLECTOR mode) or the sink (SINK mode) must
        // still be the active adapter of the product.
        address expectedAdapter = FEE_SINK != address(0) ? FEE_SINK : address(this);
        FeeCollector.Product memory p = collector.getProduct(FEE_PRODUCT);
        if (!p.active || p.adapter != expectedAdapter) revert FeeCollector.NotProductAdapter(FEE_PRODUCT, expectedAdapter);
        if (msg.sender != q.user) {
            if (_recover(qh, signature) != q.user) revert BadSignature();
        }
        // RT-DEX-06 carried over: checked after the signature so a relayer altering a signed field gets BadSignature.
        if (q.minAmountOut == 0) revert NoSlippageProtection();
        if (q.deadline > block.timestamp + MAX_QUOTE_LIFETIME) {
            revert DeadlineTooFar(q.deadline, uint64(block.timestamp + MAX_QUOTE_LIFETIME));
        }
    }

    function _validateRoute(U.UniversalSwapQuote calldata q) private view {
        uint256 n = q.legs.length;
        if (n == 0 || n > MAX_LEGS) revert InvalidRoute();
        if (q.tokenIn == q.tokenOut || q.tokenIn == address(0) || q.tokenOut == address(0)) revert InvalidTokens();
        if (q.legs[0].tokenIn != q.tokenIn || q.legs[n - 1].tokenOut != q.tokenOut) revert InvalidRoute();
        if (n == 2) {
            address mid = q.legs[0].tokenOut;
            if (q.legs[1].tokenIn != mid || mid == q.tokenIn || mid == q.tokenOut) revert InvalidRoute();
        }
        for (uint256 i = 0; i < n; ++i) {
            _validateLeg(q.legs[i]);
        }
    }

    function _validateLeg(U.Leg calldata leg) private view {
        if (leg.tokenIn == leg.tokenOut || leg.tokenIn == address(0) || leg.tokenOut == address(0)) {
            revert InvalidTokens();
        }
        if (leg.kind > KIND_V2 || leg.kind == KIND_V4_HOOK) revert BadKind(leg.kind);
        if (!isVenue(leg.venue, leg.kind)) revert VenueNotEnabled(leg.venue, leg.kind);
        if (leg.kind == KIND_V3) _validateV3Path(leg.data, leg.tokenIn, leg.tokenOut);
        else if (leg.kind == KIND_V4) _validateV4Hops(leg.data, leg.tokenIn, leg.tokenOut);
        else if (leg.kind == KIND_V2) _validateV2Path(leg.venue, leg.data, leg.tokenIn, leg.tokenOut);
    }

    /// @dev Packed v3 path: token(20) | fee(3) | token(20) ... with 1..MAX_HOPS pools; endpoints must match the leg.
    function _validateV3Path(bytes calldata path, address tokenIn, address tokenOut) private pure {
        uint256 len = path.length;
        if (len < 43 || (len - 20) % 23 != 0 || (len - 20) / 23 > MAX_HOPS) revert InvalidPath();
        if (address(bytes20(path[0:20])) != tokenIn || address(bytes20(path[len - 20:len])) != tokenOut) {
            revert InvalidPath();
        }
    }

    /// @dev v4 hops: sorted keys, hookless or allowlisted hook, currencies chained, native ETH only where the leg
    ///      boundary token is WETH.
    function _validateV4Hops(bytes calldata data, address tokenIn, address tokenOut) private view {
        U.V4Hop[] memory hops = abi.decode(data, (U.V4Hop[]));
        uint256 n = hops.length;
        if (n == 0 || n > MAX_HOPS) revert InvalidPath();
        address cur = tokenIn;
        for (uint256 i = 0; i < n; ++i) {
            IV4PoolManagerSwap.PoolKey memory k = hops[i].key;
            if (k.currency0 >= k.currency1) revert InvalidPath();
            if (k.hooks != address(0) && !isVenue(k.hooks, KIND_V4_HOOK)) revert VenueNotEnabled(k.hooks, KIND_V4_HOOK);
            if (k.fee == V4_DYNAMIC_FEE_FLAG ? k.hooks == address(0) : k.fee > MAX_V4_LP_FEE) revert V4FeeTooHigh(k.fee);
            address cIn = hops[i].zeroForOne ? k.currency0 : k.currency1;
            if (!(cIn == cur || (i == 0 && cIn == address(0) && cur == WETH))) revert InvalidPath();
            cur = hops[i].zeroForOne ? k.currency1 : k.currency0;
        }
        if (!(cur == tokenOut || (cur == address(0) && tokenOut == WETH))) revert InvalidPath();
    }

    /// @dev v2 path of 2..MAX_HOPS+1 distinct-neighbour tokens; every pair must exist in the allowlisted factory.
    function _validateV2Path(address factory, bytes calldata data, address tokenIn, address tokenOut) private view {
        address[] memory path = abi.decode(data, (address[]));
        uint256 n = path.length;
        if (n < 2 || n > MAX_HOPS + 1 || path[0] != tokenIn || path[n - 1] != tokenOut) revert InvalidPath();
        for (uint256 i = 0; i + 1 < n; ++i) {
            if (path[i] == path[i + 1] || IUniswapV2FactoryMin(factory).getPair(path[i], path[i + 1]) == address(0)) {
                revert InvalidPath();
            }
        }
    }

    function _validateFee(U.UniversalSwapQuote calldata q) private view returns (U.FeeSide side) {
        address expected;
        if (_isFeeAsset(q.tokenIn)) {
            (side, expected) = (U.FeeSide.Input, q.tokenIn);
        } else if (_isFeeAsset(q.tokenOut)) {
            (side, expected) = (U.FeeSide.Output, q.tokenOut);
        } else if (q.legs.length == 2 && _isFeeAsset(q.legs[0].tokenOut)) {
            (side, expected) = (U.FeeSide.Middle, q.legs[0].tokenOut);
        } else {
            revert NoFeeAssetOnRoute();
        }
        if (q.feeToken != expected) revert FeeTokenMismatch(q.feeToken, expected);
        uint16 current = currentFeeBps(q.tokenIn, q.tokenOut);
        if (q.feeBps != current) revert FeeMismatch(q.feeBps, current);
    }

    function _validateRecipient(U.UniversalSwapQuote calldata q) private view {
        address r = q.recipient;
        if (
            uint160(r) <= 2 || r == address(this) || r == address(collector) || r == FEE_SINK || r == q.tokenIn || r == q.tokenOut
                || r == WETH
        ) revert InvalidRecipient(r);
        for (uint256 i = 0; i < q.legs.length; ++i) {
            if (r == q.legs[i].venue || r == q.legs[i].tokenOut) revert InvalidRecipient(r);
        }
    }

    function _isFeeAsset(address token) private view returns (bool) {
        if (registry.CHAIN_ID() != block.chainid) return false;
        if (!registry.isFeeAsset(token)) return false;
        return registry.getAsset(token).tokenClass == AssetRegistry.TokenClass.StandardERC20;
    }

    // ---------------------------------------------------------------- views

    /// @notice The fee rate a swap tokenIn -> tokenOut pays right now (reverts if the config exceeds the ceiling).
    function currentFeeBps(address tokenIn, address tokenOut) public view returns (uint16 bps) {
        bytes32 product =
            isStableAsset[tokenIn] && isStableAsset[tokenOut] ? PRODUCT_SWAP_STABLE : PRODUCT_SWAP_STANDARD;
        bps = feeConfig.feeBps(product);
        if (bps > MAX_FEE_BPS_CEILING) revert FeeBpsTooHigh(bps);
    }

    /// @notice Which side pays the fee and in which token, for a route with the given ends and middle token
    ///         (mid = address(0) for a one-leg route). Reverts NoFeeAssetOnRoute when no fee asset is on the route.
    function feeSideFor(address tokenIn, address mid, address tokenOut)
        external
        view
        returns (U.FeeSide side, address feeToken)
    {
        if (_isFeeAsset(tokenIn)) return (U.FeeSide.Input, tokenIn);
        if (_isFeeAsset(tokenOut)) return (U.FeeSide.Output, tokenOut);
        if (mid != address(0) && _isFeeAsset(mid)) return (U.FeeSide.Middle, mid);
        revert NoFeeAssetOnRoute();
    }

    function computeReceiptId(address user, uint256 nonce, bytes32 qh) public view returns (bytes32) {
        return keccak256(abi.encode(RECEIPT_DOMAIN, block.chainid, user, nonce, qh));
    }

    function domainSeparator() public view returns (bytes32) {
        return block.chainid == _CACHED_CHAIN_ID ? _CACHED_DOMAIN : _buildDomain();
    }

    function _hashLeg(U.Leg calldata leg) private pure returns (bytes32) {
        return keccak256(abi.encode(LEG_TYPEHASH, leg.kind, leg.venue, leg.tokenIn, leg.tokenOut, keccak256(leg.data)));
    }

    function quoteHash(U.UniversalSwapQuote calldata q) public view returns (bytes32) {
        bytes32[] memory lh = new bytes32[](q.legs.length);
        for (uint256 i = 0; i < q.legs.length; ++i) {
            lh[i] = _hashLeg(q.legs[i]);
        }
        bytes32 structHash = keccak256(
            bytes.concat(
                abi.encode(QUOTE_TYPEHASH, q.user, q.tokenIn, q.tokenOut, q.amountIn, keccak256(abi.encodePacked(lh))),
                abi.encode(q.feeToken, q.feeBps, q.minAmountOut, q.recipient, q.nonce, q.deadline)
            )
        );
        return keccak256(abi.encodePacked(hex"1901", domainSeparator(), structHash));
    }

    // ---------------------------------------------------------------- internal

    function _recover(bytes32 digest, bytes memory sig) private pure returns (address signer) {
        if (sig.length != 65) revert BadSignature();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly ("memory-safe") {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
        if (uint256(s) > SECP256K1_HALF_N || (v != 27 && v != 28)) revert BadSignature();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert BadSignature();
    }

    function _buildDomain() private view returns (bytes32) {
        return keccak256(
            abi.encode(
                DOMAIN_TYPEHASH, keccak256("OmegaSwapRouter"), keccak256("1"), block.chainid, address(this)
            )
        );
    }
}
