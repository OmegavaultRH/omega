// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {OmegaAgentWalletV2 as W} from "../../src/agents/OmegaAgentWalletV2.sol";
import {OmegaAgentWalletFactoryV2} from "../../src/agents/OmegaAgentWalletFactoryV2.sol";
import {PrivacyPoolBase} from "../../src/privacy/PrivacyPoolBase.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {OmegaVaultFactory} from "../../src/vault/OmegaVaultFactory.sol";
import {OmegaVaultFactoryStaged} from "../../src/vault/OmegaVaultFactoryStaged.sol";
import {OmegaVaultTypes as T} from "../../src/vault/OmegaVaultTypes.sol";
import {OmegaUniversalSwapAdapter as U} from "../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaSwapRouter as R} from "../../src/dex/OmegaSwapRouter.sol";
import {ForkBlocks} from "../utils/ForkBlocks.sol";

interface IERC20F {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function allowance(address, address) external view returns (uint256);
}

/// FORK TESTS — an OmegaAgentWalletV2 against the LIVE contracts of a chain: the Across SpokePool (direct deposit),
/// the Omega privacy pools (ETH and stablecoin, classical and quantum), the Omega swap router (4663), and an Omega
/// vault (ML-DSA-65, the deployed verifier and vault factory) as the wallet's owner. Synthetic owner and agent; vault
/// keys are TEST KEYS from public seeds (script/deploy/mldsa-testkey.mjs). Nothing leaves the local EVM.
/// The rules are the defaults of packages/chain/src/agentWalletV2.ts (agentWalletV2DefaultRules).
abstract contract AgentWalletV2ForkBase is Test {
    uint256 internal constant SNARK_R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint256 internal constant TX_GAS_CAP = 16_777_216; // Base's per-transaction gas cap (2^24)

    struct Net {
        address spoke;
        address weth;
        address stable;
        address poolEth;
        address poolStable;
        address qPoolEth;
        address qPoolStable;
        address swapRouter;
        address vaultFactory; // OmegaVaultFactory (one transaction) or OmegaVaultFactoryStaged (two)
        bool stagedVaults;
        address verifier;
        uint256 destChainId;
        address destWeth;
        address destStable;
    }

    bool internal forked;
    Net internal n;
    OmegaAgentWalletFactoryV2 internal factory;
    W internal w;
    address internal owner = makeAddr("agent-v2-owner");
    address internal agent = makeAddr("agent-v2-agent");
    address internal relayer = makeAddr("agent-v2-relayer");
    uint256[] internal notes;

    uint128 internal constant ETH_TX = 0.01 ether;
    uint128 internal constant ETH_DAY = 0.02 ether;
    uint128 internal constant ST_TX = 10e6;
    uint128 internal constant ST_DAY = 20e6;

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    /// Selects the fork; returns false when the suite is not enabled.
    function _fork() internal virtual returns (bool);
    function _net() internal virtual returns (Net memory);

    function setUp() public {
        if (!vm.envOr("OMEGA_FORK", false)) return;
        if (!_fork()) return;
        forked = true;
        n = _net();
        for (uint256 i = 1; i <= 6; ++i) {
            notes.push(uint256(keccak256(abi.encode("agent-v2-fork-note", block.chainid, i))) % SNARK_R);
        }
        factory = new OmegaAgentWalletFactoryV2();
        uint256 g = gasleft();
        w = W(payable(factory.createWallet(owner, bytes32("fork-v2"), _policy(owner))));
        console2.log("AgentWalletV2Gas fork createWallet (default rules)", g - gasleft());
        vm.deal(address(w), 1 ether);
        deal(n.stable, address(w), 100e6);
        assertEq(IERC20F(n.stable).balanceOf(address(w)), 100e6, "stablecoin dealt");
    }

    // ------------------------------------------------------------------------------------------------ policy (defaults)
    function _c(uint8 kind, bool inTuple, uint8 arg, uint8 field) internal pure returns (W.Check memory) {
        return W.Check(kind, inTuple, arg, field);
    }

    function _policy(address own) internal returns (W.Policy memory p) {
        p.agents = new W.AgentConfig[](1);
        p.agents[0] = W.AgentConfig(agent, uint64(block.timestamp + 30 days));
        p.caps = new W.CapConfig[](2);
        p.caps[0] = W.CapConfig(address(0), ETH_TX, ETH_DAY, 1 days);
        p.caps[1] = W.CapConfig(n.stable, ST_TX, ST_DAY, 1 days);
        uint256 nr = n.swapRouter == address(0) ? 6 : 8;
        p.rules = new W.Rule[](nr);
        W.Check[] memory spoke = new W.Check[](3);
        spoke[0] = _c(1, false, 0, 0); // depositor = the wallet (refunds)
        spoke[1] = _c(3, false, 1, 0); // recipient = an allowlisted recipient
        spoke[2] = _c(5, true, 11, 0); // message empty
        p.rules[0] = W.Rule(n.spoke, 0x7b939232, spoke);
        p.rules[1] = W.Rule(n.spoke, 0xad5425c6, spoke);
        W.Check[] memory note = new W.Check[](1);
        note[0] = _c(4, false, 2, 0);
        p.rules[2] = W.Rule(n.poolEth, PrivacyPoolBase.deposit.selector, note);
        p.rules[3] = W.Rule(n.poolStable, PrivacyPoolBase.deposit.selector, note);
        p.rules[4] = W.Rule(n.qPoolEth, PrivacyPoolBase.deposit.selector, note);
        p.rules[5] = W.Rule(n.qPoolStable, PrivacyPoolBase.deposit.selector, note);
        if (n.swapRouter != address(0)) {
            W.Check[] memory self = new W.Check[](1);
            self[0] = _c(1, true, 0, 8);
            p.rules[6] = W.Rule(n.swapRouter, R.swap.selector, self);
            p.rules[7] = W.Rule(n.swapRouter, R.swapToEth.selector, self);
        }
        p.spenders = new address[](n.swapRouter == address(0) ? 3 : 4);
        p.spenders[0] = n.spoke;
        p.spenders[1] = n.poolStable;
        p.spenders[2] = n.qPoolStable;
        if (n.swapRouter != address(0)) p.spenders[3] = n.swapRouter;
        p.recipients = new address[](1);
        p.recipients[0] = own == owner ? owner : makeAddr("agent-v2-vault-recipient");
        p.notes = notes;
    }

    // ------------------------------------------------------------------------------------------------ helpers
    function _one(W.Call memory c) internal pure returns (W.Call[] memory cs) {
        cs = new W.Call[](1);
        cs[0] = c;
    }

    function _two(W.Call memory a, W.Call memory b) internal pure returns (W.Call[] memory cs) {
        cs = new W.Call[](2);
        cs[0] = a;
        cs[1] = b;
    }

    function _exec(W.Call[] memory cs) internal returns (uint256 used) {
        vm.prank(agent);
        uint256 g = gasleft();
        w.execute(cs);
        used = g - gasleft();
    }

    // ------------------------------------------------------------------------------------------------ x402 (EIP-3009)
    /// A signed x402 payment from the wallet with the chain's LIVE stablecoin (USDC FiatToken v2.2 on Base, USDG on
    /// 4663): the agent registers it (charged against the caps), signs the digest, and a facilitator settles it with
    /// the token's own transferWithAuthorization (bytes signature: ERC-1271). Another payee, another amount and a
    /// permit for the wallet are refused by the live token; a replay (bytes or v, r, s overload) moves nothing.
    function test_fork_v2_x402SignedPayment() public onlyFork {
        address payee = makeAddr("x402-payee");
        address facilitator = makeAddr("x402-facilitator");
        uint256 agentKey = uint256(keccak256(abi.encodePacked("agent-v2-agent")));
        assertEq(vm.addr(agentKey), agent);
        vm.prank(owner);
        w.setRecipient(payee, true);
        _pva = block.timestamp - 1;
        _pvb = block.timestamp + 5 minutes;
        _pnonce = keccak256("x402-fork-nonce");
        vm.prank(agent);
        uint256 g = gasleft();
        bytes32 d = w.authorizePayment(n.stable, payee, 1e6, _pva, _pvb, _pnonce);
        uint256 regGas = g - gasleft();
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentKey, d);
        bytes memory sig = abi.encodePacked(r, s, v);
        vm.startPrank(facilitator);
        // wrong payee / amount: the live token computes another digest, the wallet refuses it
        assertFalse(_twa(facilitator, 1e6, sig), "another payee");
        assertFalse(_twa(payee, 2e6, sig), "another amount");
        g = gasleft();
        assertTrue(_twa(payee, 1e6, sig), "settled through ERC-1271");
        uint256 settleGas = g - gasleft();
        // replay: USDC reverts; USDG (Paxos) returns without moving anything (emits AuthorizationAlreadyUsed)
        _twa(payee, 1e6, sig);
        n.stable.call(abi.encodeWithSignature(TWA_VRS, address(w), payee, 1e6, _pva, _pvb, _pnonce, v, r, s));
        assertEq(IERC20F(n.stable).balanceOf(payee), 1e6, "replay moved nothing");
        assertFalse(_permit(agentKey, facilitator), "permit refused");
        vm.stopPrank();
        assertEq(IERC20F(n.stable).balanceOf(payee), 1e6);
        assertEq(IERC20F(n.stable).balanceOf(address(w)), 99e6);
        assertEq(IERC20F(n.stable).allowance(address(w), facilitator), 0);
        (, uint256 inWindow,) = w.remaining(n.stable);
        assertEq(inWindow, ST_DAY - 1e6, "charged once, at registration");
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, n.stable, ST_TX + 1, ST_TX));
        w.authorizePayment(n.stable, payee, ST_TX + 1, _pva, _pvb, keccak256("x402-fork-nonce-2"));
        console2.log("AgentWalletV2Gas fork authorizePayment", regGas);
        console2.log("AgentWalletV2Gas fork transferWithAuthorization (ERC-1271, live token)", settleGas);
    }

    uint256 internal _pva;
    uint256 internal _pvb;
    bytes32 internal _pnonce;

    function _twa(address to, uint256 amt, bytes memory sig) internal returns (bool ok) {
        (ok,) = n.stable.call(abi.encodeWithSignature(TWA_BYTES, address(w), to, amt, _pva, _pvb, _pnonce, sig));
    }

    /// A permit (EIP-2612, bytes signature) for the wallet, signed by its own agent.
    function _permit(uint256 key, address spender) internal returns (bool ok) {
        bytes32 ph = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                address(w),
                spender,
                type(uint256).max,
                0,
                _pvb
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked(hex"1901", _domain(n.stable), ph)));
        (ok,) = n.stable
            .call(
                abi.encodeWithSignature(
                    "permit(address,address,uint256,uint256,bytes)",
                    address(w),
                    spender,
                    type(uint256).max,
                    _pvb,
                    abi.encodePacked(r, s, v)
                )
            );
    }

    string internal constant TWA_BYTES =
        "transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)";
    string internal constant TWA_VRS =
        "transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)";

    function _domain(address token) internal view returns (bytes32 ds) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSignature("DOMAIN_SEPARATOR()"));
        require(ok && ret.length == 32, "DOMAIN_SEPARATOR");
        ds = abi.decode(ret, (bytes32));
    }

    /// depositV3 (sel 0x7b939232) or deposit with bytes32 addresses (sel 0xad5425c6): the same word layout.
    function _spokeData(
        bytes4 sel,
        address depositor,
        address recipient,
        address tIn,
        address tOut,
        uint256 amt,
        bytes memory message
    ) internal view returns (bytes memory) {
        bytes memory head = abi.encode(depositor, recipient, tIn, tOut, amt, amt * 99 / 100);
        bytes memory tail = abi.encode(
            n.destChainId,
            address(0),
            uint32(block.timestamp),
            uint32(block.timestamp + 1 hours),
            uint32(0),
            uint256(12 * 32)
        );
        return
            bytes.concat(
                sel, head, tail, abi.encode(message.length), message, new bytes((32 - message.length % 32) % 32)
            );
    }

    function _poolDeposit(address pool, address asset, uint256 amt, uint256 note)
        internal
        pure
        returns (W.Call memory)
    {
        return W.Call(pool, asset == address(0) ? amt : 0, abi.encodeCall(PrivacyPoolBase.deposit, (asset, amt, note)));
    }

    // ------------------------------------------------------------------------------------------------ Across SpokePool
    function test_fork_v2_spokeDirectDeposit() public onlyFork {
        // native ETH: depositor = wallet, recipient = owner, no message
        uint256 s0 = IERC20F(n.weth).balanceOf(n.spoke);
        uint256 g = _exec(
            _one(
                W.Call(
                    n.spoke, 0.005 ether, _spokeData(0x7b939232, address(w), owner, n.weth, n.destWeth, 0.005 ether, "")
                )
            )
        );
        console2.log("AgentWalletV2Gas fork execute SpokePool depositV3 (ETH)", g);
        assertLt(g + 50_000, TX_GAS_CAP);
        assertEq(IERC20F(n.weth).balanceOf(n.spoke) - s0, 0.005 ether, "the live SpokePool took the deposit");
        (, uint256 left,) = w.remaining(address(0));
        assertEq(left, ETH_DAY - 0.005 ether);

        // stablecoin with the bytes32 `deposit` entry point: approve exact + deposit
        uint256 u0 = IERC20F(n.stable).balanceOf(n.spoke);
        g = _exec(
            _two(
                W.Call(n.stable, 0, abi.encodeCall(IERC20F.approve, (n.spoke, 5e6))),
                W.Call(n.spoke, 0, _spokeData(0xad5425c6, address(w), owner, n.stable, n.destStable, 5e6, ""))
            )
        );
        console2.log("AgentWalletV2Gas fork execute approve + SpokePool deposit (stablecoin)", g);
        assertEq(IERC20F(n.stable).balanceOf(n.spoke) - u0, 5e6);

        // refusals: stranger recipient, stranger refund address, a message, over the cap
        address stranger = makeAddr("stranger");
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 0, stranger));
        w.execute(
            _one(
                W.Call(
                    n.spoke,
                    0.001 ether,
                    _spokeData(0x7b939232, address(w), stranger, n.weth, n.destWeth, 0.001 ether, "")
                )
            )
        );
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 0, stranger));
        w.execute(
            _one(
                W.Call(
                    n.spoke, 0.001 ether, _spokeData(0x7b939232, stranger, owner, n.weth, n.destWeth, 0.001 ether, "")
                )
            )
        );
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.NotZero.selector, 0));
        w.execute(
            _one(
                W.Call(
                    n.spoke,
                    0.001 ether,
                    _spokeData(0x7b939232, address(w), owner, n.weth, n.destWeth, 0.001 ether, hex"01")
                )
            )
        );
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(0), 0.011 ether, ETH_TX));
        w.execute(
            _one(
                W.Call(
                    n.spoke, 0.011 ether, _spokeData(0x7b939232, address(w), owner, n.weth, n.destWeth, 0.011 ether, "")
                )
            )
        );
    }

    // ------------------------------------------------------------------------------------------------ privacy pools
    function test_fork_v2_privacyDepositsAndRollingCap() public onlyFork {
        PrivacyPoolBase pe = PrivacyPoolBase(payable(n.poolEth));
        PrivacyPoolBase ps = PrivacyPoolBase(payable(n.poolStable));
        PrivacyPoolBase qe = PrivacyPoolBase(payable(n.qPoolEth));
        uint256 g = _exec(_one(_poolDeposit(n.poolEth, address(0), 0.004 ether, notes[0])));
        console2.log("AgentWalletV2Gas fork execute privacy pool ETH deposit", g);
        assertLt(g + 50_000, TX_GAS_CAP);
        assertTrue(pe.usedPrecommitments(notes[0]));
        assertFalse(w.isNote(notes[0]));
        g = _exec(
            _two(
                W.Call(n.stable, 0, abi.encodeCall(IERC20F.approve, (n.poolStable, 5e6))),
                _poolDeposit(n.poolStable, n.stable, 5e6, notes[1])
            )
        );
        console2.log("AgentWalletV2Gas fork execute approve + privacy pool stablecoin deposit", g);
        assertTrue(ps.usedPrecommitments(notes[1]));
        assertEq(IERC20F(n.stable).allowance(address(w), n.poolStable), 0);
        _exec(_one(_poolDeposit(n.qPoolEth, address(0), 0.006 ether, notes[2])));
        assertTrue(qe.usedPrecommitments(notes[2]));

        // a precommitment the agent made up (it would know the secret): refused
        uint256 own = uint256(keccak256("agent-made-note")) % SNARK_R;
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.NoteNotAllowed.selector, 0, own));
        w.execute(_one(_poolDeposit(n.poolEth, address(0), 0.002 ether, own)));

        // rolling cap: 0.004 + 0.006 spent; 0.01 more fills the day; nothing more until the first bucket leaves
        _exec(_one(_poolDeposit(n.poolEth, address(0), 0.01 ether, notes[3])));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverPeriodCap.selector, address(0), 0.002 ether, 0));
        w.execute(_one(_poolDeposit(n.poolEth, address(0), 0.002 ether, notes[4])));
        vm.warp(block.timestamp + 1 days + 1); // v1's window would have reset by now
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverPeriodCap.selector, address(0), 0.002 ether, 0));
        w.execute(_one(_poolDeposit(n.poolEth, address(0), 0.002 ether, notes[4])));
        (,, uint64 rel) = w.remaining(address(0));
        vm.warp(rel);
        _exec(_one(_poolDeposit(n.poolEth, address(0), 0.002 ether, notes[4])));
    }

    function test_fork_v2_overCapProposalApprovedByOwner() public onlyFork {
        W.Call[] memory cs = _one(_poolDeposit(n.poolEth, address(0), 0.05 ether, notes[5]));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.OverTxCap.selector, address(0), 0.05 ether, ETH_TX));
        w.execute(cs);
        vm.prank(agent);
        bytes32 h = w.propose(cs, uint64(block.timestamp + 1 days));
        vm.prank(owner);
        uint256 g = gasleft();
        w.approveProposal(h, cs);
        console2.log("AgentWalletV2Gas fork approveProposal (pool deposit 0.05 ETH)", g - gasleft());
        assertTrue(PrivacyPoolBase(payable(n.poolEth)).usedPrecommitments(notes[5]));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(W.ProposalNotPending.selector, h));
        w.approveProposal(h, cs);
    }

    // ------------------------------------------------------------------------------------------------ an Omega vault as owner
    /// The vault makes plain calls through its EXECUTE action (an allowlisted target + selector, ML-DSA-65 signed), so
    /// it can own an agent wallet: allow `setPaused` and `approveProposal` on the wallet, pause it, and approve an
    /// over-cap request. Every vault transaction stays below 2^24 gas.
    function test_fork_v2_vaultOwnsAgentWallet() public onlyFork {
        (OmegaVault vault, bytes memory pk) = _createVault();
        W vw = W(payable(factory.createWallet(address(vault), bytes32("vault-owned"), _policy(address(vault)))));
        assertEq(vw.owner(), address(vault));
        vm.deal(address(vw), 1 ether);
        bytes32 dkh = keccak256(pk);

        _vaultTx(
            vault,
            pk,
            _permission(dkh, address(vw), W.setPaused.selector, 0),
            "",
            "vault SET_CALL_PERMISSION(setPaused) tx gas"
        );
        _vaultTx(
            vault,
            pk,
            _permission(dkh, address(vw), W.approveProposal.selector, 1),
            "",
            "vault SET_CALL_PERMISSION(approveProposal) tx gas"
        );

        // the agent asks for an over-cap send to the vault's allowlisted recipient; the vault approves it
        address rcpt = makeAddr("agent-v2-vault-recipient");
        W.Call[] memory cs = _one(W.Call(rcpt, 0.3 ether, ""));
        vm.prank(agent);
        bytes32 h = vw.propose(cs, uint64(block.timestamp + 1 days));
        bytes memory data = abi.encodeCall(W.approveProposal, (h, cs));
        _vaultTx(vault, pk, _executeAction(dkh, address(vw), data, 2), data, "vault EXECUTE approveProposal tx gas");
        assertEq(rcpt.balance, 0.3 ether);

        // the vault pauses the wallet: the agent stops
        data = abi.encodeCall(W.setPaused, (true));
        _vaultTx(vault, pk, _executeAction(dkh, address(vw), data, 3), data, "vault EXECUTE setPaused(true) tx gas");
        assertTrue(vw.paused());
        vm.prank(agent);
        vm.expectRevert(W.WalletPaused.selector);
        vw.execute(_one(W.Call(rcpt, 0.001 ether, "")));
        // nobody else can act for the vault
        vm.prank(relayer);
        vm.expectRevert(W.NotOwner.selector);
        vw.setPaused(false);
    }

    function _permission(bytes32 dkh, address target, bytes4 sel, uint256 nonce)
        internal
        view
        returns (T.Action memory a)
    {
        a.actionType = T.SET_CALL_PERMISSION;
        a.deviceKeyHash = dkh;
        a.amount = 1;
        a.target = target;
        a.extra = bytes32(sel);
        a.nonce = nonce;
        a.expiry = uint64(block.timestamp + 1 hours);
    }

    function _executeAction(bytes32 dkh, address target, bytes memory data, uint256 nonce)
        internal
        view
        returns (T.Action memory a)
    {
        a.actionType = T.EXECUTE;
        a.deviceKeyHash = dkh;
        a.target = target;
        a.dataHash = keccak256(data);
        a.nonce = nonce;
        a.expiry = uint64(block.timestamp + 1 hours);
    }

    /// Submits a signed vault action as a relayer and asserts the whole transaction (execution + 21,000 + calldata)
    /// is below Base's 2^24 cap.
    function _vaultTx(OmegaVault vault, bytes memory pk, T.Action memory a, bytes memory data, string memory label)
        internal
    {
        T.Auth memory auth = T.Auth(pk, _mldsaDigest("agent-v2-device", vault.actionDigest(a)), 0);
        bytes memory cd = a.actionType == T.EXECUTE
            ? abi.encodeCall(OmegaVault.execute, (a, auth, data))
            : abi.encodeCall(OmegaVault.setCallPermission, (a, auth));
        vm.prank(relayer);
        uint256 g = gasleft();
        (bool ok, bytes memory ret) = address(vault).call(cd);
        g = g - gasleft() + 21_000 + _calldataGas(cd);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        console2.log(label, g);
        assertLt(g, TX_GAS_CAP, "below the 2^24 per-transaction gas cap");
    }

    function _calldataGas(bytes memory cd) internal pure returns (uint256 gas_) {
        for (uint256 i; i < cd.length; i++) gas_ += cd[i] == 0 ? 4 : 16;
    }

    function _createVault() internal returns (OmegaVault vault, bytes memory devPk) {
        devPk = _mldsa("pk", "agent-v2-device", "");
        bytes memory recPk = _mldsa("pk", "agent-v2-recovery", "");
        address creator = makeAddr("agent-v2-vault-creator");
        if (n.stagedVaults) {
            OmegaVaultFactoryStaged f = OmegaVaultFactoryStaged(n.vaultFactory);
            OmegaVaultFactoryStaged.VaultParams memory p = OmegaVaultFactoryStaged.VaultParams(
                keccak256(devPk), keccak256(recPk), keccak256("agent-v2-challenge"), 7 days, bytes32("agent-v2")
            );
            T.KeyProof memory d =
                T.KeyProof(devPk, _mldsaDigest("agent-v2-device", f.possessionDigest(creator, p, T.ROLE_DEVICE)));
            T.KeyProof memory r =
                T.KeyProof(recPk, _mldsaDigest("agent-v2-recovery", f.possessionDigest(creator, p, T.ROLE_RECOVERY)));
            vm.prank(creator);
            assertEq(f.submitProof(p, T.ROLE_DEVICE, d), address(0));
            vm.prank(creator);
            vault = OmegaVault(payable(f.submitProof(p, T.ROLE_RECOVERY, r)));
        } else {
            OmegaVaultFactory f = OmegaVaultFactory(n.vaultFactory);
            bytes32 ch = keccak256("agent-v2-challenge");
            address predicted = f.predictVault(keccak256(devPk), keccak256(recPk), 7 days, bytes32("agent-v2"));
            OmegaVaultFactory.CreateParams memory p;
            p.device = T.KeyProof(
                devPk,
                _mldsaDigest("agent-v2-device", T.possessionDigest(predicted, T.ROLE_DEVICE, keccak256(devPk), ch))
            );
            p.recovery = T.KeyProof(
                recPk,
                _mldsaDigest("agent-v2-recovery", T.possessionDigest(predicted, T.ROLE_RECOVERY, keccak256(recPk), ch))
            );
            p.challengeHash = ch;
            p.recoveryDelay = 7 days;
            p.userSalt = bytes32("agent-v2");
            vm.prank(creator);
            vault = OmegaVault(payable(f.createVault(p)));
            assertEq(address(vault), predicted);
        }
        assertEq(address(vault.verifier()), n.verifier, "the deployed ML-DSA-65 verifier");
    }

    /// TEST KEYS from public seed strings (script/deploy/mldsa-testkey.mjs): pk | sign <digest>.
    function _mldsa(string memory cmd, string memory label, string memory arg) internal returns (bytes memory) {
        string[] memory a = new string[](bytes(arg).length == 0 ? 4 : 5);
        a[0] = "node";
        a[1] = "script/deploy/mldsa-testkey.mjs";
        a[2] = cmd;
        a[3] = label;
        if (bytes(arg).length != 0) a[4] = arg;
        return vm.ffi(a);
    }

    function _mldsaDigest(string memory label, bytes32 digest) internal returns (bytes memory) {
        return _mldsa("sign", label, vm.toString(digest));
    }
}

