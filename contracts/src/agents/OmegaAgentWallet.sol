// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title OmegaAgentWallet — an account an AI agent can operate within hard limits set by its owner.
/// @notice The OWNER (a person's wallet or a Safe) has full control: withdraw, change the policy, add / revoke agents,
///         pause, run any plain call. An AGENT (a plain key) can only `execute` a batch of calls that pass the policy:
///           - allowlisted (target, selector) rules, optionally pinning an address in the calldata to the wallet or to
///             an allowlisted recipient;
///           - ERC-20 approve only on capped tokens, only to allowlisted spenders, and every allowance set in the
///             batch must be back to 0 when the batch ends;
///           - ERC-20 transfer only on capped tokens and plain ETH only to allowlisted recipients;
///           - never the wallet itself, never delegatecall.
///         Outflows are MEASURED: the ETH balance and every capped token balance are read before and after the batch,
///         and every decrease is charged against that asset's per-transaction and per-period cap. Assets without a cap
///         cannot be moved by an agent. No admin, no upgrade, no ERC-1271 (nothing can pull with a signature).
///         Design: docs/agents/agent-wallets.md.
contract OmegaAgentWallet {
    // ------------------------------------------------------------------------------------------------ constants
    address public constant ETH = address(0);
    uint256 public constant MAX_AGENTS = 8;
    uint256 public constant MAX_ASSETS = 16;
    uint256 public constant MAX_RULES = 32;
    uint256 public constant MAX_LIST = 32;
    uint256 public constant MAX_CALLS = 8;
    uint32 public constant MIN_PERIOD = 1 hours;
    uint32 public constant MAX_PERIOD = 365 days;
    bytes4 internal constant APPROVE = 0x095ea7b3;
    bytes4 internal constant TRANSFER = 0xa9059cbb;

    /// Address check of a rule: None, Self (must be this wallet), Recipient (this wallet or an allowlisted recipient).
    uint8 public constant CHECK_NONE = 0;
    uint8 public constant CHECK_SELF = 1;
    uint8 public constant CHECK_RECIPIENT = 2;

    // ------------------------------------------------------------------------------------------------ types
    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    /// @param check CHECK_NONE / CHECK_SELF / CHECK_RECIPIENT.
    /// @param inTuple false: the address is top-level argument `arg`. true: argument `arg` is the offset of a dynamic
    ///        tuple and the address is its field `field` (for a static tuple, set inTuple false and arg = its first
    ///        word + field: static tuples are encoded in place).
    struct Rule {
        address target;
        bytes4 selector;
        uint8 check;
        bool inTuple;
        uint8 arg;
        uint8 field;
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

    /// Initial policy, applied in the constructor.
    struct Policy {
        AgentConfig[] agents;
        CapConfig[] caps;
        Rule[] rules;
        address[] spenders;
        address[] recipients;
    }

    struct Cap {
        uint128 perTx;
        uint128 perPeriod;
        uint32 period;
        uint64 windowStart;
        uint128 spent;
    }

    struct RuleState {
        bool allowed;
        uint8 check;
        bool inTuple;
        uint8 arg;
        uint8 field;
    }

    // ------------------------------------------------------------------------------------------------ storage
    address public owner;
    address public pendingOwner;
    bool public paused;
    /// Increments on every policy change (lets tools notice a change between a check and a send).
    uint64 public policyNonce;
    uint256 private _lock = 1;

    mapping(address agent => uint64) public agentValidUntil;
    address[] private _agents;

    mapping(address asset => Cap) private _caps;
    /// Capped ERC-20 tokens (ETH is always measured and is not in this list).
    address[] private _assets;
    mapping(address asset => bool) public isCapped;

    mapping(bytes32 key => RuleState) private _rules;
    Rule[] private _ruleList;

    mapping(address => bool) public isSpender;
    address[] private _spenders;
    mapping(address => bool) public isRecipient;
    address[] private _recipients;

    // ------------------------------------------------------------------------------------------------ events
    event Executed(address indexed agent, uint256 calls, bytes32 callsHash);
    event Spent(address indexed asset, uint256 amount, uint256 spentInWindow, uint64 windowStart);
    event AgentSet(address indexed agent, uint64 validUntil);
    event AgentRevoked(address indexed agent);
    event CapSet(address indexed asset, uint128 perTx, uint128 perPeriod, uint32 period);
    event CapRemoved(address indexed asset);
    event WindowReset(address indexed asset);
    event RuleSet(address indexed target, bytes4 indexed selector, uint8 check, bool inTuple, uint8 arg, uint8 field);
    event RuleRemoved(address indexed target, bytes4 indexed selector);
    event SpenderSet(address indexed spender, bool allowed);
    event RecipientSet(address indexed recipient, bool allowed);
    event Paused(bool paused);
    event Withdrawn(address indexed asset, address indexed to, uint256 amount);
    event OwnerCall(address indexed target, uint256 value, bytes4 selector);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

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

    // ------------------------------------------------------------------------------------------------ setup
    constructor(address owner_, Policy memory p) {
        if (owner_ == address(0) || owner_ == address(this)) revert BadConfig();
        owner = owner_;
        emit OwnershipTransferred(address(0), owner_);
        for (uint256 i = 0; i < p.agents.length; ++i) _setAgent(p.agents[i].agent, p.agents[i].validUntil);
        for (uint256 i = 0; i < p.caps.length; ++i) {
            CapConfig memory c = p.caps[i];
            _setCap(c.asset, c.perTx, c.perPeriod, c.period);
        }
        for (uint256 i = 0; i < p.rules.length; ++i) _setRule(p.rules[i]);
        for (uint256 i = 0; i < p.spenders.length; ++i) _setListed(p.spenders[i], true, true);
        for (uint256 i = 0; i < p.recipients.length; ++i) _setListed(p.recipients[i], true, false);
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
        if (paused) revert WalletPaused();
        uint64 until = agentValidUntil[msg.sender];
        if (until == 0) revert NotAgent(msg.sender);
        if (block.timestamp > until) revert AgentExpired(msg.sender, until);
        uint256 n = calls.length;
        if (n == 0 || n > MAX_CALLS) revert BadCallCount(n);

        uint256 na = _assets.length;
        uint256[] memory before = new uint256[](na + 1);
        before[0] = address(this).balance;
        for (uint256 i = 0; i < na; ++i) before[i + 1] = _balanceOf(_assets[i]);

        address[] memory apTok = new address[](n);
        address[] memory apSp = new address[](n);
        uint256 nap;
        results = new bytes[](n);
        for (uint256 i = 0; i < n; ++i) {
            Call calldata c = calls[i];
            (bool isApprove, address spender) = _checkCall(i, c);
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

        uint256 ethAfter = address(this).balance;
        if (ethAfter < before[0]) _spend(ETH, before[0] - ethAfter);
        for (uint256 i = 0; i < na; ++i) {
            address a = _assets[i];
            uint256 b = _balanceOf(a);
            if (b < before[i + 1]) _spend(a, before[i + 1] - b);
        }
        emit Executed(msg.sender, n, keccak256(abi.encode(calls)));
    }

    function _checkCall(uint256 i, Call calldata c) internal view returns (bool isApprove, address spender) {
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
            address a = _word(i, d, 0);
            if (sel == APPROVE) {
                if (!isSpender[a]) revert SpenderNotAllowed(i, a);
                return (true, a);
            }
            if (!isRecipient[a]) revert RecipientNotAllowed(i, a);
            return (false, address(0));
        }
        RuleState memory r = _rules[_key(t, sel)];
        if (!r.allowed) revert CallNotAllowed(i, t, sel);
        if (r.check != CHECK_NONE) {
            address a;
            if (r.inTuple) {
                uint256 ptr = uint256(bytes32(_slice(i, d, uint256(r.arg) * 32)));
                a = _word(i, d, ptr + uint256(r.field) * 32);
            } else {
                a = _word(i, d, uint256(r.arg) * 32);
            }
            if (a != address(this) && (r.check == CHECK_SELF || !isRecipient[a])) revert RecipientNotAllowed(i, a);
        }
        return (false, address(0));
    }

    /// The 32-byte argument word at byte offset `off` of the arguments (after the selector).
    function _slice(uint256 i, bytes calldata d, uint256 off) private pure returns (bytes32 w) {
        if (off > d.length || d.length - 4 < off + 32) revert BadCalldata(i);
        w = bytes32(d[4 + off:36 + off]);
    }

    /// An address argument word with clean upper bits.
    function _word(uint256 i, bytes calldata d, uint256 off) private pure returns (address) {
        uint256 w = uint256(_slice(i, d, off));
        if (w >> 160 != 0) revert BadCalldata(i);
        return address(uint160(w));
    }

    function _spend(address asset, uint256 amount) private {
        Cap storage c = _caps[asset];
        if (amount > c.perTx) revert OverTxCap(asset, amount, c.perTx);
        if (block.timestamp >= uint256(c.windowStart) + c.period) {
            c.windowStart = uint64(block.timestamp);
            c.spent = 0;
        }
        uint256 spent = c.spent;
        if (spent + amount > c.perPeriod) {
            revert OverPeriodCap(asset, amount, c.perPeriod > spent ? c.perPeriod - spent : 0);
        }
        c.spent = uint128(spent + amount);
        emit Spent(asset, amount, spent + amount, c.windowStart);
    }

    // ------------------------------------------------------------------------------------------------ owner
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
        emit CapRemoved(asset);
        _bump();
    }

    function resetWindow(address asset) external onlyOwner {
        Cap storage c = _caps[asset];
        c.spent = 0;
        c.windowStart = uint64(block.timestamp);
        emit WindowReset(asset);
        _bump();
    }

    function setRule(Rule calldata r) external onlyOwner {
        _setRule(r);
        _bump();
    }

    function removeRule(address target, bytes4 selector) external onlyOwner {
        bytes32 k = _key(target, selector);
        if (!_rules[k].allowed) revert BadConfig();
        delete _rules[k];
        uint256 n = _ruleList.length;
        for (uint256 i = 0; i < n; ++i) {
            if (_ruleList[i].target == target && _ruleList[i].selector == selector) {
                _ruleList[i] = _ruleList[n - 1];
                _ruleList.pop();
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

    function cap(address asset)
        external
        view
        returns (uint128 perTx, uint128 perPeriod, uint32 period, uint64 windowStart, uint128 spent)
    {
        Cap memory c = _caps[asset];
        return (c.perTx, c.perPeriod, c.period, c.windowStart, c.spent);
    }

    /// What an agent can still move of `asset` right now: in one transaction, in the current window, and when the
    /// window resets (0 when no window is open).
    function remaining(address asset) external view returns (uint256 perTx, uint256 inWindow, uint64 resetsAt) {
        Cap memory c = _caps[asset];
        bool open = block.timestamp < uint256(c.windowStart) + c.period;
        uint256 spent = open ? c.spent : 0;
        inWindow = c.perPeriod > spent ? c.perPeriod - spent : 0;
        perTx = c.perTx < inWindow ? c.perTx : inWindow;
        resetsAt = open ? uint64(uint256(c.windowStart) + c.period) : 0;
    }

    function rules() external view returns (Rule[] memory) {
        return _ruleList;
    }

    function rule(address target, bytes4 selector) external view returns (RuleState memory) {
        return _rules[_key(target, selector)];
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
        c.perTx = perTx;
        c.perPeriod = perPeriod;
        c.period = period;
        emit CapSet(asset, perTx, perPeriod, period);
    }

    function _setRule(Rule memory r) private {
        if (r.target == address(this) || r.target == address(0) || r.target.code.length == 0) revert BadConfig();
        if (r.selector == APPROVE || r.selector == TRANSFER || r.check > CHECK_RECIPIENT) revert BadConfig();
        bytes32 k = _key(r.target, r.selector);
        if (!_rules[k].allowed) {
            if (_ruleList.length >= MAX_RULES) revert TooMany();
            _ruleList.push(r);
        } else {
            uint256 n = _ruleList.length;
            for (uint256 i = 0; i < n; ++i) {
                if (_ruleList[i].target == r.target && _ruleList[i].selector == r.selector) _ruleList[i] = r;
            }
        }
        _rules[k] = RuleState({allowed: true, check: r.check, inTuple: r.inTuple, arg: r.arg, field: r.field});
        emit RuleSet(r.target, r.selector, r.check, r.inTuple, r.arg, r.field);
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
