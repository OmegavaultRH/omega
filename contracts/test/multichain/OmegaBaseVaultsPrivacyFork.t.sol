// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm, console2} from "forge-std/Test.sol";
import {RemoteChainFork} from "./RemoteChainFork.sol";
import {OmegaRemoteDeployBase} from "../../script/deploy/OmegaRemoteDeployBase.sol";
import {OmegaPrivacyDeployBase} from "../../script/deploy/OmegaPrivacyDeployBase.sol";
import {PrivacyPoolRegistry} from "../../src/privacy/PrivacyPoolRegistry.sol";
import {PrivacyPoolBase} from "../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../src/privacy/OmegaPrivacyPool.sol";
import {QuantumAuthPrivacyPool} from "../../src/privacy/QuantumAuthPrivacyPool.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {OmegaSwapFeeAdapter} from "../../src/dex/OmegaSwapFeeAdapter.sol";
import {ShieldedSwapAdapter} from "../../src/privacy/actions/ShieldedSwapAdapter.sol";
import {ShieldedSendAdapter} from "../../src/privacy/actions/ShieldedSendAdapter.sol";
import {IPoseidon2, IPoseidon3} from "../../src/privacy/interfaces/IPoseidon.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {OmegaVaultFactoryStaged} from "../../src/vault/OmegaVaultFactoryStaged.sol";
import {OmegaVaultFactory} from "../../src/vault/OmegaVaultFactory.sol";
import {OmegaVaultTypes as T} from "../../src/vault/OmegaVaultTypes.sol";
import {OmegaAcrossFeeForwarder} from "../../src/fees/OmegaAcrossFeeForwarder.sol";

