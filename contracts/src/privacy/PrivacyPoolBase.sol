// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// =====================================================================================================
//  Follows the public design of 0xbow Privacy Pools v1. Proofs are PLONK over the public Hermez Powers of Tau:
//  no circuit-specific setup and no setup secret (contracts/circuits/scripts/build.sh rebuilds the verifiers).
// =====================================================================================================

import {IFeeSink} from "./interfaces/IFeeSink.sol";
import {IShieldedAction} from "./interfaces/IShieldedAction.sol";
import {IPoseidon1, IPoseidon2, IPoseidon3} from "./interfaces/IPoseidon.sol";
import {IOmegaFeeConfig} from "../economics/interfaces/IOmegaFeeConfig.sol";

/// @title PrivacyPoolBase
/// @notice Single-asset shielded pool core: Poseidon incremental Merkle tree of note commitments, nullifier set,
///         association-set (ASP) root, depositor ragequit and aggregate fee accounting.
/// @dev Security properties enforced here (proof verification is done by the concrete pool):
///      - no owner / admin: nothing can move principal except a valid withdrawal or the depositor's ragequit;
///      - the ASP postman can only publish an association-set root (it can delay withdrawals, never take funds;
///        ragequit stays available to the original depositor regardless of the ASP);
///      - `totalNoteValue` equals the sum of values of all unspent notes; balance >= totalNoteValue + accruedFees.
///      Red-team B-015 changes (docs/security/redteam-privacy.md, "B-015 resolution"):
///      - RT-08: root history is 1,024 roots with an O(1) lookup, and every deposit must be >= MIN_DEPOSIT
///        (immutable, set at construction), so evicting a pending proof's root needs 1,024 funded inserts;
///      - RT-10: deposits stop at DEPOSIT_CAPACITY = 2^20 - 2^18 leaves. The last 2^18 leaves are reserved for
///        change notes, and a full withdrawal may skip its change note (circuit revision 1, `skipChange`), so
///        full withdrawals and ragequit keep working forever, even when the tree is completely full;
///      - RT-03: ragequit rejects values above MAX_VALUE explicitly.
///      Shielded actions (docs/privacy/shielded-actions.md): `Withdrawal.data` is bound into the proof's public
///      `context` (CONTEXT_DOMAIN V1 hashes keccak256(data)). With empty data the pool pays `recipient` as before.
///      With non-empty data `recipient` must be a contract implementing IShieldedAction: the pool pays it and then
///      calls `onShieldedWithdraw(ASSET, amount, data)` in the same transaction, after every state write and every
///      other transfer. If that call reverts or returns the wrong magic value, the whole withdrawal reverts and the
///      note stays unspent. During the callback only `deposit` may re-enter this pool (lock state ACTION_CALLBACK),
///      so an adapter can re-deposit into the same pool; withdraw, ragequit and flushFees stay locked.
///      Governed deposit fee (docs/economics/fees.md): a pool built with a non-zero `FEE_CONFIG` reads its deposit fee
///      LIVE from that OmegaFeeConfig (product POOL_DEPOSIT) on every deposit, clamped to MAX_FEE_BPS (1 %) here as
///      well. The config can only raise a fee after its public timelock (48 h default) and can lower it at once, so
///      Omega can adjust the fee of existing pools without redeploying them. If the config call fails, the fee is 0
///      (fail-open toward the depositor: a broken config can never block deposits or overcharge). Withdrawals and
///      ragequit never read the config. With `FEE_CONFIG == 0` the pool keeps its immutable VETTING_FEE_BPS, as before.
///      Trade-off (vs. fixing the fee at creation): live read means a deposit signed now pays the rate in force when it
///      lands, which can differ from the rate shown only if an increase was announced >= the timelock earlier (the app
///      shows scheduled increases); in exchange every pool follows the governed rate and its 1 % cap.
abstract contract PrivacyPoolBase {
    // ------------------------------------------------------------------ constants
    /// BN254 scalar field order r (same `r` as the generated snarkjs verifiers). Red team RT-01: an earlier,
    /// mistyped constant made scope/label/context differ from `keccak mod r` and accepted values in [r, M).
    uint256 public constant SNARK_SCALAR_FIELD =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint32 public constant TREE_DEPTH = 20;
    /// Red team RT-08: was 64 (ring buffer, linear scan). Roots now map to their insert sequence number, so the
    /// lookup is O(1) and the history can be long without making withdrawals more expensive.
    uint64 public constant ROOT_HISTORY_SIZE = 1024;
    /// Red team RT-10: leaves reserved for change notes. Deposits stop at DEPOSIT_CAPACITY.
    uint32 public constant CHANGE_LEAF_RESERVE = uint32(1) << 18;
    uint32 public constant DEPOSIT_CAPACITY = (uint32(1) << TREE_DEPTH) - CHANGE_LEAF_RESERVE;
    /// `leafIndex` emitted by `Withdrawn` when the withdrawal inserted no change note (`newCommitment == 0`).
    uint32 public constant NO_LEAF = type(uint32).max;
    uint256 public constant MAX_FEE_BPS = 100; // 1 %
    uint256 public constant MAX_VALUE = type(uint128).max; // circuit range-checks values to 128 bits
    address public constant NATIVE = address(0);
    /// OmegaFeeConfig product id read by governed pools.
    bytes32 public constant POOL_DEPOSIT_PRODUCT = keccak256("POOL_DEPOSIT");
    /// V1 (shielded actions): the context also commits to keccak256(Withdrawal.data). V0 proofs no longer verify.
    bytes32 public constant CONTEXT_DOMAIN = keccak256("OMEGA_PRIVACY_POOL_WITHDRAW_V1");
    /// Upper bound on `Withdrawal.data` (calldata griefing / relayer DoS bound; every adapter needs far less).
    uint256 public constant MAX_ACTION_DATA = 1024;

    // ------------------------------------------------------------------ immutables
    address public immutable ASSET;
    uint256 public immutable SCOPE;
    uint256 public immutable VETTING_FEE_BPS;
    /// Red team RT-08 / RT-10: smallest accepted deposit (gross, before the vetting fee). Immutable.
    uint256 public immutable MIN_DEPOSIT;
    IFeeSink public immutable FEE_SINK;
    /// Governed fee table (OmegaFeeConfig), or address(0) for the immutable VETTING_FEE_BPS.
    IOmegaFeeConfig public immutable FEE_CONFIG;
    address public immutable ASP_POSTMAN;
    IPoseidon1 internal immutable H1;
    IPoseidon2 internal immutable H2;
    IPoseidon3 internal immutable H3;

    // ------------------------------------------------------------------ tree state
    uint256[TREE_DEPTH + 1] public zeros;
    uint256[TREE_DEPTH] public filledSubtrees;
    /// root => 1-based sequence number of the insert that produced it (the empty-tree root is 1).
    mapping(uint256 root => uint64 seq) public rootSeq;
    uint256 public currentRoot;
    uint64 public rootCount; // sequence number of `currentRoot`
    uint32 public nextLeafIndex;

    // ------------------------------------------------------------------ pool state
    uint256 public aspRoot;
    uint256 public depositNonce;
    mapping(uint256 label => address depositor) public depositors;
    mapping(uint256 precommitment => bool) public usedPrecommitments;
    mapping(uint256 commitment => bool) public knownCommitments;
    mapping(uint256 nullifierHash => bool) public spentNullifiers;
    uint256 public totalNoteValue;
    uint256 public accruedFees;
    /// 1 = unlocked, 2 = locked, 3 = inside a shielded-action callback (only `deposit` may enter).
    uint256 private _lock = 1;
    uint256 private constant ACTION_CALLBACK = 3;

    struct Withdrawal {
        address processor; // must be msg.sender (self or relayer)
        address recipient;
        address feeRecipient;
        uint256 relayFee; // absolute amount taken from withdrawnValue
        bytes data; // empty: plain withdrawal. Non-empty: shielded action, `recipient` is an IShieldedAction adapter
    }


    // ------------------------------------------------------------------ events (no secrets, no note links beyond what the chain already shows)
    event Deposited(
        address indexed depositor, uint256 commitment, uint256 label, uint256 value, uint256 precommitment, uint32 leafIndex, uint256 root
    );
    event Withdrawn(
        address indexed processor,
        address indexed recipient,
        uint256 withdrawnValue,
        uint256 relayFee,
        uint256 nullifierHash,
        uint256 newCommitment,
        uint32 leafIndex,
        uint256 root
    );
    /// Emitted after a successful shielded-action callback (the Withdrawn event names the adapter as recipient).
    event ShieldedActionExecuted(address indexed adapter, uint256 amount, bytes32 dataHash);
    event Ragequit(address indexed depositor, uint256 label, uint256 commitment, uint256 value, uint256 nullifierHash);
    event AspRootUpdated(uint256 root, bytes32 metadata);
    event FeesFlushed(uint256 amount);
    /// Emitted once, by the deposit that fills DEPOSIT_CAPACITY. Withdrawals and ragequit continue.
    event DepositsClosed(uint32 leafCount);

    // ------------------------------------------------------------------ errors
    error Reentrancy();
    error WrongAsset();
    error InvalidValue();
    error InvalidPrecommitment();
    error PrecommitmentReused();
    error FeeOnTransferNotSupported();
    error UnexpectedNativeValue();
    error NotProcessor();
    error ContextMismatch();
    error UnknownStateRoot();
    error UnknownAspRoot();
    error NullifierSpent();
    error CommitmentCollision();
    error FeeExceedsValue();
    error InvalidRecipient();
    error InvalidProof();
    error InvalidPublicSignal();
    error NotDepositor();
    error UnknownCommitment();
    error NotPostman();
    error InvalidRoot();
    error TreeFull();
    error TransferFailed();
    error InvalidConfig();
    error NothingToFlush();
    error BelowMinimumDeposit();
    error DepositCapacityReached();
    error ActionDataTooLong();
    error ShieldedActionFailed();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    /// Same as nonReentrant, except that a shielded-action adapter may deposit from inside its callback. The
    /// withdrawal that triggered the callback has finished all its state writes and transfers by then.
    modifier nonReentrantDeposit() {
        uint256 prev = _lock;
        if (prev != 1 && prev != ACTION_CALLBACK) revert Reentrancy();
        _lock = 2;
        _;
        _lock = prev;
    }

    constructor(
        address asset,
        uint256 vettingFeeBps,
        IFeeSink feeSink,
        address aspPostman,
        uint256 minDeposit,
        IPoseidon1 h1,
        IPoseidon2 h2,
        IPoseidon3 h3,
        address feeConfig
    ) {
        if (minDeposit == 0 || minDeposit > MAX_VALUE) revert InvalidConfig();
        if (vettingFeeBps > MAX_FEE_BPS) revert InvalidConfig();
        if (vettingFeeBps > 0 && address(feeSink) == address(0)) revert InvalidConfig();
        // Governed pools take their fee only from the config and need a sink with code to receive it.
        if (feeConfig != address(0)) {
            if (vettingFeeBps != 0 || feeConfig.code.length == 0 || address(feeSink).code.length == 0) {
                revert InvalidConfig();
            }
        }
        if (aspPostman == address(0)) revert InvalidConfig();
        if (asset != NATIVE && asset.code.length == 0) revert InvalidConfig();
        if (address(h1).code.length == 0 || address(h2).code.length == 0 || address(h3).code.length == 0) {
            revert InvalidConfig();
        }
        ASSET = asset;
        VETTING_FEE_BPS = vettingFeeBps;
        MIN_DEPOSIT = minDeposit;
        FEE_SINK = feeSink;
        FEE_CONFIG = IOmegaFeeConfig(feeConfig);
        ASP_POSTMAN = aspPostman;
        H1 = h1;
        H2 = h2;
        H3 = h3;
        SCOPE = uint256(keccak256(abi.encodePacked(address(this), block.chainid, asset))) % SNARK_SCALAR_FIELD;

        uint256 z = 0;
        for (uint256 i = 0; i < TREE_DEPTH; i++) {
            zeros[i] = z;
            filledSubtrees[i] = z;
            z = h2.poseidon([z, z]);
        }
        zeros[TREE_DEPTH] = z;
        currentRoot = z;
        rootCount = 1;
        rootSeq[z] = 1;
    }

    // ================================================================== deposits

    /// @notice Deposit `value` of `asset`. The note value committed is `value - fee`; label and commitment are
    ///         computed on-chain (0xbow-style), so the client only supplies Poseidon(nullifier, secret[, authKeyHash]).
    function deposit(address asset, uint256 value, uint256 precommitment)
        external
        payable
        nonReentrantDeposit
        returns (uint256 commitment)
    {
        if (asset != ASSET) revert WrongAsset();
        if (value == 0 || value > MAX_VALUE) revert InvalidValue();
        if (value < MIN_DEPOSIT) revert BelowMinimumDeposit();
        if (nextLeafIndex >= DEPOSIT_CAPACITY) revert DepositCapacityReached();
        if (precommitment == 0 || precommitment >= SNARK_SCALAR_FIELD) revert InvalidPrecommitment();
        if (usedPrecommitments[precommitment]) revert PrecommitmentReused();
        usedPrecommitments[precommitment] = true;

        _pull(value);

        uint256 fee = (value * depositFeeBps()) / 10_000;
        uint256 noteValue = value - fee;
        if (noteValue == 0) revert InvalidValue();
        accruedFees += fee;

        uint256 label = uint256(keccak256(abi.encodePacked(SCOPE, ++depositNonce))) % SNARK_SCALAR_FIELD;
        depositors[label] = msg.sender;
        commitment = H3.poseidon([noteValue, label, precommitment]);
        if (knownCommitments[commitment]) revert CommitmentCollision();
        (uint32 idx, uint256 root) = _insert(commitment);
        totalNoteValue += noteValue;
        emit Deposited(msg.sender, commitment, label, noteValue, precommitment, idx, root);
        if (idx + 1 == DEPOSIT_CAPACITY) emit DepositsClosed(idx + 1);
    }

    /// @notice Deposit fee in bps applied right now: the governed POOL_DEPOSIT rate (clamped to MAX_FEE_BPS; 0 if the
    ///         config call fails) when FEE_CONFIG is set, else the immutable VETTING_FEE_BPS.
    function depositFeeBps() public view returns (uint256) {
        IOmegaFeeConfig cfg = FEE_CONFIG;
        if (address(cfg) == address(0)) return VETTING_FEE_BPS;
        (bool ok, bytes memory ret) =
            address(cfg).staticcall(abi.encodeCall(IOmegaFeeConfig.feeBps, (POOL_DEPOSIT_PRODUCT)));
        if (!ok || ret.length != 32) return 0;
        uint256 bps = abi.decode(ret, (uint256));
        return bps > MAX_FEE_BPS ? MAX_FEE_BPS : bps;
    }

    // ================================================================== withdrawals (proof verified by child)

    /// @notice False once DEPOSIT_CAPACITY leaves exist. A registry may then record a successor pool; this pool
    ///         keeps serving withdrawals (full ones need no free leaf) and ragequit.
    function depositsOpen() public view returns (bool) {
        return nextLeafIndex < DEPOSIT_CAPACITY;
    }

    /// @notice Leaves still free for change notes (partial withdrawals). Full withdrawals with `skipChange` need none.
    function freeLeaves() external view returns (uint32) {
        return (uint32(1) << TREE_DEPTH) - nextLeafIndex;
    }

    /// @notice context = keccak256(abi.encode(CONTEXT_DOMAIN, chainid, pool, SCOPE, processor, recipient,
    ///         feeRecipient, relayFee, keccak256(data))) mod r. Every Withdrawal field, including every byte of the
    ///         action data, is bound by the proof's public signal 5.
    function computeContext(Withdrawal calldata w) public view returns (uint256) {
        return uint256(
            keccak256(
                abi.encode(
                    CONTEXT_DOMAIN,
                    block.chainid,
                    address(this),
                    SCOPE,
                    w.processor,
                    w.recipient,
                    w.feeRecipient,
                    w.relayFee,
                    keccak256(w.data)
                )
            )
        ) % SNARK_SCALAR_FIELD;
    }

    function _checkWithdrawal(
        Withdrawal calldata w,
        uint256 newCommitment,
        uint256 nullifierHash,
        uint256 withdrawnValue,
        uint256 stateRoot,
        uint256 aspRoot_,
        uint256 context
    ) internal view {
        if (msg.sender != w.processor) revert NotProcessor();
        if (w.recipient == address(0)) revert InvalidRecipient();
        // Red team RT-02: a non-zero relay fee must not be sent to 0x0 (burned for native assets).
        if (w.relayFee != 0 && w.feeRecipient == address(0)) revert InvalidRecipient();
        if (w.data.length > MAX_ACTION_DATA) revert ActionDataTooLong();
        // A shielded action needs code at the recipient (an EOA would accept the funds and silently skip the action).
        if (w.data.length != 0 && w.recipient.code.length == 0) revert InvalidRecipient();
        if (context != computeContext(w)) revert ContextMismatch();
        if (!isKnownRoot(stateRoot)) revert UnknownStateRoot();
        if (aspRoot_ == 0 || aspRoot_ != aspRoot) revert UnknownAspRoot();
        if (spentNullifiers[nullifierHash]) revert NullifierSpent();
        if (withdrawnValue == 0 || withdrawnValue > MAX_VALUE) revert InvalidValue();
        if (w.relayFee > withdrawnValue) revert FeeExceedsValue();
        // newCommitment == 0: full withdrawal without a change note (circuit revision 1 `skipChange`; the circuit
        // only allows it when the remaining value is 0). Any other value must be a fresh leaf.
        if (newCommitment != 0 && knownCommitments[newCommitment]) revert CommitmentCollision();
    }

    /// @dev Proofs are PLONK (uint256[24], snarkjs verifier calldata order). The snarkjs PLONK verifiers hash public
    ///      signals into the transcript unreduced and do not range-check them, so `x` and `x + r` would be different
    ///      calldata for the same statement. Every public signal must be a field element.
    function _requireFieldElement(uint256 x) internal pure {
        if (x >= SNARK_SCALAR_FIELD) revert InvalidPublicSignal();
    }

    function _executeWithdrawal(Withdrawal calldata w, uint256 newCommitment, uint256 nullifierHash, uint256 withdrawnValue)
        internal
    {
        spentNullifiers[nullifierHash] = true;
        (uint32 idx, uint256 root) = newCommitment == 0 ? (NO_LEAF, currentRoot) : _insert(newCommitment);
        // Underflow here would mean value creation; it reverts (checked arithmetic).
        totalNoteValue -= withdrawnValue;
        emit Withdrawn(w.processor, w.recipient, withdrawnValue, w.relayFee, nullifierHash, newCommitment, idx, root);
        uint256 amount = withdrawnValue - w.relayFee;
        if (w.relayFee > 0) _push(w.feeRecipient, w.relayFee);
        _push(w.recipient, amount);
        if (w.data.length != 0) _callAction(w.recipient, amount, w.data);
    }

    /// @dev Last step of a withdrawal: all state is final and all transfers are done (CEI). Only `deposit` can
    ///      re-enter while the adapter runs. Any failure reverts the whole withdrawal, so the note is not spent.
    function _callAction(address adapter, uint256 amount, bytes calldata data) private {
        _lock = ACTION_CALLBACK;
        bytes4 ret = IShieldedAction(adapter).onShieldedWithdraw(ASSET, amount, data);
        _lock = 2;
        if (ret != IShieldedAction.onShieldedWithdraw.selector) revert ShieldedActionFailed();
        emit ShieldedActionExecuted(adapter, amount, keccak256(data));
    }

    // ================================================================== ragequit

    /// @dev Shared ragequit bookkeeping. The caller has already established, by a ragequit proof (classical pool) or
    ///      by recomputing it from the revealed preimage under an ML-DSA authorization (QuantumAuth pool), that
    ///      `commitment` = Poseidon(value, label, precommitment) and `nullifierHash` = Poseidon(nullifier) belong to
    ///      the same note.
    function _ragequit(uint256 value, uint256 label, uint256 commitment, uint256 nullifierHash) internal {
        _checkRagequit(value, label, commitment, nullifierHash);
        spentNullifiers[nullifierHash] = true;
        totalNoteValue -= value;
        emit Ragequit(msg.sender, label, commitment, value, nullifierHash);
        _push(msg.sender, value);
    }

    function _checkRagequit(uint256 value, uint256 label, uint256 commitment, uint256 nullifierHash) internal view {
        if (depositors[label] != msg.sender) revert NotDepositor();
        // Red team RT-03: explicit bound (the liability underflow already rejected `value + r`).
        if (value == 0 || value > MAX_VALUE) revert InvalidValue();
        if (!knownCommitments[commitment]) revert UnknownCommitment();
        if (spentNullifiers[nullifierHash]) revert NullifierSpent();
    }

    // ================================================================== ASP + fees

    function setAspRoot(uint256 root, bytes32 metadata) external {
        if (msg.sender != ASP_POSTMAN) revert NotPostman();
        if (root == 0 || root >= SNARK_SCALAR_FIELD) revert InvalidRoot();
        aspRoot = root;
        emit AspRootUpdated(root, metadata);
    }

    /// @notice Sends the aggregate accrued vetting fees to the fee sink. Callable by anyone; carries no per-note data.
    function flushFees() external nonReentrant {
        uint256 amount = accruedFees;
        if (amount == 0) revert NothingToFlush();
        accruedFees = 0;
        emit FeesFlushed(amount);
        if (ASSET == NATIVE) {
            FEE_SINK.receivePoolFees{value: amount}(NATIVE, amount);
        } else {
            _safeTransfer(ASSET, address(FEE_SINK), amount);
            FEE_SINK.receivePoolFees(ASSET, amount);
        }
    }

    // ================================================================== tree

    /// @notice True for the current root and the ROOT_HISTORY_SIZE - 1 roots before it.
    function isKnownRoot(uint256 root) public view returns (bool) {
        if (root == 0) return false;
        uint64 seq = rootSeq[root];
        return seq != 0 && rootCount - seq < ROOT_HISTORY_SIZE;
    }

    function _insert(uint256 leaf) internal returns (uint32 index, uint256 root) {
        index = nextLeafIndex;
        if (index == uint32(1) << TREE_DEPTH) revert TreeFull();
        knownCommitments[leaf] = true;
        uint32 cur = index;
        uint256 h = leaf;
        for (uint256 i = 0; i < TREE_DEPTH; i++) {
            if (cur & 1 == 0) {
                filledSubtrees[i] = h;
                h = H2.poseidon([h, zeros[i]]);
            } else {
                h = H2.poseidon([filledSubtrees[i], h]);
            }
            cur >>= 1;
        }
        uint64 seq = rootCount + 1;
        rootCount = seq;
        currentRoot = h;
        rootSeq[h] = seq;
        nextLeafIndex = index + 1;
        root = h;
    }

    // ================================================================== asset movement

    /// Token policy: native ETH or a plain ERC-20 whose transferFrom moves exactly `value`.
    /// Fee-on-transfer tokens are rejected by the balance-delta check. Rebasing / ERC-777-hook tokens are not
    /// supported by policy (reentrancy is blocked by the lock, but rebasing breaks accounting): see ADR-002.
    function _pull(uint256 value) internal {
        if (ASSET == NATIVE) {
            if (msg.value != value) revert InvalidValue();
        } else {
            if (msg.value != 0) revert UnexpectedNativeValue();
            uint256 before = _balance();
            _safeTransferFrom(ASSET, msg.sender, address(this), value);
            if (_balance() - before != value) revert FeeOnTransferNotSupported();
        }
    }

    function _push(address to, uint256 amount) internal {
        if (amount == 0) return;
        if (ASSET == NATIVE) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            _safeTransfer(ASSET, to, amount);
        }
    }

    function _balance() internal view returns (uint256) {
        if (ASSET == NATIVE) return address(this).balance;
        (bool ok, bytes memory data) = ASSET.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!ok || data.length < 32) revert TransferFailed();
        return abi.decode(data, (uint256));
    }

    function _safeTransfer(address token, address to, uint256 amount) private {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _safeTransferFrom(address token, address from, address to, uint256 amount) private {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(0x23b872dd, from, to, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }
}
