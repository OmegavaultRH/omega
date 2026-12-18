// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// R-124: permissionless, policy-gated privacy pool registry. EXPERIMENTAL / LOCAL ONLY.

import {Test} from "forge-std/Test.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {OmegaFeeConfig} from "../../src/economics/OmegaFeeConfig.sol";
import {PrivacyPoolBase} from "../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../src/privacy/OmegaPrivacyPool.sol";
import {PrivacyPoolRegistry} from "../../src/privacy/PrivacyPoolRegistry.sol";
import {PrivacyPoolFactory} from "../../src/privacy/PrivacyPoolFactory.sol";
import {QuantumAuthPrivacyPool} from "../../src/privacy/QuantumAuthPrivacyPool.sol";
import {QuantumPrivacyPoolFactory} from "../../src/privacy/QuantumPrivacyPoolFactory.sol";
import {
    IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawVerifier, IWithdrawPQVerifier, IRagequitVerifier
} from "../../src/privacy/interfaces/IPoseidon.sol";
import {PreimageRagequitVerifier, preimageRagequit} from "./RagequitTestSupport.sol";
import {IPoolPQVerifier} from "../../src/privacy/interfaces/IPoolPQVerifier.sol";
import {IFeeSink} from "../../src/privacy/interfaces/IFeeSink.sol";
import {PoseidonBytecode} from "../../src/privacy/generated/PoseidonBytecode.sol";
import {WithdrawVerifier} from "../../src/privacy/generated/WithdrawVerifier.sol";
import {WithdrawPQVerifier} from "../../src/privacy/generated/WithdrawPQVerifier.sol";
import {
    MockERC20,
    MockFeeSink,
    MockGovernedFeeConfig,
    TestOnlyAcceptAllWithdrawVerifier,
    TestOnlyAcceptAllWithdrawPQVerifier,
    TestOnlyMockPQVerifier
} from "./PrivacyMocks.sol";

abstract contract RegistryFixture is Test {
    address internal constant ECON_NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
    IPoseidon1 internal h1;
    IPoseidon2 internal h2;
    IPoseidon3 internal h3;
    AssetRegistry internal assets;
    MockERC20 internal token;
    MockFeeSink internal sink;
    MockGovernedFeeConfig internal feeCfg; // governed fee: every registry pool reads its deposit fee (50 bps) here
    TestOnlyMockPQVerifier internal pqAuth; // TEST-ONLY stand-in for the ML-DSA verifier
    IRagequitVerifier internal rqv; // TEST-ONLY preimage ragequit verifier (RagequitTestSupport.sol)
    address internal admin = makeAddr("registryAdmin");
    address internal guardian = makeAddr("registryGuardian");
    address internal postman = makeAddr("aspPostman");

    function _baseRegistrySetUp() internal {
        h1 = IPoseidon1(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_1));
        h2 = IPoseidon2(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_2));
        h3 = IPoseidon3(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_3));
        sink = new MockFeeSink();
        feeCfg = new MockGovernedFeeConfig(50);
        pqAuth = new TestOnlyMockPQVerifier();
        rqv = IRagequitVerifier(address(new PreimageRagequitVerifier(h1, h2, h3)));
        token = new MockERC20();
        assets = new AssetRegistry(address(this));
        assets.grantRole(assets.ASSET_MANAGER_ROLE(), address(this));
        assets.listAsset(ECON_NATIVE, AssetRegistry.TokenClass.Native, assets.FLAG_FEE_INPUT());
        assets.listAsset(address(token), AssetRegistry.TokenClass.StandardERC20, assets.FLAG_FEE_INPUT());
    }

    function _newRegistry(IWithdrawVerifier v, IWithdrawPQVerifier pv) internal returns (PrivacyPoolRegistry r) {
        r = new PrivacyPoolRegistry(admin, guardian, assets, v, rqv, h1, h2, h3, pv, IPoolPQVerifier(address(pqAuth)), address(feeCfg), address(sink));
        vm.startPrank(admin);
        r.setAssetPolicy(address(0), true, 100, 0.01 ether, 100 ether);
        r.setAssetPolicy(address(token), true, 50, 1 ether, 1_000_000 ether);
        vm.stopPrank();
    }

    function _nativeCfg() internal view returns (PrivacyPoolRegistry.PoolConfig memory) {
        return PrivacyPoolRegistry.PoolConfig({
            asset: address(0), vettingFeeBps: 0, feeSink: address(sink), aspPostman: postman, minDeposit: 0.01 ether
        });
    }

    /// slot 43 packs rootCount (bytes 0..8) and nextLeafIndex (bytes 8..12)
    function _setNextLeafIndex(address pool, uint32 idx) internal {
        bytes32 slot = bytes32(uint256(43));
        uint256 word = uint256(vm.load(pool, slot));
        word = (word & ~(uint256(type(uint32).max) << 64)) | (uint256(idx) << 64);
        vm.store(pool, slot, bytes32(word));
        assertEq(OmegaPrivacyPool(payable(pool)).nextLeafIndex(), idx);
    }
}

