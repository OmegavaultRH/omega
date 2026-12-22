// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";
import {FeeCollector} from "../../src/economics/FeeCollector.sol";
import {RevenueRouter} from "../../src/economics/RevenueRouter.sol";
import {BuybackReserve} from "../../src/economics/BuybackReserve.sol";
import {OmegaSwapFeeAdapter} from "../../src/dex/OmegaSwapFeeAdapter.sol";
import {OmegaVaultFactory} from "../../src/vault/OmegaVaultFactory.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {OmegaVaultTypes as T} from "../../src/vault/OmegaVaultTypes.sol";
import {PrivacyPoolRegistry} from "../../src/privacy/PrivacyPoolRegistry.sol";
import {OmegaPrivacyPool} from "../../src/privacy/OmegaPrivacyPool.sol";
import {QuantumAuthPrivacyPool} from "../../src/privacy/QuantumAuthPrivacyPool.sol";
import {IPoseidon1, IPoseidon2, IPoseidon3} from "../../src/privacy/interfaces/IPoseidon.sol";
import {PrivacyPoolBase} from "../../src/privacy/PrivacyPoolBase.sol";
import {ShieldedSwapAdapter} from "../../src/privacy/actions/ShieldedSwapAdapter.sol";
import {IShieldedRagequitPool} from "../../src/privacy/interfaces/IShieldedAction.sol";
import {ShieldedSendAdapter} from "../../src/privacy/actions/ShieldedSendAdapter.sol";
import {ShieldedBridgeAdapter} from "../../src/privacy/actions/ShieldedBridgeAdapter.sol";
import {ShieldedBatchSwap} from "../../src/privacy/actions/ShieldedBatchSwap.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {OmegaFeeSink} from "../../src/economics/OmegaFeeSink.sol";
import {OmegaUniversalSwapAdapter as UNI} from "../../src/dex/OmegaUniversalSwapAdapter.sol";
import {OmegaAcrossFeeWrapper} from "../../src/fees/OmegaAcrossFeeWrapper.sol";
import {OmegaCanonicalWithdrawFeeWrapper} from "../../src/fees/OmegaCanonicalWithdrawFeeWrapper.sol";
import {OmegaTransferFeeRouter} from "../../src/fees/OmegaTransferFeeRouter.sol";

interface IERC20D {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function decimals() external view returns (uint8);
}

interface IQuoterV2D {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams memory params)
        external
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate);
}

/// ArbSys(0x64) stand-in inside forge's EVM (anvil has no ArbOS precompiles).
contract DryRunArbSys {
    address public lastDest;
    uint256 public lastValue;

    function withdrawEth(address d) external payable returns (uint256) {
        (lastDest, lastValue) = (d, msg.value);
        return 1;
    }
}