interface IERC20C {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

interface IWETH9C {
    function deposit() external payable;
}

interface ISwapRouter02C {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

interface IQuoterV2C {
    struct P {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(P memory p) external returns (uint256, uint160, uint32, uint256);
}

/// @dev Config paths are passed in (not via OMEGA_DEPLOY_CONFIG): forge runs the tests of a contract in parallel and
///      the process environment is shared.
function _harnessConfig(string memory path) view returns (string memory cfg_, address deployer_) {
    Vm vm_ = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    cfg_ = vm_.readFile(path);
    require(vm_.parseJsonUint(cfg_, ".chainId") == block.chainid, "config chainId");
    deployer_ = vm_.parseJsonAddress(cfg_, ".deployer");
}

/// @dev Runs DeployOmegaBase's deploy and checks (same base contract, same functions) and writes the core file the
///      privacy add-on reads.
contract BaseCoreHarness is OmegaRemoteDeployBase {
    function deployAll(string calldata cfgPath, string calldata out) external returns (RemoteDeployment memory d, uint256 passes) {
        (cfg, deployer) = _harnessConfig(cfgPath);
        _validateRemoteExternals();
        vm.startBroadcast(deployer);
        d = _deployRemote();
        vm.stopBroadcast();
        _checkRemote(d);
        passes = checkPasses;
        _writeRemote(d, out);
    }
}

/// @dev Runs DeployOmegaPrivacy's deploy and checks (OmegaPrivacyDeployBase), without writing a deployments file.
contract BasePrivacyHarness is OmegaPrivacyDeployBase {
    function deployAll(string calldata cfgPath, string calldata corePath) external returns (PCore memory c, PAddon memory a, uint256 passes) {
        (cfg, deployer) = _harnessConfig(cfgPath);
        coreJson = vm.readFile(corePath);
        corePrefix = ".";
        c = PCore(_core("feeConfig"), _core("feeCollector"), _core("privacyFeeSink"), _core("swapFeeAdapter"), _core("assetRegistry"), _core("mldsaVerifier"));
        _loadVerifiers();
        _validatePrivacy(c);
        vm.startBroadcast(deployer);
        a = _deployPrivacyAddon(c);
        vm.stopBroadcast();
        _checkPrivacyAddon(c, a);
        require(checkFailures == 0, "add-on checks failed");
        passes = checkPasses;
    }
}

/// @title Quantum-resistant vaults and privacy pools on a remote chain (Base by default; Arbitrum One, OP Mainnet, Ethereum
///        with OMEGA_REMOTE_CHAIN), on a fork of that chain, with the REAL configs (deploy/<chain>.config.json,
///        deploy/privacy.<chain>.config.json), real ML-DSA-65 signatures (TEST KEYS from script/deploy/mldsa-testkey.mjs)
///        and real PLONK proofs (contracts/circuits/build, public Hermez ptau).
/// @notice Opt-in: OMEGA_FORK=1 [OMEGA_REMOTE_CHAIN=arbitrum] [OMEGA_FORK_RPC=...] forge test --match-contract \
///           OmegaBaseVaultsPrivacyFork --ffi -vv --gas-limit 4000000000 --disable-block-gas-limit
///         (setUp runs both deployments, ~80M gas, in one test transaction; every real step is far smaller.)
///         Everything runs in forge's in-memory EVM; nothing is signed with a real key or broadcast.
///         Vault creation: two transactions (OmegaVaultFactoryStaged) where the chain caps a transaction at 2^24 gas, one
///         (OmegaVaultFactory) where config vaults.factory is "single" (Arbitrum One); each transaction is held below the
///         chain's cap. Arbitrum One also gets the ShieldedBridgeAdapter (ArbSys stand-in on the fork).
///         Flows: Base core + staged vault factory deploy with every check; two-step vault creation and an ML-DSA-authorized withdrawal
///         (+ the client-side VAULT_WITHDRAW fee to the payments sink); privacy add-on deploy (no bridge adapter);
///         ETH / USDC / quantum deposits, a relayed private withdrawal, a QuantumAuth spend, a ragequit, a shielded
///         swap ETH note -> SwapRouter02 WETH/USDC -> USDC note after the 2-day router timelock; fees flushed to the
///         Base FeeCollector and the ETH fees bridged to the Robinhood Chain payments sink over Across.
contract OmegaBaseVaultsPrivacyForkTest is RemoteChainFork {
    address internal constant NATIVE = address(0);
    address internal WETH;
    address internal USDC;
    address internal SWAP_ROUTER02;
    address internal QUOTER_V2;
    address internal SPOKE;
    RemoteChain internal rc;
    address internal constant FOUNDER = 0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c;
    address internal constant POSTMAN = 0x8768ca6621C2b196017722E570F5E6FD1B6249Cc;
    uint256 internal constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint256 internal constant DEPTH = 20;
    string internal constant MLDSA_NOTE = "base-privacy-fork-q1";
    bytes32 internal constant FUNDS_DEPOSITED = keccak256(
        "FundsDeposited(bytes32,bytes32,uint256,uint256,uint256,uint256,uint32,uint32,uint32,bytes32,bytes32,bytes32,bytes)"
    );

    bool internal forked;
    OmegaRemoteDeployBase.RemoteDeployment internal core;
    address internal registry;
    OmegaPrivacyPool internal ethPool;
    OmegaPrivacyPool internal usdcPool;
    QuantumAuthPrivacyPool internal qEthPool;
    ShieldedSwapAdapter internal swapA;
    IPoseidon2 internal h2;
    IPoseidon3 internal h3;

    address internal relayer = makeAddr("base-fork-relayer");
    address internal anyone = makeAddr("base-fork-anyone");

    struct Note {
        address pool;
        uint256 value;
        uint256 label;
        uint256 nullifier;
        uint256 secret;
        uint256 authKeyHash;
        uint256 commitment;
        uint256 leafIndex;
    }

    mapping(address => uint256[]) internal leaves;
    mapping(address => uint256[]) internal approved;
    mapping(string => Note) internal notes;
    uint256 internal expEthPoolFees;
    uint256 internal expUsdcPoolFees;
    uint256 internal expQEthPoolFees;
    uint256 internal expSinkEth;
    uint256 internal expCollectorWeth;
    uint256 internal constant RELAY_FEE = 0.001 ether;
    bytes internal pqPk;
    uint256 internal akh;

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public {
        if (!vm.envOr("OMEGA_FORK", false)) return;
        RemoteChain memory c = _forkRemote();
        rc = c;
        (WETH, USDC, SWAP_ROUTER02, QUOTER_V2, SPOKE) = (c.weth, c.usdc, c.swapRouter02, c.quoterV2, c.spokePool);
        forked = true;

        string memory coreFile = string.concat("deployments/.", c.slug, "-fork-test-core-", vm.toString(vm.randomUint()), ".json");
        BaseCoreHarness hb = new BaseCoreHarness();
        (OmegaRemoteDeployBase.RemoteDeployment memory d, uint256 corePasses) = hb.deployAll(c.coreConfig, coreFile);
        core = d;
        console2.log(string.concat(c.name, " core + vaults deployed on the fork, checks passed:"), corePasses);
        assertEq(core.vaultFactory != address(0), c.singleTxVaults, "vault factory kind from vaults.factory");

        BasePrivacyHarness hp = new BasePrivacyHarness();
        string memory pcfg = c.privacyConfig;
        (bool arbOk, bytes memory arbRet) = ARBSYS.staticcall(abi.encodeWithSignature("arbChainID()"));
        if (c.bridgeAdapter && !(arbOk && arbRet.length == 32 && abi.decode(arbRet, (uint256)) == block.chainid)) {
            // Foundry emulates ArbSys on Arbitrum One forks without arbChainID() (PrecompileError; etch does not replace
            // it): run the add-on with requireArbSys=false here only, as plan.mjs --privacy does on its fork. The live
            // precompile is checked by the plan against the real RPC.
            pcfg = string.concat("deployments/.", c.slug, "-fork-test-privacy-", vm.toString(vm.randomUint()), ".json");
            vm.writeFile(pcfg, vm.readFile(c.privacyConfig));
            vm.writeJson("false", pcfg, ".privacy.shieldedActions.requireArbSys");
            console2.log("ArbSys emulated without arbChainID() on this fork: requireArbSys=false for the fork run");
        }
        (, OmegaPrivacyDeployBase.PAddon memory a, uint256 privPasses) = hp.deployAll(pcfg, coreFile);
        vm.removeFile(coreFile);
        if (!_isSlug(pcfg, c.privacyConfig)) vm.removeFile(pcfg);
        console2.log(string.concat(c.name, " privacy add-on deployed on the fork, checks passed:"), privPasses);
        assertEq(a.shieldedBridgeAdapter != address(0), c.bridgeAdapter, "ShieldedBridgeAdapter only where ArbSys + the Arbitrum gateway exist");
        assertEq(a.pools.length, 4);
        registry = a.registry;
        ethPool = OmegaPrivacyPool(payable(a.pools[0]));
        usdcPool = OmegaPrivacyPool(payable(a.pools[1]));
        qEthPool = QuantumAuthPrivacyPool(payable(a.pools[2]));
        assertEq(usdcPool.ASSET(), USDC);
        assertEq(PrivacyPoolBase(payable(a.pools[3])).ASSET(), USDC, "quantumPoolUsdc");
        swapA = ShieldedSwapAdapter(payable(a.shieldedSwapAdapter));
        h2 = IPoseidon2(a.poseidon2);
        h3 = IPoseidon3(a.poseidon3);

        // Founder follow-up: accept the registry admin role.
        PrivacyPoolRegistry r = PrivacyPoolRegistry(registry);
        assertEq(r.pendingAdmin(), FOUNDER);
        vm.prank(FOUNDER);
        r.acceptAdmin();
        assertEq(r.admin(), FOUNDER);
    }

    // ================================================================== vaults

    function test_base_vault_realMldsa_createAndWithdraw() public onlyFork {
        (OmegaVault vault, bytes memory devPk) = _createVault();
        vm.deal(anyone, 1 ether);
        vm.prank(anyone);
        (bool ok,) = address(vault).call{value: 1 ether}("");
        assertTrue(ok);
        _vaultWithdraw(vault, devPk);
        _vaultFee(vault, devPk);
        assertEq(address(vault).balance, 1 ether - 0.25 ether - 0.0005 ether - 0.25 ether * 10 / 10_000);
    }

    /// Vault creation: OmegaVaultFactoryStaged (two transactions, one ML-DSA-65 possession proof each) on 2^24-capped chains,
    /// OmegaVaultFactory (one transaction, both proofs) where vaults.factory is "single".
    function _createVault() internal returns (OmegaVault vault, bytes memory devPk) {
        if (core.vaultFactory != address(0)) return _createVaultSingle();
        OmegaVaultFactoryStaged f = OmegaVaultFactoryStaged(core.vaultFactoryStaged);
        address creator = makeAddr("base-vault-creator");
        devPk = _mldsa("pk", "base-device", "");
        bytes memory recPk = _mldsa("pk", "base-recovery", "");
        OmegaVaultFactoryStaged.VaultParams memory p = OmegaVaultFactoryStaged.VaultParams(
            keccak256(devPk), keccak256(recPk), keccak256("base-fork-challenge"), 7 days, bytes32("base-salt")
        );
        address predicted = f.predictVault(p.deviceKeyHash, p.recoveryKeyHash, 7 days, bytes32("base-salt"));
        T.KeyProof memory d = T.KeyProof(devPk, _mldsaDigest("base-device", f.possessionDigest(creator, p, T.ROLE_DEVICE)));
        T.KeyProof memory r = T.KeyProof(recPk, _mldsaDigest("base-recovery", f.possessionDigest(creator, p, T.ROLE_RECOVERY)));
        // Base, OP Mainnet and Ethereum enforce a per-transaction gas cap of 2^24 (16,777,216; measured with eth_estimateGas
        // 2026-12-21); forge does not, so each step's gas (execution + 21k + calldata) is asserted here.
        assertEq(_stagedStep(f, creator, p, T.ROLE_DEVICE, d, "vault step 1 submitProof(device) tx gas"), address(0));
        address v = _stagedStep(f, creator, p, T.ROLE_RECOVERY, r, "vault step 2 submitProof(recovery) + deploy tx gas");
        assertEq(v, predicted);
        assertTrue(f.isVault(v));
        vault = OmegaVault(payable(v));
        assertEq(address(vault.verifier()), core.mldsaVerifier);
        assertEq(vault.factory(), address(f));
    }

    /// One-transaction creation (OmegaVaultFactory, as on Robinhood Chain): both possession proofs in createVault.
    function _createVaultSingle() internal returns (OmegaVault vault, bytes memory devPk) {
        OmegaVaultFactory f = OmegaVaultFactory(core.vaultFactory);
        devPk = _mldsa("pk", "base-device", "");
        bytes memory recPk = _mldsa("pk", "base-recovery", "");
        bytes32 ch = keccak256("base-fork-challenge");
        address predicted = f.predictVault(keccak256(devPk), keccak256(recPk), 7 days, bytes32("base-salt"));
        OmegaVaultFactory.CreateParams memory p;
        p.device = T.KeyProof(devPk, _mldsaDigest("base-device", T.possessionDigest(predicted, T.ROLE_DEVICE, keccak256(devPk), ch)));
        p.recovery = T.KeyProof(recPk, _mldsaDigest("base-recovery", T.possessionDigest(predicted, T.ROLE_RECOVERY, keccak256(recPk), ch)));
        p.challengeHash = ch;
        p.recoveryDelay = 7 days;
        p.userSalt = bytes32("base-salt");
        bytes memory cd = abi.encodeCall(OmegaVaultFactory.createVault, (p));
        uint256 nz;
        for (uint256 i; i < cd.length; i++) if (cd[i] != 0) nz++;
        vm.prank(makeAddr("base-vault-creator"));
        uint256 g = gasleft();
        address v = f.createVault(p);
        g = g - gasleft() + 21_000 + 16 * nz + 4 * (cd.length - nz);
        console2.log("vault createVault (one transaction, two ML-DSA-65 proofs) tx gas", g);
        assertLt(g, rc.txGasCap * 85 / 100, "one-transaction vault creation well below the chain's per-transaction gas cap");
        assertEq(v, predicted);
        assertTrue(f.isVault(v));
        vault = OmegaVault(payable(v));
        assertEq(address(vault.verifier()), core.mldsaVerifier);
        assertEq(vault.factory(), address(f));
    }

    function _stagedStep(
        OmegaVaultFactoryStaged f,
        address creator,
        OmegaVaultFactoryStaged.VaultParams memory p,
        uint8 role,
        T.KeyProof memory pr,
        string memory label
    ) internal returns (address v) {
        bytes memory cd = abi.encodeCall(OmegaVaultFactoryStaged.submitProof, (p, role, pr));
        uint256 nz;
        for (uint256 i; i < cd.length; i++) if (cd[i] != 0) nz++;
        vm.prank(creator);
        uint256 g = gasleft();
        v = f.submitProof(p, role, pr);
        g = g - gasleft() + 21_000 + 16 * nz + 4 * (cd.length - nz);
        console2.log(label, g);
        assertLt(g, 12_000_000, "staged step well below the 2^24 per-transaction gas cap");
    }

    function _vaultWithdraw(OmegaVault vault, bytes memory devPk) internal {
        address to = makeAddr("base-vault-recipient");
        T.Action memory a = _transfer(keccak256(devPk), NATIVE, 0.25 ether, to, 0);
        bytes32 digest = vault.actionDigest(a);
        T.Auth memory bad = T.Auth(devPk, _mldsaDigest("base-recovery", digest), 0); // signed by another key
        vm.prank(relayer);
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transfer(a, bad);
        T.Auth memory good = T.Auth(devPk, _mldsaDigest("base-device", digest), 0.0005 ether);
        uint256 g = gasleft();
        vm.prank(relayer);
        vault.transfer(a, good);
        console2.log("vault withdrawal gas (ML-DSA-65)", g - gasleft());
        assertEq(to.balance, 0.25 ether, "withdrawn to the recipient");
        assertEq(relayer.balance, 0.0005 ether, "relay fee");
        assertEq(vault.nonce(), 1);
        vm.prank(relayer);
        vm.expectRevert(OmegaVault.BadNonce.selector);
        vault.transfer(a, good);
    }

    /// The app's VAULT_WITHDRAW fee (client-side): a second signed transfer to the Base payments OmegaFeeSink.
    function _vaultFee(OmegaVault vault, bytes memory devPk) internal {
        uint256 bps = OmegaFeeConfig(core.feeConfig).feeBps(keccak256("VAULT_WITHDRAW"));
        assertEq(bps, 10, "VAULT_WITHDRAW == Robinhood Chain rate");
        uint256 fee = 0.25 ether * bps / 10_000;
        T.Action memory fa = _transfer(keccak256(devPk), NATIVE, fee, core.paymentsFeeSink, 1);
        T.Auth memory auth = T.Auth(devPk, _mldsaDigest("base-device", vault.actionDigest(fa)), 0);
        vm.prank(relayer);
        vault.transfer(fa, auth);
        uint256 c0 = core.feeCollector.balance;
        vm.prank(anyone);
        OmegaFeeSink(payable(core.paymentsFeeSink)).flush(NATIVE);
        assertEq(core.feeCollector.balance - c0, fee, "vault fee in the remote FeeCollector");
    }

    function _transfer(bytes32 dkh, address asset, uint256 amount, address to, uint256 n)
        internal
        view
        returns (T.Action memory a)
    {
        a.actionType = T.TRANSFER;
        a.deviceKeyHash = dkh;
        a.asset = asset;
        a.amount = amount;
        a.recipient = to;
        a.maxFee = 0.001 ether;
        a.nonce = n;
        a.expiry = uint64(block.timestamp + 1 hours);
    }

    // ================================================================== privacy

    function test_base_privacy_endToEnd_realProofs() public onlyFork {
        uint256 collEth0 = core.feeCollector.balance;
        uint256 collUsdc0 = IERC20C(USDC).balanceOf(core.feeCollector);
        uint256 collWeth0 = IERC20C(WETH).balanceOf(core.feeCollector);
        assertEq(OmegaFeeConfig(core.feeConfig).feeBps(keccak256("POOL_DEPOSIT")), 25);
        assertEq(OmegaFeeConfig(core.feeConfig).feeBps(keccak256("SWAP_SHIELDED")), 50);
        assertEq(OmegaFeeConfig(core.feeConfig).feeBps(keccak256("RELAY_MARGIN")), 10);

        _stepDeposits();
        _stepRelayedWithdraw();
        _stepQuantumSpend();
        _stepRagequit();
        _stepShieldedSwap();
        _stepFees(collEth0, collUsdc0, collWeth0);
        _stepBridgeFeesToRobinhood();
    }

    function _stepDeposits() internal {
        notes["swap"] = _depositEth(makeAddr("alice"), 1 ether, "swap");
        notes["relay"] = _depositEth(makeAddr("frank"), 0.25 ether, "relay");
        notes["ragequit"] = _depositEth(makeAddr("erin"), 0.2 ether, "ragequit");
        notes["usdc"] = _depositUsdc(makeAddr("alice"), 100e6, "usdc");
        pqPk = _mldsa("pk", MLDSA_NOTE, "");
        akh = qEthPool.authKeyHashOf(pqPk);
        notes["quantum"] = _depositQuantumEth(makeAddr("grace"), 0.15 ether, "quantum");
        _publishAsp(address(ethPool));
        _publishAsp(address(usdcPool));
        _publishAsp(address(qEthPool));
    }

    function _stepRelayedWithdraw() internal {
        address to = makeAddr("frank-fresh");
        Note memory n = notes["relay"];
        _spendClassical(ethPool, n, _w(to, RELAY_FEE, ""));
        assertEq(to.balance, n.value - RELAY_FEE, "private withdrawal to a fresh address");
    }

    function _stepQuantumSpend() internal {
        Note memory nQ = notes["quantum"];
        address to = makeAddr("grace-fresh");
        PrivacyPoolBase.Withdrawal memory w = _w(to, RELAY_FEE, "");
        (uint256[24] memory proof, uint256[] memory pubD) =
            abi.decode(_ffiProve("withdraw", _spec(nQ, "withdraw_pq_main", qEthPool.computeContext(w))), (uint256[24], uint256[]));
        uint256[7] memory pub;
        for (uint256 i = 0; i < 7; ++i) pub[i] = pubD[i];
        assertEq(pub[6], akh, "proof bound to the note's ML-DSA key");
        uint256[7] memory other;
        for (uint256 i = 0; i < 7; ++i) other[i] = pub[i];
        other[2] = pub[2] - 1;
        bytes memory badSig = _mldsa("signmsg", MLDSA_NOTE, vm.toString(qEthPool.withdrawAuthMessage(other)));
        vm.prank(relayer);
        vm.expectRevert(QuantumAuthPrivacyPool.PQAuthFailed.selector);
        qEthPool.withdraw(w, proof, pub, pqPk, badSig);
        bytes memory sig = _mldsa("signmsg", MLDSA_NOTE, vm.toString(qEthPool.withdrawAuthMessage(pub)));
        uint256 g = gasleft();
        vm.prank(relayer);
        qEthPool.withdraw(w, proof, pub, pqPk, sig);
        console2.log("quantum pool spend gas (PLONK + ML-DSA-65)", g - gasleft());
        assertLt(g - gasleft(), 12_000_000, "QuantumAuth spend well below the 2^24 per-transaction gas cap");
        assertEq(to.balance, nQ.value - RELAY_FEE, "quantum note withdrawn");
    }

    function _stepRagequit() internal {
        Note memory n = notes["ragequit"];
        address erin = makeAddr("erin");
        uint256 before = erin.balance;
        string memory spec = string.concat(
            '{"value":"', vm.toString(n.value), '","label":"', vm.toString(n.label), '","nullifier":"', vm.toString(n.nullifier),
            '","secret":"', vm.toString(n.secret), '","context":"', vm.toString(ethPool.ragequitContext(erin)), '"}'
        );
        (uint256[24] memory proof, uint256[5] memory pub) = abi.decode(_ffiProve("ragequit", spec), (uint256[24], uint256[5]));
        vm.prank(makeAddr("not-erin"));
        vm.expectRevert(PrivacyPoolBase.NotDepositor.selector);
        ethPool.ragequit(proof, pub);
        vm.prank(erin);
        ethPool.ragequit(proof, pub);
        assertEq(erin.balance - before, n.value, "ragequit pays the whole note");
    }

    /// Shielded swap: ETH note -> OmegaSwapFeeAdapter -> SwapRouter02 WETH/USDC 0.05% on Base -> new USDC note.
    function _stepShieldedSwap() internal {
        OmegaSwapFeeAdapter fa = OmegaSwapFeeAdapter(core.swapFeeAdapter);
        assertFalse(fa.routerEnabled(SWAP_ROUTER02), "SwapRouter02 only proposed at deploy");
        vm.expectRevert();
        fa.enableRouter(SWAP_ROUTER02);
        vm.warp(block.timestamp + 2 days);
        vm.prank(anyone);
        fa.enableRouter(SWAP_ROUTER02);
        assertTrue(fa.routerEnabled(SWAP_ROUTER02));

        (uint16 sur, uint16 adapterBps, uint16 eff) = swapA.feeSplitBps();
        assertEq(sur, 20);
        assertEq(adapterBps, 30);
        Note memory nSwap = notes["swap"];
        uint256 amount = nSwap.value - RELAY_FEE;
        uint256 surcharge = amount * sur / 10_000;
        uint256 adapterFee = fa.quoteFee(amount - surcharge);
        (uint256 quoted,,,) =
            IQuoterV2C(QUOTER_V2).quoteExactInputSingle(IQuoterV2C.P(WETH, USDC, amount - surcharge - adapterFee, 500, 0));
        assertGt(quoted, 0);
        uint256 oN = _seed("swap-out/nullifier");
        uint256 oS = _seed("swap-out/secret");
        ShieldedSwapAdapter.SwapAction memory act = ShieldedSwapAdapter.SwapAction({
            router: SWAP_ROUTER02,
            poolFee: 500,
            minAmountOut: quoted * 99 / 100,
            deadline: uint64(block.timestamp + 20 minutes),
            outputPool: address(usdcPool),
            outputPrecommitment: h2.poseidon([oN, oS]),
            exitCommitment: keccak256(abi.encode(makeAddr("alice"), bytes32("swap-exit"))),
            maxFeeBps: eff
        });
        uint256 before = IERC20C(USDC).balanceOf(address(usdcPool));
        _spendClassical(ethPool, nSwap, _w(address(swapA), RELAY_FEE, abi.encode(act)));
        uint256 out = IERC20C(USDC).balanceOf(address(usdcPool)) - before;
        assertGe(out, quoted * 99 / 100, "slippage bound");
        expSinkEth += surcharge;
        expCollectorWeth += adapterFee;
        uint256 depFee = out * usdcPool.depositFeeBps() / 10_000;
        expUsdcPoolFees += depFee;
        Note memory outNote = _adapterNote(usdcPool, out - depFee, oN, oS);
        assertEq(usdcPool.depositors(outNote.label), address(swapA));
        console2.log("shielded swap: ETH in (wei)", amount);
        console2.log("shielded swap: USDC out into the new note (6 dec)", out);
        // The new USDC note is spendable: withdraw it privately.
        _publishAsp(address(usdcPool));
        address to = makeAddr("alice-usdc-fresh");
        _spendClassical(usdcPool, outNote, _w(to, 0, ""));
        assertEq(IERC20C(USDC).balanceOf(to), outNote.value, "USDC note withdrawn");
    }

    function _stepFees(uint256 collEth0, uint256 collUsdc0, uint256 collWeth0) internal {
        assertEq(ethPool.accruedFees(), expEthPoolFees);
        assertEq(usdcPool.accruedFees(), expUsdcPoolFees);
        assertEq(qEthPool.accruedFees(), expQEthPoolFees);
        vm.startPrank(anyone);
        ethPool.flushFees();
        usdcPool.flushFees();
        qEthPool.flushFees();
        vm.stopPrank();
        assertEq(core.feeCollector.balance - collEth0 + core.privacyFeeSink.balance, expEthPoolFees + expQEthPoolFees + expSinkEth);
        vm.prank(anyone);
        sinkKeyEth = OmegaFeeSink(payable(core.privacyFeeSink)).flush(NATIVE);
        vm.prank(anyone);
        OmegaFeeSink(payable(core.privacyFeeSink)).flush(USDC);
        uint256 ethIn = core.feeCollector.balance - collEth0;
        assertEq(ethIn, expEthPoolFees + expQEthPoolFees + expSinkEth, "ETH fees in the remote FeeCollector");
        assertEq(IERC20C(USDC).balanceOf(core.feeCollector) - collUsdc0, expUsdcPoolFees, "USDC fees in the remote FeeCollector");
        assertEq(IERC20C(WETH).balanceOf(core.feeCollector) - collWeth0, expCollectorWeth, "swap fee adapter WETH in the remote FeeCollector");
        console2.log("FeeCollector +ETH (wei)", ethIn);
        console2.log("FeeCollector +USDC (6 dec)", expUsdcPoolFees);
        console2.log("FeeCollector +WETH (wei)", expCollectorWeth);
        assertEq(address(swapA).balance + IERC20C(WETH).balanceOf(address(swapA)) + IERC20C(USDC).balanceOf(address(swapA)), 0);
    }

    bytes32 internal sinkKeyEth;

    /// The privacy sink's ETH flush, settled through the OmegaAcrossFeeForwarder: an Across deposit to the Robinhood
    /// Chain payments OmegaFeeSink (where the 40 / 50 / 10 split runs).
    function _stepBridgeFeesToRobinhood() internal {
        uint256 amt = core.feeCollector.balance;
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = sinkKeyEth;
        vm.warp(block.timestamp + 1 hours + 1);
        vm.recordLogs();
        OmegaAcrossFeeForwarder(payable(core.feeForwarder)).settleAndBridge(
            0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE, // Economics.NATIVE
            keys,
            block.timestamp - 1 hours,
            1,
            OmegaAcrossFeeForwarder.Quote(amt * 9_990 / 10_000, address(0), uint32(block.timestamp), uint32(block.timestamp + 2 hours), 0)
        );
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != SPOKE || logs[i].topics[0] != FUNDS_DEPOSITED) continue;
            (, bytes32 ot, uint256 ia,,,,, bytes32 rcp,,) =
                abi.decode(logs[i].data, (bytes32, bytes32, uint256, uint256, uint32, uint32, uint32, bytes32, bytes32, bytes));
            assertEq(address(uint160(uint256(ot))), RH_WETH);
            assertEq(uint256(logs[i].topics[1]), 4663);
            assertEq(address(uint160(uint256(rcp))), RH_SINK);
            console2.log("privacy ETH fees bridged to Robinhood Chain (wei)", ia);
            found = true;
        }
        assertTrue(found, "Across deposit to Robinhood Chain");
    }

