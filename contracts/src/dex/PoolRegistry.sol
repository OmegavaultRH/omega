// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Roles} from "../economics/lib/Roles.sol";
import {AssetRegistry} from "../economics/AssetRegistry.sol";
import {V4MinimalTypes, IStateViewMinimal} from "./v4/V4MinimalTypes.sol";

interface IUniswapV3FactoryMinimal {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
}

interface IUniswapV3PoolMinimal {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
}

/// @title PoolRegistry — EXPERIMENTAL / LOCAL ONLY. Permissionless discovery registry for existing pools.
/// @notice Lists Uniswap v3 pools (verified against the immutable v3 factory) and initialized Uniswap v4
///         pools (checked through the immutable StateView) whose two tokens are BOTH listed as
///         `StandardERC20` in the economics AssetRegistry. Listing is a discovery record, NOT custody, NOT
///         LP provision, NOT an endorsement. The registry holds no funds and has no path to the FeeCollector
///         or RevenueRouter. See docs/adr/ADR-003-dex.md §6.3.
///
///         Spam controls (no listing bond, see ADR-003 §6.3 for why): token-policy gate, on-chain existence
///         check against the canonical factory / StateView, one listing per pool, a per-creator cooldown,
///         `verified = false` by default, and a guardian that can hide a listing with a published reason
///         hash. A hidden listing can then be superseded: the record is archived (still readable, never
///         erased) and the pool key is freed so the pool can be listed again (RT-DEX-03).
///
///         Verified flag: only VERIFIER_ROLE can propose; it takes effect after the immutable VERIFY_DELAY,
///         during which a guardian or verifier can cancel. Revocation is immediate. `isVerifiedAndActive`
///         combines the flag with the token policy; clients must use it, not `verified` alone (RT-DEX-05).
///
///         Creator terms: `creatorTermsHash` (hash of a public terms document) and `creatorFeeBps`, which
///         defaults to 0 and is capped by the immutable MAX_CREATOR_FEE_BPS (0 until a creator-fee policy is
///         approved by the founder). The terms a lister writes are an unverified CLAIM: the first lister of
///         an existing pool is not necessarily its creator. The fee is honoured only after VERIFIER_ROLE has
///         attested the creator of this listing record (timelocked like verification); until then
///         `effectiveCreatorFee` returns 0 whatever the listing says (RT-DEX-03, ADR-003 §5.4 amended
///         2026-12-14). A creator share, if ever enabled, comes out of LP fee accrual of that pool under a
///         separate approved policy. It is NEVER Omega earnings and NEVER carved from the 40/50/10 split:
///         nothing here can touch FeeCollector receipts. Terms are fixed for the life of a listing record.
contract PoolRegistry is Roles {
    bytes32 public constant VERIFIER_ROLE = keccak256("VERIFIER_ROLE");
    bytes32 public constant LISTING_GUARDIAN_ROLE = keccak256("LISTING_GUARDIAN_ROLE");

    uint16 public constant CREATOR_FEE_BPS_CEILING = 2_000; // 20% of LP fees, hard code ceiling
    uint64 public constant MIN_VERIFY_DELAY = 2 days;

    enum Venue {
        None,
        UniswapV3,
        UniswapV4
    }

    struct Listing {
        Venue venue;
        bool verified;
        bool hidden;
        uint16 creatorFeeBps;
        uint64 listedAt;
        uint64 verifyEta; // 0 = no pending verification
        address token0;
        address token1;
        uint24 fee;
        int24 tickSpacing; // v4 only
        address hooks; // v4 only; non-zero = custom hook code runs on every action in that pool
        address pool; // v3 pool address; v4: PoolManager singleton is implicit (0 here)
        bytes32 poolRef; // v3: bytes32(pool); v4: PoolId
        address creator;
        address creatorFeeRecipient;
        bytes32 creatorTermsHash;
        bytes32 evidenceHash; // verification evidence document hash
        bool creatorAttested; // VERIFIER_ROLE attested that `creator` is the pool's creator (RT-DEX-03)
        uint64 creatorAttestEta; // 0 = no pending creator attestation
        bytes32 creatorAttestationHash; // creator attestation evidence document hash
    }

    /// @notice A superseded listing record, kept as history. `canonicalId` is the pool key it occupied.
    struct ArchivedListing {
        Listing listing;
        bytes32 canonicalId;
        uint32 version; // 0 for the first record superseded under `canonicalId`, then 1, 2, ...
        uint64 supersededAt;
        address supersededBy;
        bytes32 reasonHash;
    }

    AssetRegistry public immutable assetRegistry;
    address public immutable V3_FACTORY;
    address public immutable V4_STATE_VIEW;
    uint16 public immutable MAX_CREATOR_FEE_BPS;
    uint64 public immutable VERIFY_DELAY;
    uint64 public immutable LISTING_COOLDOWN;

    mapping(bytes32 id => Listing) private _listings;
    bytes32[] private _ids;
    mapping(address creator => uint64) public lastListingAt;
    mapping(bytes32 id => bool) private _indexed; // id already in _ids (a re-listed key is not pushed twice)
    mapping(bytes32 archiveId => ArchivedListing) private _archive;
    mapping(bytes32 id => bytes32[]) private _archiveIdsOf;

    event PoolListed(
        bytes32 indexed id,
        Venue indexed venue,
        address indexed creator,
        address token0,
        address token1,
        uint24 fee,
        address hooks,
        bytes32 poolRef,
        bytes32 creatorTermsHash,
        uint16 creatorFeeBps
    );
    event VerificationProposed(bytes32 indexed id, bytes32 evidenceHash, uint64 eta, address indexed by);
    event VerificationCancelled(bytes32 indexed id, address indexed by);
    event VerificationFinalized(bytes32 indexed id, bytes32 evidenceHash);
    event VerificationRevoked(bytes32 indexed id, bytes32 reasonHash, address indexed by);
    event ListingHidden(bytes32 indexed id, bytes32 reasonHash, address indexed by);
    event ListingUnhidden(bytes32 indexed id, bytes32 reasonHash, address indexed by);
    event CreatorAttestationProposed(
        bytes32 indexed id, address indexed creator, bytes32 attestationHash, uint64 eta, address indexed by
    );
    event CreatorAttestationCancelled(bytes32 indexed id, address indexed by);
    event CreatorAttested(bytes32 indexed id, address indexed creator, bytes32 attestationHash);
    event CreatorAttestationRevoked(bytes32 indexed id, bytes32 reasonHash, address indexed by);
    /// @dev The full record moved to the archive under `archiveId`; read it with `getArchivedListing`.
    event ListingArchived(bytes32 indexed archiveId, bytes32 indexed id, uint32 version, address indexed creator);
    /// @dev The pool key `id` is free again: the pool can be listed anew.
    event ListingSuperseded(bytes32 indexed id, bytes32 indexed archiveId, bytes32 reasonHash, address indexed by);

    error CreatorFeeTooHigh(uint16 bps, uint16 max);
    error CreatorFeeRecipientRequired();
    error VerifyDelayTooShort(uint64 delay);
    error TokenNotSupported(address token);
    error NotAPool(address pool);
    error PoolNotCanonical(address pool);
    error PoolNotInitialized(bytes32 poolId);
    error UnsortedOrNativeCurrencies();
    error AlreadyListed(bytes32 id);
    error UnknownListing(bytes32 id);
    error CreatorCooldown(uint64 nextAllowedAt);
    error ListingIsHidden(bytes32 id);
    error AlreadyVerified(bytes32 id);
    error NoPendingVerification(bytes32 id);
    error VerificationTimelocked(uint64 eta);
    error NotVerifierOrGuardian();
    error VenueDisabled();
    error ListingNotHidden(bytes32 id);
    error CreatorAlreadyAttested(bytes32 id);
    error NoPendingCreatorAttestation(bytes32 id);
    error CreatorAttestationTimelocked(uint64 eta);
    error UnknownArchivedListing(bytes32 archiveId);

    constructor(
        address admin,
        AssetRegistry assetRegistry_,
        address v3Factory,
        address v4StateView,
        uint16 maxCreatorFeeBps,
        uint64 verifyDelay,
        uint64 listingCooldown
    ) Roles(admin) {
        if (address(assetRegistry_) == address(0)) revert ZeroAddress();
        if (maxCreatorFeeBps > CREATOR_FEE_BPS_CEILING) revert CreatorFeeTooHigh(maxCreatorFeeBps, CREATOR_FEE_BPS_CEILING);
        if (verifyDelay < MIN_VERIFY_DELAY) revert VerifyDelayTooShort(verifyDelay);
        assetRegistry = assetRegistry_;
        V3_FACTORY = v3Factory;
        V4_STATE_VIEW = v4StateView;
        MAX_CREATOR_FEE_BPS = maxCreatorFeeBps;
        VERIFY_DELAY = verifyDelay;
        LISTING_COOLDOWN = listingCooldown;
    }

    // ---------------------------------------------------------------- permissionless listing

    function listV3Pool(address pool, bytes32 creatorTermsHash, uint16 creatorFeeBps, address creatorFeeRecipient)
        external
        returns (bytes32 id)
    {
        if (V3_FACTORY == address(0)) revert VenueDisabled();
        if (pool.code.length == 0) revert NotAPool(pool);
        (address t0, address t1, uint24 fee) = _readV3(pool);
        if (IUniswapV3FactoryMinimal(V3_FACTORY).getPool(t0, t1, fee) != pool) revert PoolNotCanonical(pool);
        Listing memory l;
        l.venue = Venue.UniswapV3;
        l.token0 = t0;
        l.token1 = t1;
        l.fee = fee;
        l.pool = pool;
        l.poolRef = bytes32(uint256(uint160(pool)));
        id = _list(l, creatorTermsHash, creatorFeeBps, creatorFeeRecipient);
    }

    function listV4Pool(
        V4MinimalTypes.PoolKey calldata key,
        bytes32 creatorTermsHash,
        uint16 creatorFeeBps,
        address creatorFeeRecipient
    ) external returns (bytes32 id) {
        if (V4_STATE_VIEW == address(0)) revert VenueDisabled();
        if (key.currency0 == address(0) || key.currency0 >= key.currency1) revert UnsortedOrNativeCurrencies();
        bytes32 poolId = V4MinimalTypes.toId(key);
        (uint160 sqrtPriceX96,,,) = IStateViewMinimal(V4_STATE_VIEW).getSlot0(poolId);
        if (sqrtPriceX96 == 0) revert PoolNotInitialized(poolId);
        Listing memory l;
        l.venue = Venue.UniswapV4;
        l.token0 = key.currency0;
        l.token1 = key.currency1;
        l.fee = key.fee;
        l.tickSpacing = key.tickSpacing;
        l.hooks = key.hooks;
        l.poolRef = poolId;
        id = _list(l, creatorTermsHash, creatorFeeBps, creatorFeeRecipient);
    }

    // ---------------------------------------------------------------- verification (timelocked)

    function proposeVerification(bytes32 id, bytes32 evidenceHash) external onlyRole(VERIFIER_ROLE) {
        Listing storage l = _get(id);
        if (l.hidden) revert ListingIsHidden(id);
        if (l.verified) revert AlreadyVerified(id);
        uint64 eta = uint64(block.timestamp) + VERIFY_DELAY;
        l.verifyEta = eta;
        l.evidenceHash = evidenceHash;
        emit VerificationProposed(id, evidenceHash, eta, msg.sender);
    }

    function cancelVerification(bytes32 id) external {
        _requireVerifierOrGuardian();
        Listing storage l = _get(id);
        if (l.verifyEta == 0) revert NoPendingVerification(id);
        l.verifyEta = 0;
        emit VerificationCancelled(id, msg.sender);
    }

    /// @notice Anyone can finalize once the public timelock has elapsed.
    function finalizeVerification(bytes32 id) external {
        Listing storage l = _get(id);
        if (l.verifyEta == 0) revert NoPendingVerification(id);
        if (block.timestamp < l.verifyEta) revert VerificationTimelocked(l.verifyEta);
        if (l.hidden) revert ListingIsHidden(id);
        l.verifyEta = 0;
        l.verified = true;
        emit VerificationFinalized(id, l.evidenceHash);
    }

    function revokeVerification(bytes32 id, bytes32 reasonHash) external {
        _requireVerifierOrGuardian();
        Listing storage l = _get(id);
        l.verified = false;
        l.verifyEta = 0;
        emit VerificationRevoked(id, reasonHash, msg.sender);
    }

    // ---------------------------------------------------------------- creator attestation (timelocked, RT-DEX-03)

    /// @notice Propose that the listing's `creator` really is the pool's creator, with an evidence hash. The
    ///         attestation covers this listing record only (creator, recipient, terms as listed). It takes
    ///         effect after VERIFY_DELAY; until then, and whenever it is absent, the creator fee is 0.
    function proposeCreatorAttestation(bytes32 id, bytes32 attestationHash) external onlyRole(VERIFIER_ROLE) {
        Listing storage l = _get(id);
        if (l.hidden) revert ListingIsHidden(id);
        if (l.creatorAttested) revert CreatorAlreadyAttested(id);
        uint64 eta = uint64(block.timestamp) + VERIFY_DELAY;
        l.creatorAttestEta = eta;
        l.creatorAttestationHash = attestationHash;
        emit CreatorAttestationProposed(id, l.creator, attestationHash, eta, msg.sender);
    }

    function cancelCreatorAttestation(bytes32 id) external {
        _requireVerifierOrGuardian();
        Listing storage l = _get(id);
        if (l.creatorAttestEta == 0) revert NoPendingCreatorAttestation(id);
        l.creatorAttestEta = 0;
        emit CreatorAttestationCancelled(id, msg.sender);
    }

    /// @notice Anyone can finalize once the public timelock has elapsed.
    function finalizeCreatorAttestation(bytes32 id) external {
        Listing storage l = _get(id);
        if (l.creatorAttestEta == 0) revert NoPendingCreatorAttestation(id);
        if (block.timestamp < l.creatorAttestEta) revert CreatorAttestationTimelocked(l.creatorAttestEta);
        if (l.hidden) revert ListingIsHidden(id);
        l.creatorAttestEta = 0;
        l.creatorAttested = true;
        emit CreatorAttested(id, l.creator, l.creatorAttestationHash);
    }

    function revokeCreatorAttestation(bytes32 id, bytes32 reasonHash) external {
        _requireVerifierOrGuardian();
        Listing storage l = _get(id);
        l.creatorAttested = false;
        l.creatorAttestEta = 0;
        emit CreatorAttestationRevoked(id, reasonHash, msg.sender);
    }

    // ---------------------------------------------------------------- moderation (hide; supersede archives)

    function hide(bytes32 id, bytes32 reasonHash) external onlyRole(LISTING_GUARDIAN_ROLE) {
        Listing storage l = _get(id);
        l.hidden = true;
        l.verified = false;
        l.verifyEta = 0;
        l.creatorAttested = false;
        l.creatorAttestEta = 0;
        emit ListingHidden(id, reasonHash, msg.sender);
    }

    function unhide(bytes32 id, bytes32 reasonHash) external onlyRole(LISTING_GUARDIAN_ROLE) {
        Listing storage l = _get(id);
        l.hidden = false;
        emit ListingUnhidden(id, reasonHash, msg.sender);
    }

    /// @notice Archive a HIDDEN listing and free its pool key, so the pool can be listed again (for example by
    ///         its real creator after a squatter listed it first, RT-DEX-03). Nothing is erased: the full
    ///         record stays readable through `getArchivedListing` / `archivedListingsOf`, and the events carry
    ///         it too. Metadata only: the registry holds no funds and this moves none.
    function supersede(bytes32 id, bytes32 reasonHash)
        external
        onlyRole(LISTING_GUARDIAN_ROLE)
        returns (bytes32 archiveId)
    {
        Listing storage l = _get(id);
        if (!l.hidden) revert ListingNotHidden(id);
        uint32 version = uint32(_archiveIdsOf[id].length);
        archiveId = archivedListingId(id, version);
        ArchivedListing storage a = _archive[archiveId];
        a.listing = l;
        a.canonicalId = id;
        a.version = version;
        a.supersededAt = uint64(block.timestamp);
        a.supersededBy = msg.sender;
        a.reasonHash = reasonHash;
        _archiveIdsOf[id].push(archiveId);
        address creator = l.creator;
        delete _listings[id];
        emit ListingArchived(archiveId, id, version, creator);
        emit ListingSuperseded(id, archiveId, reasonHash, msg.sender);
    }

    // ---------------------------------------------------------------- views

    function listingId(Venue venue, bytes32 poolRef) public pure returns (bytes32) {
        return keccak256(abi.encode(venue, poolRef));
    }

    /// @notice The current record for pool key `id` (all zero if never listed, or superseded and not re-listed).
    function getListing(bytes32 id) external view returns (Listing memory) {
        return _listings[id];
    }

    /// @notice Id under which the `version`-th superseded record of pool key `id` is archived.
    function archivedListingId(bytes32 id, uint32 version) public pure returns (bytes32) {
        return keccak256(abi.encode(id, version));
    }

    function getArchivedListing(bytes32 archiveId) external view returns (ArchivedListing memory a) {
        a = _archive[archiveId];
        if (a.listing.venue == Venue.None) revert UnknownArchivedListing(archiveId);
    }

    /// @notice Archive ids of every superseded record of pool key `id`, oldest first.
    function archivedListingsOf(bytes32 id) external view returns (bytes32[] memory) {
        return _archiveIdsOf[id];
    }

    /// @notice The creator fee that may be honoured for listing `id`: the listed bps and recipient only if a
    ///         verifier has attested the creator of this record and the listing is not hidden; otherwise
    ///         (0, address(0)) whatever the listing says (RT-DEX-03). Any future fee consumer MUST read this,
    ///         never `getListing(id).creatorFeeBps`.
    function effectiveCreatorFee(bytes32 id) public view returns (uint16 bps, address recipient) {
        Listing storage l = _listings[id];
        if (l.venue == Venue.None || l.hidden || !l.creatorAttested) return (0, address(0));
        return (l.creatorFeeBps, l.creatorFeeRecipient);
    }

    function effectiveCreatorFeeBps(bytes32 id) external view returns (uint16 bps) {
        (bps,) = effectiveCreatorFee(id);
    }

    /// @notice Number of distinct pool keys ever listed. A superseded key stays in the index; when it is
    ///         re-listed it is not added twice, and `getListing` returns the current record (or zeros).
    function listingCount() external view returns (uint256) {
        return _ids.length;
    }

    function listingAt(uint256 i) external view returns (bytes32) {
        return _ids[i];
    }

    /// @notice A token is listable iff the AssetRegistry currently lists it as StandardERC20 on this chain.
    function isTokenListable(address token) public view returns (bool) {
        if (assetRegistry.CHAIN_ID() != block.chainid) return false;
        AssetRegistry.AssetConfig memory c = assetRegistry.getAsset(token);
        return c.listed && c.tokenClass == AssetRegistry.TokenClass.StandardERC20;
    }

    /// @notice Listed, not hidden, and both tokens still pass the token policy (a later delisting in the
    ///         AssetRegistry makes the pool inactive without any action here).
    function isActive(bytes32 id) public view returns (bool) {
        Listing storage l = _listings[id];
        return l.venue != Venue.None && !l.hidden && isTokenListable(l.token0) && isTokenListable(l.token1);
    }

    /// @notice What a client should show as "Verified": the verified flag AND `isActive` (listed, not hidden,
    ///         both tokens still pass the token policy). `verified` alone can be true for a pool whose token
    ///         was delisted while a verification was pending (RT-DEX-05).
    function isVerifiedAndActive(bytes32 id) external view returns (bool) {
        return _listings[id].verified && isActive(id);
    }

    // ---------------------------------------------------------------- internal

    function _list(Listing memory l, bytes32 termsHash, uint16 creatorFeeBps, address creatorFeeRecipient)
        private
        returns (bytes32 id)
    {
        if (!isTokenListable(l.token0)) revert TokenNotSupported(l.token0);
        if (!isTokenListable(l.token1)) revert TokenNotSupported(l.token1);
        if (creatorFeeBps > MAX_CREATOR_FEE_BPS) revert CreatorFeeTooHigh(creatorFeeBps, MAX_CREATOR_FEE_BPS);
        if (creatorFeeBps != 0 && creatorFeeRecipient == address(0)) revert CreatorFeeRecipientRequired();
        if (creatorFeeBps == 0) creatorFeeRecipient = address(0);

        uint64 last = lastListingAt[msg.sender];
        if (last != 0 && block.timestamp < uint256(last) + LISTING_COOLDOWN) {
            revert CreatorCooldown(last + LISTING_COOLDOWN);
        }

        id = listingId(l.venue, l.poolRef);
        if (_listings[id].venue != Venue.None) revert AlreadyListed(id);

        l.creator = msg.sender;
        l.listedAt = uint64(block.timestamp);
        l.creatorTermsHash = termsHash;
        l.creatorFeeBps = creatorFeeBps;
        l.creatorFeeRecipient = creatorFeeRecipient;
        _listings[id] = l;
        if (!_indexed[id]) {
            _indexed[id] = true;
            _ids.push(id);
        }
        lastListingAt[msg.sender] = uint64(block.timestamp);
        emit PoolListed(id, l.venue, msg.sender, l.token0, l.token1, l.fee, l.hooks, l.poolRef, termsHash, creatorFeeBps);
    }

    function _get(bytes32 id) private view returns (Listing storage l) {
        l = _listings[id];
        if (l.venue == Venue.None) revert UnknownListing(id);
    }

    function _requireVerifierOrGuardian() private view {
        if (!hasRole(VERIFIER_ROLE, msg.sender) && !hasRole(LISTING_GUARDIAN_ROLE, msg.sender)) {
            revert NotVerifierOrGuardian();
        }
    }

    function _readV3(address pool) private view returns (address t0, address t1, uint24 fee) {
        (bool ok0, bytes memory d0) = pool.staticcall(abi.encodeCall(IUniswapV3PoolMinimal.token0, ()));
        (bool ok1, bytes memory d1) = pool.staticcall(abi.encodeCall(IUniswapV3PoolMinimal.token1, ()));
        (bool ok2, bytes memory d2) = pool.staticcall(abi.encodeCall(IUniswapV3PoolMinimal.fee, ()));
        if (!ok0 || !ok1 || !ok2 || d0.length != 32 || d1.length != 32 || d2.length != 32) revert NotAPool(pool);
        t0 = abi.decode(d0, (address));
        t1 = abi.decode(d1, (address));
        fee = abi.decode(d2, (uint24));
    }
}