/// @title Mainnet deployment dry run — post-deploy behaviour checks on a LOCAL anvil fork of 4663.
/// @notice Opt-in. Runs only when OMEGA_DRYRUN_RPC points at a local fork on which script/deploy/DeployOmegaMainnet.s.sol
///         was broadcast (docs/deployment/mainnet-runbook.md, "Fork dry run"). Every action here happens in forge's
///         in-memory EVM on top of the fork (vm.prank / deal); nothing is signed or sent anywhere.
///
///         OMEGA_DRYRUN_RPC=http://127.0.0.1:8645 OMEGA_DEPLOY_CONFIG=deploy/fork-dryrun.config.json \
///         OMEGA_DEPLOYMENT=deployments/fork-dryrun/4663-fork-dryrun.json forge test --match-path test/fork/MainnetDeployDryRun.t.sol --ffi -vv
contract MainnetDeployDryRunTest is Test {
    uint256 internal constant SNARK_SCALAR_FIELD =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;

    bool internal active;
    string internal cfg;
    string internal dep;

    address internal deployer;
    address internal weth;
    address internal usdg;
    address internal swapRouter;
    address internal quoter;

    FeeCollector internal collector;
    RevenueRouter internal router;
    BuybackReserve internal reserve;
    OmegaSwapFeeAdapter internal adapter;

    modifier onlyDryRun() {
        if (!active) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public {
        string memory rpc = vm.envOr("OMEGA_DRYRUN_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc); // latest on purpose: the contracts under test were just deployed on the local dry-run node
        require(block.chainid == 4663, "dry run expects a fork of chain 4663");
        cfg = vm.readFile(vm.envString("OMEGA_DEPLOY_CONFIG"));
        dep = vm.readFile(vm.envString("OMEGA_DEPLOYMENT"));
        active = true;
        deployer = vm.parseJsonAddress(cfg, ".deployer");
        weth = vm.parseJsonAddress(cfg, ".external.weth");
        swapRouter = vm.parseJsonAddress(cfg, ".external.swapRouter02");
        quoter = vm.parseJsonAddress(cfg, ".external.uniswapV3QuoterV2");
        address[] memory erc20s = vm.parseJsonAddressArray(cfg, ".economics.erc20FeeAssets");
        usdg = erc20s[1];
        collector = FeeCollector(payable(vm.parseJsonAddress(dep, ".feeCollector")));
        router = RevenueRouter(payable(vm.parseJsonAddress(dep, ".revenueRouter")));
        reserve = BuybackReserve(payable(vm.parseJsonAddress(dep, ".buybackReserve")));
        adapter = OmegaSwapFeeAdapter(vm.parseJsonAddress(dep, ".swapFeeAdapter"));
    }

    // ------------------------------------------------------------------ roles

    function test_dryrun_deployerHoldsNoRole() public onlyDryRun {
        string[9] memory keys = [
            ".assetRegistry",
            ".feeCollector",
            ".buybackReserve",
            ".rewardDistributor",
            ".teamTreasuryLedger",
            ".burnVerifier",
            ".buybackExecutor",
            ".swapFeeAdapter",
            ".poolRegistry"
        ];
        string[15] memory roles = [
            "",
            "ASSET_MANAGER_ROLE",
            "PRODUCT_MANAGER_ROLE",
            "PAUSER_ROLE",
            "ROOT_PUBLISHER_ROLE",
            "ROOT_GUARDIAN_ROLE",
            "POLICY_ADMIN_ROLE",
            "TEAM_OPERATOR_ROLE",
            "KEEPER_ROLE",
            "MARKET_MANAGER_ROLE",
            "BUYBACK_GUARDIAN_ROLE",
            "ROUTER_MANAGER_ROLE",
            "ROUTER_GUARDIAN_ROLE",
            "VERIFIER_ROLE",
            "LISTING_GUARDIAN_ROLE"
        ];
        uint256 checked;
        for (uint256 i = 0; i < keys.length; ++i) {
            address c = vm.parseJsonAddress(dep, keys[i]);
            if (c == address(0)) continue;
            for (uint256 k = 0; k < roles.length; ++k) {
                bytes32 r = k == 0 ? bytes32(0) : keccak256(bytes(roles[k]));
                assertFalse(Roles(c).hasRole(r, deployer), string.concat(keys[i], " ", roles[k]));
                ++checked;
            }
            assertTrue(Roles(c).hasRole(bytes32(0), vm.parseJsonAddress(cfg, ".roles.admin")), "admin multisig");
        }
        PrivacyPoolRegistry p = PrivacyPoolRegistry(vm.parseJsonAddress(dep, ".privacyPoolRegistry"));
        if (address(p) != address(0)) {
            assertTrue(p.admin() != deployer && p.guardian() != deployer && p.pendingAdmin() != deployer);
        }
        emit log_named_uint("role slots checked (deployer holds none)", checked);
    }

    // ------------------------------------------------------------------ DEX: real Uniswap v3 swap through the adapter

    function _swapWeth(uint256 amountIn, uint24 poolFee, uint256 nonce) internal returns (bytes32 key, uint256 fee) {
        if (!adapter.routerEnabled(swapRouter)) {
            vm.warp(block.timestamp + adapter.ROUTER_DELAY());
            adapter.enableRouter(swapRouter); // permissionless after the timelock
        }
        address user = makeAddr("dryrun-user");
        deal(weth, user, 1 ether);
        vm.prank(user);
        IERC20D(weth).approve(address(adapter), type(uint256).max);

        OmegaSwapFeeAdapter.SwapQuote memory q;
        q.user = user;
        q.router = swapRouter;
        q.tokenIn = weth;
        q.tokenOut = usdg;
        q.poolFee = poolFee;
        q.amountIn = amountIn;
        q.feeBps = adapter.FEE_BPS();
        q.feeAmount = adapter.quoteFee(amountIn);
        (uint256 expected,,,) = IQuoterV2D(quoter).quoteExactInputSingle(
            IQuoterV2D.QuoteExactInputSingleParams(weth, usdg, amountIn - q.feeAmount, poolFee, 0)
        );
        q.minAmountOut = expected;
        q.recipient = user;
        q.nonce = nonce;
        q.deadline = uint64(block.timestamp + 600);

        uint256 c0 = IERC20D(weth).balanceOf(address(collector));
        uint256 u0 = IERC20D(usdg).balanceOf(user);
        vm.prank(user);
        uint256 g = gasleft();
        (uint256 out, bytes32 rid) = adapter.swap(q, "");
        emit log_named_uint("adapter.swap gas", g - gasleft());
        assertEq(out, expected, "output == QuoterV2 quote on the net amount");
        assertEq(IERC20D(usdg).balanceOf(user) - u0, out, "USDG delivered to recipient");
        fee = q.feeAmount;
        assertEq(IERC20D(weth).balanceOf(address(collector)) - c0, fee, "fee landed in FeeCollector");
        assertEq(IERC20D(weth).balanceOf(address(adapter)), 0, "adapter keeps nothing");
        key = collector.receiptKey(adapter.PRODUCT_ID(), rid);
        FeeCollector.Receipt memory r = collector.getReceipt(key);
        assertEq(uint8(r.status), uint8(FeeCollector.ReceiptStatus.Received));
        assertEq(r.amount, fee);
        assertEq(r.asset, weth);
        emit log_named_uint("fork block", block.number);
        emit log_named_uint("WETH in (gross)", amountIn);
        emit log_named_uint("WETH fee to FeeCollector", fee);
        emit log_named_uint("USDG out", out);
    }

    /// Swap through the real SwapRouter02 and WETH/USDG pool, then settle. While $LOCK is unknown (no executor
    /// bound) settlement must revert ExecutorNotBound and the fee stays pending in the FeeCollector; once the
    /// deferred buyback stack is bound, the split must be exactly 40/50/10.
    function test_dryrun_swap_feeToCollector_then_split() public onlyDryRun {
        assertEq(swapRouter.balance, 0, "SwapRouter02 holds ETH (RT-DEX-08): WETH-input swaps would revert");
        (bytes32 key, uint256 fee) = _swapWeth(0.01 ether, 500, 1);
        vm.warp(block.timestamp + router.SETTLEMENT_DELAY());
        bytes32[] memory keys = new bytes32[](1);
        keys[0] = key;

        address dist = vm.parseJsonAddress(dep, ".rewardDistributor");
        address team = vm.parseJsonAddress(dep, ".teamTreasuryLedger");
        if (reserve.executor() == address(0)) {
            vm.expectRevert(BuybackReserve.ExecutorNotBound.selector);
            router.settle(weth, keys);
            assertEq(collector.totals(weth).pending, fee, "fee stays pending (refundable) in FeeCollector");
            emit log_string("settlement blocked: BuybackReserve has no executor ($LOCK not set) -> ExecutorNotBound");
        } else {
            uint256 b0 = IERC20D(weth).balanceOf(address(reserve));
            uint256 d0 = IERC20D(weth).balanceOf(dist);
            uint256 t0 = IERC20D(weth).balanceOf(team);
            router.settle(weth, keys);
            uint256 db = IERC20D(weth).balanceOf(address(reserve)) - b0;
            uint256 dd = IERC20D(weth).balanceOf(dist) - d0;
            uint256 dt = IERC20D(weth).balanceOf(team) - t0;
            assertEq(db, fee * 4000 / 10_000, "40% to BuybackReserve");
            assertEq(dd, fee * 5000 / 10_000, "50% to RewardDistributor");
            assertEq(dt, fee * 1000 / 10_000, "10% to TeamTreasuryLedger");
            assertEq(fee - db - dd - dt, router.dust(weth), "remainder carried as dust");
            emit log_named_uint("to BuybackReserve (40%)", db);
            emit log_named_uint("to RewardDistributor (50%)", dd);
            emit log_named_uint("to TeamTreasuryLedger (10%)", dt);
        }
    }

    // ------------------------------------------------------------------ vault creation with real ML-DSA-65 keys

    function _ffi(string memory cmd, string memory label, bytes32 digest) internal returns (bytes memory) {
        string[] memory a = new string[](digest == bytes32(0) ? 4 : 5);
        a[0] = "node";
        a[1] = "script/deploy/mldsa-testkey.mjs";
        a[2] = cmd;
        a[3] = label;
        if (digest != bytes32(0)) a[4] = vm.toString(digest);
        return vm.ffi(a);
    }

    bytes32 internal constant VAULT_CHALLENGE = keccak256("fork-dryrun-challenge");
    uint64 internal constant VAULT_DELAY = 7 days;

    /// @dev `deviceSigner` signs the device possession proof (a wrong signer must be refused).
    function _vaultParams(OmegaVaultFactory f, bytes32 salt, string memory deviceSigner)
        internal
        returns (OmegaVaultFactory.CreateParams memory p, address predicted)
    {
        bytes memory devPk = _ffi("pk", "device", bytes32(0));
        bytes memory recPk = _ffi("pk", "recovery", bytes32(0));
        bytes32 dkh = keccak256(devPk);
        bytes32 rkh = keccak256(recPk);
        predicted = f.predictVault(dkh, rkh, VAULT_DELAY, salt);
        p.device = T.KeyProof(
            devPk, _ffi("sign", deviceSigner, T.possessionDigest(predicted, T.ROLE_DEVICE, dkh, VAULT_CHALLENGE))
        );
        p.recovery = T.KeyProof(
            recPk, _ffi("sign", "recovery", T.possessionDigest(predicted, T.ROLE_RECOVERY, rkh, VAULT_CHALLENGE))
        );
        p.challengeHash = VAULT_CHALLENGE;
        p.recoveryDelay = VAULT_DELAY;
        p.userSalt = salt;
    }

    function test_dryrun_vaultCreation_realMldsa() public onlyDryRun {
        OmegaVaultFactory f = OmegaVaultFactory(vm.parseJsonAddress(dep, ".vaultFactory"));
        (OmegaVaultFactory.CreateParams memory p, address predicted) =
            _vaultParams(f, keccak256("fork-dryrun-salt"), "device");
        uint256 n0 = f.vaultCount();
        vm.prank(makeAddr("dryrun-vault-creator"));
        uint256 g = gasleft();
        address v = f.createVault(p);
        emit log_named_uint("createVault gas (2 ML-DSA-65 verifications)", g - gasleft());
        assertEq(v, predicted, "vault at predicted CREATE2 address");
        assertTrue(f.isVault(v));
        assertEq(f.vaultCount(), n0 + 1);
        assertGt(v.code.length, 0);
        assertEq(address(OmegaVault(payable(v)).verifier()), vm.parseJsonAddress(dep, ".mldsaVerifier"));
        emit log_named_address("vault", v);
    }

    /// A possession proof signed by the wrong key is refused by the deployed verifier.
    function test_dryrun_vaultCreation_wrongKeyRefused() public onlyDryRun {
        OmegaVaultFactory f = OmegaVaultFactory(vm.parseJsonAddress(dep, ".vaultFactory"));
        (OmegaVaultFactory.CreateParams memory p,) = _vaultParams(f, keccak256("fork-dryrun-salt-2"), "recovery");
        vm.expectRevert(OmegaVaultFactory.InvalidSignature.selector);
        f.createVault(p);
    }

    // ------------------------------------------------------------------ privacy pool via the registry

    function test_dryrun_privacyPoolCreation_depositRagequit() public onlyDryRun {
        PrivacyPoolRegistry r = PrivacyPoolRegistry(vm.parseJsonAddress(dep, ".privacyPoolRegistry"));
        if (address(r) == address(0)) {
            vm.skip(true);
            return;
        }
        // Post-deploy admin action (privacy multisig): enable native ETH with bounds.
        vm.prank(vm.parseJsonAddress(cfg, ".roles.privacyAdmin"));
        r.setAssetPolicy(address(0), true, 100, 0.01 ether, 100 ether);

        PrivacyPoolRegistry.PoolConfig memory c = PrivacyPoolRegistry.PoolConfig({
            asset: address(0),
            vettingFeeBps: 0,
            feeSink: r.GOVERNED_FEE_SINK(), // zero unless the registry is governed (fees.deploy)
            aspPostman: makeAddr("dryrun-asp-postman"),
            minDeposit: 0.1 ether
        });
        address predicted = r.predictPoolAddress(PrivacyPoolRegistry.PoolKind.Classical, c);
        address anyone = makeAddr("dryrun-pool-creator");
        vm.prank(anyone);
        uint256 g = gasleft();
        address pool = r.createPool(c);
        emit log_named_uint("createPool gas", g - gasleft());
        assertEq(pool, predicted);
        assertTrue(r.isRegistered(pool));
        assertEq(uint8(r.getPool(pool).status), uint8(PrivacyPoolRegistry.Status.Active));
        assertEq(address(OmegaPrivacyPool(payable(pool)).VERIFIER()), vm.parseJsonAddress(dep, ".withdrawVerifier"));
        assertEq(
            address(OmegaPrivacyPool(payable(pool)).RAGEQUIT_VERIFIER()), vm.parseJsonAddress(dep, ".ragequitVerifier")
        );

        // Deposit then ragequit: the original depositor needs no ASP, only a ragequit proof (circuit revision 2,
        // RT2-P-07; real PLONK proof against the deployed RagequitVerifier, made at test time via ffi).
        uint256 nullifier = uint256(keccak256("dryrun-nullifier")) % SNARK_SCALAR_FIELD;
        uint256 secret = uint256(keccak256("dryrun-secret")) % SNARK_SCALAR_FIELD;
        uint256 pre = IPoseidon2(vm.parseJsonAddress(dep, ".poseidon2")).poseidon([nullifier, secret]);
        vm.deal(anyone, 1 ether);
        vm.prank(anyone);
        g = gasleft();
        OmegaPrivacyPool(payable(pool)).deposit{value: 0.1 ether}(address(0), 0.1 ether, pre);
        emit log_named_uint("deposit gas", g - gasleft());
        assertEq(pool.balance, 0.1 ether);
        // Governed deposit fee (OmegaFeeConfig POOL_DEPOSIT, 0.25 % at launch) stays in the pool until flushFees.
        uint256 fee = 0.1 ether * OmegaPrivacyPool(payable(pool)).depositFeeBps() / 10_000;
        emit log_named_uint("pool deposit fee (bps)", OmegaPrivacyPool(payable(pool)).depositFeeBps());
        uint256 label = uint256(keccak256(abi.encodePacked(OmegaPrivacyPool(payable(pool)).SCOPE(), uint256(1))))
            % SNARK_SCALAR_FIELD;
        _dryRagequit(pool, anyone, 0.1 ether - fee, label, nullifier, secret);
        assertEq(pool.balance, fee);
        assertEq(anyone.balance, 1 ether - fee);
        emit log_named_address("privacy pool", pool);
    }

    /// QuantumAuth pool through the registry's second (CREATE2) factory, then deposit and a ragequit authorized
    /// by a REAL ML-DSA-65 signature checked by the deployed MLDSA65Verifier (TEST key from a public seed).
    function test_dryrun_quantumAuthPool_realMldsaRagequit() public onlyDryRun {
        PrivacyPoolRegistry r = PrivacyPoolRegistry(vm.parseJsonAddress(dep, ".privacyPoolRegistry"));
        if (address(r) == address(0)) {
            vm.skip(true);
            return;
        }
        vm.prank(vm.parseJsonAddress(cfg, ".roles.privacyAdmin"));
        r.setAssetPolicy(address(0), true, 100, 0.01 ether, 100 ether);
        PrivacyPoolRegistry.PoolConfig memory c = PrivacyPoolRegistry.PoolConfig({
            asset: address(0),
            vettingFeeBps: 0,
            feeSink: r.GOVERNED_FEE_SINK(), // zero unless the registry is governed (fees.deploy)
            aspPostman: makeAddr("dryrun-asp-postman"),
            minDeposit: 0.1 ether
        });
        // A Classical pool with identical parameters does not block the QuantumAuth one (kind is in configKey).
        r.createPool(c);
        address predicted = r.predictPoolAddress(PrivacyPoolRegistry.PoolKind.QuantumAuth, c);
        address anyone = makeAddr("dryrun-qpool-depositor");
        vm.prank(anyone);
        uint256 g = gasleft();
        QuantumAuthPrivacyPool pool = QuantumAuthPrivacyPool(payable(r.createQuantumAuthPool(c)));
        emit log_named_uint("createQuantumAuthPool gas", g - gasleft());
        assertEq(address(pool), predicted);
        PrivacyPoolRegistry.PoolRecord memory rec = r.getPool(address(pool));
        assertEq(uint8(rec.kind), uint8(PrivacyPoolRegistry.PoolKind.QuantumAuth));
        assertEq(address(pool.VERIFIER()), vm.parseJsonAddress(dep, ".withdrawPQVerifier"));
        assertEq(address(pool.PQ_VERIFIER()), vm.parseJsonAddress(dep, ".pqAuthVerifier"));
        assertEq(rec.pqVerifier, vm.parseJsonAddress(dep, ".pqAuthVerifier"));

        bytes memory pk = _ffi("pk", "qpool-note", bytes32(0));
        uint256 nullifier = uint256(keccak256("dryrun-q-nullifier")) % SNARK_SCALAR_FIELD;
        uint256 secret = uint256(keccak256("dryrun-q-secret")) % SNARK_SCALAR_FIELD;
        uint256 pre = IPoseidon3(vm.parseJsonAddress(dep, ".poseidon3")).poseidon([nullifier, secret, pool.authKeyHashOf(pk)]);
        vm.deal(anyone, 1 ether);
        vm.prank(anyone);
        pool.deposit{value: 0.1 ether}(address(0), 0.1 ether, pre);
        uint256 qfee = 0.1 ether * pool.depositFeeBps() / 10_000;
        uint256 label = uint256(keccak256(abi.encodePacked(pool.SCOPE(), uint256(1)))) % SNARK_SCALAR_FIELD;
        bytes memory message = pool.ragequitAuthMessage(
            0.1 ether - qfee, label, IPoseidon1(vm.parseJsonAddress(dep, ".poseidon1")).poseidon([nullifier]), anyone
        );
        string[] memory a = new string[](5);
        a[0] = "node";
        a[1] = "script/deploy/mldsa-testkey.mjs";
        a[2] = "signmsg";
        a[3] = "qpool-note";
        a[4] = vm.toString(message);
        bytes memory sig = vm.ffi(a);
        // A 1-bit change is refused by the deployed verifier; the original signature exits the note.
        bytes memory bad = bytes.concat(sig);
        bad[200] ^= 0x01;
        vm.prank(anyone);
        vm.expectRevert(QuantumAuthPrivacyPool.PQAuthFailed.selector);
        pool.ragequit(0.1 ether - qfee, label, nullifier, secret, pk, bad);
        vm.prank(anyone);
        g = gasleft();
        pool.ragequit(0.1 ether - qfee, label, nullifier, secret, pk, sig);
        emit log_named_uint("QuantumAuth ragequit gas (real ML-DSA-65)", g - gasleft());
        assertEq(address(pool).balance, qfee);
        assertEq(anyone.balance, 1 ether - qfee);
        emit log_named_address("quantum-auth privacy pool", address(pool));
    }

    // ------------------------------------------------------------------ governed fees (docs/economics/fees.md)

    function _feesDeployed() internal view returns (bool) {
        return vm.keyExistsJson(dep, ".feeConfig") && vm.parseJsonAddress(dep, ".feeConfig") != address(0);
    }

    /// The deployed fee table holds the founder-approved starting values; the fee multisig can lower a fee at once,
    /// an increase only becomes effective after the 48 h timelock; the guardian can zero everything; pool fees reach
    /// the FeeCollector through the ownerless privacy OmegaFeeSink.
    function test_dryrun_fees_tableTimelockAndFlow() public onlyDryRun {
        if (!_feesDeployed()) {
            vm.skip(true);
            return;
        }
        OmegaFeeConfig fc = OmegaFeeConfig(vm.parseJsonAddress(dep, ".feeConfig"));
        string[13] memory names = [
            "SWAP_STANDARD",
            "SWAP_STABLE",
            "SWAP_SHIELDED",
            "POOL_DEPOSIT",
            "RELAY_MARGIN",
            "BRIDGE_FAST",
            "BRIDGE_OFFICIAL",
            "BRIDGE_ACROSS",
            "STEALTH_SEND",
            "PUBLIC_SEND",
            "HOODLOCK_LOCK",
            "VAULT_CREATE",
            "VAULT_WITHDRAW"
        ];
        for (uint256 i = 0; i < 13; ++i) {
            if (!vm.keyExistsJson(cfg, string.concat(".fees.starting.", names[i]))) continue;
            uint16 bps = fc.feeBps(keccak256(bytes(names[i])));
            assertEq(bps, vm.parseJsonUint(cfg, string.concat(".fees.starting.", names[i])), names[i]);
            emit log_named_uint(string.concat("fee bps ", names[i]), bps);
        }
        assertEq(fc.timelock(), 48 hours);
        address owner = vm.parseJsonAddress(cfg, ".roles.feeOwner");
        assertEq(fc.owner(), owner);
        bytes32 std = keccak256("SWAP_STANDARD");
        vm.prank(owner);
        fc.setFee(std, 25);
        assertEq(fc.feeBps(std), 25, "decrease immediate");
        vm.prank(owner);
        uint64 eta = fc.setFee(std, 40);
        assertEq(fc.feeBps(std), 25, "increase not immediate");
        vm.warp(eta - 1);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.NotYetDue.selector, eta));
        fc.applyFee(std);
        vm.warp(eta);
        fc.applyFee(std);
        assertEq(fc.feeBps(std), 40);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(OmegaFeeConfig.FeeAboveCap.selector, uint16(101)));
        fc.setFee(std, 101);

        // Pool deposit fee → pool.flushFees → privacy OmegaFeeSink → FeeCollector receipt.
        PrivacyPoolRegistry r = PrivacyPoolRegistry(vm.parseJsonAddress(dep, ".privacyPoolRegistry"));
        if (address(r) == address(0)) return;
        vm.prank(vm.parseJsonAddress(cfg, ".roles.privacyAdmin"));
        r.setAssetPolicy(address(0), true, 100, 0.01 ether, 100 ether);
        PrivacyPoolRegistry.PoolConfig memory c = PrivacyPoolRegistry.PoolConfig({
            asset: address(0), vettingFeeBps: 0, feeSink: r.GOVERNED_FEE_SINK(), aspPostman: makeAddr("dryrun-fee-asp"), minDeposit: 0.5 ether
        });
        OmegaPrivacyPool pool = OmegaPrivacyPool(payable(r.createPool(c)));
        address u = makeAddr("dryrun-fee-depositor");
        vm.deal(u, 2 ether);
        vm.prank(u);
        pool.deposit{value: 1 ether}(address(0), 1 ether, 12345);
        assertEq(pool.accruedFees(), 0.0025 ether, "0.25 % pool deposit fee");
        pool.flushFees();
        OmegaFeeSink sink = OmegaFeeSink(payable(vm.parseJsonAddress(dep, ".privacyFeeSink")));
        bytes32 key = sink.flush(address(0));
        assertEq(collector.getReceipt(key).amount, 0.0025 ether, "pool fee is a FeeCollector receipt");

        vm.prank(vm.parseJsonAddress(cfg, ".roles.feeGuardian"));
        fc.zeroAll();
        assertEq(pool.depositFeeBps(), 0, "emergency zero reaches live pools");
    }

    // ------------------------------------------------------------------ fee wrappers (docs/economics/fees.md §8)

    /// The deployed wrappers charge the governed rate against the REAL Across SpokePool and ERC-5564 announcer (and a
    /// local ArbSys stand-in), the user stays depositor / destination, and the fees become FeeCollector receipts.
    function test_dryrun_feeWrappers_feesReachFeeCollector() public onlyDryRun {
        if (!vm.keyExistsJson(dep, ".acrossFeeWrapper") || vm.parseJsonAddress(dep, ".acrossFeeWrapper") == address(0)) {
            vm.skip(true);
            return;
        }
        OmegaAcrossFeeWrapper a = OmegaAcrossFeeWrapper(payable(vm.parseJsonAddress(dep, ".acrossFeeWrapper")));
        OmegaCanonicalWithdrawFeeWrapper c =
            OmegaCanonicalWithdrawFeeWrapper(payable(vm.parseJsonAddress(dep, ".canonicalWithdrawFeeWrapper")));
        OmegaTransferFeeRouter t = OmegaTransferFeeRouter(payable(vm.parseJsonAddress(dep, ".transferFeeRouter")));
        OmegaFeeSink bridgeSink = OmegaFeeSink(payable(vm.parseJsonAddress(dep, ".bridgeFeeSink")));
        OmegaFeeSink paySink = OmegaFeeSink(payable(vm.parseJsonAddress(dep, ".paymentsFeeSink")));
        address u = makeAddr("dryrun-wrapper-user");
        vm.deal(u, 10 ether);

        // Across, native ETH: 0.10 % to the bridge sink, the rest deposited with the user as depositor.
        OmegaAcrossFeeWrapper.AcrossDeposit memory p = OmegaAcrossFeeWrapper.AcrossDeposit({
            recipient: u,
            inputToken: weth,
            outputToken: 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2,
            inputAmount: 1 ether,
            outputAmount: 0.99 ether,
            destinationChainId: 1,
            exclusiveRelayer: address(0),
            quoteTimestamp: uint32(block.timestamp),
            fillDeadline: uint32(block.timestamp + 1 hours),
            exclusivityDeadline: 0
        });
        uint256 b0 = address(bridgeSink).balance;
        vm.prank(u);
        uint256 net = a.deposit{value: 1 ether}(p, 10, uint64(block.timestamp + 600));
        assertEq(net, 0.999 ether);
        // Official bridge withdrawal: destination is the user.
        vm.etch(address(0x64), address(new DryRunArbSys()).code);
        vm.prank(u);
        c.withdrawEth{value: 1 ether}(u, 10, uint64(block.timestamp + 600));
        assertEq(DryRunArbSys(address(0x64)).lastDest(), u);
        assertEq(address(bridgeSink).balance - b0, 0.002 ether, "two 0.10 % fees in the bridge sink");
        // Stealth send through the real announcer.
        uint256 p0 = address(paySink).balance;
        vm.prank(u);
        t.sendStealth{value: 1 ether}(address(0), 1 ether, makeAddr("dryrun-stealth"), abi.encodePacked(bytes1(0x02), keccak256("e")), 9, false, 10, uint64(block.timestamp + 600));
        assertEq(address(paySink).balance - p0, 0.001 ether);
        // Public send: 0 by default, nothing to the sink.
        vm.prank(u);
        t.send{value: 1 ether}(address(0), 1 ether, makeAddr("dryrun-friend"), 0, uint64(block.timestamp + 600));
        assertEq(address(paySink).balance - p0, 0.001 ether);

        bytes32 k1 = bridgeSink.flush(address(0));
        bytes32 k2 = paySink.flush(address(0));
        assertGe(collector.getReceipt(k1).amount, 0.002 ether, "bridge fees are a FeeCollector receipt");
        assertGe(collector.getReceipt(k2).amount, 0.001 ether, "send fee is a FeeCollector receipt");
        assertEq(address(a).balance + address(c).balance + address(t).balance, 0, "wrappers keep nothing");
    }

    // ------------------------------------------------------------------ shielded swap on the deployed system

    struct DryNote {
        uint256 value;
        uint256 label;
        uint256 nullifier;
        uint256 secret;
        uint256 commitment;
    }

    function _shieldedDeployed() internal view returns (bool) {
        return vm.keyExistsJson(dep, ".shieldedSwapAdapter") && vm.parseJsonAddress(dep, ".shieldedSwapAdapter") != address(0);
    }

    /// The deployed shielded-action contracts point at the deployed registry / fee adapter / configured externals.
    function test_dryrun_shieldedContracts_wiring() public onlyDryRun {
        if (!_shieldedDeployed()) {
            vm.skip(true);
            return;
        }
        address preg = vm.parseJsonAddress(dep, ".privacyPoolRegistry");
        ShieldedSwapAdapter sw = ShieldedSwapAdapter(payable(vm.parseJsonAddress(dep, ".shieldedSwapAdapter")));
        ShieldedSendAdapter se = ShieldedSendAdapter(payable(vm.parseJsonAddress(dep, ".shieldedSendAdapter")));
        ShieldedBridgeAdapter br = ShieldedBridgeAdapter(payable(vm.parseJsonAddress(dep, ".shieldedBridgeAdapter")));
        ShieldedBatchSwap ba = ShieldedBatchSwap(vm.parseJsonAddress(dep, ".shieldedBatchSwap"));
        assertEq(address(sw.POOL_REGISTRY()), preg);
        assertEq(address(se.POOL_REGISTRY()), preg);
        assertEq(address(br.POOL_REGISTRY()), preg);
        assertEq(address(ba.POOL_REGISTRY()), preg);
        assertEq(address(sw.FEE_ADAPTER()), address(adapter));
        assertEq(address(ba.FEE_ADAPTER()), address(adapter));
        assertEq(sw.WETH(), weth);
        assertEq(address(se.ANNOUNCER()), vm.parseJsonAddress(cfg, ".privacy.shieldedActions.erc5564Announcer"));
        assertEq(address(br.GATEWAY_ROUTER()), vm.parseJsonAddress(cfg, ".privacy.shieldedActions.l2GatewayRouter"));
        // The real L2GatewayRouter on the fork routes L1 WETH to the configured L2 WETH (read-only).
        assertEq(br.GATEWAY_ROUTER().calculateL2TokenAddress(vm.parseJsonAddress(cfg, ".privacy.shieldedActions.l1Weth")), weth);
        // An unregistered caller is refused by every adapter.
        vm.expectRevert(abi.encodeWithSelector(bytes4(keccak256("UnknownPool(address)")), address(this)));
        sw.onShieldedWithdraw(weth, 1, "");
    }

    // State of the shielded swap test (kept in storage to stay below the stack limit).
    IPoseidon2 internal shH2;
    ShieldedSwapAdapter internal shSwap;
    OmegaPrivacyPool internal shWethPool;
    OmegaPrivacyPool internal shUsdgPool;
    DryNote internal shNote;
    address internal shPostman = makeAddr("dryrun-shielded-asp-postman");
    address internal shRelayer = makeAddr("dryrun-shielded-relayer");
    address internal shExitOwner = makeAddr("dryrun-shielded-exit-owner");
    bytes32 internal constant SH_SALT = bytes32("dryrun-exit-salt");
    uint256 internal constant SH_RELAY_FEE = 0.0005 ether;

    /// On the freshly deployed system: privacy multisig enables WETH and USDG, anyone creates the two pools through
    /// the deployed registry, a user deposits WETH, the ASP postman approves the label, a relayer spends the note
    /// straight into the deployed ShieldedSwapAdapter with a REAL PLONK proof (circuits/build zkeys, generated at test
    /// time via ffi) -> deployed OmegaSwapFeeAdapter -> real SwapRouter02 WETH/USDG 0.05% -> new USDG note. The USDG
    /// pool's ASP never approves anything; the exit owner ragequits the USDG note through the adapter.
    function test_dryrun_shieldedSwap_wethNote_to_usdgNote_realProof_exitRagequit() public onlyDryRun {
        if (!_shieldedDeployed()) {
            vm.skip(true);
            return;
        }
        _shCreatePools();
        _shDeposit();
        // SwapRouter02 timelock (started by the deploy script) has passed; anyone enables it.
        if (!adapter.routerEnabled(swapRouter)) {
            vm.warp(block.timestamp + adapter.ROUTER_DELAY());
            adapter.enableRouter(swapRouter);
        }
        (uint256 out, uint256 outLabel) = _shSpend();
        _shExit(out, outLabel);
    }

    function _shCreatePools() internal {
        PrivacyPoolRegistry r = PrivacyPoolRegistry(vm.parseJsonAddress(dep, ".privacyPoolRegistry"));
        shSwap = ShieldedSwapAdapter(payable(vm.parseJsonAddress(dep, ".shieldedSwapAdapter")));
        shH2 = IPoseidon2(vm.parseJsonAddress(dep, ".poseidon2"));
        uint128 usdgUnit = uint128(10 ** IERC20D(usdg).decimals());
        // Post-deploy privacy-multisig action, then permissionless pool creation.
        vm.startPrank(vm.parseJsonAddress(cfg, ".roles.privacyAdmin"));
        r.setAssetPolicy(weth, true, 100, 0.001 ether, 100 ether);
        r.setAssetPolicy(usdg, true, 100, usdgUnit, 1_000_000 * usdgUnit);
        vm.stopPrank();
        PrivacyPoolRegistry.PoolConfig memory c = PrivacyPoolRegistry.PoolConfig({
            asset: weth, vettingFeeBps: 0, feeSink: r.GOVERNED_FEE_SINK(), aspPostman: shPostman, minDeposit: 0.01 ether
        });
        vm.prank(makeAddr("dryrun-shielded-pool-creator"));
        shWethPool = OmegaPrivacyPool(payable(r.createPool(c)));
        c.asset = usdg;
        c.minDeposit = usdgUnit;
        vm.prank(makeAddr("dryrun-shielded-pool-creator"));
        shUsdgPool = OmegaPrivacyPool(payable(r.createPool(c)));
        assertTrue(r.isRegistered(address(shWethPool)) && r.isRegistered(address(shUsdgPool)));
    }

    function _shDeposit() internal {
        DryNote memory n;
        n.nullifier = uint256(keccak256("dryrun-shielded-nullifier")) % SNARK_SCALAR_FIELD;
        n.secret = uint256(keccak256("dryrun-shielded-secret")) % SNARK_SCALAR_FIELD;
        uint256 gross = 0.1 ether;
        n.value = gross - gross * shWethPool.depositFeeBps() / 10_000; // note value after the governed deposit fee
        address depositor = makeAddr("dryrun-shielded-depositor");
        deal(weth, depositor, gross);
        uint256 pre = shH2.poseidon([n.nullifier, n.secret]);
        vm.startPrank(depositor);
        IERC20D(weth).approve(address(shWethPool), gross);
        uint256 g = gasleft();
        n.commitment = shWethPool.deposit(weth, gross, pre);
        emit log_named_uint("shielded: WETH pool deposit gas", g - gasleft());
        vm.stopPrank();
        n.label = uint256(keccak256(abi.encodePacked(shWethPool.SCOPE(), shWethPool.depositNonce()))) % SNARK_SCALAR_FIELD;
        shNote = n;
        uint256 aspRoot = _poseidonRoot(shH2, shWethPool, n.label);
        vm.prank(shPostman);
        shWethPool.setAspRoot(aspRoot, bytes32("dryrun-asp"));
    }

    function _shSpend() internal returns (uint256 out, uint256 outLabel) {
        uint256 amountIn = shNote.value - SH_RELAY_FEE;
        // Governed shielded-swap fee: surcharge (SWAP_SHIELDED - legacy FEE_BPS) to the privacy OmegaFeeSink, then the
        // legacy adapter's FEE_BPS on the rest to the FeeCollector.
        (uint16 surBps,,) = shSwap.feeSplitBps();
        shSurcharge = amountIn * surBps / 10_000;
        shSwapIn = amountIn - shSurcharge;
        (uint256 quoted,,,) = IQuoterV2D(quoter).quoteExactInputSingle(
            IQuoterV2D.QuoteExactInputSingleParams(weth, usdg, shSwapIn - adapter.quoteFee(shSwapIn), 500, 0)
        );
        shSinkBefore = shSwap.FEE_SINK() == address(0) ? 0 : IERC20D(weth).balanceOf(shSwap.FEE_SINK());
        assertGt(quoted, 0, "no WETH/USDG liquidity on the fork");
        PrivacyPoolBase.Withdrawal memory w = _shWithdrawal(quoted * 99 / 100);
        (uint256[24] memory proof, uint256[6] memory pub) = _proveDry(shWethPool, shNote, w);

        uint256 c0 = IERC20D(weth).balanceOf(address(collector));
        vm.prank(shRelayer);
        uint256 g = gasleft();
        shWethPool.withdraw(w, proof, pub);
        emit log_named_uint("shielded: withdraw+swap+deposit gas (real proof)", g - gasleft());
        out = IERC20D(usdg).balanceOf(address(shUsdgPool));
        assertTrue(shWethPool.spentNullifiers(pub[1]), "nullifier spent");
        assertGe(out, quoted * 99 / 100, "USDG out >= minAmountOut");
        out = _shCheckFees(out, c0);
        assertEq(IERC20D(weth).balanceOf(shRelayer), SH_RELAY_FEE, "relay fee");
        assertEq(IERC20D(weth).balanceOf(address(shWethPool)), shWethPool.accruedFees(), "WETH pool holds only its fees");
        outLabel = uint256(keccak256(abi.encodePacked(shUsdgPool.SCOPE(), uint256(1)))) % SNARK_SCALAR_FIELD;
        assertEq(shUsdgPool.depositors(outLabel), address(shSwap), "output note depositor = adapter");
        _assertAdapterEmpty(address(shSwap));
        emit log_named_uint("shielded: WETH in after relay fee", amountIn);
        emit log_named_uint("shielded: Omega fee (WETH) to FeeCollector", adapter.quoteFee(shSwapIn));
        emit log_named_uint("shielded: USDG out into new note", out);

        // replay refused
        vm.prank(shRelayer);
        vm.expectRevert(PrivacyPoolBase.NullifierSpent.selector);
        shWethPool.withdraw(w, proof, pub);
    }

    uint256 internal shSurcharge;
    uint256 internal shSwapIn;
    uint256 internal shSinkBefore;

    /// Fee checks of the shielded swap; returns the new note's value (output minus the output pool's deposit fee).
    function _shCheckFees(uint256 out, uint256 c0) internal returns (uint256) {
        uint256 outFee = out * shUsdgPool.depositFeeBps() / 10_000;
        assertEq(shUsdgPool.totalNoteValue(), out - outFee, "whole output (minus the pool deposit fee) is the new note");
        assertEq(IERC20D(weth).balanceOf(address(collector)) - c0, adapter.quoteFee(shSwapIn), "Omega fee in FeeCollector");
        address psink = shSwap.FEE_SINK();
        if (psink != address(0)) {
            assertEq(IERC20D(weth).balanceOf(psink) - shSinkBefore, shSurcharge, "shielded surcharge in the privacy fee sink");
        }
        emit log_named_uint("shielded: surcharge (WETH) to privacy fee sink", shSurcharge);
        emit log_named_uint("shielded: output pool deposit fee (USDG)", outFee);
        return out - outFee;
    }

    function _shWithdrawal(uint256 minOut) internal view returns (PrivacyPoolBase.Withdrawal memory w) {
        uint256 outPre = shH2.poseidon([_shOutNullifier(), _shOutSecret()]);
        ShieldedSwapAdapter.SwapAction memory a = ShieldedSwapAdapter.SwapAction({
            router: swapRouter,
            poolFee: 500,
            minAmountOut: minOut,
            deadline: uint64(block.timestamp + 20 minutes),
            outputPool: address(shUsdgPool),
            outputPrecommitment: outPre,
            exitCommitment: keccak256(abi.encode(shExitOwner, SH_SALT)),
            maxFeeBps: 100
        });
        w.processor = shRelayer;
        w.recipient = address(shSwap);
        w.feeRecipient = shRelayer;
        w.relayFee = SH_RELAY_FEE;
        w.data = abi.encode(a);
    }

    function _shOutNullifier() internal pure returns (uint256) {
        return uint256(keccak256("dryrun-shielded-out-nullifier")) % SNARK_SCALAR_FIELD;
    }

    function _shOutSecret() internal pure returns (uint256) {
        return uint256(keccak256("dryrun-shielded-out-secret")) % SNARK_SCALAR_FIELD;
    }

    /// Exit ragequit of the USDG note: the USDG pool's ASP root was never set.
    function _shExit(uint256 out, uint256 outLabel) internal {
        assertEq(shUsdgPool.aspRoot(), 0);
        (uint256[24] memory ep, uint256[5] memory epub) = _proveRagequitDry(
            out, outLabel, _shOutNullifier(), _shOutSecret(), shUsdgPool.ragequitContext(address(shSwap))
        );
        vm.prank(makeAddr("dryrun-not-exit-owner"));
        vm.expectRevert(bytes4(keccak256("NotExitOwner()")));
        shSwap.exitRagequit(address(shUsdgPool), ep, epub, SH_SALT);
        vm.prank(shExitOwner);
        uint256 g = gasleft();
        shSwap.exitRagequit(address(shUsdgPool), ep, epub, SH_SALT);
        emit log_named_uint("shielded: exitRagequit gas", g - gasleft());
        assertEq(IERC20D(usdg).balanceOf(shExitOwner), out, "exit owner received the full USDG note");
        assertEq(IERC20D(usdg).balanceOf(address(shUsdgPool)), shUsdgPool.accruedFees(), "USDG pool holds only its fees");
        _assertAdapterEmpty(address(shSwap));
    }

    function _assertAdapterEmpty(address a) internal view {
        assertEq(IERC20D(weth).balanceOf(a), 0, "adapter kept WETH");
        assertEq(IERC20D(usdg).balanceOf(a), 0, "adapter kept USDG");
        assertEq(a.balance, 0, "adapter kept ETH");
    }

    /// Root of a depth-20 Poseidon tree (the pool's zero values) holding one leaf.
    function _poseidonRoot(IPoseidon2 h2, OmegaPrivacyPool pool, uint256 leaf) internal view returns (uint256 cur) {
        cur = leaf;
        for (uint256 lvl = 0; lvl < 20; lvl++) {
            cur = h2.poseidon([cur, pool.zeros(lvl)]);
        }
    }

    function _dryRagequit(address pool, address depositor, uint256 value, uint256 label, uint256 n, uint256 s) internal {
        (uint256[24] memory rq, uint256[5] memory rqPub) =
            _proveRagequitDry(value, label, n, s, OmegaPrivacyPool(payable(pool)).ragequitContext(depositor));
        // a copy of the proof is useless to anyone else
        vm.prank(makeAddr("dryrun-front-runner"));
        vm.expectRevert(PrivacyPoolBase.NotDepositor.selector);
        IShieldedRagequitPool(pool).ragequit(rq, rqPub);
        vm.prank(depositor);
        IShieldedRagequitPool(pool).ragequit(rq, rqPub);
    }

    /// Real ragequit proof (circuit revision 2) via test/privacy/scripts/shielded-prover.cjs prove-ragequit.
    function _proveRagequitDry(uint256 value, uint256 label, uint256 n, uint256 s, uint256 context)
        internal
        returns (uint256[24] memory proof, uint256[5] memory pub)
    {
        string memory json = string.concat(
            '{"value":"', vm.toString(value), '","label":"', vm.toString(label), '","nullifier":"', vm.toString(n),
            '","secret":"', vm.toString(s), '","context":"', vm.toString(context), '"}'
        );
        string[] memory cmd = new string[](4);
        cmd[0] = "node";
        cmd[1] = "test/privacy/scripts/shielded-prover.cjs";
        cmd[2] = "prove-ragequit";
        cmd[3] = json;
        (proof, pub) = abi.decode(vm.ffi(cmd), (uint256[24], uint256[5]));
    }

    function _proveDry(OmegaPrivacyPool pool, DryNote memory n, PrivacyPoolBase.Withdrawal memory w)
        internal
        returns (uint256[24] memory proof, uint256[6] memory pub)
    {
        string memory json = string.concat(
            '{"leaves":["', vm.toString(n.commitment), '"],"aspLabels":["', vm.toString(n.label),
            '"],"leafIndex":0,"value":"', vm.toString(n.value), '","label":"', vm.toString(n.label),
            '","nullifier":"', vm.toString(n.nullifier), '","secret":"', vm.toString(n.secret)
        );
        json = string.concat(
            json, '","withdrawn":"', vm.toString(n.value), '","context":"', vm.toString(pool.computeContext(w)),
            '","changeNullifier":"', vm.toString(uint256(keccak256("dryrun-change")) % SNARK_SCALAR_FIELD),
            '","changeSecret":"1","skipChange":true}'
        );
        string[] memory cmd = new string[](4);
        cmd[0] = "node";
        cmd[1] = "test/privacy/scripts/shielded-prover.cjs";
        cmd[2] = "prove";
        cmd[3] = json;
        (proof, pub) = abi.decode(vm.ffi(cmd), (uint256[24], uint256[6]));
        assertEq(pub[3], pool.currentRoot(), "prover tree != pool tree");
        assertEq(pub[4], pool.aspRoot(), "prover ASP tree != pool ASP root");
    }

    // ------------------------------------------------------------------ universal swap (any token)

    function _uni() internal view returns (UNI u) {
        if (vm.keyExistsJson(dep, ".universalSwapAdapter")) u = UNI(payable(vm.parseJsonAddress(dep, ".universalSwapAdapter")));
    }

    function test_dryrun_universal_rolesAndTimelock() public onlyDryRun {
        UNI u = _uni();
        if (address(u) == address(0)) {
            vm.skip(true);
            return;
        }
        assertFalse(u.hasRole(bytes32(0), deployer), "deployer admin");
        assertFalse(u.hasRole(u.VENUE_MANAGER_ROLE(), deployer), "deployer venue manager");
        assertFalse(u.hasRole(u.VENUE_GUARDIAN_ROLE(), deployer), "deployer venue guardian");
        assertFalse(u.isVenue(swapRouter, 0), "router must wait for the venue timelock");
        assertGt(u.venueEta(swapRouter), block.timestamp, "router proposal pending");
        vm.expectRevert();
        u.enableVenue(swapRouter);
    }

    /// @dev WETH -> long-tail token (JEPA, Uniswap v3 0.01%) after the venue timelock, fee from the input to the
    ///      FeeCollector under the universal product; the 40/50/10 split itself is covered by the legacy swap test.
    function test_dryrun_universal_anyTokenSwap_feeToCollector() public onlyDryRun {
        UNI u = _uni();
        if (address(u) == address(0)) {
            vm.skip(true);
            return;
        }
        vm.warp(block.timestamp + u.VENUE_DELAY());
        u.enableVenue(swapRouter); // permissionless after the timelock
        address jepa = 0xDF6C8Bca83d2BE1D612C3673054cCAff81401963;
        address user = makeAddr("dryrun-universal-user");
        deal(weth, user, 1 ether);
        vm.prank(user);
        IERC20D(weth).approve(address(u), type(uint256).max);
        UNI.Leg[] memory legs = new UNI.Leg[](1);
        legs[0] = UNI.Leg({kind: 0, venue: swapRouter, tokenIn: weth, tokenOut: jepa, data: abi.encodePacked(weth, uint24(100), jepa)});
        UNI.UniversalSwapQuote memory q = UNI.UniversalSwapQuote({
            user: user,
            tokenIn: weth,
            tokenOut: jepa,
            amountIn: 0.01 ether,
            legs: legs,
            feeToken: weth,
            feeBps: u.currentFeeBps(weth, jepa),
            minAmountOut: 1,
            recipient: user,
            nonce: 1,
            deadline: uint64(block.timestamp + 600)
        });
        assertEq(q.feeBps, 30, "SWAP_STANDARD starting value");
        uint256 c0 = IERC20D(weth).balanceOf(address(collector));
        vm.prank(user);
        (uint256 out,) = u.swap(q, "");
        assertGt(out, 0);
        assertEq(IERC20D(weth).balanceOf(address(collector)) - c0, 0.01 ether * 30 / 10_000, "fee in WETH to FeeCollector");
        assertEq(IERC20D(weth).balanceOf(address(u)), 0, "adapter keeps nothing");
    }
}