    // ================================================================== helpers: deposits

    function _seed(string memory tag) internal pure returns (uint256) {
        return uint256(keccak256(abi.encodePacked("omega-base-privacy-fork/", tag))) % R;
    }

    function _depositEth(address who, uint256 value, string memory tag) internal returns (Note memory n) {
        n.pool = address(ethPool);
        n.nullifier = _seed(string.concat(tag, "/nullifier"));
        n.secret = _seed(string.concat(tag, "/secret"));
        vm.deal(who, value);
        uint256 pre = h2.poseidon([n.nullifier, n.secret]);
        vm.prank(who);
        n.commitment = ethPool.deposit{value: value}(NATIVE, value, pre);
        uint256 fee = value * ethPool.depositFeeBps() / 10_000;
        expEthPoolFees += fee;
        _record(n, value - fee);
    }

    function _depositUsdc(address who, uint256 value, string memory tag) internal returns (Note memory n) {
        // USDC through the live Uniswap v3 WETH/USDC pool on Base (no balance cheats on the real token).
        vm.deal(who, 1 ether);
        vm.startPrank(who);
        IWETH9C(WETH).deposit{value: 1 ether}();
        IERC20C(WETH).approve(SWAP_ROUTER02, 1 ether);
        uint256 got = ISwapRouter02C(SWAP_ROUTER02).exactInputSingle(
            ISwapRouter02C.ExactInputSingleParams(WETH, USDC, 500, who, 1 ether, 1, 0)
        );
        require(got >= value, "swap gave too little USDC");
        n.pool = address(usdcPool);
        n.nullifier = _seed(string.concat(tag, "/nullifier"));
        n.secret = _seed(string.concat(tag, "/secret"));
        IERC20C(USDC).approve(address(usdcPool), value);
        n.commitment = usdcPool.deposit(USDC, value, h2.poseidon([n.nullifier, n.secret]));
        vm.stopPrank();
        uint256 fee = value * usdcPool.depositFeeBps() / 10_000;
        expUsdcPoolFees += fee;
        _record(n, value - fee);
    }