/// Base (8453). OMEGA_FORK=1 forge test --match-contract AgentWalletV2BaseFork --ffi -vv
/// RPC: OMEGA_BASE_FORK_RPC (e.g. a local `anvil --fork-url https://mainnet.base.org`), else base_mainnet.
contract AgentWalletV2BaseFork is AgentWalletV2ForkBase {
    function _fork() internal override returns (bool) {
        ForkBlocks.select(vm.envOr("OMEGA_BASE_FORK_RPC", string("base_mainnet")), 8453);
        require(block.chainid == 8453, "not Base");
        return true;
    }

    function _net() internal override returns (Net memory x) {
        string memory cfg = vm.readFile("deploy/base.config.json");
        string memory priv = vm.readFile("deployments/8453/privacy.json");
        string memory core = vm.readFile("deployments/8453/omega.json");
        x.spoke = vm.parseJsonAddress(cfg, ".fees.acrossSpokePool");
        x.weth = vm.parseJsonAddress(cfg, ".swapRouter.weth");
        x.stable = vm.parseJsonAddressArray(cfg, ".swapRouter.stableAssets")[0];
        x.poolEth = vm.parseJsonAddress(priv, ".contracts.privacyPoolEth");
        x.poolStable = vm.parseJsonAddress(priv, ".contracts.privacyPoolUsdc");
        x.qPoolEth = vm.parseJsonAddress(priv, ".contracts.quantumPoolEth");
        x.qPoolStable = vm.parseJsonAddress(priv, ".contracts.quantumPoolUsdc");
        x.vaultFactory = vm.parseJsonAddress(core, ".contracts.vaultFactoryStaged");
        x.stagedVaults = true;
        x.verifier = vm.parseJsonAddress(core, ".contracts.mldsaVerifier");
        x.destChainId = 4663;
        x.destWeth = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73; // packages/chain/src/across.ts BRIDGE_TOKENS[4663]
        x.destStable = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
        assertEq(PrivacyPoolBase(payable(x.poolStable)).ASSET(), x.stable);
    }
}

