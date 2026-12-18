// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Roles} from "./lib/Roles.sol";
import {ReentrancyGuard} from "./lib/ReentrancyGuard.sol";
import {AllocationSink} from "./lib/AllocationSink.sol";
import {AssetTransfer} from "./lib/AssetTransfer.sol";
import {MerkleProofLib} from "./lib/MerkleProofLib.sol";

/// @title RewardDistributor — the 50% bucket for eligible $OMEGA lockers on HoodLock.
/// @notice Epochs: epoch(t) = (t - EPOCH_ORIGIN) / EPOCH_LENGTH. Both are immutable constructor
///         parameters because the reward policy is PENDING FOUNDER APPROVAL (blocker B-003). Validation:
///         EPOCH_LENGTH >= 1 day and a whole number of hours; EPOCH_ORIGIN aligned to a UTC hour.
///         Proposed default (deploy script + docs/reward-policy.md only): UTC weekly epochs starting
///         Monday 00:00:00 UTC, i.e. EPOCH_ORIGIN = 345600 (1970-01-05T00:00:00Z), EPOCH_LENGTH = 7 days.
///
///         Funding: each router credit is added to the epoch that is CURRENT at settlement time. A fee
///         that lands (is settled) after an epoch closed funds the then-current epoch; closed epochs are
///         never re-opened, so a published root can never become under-funded.
///
///         Roots (one per epoch, covering every asset):
///           None ─propose(publisher, epoch closed)─▶ Proposed ─(CHALLENGE_WINDOW elapses)─▶ Active
///                                                     │
///                                                     └─veto(guardian, before activation)─▶ None
///         An Active root is immutable. The RootPublisher cannot: publish for an open epoch, replace a
///         proposed/active root, shorten the challenge window, or let claims exceed the epoch's funding
///         for an asset (enforced per claim). The guardian can only veto during the window.
///         This is a centrally computed snapshot with a public challenge window — NOT trustless.
///
///         Leaf: keccak256(bytes.concat(keccak256(abi.encode(chainid, address(this), epoch, account,
///         asset, amount)))). Binding chain id + distributor address + epoch prevents cross-chain,
///         cross-deployment and cross-epoch replay; hasClaimed[epoch][account][asset] prevents double claims.
///
///         Zero eligible supply: the publisher proposes root = 0 with totalEligibleWeight = 0. Once
///         active, anyone may move that epoch's funding to `retained[asset]` ("retained pending policy").
///         Unclaimed rewards: the initial unclaimedExpiry is an explicit constructor parameter; the proposed
///         default (PENDING FOUNDER APPROVAL) is 0 = "retained, no expiry". If a policy admin sets a non-zero
///         expiry it applies only to roots proposed afterwards (prospective) and expired remainders also
///         move to `retained`. Retained funds can only be re-allocated to a current-or-future epoch of
///         this same distributor. Nothing here can send funds to the team or anywhere but a claimant.
contract RewardDistributor is AllocationSink, ReentrancyGuard {
    using AssetTransfer for address;

    bytes32 public constant ROOT_PUBLISHER_ROLE = keccak256("ROOT_PUBLISHER_ROLE");
    bytes32 public constant ROOT_GUARDIAN_ROLE = keccak256("ROOT_GUARDIAN_ROLE");
    bytes32 public constant POLICY_ADMIN_ROLE = keccak256("POLICY_ADMIN_ROLE");

    uint256 public constant MIN_EPOCH_LENGTH = 1 days;
    uint256 public constant MIN_CHALLENGE_WINDOW = 1 days;
    uint256 public constant MAX_CHALLENGE_WINDOW = 14 days;
    uint256 public constant MIN_UNCLAIMED_EXPIRY = 90 days;
    /// @notice reallocateRetained may target an epoch starting at most this far ahead (red-team RT-04).
    uint256 public constant MAX_REALLOCATION_HORIZON = 365 days;

    struct EpochRoot {
        bytes32 root;
        bytes32 snapshotHash; // hash of the published snapshot + computation bundle
        uint256 totalEligibleWeight;
        uint64 proposedAt;
        uint64 activatesAt;
        uint64 unclaimedExpiry; // copied from policy at proposal time; 0 = never
        bool proposed;
    }

    uint256 public immutable CHALLENGE_WINDOW;
    uint256 public immutable EPOCH_ORIGIN;
    uint256 public immutable EPOCH_LENGTH;
    uint64 public unclaimedExpiry;
    /// @notice Number of ROOT_GUARDIAN_ROLE holders. See the guardian-set rules on `grantRole`.
    uint256 public guardianCount;

    mapping(uint256 epoch => EpochRoot) private _roots;
    mapping(uint256 epoch => mapping(address asset => uint256)) public funding;
    mapping(uint256 epoch => mapping(address asset => uint256)) public claimed;
    mapping(uint256 epoch => mapping(address asset => uint256)) public retainedOut;
    mapping(uint256 epoch => mapping(address account => mapping(address asset => bool))) public hasClaimed;
    mapping(address asset => uint256) public retained;

    event EpochFunded(uint256 indexed epoch, address indexed asset, uint256 amount, uint256 epochTotal);
    event RootProposed(
        uint256 indexed epoch, bytes32 root, uint256 totalEligibleWeight, bytes32 snapshotHash, uint64 activatesAt
    );
    event RootVetoed(uint256 indexed epoch, bytes32 root, bytes32 reasonHash);
    event Claimed(uint256 indexed epoch, address indexed account, address indexed asset, uint256 amount);
    event RetainedZeroEligible(uint256 indexed epoch, address indexed asset, uint256 amount);
    event UnclaimedExpired(uint256 indexed epoch, address indexed asset, uint256 amount);
    event RetainedReallocated(address indexed asset, uint256 amount, uint256 indexed targetEpoch);
    event UnclaimedExpiryUpdated(uint64 oldExpiry, uint64 newExpiry);

    error InvalidChallengeWindow(uint256 window);
    error InvalidEpochConfig(uint256 origin, uint256 length);
    error EpochNotClosed(uint256 epoch);
    error RootAlreadyProposed(uint256 epoch);
    error InvalidRoot();
    error NotProposed(uint256 epoch);
    error ChallengeWindowOver(uint256 epoch);
    error RootNotActive(uint256 epoch);
    error ZeroEligibleEpoch(uint256 epoch);
    error NotZeroEligibleEpoch(uint256 epoch);
    error AlreadyClaimed(uint256 epoch, address account, address asset);
    error InvalidProof();
    error ClaimExceedsAllocation(uint256 amount, uint256 available);
    error ClaimWindowClosed(uint256 epoch);
    error NoExpiry(uint256 epoch);
    error NotExpired(uint256 epoch);
    error ZeroAmount();
    error InvalidExpiry(uint64 expiry);
    error EpochClosed(uint256 epoch);
    error ExceedsRetained(uint256 amount, uint256 available);
    error ZeroAccount();
    error TargetEpochTooFar(uint256 epoch);
    error NoGuardian();

    /// @param epochOrigin    start of epoch 0, unix seconds, must be a multiple of 3600 (UTC hour).
    /// @param epochLength    seconds, >= 1 day and a multiple of 3600.
    /// @param initialUnclaimedExpiry 0 = retained, no expiry (proposed default); else >= MIN_UNCLAIMED_EXPIRY.
    constructor(
        address admin,
        uint256 challengeWindow,
        uint256 epochOrigin,
        uint256 epochLength,
        uint64 initialUnclaimedExpiry
    ) Roles(admin) {
        if (challengeWindow < MIN_CHALLENGE_WINDOW || challengeWindow > MAX_CHALLENGE_WINDOW) {
            revert InvalidChallengeWindow(challengeWindow);
        }
        if (epochLength < MIN_EPOCH_LENGTH || epochLength % 1 hours != 0 || epochOrigin % 1 hours != 0) {
            revert InvalidEpochConfig(epochOrigin, epochLength);
        }
        if (initialUnclaimedExpiry != 0 && initialUnclaimedExpiry < MIN_UNCLAIMED_EXPIRY) {
            revert InvalidExpiry(initialUnclaimedExpiry);
        }
        CHALLENGE_WINDOW = challengeWindow;
        EPOCH_ORIGIN = epochOrigin;
        EPOCH_LENGTH = epochLength;
        unclaimedExpiry = initialUnclaimedExpiry;
        emit UnclaimedExpiryUpdated(0, initialUnclaimedExpiry);
    }

    // ---------------------------------------------------------------- epochs

    function epochAt(uint256 timestamp) public view returns (uint256) {
        if (timestamp < EPOCH_ORIGIN) return 0;
        return (timestamp - EPOCH_ORIGIN) / EPOCH_LENGTH;
    }

    function currentEpoch() public view returns (uint256) {
        return epochAt(block.timestamp);
    }

    function epochStart(uint256 epoch) public view returns (uint256) {
        return EPOCH_ORIGIN + epoch * EPOCH_LENGTH;
    }

    function epochEnd(uint256 epoch) public view returns (uint256) {
        return epochStart(epoch) + EPOCH_LENGTH;
    }

    function _onCredit(address asset, uint256 amount) internal override {
        uint256 e = currentEpoch();
        funding[e][asset] += amount;
        emit EpochFunded(e, asset, amount, funding[e][asset]);
    }

    // ---------------------------------------------------------------- roots

    function proposeRoot(uint256 epoch, bytes32 root, uint256 totalEligibleWeight, bytes32 snapshotHash)
        external
        onlyRole(ROOT_PUBLISHER_ROLE)
    {
        if (block.timestamp < epochEnd(epoch)) revert EpochNotClosed(epoch);
        if (guardianCount == 0) revert NoGuardian();
        EpochRoot storage r = _roots[epoch];
        if (r.proposed) revert RootAlreadyProposed(epoch);
        if ((totalEligibleWeight == 0) != (root == bytes32(0))) revert InvalidRoot();
        r.root = root;
        r.snapshotHash = snapshotHash;
        r.totalEligibleWeight = totalEligibleWeight;
        r.proposedAt = uint64(block.timestamp);
        r.activatesAt = uint64(block.timestamp + CHALLENGE_WINDOW);
        r.unclaimedExpiry = unclaimedExpiry;
        r.proposed = true;
        emit RootProposed(epoch, root, totalEligibleWeight, snapshotHash, r.activatesAt);
    }

    function vetoRoot(uint256 epoch, bytes32 reasonHash) external onlyRole(ROOT_GUARDIAN_ROLE) {
        EpochRoot storage r = _roots[epoch];
        if (!r.proposed) revert NotProposed(epoch);
        if (block.timestamp >= r.activatesAt) revert ChallengeWindowOver(epoch);
        bytes32 old = r.root;
        delete _roots[epoch];
        emit RootVetoed(epoch, old, reasonHash);
    }

    function isRootActive(uint256 epoch) public view returns (bool) {
        EpochRoot storage r = _roots[epoch];
        return r.proposed && block.timestamp >= r.activatesAt;
    }

    function getRoot(uint256 epoch) external view returns (EpochRoot memory) {
        return _roots[epoch];
    }

    // ---------------------------------------------------------------- claims

    function leafHash(uint256 epoch, address account, address asset, uint256 amount) public view returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(block.chainid, address(this), epoch, account, asset, amount))));
    }

    function available(uint256 epoch, address asset) public view returns (uint256) {
        return funding[epoch][asset] - claimed[epoch][asset] - retainedOut[epoch][asset];
    }

    /// @notice Claim `amount` of `asset` for `account` in `epoch`. Anyone may submit; funds go to `account`.
    ///         A failed transfer reverts the whole claim, so it can be retried later.
    function claim(uint256 epoch, address account, address asset, uint256 amount, bytes32[] calldata proof)
        external
        nonReentrant
    {
        if (account == address(0)) revert ZeroAccount();
        if (amount == 0) revert ZeroAmount();
        EpochRoot storage r = _roots[epoch];
        if (!r.proposed || block.timestamp < r.activatesAt) revert RootNotActive(epoch);
        if (r.totalEligibleWeight == 0) revert ZeroEligibleEpoch(epoch);
        if (r.unclaimedExpiry != 0 && block.timestamp >= uint256(r.activatesAt) + r.unclaimedExpiry) {
            revert ClaimWindowClosed(epoch);
        }
        if (hasClaimed[epoch][account][asset]) revert AlreadyClaimed(epoch, account, asset);
        if (!MerkleProofLib.verify(proof, r.root, leafHash(epoch, account, asset, amount))) revert InvalidProof();
        uint256 avail = available(epoch, asset);
        if (amount > avail) revert ClaimExceedsAllocation(amount, avail);

        hasClaimed[epoch][account][asset] = true;
        claimed[epoch][asset] += amount;
        _debit(asset, amount);
        emit Claimed(epoch, account, asset, amount);
        asset.send(account, amount);
    }

    // ---------------------------------------------------------------- retained ledger

    /// @notice For an active zero-eligible-supply epoch, move its remaining funding to `retained`.
    function retainZeroEligible(uint256 epoch, address asset) external returns (uint256 amount) {
        EpochRoot storage r = _roots[epoch];
        if (!r.proposed || block.timestamp < r.activatesAt) revert RootNotActive(epoch);
        if (r.totalEligibleWeight != 0) revert NotZeroEligibleEpoch(epoch);
        amount = available(epoch, asset);
        if (amount == 0) revert ZeroAmount();
        retainedOut[epoch][asset] += amount;
        retained[asset] += amount;
        emit RetainedZeroEligible(epoch, asset, amount);
    }

    /// @notice If the epoch's root carries a non-zero expiry and it has passed, move the unclaimed
    ///         remainder to `retained`. Never to the team.
    function expireUnclaimed(uint256 epoch, address asset) external returns (uint256 amount) {
        EpochRoot storage r = _roots[epoch];
        if (!r.proposed) revert NotProposed(epoch);
        if (r.unclaimedExpiry == 0) revert NoExpiry(epoch);
        if (block.timestamp < uint256(r.activatesAt) + r.unclaimedExpiry) revert NotExpired(epoch);
        amount = available(epoch, asset);
        if (amount == 0) revert ZeroAmount();
        retainedOut[epoch][asset] += amount;
        retained[asset] += amount;
        emit UnclaimedExpired(epoch, asset, amount);
    }

    /// @notice Re-allocate retained funds to the current or a future epoch (same asset, same bucket).
    function reallocateRetained(address asset, uint256 amount, uint256 targetEpoch) external onlyRole(POLICY_ADMIN_ROLE) {
        if (amount == 0) revert ZeroAmount();
        if (targetEpoch < currentEpoch()) revert EpochClosed(targetEpoch);
        // Funds parked in an epoch that cannot close for decades (or ever: epochEnd overflow) would be
        // frozen. Bound the target to epochs starting within MAX_REALLOCATION_HORIZON.
        if (epochStart(targetEpoch) > block.timestamp + MAX_REALLOCATION_HORIZON) revert TargetEpochTooFar(targetEpoch);
        uint256 avail = retained[asset];
        if (amount > avail) revert ExceedsRetained(amount, avail);
        retained[asset] = avail - amount;
        funding[targetEpoch][asset] += amount;
        emit RetainedReallocated(asset, amount, targetEpoch);
        emit EpochFunded(targetEpoch, asset, amount, funding[targetEpoch][asset]);
    }

    /// @notice 0 = no expiry (default). Non-zero must be >= MIN_UNCLAIMED_EXPIRY. Prospective only.
    function setUnclaimedExpiry(uint64 expiry) external onlyRole(POLICY_ADMIN_ROLE) {
        if (expiry != 0 && expiry < MIN_UNCLAIMED_EXPIRY) revert InvalidExpiry(expiry);
        emit UnclaimedExpiryUpdated(unclaimedExpiry, expiry);
        unclaimedExpiry = expiry;
    }

    // ---------------------------------------------------------------- guardian set (red-team RT-05)

    /// @notice ROOT_GUARDIAN_ROLE is self-governing so that DEFAULT_ADMIN_ROLE cannot remove the only
    ///         check on roots (grant itself ROOT_PUBLISHER, revoke the guardian, pay itself an epoch):
    ///           - while no guardian exists, DEFAULT_ADMIN_ROLE may grant the first one (bootstrap);
    ///           - afterwards only a guardian may grant or revoke guardians;
    ///           - a guardian may always renounce. proposeRoot requires at least one guardian.
    ///         Every other role keeps the default rules (DEFAULT_ADMIN_ROLE grants and revokes).
    function grantRole(bytes32 role, address account) public override {
        if (role != ROOT_GUARDIAN_ROLE) return super.grantRole(role, account);
        bytes32 authority = guardianCount == 0 ? DEFAULT_ADMIN_ROLE : ROOT_GUARDIAN_ROLE;
        if (!hasRole(authority, msg.sender)) revert MissingRole(ROOT_GUARDIAN_ROLE, msg.sender);
        if (account == address(0)) revert ZeroAddress();
        if (_grant(role, account)) ++guardianCount;
    }

    function revokeRole(bytes32 role, address account) public override {
        if (role != ROOT_GUARDIAN_ROLE) return super.revokeRole(role, account);
        if (!hasRole(ROOT_GUARDIAN_ROLE, msg.sender)) revert MissingRole(ROOT_GUARDIAN_ROLE, msg.sender);
        if (_revoke(role, account)) --guardianCount;
    }

    function renounceRole(bytes32 role) public override {
        if (_revoke(role, msg.sender) && role == ROOT_GUARDIAN_ROLE) --guardianCount;
    }
}
