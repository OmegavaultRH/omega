// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Roles} from "./lib/Roles.sol";
import {ReentrancyGuard} from "./lib/ReentrancyGuard.sol";
import {Economics} from "./lib/Economics.sol";
import {AssetTransfer} from "./lib/AssetTransfer.sol";
import {V3TwapOracle} from "./lib/V3TwapOracle.sol";
import {AssetRegistry} from "./AssetRegistry.sol";
import {BuybackReserve} from "./BuybackReserve.sol";
import {BurnVerifier} from "./BurnVerifier.sol";
import {IMarketAdapter} from "./interfaces/IMarketAdapter.sol";
import {IUniswapV3PoolLike, IUniswapV3FactoryLike} from "./interfaces/IUniswapV3PoolLike.sol";

/// @title BuybackExecutor — converts the 40% reserve into $LOCK, delivered to the BurnVerifier.
/// @notice Keeper-driven, bounded execution. A "market" is an (adapter, input asset) pair approved together
///         with a reference Uniswap v3 pool for the $LOCK/input pair (red-team RT-06/RT-07). For every attempt:
///   - the market must be approved and buybacks not paused;
///   - quote must be unexpired, issued <= now, TTL <= MAX_QUOTE_TTL;
///   - amountIn <= per-asset batch cap (cap 0 = buybacks disabled for that asset) and <= reserve;
///   - minOut >= quotedOut * (10000 - maxSlippageBps) / 10000, and minOut <= quotedOut (keeper quote check);
///   - minOut >= twapOut * (10000 - maxSlippageBps) / 10000, where twapOut is the reference pool's
///     time-weighted quote over the market's window. The keeper cannot set this price. A pool whose stored
///     observation history does not cover the window makes the attempt revert (no fallback);
///   - the adapter's live onchain quote must be >= minOut (liquidity check);
///   - the $LOCK actually delivered to the BurnVerifier (balance delta) must be >= minOut and >= the TWAP floor;
///   - the adapter must consume exactly amountIn (no leftover input stranded in the executor).
///         Validation failures revert. Market failures (adapter revert, short output, thin liquidity) are
///         caught, recorded as BuybackAttemptFailed, and the funds stay reserved.
///
///         A market may also be ROUTED through one intermediate token (e.g. USDG -> WETH -> $LOCK): it then has a
///         second reference pool (hopPool, input/intermediate) and the TWAP quote chains both pools. The intermediate
///         token must be WRAPPED_NATIVE or a registry buyback input. Every TWAP quote
///         is net of the reference pools' swap fees, so the slippage bound measures price movement and impact only.
///
///         The initial configuration (guardian, market manager, keeper, markets, batch caps) is set by the
///         constructor, so it is public in the deployment transaction and fixed before the BuybackReserve can bind
///         this contract and send it anything (same rule as OmegaSwapRouter's initial venues).
///         Any later change that is dangerous is two-step with a public delay (CONFIG_DELAY, >= 2 days) and a
///         BUYBACK_GUARDIAN_ROLE veto: approving or re-pointing a market, raising a batch cap, raising
///         maxSlippageBps and granting KEEPER_ROLE. Nothing can be scheduled while no guardian exists.
///         Revoking a market, lowering a cap or the slippage bound, pausing and revoking a keeper are instant.
///         The guardian set is self-governing (the admin may only seed the first guardian), as in RT-05.
contract BuybackExecutor is Roles, ReentrancyGuard {
    using AssetTransfer for address;

    bytes32 public constant KEEPER_ROLE = keccak256("KEEPER_ROLE");
    bytes32 public constant MARKET_MANAGER_ROLE = keccak256("MARKET_MANAGER_ROLE");
    bytes32 public constant BUYBACK_GUARDIAN_ROLE = keccak256("BUYBACK_GUARDIAN_ROLE");

    uint256 public constant MAX_SLIPPAGE_CAP_BPS = 1_000; // hard ceiling: 10%
    uint256 public constant MAX_QUOTE_TTL = 15 minutes;
    uint32 public constant MIN_TWAP_WINDOW = 10 minutes;
    uint32 public constant MAX_TWAP_WINDOW = 1 days;
    uint32 public constant DEFAULT_TWAP_WINDOW = 30 minutes; // used when a market is scheduled with window 0
    uint256 public constant MIN_CONFIG_DELAY = 2 days;
    uint256 public constant MAX_CONFIG_DELAY = 30 days;
    uint256 public constant EXECUTION_GRACE = 14 days; // a ready operation not executed within this expires

    enum OpKind {
        SetMarket,
        RaiseBatchCap,
        RaiseMaxSlippage,
        GrantKeeper
    }

    struct Quote {
        address adapter;
        address assetIn;
        uint256 amountIn;
        uint256 quotedOut;
        uint256 minOut;
        uint64 issuedAt;
        uint64 expiry;
    }

    struct Purchase {
        uint256 attemptId;
        address assetIn;
        address adapter; // address(0) for direct $LOCK reserve
        uint64 blockNumber;
        uint64 timestamp;
        uint256 amountIn;
        uint256 lockOut;
        uint256 quotedOut;
    }

    /// @notice An approved market. pool == address(0) means not approved.
    struct Market {
        address pool; // reference Uniswap v3 pool for $LOCK / input (WRAPPED_NATIVE for native input), or $LOCK / mid
        uint32 twapWindow;
        address hopPool; // zero: direct market. Else reference v3 pool for input / mid (mid = pool's non-$LOCK token)
    }

    /// @notice One market set by the constructor. hopPool zero = direct; twapWindow 0 = DEFAULT_TWAP_WINDOW.
    struct InitialMarket {
        address adapter;
        address assetIn;
        address pool;
        address hopPool;
        uint32 twapWindow;
    }

    struct InitialCap {
        address asset;
        uint256 cap;
    }

    /// @notice Constructor-time configuration. A zero address skips that grant.
    struct InitialConfig {
        address guardian;
        address marketManager;
        address keeper;
        InitialMarket[] markets;
        InitialCap[] caps;
    }

    AssetRegistry public immutable registry;
    BuybackReserve public immutable reserve;
    BurnVerifier public immutable burnVerifier;
    address public immutable LOCK;
    /// @notice Canonical Uniswap v3 factory. When non-zero, a reference pool must be factory.getPool(t0, t1, fee).
    address public immutable V3_FACTORY;
    /// @notice ERC-20 that stands in for the native asset in reference pools (WETH). Zero: no native markets.
    address public immutable WRAPPED_NATIVE;
    uint256 public immutable CONFIG_DELAY;

    uint256 public maxSlippageBps;
    mapping(address adapter => mapping(address assetIn => Market)) public markets;
    mapping(address adapter => uint256) public marketCount;
    mapping(address asset => uint256) public maxBatchIn;
    bool public paused;
    uint256 public guardianCount;
    /// @notice Scheduled operation id => earliest execution time (0 = not scheduled).
    mapping(bytes32 opId => uint256) public opReadyAt;

    uint256 public attemptCount;
    Purchase[] private _purchases; // purchaseId = index + 1
    mapping(address asset => uint256) public totalSpent;
    uint256 public totalLockPurchased;

    event OperationScheduled(bytes32 indexed opId, OpKind indexed kind, bytes args, uint256 readyAt);
    event OperationCancelled(bytes32 indexed opId, address indexed by);
    event OperationExecuted(bytes32 indexed opId, OpKind indexed kind);
    event MarketSet(address indexed adapter, address indexed assetIn, address indexed pool, uint32 twapWindow);
    event MarketRouteSet(address indexed adapter, address indexed assetIn, address indexed hopPool);
    event MarketRevoked(address indexed adapter, address indexed assetIn, address indexed by);
    event MaxSlippageUpdated(uint256 oldBps, uint256 newBps);
    event BatchCapUpdated(address indexed asset, uint256 cap);
    event Paused(address indexed by);
    event Unpaused(address indexed by);
    event BuybackAttempted(uint256 indexed attemptId, address indexed assetIn, address indexed adapter, uint256 amountIn, uint256 minOut);
    event TwapReference(uint256 indexed attemptId, address indexed pool, int24 meanTick, uint256 twapOut, uint256 twapFloor);
    event BuybackAttemptFailed(uint256 indexed attemptId, address indexed assetIn, uint256 amountIn, bytes reason);
    event LockPurchased(
        uint256 indexed purchaseId,
        uint256 indexed attemptId,
        address indexed assetIn,
        address adapter,
        uint256 amountIn,
        uint256 lockOut,
        uint256 quotedOut
    );

    error MarketNotApproved(address adapter, address assetIn);
    error QuoteExpired(uint64 expiry, uint256 nowTs);
    error QuoteNotYetValid(uint64 issuedAt);
    error QuoteTtlTooLong(uint256 ttl);
    error ZeroAmount();
    error AmountTooLarge(uint256 amountIn);
    error AssetNotBuybackInput(address asset);
    error AssetIsLock();
    error ExceedsBatchCap(uint256 amountIn, uint256 cap);
    error ExceedsReserve(uint256 amountIn, uint256 reserved);
    error SlippageTooWide(uint256 minOut, uint256 floor);
    error BelowTwapFloor(uint256 minOut, uint256 twapFloor);
    error MinOutAboveQuote(uint256 minOut, uint256 quotedOut);
    error InvalidSlippage(uint256 bps);
    error InsufficientLiquidity(uint256 marketQuote, uint256 minOut);
    error InsufficientOutput(uint256 received, uint256 minOut);
    error InputNotFullyConsumed(uint256 leftover);
    error OnlySelf();
    error UnexpectedNativeSender();
    error LockNotBuybackInput();
    error InvalidConfigDelay(uint256 delay);
    error InvalidTwapWindow(uint32 window);
    error PoolHasNoCode(address pool);
    error PoolPairMismatch(address pool, address token0, address token1);
    error PoolNotCanonical(address pool, address factoryPool);
    error HopPoolMismatch(address hopPool, address token0, address token1);
    error MidNotAllowed(address mid);
    error ZeroCap(address asset);
    error NoWrappedNative();
    error NoGuardian();
    error AlreadyScheduled(bytes32 opId);
    error NotScheduled(bytes32 opId);
    error NotReady(bytes32 opId, uint256 readyAt);
    error OperationExpired(bytes32 opId, uint256 expiredAt);
    error NotAnIncrease(uint256 current, uint256 requested);
    error NotADecrease(uint256 current, uint256 requested);
    error KeeperGrantIsDelayed();
    error BuybacksPaused();
    error Unauthorized(address account);
    error InsufficientGas();

    constructor(
        address admin,
        AssetRegistry registry_,
        BuybackReserve reserve_,
        BurnVerifier burnVerifier_,
        address lock,
        uint256 maxSlippageBps_,
        address v3Factory,
        address wrappedNative,
        uint256 configDelay,
        InitialConfig memory init
    ) Roles(admin) {
        if (
            address(registry_) == address(0) || address(reserve_) == address(0)
                || address(burnVerifier_) == address(0) || lock == address(0)
        ) revert ZeroAddress();
        if (maxSlippageBps_ > MAX_SLIPPAGE_CAP_BPS) revert InvalidSlippage(maxSlippageBps_);
        if (configDelay < MIN_CONFIG_DELAY || configDelay > MAX_CONFIG_DELAY) revert InvalidConfigDelay(configDelay);
        if (wrappedNative == lock) revert AssetIsLock();
        registry = registry_;
        reserve = reserve_;
        burnVerifier = burnVerifier_;
        LOCK = lock;
        maxSlippageBps = maxSlippageBps_;
        V3_FACTORY = v3Factory;
        WRAPPED_NATIVE = wrappedNative;
        CONFIG_DELAY = configDelay;
        _init(init, lock, v3Factory, wrappedNative, registry_);
    }

    /// @dev Constructor-time configuration (immutables are not readable yet, so they are passed in).
    function _init(InitialConfig memory init, address lock, address v3Factory, address wrappedNative, AssetRegistry reg)
        private
    {
        if (init.guardian != address(0) && _grant(BUYBACK_GUARDIAN_ROLE, init.guardian)) ++guardianCount;
        if (init.marketManager != address(0)) _grant(MARKET_MANAGER_ROLE, init.marketManager);
        if (init.keeper != address(0)) _grant(KEEPER_ROLE, init.keeper);
        for (uint256 i = 0; i < init.markets.length; ++i) {
            InitialMarket memory m = init.markets[i];
            uint32 w = _window(m.twapWindow);
            _checkMarketWith(m.adapter, m.assetIn, m.pool, m.hopPool, lock, v3Factory, wrappedNative, reg);
            _setMarket(m.adapter, m.assetIn, m.pool, m.hopPool, w);
        }
        for (uint256 i = 0; i < init.caps.length; ++i) {
            if (init.caps[i].cap == 0) revert ZeroCap(init.caps[i].asset);
            maxBatchIn[init.caps[i].asset] = init.caps[i].cap;
            emit BatchCapUpdated(init.caps[i].asset, init.caps[i].cap);
        }
    }

    receive() external payable {
        if (msg.sender != address(reserve)) revert UnexpectedNativeSender();
    }

    modifier onlyManagerOrGuardian() {
        if (!hasRole(MARKET_MANAGER_ROLE, msg.sender) && !hasRole(BUYBACK_GUARDIAN_ROLE, msg.sender)) {
            revert Unauthorized(msg.sender);
        }
        _;
    }

    // ---------------------------------------------------------------- delayed: markets

    /// @notice Schedule approval (or re-pointing) of market (adapter, assetIn) with reference `pool` and TWAP
    ///         `twapWindow` seconds (0 = DEFAULT_TWAP_WINDOW). Executable after CONFIG_DELAY.
    function scheduleMarket(address adapter, address assetIn, address pool, uint32 twapWindow)
        external
        onlyRole(MARKET_MANAGER_ROLE)
        returns (bytes32 opId)
    {
        twapWindow = _window(twapWindow);
        _checkMarket(adapter, assetIn, pool, address(0));
        opId = marketOpId(adapter, assetIn, pool, twapWindow);
        _schedule(opId, OpKind.SetMarket, abi.encode(adapter, assetIn, pool, twapWindow));
    }

    function executeMarket(address adapter, address assetIn, address pool, uint32 twapWindow)
        external
        onlyRole(MARKET_MANAGER_ROLE)
    {
        twapWindow = _window(twapWindow);
        _consume(marketOpId(adapter, assetIn, pool, twapWindow), OpKind.SetMarket);
        _checkMarket(adapter, assetIn, pool, address(0));
        _setMarket(adapter, assetIn, pool, address(0), twapWindow);
    }

    /// @notice Like scheduleMarket, for a market routed through one intermediate token: `hopPool` is the reference
    ///         v3 pool input/mid and `pool` the reference v3 pool mid/$LOCK.
    function scheduleRoutedMarket(address adapter, address assetIn, address pool, address hopPool, uint32 twapWindow)
        external
        onlyRole(MARKET_MANAGER_ROLE)
        returns (bytes32 opId)
    {
        if (hopPool == address(0)) revert ZeroAddress();
        twapWindow = _window(twapWindow);
        _checkMarket(adapter, assetIn, pool, hopPool);
        opId = routedMarketOpId(adapter, assetIn, pool, hopPool, twapWindow);
        _schedule(opId, OpKind.SetMarket, abi.encode(adapter, assetIn, pool, twapWindow, hopPool));
    }

    function executeRoutedMarket(address adapter, address assetIn, address pool, address hopPool, uint32 twapWindow)
        external
        onlyRole(MARKET_MANAGER_ROLE)
    {
        if (hopPool == address(0)) revert ZeroAddress();
        twapWindow = _window(twapWindow);
        _consume(routedMarketOpId(adapter, assetIn, pool, hopPool, twapWindow), OpKind.SetMarket);
        _checkMarket(adapter, assetIn, pool, hopPool);
        _setMarket(adapter, assetIn, pool, hopPool, twapWindow);
    }

    /// @notice Instant: remove an approved market.
    function revokeMarket(address adapter, address assetIn) external onlyManagerOrGuardian {
        Market storage m = markets[adapter][assetIn];
        if (m.pool == address(0)) revert MarketNotApproved(adapter, assetIn);
        delete markets[adapter][assetIn];
        --marketCount[adapter];
        emit MarketRevoked(adapter, assetIn, msg.sender);
    }

    // ---------------------------------------------------------------- batch caps

    function scheduleBatchCapIncrease(address asset, uint256 cap)
        external
        onlyRole(MARKET_MANAGER_ROLE)
        returns (bytes32 opId)
    {
        if (cap <= maxBatchIn[asset]) revert NotAnIncrease(maxBatchIn[asset], cap);
        opId = batchCapOpId(asset, cap);
        _schedule(opId, OpKind.RaiseBatchCap, abi.encode(asset, cap));
    }

    function executeBatchCapIncrease(address asset, uint256 cap) external onlyRole(MARKET_MANAGER_ROLE) {
        _consume(batchCapOpId(asset, cap), OpKind.RaiseBatchCap);
        maxBatchIn[asset] = cap;
        emit BatchCapUpdated(asset, cap);
    }

    /// @notice Instant: lower (or zero, which disables) the batch cap of `asset`.
    function lowerBatchCap(address asset, uint256 cap) external onlyManagerOrGuardian {
        if (cap > maxBatchIn[asset]) revert NotADecrease(maxBatchIn[asset], cap);
        maxBatchIn[asset] = cap;
        emit BatchCapUpdated(asset, cap);
    }

    // ---------------------------------------------------------------- slippage bound

    function scheduleMaxSlippageIncrease(uint256 bps) external onlyRole(MARKET_MANAGER_ROLE) returns (bytes32 opId) {
        if (bps > MAX_SLIPPAGE_CAP_BPS) revert InvalidSlippage(bps);
        if (bps <= maxSlippageBps) revert NotAnIncrease(maxSlippageBps, bps);
        opId = slippageOpId(bps);
        _schedule(opId, OpKind.RaiseMaxSlippage, abi.encode(bps));
    }

    function executeMaxSlippageIncrease(uint256 bps) external onlyRole(MARKET_MANAGER_ROLE) {
        _consume(slippageOpId(bps), OpKind.RaiseMaxSlippage);
        emit MaxSlippageUpdated(maxSlippageBps, bps);
        maxSlippageBps = bps;
    }

    /// @notice Instant: tighten the slippage bound.
    function lowerMaxSlippage(uint256 bps) external onlyManagerOrGuardian {
        if (bps > maxSlippageBps) revert NotADecrease(maxSlippageBps, bps);
        emit MaxSlippageUpdated(maxSlippageBps, bps);
        maxSlippageBps = bps;
    }

    // ---------------------------------------------------------------- keepers

    function scheduleKeeperGrant(address account) external onlyRole(DEFAULT_ADMIN_ROLE) returns (bytes32 opId) {
        if (account == address(0)) revert ZeroAddress();
        opId = keeperOpId(account);
        _schedule(opId, OpKind.GrantKeeper, abi.encode(account));
    }

    function executeKeeperGrant(address account) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _consume(keeperOpId(account), OpKind.GrantKeeper);
        _grant(KEEPER_ROLE, account);
    }

    // ---------------------------------------------------------------- cancel, pause

    /// @notice Cancel a scheduled operation. Guardian (the veto), market manager or admin.
    function cancel(bytes32 opId) external {
        if (
            !hasRole(BUYBACK_GUARDIAN_ROLE, msg.sender) && !hasRole(MARKET_MANAGER_ROLE, msg.sender)
                && !hasRole(DEFAULT_ADMIN_ROLE, msg.sender)
        ) revert Unauthorized(msg.sender);
        if (opReadyAt[opId] == 0) revert NotScheduled(opId);
        delete opReadyAt[opId];
        emit OperationCancelled(opId, msg.sender);
    }

    /// @notice Instant: stop executeBuyback and forwardReservedLock. Funds stay reserved.
    function pause() external onlyManagerOrGuardian {
        paused = true;
        emit Paused(msg.sender);
    }

    /// @notice Only a guardian can lift a pause (a market manager cannot undo a guardian's stop).
    function unpause() external onlyRole(BUYBACK_GUARDIAN_ROLE) {
        paused = false;
        emit Unpaused(msg.sender);
    }

    // ---------------------------------------------------------------- roles

    /// @notice KEEPER_ROLE can only be granted through scheduleKeeperGrant/executeKeeperGrant.
    ///         BUYBACK_GUARDIAN_ROLE is self-governing: the admin may grant the first guardian only.
    function grantRole(bytes32 role, address account) public override {
        if (role == KEEPER_ROLE) revert KeeperGrantIsDelayed();
        if (role != BUYBACK_GUARDIAN_ROLE) return super.grantRole(role, account);
        bytes32 authority = guardianCount == 0 ? DEFAULT_ADMIN_ROLE : BUYBACK_GUARDIAN_ROLE;
        if (!hasRole(authority, msg.sender)) revert MissingRole(BUYBACK_GUARDIAN_ROLE, msg.sender);
        if (account == address(0)) revert ZeroAddress();
        if (_grant(role, account)) ++guardianCount;
    }

    /// @notice A guardian may also revoke a keeper instantly. Only guardians revoke guardians.
    function revokeRole(bytes32 role, address account) public override {
        if (role == BUYBACK_GUARDIAN_ROLE) {
            if (!hasRole(BUYBACK_GUARDIAN_ROLE, msg.sender)) revert MissingRole(BUYBACK_GUARDIAN_ROLE, msg.sender);
            if (_revoke(role, account)) --guardianCount;
            return;
        }
        if (role == KEEPER_ROLE && hasRole(BUYBACK_GUARDIAN_ROLE, msg.sender)) {
            _revoke(role, account);
            return;
        }
        super.revokeRole(role, account);
    }

    function renounceRole(bytes32 role) public override {
        if (_revoke(role, msg.sender) && role == BUYBACK_GUARDIAN_ROLE) --guardianCount;
    }

    // ---------------------------------------------------------------- keeper

    /// @notice Attempt one bounded buyback. Returns (false, 0) and keeps funds reserved on market failure.
    function executeBuyback(Quote calldata q)
        external
        onlyRole(KEEPER_ROLE)
        nonReentrant
        returns (bool success, uint256 purchaseId)
    {
        (address pool, int24 tick, uint256 twapOut, uint256 floor) = _validate(q);
        uint256 attemptId = ++attemptCount;
        emit BuybackAttempted(attemptId, q.assetIn, q.adapter, q.amountIn, q.minOut);
        emit TwapReference(attemptId, pool, tick, twapOut, floor);
        uint256 gasBefore = gasleft();
        try this.performSwap(q, attemptId, floor) returns (uint256 id) {
            return (true, id);
        } catch (bytes memory reason) {
            // Likely out of the gas the caller supplied: revert instead of recording a market failure (RT-08b).
            // EIP-150 leaves 1/64 per call frame; an out-of-gas k frames deep returns about k/64 of gasBefore, so
            // gasBefore/8 covers nesting up to ~7 frames (executor > adapter > router > pool > token > callback).
            // A genuine market failure that also used up >7/8 of the gas reverts too: funds stay reserved either
            // way, only the BuybackAttemptFailed record is lost. Also makes eth_estimateGas size the transaction
            // for a successful swap instead of a recorded failure.
            if (gasleft() <= gasBefore / 8) revert InsufficientGas();
            emit BuybackAttemptFailed(attemptId, q.assetIn, q.amountIn, reason);
            return (false, 0);
        }
    }

    /// @notice If $LOCK itself was collected as a fee, its 40% share needs no market: send it straight
    ///         to the BurnVerifier. Recorded as a Purchase with adapter = address(0), amountIn == lockOut.
    function forwardReservedLock(uint256 amount) external onlyRole(KEEPER_ROLE) nonReentrant returns (uint256 purchaseId) {
        if (paused) revert BuybacksPaused();
        if (amount == 0) revert ZeroAmount();
        if (!registry.isBuybackInput(LOCK)) revert LockNotBuybackInput();
        uint256 cap = maxBatchIn[LOCK];
        if (amount > cap) revert ExceedsBatchCap(amount, cap);
        uint256 attemptId = ++attemptCount;
        emit BuybackAttempted(attemptId, LOCK, address(0), amount, amount);
        reserve.release(LOCK, amount);
        uint256 before = LOCK.balanceOf(address(burnVerifier));
        LOCK.safeTransfer(address(burnVerifier), amount);
        uint256 out = LOCK.balanceOf(address(burnVerifier)) - before;
        if (out != amount) revert InsufficientOutput(out, amount);
        purchaseId = _record(attemptId, LOCK, address(0), amount, out, amount);
    }

    /// @notice Internal step of executeBuyback, external only so that a failure can be caught and the
    ///         reserve release rolled back. Callable only by this contract.
    function performSwap(Quote calldata q, uint256 attemptId, uint256 twapFloor_) external returns (uint256 purchaseId) {
        if (msg.sender != address(this)) revert OnlySelf();

        uint256 marketQuote = IMarketAdapter(q.adapter).quoteExactIn(q.assetIn, LOCK, q.amountIn);
        if (marketQuote < q.minOut) revert InsufficientLiquidity(marketQuote, q.minOut);

        uint256 inBefore = q.assetIn.balanceOf(address(this));
        reserve.release(q.assetIn, q.amountIn);
        uint256 lockBefore = LOCK.balanceOf(address(burnVerifier));

        if (q.assetIn == Economics.NATIVE) {
            IMarketAdapter(q.adapter).swapExactIn{value: q.amountIn}(
                q.assetIn, LOCK, q.amountIn, q.minOut, address(burnVerifier), q.expiry
            );
        } else {
            q.assetIn.safeApprove(q.adapter, q.amountIn);
            IMarketAdapter(q.adapter).swapExactIn(q.assetIn, LOCK, q.amountIn, q.minOut, address(burnVerifier), q.expiry);
            q.assetIn.safeApprove(q.adapter, 0);
        }

        uint256 lockOut = LOCK.balanceOf(address(burnVerifier)) - lockBefore;
        if (lockOut < q.minOut) revert InsufficientOutput(lockOut, q.minOut);
        if (lockOut < twapFloor_) revert BelowTwapFloor(lockOut, twapFloor_);
        uint256 inAfter = q.assetIn.balanceOf(address(this));
        if (inAfter != inBefore) revert InputNotFullyConsumed(inAfter > inBefore ? inAfter - inBefore : 0);

        purchaseId = _record(attemptId, q.assetIn, q.adapter, q.amountIn, lockOut, q.quotedOut);
    }

    // ---------------------------------------------------------------- views

    function purchaseCount() external view returns (uint256) {
        return _purchases.length;
    }

    function getPurchase(uint256 purchaseId) external view returns (Purchase memory) {
        return _purchases[purchaseId - 1];
    }

    /// @notice Kept for indexer/ABI compatibility: true if `adapter` has at least one approved market.
    function allowedAdapter(address adapter) external view returns (bool) {
        return marketCount[adapter] != 0;
    }

    /// @notice The minimum acceptable minOut for a given reference amount under the current slippage bound.
    function minOutFloor(uint256 quotedOut) public view returns (uint256) {
        return quotedOut * (Economics.BPS_DENOMINATOR - maxSlippageBps) / Economics.BPS_DENOMINATOR;
    }

    /// @notice TWAP quote of the market's reference pool and the resulting floor for minOut. Reverts like
    ///         executeBuyback would if the market is not approved or the pool history is too short.
    function twapFloor(address adapter, address assetIn, uint256 amountIn)
        public
        view
        returns (uint256 twapOut, uint256 floor)
    {
        (, , twapOut, floor) = _twap(adapter, assetIn, amountIn);
    }

    function marketOpId(address adapter, address assetIn, address pool, uint32 twapWindow) public pure returns (bytes32) {
        return keccak256(abi.encode(OpKind.SetMarket, adapter, assetIn, pool, twapWindow));
    }

    function routedMarketOpId(address adapter, address assetIn, address pool, address hopPool, uint32 twapWindow)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(OpKind.SetMarket, adapter, assetIn, pool, twapWindow, hopPool));
    }

    function batchCapOpId(address asset, uint256 cap) public pure returns (bytes32) {
        return keccak256(abi.encode(OpKind.RaiseBatchCap, asset, cap));
    }

    function slippageOpId(uint256 bps) public pure returns (bytes32) {
        return keccak256(abi.encode(OpKind.RaiseMaxSlippage, bps));
    }

    function keeperOpId(address account) public pure returns (bytes32) {
        return keccak256(abi.encode(OpKind.GrantKeeper, account));
    }

    // ---------------------------------------------------------------- internal

    function _validate(Quote calldata q) private view returns (address pool, int24 tick, uint256 twapOut, uint256 floor) {
        if (paused) revert BuybacksPaused();
        if (block.timestamp > q.expiry) revert QuoteExpired(q.expiry, block.timestamp);
        if (q.issuedAt > block.timestamp) revert QuoteNotYetValid(q.issuedAt);
        if (q.expiry - q.issuedAt > MAX_QUOTE_TTL) revert QuoteTtlTooLong(q.expiry - q.issuedAt);
        if (q.amountIn == 0 || q.minOut == 0) revert ZeroAmount();
        if (q.assetIn == LOCK) revert AssetIsLock();
        if (!registry.isBuybackInput(q.assetIn)) revert AssetNotBuybackInput(q.assetIn);
        uint256 cap = maxBatchIn[q.assetIn];
        if (q.amountIn > cap) revert ExceedsBatchCap(q.amountIn, cap);
        uint256 avail = reserve.reserved(q.assetIn);
        if (q.amountIn > avail) revert ExceedsReserve(q.amountIn, avail);
        // Keeper quote check (defence in depth).
        if (q.minOut > q.quotedOut) revert MinOutAboveQuote(q.minOut, q.quotedOut);
        uint256 quoteFloor = minOutFloor(q.quotedOut);
        if (q.minOut < quoteFloor) revert SlippageTooWide(q.minOut, quoteFloor);
        // Independent price floor (RT-06/RT-07).
        (pool, tick, twapOut, floor) = _twap(q.adapter, q.assetIn, q.amountIn);
        if (q.minOut < floor) revert BelowTwapFloor(q.minOut, floor);
    }

    function _twap(address adapter, address assetIn, uint256 amountIn)
        private
        view
        returns (address pool, int24 tick, uint256 twapOut, uint256 floor)
    {
        Market memory m = markets[adapter][assetIn];
        if (m.pool == address(0)) revert MarketNotApproved(adapter, assetIn);
        if (amountIn > type(uint128).max) revert AmountTooLarge(amountIn);
        pool = m.pool;
        address base = _poolAsset(assetIn);
        uint256 amt = amountIn;
        if (m.hopPool != address(0)) {
            IUniswapV3PoolLike hp = IUniswapV3PoolLike(m.hopPool);
            address mid = _otherToken(IUniswapV3PoolLike(pool), LOCK);
            (amt,) = V3TwapOracle.twapQuote(hp, m.twapWindow, uint128(amt), base, mid);
            amt = _netOfFee(amt, hp.fee());
            if (amt > type(uint128).max) revert AmountTooLarge(amt);
            base = mid;
        }
        (twapOut, tick) = V3TwapOracle.twapQuote(IUniswapV3PoolLike(pool), m.twapWindow, uint128(amt), base, LOCK);
        twapOut = _netOfFee(twapOut, IUniswapV3PoolLike(pool).fee());
        floor = minOutFloor(twapOut);
    }

    /// @dev Output after a v3 pool's swap fee (hundredths of a bip): the TWAP is a mid price, a swap pays the fee.
    function _netOfFee(uint256 amount, uint24 fee) private pure returns (uint256) {
        return amount * (1_000_000 - uint256(fee)) / 1_000_000;
    }

    function _otherToken(IUniswapV3PoolLike p, address token) private view returns (address) {
        address t0 = p.token0();
        return t0 == token ? p.token1() : t0;
    }

    function _setMarket(address adapter, address assetIn, address pool, address hopPool, uint32 twapWindow) private {
        Market storage m = markets[adapter][assetIn];
        if (m.pool == address(0)) ++marketCount[adapter];
        m.pool = pool;
        m.twapWindow = twapWindow;
        m.hopPool = hopPool;
        emit MarketSet(adapter, assetIn, pool, twapWindow);
        if (hopPool != address(0)) emit MarketRouteSet(adapter, assetIn, hopPool);
    }

    function _poolAsset(address assetIn) private view returns (address) {
        return _poolAssetWith(assetIn, WRAPPED_NATIVE);
    }

    function _poolAssetWith(address assetIn, address wrappedNative) private pure returns (address) {
        if (assetIn != Economics.NATIVE) return assetIn;
        if (wrappedNative == address(0)) revert NoWrappedNative();
        return wrappedNative;
    }

    function _window(uint32 w) private pure returns (uint32) {
        if (w == 0) return DEFAULT_TWAP_WINDOW;
        if (w < MIN_TWAP_WINDOW || w > MAX_TWAP_WINDOW) revert InvalidTwapWindow(w);
        return w;
    }

    function _checkMarket(address adapter, address assetIn, address pool, address hopPool) private view {
        _checkMarketWith(adapter, assetIn, pool, hopPool, LOCK, V3_FACTORY, WRAPPED_NATIVE, registry);
    }

    /// @dev Direct market: the reference pool's pair is exactly {$LOCK, input} (WRAPPED_NATIVE for native).
    ///      Routed market: `pool` is {$LOCK, mid} and `hopPool` is exactly {input, mid}, mid != input, and mid is
    ///      WRAPPED_NATIVE or a registry buyback input (RT6-E-02: an arbitrary intermediate token would let whoever
    ///      creates its two canonical pools set both reference prices, with no arbitrage against a worthless token).
    ///      With a factory configured, each pool must be the factory's canonical pool for (token0, token1, fee).
    function _checkMarketWith(
        address adapter,
        address assetIn,
        address pool,
        address hopPool,
        address lock,
        address v3Factory,
        address wrappedNative,
        AssetRegistry reg
    ) private view {
        if (adapter == address(0) || pool == address(0)) revert ZeroAddress();
        if (assetIn == lock) revert AssetIsLock();
        address base = _poolAssetWith(assetIn, wrappedNative);
        if (hopPool == address(0)) {
            _checkDirect(pool, base, lock, v3Factory);
        } else {
            address mid = _checkRouted(pool, hopPool, base, lock, v3Factory);
            if (mid == address(0) || (mid != wrappedNative && !reg.isBuybackInput(mid))) revert MidNotAllowed(mid);
        }
    }

    function _checkDirect(address pool, address base, address lock, address v3Factory) private view {
        (address t0, address t1) = _poolPair(pool);
        if (!((t0 == base && t1 == lock) || (t0 == lock && t1 == base))) revert PoolPairMismatch(pool, t0, t1);
        _requireCanonical(pool, t0, t1, v3Factory);
    }

    function _checkRouted(address pool, address hopPool, address base, address lock, address v3Factory)
        private
        view
        returns (address mid)
    {
        (address t0, address t1) = _poolPair(pool);
        if (t0 != lock && t1 != lock) revert PoolPairMismatch(pool, t0, t1);
        mid = t0 == lock ? t1 : t0;
        if (mid == base) revert PoolPairMismatch(pool, t0, t1);
        (address h0, address h1) = _poolPair(hopPool);
        if (!((h0 == base && h1 == mid) || (h0 == mid && h1 == base))) revert HopPoolMismatch(hopPool, h0, h1);
        _requireCanonical(pool, t0, t1, v3Factory);
        _requireCanonical(hopPool, h0, h1, v3Factory);
    }

    function _poolPair(address pool) private view returns (address t0, address t1) {
        if (pool.code.length == 0) revert PoolHasNoCode(pool);
        t0 = IUniswapV3PoolLike(pool).token0();
        t1 = IUniswapV3PoolLike(pool).token1();
    }

    function _requireCanonical(address pool, address t0, address t1, address v3Factory) private view {
        uint24 fee = IUniswapV3PoolLike(pool).fee();
        if (v3Factory != address(0)) {
            address canonical = IUniswapV3FactoryLike(v3Factory).getPool(t0, t1, fee);
            if (canonical != pool) revert PoolNotCanonical(pool, canonical);
        }
    }

    function _schedule(bytes32 opId, OpKind kind, bytes memory args) private {
        if (guardianCount == 0) revert NoGuardian();
        uint256 prev = opReadyAt[opId];
        // An identical pending op must be executed or cancelled first; an expired one may be re-scheduled.
        if (prev != 0 && block.timestamp <= prev + EXECUTION_GRACE) revert AlreadyScheduled(opId);
        uint256 readyAt = block.timestamp + CONFIG_DELAY;
        opReadyAt[opId] = readyAt;
        emit OperationScheduled(opId, kind, args, readyAt);
    }

    function _consume(bytes32 opId, OpKind kind) private {
        uint256 readyAt = opReadyAt[opId];
        if (readyAt == 0) revert NotScheduled(opId);
        if (block.timestamp < readyAt) revert NotReady(opId, readyAt);
        if (block.timestamp > readyAt + EXECUTION_GRACE) revert OperationExpired(opId, readyAt + EXECUTION_GRACE);
        if (guardianCount == 0) revert NoGuardian();
        delete opReadyAt[opId];
        emit OperationExecuted(opId, kind);
    }

    function _record(uint256 attemptId, address assetIn, address adapter, uint256 amountIn, uint256 lockOut, uint256 quotedOut)
        private
        returns (uint256 purchaseId)
    {
        _purchases.push(
            Purchase({
                attemptId: attemptId,
                assetIn: assetIn,
                adapter: adapter,
                blockNumber: uint64(block.number),
                timestamp: uint64(block.timestamp),
                amountIn: amountIn,
                lockOut: lockOut,
                quotedOut: quotedOut
            })
        );
        purchaseId = _purchases.length;
        totalSpent[assetIn] += amountIn;
        totalLockPurchased += lockOut;
        emit LockPurchased(purchaseId, attemptId, assetIn, adapter, amountIn, lockOut, quotedOut);
        burnVerifier.queueBurn(purchaseId, lockOut);
    }
}
