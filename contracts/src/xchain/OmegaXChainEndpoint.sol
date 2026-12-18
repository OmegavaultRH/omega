// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuard} from "../economics/lib/ReentrancyGuard.sol";
import {IOmegaFeeConfig} from "../economics/interfaces/IOmegaFeeConfig.sol";
import {IERC20Like} from "../economics/interfaces/IERC20Like.sol";
import {IFeeSink} from "../privacy/interfaces/IFeeSink.sol";
import {XChain} from "./XChain.sol";

/// @title OmegaXChainEndpoint — Omega's own cross-chain transfers: source escrow + destination settlement, verified by
///        canonical Arbitrum messaging (docs/adr/ADR-004-cross-chain.md, docs/xchain.md).
/// @notice One endpoint is deployed on each side of a route (Robinhood Chain 4663 ↔ Ethereum). The two endpoints are
///         each other's `peer`. A transfer (an "intent") works like this:
///
///           1. SOURCE  open()            The user escrows `amount` of an asset here and names what the recipient must
///                                        get on the other chain (`outputAsset`, `outputAmount`) and a fill deadline.
///                                        The Omega fee (governed OmegaFeeConfig product BRIDGE_XCHAIN, capped at 1 %
///                                        and at the rate the user signed) is computed now and escrowed with it.
///           2. DEST    fill()            Any independent relayer pays the recipient `outputAmount` from its OWN funds,
///                                        before the deadline. The destination records the fill (first fill wins) and
///                                        sends a FILLED message back through the chains' own messaging.
///           3. SOURCE  receiveMessage()  Only a message from the peer, delivered by the canonical messaging contracts,
///                                        is accepted. FILLED releases the escrow to the relayer's repayment address
///                                        and the fee to the Omega fee sink (→ FeeCollector → 40 / 50 / 10).
///         If nobody fills: after the deadline anyone calls cancelExpired() on the destination, which sends CANCELLED;
///         the source then refunds the depositor in full (fee included). If that message never arrives, anyone can
///         call refund() on the source once `fillDeadline + REFUND_GRACE` has passed (no proof needed).
///
///         What this contract never does:
///           - hold a reserve: the only funds here are user escrows waiting for a verified fill or a refund, plus fees
///             and failed payouts waiting to be pulled; there is no pool, no admin withdraw, no sweep, no upgrade;
///           - mint or issue tokens: the recipient gets the relayer's real asset on the destination;
///           - trust an Omega signer: a release needs a message from the peer endpoint through the rollup's own
///             messaging (ArbSys / Outbox on the way to Ethereum, retryable tickets on the way to Robinhood Chain).
///
///         Governance (owner = the Omega multisig, two-step; guardian = a separate emergency key):
///           - the peer is set once: proposed by the owner, active only after CONFIG_DELAY, then fixed forever
///             (a different verifier set means a new deployment); the guardian can cancel a proposed peer;
///           - per-asset limits (per-transfer cap and a 24 h token bucket: at most just under 2 × perWindow in any
///             24 h interval) bound the value at risk. Lowering is immediate (owner or guardian; zero disables an
///             asset); raising waits CONFIG_DELAY;
///           - pause stops NEW intake only. Fills, cancels, messages, refunds and claims always keep working.
/// @dev Transport-specific parts (who may deliver a message, how one is sent, what it costs) are implemented by
///      OmegaXChainEndpointL2 (child chain) and OmegaXChainEndpointL1 (parent chain). Native ETH is address(0).
abstract contract OmegaXChainEndpoint is ReentrancyGuard {
    // ------------------------------------------------------------------ constants
    bytes32 public constant FEE_PRODUCT = keccak256("BRIDGE_XCHAIN");
    /// Same 1 % ceiling as OmegaFeeConfig.MAX_FEE_BPS, enforced again here.
    uint16 public constant MAX_FEE_BPS = 100;
    uint256 internal constant BPS = 10_000;
    /// The proof-free refund waits at least this long after the fill deadline: longer than the slowest verified path
    /// (an L2→L1 message: ~6.4 days challenge period on 4663, plus time to execute it; an L1→L2 retryable: 7 days to
    /// redeem), so an honest relayer always has time to deliver its FILLED message first.
    uint64 public constant MIN_REFUND_GRACE = 8 days;
    uint64 public constant MAX_REFUND_GRACE = 30 days;
    uint64 public constant MIN_CONFIG_DELAY = 1 days;
    uint64 public constant MAX_CONFIG_DELAY = 14 days;
    /// A fill deadline must be between 5 minutes and 1 day after open().
    uint64 public constant MIN_FILL_WINDOW = 5 minutes;
    uint64 public constant MAX_FILL_WINDOW = 1 days;
    /// Intake capacity refills linearly over this window (token bucket). Note (RT3-X-02): a full bucket can be taken at
    /// once and refills completely within LIMIT_WINDOW, so the most that can be opened in any 24 h interval is just
    /// under 2 × perWindow (one full bucket plus one full refill). Size perWindow for that worst case.
    uint64 public constant LIMIT_WINDOW = 1 days;

    // ------------------------------------------------------------------ immutables
    IOmegaFeeConfig public immutable FEE_CONFIG;
    /// OmegaFeeSink (4663, → FeeCollector) or OmegaL1FeeForwarder (Ethereum). Fixed at deployment.
    address public immutable FEE_SINK;
    /// Chain id of the peer endpoint's chain (4663 for the Ethereum endpoint, 1 for the 4663 endpoint).
    uint256 public immutable PEER_CHAIN_ID;
    uint64 public immutable REFUND_GRACE;
    uint64 public immutable CONFIG_DELAY;

    // ------------------------------------------------------------------ types
    enum EscrowStatus {
        None,
        Open,
        Released,
        Refunded
    }

    enum FillStatus {
        None,
        Filled,
        Cancelled
    }

    struct Escrow {
        EscrowStatus status;
        address depositor;
        address asset;
        uint64 refundableAt;
        uint128 amount; // net, for the filler
        uint128 fee; // Omega fee, released to the fee sink only on a verified fill
    }

    struct Fill {
        FillStatus status;
        address filler;
        uint64 at;
        address repayTo;
    }

    struct Limits {
        uint128 perIntent; // 0 = asset not accepted
        uint128 perWindow;
    }

    struct PendingLimits {
        uint128 perIntent;
        uint128 perWindow;
        uint64 eta; // 0 = nothing queued
    }

    struct Bucket {
        uint128 used;
        uint64 updatedAt;
    }

    struct OpenParams {
        address inputAsset;
        uint256 amount; // gross: escrow + Omega fee
        address outputAsset;
        uint256 outputAmount;
        address recipient;
        uint64 fillDeadline;
        uint16 maxFeeBps; // the Omega fee rate the user was shown; open() reverts above it
        uint64 deadline; // open() reverts after this time
    }

    // ------------------------------------------------------------------ state
    address public owner;
    address public pendingOwner;
    address public guardian;
    bool public paused;

    /// The counterpart endpoint on PEER_CHAIN_ID. Write-once.
    address public peer;
    address public pendingPeer;
    uint64 public pendingPeerEta;

    mapping(address asset => Limits) public limits;
    mapping(address asset => PendingLimits) public pendingLimits;
    mapping(address asset => Bucket) public buckets;

    /// Source side.
    uint256 public intakeNonce;
    mapping(bytes32 intentId => Escrow) public escrows;
    /// Sum of open escrows (net + fee) per asset.
    mapping(address asset => uint256) public totalEscrowed;
    /// Released fees not yet flushed to FEE_SINK.
    mapping(address asset => uint256) public feesAccrued;
    /// Payouts whose push failed (a recipient that rejects the transfer); the account pulls them with claim().
    mapping(address account => mapping(address asset => uint256)) public owed;
    mapping(address asset => uint256) public totalOwed;

    /// Destination side.
    mapping(bytes32 intentId => Fill) public fills;

    /// Messaging.
    uint256 public outboundNonce;
    mapping(bytes32 messageId => bool) public executed;

    // ------------------------------------------------------------------ events
    event IntentOpened(bytes32 indexed intentId, address indexed depositor, uint256 indexed dstChainId, XChain.Intent intent);
    event IntentFilled(
        bytes32 indexed intentId, address indexed filler, address indexed recipient, address repayTo, address outputAsset, uint256 outputAmount
    );
    event IntentCancelled(bytes32 indexed intentId, address indexed caller);
    event IntentReleased(bytes32 indexed intentId, address indexed repayTo, address asset, uint256 amount, uint256 fee);
    event IntentRefunded(bytes32 indexed intentId, address indexed depositor, address asset, uint256 amount, bool viaMessage);
    event MessageSent(bytes32 indexed messageId, uint256 nonce, uint8 kind, bytes32 indexed intentId, address repayTo);
    event MessageExecuted(bytes32 indexed messageId, uint8 kind, bytes32 indexed intentId, bool applied);
    event MessageDuplicate(bytes32 indexed messageId);
    event Credited(address indexed account, address indexed asset, uint256 amount);
    event Claimed(address indexed account, address indexed asset, address to, uint256 amount);
    event FeesFlushed(address indexed asset, uint256 amount);
    event PeerProposed(address indexed peer, uint64 eta);
    event PeerCancelled(address indexed peer);
    event PeerSet(address indexed peer);
    event LimitsSet(address indexed asset, uint128 perIntent, uint128 perWindow);
    event LimitsQueued(address indexed asset, uint128 perIntent, uint128 perWindow, uint64 eta);
    event LimitsCancelled(address indexed asset);
    event Paused(address indexed by);
    event Unpaused(address indexed by);
    event GuardianSet(address indexed guardian);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    // ------------------------------------------------------------------ errors
    error ZeroAddress();
    error ZeroAmount();
    error InvalidConfig();
    error NotOwner();
    error NotPendingOwner();
    error NotOwnerOrGuardian();
    error IntakePaused();
    error NoPeer();
    error PeerAlreadySet();
    error NothingQueued();
    error NotYetDue(uint64 eta);
    error Expired(uint64 deadline);
    error BadFillDeadline(uint64 fillDeadline);
    error FeeAboveCeiling(uint16 bps);
    error FeeAboveSigned(uint16 currentBps, uint16 maxFeeBps);
    error AssetNotEnabled(address asset);
    error AboveIntentCap(uint256 amount, uint256 cap);
    error AboveWindowCap(uint256 amount, uint256 available);
    error BadLimits();
    error NativeValueMismatch(uint256 expected, uint256 value);
    error InexactTransfer(uint256 expected, uint256 received);
    error WrongDestination();
    error WrongSource();
    error FillDeadlinePassed(uint64 fillDeadline);
    error NotExpired(uint64 fillDeadline);
    error AlreadySettled(bytes32 intentId);
    error NotSettled(bytes32 intentId);
    error NotFromPeer();
    error NotRefundable(bytes32 intentId);
    error NothingOwed();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOwnerOrGuardian() {
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        _;
    }

    /// @notice Deployment parameters.
    /// @param owner the Omega multisig (configuration).
    /// @param guardian emergency key: may pause intake, lower limits, cancel queued changes. address(0) = none.
    /// @param feeConfig the governed fee table (product BRIDGE_XCHAIN).
    /// @param feeSink where released fees go (an ownerless OmegaFeeSink or the Ethereum fee forwarder).
    /// @param peerChainId chain id of the counterpart endpoint.
    /// @param initialPeer counterpart endpoint if already deployed (active at once: nobody has funds here yet), else 0.
    /// @param refundGrace wait after a fill deadline before the proof-free refund, within [8 d, 30 d].
    /// @param configDelay wait before a peer or a limit increase takes effect, within [1 d, 14 d].
    struct EndpointConfig {
        address owner;
        address guardian;
        IOmegaFeeConfig feeConfig;
        address feeSink;
        uint256 peerChainId;
        address initialPeer;
        uint64 refundGrace;
        uint64 configDelay;
    }

    /// @notice An initially accepted asset and its limits (applied at once: public at deployment, nothing at risk yet).
    struct AssetLimit {
        address asset;
        uint128 perIntent;
        uint128 perWindow;
    }

    constructor(EndpointConfig memory c, AssetLimit[] memory initial) {
        if (c.owner == address(0)) revert ZeroAddress();
        if (address(c.feeConfig).code.length == 0 || c.feeSink.code.length == 0) revert InvalidConfig();
        if (c.peerChainId == 0 || c.peerChainId == block.chainid) revert InvalidConfig();
        if (c.refundGrace < MIN_REFUND_GRACE || c.refundGrace > MAX_REFUND_GRACE) revert InvalidConfig();
        if (c.configDelay < MIN_CONFIG_DELAY || c.configDelay > MAX_CONFIG_DELAY) revert InvalidConfig();
        owner = c.owner;
        guardian = c.guardian;
        FEE_CONFIG = c.feeConfig;
        FEE_SINK = c.feeSink;
        PEER_CHAIN_ID = c.peerChainId;
        REFUND_GRACE = c.refundGrace;
        CONFIG_DELAY = c.configDelay;
        emit OwnershipTransferred(address(0), c.owner);
        if (c.guardian != address(0)) emit GuardianSet(c.guardian);
        if (c.initialPeer != address(0)) {
            peer = c.initialPeer;
            emit PeerSet(c.initialPeer);
        }
        for (uint256 i = 0; i < initial.length; ++i) {
            _checkLimits(initial[i].perIntent, initial[i].perWindow);
            _setLimits(initial[i].asset, initial[i].perIntent, initial[i].perWindow);
        }
    }

    // =================================================================== source: intake

    /// @notice Escrow `p.amount` of `p.inputAsset` for a transfer to `p.recipient` on the peer chain. Native ETH: send
    ///         it as msg.value. ERC-20: approve exactly `p.amount` first (tokens that skim on transfer are refused).
    function open(OpenParams calldata p) external payable nonReentrant returns (bytes32 id) {
        if (paused) revert IntakePaused();
        address pr = peer;
        if (pr == address(0)) revert NoPeer();
        if (block.timestamp > p.deadline) revert Expired(p.deadline);
        if (p.recipient == address(0)) revert ZeroAddress();
        if (p.amount == 0 || p.outputAmount == 0) revert ZeroAmount();
        if (p.fillDeadline < block.timestamp + MIN_FILL_WINDOW || p.fillDeadline > block.timestamp + MAX_FILL_WINDOW) {
            revert BadFillDeadline(p.fillDeadline);
        }
        uint16 bps = FEE_CONFIG.feeBps(FEE_PRODUCT);
        if (bps > MAX_FEE_BPS) revert FeeAboveCeiling(bps);
        if (bps > p.maxFeeBps) revert FeeAboveSigned(bps, p.maxFeeBps);
        _consume(p.inputAsset, p.amount);
        _pullExact(p.inputAsset, p.amount);
        uint256 fee = p.amount * bps / BPS;
        XChain.Intent memory it = XChain.Intent({
            srcChainId: block.chainid,
            srcEndpoint: address(this),
            dstChainId: PEER_CHAIN_ID,
            dstEndpoint: pr,
            nonce: ++intakeNonce,
            depositor: msg.sender,
            inputAsset: p.inputAsset,
            inputAmount: p.amount - fee,
            feeAmount: fee,
            outputAsset: p.outputAsset,
            outputAmount: p.outputAmount,
            recipient: p.recipient,
            fillDeadline: p.fillDeadline
        });
        id = XChain.intentId(it);
        // amount ≤ perIntent (uint128), so both halves fit.
        escrows[id] = Escrow({
            status: EscrowStatus.Open,
            depositor: msg.sender,
            asset: p.inputAsset,
            refundableAt: p.fillDeadline + REFUND_GRACE,
            amount: uint128(p.amount - fee),
            fee: uint128(fee)
        });
        totalEscrowed[p.inputAsset] += p.amount;
        emit IntentOpened(id, msg.sender, PEER_CHAIN_ID, it);
    }

    /// @notice Proof-free refund after `fillDeadline + REFUND_GRACE`: the full amount (fee included) goes back to the
    ///         depositor. Anyone may call. A FILLED message that arrives later finds the escrow refunded and pays
    ///         nothing: relayers must deliver their message within the grace period (ADR-004 §5).
    function refund(bytes32 intentId) external nonReentrant {
        Escrow storage e = escrows[intentId];
        if (e.status != EscrowStatus.Open || block.timestamp < e.refundableAt) revert NotRefundable(intentId);
        _refund(intentId, e, false);
    }

    // =================================================================== destination: settlement

    /// @notice Fill `it` from your own funds: the recipient gets exactly `outputAmount` of `outputAsset` now; the
    ///         source repays `repayTo` (escrowed amount, in the input asset) once the FILLED message is verified there.
    ///         msg.value = (native output ? outputAmount : 0) + messageValue(transport).
    /// @param transport messaging parameters of this endpoint's transport (see messageValue).
    function fill(XChain.Intent calldata it, address repayTo, bytes calldata transport)
        external
        payable
        nonReentrant
        returns (bytes32 id)
    {
        address pr = _checkRoute(it);
        if (block.timestamp > it.fillDeadline) revert FillDeadlinePassed(it.fillDeadline);
        if (repayTo == address(0) || it.recipient == address(0)) revert ZeroAddress();
        id = XChain.intentId(it);
        if (fills[id].status != FillStatus.None) revert AlreadySettled(id);
        fills[id] = Fill({status: FillStatus.Filled, filler: msg.sender, at: uint64(block.timestamp), repayTo: repayTo});
        uint256 mv = _messageValue(transport);
        if (it.outputAsset == address(0)) {
            if (msg.value != it.outputAmount + mv) revert NativeValueMismatch(it.outputAmount + mv, msg.value);
            (bool ok,) = it.recipient.call{value: it.outputAmount}("");
            if (!ok) revert TransferFailed();
        } else {
            if (msg.value != mv) revert NativeValueMismatch(mv, msg.value);
            uint256 b = IERC20Like(it.outputAsset).balanceOf(it.recipient);
            _safeTransferFrom(it.outputAsset, msg.sender, it.recipient, it.outputAmount);
            uint256 got = IERC20Like(it.outputAsset).balanceOf(it.recipient) - b;
            if (got != it.outputAmount) revert InexactTransfer(it.outputAmount, got);
        }
        _sendMessage(pr, XChain.MSG_FILLED, id, repayTo, transport, mv);
        emit IntentFilled(id, msg.sender, it.recipient, repayTo, it.outputAsset, it.outputAmount);
    }

    /// @notice After the fill deadline, close an unfilled intent here (no fill can happen any more) and send CANCELLED
    ///         to the source, which refunds the depositor in full. Anyone may call. msg.value = messageValue(transport).
    function cancelExpired(XChain.Intent calldata it, bytes calldata transport)
        external
        payable
        nonReentrant
        returns (bytes32 id)
    {
        address pr = _checkRoute(it);
        if (block.timestamp <= it.fillDeadline) revert NotExpired(it.fillDeadline);
        id = XChain.intentId(it);
        if (fills[id].status != FillStatus.None) revert AlreadySettled(id);
        fills[id] = Fill({status: FillStatus.Cancelled, filler: address(0), at: uint64(block.timestamp), repayTo: address(0)});
        uint256 mv = _messageValue(transport);
        if (msg.value != mv) revert NativeValueMismatch(mv, msg.value);
        _sendMessage(pr, XChain.MSG_CANCELLED, id, address(0), transport, mv);
        emit IntentCancelled(id, msg.sender);
    }

    /// @notice Send this endpoint's recorded outcome for `intentId` to the source again: FILLED (with the recorded
    ///         repayTo) or CANCELLED. For when the first message can no longer arrive, e.g. an Ethereum → Robinhood
    ///         Chain retryable that expired unredeemed or was cancelled by its beneficiary (the caller of fill /
    ///         cancelExpired, who may be a griefer: RT3-X-01). Safe to repeat: the destination outcome is fixed (fill
    ///         and cancel are exclusive), and the source applies a message only while the escrow is open, so a repeat
    ///         never pays twice. Anyone may call. msg.value = messageValue(transport).
    function resendMessage(bytes32 intentId, bytes calldata transport) external payable nonReentrant {
        Fill memory f = fills[intentId];
        if (f.status == FillStatus.None) revert NotSettled(intentId);
        uint256 mv = _messageValue(transport);
        if (msg.value != mv) revert NativeValueMismatch(mv, msg.value);
        // A fill / cancel exists only once the peer was set, and the peer is write-once.
        _sendMessage(peer, f.status == FillStatus.Filled ? XChain.MSG_FILLED : XChain.MSG_CANCELLED, intentId, f.repayTo, transport, mv);
    }

    // =================================================================== messages

    /// @notice Entry point for the peer's messages, delivered by the canonical messaging contracts only. A message
    ///         is executed at most once; a duplicate is a no-op. A message about an escrow that is no longer open
    ///         (already released or refunded) changes nothing.
    function receiveMessage(uint256 srcNonce, bytes calldata payload) external nonReentrant {
        address pr = peer;
        if (pr == address(0) || !_fromPeer(pr)) revert NotFromPeer();
        bytes32 mid = XChain.messageId(PEER_CHAIN_ID, pr, block.chainid, address(this), srcNonce, keccak256(payload));
        if (executed[mid]) {
            emit MessageDuplicate(mid);
            return;
        }
        executed[mid] = true;
        (uint8 kind, bytes32 intentId, address repayTo) = abi.decode(payload, (uint8, bytes32, address));
        Escrow storage e = escrows[intentId];
        bool applied;
        if (e.status == EscrowStatus.Open) {
            if (kind == XChain.MSG_FILLED && repayTo != address(0)) {
                _release(intentId, e, repayTo);
                applied = true;
            } else if (kind == XChain.MSG_CANCELLED) {
                _refund(intentId, e, true);
                applied = true;
            }
        }
        emit MessageExecuted(mid, kind, intentId, applied);
    }

    // =================================================================== pull payments and fees

    /// @notice Take a payout whose push failed, to `to` (e.g. a contract that cannot receive ETH names an EOA).
    function claim(address asset, address to) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 a = owed[msg.sender][asset];
        if (a == 0) revert NothingOwed();
        owed[msg.sender][asset] = 0;
        totalOwed[asset] -= a;
        if (!_push(asset, to, a)) revert TransferFailed();
        emit Claimed(msg.sender, asset, to, a);
    }

    /// @notice Send every released fee in `asset` to FEE_SINK (→ FeeCollector). Anyone may call.
    function flushFees(address asset) external nonReentrant {
        uint256 a = feesAccrued[asset];
        if (a == 0) revert ZeroAmount();
        feesAccrued[asset] = 0;
        if (asset == address(0)) {
            IFeeSink(FEE_SINK).receivePoolFees{value: a}(address(0), a);
        } else {
            _safeTransfer(asset, FEE_SINK, a);
            IFeeSink(FEE_SINK).receivePoolFees(asset, a);
        }
        emit FeesFlushed(asset, a);
    }

    // =================================================================== views

    /// @notice ETH a fill / cancel must add for the message back to the source (see the transport contract).
    function messageValue(bytes calldata transport) external view returns (uint256) {
        return _messageValue(transport);
    }

    /// @notice Omega fee on `amount` at the current governed rate (display; open() re-checks against maxFeeBps).
    function quoteFee(uint256 amount) external view returns (uint256 fee, uint16 bps, uint256 net) {
        bps = FEE_CONFIG.feeBps(FEE_PRODUCT);
        if (bps > MAX_FEE_BPS) bps = MAX_FEE_BPS;
        fee = amount * bps / BPS;
        net = amount - fee;
    }

    /// @notice Intake still available now for `asset` (min of the per-transfer cap and the rolling window).
    function availableIntake(address asset) external view returns (uint256 perIntent, uint256 window) {
        Limits memory l = limits[asset];
        uint256 used = _usedNow(asset, l.perWindow);
        return (l.perIntent, used >= l.perWindow ? 0 : l.perWindow - used);
    }

    function intentIdOf(XChain.Intent calldata it) external pure returns (bytes32) {
        return XChain.intentId(it);
    }

    // =================================================================== governance

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    function setGuardian(address g) external onlyOwner {
        guardian = g;
        emit GuardianSet(g);
    }

    /// @notice Stop new intake. Everything that settles or returns funds keeps working.
    function pause() external onlyOwnerOrGuardian {
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    /// @notice Propose the counterpart endpoint. It becomes active CONFIG_DELAY later, then can never change.
    function proposePeer(address p) external onlyOwner {
        if (peer != address(0)) revert PeerAlreadySet();
        if (p == address(0)) revert ZeroAddress();
        uint64 eta = uint64(block.timestamp) + CONFIG_DELAY;
        pendingPeer = p;
        pendingPeerEta = eta;
        emit PeerProposed(p, eta);
    }

    function cancelPeer() external onlyOwnerOrGuardian {
        address p = pendingPeer;
        if (p == address(0)) revert NothingQueued();
        pendingPeer = address(0);
        pendingPeerEta = 0;
        emit PeerCancelled(p);
    }

    /// @notice Anyone may activate a proposed peer once it is due.
    function activatePeer() external {
        address p = pendingPeer;
        if (p == address(0)) revert NothingQueued();
        if (peer != address(0)) revert PeerAlreadySet();
        if (block.timestamp < pendingPeerEta) revert NotYetDue(pendingPeerEta);
        peer = p;
        pendingPeer = address(0);
        pendingPeerEta = 0;
        emit PeerSet(p);
    }

    /// @notice Set the limits of `asset`. A decrease of both values applies at once (owner or guardian) and cancels a
    ///         queued increase; anything else is queued for CONFIG_DELAY (owner only). Zero / zero disables the asset.
    function setLimits(address asset, uint128 perIntent, uint128 perWindow) external onlyOwnerOrGuardian {
        _checkLimits(perIntent, perWindow);
        Limits memory cur = limits[asset];
        if (perIntent <= cur.perIntent && perWindow <= cur.perWindow) {
            if (pendingLimits[asset].eta != 0) {
                delete pendingLimits[asset];
                emit LimitsCancelled(asset);
            }
            _setLimits(asset, perIntent, perWindow);
            return;
        }
        if (msg.sender != owner) revert NotOwner();
        uint64 eta = uint64(block.timestamp) + CONFIG_DELAY;
        pendingLimits[asset] = PendingLimits({perIntent: perIntent, perWindow: perWindow, eta: eta});
        emit LimitsQueued(asset, perIntent, perWindow, eta);
    }

    /// @notice Anyone may apply a queued limit change once it is due.
    function applyLimits(address asset) external {
        PendingLimits memory q = pendingLimits[asset];
        if (q.eta == 0) revert NothingQueued();
        if (block.timestamp < q.eta) revert NotYetDue(q.eta);
        delete pendingLimits[asset];
        _setLimits(asset, q.perIntent, q.perWindow);
    }

    function cancelLimits(address asset) external onlyOwnerOrGuardian {
        if (pendingLimits[asset].eta == 0) revert NothingQueued();
        delete pendingLimits[asset];
        emit LimitsCancelled(asset);
    }

    // =================================================================== internals

    /// @dev The intent belongs to this route: destination = this endpoint on this chain, source = the active peer.
    function _checkRoute(XChain.Intent calldata it) internal view returns (address pr) {
        pr = peer;
        if (it.dstChainId != block.chainid || it.dstEndpoint != address(this)) revert WrongDestination();
        if (pr == address(0) || it.srcChainId != PEER_CHAIN_ID || it.srcEndpoint != pr) revert WrongSource();
    }

    function _sendMessage(address pr, uint8 kind, bytes32 intentId, address repayTo, bytes calldata transport, uint256 mv)
        internal
    {
        uint256 n = ++outboundNonce;
        bytes memory payload = abi.encode(kind, intentId, repayTo);
        bytes32 mid = XChain.messageId(block.chainid, address(this), PEER_CHAIN_ID, pr, n, keccak256(payload));
        _dispatch(pr, abi.encodeCall(this.receiveMessage, (n, payload)), transport, mv);
        emit MessageSent(mid, n, kind, intentId, repayTo);
    }

    function _release(bytes32 intentId, Escrow storage e, address repayTo) internal {
        e.status = EscrowStatus.Released;
        address asset = e.asset;
        uint256 amount = e.amount;
        uint256 fee = e.fee;
        totalEscrowed[asset] -= amount + fee;
        feesAccrued[asset] += fee;
        _payOrCredit(asset, repayTo, amount);
        emit IntentReleased(intentId, repayTo, asset, amount, fee);
    }

    function _refund(bytes32 intentId, Escrow storage e, bool viaMessage) internal {
        e.status = EscrowStatus.Refunded;
        address asset = e.asset;
        uint256 total = uint256(e.amount) + e.fee;
        totalEscrowed[asset] -= total;
        _payOrCredit(asset, e.depositor, total);
        emit IntentRefunded(intentId, e.depositor, asset, total, viaMessage);
    }

    /// @dev Never reverts: a recipient that refuses the payout gets it as a claimable credit instead, so a message
    ///      (or a refund) can never be blocked by the account it pays.
    function _payOrCredit(address asset, address to, uint256 amount) internal {
        if (amount == 0) return;
        if (_push(asset, to, amount)) return;
        owed[to][asset] += amount;
        totalOwed[asset] += amount;
        emit Credited(to, asset, amount);
    }

    function _push(address asset, address to, uint256 amount) internal returns (bool ok) {
        if (asset == address(0)) {
            (ok,) = to.call{value: amount}("");
            return ok;
        }
        if (asset.code.length == 0) return false;
        bytes memory ret;
        (ok, ret) = asset.call(abi.encodeCall(IERC20Like.transfer, (to, amount)));
        return ok && (ret.length == 0 || (ret.length == 32 && abi.decode(ret, (uint256)) == 1));
    }

    /// @dev Native: msg.value must be exactly `amount`. ERC-20: exactly `amount` must arrive.
    function _pullExact(address asset, uint256 amount) internal {
        if (asset == address(0)) {
            if (msg.value != amount) revert NativeValueMismatch(amount, msg.value);
            return;
        }
        if (msg.value != 0) revert NativeValueMismatch(0, msg.value);
        uint256 b = IERC20Like(asset).balanceOf(address(this));
        _safeTransferFrom(asset, msg.sender, address(this), amount);
        uint256 got = IERC20Like(asset).balanceOf(address(this)) - b;
        if (got != amount) revert InexactTransfer(amount, got);
    }

    function _safeTransferFrom(address token, address from, address to, uint256 amount) internal {
        if (token.code.length == 0) revert TransferFailed();
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Like.transferFrom, (from, to, amount)));
        if (!ok || (ret.length != 0 && (ret.length != 32 || abi.decode(ret, (uint256)) != 1))) revert TransferFailed();
    }

    function _safeTransfer(address token, address to, uint256 amount) internal {
        if (!_push(token, to, amount)) revert TransferFailed();
    }

    /// @dev Token bucket: capacity `perWindow`, refilled linearly over LIMIT_WINDOW.
    function _usedNow(address asset, uint256 cap) internal view returns (uint256) {
        Bucket memory b = buckets[asset];
        uint256 refill = (block.timestamp - b.updatedAt) * cap / LIMIT_WINDOW;
        return refill >= b.used ? 0 : b.used - refill;
    }

    function _consume(address asset, uint256 amount) internal {
        Limits memory l = limits[asset];
        if (l.perIntent == 0) revert AssetNotEnabled(asset);
        if (amount > l.perIntent) revert AboveIntentCap(amount, l.perIntent);
        uint256 used = _usedNow(asset, l.perWindow);
        uint256 avail = used >= l.perWindow ? 0 : l.perWindow - used;
        if (amount > avail) revert AboveWindowCap(amount, avail);
        buckets[asset] = Bucket({used: uint128(used + amount), updatedAt: uint64(block.timestamp)});
    }

    function _checkLimits(uint128 perIntent, uint128 perWindow) internal pure {
        if (perIntent > perWindow) revert BadLimits();
    }

    function _setLimits(address asset, uint128 perIntent, uint128 perWindow) internal {
        // Carry the bucket over at the new capacity so a change never resets the window.
        Bucket memory b = buckets[asset];
        uint256 used = _usedNow(asset, limits[asset].perWindow);
        if (b.updatedAt != 0 || used != 0) buckets[asset] = Bucket({used: uint128(used), updatedAt: uint64(block.timestamp)});
        limits[asset] = Limits({perIntent: perIntent, perWindow: perWindow});
        emit LimitsSet(asset, perIntent, perWindow);
    }

    // ------------------------------------------------------------------ transport (implemented per chain side)

    /// @dev True when the current call is a message from `peer_` delivered by the canonical messaging contracts.
    function _fromPeer(address peer_) internal view virtual returns (bool);

    /// @dev ETH needed to send one message with `transport`; reverts on malformed parameters.
    function _messageValue(bytes calldata transport) internal view virtual returns (uint256);

    /// @dev Send `data` (a receiveMessage call) to `peer_` on PEER_CHAIN_ID, spending exactly `value`.
    function _dispatch(address peer_, bytes memory data, bytes calldata transport, uint256 value) internal virtual;
}
