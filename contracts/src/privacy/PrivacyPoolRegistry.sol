// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// =====================================================================================================
//  EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS.  Local prototype, not reviewed.
//  The preferred production path stays integration with 0xbow Privacy Pools (ADR-002, blocker B-013).
// =====================================================================================================

import {AssetRegistry} from "../economics/AssetRegistry.sol";
import {PrivacyPoolBase} from "./PrivacyPoolBase.sol";
import {PrivacyPoolFactory} from "./PrivacyPoolFactory.sol";
import {QuantumPrivacyPoolFactory} from "./QuantumPrivacyPoolFactory.sol";
import {IFeeSink} from "./interfaces/IFeeSink.sol";
import {IPoolPQVerifier} from "./interfaces/IPoolPQVerifier.sol";
import {IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawVerifier, IWithdrawPQVerifier, IRagequitVerifier} from "./interfaces/IPoseidon.sol";

/// @title PrivacyPoolRegistry (R-124)
/// @notice Permissionless, policy-gated creation and discovery of privacy pools of two kinds:
///         `Classical` (`OmegaPrivacyPool`, via `FACTORY`) and `QuantumAuth` (`QuantumAuthPrivacyPool`, post-quantum
///         spend authorization on every exit path, via `QUANTUM_FACTORY`). Both kinds share the asset policy,
///         parameter bounds, duplicate rule, generations and guardian records below.
///         - Anyone can create a pool for an asset that passes policy: the asset is enabled in this registry's
///           asset policy AND (if an economics `AssetRegistry` is configured) listed there as Native /
///           StandardERC20. Parameters are bounded per asset: minimum deposit within [floor, ceiling], vetting
///           fee <= the asset's cap (<= 1 %), non-zero ASP postman, fee sink with code when a fee is charged.
///         - The pool address is deterministic (CREATE2 through the kind's factory): salt = keccak(configKey,
///           generation). configKey includes the kind, so a QuantumAuth pool and a Classical pool with the same
///           parameters are different configs (neither blocks the other). Verifiers (PLONK per kind, ML-DSA for
///           QuantumAuth) and Poseidon contracts are fixed per registry (one circuit revision per registry).
///         - A config that already has an Active pool is refused as a duplicate. A new generation of the same
///           config can be created once the previous one is Full (deposits closed, red team RT-10) or
///           Deprecated, and is linked as its successor.
///         - The guardian can mark a pool Deprecated or link a successor of the same asset AND the same kind (a
///           QuantumAuth pool is never superseded by a Classical one, or the reverse). These are discovery records only.
///         - Governed fees (docs/economics/fees.md): FEE_CONFIG and GOVERNED_FEE_SINK are required (non-zero
///           contracts) at construction, so every pool this registry creates is a governed pool: `vettingFeeBps` must
///           be 0 and `feeSink` must be GOVERNED_FEE_SINK (Omega's OmegaFeeSink, which forwards to the FeeCollector);
///           the pool reads its deposit fee live from FEE_CONFIG (product POOL_DEPOSIT, timelocked increases, 1 % cap
///           enforced by both the config and the pool). A registry without a fee config (creator-chosen fee and fee
///           sink) is refused: it would let anyone register a pool whose vetting fee goes to a sink of their choice.
/// @dev    Funds isolation: the registry and both factories hold no funds and keep no reference into a pool other
///         than its address. Pools have no owner and do not read the registry, so no registry role (admin,
///         guardian, creator, anyone) can move pool funds, change pool parameters, or block withdrawals or
///         ragequit. Tests: test/privacy/PrivacyPoolRegistry.t.sol (unit + invariant).
contract PrivacyPoolRegistry {
    /// `Economics.NATIVE` sentinel used by the economics AssetRegistry for the chain's native asset.
    address public constant ECONOMICS_NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
    /// Pools use address(0) for the native asset (`PrivacyPoolBase.NATIVE`).
    address public constant POOL_NATIVE = address(0);
    uint256 public constant MAX_FEE_BPS = 100; // same cap as PrivacyPoolBase
    uint256 public constant MAX_VALUE = type(uint128).max;

    enum PoolKind {
        Classical, // OmegaPrivacyPool
        QuantumAuth // QuantumAuthPrivacyPool (ML-DSA spend authorization on withdraw and ragequit)
    }

    enum Status {
        None,
        Active,
        Full, // deposits closed in the pool (RT-10); withdrawals and ragequit continue
        Deprecated // set by the guardian; advisory only
    }

    struct AssetPolicy {
        bool enabled;
        uint16 maxVettingFeeBps;
        uint128 minDepositFloor;
        uint128 minDepositCeiling;
    }

    struct PoolConfig {
        address asset; // address(0) = native
        uint16 vettingFeeBps;
        address feeSink;
        address aspPostman;
        uint128 minDeposit;
    }

    struct PoolRecord {
        PoolKind kind;
        address creator;
        address asset;
        address verifier; // PLONK verifier (IWithdrawVerifier, or IWithdrawPQVerifier for QuantumAuth)
        address pqVerifier; // ML-DSA verifier for QuantumAuth pools; address(0) for Classical
        address aspPostman;
        address feeSink;
        uint16 vettingFeeBps;
        uint128 minDeposit;
        uint64 createdAt;
        uint32 generation;
        Status status;
        address successor;
        bytes32 configKey;
        bytes32 deprecationReason;
    }

    // ------------------------------------------------------------------ immutables
    AssetRegistry public immutable ASSET_REGISTRY; // read-only; address(0) = internal policy only
    IWithdrawVerifier public immutable VERIFIER;
    /// Classical pools' ragequit proof verifier (circuit revision 2, red team RT2-P-07; 5 public signals).
    IRagequitVerifier public immutable RAGEQUIT_VERIFIER;
    IPoseidon1 public immutable H1;
    IPoseidon2 public immutable H2;
    IPoseidon3 public immutable H3;
    PrivacyPoolFactory public immutable FACTORY;
    IWithdrawPQVerifier public immutable PQ_WITHDRAW_VERIFIER; // PLONK, 7 public signals (authKeyHash bound)
    IPoolPQVerifier public immutable PQ_AUTH_VERIFIER; // ML-DSA spend authorization
    QuantumPrivacyPoolFactory public immutable QUANTUM_FACTORY;
    /// OmegaFeeConfig every new pool reads its deposit fee from (never zero).
    address public immutable FEE_CONFIG;
    /// Required fee sink of governed pools (OmegaFeeSink → FeeCollector; never zero).
    address public immutable GOVERNED_FEE_SINK;

    // ------------------------------------------------------------------ roles (no access to pools)
    address public admin; // asset policy + guardian appointment
    address public pendingAdmin;
    address public guardian; // deprecate / supersede records

    // ------------------------------------------------------------------ state
    mapping(address asset => AssetPolicy) private _assetPolicy;
    mapping(address pool => PoolRecord) private _pools;
    mapping(bytes32 configKey => address pool) public latestPool;
    mapping(bytes32 configKey => uint32) public generations;
    mapping(address asset => address[]) private _poolsByAsset;
    address[] private _allPools;

    // ------------------------------------------------------------------ events
    event PoolCreated(
        address indexed pool,
        address indexed creator,
        address indexed asset,
        PoolKind kind,
        bytes32 configKey,
        uint32 generation,
        address verifier,
        address aspPostman,
        address feeSink,
        uint16 vettingFeeBps,
        uint128 minDeposit
    );
    event PoolMarkedFull(address indexed pool);
    event PoolDeprecated(address indexed pool, bytes32 reason);
    event PoolSuperseded(address indexed pool, address indexed successor);
    event AssetPolicySet(address indexed asset, bool enabled, uint16 maxVettingFeeBps, uint128 floor, uint128 ceiling);
    event GuardianSet(address indexed guardian);
    event AdminTransferStarted(address indexed pendingAdmin);
    event AdminTransferred(address indexed admin);

    // ------------------------------------------------------------------ errors
    error NotAdmin();
    error NotGuardian();
    error NotPendingAdmin();
    error InvalidConfig();
    error AssetNotAllowed(address asset);
    error ParameterOutOfBounds();
    error DuplicatePool(address existing);
    error UnknownPool(address pool);
    error DepositsStillOpen(address pool);
    error InvalidStatus(address pool);
    error InvalidSuccessor(address successor);

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    modifier onlyGuardian() {
        if (msg.sender != guardian) revert NotGuardian();
        _;
    }

    constructor(
        address admin_,
        address guardian_,
        AssetRegistry assetRegistry,
        IWithdrawVerifier verifier,
        IRagequitVerifier ragequitVerifier,
        IPoseidon1 h1,
        IPoseidon2 h2,
        IPoseidon3 h3,
        IWithdrawPQVerifier pqWithdrawVerifier,
        IPoolPQVerifier pqAuthVerifier,
        address feeConfig,
        address governedFeeSink
    ) {
        if (admin_ == address(0) || guardian_ == address(0)) revert InvalidConfig();
        if (address(assetRegistry) != address(0) && address(assetRegistry).code.length == 0) revert InvalidConfig();
        if (
            address(verifier).code.length == 0 || address(ragequitVerifier).code.length == 0
                || address(h1).code.length == 0 || address(h2).code.length == 0
                || address(h3).code.length == 0 || address(pqWithdrawVerifier).code.length == 0
                || address(pqAuthVerifier).code.length == 0
        ) revert InvalidConfig();
        // Governed pools only (red team RT5): no fee config would let any creator pick the vetting-fee sink.
        if (feeConfig.code.length == 0 || governedFeeSink.code.length == 0) revert InvalidConfig();
        FEE_CONFIG = feeConfig;
        GOVERNED_FEE_SINK = governedFeeSink;
        admin = admin_;
        guardian = guardian_;
        ASSET_REGISTRY = assetRegistry;
        VERIFIER = verifier;
        RAGEQUIT_VERIFIER = ragequitVerifier;
        H1 = h1;
        H2 = h2;
        H3 = h3;
        PQ_WITHDRAW_VERIFIER = pqWithdrawVerifier;
        PQ_AUTH_VERIFIER = pqAuthVerifier;
        FACTORY = new PrivacyPoolFactory();
        QUANTUM_FACTORY = new QuantumPrivacyPoolFactory();
        emit AdminTransferred(admin_);
        emit GuardianSet(guardian_);
    }

    // ================================================================== policy (admin)

    /// @notice Enable / bound an asset for new pools. Existing pools are never affected.
    function setAssetPolicy(address asset, bool enabled, uint16 maxVettingFeeBps, uint128 floor, uint128 ceiling)
        external
        onlyAdmin
    {
        if (enabled) {
            if (maxVettingFeeBps > MAX_FEE_BPS || floor == 0 || floor > ceiling) revert InvalidConfig();
            if (asset != POOL_NATIVE && asset.code.length == 0) revert InvalidConfig();
        }
        _assetPolicy[asset] = AssetPolicy(enabled, maxVettingFeeBps, floor, ceiling);
        emit AssetPolicySet(asset, enabled, maxVettingFeeBps, floor, ceiling);
    }

    function setGuardian(address g) external onlyAdmin {
        if (g == address(0)) revert InvalidConfig();
        guardian = g;
        emit GuardianSet(g);
    }

    function transferAdmin(address next) external onlyAdmin {
        pendingAdmin = next;
        emit AdminTransferStarted(next);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin || msg.sender == address(0)) revert NotPendingAdmin();
        admin = msg.sender;
        pendingAdmin = address(0);
        emit AdminTransferred(msg.sender);
    }

    // ================================================================== views

    function assetPolicy(address asset) external view returns (AssetPolicy memory) {
        return _assetPolicy[asset];
    }

    /// @notice True iff new pools may be created for `asset` (pool convention: address(0) = native).
    function isAssetAllowed(address asset) public view returns (bool) {
        if (!_assetPolicy[asset].enabled) return false;
        if (address(ASSET_REGISTRY) == address(0)) return true;
        bool native = asset == POOL_NATIVE;
        AssetRegistry.AssetConfig memory c = ASSET_REGISTRY.getAsset(native ? ECONOMICS_NATIVE : asset);
        if (!c.listed) return false;
        return native
            ? c.tokenClass == AssetRegistry.TokenClass.Native
            : c.tokenClass == AssetRegistry.TokenClass.StandardERC20;
    }

    /// @notice Config identity. The kind is part of it: same parameters, different kind = different config.
    function configKey(PoolKind kind, PoolConfig calldata c) public pure returns (bytes32) {
        return keccak256(abi.encode(kind, c.asset, c.vettingFeeBps, c.feeSink, c.aspPostman, c.minDeposit));
    }

    function saltFor(bytes32 key, uint32 generation) public pure returns (bytes32) {
        return keccak256(abi.encode(key, generation));
    }

    /// @notice Address the next pool of `kind` for config `c` would get (does not check policy).
    function predictPoolAddress(PoolKind kind, PoolConfig calldata c) external view returns (address) {
        bytes32 key = configKey(kind, c);
        bytes32 salt = saltFor(key, generations[key] + 1);
        return kind == PoolKind.Classical ? FACTORY.predict(salt, _args(c)) : QUANTUM_FACTORY.predict(salt, _qargs(c));
    }

    function getPool(address pool) external view returns (PoolRecord memory) {
        return _pools[pool];
    }

    function isRegistered(address pool) public view returns (bool) {
        return _pools[pool].status != Status.None;
    }

    function poolsByAsset(address asset) external view returns (address[] memory) {
        return _poolsByAsset[asset];
    }

    function allPools() external view returns (address[] memory) {
        return _allPools;
    }

    /// @notice Follows successor links from `pool` to the newest pool of the chain (the pool itself if none).
    function latestSuccessor(address pool) external view returns (address p) {
        p = pool;
        for (uint256 i = 0; i < 256 && _pools[p].successor != address(0); i++) {
            p = _pools[p].successor;
        }
    }

    // ================================================================== permissionless creation

    /// @notice Create a Classical pool (`OmegaPrivacyPool`).
    function createPool(PoolConfig calldata c) external returns (address pool) {
        return _create(PoolKind.Classical, c);
    }

    /// @notice Create a QuantumAuth pool (`QuantumAuthPrivacyPool`): every withdrawal and ragequit also needs an
    ///         ML-DSA signature from the note's one-time key. Same policy, bounds and duplicate rule as `createPool`.
    function createQuantumAuthPool(PoolConfig calldata c) external returns (address pool) {
        return _create(PoolKind.QuantumAuth, c);
    }

    /// @notice Anyone may record that a pool's deposits are closed (tree reached DEPOSIT_CAPACITY, red team RT-10).
    ///         Reads the pool; changes nothing in it.
    function markFull(address pool) external {
        PoolRecord storage r = _pools[pool];
        if (r.status == Status.None) revert UnknownPool(pool);
        if (r.status != Status.Active) revert InvalidStatus(pool);
        if (PrivacyPoolBase(payable(pool)).depositsOpen()) revert DepositsStillOpen(pool);
        r.status = Status.Full;
        emit PoolMarkedFull(pool);
    }

    // ================================================================== guardian (records only)

    /// @notice Advisory: clients stop routing new deposits to `pool`. The pool itself is not touched; its
    ///         withdrawals, ragequit and fee flush keep working.
    function deprecate(address pool, bytes32 reason) external onlyGuardian {
        PoolRecord storage r = _pools[pool];
        if (r.status == Status.None) revert UnknownPool(pool);
        if (r.status == Status.Deprecated) revert InvalidStatus(pool);
        r.status = Status.Deprecated;
        r.deprecationReason = reason;
        emit PoolDeprecated(pool, reason);
    }

    /// @notice Link `pool` to a registered, Active `successor` for the same asset and the same kind (e.g. after
    ///         RT-10 tree fill). A QuantumAuth pool's users chose post-quantum spend authorization; routing them
    ///         to a Classical successor (or the reverse) would silently change that, so it is refused.
    ///         Marks `pool` Deprecated if it is still Active. Records only.
    function supersede(address pool, address successor) external onlyGuardian {
        PoolRecord storage r = _pools[pool];
        if (r.status == Status.None) revert UnknownPool(pool);
        PoolRecord storage s = _pools[successor];
        if (successor == pool || s.status != Status.Active || s.asset != r.asset || s.kind != r.kind) {
            revert InvalidSuccessor(successor);
        }
        r.successor = successor;
        if (r.status == Status.Active) {
            r.status = Status.Deprecated;
            r.deprecationReason = "superseded";
            emit PoolDeprecated(pool, "superseded");
        }
        emit PoolSuperseded(pool, successor);
    }

    // ================================================================== internal

    function _create(PoolKind kind, PoolConfig calldata c) internal returns (address pool) {
        if (!isAssetAllowed(c.asset)) revert AssetNotAllowed(c.asset);
        AssetPolicy memory p = _assetPolicy[c.asset];
        if (c.minDeposit < p.minDepositFloor || c.minDeposit > p.minDepositCeiling) revert ParameterOutOfBounds();
        if (c.vettingFeeBps > p.maxVettingFeeBps) revert ParameterOutOfBounds();
        if (c.aspPostman == address(0)) revert ParameterOutOfBounds();
        if (c.vettingFeeBps != 0 || c.feeSink != GOVERNED_FEE_SINK) revert ParameterOutOfBounds();

        bytes32 key = configKey(kind, c);
        address prev = latestPool[key];
        if (prev != address(0) && _pools[prev].status == Status.Active) revert DuplicatePool(prev);
        uint32 gen = generations[key] + 1;
        generations[key] = gen;

        bool quantum = kind == PoolKind.QuantumAuth;
        pool = quantum
            ? QUANTUM_FACTORY.deploy(saltFor(key, gen), _qargs(c))
            : FACTORY.deploy(saltFor(key, gen), _args(c));
        latestPool[key] = pool;
        PoolRecord storage r = _pools[pool];
        r.kind = kind;
        r.creator = msg.sender;
        r.asset = c.asset;
        r.verifier = quantum ? address(PQ_WITHDRAW_VERIFIER) : address(VERIFIER);
        r.pqVerifier = quantum ? address(PQ_AUTH_VERIFIER) : address(0);
        r.aspPostman = c.aspPostman;
        r.feeSink = c.feeSink;
        r.vettingFeeBps = c.vettingFeeBps;
        r.minDeposit = c.minDeposit;
        r.createdAt = uint64(block.timestamp);
        r.generation = gen;
        r.status = Status.Active;
        r.configKey = key;
        _poolsByAsset[c.asset].push(pool);
        _allPools.push(pool);
        _emitCreated(pool, r);
        if (prev != address(0) && _pools[prev].successor == address(0)) {
            _pools[prev].successor = pool;
            emit PoolSuperseded(prev, pool);
        }
    }

    function _emitCreated(address pool, PoolRecord storage r) internal {
        emit PoolCreated(
            pool,
            r.creator,
            r.asset,
            r.kind,
            r.configKey,
            r.generation,
            r.verifier,
            r.aspPostman,
            r.feeSink,
            r.vettingFeeBps,
            r.minDeposit
        );
    }

    function _qargs(PoolConfig calldata c) internal view returns (QuantumPrivacyPoolFactory.PoolArgs memory) {
        return QuantumPrivacyPoolFactory.PoolArgs({
            asset: c.asset,
            vettingFeeBps: c.vettingFeeBps,
            feeSink: IFeeSink(c.feeSink),
            aspPostman: c.aspPostman,
            minDeposit: c.minDeposit,
            h1: H1,
            h2: H2,
            h3: H3,
            verifier: PQ_WITHDRAW_VERIFIER,
            pqVerifier: PQ_AUTH_VERIFIER,
            feeConfig: FEE_CONFIG
        });
    }

    function _args(PoolConfig calldata c) internal view returns (PrivacyPoolFactory.PoolArgs memory) {
        return PrivacyPoolFactory.PoolArgs({
            asset: c.asset,
            vettingFeeBps: c.vettingFeeBps,
            feeSink: IFeeSink(c.feeSink),
            aspPostman: c.aspPostman,
            minDeposit: c.minDeposit,
            h1: H1,
            h2: H2,
            h3: H3,
            verifier: VERIFIER,
            ragequitVerifier: RAGEQUIT_VERIFIER,
            feeConfig: FEE_CONFIG
        });
    }
}