contract PrivacyPoolRegistryTest is RegistryFixture {
    PrivacyPoolRegistry internal reg;
    WithdrawVerifier internal verifier;
    WithdrawPQVerifier internal pqVerifier;

    PrivacyPoolRegistry.PoolKind internal constant CLASSICAL = PrivacyPoolRegistry.PoolKind.Classical;
    PrivacyPoolRegistry.PoolKind internal constant QUANTUM = PrivacyPoolRegistry.PoolKind.QuantumAuth;

    function setUp() public {
        _baseRegistrySetUp();
        verifier = new WithdrawVerifier();
        pqVerifier = new WithdrawPQVerifier();
        reg = _newRegistry(IWithdrawVerifier(address(verifier)), IWithdrawPQVerifier(address(pqVerifier)));
    }

    // ------------------------------------------------------------------ creation
    function test_create_permissionlessDeterministicAndRecorded() public {
        PrivacyPoolRegistry.PoolConfig memory c = _nativeCfg();
        address predicted = reg.predictPoolAddress(CLASSICAL, c);
        address creator = makeAddr("anyone");
        vm.prank(creator);
        address pool = reg.createPool(c);
        assertEq(pool, predicted, "CREATE2 address");
        PrivacyPoolRegistry.PoolRecord memory r = reg.getPool(pool);
        assertEq(r.creator, creator);
        assertEq(r.asset, address(0));
        assertEq(r.verifier, address(verifier));
        assertEq(r.aspPostman, postman);
        assertEq(r.feeSink, address(sink));
        assertEq(r.vettingFeeBps, 0);
        assertEq(r.minDeposit, 0.01 ether);
        assertEq(r.generation, 1);
        assertEq(uint8(r.status), uint8(PrivacyPoolRegistry.Status.Active));
        assertEq(r.configKey, reg.configKey(CLASSICAL, c));
        assertEq(uint8(r.kind), uint8(CLASSICAL));
        assertEq(r.pqVerifier, address(0));
        // the pool really is configured as recorded, and has no owner
        OmegaPrivacyPool p = OmegaPrivacyPool(payable(pool));
        assertEq(p.ASSET(), address(0));
        assertEq(address(p.VERIFIER()), address(verifier));
        assertEq(p.ASP_POSTMAN(), postman);
        assertEq(address(p.FEE_SINK()), address(sink));
        assertEq(p.VETTING_FEE_BPS(), 0);
        assertEq(address(p.FEE_CONFIG()), address(feeCfg));
        assertEq(p.depositFeeBps(), 50); // governed: read live from the fee config
        assertEq(p.MIN_DEPOSIT(), 0.01 ether);
        assertTrue(reg.isRegistered(pool));
        assertEq(reg.poolsByAsset(address(0)).length, 1);
        assertEq(reg.allPools()[0], pool);
        // erc20 pool
        address tp = reg.createPool(
            PrivacyPoolRegistry.PoolConfig({
                asset: address(token), vettingFeeBps: 0, feeSink: address(sink), aspPostman: postman, minDeposit: 10 ether
            })
        );
        assertEq(OmegaPrivacyPool(payable(tp)).ASSET(), address(token));
    }

    function test_create_rejectsAssetsFailingPolicy() public {
        PrivacyPoolRegistry.PoolConfig memory c = _nativeCfg();
        // a token listed in the AssetRegistry but not enabled by registry policy
        MockERC20 other = new MockERC20();
        assets.listAsset(address(other), AssetRegistry.TokenClass.StandardERC20, assets.FLAG_FEE_INPUT());
        c.asset = address(other);
        c.minDeposit = 1 ether;
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.AssetNotAllowed.selector, address(other)));
        reg.createPool(c);
        // enabled by policy but not listed in the AssetRegistry
        MockERC20 unlisted = new MockERC20();
        vm.prank(admin);
        reg.setAssetPolicy(address(unlisted), true, 50, 1, 1 ether);
        c.asset = address(unlisted);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.AssetNotAllowed.selector, address(unlisted)));
        reg.createPool(c);
        // delisted in the AssetRegistry after being enabled
        assets.delistAsset(ECON_NATIVE);
        assertFalse(reg.isAssetAllowed(address(0)));
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.AssetNotAllowed.selector, address(0)));
        reg.createPool(_nativeCfg());
        // policy disabled
        assets.listAsset(ECON_NATIVE, AssetRegistry.TokenClass.Native, assets.FLAG_FEE_INPUT());
        assertTrue(reg.isAssetAllowed(address(0)));
        vm.prank(admin);
        reg.setAssetPolicy(address(0), false, 0, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.AssetNotAllowed.selector, address(0)));
        reg.createPool(_nativeCfg());
    }

    function test_create_rejectsOutOfBoundsParameters() public {
        PrivacyPoolRegistry.PoolConfig memory c = _nativeCfg();
        c.minDeposit = 0.01 ether - 1;
        vm.expectRevert(PrivacyPoolRegistry.ParameterOutOfBounds.selector);
        reg.createPool(c);
        c = _nativeCfg();
        c.minDeposit = 100 ether + 1;
        vm.expectRevert(PrivacyPoolRegistry.ParameterOutOfBounds.selector);
        reg.createPool(c);
        c = _nativeCfg();
        c.asset = address(token);
        c.minDeposit = 1 ether;
        c.vettingFeeBps = 51; // token cap is 50 bps
        vm.expectRevert(PrivacyPoolRegistry.ParameterOutOfBounds.selector);
        reg.createPool(c);
        c = _nativeCfg();
        c.aspPostman = address(0);
        vm.expectRevert(PrivacyPoolRegistry.ParameterOutOfBounds.selector);
        reg.createPool(c);
        c = _nativeCfg();
        c.feeSink = makeAddr("eoaSink"); // fees would be unflushable
        vm.expectRevert(PrivacyPoolRegistry.ParameterOutOfBounds.selector);
        reg.createPool(c);
    }

    function test_policy_boundsValidatedAndAdminOnly() public {
        vm.expectRevert(PrivacyPoolRegistry.NotAdmin.selector);
        reg.setAssetPolicy(address(0), true, 50, 1, 2);
        vm.startPrank(admin);
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector);
        reg.setAssetPolicy(address(0), true, 101, 1, 2); // fee cap above 1 %
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector);
        reg.setAssetPolicy(address(0), true, 50, 0, 2); // zero floor
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector);
        reg.setAssetPolicy(address(0), true, 50, 3, 2); // floor > ceiling
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector);
        reg.setAssetPolicy(makeAddr("eoaAsset"), true, 50, 1, 2);
        vm.stopPrank();
    }

    function test_create_duplicateRefused() public {
        PrivacyPoolRegistry.PoolConfig memory c = _nativeCfg();
        address pool = reg.createPool(c);
        vm.prank(makeAddr("someoneElse"));
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.DuplicatePool.selector, pool));
        reg.createPool(c);
        // a different config is not a duplicate
        c.minDeposit = 0.1 ether;
        address other = reg.createPool(c);
        assertTrue(other != pool);
        assertEq(reg.poolsByAsset(address(0)).length, 2);
    }

    function test_constructor_rejectsBadConfig() public {
        IWithdrawVerifier v = IWithdrawVerifier(address(verifier));
        IWithdrawPQVerifier pv = IWithdrawPQVerifier(address(pqVerifier));
        IPoolPQVerifier pa = IPoolPQVerifier(address(pqAuth));
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector);
        new PrivacyPoolRegistry(address(0), guardian, assets, v, rqv, h1, h2, h3, pv, pa, address(feeCfg), address(sink));
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector);
        new PrivacyPoolRegistry(admin, address(0), assets, v, rqv, h1, h2, h3, pv, pa, address(feeCfg), address(sink));
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector);
        new PrivacyPoolRegistry(admin, guardian, AssetRegistry(makeAddr("eoa")), v, rqv, h1, h2, h3, pv, pa, address(feeCfg), address(sink));
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector);
        new PrivacyPoolRegistry(admin, guardian, assets, v, IRagequitVerifier(makeAddr("eoaRQ")), h1, h2, h3, pv, pa, address(feeCfg), address(sink));
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector);
        new PrivacyPoolRegistry(admin, guardian, assets, IWithdrawVerifier(makeAddr("eoaV")), rqv, h1, h2, h3, pv, pa, address(feeCfg), address(sink));
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector);
        new PrivacyPoolRegistry(admin, guardian, assets, v, rqv, h1, h2, h3, IWithdrawPQVerifier(makeAddr("eoaPV")), pa, address(feeCfg), address(sink));
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector);
        new PrivacyPoolRegistry(admin, guardian, assets, v, rqv, h1, h2, h3, pv, IPoolPQVerifier(makeAddr("eoaPA")), address(feeCfg), address(sink));
    }

    function test_internalPolicyOnlyWithoutAssetRegistry() public {
        PrivacyPoolRegistry r = new PrivacyPoolRegistry(
            admin,
            guardian,
            AssetRegistry(address(0)),
            IWithdrawVerifier(address(verifier)), rqv,
            h1,
            h2,
            h3,
            IWithdrawPQVerifier(address(pqVerifier)),
            IPoolPQVerifier(address(pqAuth))
        , address(feeCfg), address(sink));
        assertFalse(r.isAssetAllowed(address(0)));
        vm.prank(admin);
        r.setAssetPolicy(address(0), true, 50, 0.01 ether, 1 ether);
        assertTrue(r.isAssetAllowed(address(0)));
        r.createPool(_nativeCfg());
    }

    function test_factory_onlyRegistryDeploys() public {
        PrivacyPoolFactory f = reg.FACTORY();
        assertEq(f.REGISTRY(), address(reg));
        PrivacyPoolFactory.PoolArgs memory a = PrivacyPoolFactory.PoolArgs({
            asset: address(0),
            vettingFeeBps: 0,
            feeSink: IFeeSink(address(0)),
            aspPostman: postman,
            minDeposit: 1,
            h1: h1,
            h2: h2,
            h3: h3,
            verifier: IWithdrawVerifier(address(verifier)),
            ragequitVerifier: rqv,
            feeConfig: address(0)
        });
        vm.expectRevert(PrivacyPoolFactory.NotRegistry.selector);
        f.deploy(bytes32(0), a);
    }

    // ------------------------------------------------------------------ RT-10 continuation
    function test_markFull_onlyWhenDepositsClosedThenSuccessorGeneration() public {
        PrivacyPoolRegistry.PoolConfig memory c = _nativeCfg();
        address pool = reg.createPool(c);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.DepositsStillOpen.selector, pool));
        reg.markFull(pool);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.UnknownPool.selector, address(0xdead)));
        reg.markFull(address(0xdead));
        // the pool fills up to DEPOSIT_CAPACITY
        OmegaPrivacyPool p = OmegaPrivacyPool(payable(pool));
        _setNextLeafIndex(pool, p.DEPOSIT_CAPACITY());
        assertFalse(p.depositsOpen());
        vm.prank(makeAddr("anyone"));
        reg.markFull(pool);
        assertEq(uint8(reg.getPool(pool).status), uint8(PrivacyPoolRegistry.Status.Full));
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.InvalidStatus.selector, pool));
        reg.markFull(pool);
        // the same config can now get its next generation, at a new deterministic address, linked as successor
        address predicted = reg.predictPoolAddress(CLASSICAL, c);
        address next = reg.createPool(c);
        assertEq(next, predicted);
        assertTrue(next != pool);
        assertEq(reg.getPool(next).generation, 2);
        assertEq(reg.getPool(pool).successor, next);
        assertEq(reg.latestPool(reg.configKey(CLASSICAL, c)), next);
        assertEq(reg.latestSuccessor(pool), next);
        // and generation 2 is now the active duplicate guard
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.DuplicatePool.selector, next));
        reg.createPool(c);
    }

    // ------------------------------------------------------------------ guardian
    function test_guardian_deprecateAndSupersede() public {
        PrivacyPoolRegistry.PoolConfig memory c = _nativeCfg();
        address a = reg.createPool(c);
        c.minDeposit = 0.05 ether;
        address b = reg.createPool(c);
        address t = reg.createPool(
            PrivacyPoolRegistry.PoolConfig({
                asset: address(token), vettingFeeBps: 0, feeSink: address(sink), aspPostman: postman, minDeposit: 1 ether
            })
        );
        vm.expectRevert(PrivacyPoolRegistry.NotGuardian.selector);
        reg.deprecate(a, "x");
        vm.expectRevert(PrivacyPoolRegistry.NotGuardian.selector);
        vm.prank(admin);
        reg.supersede(a, b);

        vm.startPrank(guardian);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.InvalidSuccessor.selector, t));
        reg.supersede(a, t); // other asset
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.InvalidSuccessor.selector, a));
        reg.supersede(a, a);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.InvalidSuccessor.selector, address(0xbeef)));
        reg.supersede(a, address(0xbeef));
        reg.supersede(a, b);
        assertEq(reg.getPool(a).successor, b);
        assertEq(uint8(reg.getPool(a).status), uint8(PrivacyPoolRegistry.Status.Deprecated));
        // no cycles: a is no longer Active, so it cannot be anyone's successor
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.InvalidSuccessor.selector, a));
        reg.supersede(b, a);
        reg.deprecate(b, "rotate");
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.InvalidStatus.selector, b));
        reg.deprecate(b, "again");
        vm.stopPrank();
        assertEq(reg.getPool(b).deprecationReason, bytes32("rotate"));
        // a deprecated config can get a new generation permissionlessly
        address b2 = reg.createPool(c);
        assertEq(reg.getPool(b).successor, b2);
        assertEq(reg.latestSuccessor(a), b2);
    }

    function test_adminTwoStepAndGuardianRotation() public {
        address next = makeAddr("nextAdmin");
        vm.prank(admin);
        reg.transferAdmin(next);
        vm.expectRevert(PrivacyPoolRegistry.NotPendingAdmin.selector);
        reg.acceptAdmin();
        vm.prank(next);
        reg.acceptAdmin();
        assertEq(reg.admin(), next);
        vm.prank(admin);
        vm.expectRevert(PrivacyPoolRegistry.NotAdmin.selector);
        reg.setGuardian(address(1));
        vm.prank(next);
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector);
        reg.setGuardian(address(0));
        vm.prank(next);
        reg.setGuardian(address(1));
        assertEq(reg.guardian(), address(1));
    }

    // ------------------------------------------------------------------ QuantumAuth kind (A7)
    event PoolCreated(
        address indexed pool,
        address indexed creator,
        address indexed asset,
        PrivacyPoolRegistry.PoolKind kind,
        bytes32 configKey,
        uint32 generation,
        address verifier,
        address aspPostman,
        address feeSink,
        uint16 vettingFeeBps,
        uint128 minDeposit
    );

    function test_quantum_createPermissionlessDeterministicAndRecorded() public {
        PrivacyPoolRegistry.PoolConfig memory c = _nativeCfg();
        address predicted = reg.predictPoolAddress(QUANTUM, c);
        address creator = makeAddr("anyoneQ");
        bytes32 key = reg.configKey(QUANTUM, c);
        vm.expectEmit(true, true, true, true, address(reg));
        emit PoolCreated(predicted, creator, address(0), QUANTUM, key, 1, address(pqVerifier), postman, address(sink), 0, 0.01 ether);
        vm.prank(creator);
        address pool = reg.createQuantumAuthPool(c);
        assertEq(pool, predicted, "CREATE2 address through QUANTUM_FACTORY");
        PrivacyPoolRegistry.PoolRecord memory r = reg.getPool(pool);
        assertEq(uint8(r.kind), uint8(QUANTUM));
        assertEq(r.creator, creator);
        assertEq(r.verifier, address(pqVerifier));
        assertEq(r.pqVerifier, address(pqAuth));
        assertEq(r.configKey, key);
        assertEq(r.generation, 1);
        assertEq(uint8(r.status), uint8(PrivacyPoolRegistry.Status.Active));
        // the deployed contract really is a QuantumAuthPrivacyPool with the recorded configuration and no owner
        QuantumAuthPrivacyPool p = QuantumAuthPrivacyPool(payable(pool));
        assertEq(address(p.VERIFIER()), address(pqVerifier));
        assertEq(address(p.PQ_VERIFIER()), address(pqAuth));
        assertEq(p.ASSET(), address(0));
        assertEq(p.ASP_POSTMAN(), postman);
        assertEq(address(p.FEE_SINK()), address(sink));
        assertEq(p.VETTING_FEE_BPS(), 0);
        assertEq(address(p.FEE_CONFIG()), address(feeCfg));
        assertEq(p.depositFeeBps(), 50); // governed: read live from the fee config
        assertEq(p.MIN_DEPOSIT(), 0.01 ether);
        assertEq(p.WITHDRAW_AUTH_DOMAIN(), keccak256("OMEGA_QPP_WITHDRAW_AUTH_V0"));
        assertEq(reg.poolsByAsset(address(0))[0], pool);
        assertEq(reg.allPools()[0], pool);
        // same policy and bounds as the classical path
        c.minDeposit = 100 ether + 1;
        vm.expectRevert(PrivacyPoolRegistry.ParameterOutOfBounds.selector);
        reg.createQuantumAuthPool(c);
        c = _nativeCfg();
        c.feeSink = makeAddr("eoaSinkQ");
        vm.expectRevert(PrivacyPoolRegistry.ParameterOutOfBounds.selector);
        reg.createQuantumAuthPool(c);
        vm.prank(admin);
        reg.setAssetPolicy(address(0), false, 0, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.AssetNotAllowed.selector, address(0)));
        reg.createQuantumAuthPool(_nativeCfg());
    }

    /// configKey includes the kind: a QuantumAuth and a Classical pool with identical parameters coexist,
    /// each is its kind's duplicate guard, and neither is the other's successor.
    function test_quantum_kindIsPartOfConfigKey() public {
        PrivacyPoolRegistry.PoolConfig memory c = _nativeCfg();
        assertTrue(reg.configKey(QUANTUM, c) != reg.configKey(CLASSICAL, c));
        assertTrue(reg.predictPoolAddress(QUANTUM, c) != reg.predictPoolAddress(CLASSICAL, c));
        address classical = reg.createPool(c);
        address quantum = reg.createQuantumAuthPool(c);
        assertTrue(classical != quantum);
        assertEq(reg.latestPool(reg.configKey(CLASSICAL, c)), classical);
        assertEq(reg.latestPool(reg.configKey(QUANTUM, c)), quantum);
        assertEq(reg.getPool(classical).successor, address(0));
        assertEq(reg.getPool(quantum).generation, 1);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.DuplicatePool.selector, quantum));
        reg.createQuantumAuthPool(c);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.DuplicatePool.selector, classical));
        reg.createPool(c);
        // the generic configKey cannot be computed for an out-of-range kind
        (bool ok,) = address(reg).staticcall(
            abi.encodeWithSelector(
                bytes4(keccak256("configKey(uint8,(address,uint16,address,address,uint128))")),
                uint8(2),
                c
            )
        );
        assertFalse(ok, "kind 2 does not exist");
    }

    function test_quantum_markFullThenNextGenerationOfSameKind() public {
        PrivacyPoolRegistry.PoolConfig memory c = _nativeCfg();
        address classical = reg.createPool(c);
        address q1 = reg.createQuantumAuthPool(c);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.DepositsStillOpen.selector, q1));
        reg.markFull(q1);
        _setNextLeafIndex(q1, QuantumAuthPrivacyPool(payable(q1)).DEPOSIT_CAPACITY());
        vm.prank(makeAddr("anyone"));
        reg.markFull(q1);
        assertEq(uint8(reg.getPool(q1).status), uint8(PrivacyPoolRegistry.Status.Full));
        address predicted = reg.predictPoolAddress(QUANTUM, c);
        address q2 = reg.createQuantumAuthPool(c);
        assertEq(q2, predicted);
        assertEq(reg.getPool(q2).generation, 2);
        assertEq(uint8(reg.getPool(q2).kind), uint8(QUANTUM));
        assertEq(reg.getPool(q1).successor, q2, "auto-linked to the next QuantumAuth generation");
        assertEq(reg.latestSuccessor(q1), q2);
        // the classical pool with the same parameters was untouched
        assertEq(uint8(reg.getPool(classical).status), uint8(PrivacyPoolRegistry.Status.Active));
        assertEq(reg.getPool(classical).successor, address(0));
    }

    function test_quantum_guardianDeprecateAndSupersedeSameKindOnly() public {
        PrivacyPoolRegistry.PoolConfig memory c = _nativeCfg();
        address qa = reg.createQuantumAuthPool(c);
        address ca = reg.createPool(c);
        c.minDeposit = 0.05 ether;
        address qb = reg.createQuantumAuthPool(c);
        address cb = reg.createPool(c);
        address qt = reg.createQuantumAuthPool(
            PrivacyPoolRegistry.PoolConfig({
                asset: address(token), vettingFeeBps: 0, feeSink: address(sink), aspPostman: postman, minDeposit: 1 ether
            })
        );
        vm.startPrank(guardian);
        // cross-kind successors are refused in both directions
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.InvalidSuccessor.selector, cb));
        reg.supersede(qa, cb);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.InvalidSuccessor.selector, qb));
        reg.supersede(ca, qb);
        // same kind, other asset is refused too
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.InvalidSuccessor.selector, qt));
        reg.supersede(qa, qt);
        // same asset and same kind is accepted
        reg.supersede(qa, qb);
        reg.supersede(ca, cb);
        assertEq(reg.getPool(qa).successor, qb);
        assertEq(uint8(reg.getPool(qa).status), uint8(PrivacyPoolRegistry.Status.Deprecated));
        reg.deprecate(qb, "rotate");
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.InvalidStatus.selector, qb));
        reg.deprecate(qb, "again");
        vm.stopPrank();
        // a deprecated QuantumAuth config gets a new generation of the same kind, linked as successor
        address qb2 = reg.createQuantumAuthPool(c);
        assertEq(uint8(reg.getPool(qb2).kind), uint8(QUANTUM));
        assertEq(reg.getPool(qb).successor, qb2);
        assertEq(reg.latestSuccessor(qa), qb2);
        assertEq(reg.latestSuccessor(ca), cb, "classical chain unaffected");
    }

    function test_quantum_factoryOnlyRegistryDeploys() public {
        QuantumPrivacyPoolFactory f = reg.QUANTUM_FACTORY();
        assertEq(f.REGISTRY(), address(reg));
        assertTrue(address(f) != address(reg.FACTORY()));
        QuantumPrivacyPoolFactory.PoolArgs memory a = QuantumPrivacyPoolFactory.PoolArgs({
            asset: address(0),
            vettingFeeBps: 0,
            feeSink: IFeeSink(address(0)),
            aspPostman: postman,
            minDeposit: 1,
            h1: h1,
            h2: h2,
            h3: h3,
            verifier: IWithdrawPQVerifier(address(pqVerifier)),
            pqVerifier: IPoolPQVerifier(address(pqAuth)),
            feeConfig: address(0)
        });
        vm.expectRevert(QuantumPrivacyPoolFactory.NotRegistry.selector);
        f.deploy(bytes32(0), a);
        vm.prank(admin);
        vm.expectRevert(QuantumPrivacyPoolFactory.NotRegistry.selector);
        f.deploy(bytes32(0), a);
    }

    /// Both factories' creation code lives outside the registry's runtime: the registry stays far below EIP-170.
    function test_registryRuntimeBelowEip170() public view {
        assertLt(address(reg).code.length, 24_576);
        assertLt(address(reg.QUANTUM_FACTORY()).code.length, 24_576);
        assertLt(address(reg.FACTORY()).code.length, 24_576);
    }

    // ------------------------------------------------------------------ governed fees (docs/economics/fees.md)

    /// A registry with FEE_CONFIG creates only governed pools: fee 0 in the config, Omega's sink, live fee from the config.
    function test_governed_poolsReadFeeFromConfig() public {
        bytes32[] memory p = new bytes32[](1);
        uint16[] memory b = new uint16[](1);
        (p[0], b[0]) = (keccak256("POOL_DEPOSIT"), 25);
        OmegaFeeConfig cfg = new OmegaFeeConfig(makeAddr("feeOwner"), address(0), address(0), p, b, new address[](0));
        PrivacyPoolRegistry g = new PrivacyPoolRegistry(
            admin, guardian, assets, IWithdrawVerifier(address(verifier)), rqv, h1, h2, h3,
            IWithdrawPQVerifier(address(pqVerifier)), IPoolPQVerifier(address(pqAuth)), address(cfg), address(sink)
        );
        vm.prank(admin);
        g.setAssetPolicy(address(0), true, 100, 0.01 ether, 100 ether);

        PrivacyPoolRegistry.PoolConfig memory c = _nativeCfg();
        c.vettingFeeBps = 50; // a creator-chosen fee: refused in governed mode
        vm.expectRevert(PrivacyPoolRegistry.ParameterOutOfBounds.selector);
        g.createPool(c);
        c.vettingFeeBps = 0;
        c.feeSink = makeAddr("someoneElsesSink");
        vm.expectRevert(PrivacyPoolRegistry.ParameterOutOfBounds.selector);
        g.createPool(c);
        c.feeSink = address(sink);
        address predicted = g.predictPoolAddress(CLASSICAL, c);
        address pool = g.createPool(c);
        assertEq(pool, predicted);
        assertEq(address(PrivacyPoolBase(payable(pool)).FEE_CONFIG()), address(cfg));
        assertEq(PrivacyPoolBase(payable(pool)).depositFeeBps(), 25);
        address q = g.createQuantumAuthPool(c);
        assertEq(address(PrivacyPoolBase(payable(q)).FEE_CONFIG()), address(cfg));
    }

    function test_governed_constructorChecks() public {
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector); // sink without config
        new PrivacyPoolRegistry(
            admin, guardian, assets, IWithdrawVerifier(address(verifier)), rqv, h1, h2, h3,
            IWithdrawPQVerifier(address(pqVerifier)), IPoolPQVerifier(address(pqAuth)), address(0), address(sink)
        );
        // red team RT5: no fee config at all (creator-chosen vetting fee and sink) is refused
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector);
        new PrivacyPoolRegistry(
            admin, guardian, assets, IWithdrawVerifier(address(verifier)), rqv, h1, h2, h3,
            IWithdrawPQVerifier(address(pqVerifier)), IPoolPQVerifier(address(pqAuth)), address(0), address(0)
        );
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector); // config without sink
        new PrivacyPoolRegistry(
            admin, guardian, assets, IWithdrawVerifier(address(verifier)), rqv, h1, h2, h3,
            IWithdrawPQVerifier(address(pqVerifier)), IPoolPQVerifier(address(pqAuth)), address(feeCfg), address(0)
        );
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector); // EOA sink
        new PrivacyPoolRegistry(
            admin, guardian, assets, IWithdrawVerifier(address(verifier)), rqv, h1, h2, h3,
            IWithdrawPQVerifier(address(pqVerifier)), IPoolPQVerifier(address(pqAuth)), address(feeCfg), makeAddr("eoaSink")
        );
        vm.expectRevert(PrivacyPoolRegistry.InvalidConfig.selector); // EOA config
        new PrivacyPoolRegistry(
            admin, guardian, assets, IWithdrawVerifier(address(verifier)), rqv, h1, h2, h3,
            IWithdrawPQVerifier(address(pqVerifier)), IPoolPQVerifier(address(pqAuth)), makeAddr("eoaCfg"), address(sink)
        );
    }
}

