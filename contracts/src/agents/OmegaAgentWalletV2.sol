// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title OmegaAgentWalletV2 — an account an AI agent can operate within hard limits set by its owner.
/// @notice Same model as OmegaAgentWallet (v1), with these changes (docs/agents/agent-wallets.md, "Version 2"):
///           1. A ROLLING spend limit: the period is split into 12 buckets; a spend is accepted only if the bucket it
///              falls in plus the 12 buckets before it stay within `perPeriod`. Guarantee: the agent's outflow of an
///              asset in ANY closed time interval of length `period` never exceeds `perPeriod` (v1's fixed window
///              allowed up to 2 x perPeriod across a window boundary). A spend counts for at most
///              13 x ceil(period / 12) seconds (period + 1/12 period, rounded up).
///           2. Human approval above the caps: an agent may `propose` a batch (stored by hash, with an expiry); the
///              owner may `approveProposal` it once (the exact calls, every policy check except the caps) or
///              `rejectProposal` it; the proposing agent may cancel it. Events carry the calls for the UI.
///           3. Rules with up to 4 checks on the calldata (v1: one), and three new checks: LISTED (an allowlisted
///              recipient, never the wallet: for cross-chain recipients), NOTE (a one-time value the owner
///              registered: a privacy-pool precommitment whose secret only the owner knows) and ZERO (a word that
///              must be 0, e.g. the length of a bridge message). This allows a direct Across SpokePool deposit with
///              depositor = the wallet, recipient = an allowlisted address and no message, and privacy-pool deposits
///              whose notes only the owner can withdraw.
///           4. Pay-per-request (x402) with a standard signed authorization: an agent REGISTERS an EIP-3009
///              transferWithAuthorization on chain (`authorizePayment`: a capped token, an allowlisted payee, valid
///              at most until the end of the current spend bucket and for at most 1 hour); it is charged against the
///              token's caps at once, exactly like a transfer, in the bucket it can be settled in, so the rolling
///              guarantee holds for the real settlement times too. ERC-1271
///              `isValidSignature` then answers yes ONLY for the EIP-712 digest of such a registered, uncancelled,
///              unexpired authorization, with a signature by the agent that registered it, while that agent is active
///              and the wallet is not paused. Every other digest (permits, Permit2, Across speed-ups, anything else)
///              is refused, so no signature can move more than the caps allow.
///           5. Everything else as v1: the OWNER (a wallet, a Safe or any contract, e.g. an Omega vault) has full
///              control; an AGENT can only run policy-checked batches; outflows are MEASURED from balances; assets
///              without a cap cannot be moved by an agent; no delegatecall, no self-calls by the agent, allowances set
///              by the agent must be back to 0, two-step ownership, per-agent expiry, pause. No admin, no upgrade.
///         The initial policy is applied by `initialize`, which only the creator can call, once (the factory calls it
///         in the creation transaction; the CREATE2 salt binds the policy).
contract OmegaAgentWalletV2 {
    // ------------------------------------------------------------------------------------------------ constants
    address public constant ETH = address(0);
    uint256 public constant MAX_AGENTS = 8;
    uint256 public constant MAX_ASSETS = 16;
    uint256 public constant MAX_RULES = 32;
    uint256 public constant MAX_LIST = 32;
    uint256 public constant MAX_CALLS = 8;
    uint256 public constant MAX_CHECKS = 4;
    uint32 public constant MIN_PERIOD = 1 hours;
    uint32 public constant MAX_PERIOD = 365 days;
    /// Buckets per period. The window that is checked is the current bucket and the BUCKETS before it.
    uint256 public constant BUCKETS = 12;
    uint256 internal constant RING = BUCKETS + 1;
    uint64 public constant MAX_PROPOSAL_TTL = 7 days;
    bytes4 internal constant APPROVE = 0x095ea7b3;
    bytes4 internal constant TRANSFER = 0xa9059cbb;
    /// EIP-3009 TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256
    /// validBefore,bytes32 nonce): the same type hash in USDC (FiatToken) and USDG (Paxos).
    bytes32 public constant TRANSFER_WITH_AUTHORIZATION_TYPEHASH =
        0x7c7c6cdb67a18743f49ec6fa9b35f50d52ed05cbed4cc592e13b44501c1a2267;
    /// Longest validity of a registered payment authorization (it also ends with the current spend bucket).
    uint64 public constant MAX_PAYMENT_TTL = 1 hours;
    bytes4 internal constant ERC1271_MAGIC = 0x1626ba7e;
    uint256 internal constant HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    uint8 public constant PAYMENT_ACTIVE = 1;
    uint8 public constant PAYMENT_CANCELLED = 2;

    /// Check kinds. SELF: the address is this wallet. RECIPIENT: this wallet or an allowlisted recipient (v1).
    /// LISTED: an allowlisted recipient (never this wallet). NOTE: the word is a one-time value the owner registered
    /// (setNotes); it is used up. ZERO: the word is 0.
    uint8 public constant CHECK_SELF = 1;
    uint8 public constant CHECK_RECIPIENT = 2;
    uint8 public constant CHECK_LISTED = 3;
    uint8 public constant CHECK_NOTE = 4;
    uint8 public constant CHECK_ZERO = 5;

    uint8 public constant PROPOSAL_PENDING = 1;
    uint8 public constant PROPOSAL_EXECUTED = 2;
    uint8 public constant PROPOSAL_REJECTED = 3;
    uint8 public constant PROPOSAL_CANCELLED = 4;

    // ------------------------------------------------------------------------------------------------ types
    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    /// One check on a calldata word. inTuple false: the word is top-level argument `arg`. inTuple true: argument `arg`
    /// is an offset (a dynamic tuple, bytes or array) and the word is the `field`-th word at that offset (for `bytes`,
    /// field 0 is its length). A static tuple is encoded in place: use inTuple false and arg = its first word + field.
    struct Check {
        uint8 kind;
        bool inTuple;
        uint8 arg;
        uint8 field;
    }

    /// A call the agent may make: `target.selector(...)`, if every check passes. No checks = any arguments.
    struct Rule {
        address target;
        bytes4 selector;
        Check[] checks;
    }

    struct CapConfig {
        address asset;
        uint128 perTx;
        uint128 perPeriod;
        uint32 period;
    }

    struct AgentConfig {
        address agent;
        uint64 validUntil;
    }

    /// Initial policy, applied in the constructor. `notes`: one-time values for NOTE checks.
    struct Policy {
        AgentConfig[] agents;
        CapConfig[] caps;
        Rule[] rules;
        address[] spenders;
        address[] recipients;
        uint256[] notes;
    }

    struct Cap {
        uint128 perTx;
        uint128 perPeriod;
        uint32 period;
    }

    /// Spend in bucket `index` (= timestamp / bucket width) of one asset.
    struct Bucket {
        uint64 index;
        uint128 amount;
    }

    /// A registered EIP-3009 authorization (by its EIP-712 digest). It was charged against the caps when registered.
    struct Payment {
        address agent;
        uint64 validBefore;
        uint8 status;
        address token;
    }

    struct Proposal {
        address agent;
        uint64 expiresAt;
        uint8 status;
        uint64 id;
    }

    // ------------------------------------------------------------------------------------------------ storage
    address public owner;
    address public pendingOwner;
    bool public paused;
    /// Increments on every policy change (lets tools notice a change between a check and a send).
    uint64 public policyNonce;
    uint64 public proposalCount;
    uint256 private _lock = 1;
    address private _initializer;

    mapping(address agent => uint64) public agentValidUntil;
    address[] private _agents;

    mapping(address asset => Cap) private _caps;
    mapping(address asset => Bucket[RING]) private _ring;
    /// Capped ERC-20 tokens (ETH is always measured and is not in this list).
    address[] private _assets;
    mapping(address asset => bool) public isCapped;

    /// bit 0: allowed; bits 8..15: number of checks; check i in bits 32+32i: kind | inTuple << 8 | arg << 16 | field << 24.
    mapping(bytes32 key => uint256) private _rules;
    address[] private _ruleTargets;
    bytes4[] private _ruleSelectors;

    mapping(address => bool) public isSpender;
    address[] private _spenders;
    mapping(address => bool) public isRecipient;
    address[] private _recipients;

    /// One-time values for NOTE checks (privacy-pool precommitments made from the owner's secrets).
    mapping(uint256 => bool) public isNote;

    mapping(bytes32 hash => Proposal) public proposals;

    mapping(bytes32 digest => Payment) public payments;

    // ------------------------------------------------------------------------------------------------ events
    event Executed(address indexed agent, uint256 calls, bytes32 callsHash);
    event Spent(address indexed asset, uint256 amount, uint256 usedInWindow);
    event AgentSet(address indexed agent, uint64 validUntil);
    event AgentRevoked(address indexed agent);
    event CapSet(address indexed asset, uint128 perTx, uint128 perPeriod, uint32 period);
    event CapRemoved(address indexed asset);
    event WindowReset(address indexed asset);
    event RuleSet(address indexed target, bytes4 indexed selector, Check[] checks);
    event RuleRemoved(address indexed target, bytes4 indexed selector);
    event SpenderSet(address indexed spender, bool allowed);
    event RecipientSet(address indexed recipient, bool allowed);
    event NoteSet(uint256 indexed note, bool allowed);
    event NoteUsed(uint256 indexed note);
    event Paused(bool paused);
    event Withdrawn(address indexed asset, address indexed to, uint256 amount);
    event OwnerCall(address indexed target, uint256 value, bytes4 selector);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);
    /// A pending request for the owner. `calls` is the exact batch `approveProposal` will run.
    event Proposed(bytes32 indexed hash, address indexed agent, uint64 id, uint64 expiresAt, Call[] calls);
    event ProposalApproved(bytes32 indexed hash, address indexed agent);
    event ProposalRejected(bytes32 indexed hash);
    event ProposalCancelled(bytes32 indexed hash);
    /// A signed payment the agent registered (x402): `digest` is what isValidSignature accepts until validBefore.
    event PaymentAuthorized(
        bytes32 indexed digest,
        address indexed agent,
        address indexed token,
        address to,
        uint256 amount,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce
    );
    event PaymentCancelled(bytes32 indexed digest);

    // ------------------------------------------------------------------------------------------------ errors
    error NotOwner();
    error NotAgent(address caller);
    error AgentExpired(address agent, uint64 validUntil);
    error WalletPaused();
    error Reentrancy();
    error BadCallCount(uint256 n);
    error SelfCall();
    error CallNotAllowed(uint256 index, address target, bytes4 selector);
    error SpenderNotAllowed(uint256 index, address spender);
    error RecipientNotAllowed(uint256 index, address recipient);
    error NoteNotAllowed(uint256 index, uint256 note);
    error NotZero(uint256 index);
    error AssetNotCapped(uint256 index, address asset);
    error BadCalldata(uint256 index);
    error ValueNotAllowed(uint256 index);
    error CallFailed(uint256 index, bytes reason);
    error AllowanceLeft(address token, address spender, uint256 allowance);
    error OverTxCap(address asset, uint256 amount, uint256 perTx);
    error OverPeriodCap(address asset, uint256 amount, uint256 remaining);
    error BalanceReadFailed(address asset);
    error TooMany();
    error BadConfig();
    error TransferFailed(address asset);
    error BadExpiry();
    error ProposalNotPending(bytes32 hash);
    error ProposalExpired(bytes32 hash, uint64 expiresAt);
    error ProposalMismatch(bytes32 hash);
    error PaymentExists(bytes32 digest);
    error PaymentNotActive(bytes32 digest);

    // ------------------------------------------------------------------------------------------------ setup
    /// @dev The policy is applied by `initialize`, called once by the creator (the factory, in the same transaction),
    ///      so the policy code is not duplicated in the creation code.
    constructor(address owner_) {
        if (owner_ == address(0) || owner_ == address(this)) revert BadConfig();
        owner = owner_;
        _initializer = msg.sender;
        emit OwnershipTransferred(address(0), owner_);
    }

    /// @notice Applies the initial policy. Only the creator, only once (the factory calls it right after CREATE2).
    function initialize(Policy calldata p) external {
        if (msg.sender != _initializer) revert NotOwner();
        _initializer = address(0);
        for (uint256 i = 0; i < p.agents.length; ++i) _setAgent(p.agents[i].agent, p.agents[i].validUntil);
        for (uint256 i = 0; i < p.caps.length; ++i) {
            CapConfig calldata c = p.caps[i];
            _setCap(c.asset, c.perTx, c.perPeriod, c.period);
        }
        for (uint256 i = 0; i < p.rules.length; ++i) _setRule(p.rules[i]);
        for (uint256 i = 0; i < p.spenders.length; ++i) _setListed(p.spenders[i], true, true);
        for (uint256 i = 0; i < p.recipients.length; ++i) _setListed(p.recipients[i], true, false);
        for (uint256 i = 0; i < p.notes.length; ++i) _setNote(p.notes[i], true);
    }

    receive() external payable {}

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    // ------------------------------------------------------------------------------------------------ agent
    /// @notice Run a batch of policy-checked calls as this wallet. Reverts as a whole if any call is not allowed,
    ///         fails, leaves an allowance behind, or makes an asset leave above its caps.
    function execute(Call[] calldata calls) external nonReentrant returns (bytes[] memory results) {
        _onlyActiveAgent();
        uint256 n = calls.length;
        if (n == 0 || n > MAX_CALLS) revert BadCallCount(n);

        uint256 na = _assets.length;
        uint256[] memory before = new uint256[](na + 1);
        before[0] = address(this).balance;
        for (uint256 i = 0; i < na; ++i) before[i + 1] = _balanceOf(_assets[i]);

        results = _run(calls);

        uint256 ethAfter = address(this).balance;
        if (ethAfter < before[0]) _spend(ETH, before[0] - ethAfter);
        for (uint256 i = 0; i < na; ++i) {
            address a = _assets[i];
            uint256 b = _balanceOf(a);
            if (b < before[i + 1]) _spend(a, before[i + 1] - b);
        }
        emit Executed(msg.sender, n, keccak256(abi.encode(calls)));
    }

    /// @notice Ask the owner to run a batch that may exceed the caps. Every call must pass the policy (rules,
    ///         allowlists, notes); only the caps are left to the owner. Returns the hash the owner approves.
    function propose(Call[] calldata calls, uint64 expiresAt) external returns (bytes32 hash) {
        _onlyActiveAgent();
        uint256 n = calls.length;
        if (n == 0 || n > MAX_CALLS) revert BadCallCount(n);
        if (expiresAt <= block.timestamp || expiresAt > block.timestamp + MAX_PROPOSAL_TTL) revert BadExpiry();
        for (uint256 i = 0; i < n; ++i) _checkCall(i, calls[i], false);
        uint64 id = ++proposalCount;
        hash = proposalHash(id, calls);
        proposals[hash] = Proposal({agent: msg.sender, expiresAt: expiresAt, status: PROPOSAL_PENDING, id: id});
        emit Proposed(hash, msg.sender, id, expiresAt, calls);
    }

    /// @notice The proposing agent withdraws its own pending proposal.
    function cancelProposal(bytes32 hash) external {
        Proposal storage p = proposals[hash];
        if (p.status != PROPOSAL_PENDING) revert ProposalNotPending(hash);
        if (msg.sender != p.agent) revert NotAgent(msg.sender);
        p.status = PROPOSAL_CANCELLED;
        emit ProposalCancelled(hash);
    }

    /// @notice Register an EIP-3009 transferWithAuthorization from this wallet (x402 `exact`): `token` must be capped,
    ///         `to` allowlisted, validBefore at most `paymentDeadline(token)` (the end of the current spend bucket,
    ///         and at most MAX_PAYMENT_TTL away). The amount is charged against the caps NOW, exactly like a
    ///         transfer, and stays charged even if the payment is never settled or is cancelled (it releases with the
    ///         rolling window). Since a settlement can only happen in the bucket that was charged, the rolling
    ///         guarantee (any interval of length `period`) holds for the real transfer times. Afterwards isValidSignature accepts this digest, signed by the
    ///         calling agent, until validBefore or until it is cancelled, the agent is revoked or the wallet paused.
    function authorizePayment(
        address token,
        address to,
        uint256 amount,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce
    ) external returns (bytes32 digest) {
        _onlyActiveAgent();
        if (!isCapped[token]) revert AssetNotCapped(0, token);
        if (!isRecipient[to]) revert RecipientNotAllowed(0, to);
        if (amount == 0) revert BadConfig();
        if (validBefore <= block.timestamp || validBefore > paymentDeadline(token) || validAfter >= validBefore) {
            revert BadExpiry();
        }
        digest = paymentDigest(token, to, amount, validAfter, validBefore, nonce);
        if (payments[digest].agent != address(0)) revert PaymentExists(digest);
        _spend(token, amount);
        payments[digest] = Payment(msg.sender, uint64(validBefore), PAYMENT_ACTIVE, token);
        emit PaymentAuthorized(digest, msg.sender, token, to, amount, validAfter, validBefore, nonce);
    }

    /// @notice The registering agent or the owner withdraws a registered payment: isValidSignature refuses it from now
    ///         on. What was charged stays charged (a settlement may already have happened).
    function cancelPayment(bytes32 digest) external {
        Payment storage p = payments[digest];
        if (p.status != PAYMENT_ACTIVE) revert PaymentNotActive(digest);
        if (msg.sender != p.agent && msg.sender != owner) revert NotAgent(msg.sender);
        p.status = PAYMENT_CANCELLED;
        emit PaymentCancelled(digest);
    }

    /// @notice ERC-1271. The magic value only for the digest of a registered, active, unexpired payment, with a
    ///         65-byte low-s signature of that digest by the agent that registered it, while that agent is active, the
    ///         token still capped and the wallet not paused. 0xffffffff for everything else.
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        Payment memory p = payments[hash];
        uint64 until = agentValidUntil[p.agent];
        if (
            p.status != PAYMENT_ACTIVE || block.timestamp >= p.validBefore || paused || until == 0
                || block.timestamp > until || !isCapped[p.token] || _recover(hash, signature) != p.agent
        ) return 0xffffffff;
        return ERC1271_MAGIC;
    }

    function _onlyActiveAgent() private view {
        if (paused) revert WalletPaused();
        uint64 until = agentValidUntil[msg.sender];
        if (until == 0) revert NotAgent(msg.sender);
        if (block.timestamp > until) revert AgentExpired(msg.sender, until);
    }

    /// Checks and runs every call, then requires every allowance set in the batch to be 0 again.
    function _run(Call[] calldata calls) private returns (bytes[] memory results) {
        uint256 n = calls.length;
        address[] memory apTok = new address[](n);
        address[] memory apSp = new address[](n);
        uint256 nap;
        results = new bytes[](n);
        for (uint256 i = 0; i < n; ++i) {
            Call calldata c = calls[i];
            (bool isApprove, address spender) = _checkCall(i, c, true);
            if (isApprove) {
                apTok[nap] = c.target;
                apSp[nap] = spender;
                ++nap;
            }
            (bool ok, bytes memory ret) = c.target.call{value: c.value}(c.data);
            if (!ok) revert CallFailed(i, ret);
            results[i] = ret;
        }
        for (uint256 i = 0; i < nap; ++i) {
            uint256 left = _allowance(apTok[i], apSp[i]);
            if (left != 0) revert AllowanceLeft(apTok[i], apSp[i], left);
        }
    }

    function _checkCall(uint256 i, Call calldata c, bool consume) internal returns (bool isApprove, address spender) {
        address t = c.target;
        if (t == address(this)) revert SelfCall();
        bytes calldata d = c.data;
        if (d.length == 0) {
            if (!isRecipient[t]) revert RecipientNotAllowed(i, t);
            return (false, address(0));
        }
        if (d.length < 4) revert BadCalldata(i);
        bytes4 sel = bytes4(d[:4]);
        if (sel == APPROVE || sel == TRANSFER) {
            if (!isCapped[t]) revert AssetNotCapped(i, t);
            if (c.value != 0) revert ValueNotAllowed(i);
            if (d.length != 68) revert BadCalldata(i);
            address a = _addr(i, uint256(_slice(i, d, 0)));
            if (sel == APPROVE) {
                if (!isSpender[a]) revert SpenderNotAllowed(i, a);
                return (true, a);
            }
            if (!isRecipient[a]) revert RecipientNotAllowed(i, a);
            return (false, address(0));
        }
        uint256 r = _rules[_key(t, sel)];
        if (r & 1 == 0) revert CallNotAllowed(i, t, sel);
        uint256 nc = (r >> 8) & 0xff;
        for (uint256 k = 0; k < nc; ++k) _applyCheck(i, d, r >> (32 + 32 * k), consume);
        return (false, address(0));
    }

    /// One packed check (kind | inTuple << 8 | arg << 16 | field << 24) against the calldata of call `i`.
    function _applyCheck(uint256 i, bytes calldata d, uint256 ck, bool consume) private {
        uint8 kind = uint8(ck);
        uint256 w = _checkedWord(i, d, (ck >> 8) & 0xff != 0, (ck >> 16) & 0xff, (ck >> 24) & 0xff);
        if (kind == CHECK_NOTE) {
            if (!isNote[w]) revert NoteNotAllowed(i, w);
            if (consume) {
                isNote[w] = false;
                emit NoteUsed(w);
            }
        } else if (kind == CHECK_ZERO) {
            if (w != 0) revert NotZero(i);
        } else {
            address a = _addr(i, w);
            bool ok = kind == CHECK_SELF
                ? a == address(this)
                : kind == CHECK_RECIPIENT ? (a == address(this) || isRecipient[a]) : isRecipient[a];
            if (!ok) revert RecipientNotAllowed(i, a);
        }
    }

    function _checkedWord(uint256 i, bytes calldata d, bool inTuple, uint256 arg, uint256 field)
        private
        pure
        returns (uint256)
    {
        if (!inTuple) return uint256(_slice(i, d, arg * 32));
        uint256 ptr = uint256(_slice(i, d, arg * 32));
        if (ptr > d.length) revert BadCalldata(i);
        return uint256(_slice(i, d, ptr + field * 32));
    }

    /// The 32-byte argument word at byte offset `off` of the arguments (after the selector).
    function _slice(uint256 i, bytes calldata d, uint256 off) private pure returns (bytes32 w) {
        if (off > d.length || d.length - 4 < off + 32) revert BadCalldata(i);
        w = bytes32(d[4 + off:36 + off]);
    }

    /// An address word with clean upper bits.
    function _addr(uint256 i, uint256 w) private pure returns (address) {
        if (w >> 160 != 0) revert BadCalldata(i);
        return address(uint160(w));
    }

    // ------------------------------------------------------------------------------------------------ rolling limit
    function _spend(address asset, uint256 amount) private {
        Cap memory c = _caps[asset];
        if (amount > c.perTx) revert OverTxCap(asset, amount, c.perTx);
        uint256 idx = block.timestamp / _width(c.period);
        uint256 used = _used(asset, idx);
        if (used + amount > c.perPeriod) {
            revert OverPeriodCap(asset, amount, c.perPeriod > used ? c.perPeriod - used : 0);
        }
        Bucket storage b = _ring[asset][idx % RING];
        if (b.index == idx) {
            b.amount += uint128(amount);
        } else {
            b.index = uint64(idx);
            b.amount = uint128(amount);
        }
        emit Spent(asset, amount, used + amount);
    }

    /// Bucket width: ceil(period / BUCKETS), so BUCKETS buckets cover at least one period.
    function _width(uint32 period) private pure returns (uint256) {
        return (uint256(period) + BUCKETS - 1) / BUCKETS;
    }

    /// Spend in buckets idx - BUCKETS .. idx. Each of those 13 buckets has its own ring slot (idx mod 13).
    function _used(address asset, uint256 idx) private view returns (uint256 used) {
        Bucket[RING] storage ring = _ring[asset];
        for (uint256 j = 0; j < RING; ++j) {
            Bucket memory b = ring[j];
            if (b.amount != 0 && b.index <= idx && b.index + BUCKETS >= idx) used += b.amount;
        }
    }

    function _clearRing(address asset) private {
        Bucket[RING] storage ring = _ring[asset];
        for (uint256 j = 0; j < RING; ++j) {
            if (ring[j].amount != 0 || ring[j].index != 0) delete ring[j];
        }
    }

    // ------------------------------------------------------------------------------------------------ owner
    /// @notice Run a pending proposal once: exactly the proposed calls, before its expiry. Every policy check applies
    ///         (rules, allowlists, notes, no allowance left, no call to the wallet) except the caps; nothing is charged.
    function approveProposal(bytes32 hash, Call[] calldata calls)
        external
        onlyOwner
        nonReentrant
        returns (bytes[] memory results)
    {
        Proposal storage p = proposals[hash];
        if (p.status != PROPOSAL_PENDING) revert ProposalNotPending(hash);
        if (block.timestamp > p.expiresAt) revert ProposalExpired(hash, p.expiresAt);
        if (proposalHash(p.id, calls) != hash) revert ProposalMismatch(hash);
        p.status = PROPOSAL_EXECUTED;
        results = _run(calls);
        emit ProposalApproved(hash, p.agent);
    }

    function rejectProposal(bytes32 hash) external onlyOwner {
        Proposal storage p = proposals[hash];
        if (p.status != PROPOSAL_PENDING) revert ProposalNotPending(hash);
        p.status = PROPOSAL_REJECTED;
        emit ProposalRejected(hash);
    }

    function setAgent(address agent, uint64 validUntil) external onlyOwner {
        _setAgent(agent, validUntil);
        _bump();
    }

    function revokeAgent(address agent) external onlyOwner {
        if (agentValidUntil[agent] == 0) revert BadConfig();
        delete agentValidUntil[agent];
        _removeAddr(_agents, agent);
        emit AgentRevoked(agent);
        _bump();
    }

    /// Changing the period carries what was spent in the last window into the current bucket (it stays spent for
    /// one full new window). Changing only the amounts keeps the buckets.
    function setCap(address asset, uint128 perTx, uint128 perPeriod, uint32 period) external onlyOwner {
        _setCap(asset, perTx, perPeriod, period);
        _bump();
    }

    /// Removes a token's cap (the agent can no longer move it). For ETH it sets the caps to 0.
    function removeCap(address asset) external onlyOwner {
        if (asset != ETH) {
            if (!isCapped[asset]) revert BadConfig();
            isCapped[asset] = false;
            _removeAddr(_assets, asset);
        }
        delete _caps[asset];
        _clearRing(asset);
        emit CapRemoved(asset);
        _bump();
    }

    /// Forgets what was spent: the full perPeriod is available again at once.
    function resetWindow(address asset) external onlyOwner {
        _clearRing(asset);
        emit WindowReset(asset);
        _bump();
    }

    function setRule(Rule calldata r) external onlyOwner {
        _setRule(r);
        _bump();
    }

    function removeRule(address target, bytes4 selector) external onlyOwner {
        bytes32 k = _key(target, selector);
        if (_rules[k] & 1 == 0) revert BadConfig();
        delete _rules[k];
        uint256 n = _ruleTargets.length;
        for (uint256 i = 0; i < n; ++i) {
            if (_ruleTargets[i] == target && _ruleSelectors[i] == selector) {
                _ruleTargets[i] = _ruleTargets[n - 1];
                _ruleSelectors[i] = _ruleSelectors[n - 1];
                _ruleTargets.pop();
                _ruleSelectors.pop();
                break;
            }
        }
        emit RuleRemoved(target, selector);
        _bump();
    }

    function setSpender(address spender, bool allowed) external onlyOwner {
        _setListed(spender, allowed, true);
        _bump();
    }

    function setRecipient(address recipient, bool allowed) external onlyOwner {
        _setListed(recipient, allowed, false);
        _bump();
    }

    /// One-time values for NOTE checks: privacy-pool precommitments derived from secrets only the owner holds.
    function setNotes(uint256[] calldata notes, bool allowed) external onlyOwner {
        for (uint256 i = 0; i < notes.length; ++i) _setNote(notes[i], allowed);
        _bump();
    }

    /// Kill switch: every agent stops until unpaused. Owner functions keep working.
    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit Paused(p);
        _bump();
    }

    /// Withdraw ETH (asset = address(0)) or an ERC-20. Works while paused and with any policy.
    function withdraw(address asset, address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert BadConfig();
        if (asset == ETH) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed(asset);
        } else {
            (bool ok, bytes memory ret) = asset.call(abi.encodeWithSelector(TRANSFER, to, amount));
            if (!ok || (ret.length != 0 && !abi.decode(ret, (bool))) || asset.code.length == 0) {
                revert TransferFailed(asset);
            }
        }
        emit Withdrawn(asset, to, amount);
    }

    /// Any plain call as the wallet (rescue, revoke an allowance, owner-made trades). Never delegatecall.
    function ownerExecute(address target, uint256 value, bytes calldata data)
        external
        onlyOwner
        nonReentrant
        returns (bytes memory ret)
    {
        if (target == address(this)) revert SelfCall();
        bool ok;
        (ok, ret) = target.call{value: value}(data);
        if (!ok) revert CallFailed(0, ret);
        emit OwnerCall(target, value, data.length >= 4 ? bytes4(data[:4]) : bytes4(0));
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
        emit OwnershipTransferStarted(owner, to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner || msg.sender == address(0)) revert NotOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
        _bump();
    }

    // ------------------------------------------------------------------------------------------------ views
    /// The hash a proposal is stored under: binds the chain, this wallet, the proposal id and every call.
    function proposalHash(uint64 id, Call[] calldata calls) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), id, calls));
    }

    /// The latest validBefore `authorizePayment` accepts for `token` now: the end of the current spend bucket of its
    /// cap, at most MAX_PAYMENT_TTL from now (0 for an uncapped token).
    function paymentDeadline(address token) public view returns (uint256 deadline) {
        uint32 period = _caps[token].period;
        if (period == 0) return 0;
        uint256 w = _width(period);
        deadline = (block.timestamp / w + 1) * w;
        if (deadline > block.timestamp + MAX_PAYMENT_TTL) deadline = block.timestamp + MAX_PAYMENT_TTL;
    }

    /// The EIP-712 digest `token` checks for transferWithAuthorization(from = this wallet, ...), with the token's own
    /// DOMAIN_SEPARATOR (USDC, USDG and other EIP-3009 tokens).
    function paymentDigest(
        address token,
        address to,
        uint256 amount,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce
    ) public view returns (bytes32) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSignature("DOMAIN_SEPARATOR()"));
        if (!ok || ret.length != 32) revert BadConfig();
        bytes32 sh = keccak256(
            abi.encode(TRANSFER_WITH_AUTHORIZATION_TYPEHASH, address(this), to, amount, validAfter, validBefore, nonce)
        );
        return keccak256(abi.encodePacked(hex"1901", abi.decode(ret, (bytes32)), sh));
    }

    function agents() external view returns (address[] memory a, uint64[] memory validUntil) {
        a = _agents;
        validUntil = new uint64[](a.length);
        for (uint256 i = 0; i < a.length; ++i) validUntil[i] = agentValidUntil[a[i]];
    }

    function isActiveAgent(address a) external view returns (bool) {
        uint64 u = agentValidUntil[a];
        return !paused && u != 0 && block.timestamp <= u;
    }

    function cappedAssets() external view returns (address[] memory) {
        return _assets;
    }

    function cap(address asset) external view returns (uint128 perTx, uint128 perPeriod, uint32 period) {
        Cap memory c = _caps[asset];
        return (c.perTx, c.perPeriod, c.period);
    }

    /// What an agent can move of `asset` right now: in one transaction and in the rolling window, and when the
    /// oldest spend still counted stops counting (0 when nothing is counted).
    function remaining(address asset) external view returns (uint256 perTx, uint256 inWindow, uint64 nextReleaseAt) {
        Cap memory c = _caps[asset];
        if (c.period == 0) return (0, 0, 0);
        uint256 w = _width(c.period);
        uint256 idx = block.timestamp / w;
        uint256 used = _used(asset, idx);
        inWindow = c.perPeriod > used ? c.perPeriod - used : 0;
        perTx = c.perTx < inWindow ? c.perTx : inWindow;
        uint256 oldest = type(uint256).max;
        Bucket[RING] storage ring = _ring[asset];
        for (uint256 j = 0; j < RING; ++j) {
            Bucket memory b = ring[j];
            if (b.amount != 0 && b.index <= idx && b.index + BUCKETS >= idx && b.index < oldest) oldest = b.index;
        }
        if (oldest != type(uint256).max) nextReleaseAt = uint64((oldest + RING) * w);
    }

    function rules() external view returns (Rule[] memory out) {
        uint256 n = _ruleTargets.length;
        out = new Rule[](n);
        for (uint256 i = 0; i < n; ++i) out[i] = rule(_ruleTargets[i], _ruleSelectors[i]);
    }

    /// The rule for (target, selector); `checks` is empty and the rule is not allowed when it does not exist.
    function rule(address target, bytes4 selector) public view returns (Rule memory r) {
        uint256 v = _rules[_key(target, selector)];
        r.target = target;
        r.selector = selector;
        uint256 nc = (v >> 8) & 0xff;
        r.checks = new Check[](nc);
        for (uint256 k = 0; k < nc; ++k) {
            uint256 ck = v >> (32 + 32 * k);
            r.checks[k] = Check(uint8(ck), (ck >> 8) & 0xff != 0, uint8(ck >> 16), uint8(ck >> 24));
        }
    }

    function isRule(address target, bytes4 selector) external view returns (bool) {
        return _rules[_key(target, selector)] & 1 == 1;
    }

    function spenders() external view returns (address[] memory) {
        return _spenders;
    }

    function recipients() external view returns (address[] memory) {
        return _recipients;
    }

    // ------------------------------------------------------------------------------------------------ internals
    function _bump() private {
        unchecked {
            ++policyNonce;
        }
    }

    function _setAgent(address agent, uint64 validUntil) private {
        if (agent == address(0) || agent == address(this) || validUntil <= block.timestamp) revert BadConfig();
        if (agentValidUntil[agent] == 0) {
            if (_agents.length >= MAX_AGENTS) revert TooMany();
            _agents.push(agent);
        }
        agentValidUntil[agent] = validUntil;
        emit AgentSet(agent, validUntil);
    }

    function _setCap(address asset, uint128 perTx, uint128 perPeriod, uint32 period) private {
        if (period < MIN_PERIOD || period > MAX_PERIOD || perTx > perPeriod || asset == address(this)) {
            revert BadConfig();
        }
        if (asset != ETH && !isCapped[asset]) {
            if (asset.code.length == 0) revert BadConfig();
            if (_assets.length >= MAX_ASSETS) revert TooMany();
            isCapped[asset] = true;
            _assets.push(asset);
            _balanceOf(asset); // must answer balanceOf
        }
        Cap storage c = _caps[asset];
        uint32 old = c.period;
        if (old != 0 && old != period) {
            uint256 carry = _used(asset, block.timestamp / _width(old));
            _clearRing(asset);
            if (carry != 0) {
                uint256 idx = block.timestamp / _width(period);
                _ring[asset][idx % RING] = Bucket(uint64(idx), uint128(carry));
            }
        }
        c.perTx = perTx;
        c.perPeriod = perPeriod;
        c.period = period;
        emit CapSet(asset, perTx, perPeriod, period);
    }

    function _setRule(Rule calldata r) private {
        if (r.target == address(this) || r.target == address(0) || r.target.code.length == 0) revert BadConfig();
        if (r.selector == APPROVE || r.selector == TRANSFER) revert BadConfig();
        uint256 nc = r.checks.length;
        if (nc > MAX_CHECKS) revert BadConfig();
        uint256 v = 1 | (nc << 8);
        for (uint256 k = 0; k < nc; ++k) {
            Check calldata c = r.checks[k];
            if (c.kind < CHECK_SELF || c.kind > CHECK_ZERO) revert BadConfig();
            uint256 ck = uint256(c.kind) | (c.inTuple ? 1 << 8 : 0) | (uint256(c.arg) << 16) | (uint256(c.field) << 24);
            v |= ck << (32 + 32 * k);
        }
        bytes32 key = _key(r.target, r.selector);
        if (_rules[key] & 1 == 0) {
            if (_ruleTargets.length >= MAX_RULES) revert TooMany();
            _ruleTargets.push(r.target);
            _ruleSelectors.push(r.selector);
        }
        _rules[key] = v;
        emit RuleSet(r.target, r.selector, r.checks);
    }

    function _setListed(address a, bool allowed, bool spender) private {
        if (a == address(0) || a == address(this)) revert BadConfig();
        mapping(address => bool) storage m = spender ? isSpender : isRecipient;
        address[] storage l = spender ? _spenders : _recipients;
        if (allowed && !m[a]) {
            if (l.length >= MAX_LIST) revert TooMany();
            l.push(a);
        } else if (!allowed && m[a]) {
            _removeAddr(l, a);
        }
        m[a] = allowed;
        if (spender) emit SpenderSet(a, allowed);
        else emit RecipientSet(a, allowed);
    }

    function _setNote(uint256 note, bool allowed) private {
        if (note == 0) revert BadConfig();
        isNote[note] = allowed;
        emit NoteSet(note, allowed);
    }

    function _removeAddr(address[] storage l, address a) private {
        uint256 n = l.length;
        for (uint256 i = 0; i < n; ++i) {
            if (l[i] == a) {
                l[i] = l[n - 1];
                l.pop();
                return;
            }
        }
    }

    function _key(address target, bytes4 selector) private pure returns (bytes32) {
        return keccak256(abi.encodePacked(target, selector));
    }

    /// ecrecover of a 65-byte (r, s, v) signature; address(0) for anything malformed or with a high s.
    function _recover(bytes32 hash, bytes calldata sig) private pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > HALF_N || (v != 27 && v != 28)) return address(0);
        return ecrecover(hash, v, r, s);
    }

    function _balanceOf(address token) private view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!ok || ret.length < 32) revert BalanceReadFailed(token);
        return abi.decode(ret, (uint256));
    }

    function _allowance(address token, address spender) private view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0xdd62ed3e, address(this), spender));
        if (!ok || ret.length < 32) revert BalanceReadFailed(token);
        return abi.decode(ret, (uint256));
    }
}