    function _depositQuantumEth(address who, uint256 value, string memory tag) internal returns (Note memory n) {
        n.pool = address(qEthPool);
        n.nullifier = _seed(string.concat(tag, "/nullifier"));
        n.secret = _seed(string.concat(tag, "/secret"));
        n.authKeyHash = akh;
        vm.deal(who, value);
        uint256 pre = h3.poseidon([n.nullifier, n.secret, akh]);
        vm.prank(who);
        n.commitment = qEthPool.deposit{value: value}(NATIVE, value, pre);
        uint256 fee = value * qEthPool.depositFeeBps() / 10_000;
        expQEthPoolFees += fee;
        _record(n, value - fee);
    }

    function _record(Note memory n, uint256 noteValue) internal {
        PrivacyPoolBase p = PrivacyPoolBase(payable(n.pool));
        n.value = noteValue;
        n.label = uint256(keccak256(abi.encodePacked(p.SCOPE(), p.depositNonce()))) % R;
        require(p.knownCommitments(n.commitment), "deposit commitment unknown");
        n.leafIndex = leaves[n.pool].length;
        leaves[n.pool].push(n.commitment);
        approved[n.pool].push(n.label);
    }

    function _adapterNote(OmegaPrivacyPool pool, uint256 noteValue, uint256 nul, uint256 sec) internal returns (Note memory n) {
        n.pool = address(pool);
        n.nullifier = nul;
        n.secret = sec;
        uint256 label = uint256(keccak256(abi.encodePacked(pool.SCOPE(), pool.depositNonce()))) % R;
        n.commitment = h3.poseidon([noteValue, label, h2.poseidon([nul, sec])]);
        _record(n, noteValue);
    }