/// Robinhood Chain (4663). OMEGA_FORK=1 forge test --match-contract AgentWalletV2RobinhoodFork --ffi -vv
/// RPC: OMEGA_FORK_UPSTREAM when set (a private archive RPC; never printed), else rh_mainnet.
contract AgentWalletV2RobinhoodFork is AgentWalletV2ForkBase {
    address internal constant OMEGA = 0xb08eFB3599B2fab3Df19CeF1009524fd168A8fa4;
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant PONS_V3_HOOK = 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc;

    function _fork() internal override returns (bool) {
        string memory up = vm.envOr("OMEGA_FORK_UPSTREAM", string(""));
        ForkBlocks.select(bytes(up).length != 0 ? up : "rh_mainnet", 4663);
        require(block.chainid == 4663, "not 4663");
        return true;
    }

    function _net() internal override returns (Net memory x) {
        string memory priv = vm.readFile("deployments/4663/privacy.json");
        x.spoke = 0xD29C85F15DF544bA632C9E25829fd29d767d7978; // packages/chain/src/across.ts ACROSS_SPOKE_POOLS[4663]
        x.weth = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
        x.stable = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168; // USDG
        x.poolEth = vm.parseJsonAddress(priv, ".contracts.privacyPoolEth");
        x.poolStable = vm.parseJsonAddress(priv, ".contracts.privacyPoolUsdg");
        x.qPoolEth = vm.parseJsonAddress(priv, ".contracts.quantumPoolEth");
        x.qPoolStable = vm.parseJsonAddress(priv, ".contracts.quantumPoolUsdg");
        x.swapRouter = vm.parseJsonAddress(vm.readFile("deployments/4663/swaprouter.json"), ".contracts.swapRouter");
        string memory vf = vm.readFile("deployments/4663/vaultfactory.json");
        x.vaultFactory = vm.parseJsonAddress(vf, ".contracts.vaultFactoryV2");
        x.stagedVaults = false;
        x.verifier = vm.parseJsonAddress(vf, ".contracts.vaultFactoryVerifier");
        x.destChainId = 8453;
        x.destWeth = 0x4200000000000000000000000000000000000006;
        x.destStable = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
        assertEq(PrivacyPoolBase(payable(x.poolStable)).ASSET(), x.stable);
    }

    /// ETH -> $OMEGA through the live Omega swap router (the v1 fork route), output pinned to the wallet.
    function test_fork_v2_swapThroughRouter() public onlyFork {
        U.Leg[] memory legs = new U.Leg[](1);
        legs[0] = U.Leg({
            kind: 1,
            venue: POOL_MANAGER,
            tokenIn: n.weth,
            tokenOut: OMEGA,
            data: abi.encode(
                uint256(0x20), uint256(1), address(0), OMEGA, uint256(0), uint256(200), PONS_V3_HOOK, uint256(1)
            )
        });
        R sr = R(payable(n.swapRouter));
        U.UniversalSwapQuote memory q;
        q.user = address(w);
        q.tokenIn = n.weth;
        q.tokenOut = OMEGA;
        q.amountIn = 0.001 ether;
        q.legs = legs;
        (, q.feeToken) = sr.feeSideFor(n.weth, address(0), OMEGA);
        q.feeBps = sr.currentFeeBps(n.weth, OMEGA);
        q.minAmountOut = 1;
        q.recipient = address(w);
        q.nonce = uint256(keccak256("agent-wallet-v2-fork"));
        q.deadline = uint64(block.timestamp + 10 minutes);
        uint256 g = _exec(_one(W.Call(n.swapRouter, 0.001 ether, abi.encodeCall(R.swap, (q, "")))));
        console2.log("AgentWalletV2Gas fork execute ETH->OMEGA swap (4663)", g);
        assertGt(IERC20F(OMEGA).balanceOf(address(w)), 0);
        q.recipient = owner;
        q.nonce += 1;
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(W.RecipientNotAllowed.selector, 0, owner));
        w.execute(_one(W.Call(n.swapRouter, 0.001 ether, abi.encodeCall(R.swap, (q, "")))));
    }
}