/// Registry roles vs pool funds, with a TEST-ONLY accept-all verifier so withdrawals can run on
/// registry-created (CREATE2) pools. Real-proof soundness is covered by OmegaPrivacyPool.t.sol.
contract PrivacyPoolRegistryFundsTest is RegistryFixture {
    PrivacyPoolRegistry internal reg;
    OmegaPrivacyPool internal pool;
    QuantumAuthPrivacyPool internal qpool;
    address internal alice = makeAddr("alice");

    function setUp() public {
        _baseRegistrySetUp();
        reg = _newRegistry(
            IWithdrawVerifier(address(new TestOnlyAcceptAllWithdrawVerifier())),
            IWithdrawPQVerifier(address(new TestOnlyAcceptAllWithdrawPQVerifier()))
        );
        pool = OmegaPrivacyPool(payable(reg.createPool(_nativeCfg())));
        qpool = QuantumAuthPrivacyPool(payable(reg.createQuantumAuthPool(_nativeCfg())));
        vm.startPrank(postman);
        pool.setAspRoot(1, 0);
        qpool.setAspRoot(1, 0);
        vm.stopPrank();
    }

    function _deposit(address who, uint256 amount, uint256 n, uint256 s) internal returns (uint256 label) {
        uint256 pre = h2.poseidon([n, s]); // computed before the prank (an external call would consume it)
        vm.deal(who, amount);
        vm.prank(who);
        pool.deposit{value: amount}(address(0), amount, pre);
        label = uint256(keccak256(abi.encodePacked(pool.SCOPE(), pool.depositNonce()))) % pool.SNARK_SCALAR_FIELD();
    }

    function _withdraw(address to, uint256 value, uint256 nullifier, uint256 newCommitment) internal {
        PrivacyPoolBase.Withdrawal memory w =
            PrivacyPoolBase.Withdrawal({processor: to, recipient: to, feeRecipient: address(0), relayFee: 0, data: ""});
        uint256[6] memory pub = [
            newCommitment, h1.poseidon([nullifier]), value, pool.currentRoot(), pool.aspRoot(), pool.computeContext(w)
        ];
        uint256[24] memory proof;
        vm.prank(to);
        pool.withdraw(w, proof, pub);
    }

    /// Everything the guardian and admin can do, then every exit path still works and pays out in full.
    function test_registryActionsNeverBlockWithdrawRagequitOrFees() public {
        uint256 l1 = _deposit(alice, 1 ether, 11, 12);
        _deposit(alice, 2 ether, 21, 22);
        _deposit(alice, 3 ether, 31, 32);
        uint256 balance = address(pool).balance;

        // every registry power, used adversarially
        PrivacyPoolRegistry.PoolConfig memory c = _nativeCfg();
        c.minDeposit = 0.02 ether;
        address other = reg.createPool(c);
        vm.startPrank(guardian);
        reg.supersede(address(pool), other);
        reg.deprecate(other, "x");
        vm.stopPrank();
        vm.startPrank(admin);
        reg.setAssetPolicy(address(0), false, 0, 0, 0);
        reg.setGuardian(makeAddr("g2"));
        reg.transferAdmin(makeAddr("a2"));
        vm.stopPrank();
        assertEq(address(pool).balance, balance, "registry actions moved no funds");

        // registry roles hold no pool privilege
        address[4] memory roles = [admin, guardian, address(reg), address(reg.FACTORY())];
        for (uint256 i = 0; i < roles.length; i++) {
            (uint256[24] memory rrq, uint256[5] memory rpub) =
                preimageRagequit(h1, h2, h3, pool, roles[i], 0.995 ether, l1, 11, 12);
            vm.startPrank(roles[i]);
            vm.expectRevert(PrivacyPoolBase.NotPostman.selector);
            pool.setAspRoot(2, 0);
            vm.expectRevert(PrivacyPoolBase.NotDepositor.selector);
            pool.ragequit(rrq, rpub);
            vm.stopPrank();
        }

        // ragequit, partial and full withdrawals and the fee flush still work on the deprecated pool
        (uint256[24] memory rq, uint256[5] memory pub) =
            preimageRagequit(h1, h2, h3, pool, alice, 0.995 ether, l1, 11, 12);
        vm.prank(alice);
        pool.ragequit(rq, pub);
        assertEq(alice.balance, 0.995 ether);
        address bob = makeAddr("bobRecipient");
        _withdraw(bob, 1 ether, 21, 777); // partial, with a change note
        _withdraw(bob, 2.985 ether, 31, 0); // full, no change note
        assertEq(bob.balance, 3.985 ether);
        pool.flushFees();
        assertEq(sink.totalNative(), 0.03 ether);
        // deprecation is advisory: the pool itself keeps accepting deposits (clients route to the successor)
        _deposit(alice, 1 ether, 41, 42);
    }

    /// RT-10 continuation on a registry pool: tree completely full, marked Full, successor created; every note
    /// still exits (full withdrawal without change note, or ragequit) and nothing stays in the pool.
    function test_fullPoolSuccessorAndNoStuckFunds() public {
        uint256 l1 = _deposit(alice, 1 ether, 11, 12);
        _deposit(alice, 2 ether, 21, 22);
        _setNextLeafIndex(address(pool), uint32(1 << 20));
        reg.markFull(address(pool));
        address next = reg.createPool(_nativeCfg());
        assertEq(reg.getPool(address(pool)).successor, next);
        // deposits closed, partial withdrawals need a leaf
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        vm.expectRevert(PrivacyPoolBase.DepositCapacityReached.selector);
        pool.deposit{value: 1 ether}(address(0), 1 ether, 99);
        vm.expectRevert(PrivacyPoolBase.TreeFull.selector);
        this.externalWithdraw(makeAddr("r"), 1 ether, 21, 5);
        // full withdrawal and ragequit drain every note
        _withdraw(makeAddr("r"), 1.99 ether, 21, 0);
        (uint256[24] memory rq, uint256[5] memory pub) =
            preimageRagequit(h1, h2, h3, pool, alice, 0.995 ether, l1, 11, 12);
        vm.prank(alice);
        pool.ragequit(rq, pub);
        assertEq(pool.totalNoteValue(), 0);
        pool.flushFees();
        assertEq(address(pool).balance, 0, "no stuck funds");
    }

    function externalWithdraw(address to, uint256 value, uint256 nullifier, uint256 newCommitment) external {
        _withdraw(to, value, nullifier, newCommitment);
    }

    // ---------------------------------------------------------------- QuantumAuth pool (A7)
    function _qDeposit(address who, uint256 amount, uint256 n, uint256 s, bytes memory pk) internal returns (uint256 label) {
        uint256 pre = h3.poseidon([n, s, qpool.authKeyHashOf(pk)]);
        vm.deal(who, amount);
        vm.prank(who);
        qpool.deposit{value: amount}(address(0), amount, pre);
        label = uint256(keccak256(abi.encodePacked(qpool.SCOPE(), qpool.depositNonce()))) % qpool.SNARK_SCALAR_FIELD();
    }

    function _qRagequit(address who, uint256 value, uint256 label, uint256 n, uint256 s, bytes memory pk) internal {
        bytes memory sig = pqAuth.sign(pk, qpool.ragequitAuthMessage(value, label, h1.poseidon([n]), who));
        vm.prank(who);
        qpool.ragequit(value, label, n, s, pk, sig);
    }

    function _qWithdraw(address to, uint256 value, uint256 n, bytes memory pk) internal {
        PrivacyPoolBase.Withdrawal memory w =
            PrivacyPoolBase.Withdrawal({processor: to, recipient: to, feeRecipient: address(0), relayFee: 0, data: ""});
        uint256[7] memory pub = [
            0, h1.poseidon([n]), value, qpool.currentRoot(), qpool.aspRoot(), qpool.computeContext(w), qpool.authKeyHashOf(pk)
        ];
        bytes memory sig = pqAuth.sign(pk, qpool.withdrawAuthMessage(pub));
        uint256[24] memory proof;
        vm.prank(to);
        qpool.withdraw(w, proof, pub, pk, sig);
    }

    /// Every registry power used adversarially against a QuantumAuth pool: its funds do not move, no registry
    /// role gains a pool privilege, and every exit (PQ-authorized ragequit and withdrawal) still pays in full.
    function test_registryActionsNeverBlockQuantumExits() public {
        bytes memory pk1 = abi.encode("note-key-1");
        bytes memory pk2 = abi.encode("note-key-2");
        uint256 l1 = _qDeposit(alice, 1 ether, 11, 12, pk1);
        _qDeposit(alice, 2 ether, 21, 22, pk2);
        uint256 balance = address(qpool).balance;

        PrivacyPoolRegistry.PoolConfig memory c = _nativeCfg();
        c.minDeposit = 0.02 ether;
        address other = reg.createQuantumAuthPool(c);
        vm.startPrank(guardian);
        vm.expectRevert(abi.encodeWithSelector(PrivacyPoolRegistry.InvalidSuccessor.selector, address(pool)));
        reg.supersede(address(qpool), address(pool)); // classical successor refused
        reg.supersede(address(qpool), other);
        reg.deprecate(other, "x");
        vm.stopPrank();
        vm.startPrank(admin);
        reg.setAssetPolicy(address(0), false, 0, 0, 0);
        reg.setGuardian(makeAddr("g2"));
        reg.transferAdmin(makeAddr("a2"));
        vm.stopPrank();
        assertEq(address(qpool).balance, balance, "registry actions moved no funds");

        // registry roles (and both factories) hold no pool privilege, even holding a valid note-key signature
        address[5] memory roles = [admin, guardian, address(reg), address(reg.FACTORY()), address(reg.QUANTUM_FACTORY())];
        for (uint256 i = 0; i < roles.length; i++) {
            bytes memory sig = pqAuth.sign(pk1, qpool.ragequitAuthMessage(0.995 ether, l1, h1.poseidon([uint256(11)]), roles[i]));
            vm.startPrank(roles[i]);
            vm.expectRevert(PrivacyPoolBase.NotPostman.selector);
            qpool.setAspRoot(2, 0);
            vm.expectRevert(PrivacyPoolBase.NotDepositor.selector);
            qpool.ragequit(0.995 ether, l1, 11, 12, pk1, sig);
            vm.stopPrank();
        }

        // tree full and the record superseded: deposits close, every exit still works
        _setNextLeafIndex(address(qpool), uint32(1 << 20));
        assertFalse(qpool.depositsOpen());
        _qRagequit(alice, 0.995 ether, l1, 11, 12, pk1);
        assertEq(alice.balance, 0.995 ether);
        address bob = makeAddr("bobQ");
        _qWithdraw(bob, 1.99 ether, 21, pk2);
        assertEq(bob.balance, 1.99 ether);
        assertEq(qpool.totalNoteValue(), 0);
        qpool.flushFees();
        assertEq(address(qpool).balance, 0, "no stuck funds");
    }
}