    // ================================================================== helpers: ASP, spends, ffi

    function _publishAsp(address pool) internal {
        uint256 root = _root(approved[pool]);
        vm.prank(POSTMAN);
        PrivacyPoolBase(payable(pool)).setAspRoot(root, bytes32("base-privacy-fork-asp"));
    }

    function _root(uint256[] memory ls) internal view returns (uint256) {
        uint256[] memory cur = ls;
        uint256 z = 0;
        for (uint256 lvl = 0; lvl < DEPTH; ++lvl) {
            uint256[] memory next = new uint256[]((cur.length + 1) / 2);
            for (uint256 i = 0; i < next.length; ++i) {
                uint256 right = 2 * i + 1 < cur.length ? cur[2 * i + 1] : z;
                next[i] = h2.poseidon([cur[2 * i], right]);
            }
            z = h2.poseidon([z, z]);
            cur = next.length == 0 ? new uint256[](0) : next;
        }
        return cur.length == 0 ? z : cur[0];
    }

    function _w(address recipient, uint256 fee, bytes memory data) internal view returns (PrivacyPoolBase.Withdrawal memory) {
        return PrivacyPoolBase.Withdrawal({processor: relayer, recipient: recipient, feeRecipient: relayer, relayFee: fee, data: data});
    }

    function _spendClassical(OmegaPrivacyPool pool, Note memory n, PrivacyPoolBase.Withdrawal memory w) internal {
        string memory spec = _spec(n, "withdraw_main", pool.computeContext(w));
        (uint256[24] memory proof, uint256[] memory pubD) = abi.decode(_ffiProve("withdraw", spec), (uint256[24], uint256[]));
        uint256[6] memory pub;
        for (uint256 i = 0; i < 6; ++i) pub[i] = pubD[i];
        vm.prank(relayer);
        pool.withdraw(w, proof, pub);
        assertTrue(pool.spentNullifiers(pub[1]), "nullifier spent");
        vm.prank(relayer);
        vm.expectRevert(PrivacyPoolBase.NullifierSpent.selector);
        pool.withdraw(w, proof, pub);
    }

