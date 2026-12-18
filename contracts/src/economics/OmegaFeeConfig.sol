// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IOmegaFeeConfig} from "./interfaces/IOmegaFeeConfig.sol";

/// @title OmegaFeeConfig — the one governed fee table of Omega (docs/economics/fees.md).
/// @notice Every Omega fee-taking contract that is not immutable reads its rate here, by product id
///         (`keccak256("SWAP_STANDARD")`, ...). The owner (the Omega multisig, two-step ownership) can change any rate,
///         within rules that are fixed in this code and cannot be changed by anyone:
///
///         1. Hard ceiling: no product can ever be above MAX_FEE_BPS = 100 (1.00 %). Checked when a change is queued
///            AND when it is applied.
///         2. Decreases take effect immediately (`setFee` with a lower or equal rate). Lowering a fee can only help
///            users, so there is no reason to make them wait for it.
///         3. Increases (and a first rate for a new product) are QUEUED and take effect only after `timelock` seconds
///            (default 48 h, always within [MIN_TIMELOCK, MAX_TIMELOCK] = [24 h, 14 d]). Anyone may apply a queued change
///            once it is due; the owner may cancel it before that. Queue / apply / cancel emit events, so the app and
///            the proof explorer can show "fee changes coming on <date>".
///            Why: a user is charged what they saw and signed. Swaps and shielded actions bind a maximum fee into what
///            the user signs (or proves), and the timelock makes sure nobody is surprised by a higher fee: every rise
///            is public at least `timelock` before it can bind anyone, which is far longer than any quote lives.
///         4. The timelock itself follows the same rule: lengthening it is immediate, shortening it is queued behind
///            the CURRENT timelock.
///         5. Emergency `zeroAll` (owner or guardian) sets every product to 0 at once and cancels every queued
///            increase. Restoring fees afterwards is an increase, so it goes through the timelock again.
///         6. Stable set (for SWAP_STABLE, a stable↔stable swap): adding a token lowers fees and is immediate;
///            removing one raises fees for its pairs, so removals are queued behind the timelock like any increase.
///
///         Fee income does not pass through this contract. It only says how much; each product sends what it takes to
///         the FeeCollector (directly or through an OmegaFeeSink), which settles it through the RevenueRouter
///         40 / 50 / 10 split. `feeRecipient` is the address quoted to off-chain partners (bridge integrator fees);
///         it is fixed at deployment.
/// @dev No upgrade path, no funds, no external calls. Products and stable tokens are bounded so every loop is bounded.
contract OmegaFeeConfig is IOmegaFeeConfig {
    // ------------------------------------------------------------------ constants
    uint16 public constant MAX_FEE_BPS = 100; // 1.00 %, never above, for every product
    uint64 public constant MIN_TIMELOCK = 24 hours;
    uint64 public constant MAX_TIMELOCK = 14 days;
    uint64 public constant DEFAULT_TIMELOCK = 48 hours;
    uint256 public constant MAX_PRODUCTS = 32;
    uint256 public constant MAX_STABLES = 32;

    bytes32 public constant SWAP_STANDARD = keccak256("SWAP_STANDARD");
    bytes32 public constant SWAP_STABLE = keccak256("SWAP_STABLE");
    bytes32 public constant SWAP_SHIELDED = keccak256("SWAP_SHIELDED");
    bytes32 public constant POOL_DEPOSIT = keccak256("POOL_DEPOSIT");
    bytes32 public constant RELAY_MARGIN = keccak256("RELAY_MARGIN");
    bytes32 public constant BRIDGE_FAST = keccak256("BRIDGE_FAST");
    /// Fee-wrapper products (docs/economics/fees.md §8). Each is charged by an ownerless wrapper or, where a wrapper
    /// cannot be used safely, as a separate transfer in the same wallet batch; all go to an OmegaFeeSink.
    bytes32 public constant BRIDGE_OFFICIAL = keccak256("BRIDGE_OFFICIAL");
    bytes32 public constant BRIDGE_ACROSS = keccak256("BRIDGE_ACROSS");
    bytes32 public constant STEALTH_SEND = keccak256("STEALTH_SEND");
    bytes32 public constant PUBLIC_SEND = keccak256("PUBLIC_SEND");
    bytes32 public constant HOODLOCK_LOCK = keccak256("HOODLOCK_LOCK");
    bytes32 public constant VAULT_CREATE = keccak256("VAULT_CREATE");
    bytes32 public constant VAULT_WITHDRAW = keccak256("VAULT_WITHDRAW");

    struct Pending {
        uint16 bps;
        uint64 eta; // 0 = nothing queued
        uint64 round; // _zeroRound when queued; an entry from an earlier round was cancelled by zeroAll
    }

    // ------------------------------------------------------------------ state
    address public owner;
    address public pendingOwner;
    /// May only call `zeroAll` (and cancel queued increases). address(0) = owner only.
    address public guardian;
    /// Off-chain partner fee recipient (e.g. the BRIDGE_FAST OmegaFeeSink or its claiming multisig). Immutable.
    address public immutable feeRecipient;

    uint64 public timelock;
    uint64 public pendingTimelock;
    uint64 public pendingTimelockEta;

    mapping(bytes32 product => uint16) private _fee;
    mapping(bytes32 product => bool) public isProduct;
    mapping(bytes32 product => Pending) private _pending;
    /// Bumped by zeroAll: invalidates EVERY queued change in O(1), including the first rate of a product that is not
    /// in `_products` yet (red-team RT2-E-01: those survived zeroAll and could be applied after the emergency).
    uint64 private _zeroRound;
    bytes32[] private _products;

    mapping(address token => bool) public isStable;
    mapping(address token => uint64) public stableRemovalEta;
    address[] private _stables;

    // ------------------------------------------------------------------ events
    event FeeSet(bytes32 indexed product, uint16 oldBps, uint16 newBps);
    event FeeIncreaseQueued(bytes32 indexed product, uint16 currentBps, uint16 newBps, uint64 eta);
    event FeeChangeCancelled(bytes32 indexed product, uint16 bps, uint64 eta);
    event ProductAdded(bytes32 indexed product);
    event AllFeesZeroed(address indexed by);
    event TimelockSet(uint64 oldDelay, uint64 newDelay);
    event TimelockDecreaseQueued(uint64 currentDelay, uint64 newDelay, uint64 eta);
    event TimelockDecreaseCancelled(uint64 newDelay);
    event StableAdded(address indexed token);
    event StableRemovalQueued(address indexed token, uint64 eta);
    event StableRemovalCancelled(address indexed token);
    event StableRemoved(address indexed token);
    event GuardianSet(address indexed guardian);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    // ------------------------------------------------------------------ errors
    error NotOwner();
    error NotPendingOwner();
    error NotOwnerOrGuardian();
    error ZeroAddress();
    error FeeAboveCap(uint16 bps);
    error ZeroProduct();
    error TooManyProducts();
    error TooManyStables();
    error NothingQueued();
    error NotYetDue(uint64 eta);
    error TimelockOutOfBounds(uint64 delay);
    error NotStable(address token);
    error AlreadyStable(address token);
    error LengthMismatch();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @param owner_ the Omega multisig.
    /// @param guardian_ optional emergency guardian (may only zero fees / cancel increases); address(0) = none.
    /// @param feeRecipient_ off-chain partner fee recipient (address(0) allowed: partner fees off).
    /// @param initialProducts initial products and their rates (each <= MAX_FEE_BPS). Deployment is public, nobody has been
    ///        charged yet, so initial rates apply at once.
    /// @param initialStables initial stable-token set for SWAP_STABLE.
    constructor(
        address owner_,
        address guardian_,
        address feeRecipient_,
        bytes32[] memory initialProducts,
        uint16[] memory initialBps,
        address[] memory initialStables
    ) {
        if (owner_ == address(0)) revert ZeroAddress();
        if (initialProducts.length != initialBps.length) revert LengthMismatch();
        owner = owner_;
        guardian = guardian_;
        feeRecipient = feeRecipient_;
        timelock = DEFAULT_TIMELOCK;
        emit OwnershipTransferred(address(0), owner_);
        emit GuardianSet(guardian_);
        emit TimelockSet(0, DEFAULT_TIMELOCK);
        for (uint256 i = 0; i < initialProducts.length; ++i) {
            bytes32 pid = initialProducts[i];
            if (initialBps[i] > MAX_FEE_BPS) revert FeeAboveCap(initialBps[i]);
            _addProduct(pid);
            emit FeeSet(pid, _fee[pid], initialBps[i]);
            _fee[pid] = initialBps[i];
        }
        for (uint256 i = 0; i < initialStables.length; ++i) _addStable(initialStables[i]);
    }

    // ================================================================== reads

    /// @inheritdoc IOmegaFeeConfig
    /// @dev Unknown products read 0. Never above MAX_FEE_BPS.
    function feeBps(bytes32 product) external view returns (uint16) {
        return _fee[product];
    }

    /// @notice Queued change for `product` (bps, eta); eta 0 = none.
    function pendingFee(bytes32 product) external view returns (uint16 bps, uint64 eta) {
        Pending memory p = _live(product);
        return (p.bps, p.eta);
    }

    /// @notice SWAP_STABLE for a pair of two stable tokens, else SWAP_STANDARD.
    function swapProduct(address tokenIn, address tokenOut) public view returns (bytes32) {
        return isStable[tokenIn] && isStable[tokenOut] ? SWAP_STABLE : SWAP_STANDARD;
    }

    /// @notice The swap fee that applies to `tokenIn -> tokenOut` right now.
    function swapFeeBps(address tokenIn, address tokenOut) external view returns (uint16) {
        return _fee[swapProduct(tokenIn, tokenOut)];
    }

    function products() external view returns (bytes32[] memory) {
        return _products;
    }

    function stables() external view returns (address[] memory) {
        return _stables;
    }

    // ================================================================== fees (owner)

    /// @notice Set `product` to `bps`. Lower or equal (known product): immediate. Higher, or a new product: queued for
    ///         `timelock`; replaces any earlier queued change of the same product (its eta restarts).
    /// @return eta 0 when applied now, else when the queued change can be applied.
    function setFee(bytes32 product, uint16 bps) external onlyOwner returns (uint64 eta) {
        if (product == bytes32(0)) revert ZeroProduct();
        if (bps > MAX_FEE_BPS) revert FeeAboveCap(bps);
        if (isProduct[product] && bps <= _fee[product]) {
            emit FeeSet(product, _fee[product], bps);
            _fee[product] = bps;
            // A queued increase stays queued (it was announced); the owner may cancel it separately.
            return 0;
        }
        if (!isProduct[product] && _products.length >= MAX_PRODUCTS) revert TooManyProducts();
        eta = uint64(block.timestamp) + timelock;
        _pending[product] = Pending(bps, eta, _zeroRound);
        emit FeeIncreaseQueued(product, _fee[product], bps, eta);
    }

    /// @notice Apply a queued change once due. Anyone may call (the change was public for the whole timelock).
    function applyFee(bytes32 product) external {
        Pending memory p = _live(product);
        if (p.eta == 0) revert NothingQueued();
        if (block.timestamp < p.eta) revert NotYetDue(p.eta);
        if (p.bps > MAX_FEE_BPS) revert FeeAboveCap(p.bps); // unreachable; defence in depth
        delete _pending[product];
        if (!isProduct[product]) _addProduct(product);
        emit FeeSet(product, _fee[product], p.bps);
        _fee[product] = p.bps;
    }

    /// @notice Cancel a queued change (owner or guardian: cancelling can only keep fees lower).
    function cancelFee(bytes32 product) external {
        if (msg.sender != owner && (msg.sender != guardian || guardian == address(0))) revert NotOwnerOrGuardian();
        Pending memory p = _live(product);
        if (p.eta == 0) revert NothingQueued();
        delete _pending[product];
        emit FeeChangeCancelled(product, p.bps, p.eta);
    }

    /// @notice Emergency: every product to 0 now, every queued increase cancelled. Owner or guardian.
    function zeroAll() external {
        if (msg.sender != owner && (msg.sender != guardian || guardian == address(0))) revert NotOwnerOrGuardian();
        uint256 n = _products.length;
        for (uint256 i = 0; i < n; ++i) {
            bytes32 pid = _products[i];
            Pending memory p = _live(pid);
            if (p.eta != 0) {
                delete _pending[pid];
                emit FeeChangeCancelled(pid, p.bps, p.eta);
            }
            if (_fee[pid] != 0) {
                emit FeeSet(pid, _fee[pid], 0);
                _fee[pid] = 0;
            }
        }
        ++_zeroRound; // also cancels queued first rates of products not listed yet
        emit AllFeesZeroed(msg.sender);
    }

    // ================================================================== timelock (owner)

    /// @notice Longer (or equal): immediate. Shorter: queued behind the current timelock.
    function setTimelock(uint64 delay) external onlyOwner returns (uint64 eta) {
        if (delay < MIN_TIMELOCK || delay > MAX_TIMELOCK) revert TimelockOutOfBounds(delay);
        if (delay >= timelock) {
            emit TimelockSet(timelock, delay);
            timelock = delay;
            return 0;
        }
        eta = uint64(block.timestamp) + timelock;
        pendingTimelock = delay;
        pendingTimelockEta = eta;
        emit TimelockDecreaseQueued(timelock, delay, eta);
    }

    function applyTimelock() external {
        uint64 eta = pendingTimelockEta;
        if (eta == 0) revert NothingQueued();
        if (block.timestamp < eta) revert NotYetDue(eta);
        uint64 delay = pendingTimelock;
        pendingTimelock = 0;
        pendingTimelockEta = 0;
        emit TimelockSet(timelock, delay);
        timelock = delay;
    }

    function cancelTimelock() external onlyOwner {
        if (pendingTimelockEta == 0) revert NothingQueued();
        emit TimelockDecreaseCancelled(pendingTimelock);
        pendingTimelock = 0;
        pendingTimelockEta = 0;
    }

    // ================================================================== stable set

    /// @notice Add a token to the stable set: immediate, no timelock. Pairs of two stable tokens are then charged the
    ///         SWAP_STABLE rate instead of SWAP_STANDARD, which lowers or raises their fee depending on how those two
    ///         rates are set (RT2-E02).
    /// @dev Reverts for the zero address (ZeroAddress), for a token already in the set (AlreadyStable) and when the set
    ///      holds MAX_STABLES tokens (TooManyStables). A token with a queued removal is still in the set, so this call
    ///      reverts for it and does NOT cancel that removal: use cancelStableRemoval. The eta reset below only clears
    ///      leftover state and has no effect in a successful call.
    function addStable(address token) external onlyOwner {
        if (stableRemovalEta[token] != 0) {
            stableRemovalEta[token] = 0;
            emit StableRemovalCancelled(token);
        }
        _addStable(token);
    }

    /// @notice Queue the removal of a stable token (raises fees for its pairs): behind the timelock.
    function queueStableRemoval(address token) external onlyOwner returns (uint64 eta) {
        if (!isStable[token]) revert NotStable(token);
        eta = uint64(block.timestamp) + timelock;
        stableRemovalEta[token] = eta;
        emit StableRemovalQueued(token, eta);
    }

    function cancelStableRemoval(address token) external {
        if (msg.sender != owner && (msg.sender != guardian || guardian == address(0))) revert NotOwnerOrGuardian();
        if (stableRemovalEta[token] == 0) revert NothingQueued();
        stableRemovalEta[token] = 0;
        emit StableRemovalCancelled(token);
    }

    /// @notice Apply a due removal. Anyone.
    function applyStableRemoval(address token) external {
        uint64 eta = stableRemovalEta[token];
        if (eta == 0) revert NothingQueued();
        if (block.timestamp < eta) revert NotYetDue(eta);
        stableRemovalEta[token] = 0;
        isStable[token] = false;
        uint256 n = _stables.length;
        for (uint256 i = 0; i < n; ++i) {
            if (_stables[i] == token) {
                _stables[i] = _stables[n - 1];
                _stables.pop();
                break;
            }
        }
        emit StableRemoved(token);
    }

    // ================================================================== roles

    function setGuardian(address g) external onlyOwner {
        guardian = g;
        emit GuardianSet(g);
    }

    function transferOwnership(address next) external onlyOwner {
        pendingOwner = next;
        emit OwnershipTransferStarted(owner, next);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner || msg.sender == address(0)) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ================================================================== internal

    function _live(bytes32 product) private view returns (Pending memory p) {
        p = _pending[product];
        if (p.round != _zeroRound) p = Pending(0, 0, 0);
    }

    function _addProduct(bytes32 product) private {
        if (product == bytes32(0)) revert ZeroProduct();
        if (isProduct[product]) return;
        if (_products.length >= MAX_PRODUCTS) revert TooManyProducts();
        isProduct[product] = true;
        _products.push(product);
        emit ProductAdded(product);
    }

    function _addStable(address token) private {
        if (token == address(0)) revert ZeroAddress();
        if (isStable[token]) revert AlreadyStable(token);
        if (_stables.length >= MAX_STABLES) revert TooManyStables();
        isStable[token] = true;
        _stables.push(token);
        emit StableAdded(token);
    }
}