/// Random registry operations (any caller, including admin and guardian) interleaved with user deposits,
/// withdrawals and ragequits across several pools of BOTH kinds (Classical and QuantumAuth).
contract RegistryHandler is Test {
    PrivacyPoolRegistry public reg;
    IPoseidon1 internal h1;
    IPoseidon2 internal h2;
    IPoseidon3 internal h3;
    TestOnlyMockPQVerifier internal pq;
    address internal postman;
    address internal sink;
    address[] public pools;
    mapping(address => bool) public isQuantum;
    mapping(address => uint256) public ghostBalance; // what users put in minus what users took out
    uint256 public ghostFlushed; // fees sent to the configured sink

    struct Note {
        address pool;
        address owner;
        uint256 value;
        uint256 label;
        uint256 n;
        uint256 s;
        bytes pk; // one-time ML-DSA key (QuantumAuth only; empty for Classical)
        bool spent;
    }

    Note[] internal _notes;
    uint256 internal salt;

    constructor(
        PrivacyPoolRegistry r,
        IPoseidon1 _h1,
        IPoseidon2 _h2,
        IPoseidon3 _h3,
        TestOnlyMockPQVerifier _pq,
        address pm,
        address sk
    ) {
        reg = r;
        h1 = _h1;
        h2 = _h2;
        h3 = _h3;
        pq = _pq;
        postman = pm;
        sink = sk;
        _create(0.01 ether, false);
        _create(0.01 ether, true);
    }

    function poolCount() external view returns (uint256) {
        return pools.length;
    }

    function noteCount() external view returns (uint256) {
        return _notes.length;
    }

    function note(uint256 i) external view returns (Note memory) {
        return _notes[i];
    }

    function _create(uint256 minDeposit, bool quantum) internal {
        PrivacyPoolRegistry.PoolConfig memory c = PrivacyPoolRegistry.PoolConfig({
            asset: address(0), vettingFeeBps: 0, feeSink: sink, aspPostman: postman, minDeposit: uint128(minDeposit)
        });
        address p;
        if (quantum) {
            try reg.createQuantumAuthPool(c) returns (address q) {
                p = q;
            } catch {}
        } else {
            try reg.createPool(c) returns (address q) {
                p = q;
            } catch {}
        }
        if (p == address(0)) return;
        pools.push(p);
        isQuantum[p] = quantum;
        vm.prank(postman);
        OmegaPrivacyPool(payable(p)).setAspRoot(1, 0);
    }

    // ---------------------------------------------------------------- registry actions
    function createPool(uint256 seed) external {
        _create(0.01 ether + (seed % 5) * 0.01 ether, seed % 2 == 1);
    }

    function guardianDeprecate(uint256 seed) external {
        vm.prank(reg.guardian());
        try reg.deprecate(pools[seed % pools.length], bytes32(seed)) {} catch {}
    }

    function guardianSupersede(uint256 a, uint256 b) external {
        address pa = pools[a % pools.length];
        address pb = pools[b % pools.length];
        vm.prank(reg.guardian());
        try reg.supersede(pa, pb) {
            assertEq(isQuantum[pa], isQuantum[pb], "successor of another kind accepted");
        } catch {}
    }

    function markFull(uint256 seed) external {
        try reg.markFull(pools[seed % pools.length]) {} catch {}
    }

    function adminPolicy(uint256 seed) external {
        vm.prank(reg.admin());
        try reg.setAssetPolicy(address(0), seed % 3 != 0, 100, 0.01 ether, 1 ether) {} catch {}
    }

    function adminRotateGuardian(uint256 seed) external {
        vm.prank(reg.admin());
        try reg.setGuardian(address(uint160(seed % 1000) + 1)) {} catch {}
    }

    /// a registry role, the registry itself or a factory trying pool functions directly
    function rolePokesPool(uint256 seed, uint256 noteIdx) external {
        address[5] memory roles =
            [reg.admin(), reg.guardian(), address(reg), address(reg.FACTORY()), address(reg.QUANTUM_FACTORY())];
        address who = roles[seed % 5];
        OmegaPrivacyPool p = OmegaPrivacyPool(payable(pools[seed % pools.length]));
        bytes memory qsig;
        Note memory nt;
        if (_notes.length > 0) {
            nt = _notes[noteIdx % _notes.length];
            if (isQuantum[nt.pool]) {
                // even a valid note-key signature bound to `who` does not help: the depositor check stays
                qsig = pq.sign(
                    nt.pk, QuantumAuthPrivacyPool(payable(nt.pool)).ragequitAuthMessage(nt.value, nt.label, h1.poseidon([nt.n]), who)
                );
            }
        }
        uint256[24] memory rq;
        uint256[5] memory pub;
        if (_notes.length > 0 && !isQuantum[nt.pool]) {
            (rq, pub) = preimageRagequit(h1, h2, h3, OmegaPrivacyPool(payable(nt.pool)), who, nt.value, nt.label, nt.n, nt.s);
        }
        vm.startPrank(who);
        try p.setAspRoot(seed % 7 + 2, 0) {} catch {}
        if (_notes.length > 0) {
            if (isQuantum[nt.pool]) {
                try QuantumAuthPrivacyPool(payable(nt.pool)).ragequit(nt.value, nt.label, nt.n, nt.s, nt.pk, qsig) {} catch {}
            } else {
                try OmegaPrivacyPool(payable(nt.pool)).ragequit(rq, pub) {} catch {}
            }
        }
        // anyone may flush; the fees go only to the pool's configured sink, never to the caller
        uint256 fees = p.accruedFees();
        try p.flushFees() {
            ghostBalance[address(p)] -= fees;
            ghostFlushed += fees;
        } catch {}
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- user actions
    function deposit(uint256 seed, uint256 amount) external {
        address pa = pools[seed % pools.length];
        OmegaPrivacyPool p = OmegaPrivacyPool(payable(pa));
        amount = bound(amount, p.MIN_DEPOSIT(), 50 ether);
        if (!p.depositsOpen()) return;
        address owner = address(uint160(uint256(keccak256(abi.encode("user", seed % 5)))));
        salt++;
        uint256 n = uint256(keccak256(abi.encode("n", salt))) % p.SNARK_SCALAR_FIELD();
        uint256 s = uint256(keccak256(abi.encode("s", salt))) % p.SNARK_SCALAR_FIELD();
        bytes memory pk;
        uint256 pre;
        if (isQuantum[pa]) {
            pk = abi.encode("note-key", salt);
            pre = h3.poseidon([n, s, QuantumAuthPrivacyPool(payable(pa)).authKeyHashOf(pk)]);
        } else {
            pre = h2.poseidon([n, s]);
        }
        vm.deal(owner, amount);
        vm.prank(owner);
        p.deposit{value: amount}(address(0), amount, pre);
        uint256 label = uint256(keccak256(abi.encodePacked(p.SCOPE(), p.depositNonce()))) % p.SNARK_SCALAR_FIELD();
        _notes.push(Note(pa, owner, amount - (amount * 50) / 10_000, label, n, s, pk, false));
        ghostBalance[pa] += amount;
    }

    function _ragequit(Note memory nt) internal {
        if (isQuantum[nt.pool]) {
            QuantumAuthPrivacyPool q = QuantumAuthPrivacyPool(payable(nt.pool));
            bytes memory sig = pq.sign(nt.pk, q.ragequitAuthMessage(nt.value, nt.label, h1.poseidon([nt.n]), nt.owner));
            vm.prank(nt.owner);
            q.ragequit(nt.value, nt.label, nt.n, nt.s, nt.pk, sig);
        } else {
            (uint256[24] memory rq, uint256[5] memory pub) = preimageRagequit(
                h1, h2, h3, OmegaPrivacyPool(payable(nt.pool)), nt.owner, nt.value, nt.label, nt.n, nt.s
            );
            vm.prank(nt.owner);
            OmegaPrivacyPool(payable(nt.pool)).ragequit(rq, pub);
        }
    }

    /// Exposed for the invariant (runs the same exit path a user would).
    function exitNote(uint256 i) external {
        _ragequit(_notes[i]);
    }

    function ragequit(uint256 idx) external {
        if (_notes.length == 0) return;
        Note storage nt = _notes[idx % _notes.length];
        if (nt.spent) return;
        _ragequit(nt);
        nt.spent = true;
        ghostBalance[nt.pool] -= nt.value;
    }

    /// full withdrawal without change note through the accept-all verifier (QuantumAuth: plus the PQ signature)
    function withdrawFull(uint256 idx) external {
        if (_notes.length == 0) return;
        Note storage nt = _notes[idx % _notes.length];
        if (nt.spent) return;
        address to = address(uint160(uint256(keccak256(abi.encode("recipient", idx)))));
        PrivacyPoolBase.Withdrawal memory w =
            PrivacyPoolBase.Withdrawal({processor: to, recipient: to, feeRecipient: address(0), relayFee: 0, data: ""});
        uint256[24] memory proof;
        if (isQuantum[nt.pool]) {
            QuantumAuthPrivacyPool q = QuantumAuthPrivacyPool(payable(nt.pool));
            uint256[7] memory pub7 = [
                0, h1.poseidon([nt.n]), nt.value, q.currentRoot(), q.aspRoot(), q.computeContext(w), q.authKeyHashOf(nt.pk)
            ];
            bytes memory sig = pq.sign(nt.pk, q.withdrawAuthMessage(pub7));
            vm.prank(to);
            q.withdraw(w, proof, pub7, nt.pk, sig);
        } else {
            OmegaPrivacyPool p = OmegaPrivacyPool(payable(nt.pool));
            uint256[6] memory pub = [0, h1.poseidon([nt.n]), nt.value, p.currentRoot(), p.aspRoot(), p.computeContext(w)];
            vm.prank(to);
            p.withdraw(w, proof, pub);
        }
        nt.spent = true;
        ghostBalance[nt.pool] -= nt.value;
    }

    function flushFees(uint256 seed) external {
        OmegaPrivacyPool p = OmegaPrivacyPool(payable(pools[seed % pools.length]));
        uint256 fees = p.accruedFees();
        if (fees == 0) return;
        p.flushFees();
        ghostBalance[address(p)] -= fees;
        ghostFlushed += fees;
    }
}

contract PrivacyPoolRegistryInvariantTest is RegistryFixture {
    PrivacyPoolRegistry internal reg;
    RegistryHandler internal handler;

    function setUp() public {
        _baseRegistrySetUp();
        reg = _newRegistry(
            IWithdrawVerifier(address(new TestOnlyAcceptAllWithdrawVerifier())),
            IWithdrawPQVerifier(address(new TestOnlyAcceptAllWithdrawPQVerifier()))
        );
        vm.prank(admin);
        reg.setAssetPolicy(address(0), true, 100, 0.01 ether, 1 ether);
        handler = new RegistryHandler(reg, h1, h2, h3, pqAuth, postman, address(sink));
        targetContract(address(handler));
        bytes4[] memory sel = new bytes4[](11);
        sel[0] = RegistryHandler.createPool.selector;
        sel[1] = RegistryHandler.guardianDeprecate.selector;
        sel[2] = RegistryHandler.guardianSupersede.selector;
        sel[3] = RegistryHandler.markFull.selector;
        sel[4] = RegistryHandler.adminPolicy.selector;
        sel[5] = RegistryHandler.adminRotateGuardian.selector;
        sel[6] = RegistryHandler.rolePokesPool.selector;
        sel[7] = RegistryHandler.deposit.selector;
        sel[8] = RegistryHandler.ragequit.selector;
        sel[9] = RegistryHandler.withdrawFull.selector;
        sel[10] = RegistryHandler.flushFees.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: sel}));
    }

    /// No registry role (admin, guardian, registry, either factory, any creator) ever changes a pool's balance:
    /// every pool of either kind holds exactly what users deposited minus what users withdrew / ragequit / flushed.
    function invariant_noRegistryRoleMovesPoolFunds() public view {
        uint256 quantum;
        for (uint256 i = 0; i < handler.poolCount(); i++) {
            address p = handler.pools(i);
            assertEq(p.balance, handler.ghostBalance(p), "pool balance moved outside user flows");
            OmegaPrivacyPool pool = OmegaPrivacyPool(payable(p));
            assertEq(p.balance, pool.totalNoteValue() + pool.accruedFees(), "pool accounting");
            PrivacyPoolRegistry.PoolRecord memory r = reg.getPool(p);
            assertEq(pool.ASP_POSTMAN(), r.aspPostman, "recorded ASP config");
            assertEq(r.kind == PrivacyPoolRegistry.PoolKind.QuantumAuth, handler.isQuantum(p), "recorded kind");
            if (handler.isQuantum(p)) {
                quantum++;
                assertEq(address(QuantumAuthPrivacyPool(payable(p)).PQ_VERIFIER()), r.pqVerifier, "recorded PQ verifier");
            }
            if (r.successor != address(0)) {
                assertEq(uint8(reg.getPool(r.successor).kind), uint8(r.kind), "successor of the same kind");
                assertEq(reg.getPool(r.successor).asset, r.asset, "successor of the same asset");
            }
        }
        assertGt(quantum, 0, "QuantumAuth pools exercised");
        assertEq(address(reg).balance, 0);
        assertEq(address(reg.FACTORY()).balance, 0);
        assertEq(address(reg.QUANTUM_FACTORY()).balance, 0);
        assertEq(sink.totalNative(), handler.ghostFlushed(), "fees reach only the configured sink");
    }

    /// Whatever the registry did, every unspent note (either kind) can still be ragequit by its depositor in full.
    function invariant_everyUnspentNoteStillExits() public {
        uint256 snap = vm.snapshotState();
        for (uint256 i = 0; i < handler.noteCount(); i++) {
            RegistryHandler.Note memory nt = handler.note(i);
            if (nt.spent) continue;
            uint256 before = nt.owner.balance;
            handler.exitNote(i);
            assertEq(nt.owner.balance - before, nt.value);
        }
        for (uint256 i = 0; i < handler.poolCount(); i++) {
            OmegaPrivacyPool pool = OmegaPrivacyPool(payable(handler.pools(i)));
            assertEq(pool.totalNoteValue(), 0);
        }
        vm.revertToState(snap);
    }
}