    function _spec(Note memory n, string memory circuit, uint256 context) internal view returns (string memory) {
        return string.concat(
            '{"circuit":"', circuit, '","leaves":', _arr(leaves[n.pool]), ',"aspLabels":', _arr(approved[n.pool]),
            ',"leafIndex":', vm.toString(n.leafIndex), ',"value":"', vm.toString(n.value), '","label":"', vm.toString(n.label),
            string.concat(
                '","nullifier":"', vm.toString(n.nullifier), '","secret":"', vm.toString(n.secret), '","authKeyHash":"',
                vm.toString(n.authKeyHash), '","withdrawn":"', vm.toString(n.value), '","context":"', vm.toString(context),
                '","changeNullifier":"1","changeSecret":"2","changeAuthKeyHash":"0","skipChange":true}'
            )
        );
    }

    function _arr(uint256[] storage xs) internal view returns (string memory s) {
        s = "[";
        for (uint256 i = 0; i < xs.length; ++i) s = string.concat(s, i == 0 ? '"' : ',"', vm.toString(xs[i]), '"');
        s = string.concat(s, "]");
    }

    function _ffiProve(string memory cmd, string memory spec) internal returns (bytes memory) {
        string[] memory a = new string[](4);
        a[0] = "node";
        a[1] = "test/privacy/scripts/addon-prover.cjs";
        a[2] = cmd;
        a[3] = spec;
        return vm.ffi(a);
    }

    /// TEST KEYS from public seed strings (script/deploy/mldsa-testkey.mjs): pk | sign <digest> | signmsg <message>.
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
