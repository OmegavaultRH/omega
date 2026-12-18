// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaDeployBase} from "./OmegaDeployBase.sol";
import {Economics} from "../../src/economics/lib/Economics.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {BuybackReserve} from "../../src/economics/BuybackReserve.sol";
import {BuybackExecutor} from "../../src/economics/BuybackExecutor.sol";
import {BurnVerifier} from "../../src/economics/BurnVerifier.sol";
import {OmegaV3BuybackAdapter} from "../../src/economics/OmegaV3BuybackAdapter.sol";
import {HoodLockEligibilityAdapter} from "../../src/economics/HoodLockEligibilityAdapter.sol";
import {IUniswapV3PoolLike, IUniswapV3FactoryLike} from "../../src/economics/interfaces/IUniswapV3PoolLike.sol";

/// @notice The permissionless oracle-size call of a Uniswap v3 pool (anyone may pay to store more observations).
interface IV3PoolObservationGrowth {
    function increaseObservationCardinalityNext(uint16 observationCardinalityNext) external;
}

/// @title OmegaEconomicsDeployBase — the two economics ADD-ONs next to the EXISTING core deployment.
///
///   buyback (deploy/economics.config.json, DeployOmegaBuyback): BurnVerifier + OmegaV3BuybackAdapter +
///     BuybackExecutor (initial roles, $LOCK markets and batch caps set by its constructor, public in the deployment
///     transaction), then BurnVerifier.bindExecutor and BuybackReserve.bindExecutor. Binding the reserve makes the
///     deployed RevenueRouter's 40/50/10 settlement work (the reserve refuses every credit until it is bound,
///     RT3-L-01). The reserve's admin must send it, so the DEPLOYER OF THIS ADD-ON IS THE RESERVE ADMIN (roles.admin):
///     the plan's last step is the binding, so the deployments file exists only once the split can run.
///
///     Before that, every reference pool whose oracle could hold less than the TWAP window is grown (RT6-E-01): a v3
///     pool stores at most one observation per second, so `observationCardinalityNext` >= window + HISTORY_MARGIN
///     slots always reach back further than the window. With fewer (the $LOCK / WETH pool had 1,000 for a 1,800 s
///     window), anyone can wrap the ring with one cheap swap or in-range mint per second for ~17 minutes and every
///     buyback reverts ObservationHistoryTooShort until the history refills. The call is Uniswap's own, permissionless,
///     and only costs gas (one storage slot per added observation).
///
///   rewards (deploy/rewards.config.json, DeployOmegaRewards): HoodLockEligibilityAdapter for $OMEGA locked on
///     HoodLock (tokens.omega, a Pons token: 1,000,000,000 supply, 18 decimals). No owner, no roles; any deployer.
///
/// @notice Core addresses: $OMEGA_CORE_DEPLOYMENT or `.coreDeployment` (the deployments file or a flat file).
abstract contract OmegaEconomicsDeployBase is OmegaDeployBase {
    uint256 internal constant PONS_SUPPLY = 1_000_000_000e18;
    /// @notice Extra oracle slots beyond the TWAP window (seconds); see RT6-E-01 above.
    uint16 internal constant HISTORY_MARGIN = 120;

    struct MarketCfg {
        address assetIn;
        address mid;
        uint24 midFee;
        uint24 lockFee;
        uint256 batchCap;
    }

    struct ECore {
        address registry;
        address reserve;
        address collector;
        address revenueRouter;
        address rewardDistributor;
        address teamLedger;
        address factory;
        address swapRouter02;
        address weth;
        address lock;
        address lockPool;
        address admin;
        address guardian;
        address manager;
        address keeper;
        uint256 maxSlippageBps;
        uint256 configDelay;
        uint32 twapWindow;
        BurnVerifier.BurnMethod method;
    }

    string internal coreJson;
    string internal corePrefix;

    // =============================================================== core file

    function _loadCoreFile() internal {
        string memory p = vm.envOr("OMEGA_CORE_DEPLOYMENT", vm.parseJsonString(cfg, ".coreDeployment"));
        coreJson = vm.readFile(p);
        corePrefix = vm.keyExistsJson(coreJson, ".contracts") ? ".contracts." : ".";
        console2.log("core deployment", p);
    }

    function _core(string memory k) internal view returns (address) {
        string memory key = string.concat(corePrefix, k);
        if (!vm.keyExistsJson(coreJson, key)) revert Config(string.concat("core deployment has no ", k));
        return vm.parseJsonAddress(coreJson, key);
    }

    /// @notice A role address of this add-on. Unlike the core (`_role`), it MAY equal the deployer: the buyback
    ///         add-on is sent by the reserve admin, who holds these roles in the core deployment too.
    function _addonRole(string memory name) internal view returns (address a) {
        a = vm.parseJsonAddress(cfg, string.concat(".roles.", name));
        if (a == address(0)) revert Config(string.concat("roles.", name, " is zero"));
        if (requireContractRoles && a.code.length == 0) revert Config(string.concat("roles.", name, " has no code"));
    }

    // =============================================================== buyback add-on

    function _loadBuyback() internal returns (ECore memory c, MarketCfg[] memory m) {
        _loadCoreFile();
        c.registry = _core("assetRegistry");
        c.reserve = _core("buybackReserve");
        c.collector = _core("feeCollector");
        c.revenueRouter = _core("revenueRouter");
        c.rewardDistributor = _core("rewardDistributor");
        c.teamLedger = _core("teamTreasuryLedger");
        c.factory = _a(".external.uniswapV3Factory");
        c.swapRouter02 = _a(".external.swapRouter02");
        c.weth = _a(".external.weth");
        c.lock = _a(".lock.token");
        c.lockPool = _a(".lock.pool");
        c.admin = _addonRole("admin");
        c.guardian = _addonRole("buybackGuardian");
        c.manager = _addonRole("marketManager");
        c.keeper = _addonRole("keeper");
        c.maxSlippageBps = _u(".buyback.maxSlippageBps");
        c.configDelay = _u(".buyback.configDelay");
        c.twapWindow = uint32(_u(".buyback.twapWindow"));
        string memory meth = vm.parseJsonString(cfg, ".lock.burnMethod");
        if (keccak256(bytes(meth)) == keccak256("SupplyReducingBurn")) c.method = BurnVerifier.BurnMethod.SupplyReducingBurn;
        else if (keccak256(bytes(meth)) == keccak256("IrrecoverableTransfer")) c.method = BurnVerifier.BurnMethod.IrrecoverableTransfer;
        else revert Config("lock.burnMethod must be SupplyReducingBurn or IrrecoverableTransfer");
        uint256 n;
        while (vm.keyExistsJson(cfg, string.concat(".buyback.markets[", vm.toString(n), "]"))) ++n;
        if (n == 0) revert Config("buyback.markets is empty");
        m = new MarketCfg[](n);
        for (uint256 i = 0; i < n; ++i) {
            string memory k = string.concat(".buyback.markets[", vm.toString(i), "].");
            m[i] = MarketCfg({
                assetIn: _a(string.concat(k, "assetIn")),
                mid: _a(string.concat(k, "mid")),
                midFee: uint24(_u(string.concat(k, "midFee"))),
                lockFee: uint24(_u(string.concat(k, "lockFee"))),
                batchCap: _u(string.concat(k, "batchCap"))
            });
        }
    }

    /// @notice Read-only checks before any transaction.
    function _validateBuyback(ECore memory c, MarketCfg[] memory m) internal view {
        if (deployer != c.admin) revert Config("the buyback add-on must be sent by roles.admin (the BuybackReserve admin): it binds the reserve");
        _requireCode(c.reserve, "core BuybackReserve");
        _requireCode(c.registry, "core AssetRegistry");
        BuybackReserve r = BuybackReserve(payable(c.reserve));
        if (!r.hasRole(bytes32(0), deployer)) revert ExternalCheckFailed("deployer is not the BuybackReserve admin");
        if (r.executor() != address(0)) revert ExternalCheckFailed("BuybackReserve already has an executor bound");
        if (r.router() != c.revenueRouter) revert ExternalCheckFailed("BuybackReserve router != core RevenueRouter");
        _validateUniswap(c.factory, c.swapRouter02, c.weth);
        // $LOCK: code pinned by hash, 18 decimals.
        if (c.lock == c.weth) revert Config("lock.token equals weth");
        if (_validateErc20(c.lock, "lock.token") != _u(".lock.decimals")) revert ExternalCheckFailed("lock.token decimals differ from lock.decimals");
        if (c.lock.codehash != vm.parseJsonBytes32(cfg, ".lock.codehash")) revert ExternalCheckFailed("lock.token code differs from lock.codehash");
        // The validated market: the canonical Uniswap v3 pool $LOCK / WETH at lock.poolFee, with enough history.
        if (IUniswapV3FactoryLike(c.factory).getPool(c.weth, c.lock, uint24(_u(".lock.poolFee"))) != c.lockPool) {
            revert ExternalCheckFailed("lock.pool is not the factory's $LOCK / WETH pool at lock.poolFee");
        }
        _requireHistory(c.lockPool, c.twapWindow);
        AssetRegistry reg = AssetRegistry(c.registry);
        for (uint256 i = 0; i < m.length; ++i) {
            if (!reg.isBuybackInput(m[i].assetIn)) revert ExternalCheckFailed(string.concat("not a buyback input: ", vm.toString(m[i].assetIn)));
            if (m[i].batchCap == 0) revert Config("batchCap 0: leave the market out instead");
            (address lp, address hp) = _routePools(c, m[i]);
            _requireHistory(lp, c.twapWindow);
            if (hp != address(0)) _requireHistory(hp, c.twapWindow);
        }
        console2.log("external ok: reserve unbound + admin / Uniswap v3 / $LOCK code + pool history / buyback inputs");
    }

    function _routePools(ECore memory c, MarketCfg memory m) internal view returns (address lockPool, address hopPool) {
        address tokenIn = m.assetIn == Economics.NATIVE ? c.weth : m.assetIn;
        if (m.mid == address(0)) {
            lockPool = IUniswapV3FactoryLike(c.factory).getPool(tokenIn, c.lock, m.lockFee);
        } else {
            lockPool = IUniswapV3FactoryLike(c.factory).getPool(m.mid, c.lock, m.lockFee);
            hopPool = IUniswapV3FactoryLike(c.factory).getPool(tokenIn, m.mid, m.midFee);
            if (hopPool == address(0)) revert ExternalCheckFailed("no hop pool");
        }
        if (lockPool == address(0)) revert ExternalCheckFailed("no $LOCK pool for a market");
    }

    /// @dev The pool's stored observations reach back `window` seconds (the executor reverts otherwise).
    function _requireHistory(address pool, uint32 window) internal view {
        uint32[] memory ago = new uint32[](2);
        ago[0] = window;
        (bool ok,) = pool.staticcall(abi.encodeCall(IUniswapV3PoolLike.observe, (ago)));
        if (!ok) revert ExternalCheckFailed(string.concat("pool history shorter than the TWAP window: ", vm.toString(pool)));
    }

    /// @notice Oracle slots a reference pool needs so that its history can never be shorter than `window` (RT6-E-01).
    function _historyTarget(uint32 window) internal pure returns (uint16) {
        uint256 t = uint256(window) + HISTORY_MARGIN;
        if (t > type(uint16).max) revert Config("buyback.twapWindow too long for a v3 oracle");
        return uint16(t);
    }

    function _cardinalityNext(address pool) internal view returns (uint16 next) {
        (,,,, next,,) = IUniswapV3PoolLike(pool).slot0();
    }

    /// @dev Inside the broadcast: one transaction per pool that is short, none otherwise (idempotent per pool).
    function _growHistory(address pool, uint32 window) internal {
        uint16 target = _historyTarget(window);
        if (_cardinalityNext(pool) >= target) return;
        IV3PoolObservationGrowth(pool).increaseObservationCardinalityNext(target);
    }

    function _deployBuyback(ECore memory c, MarketCfg[] memory m)
        internal
        returns (address bv, address adapter, address x)
    {
        OmegaV3BuybackAdapter.Route[] memory routes = new OmegaV3BuybackAdapter.Route[](m.length);
        for (uint256 i = 0; i < m.length; ++i) {
            routes[i] = OmegaV3BuybackAdapter.Route(m[i].assetIn, m[i].mid, m[i].midFee, m[i].lockFee);
        }
        BuybackExecutor.InitialConfig memory init;
        init.guardian = c.guardian;
        init.marketManager = c.manager;
        init.keeper = c.keeper;
        init.markets = new BuybackExecutor.InitialMarket[](m.length);
        init.caps = new BuybackExecutor.InitialCap[](m.length);

        vm.startBroadcast(deployer);
        for (uint256 i = 0; i < m.length; ++i) {
            (address lp, address hp) = _routePools(c, m[i]);
            _growHistory(lp, c.twapWindow);
            if (hp != address(0)) _growHistory(hp, c.twapWindow);
        }
        bv = address(new BurnVerifier(deployer, c.lock, c.method));
        adapter = address(new OmegaV3BuybackAdapter(c.swapRouter02, c.factory, c.weth, c.lock, routes));
        for (uint256 i = 0; i < m.length; ++i) {
            (address lp, address hp) = _routePools(c, m[i]);
            init.markets[i] = BuybackExecutor.InitialMarket(adapter, m[i].assetIn, lp, hp, c.twapWindow);
            init.caps[i] = BuybackExecutor.InitialCap(m[i].assetIn, m[i].batchCap);
        }
        x = address(
            new BuybackExecutor(
                c.admin,
                AssetRegistry(c.registry),
                BuybackReserve(payable(c.reserve)),
                BurnVerifier(bv),
                c.lock,
                c.maxSlippageBps,
                c.factory,
                c.weth,
                c.configDelay,
                init
            )
        );
        BurnVerifier(bv).bindExecutor(x);
        BuybackReserve(payable(c.reserve)).bindExecutor(x);
        vm.stopBroadcast();
    }

    function _checkBuyback(ECore memory c, MarketCfg[] memory m, address bv, address adapter, address x) internal {
        if (bv.code.length == 0 || adapter.code.length == 0 || x.code.length == 0) {
            _check(false, "BurnVerifier / OmegaV3BuybackAdapter / BuybackExecutor deployed");
            return;
        }
        BuybackExecutor e = BuybackExecutor(payable(x));
        BurnVerifier b = BurnVerifier(bv);
        OmegaV3BuybackAdapter a = OmegaV3BuybackAdapter(payable(adapter));
        _check(BuybackReserve(payable(c.reserve)).executor() == x, "BuybackReserve.executor == BuybackExecutor (40% bucket open)");
        _check(b.executor() == x, "BurnVerifier.executor == BuybackExecutor");
        _check(b.LOCK() == c.lock && b.METHOD() == c.method, "BurnVerifier $LOCK + burn method");
        _check(e.LOCK() == c.lock, "BuybackExecutor.LOCK");
        _check(address(e.reserve()) == c.reserve, "BuybackExecutor.reserve == core BuybackReserve");
        _check(address(e.registry()) == c.registry, "BuybackExecutor.registry == core AssetRegistry");
        _check(address(e.burnVerifier()) == bv, "BuybackExecutor.burnVerifier");
        _check(e.V3_FACTORY() == c.factory && e.WRAPPED_NATIVE() == c.weth, "BuybackExecutor v3 factory + WETH");
        _check(e.maxSlippageBps() == c.maxSlippageBps && c.maxSlippageBps <= 1000, "BuybackExecutor.maxSlippageBps");
        _check(e.CONFIG_DELAY() == c.configDelay && c.configDelay >= 2 days, "BuybackExecutor.CONFIG_DELAY >= 2 days");
        _check(!e.paused(), "BuybackExecutor not paused");
        _check(e.hasRole(bytes32(0), c.admin), "roles.admin holds DEFAULT_ADMIN_ROLE");
        _check(e.hasRole(e.BUYBACK_GUARDIAN_ROLE(), c.guardian) && e.guardianCount() == 1, "one buyback guardian (roles.buybackGuardian)");
        _check(e.hasRole(e.MARKET_MANAGER_ROLE(), c.manager), "roles.marketManager holds MARKET_MANAGER_ROLE");
        _check(e.hasRole(e.KEEPER_ROLE(), c.keeper), "roles.keeper holds KEEPER_ROLE");
        _check(a.LOCK() == c.lock && a.WETH() == c.weth && a.FACTORY() == c.factory && address(a.ROUTER()) == c.swapRouter02, "adapter immutables");
        _check(e.marketCount(adapter) == m.length, "one market per configured asset");
        for (uint256 i = 0; i < m.length; ++i) {
            _checkMarketCfg(c, m[i], e, a);
        }
        _check(e.maxBatchIn(c.lock) == 0, "no $LOCK forwarding cap (0 = off)");
    }

    function _checkMarketCfg(ECore memory c, MarketCfg memory m, BuybackExecutor e, OmegaV3BuybackAdapter a) internal {
        (address lp, address hp) = _routePools(c, m);
        string memory tag = vm.toString(m.assetIn);
        (address pool, uint32 w, address hop) = e.markets(address(a), m.assetIn);
        _check(pool == lp && hop == hp && w == c.twapWindow, string.concat("market + reference pools: ", tag));
        (address alp, address ahp) = a.routePools(m.assetIn);
        _check(alp == lp && ahp == hp, string.concat("adapter route trades on the reference pools: ", tag));
        _check(e.maxBatchIn(m.assetIn) == m.batchCap, string.concat("batch cap: ", tag));
        (uint256 twapOut,) = e.twapFloor(address(a), m.assetIn, m.batchCap);
        _check(twapOut > 0, string.concat("TWAP floor readable: ", tag));
        uint16 need = _historyTarget(c.twapWindow);
        _check(_cardinalityNext(lp) >= need, string.concat("$LOCK pool oracle holds > TWAP window (RT6-E-01): ", tag));
        if (hp != address(0)) _check(_cardinalityNext(hp) >= need, string.concat("hop pool oracle holds > TWAP window (RT6-E-01): ", tag));
    }

    function _writeBuyback(address bv, address adapter, address x, string memory path) internal {
        string memory o = "economics";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "deployer", deployer);
        vm.serializeAddress(o, "burnVerifier", bv);
        vm.serializeAddress(o, "buybackAdapter", adapter);
        string memory out = vm.serializeAddress(o, "buybackExecutor", x);
        vm.writeJson(out, path);
        console2.log("wrote", path);
    }

    function _readBuyback(string memory path) internal view returns (address bv, address adapter, address x) {
        string memory j = vm.readFile(path);
        string memory pre = vm.keyExistsJson(j, ".contracts") ? ".contracts." : ".";
        bv = vm.parseJsonAddress(j, string.concat(pre, "burnVerifier"));
        adapter = vm.parseJsonAddress(j, string.concat(pre, "buybackAdapter"));
        x = vm.parseJsonAddress(j, string.concat(pre, "buybackExecutor"));
    }

    // =============================================================== rewards add-on

    function _loadRewards() internal returns (address locker, address omega, address distributor) {
        _loadCoreFile();
        distributor = _core("rewardDistributor");
        locker = _a(".external.hoodlockLocker");
        omega = _a(".tokens.omega");
        if (omega == address(0)) revert Config("tokens.omega is zero: set the $OMEGA launch address");
    }

    function _validateRewards(address locker, address omega, address distributor) internal view {
        _requireCode(distributor, "core RewardDistributor");
        _validateLocker(locker);
        if (_validateErc20(omega, "tokens.omega") != 18) revert ExternalCheckFailed("tokens.omega: decimals != 18");
        // Pons mints exactly 1,000,000,000 and any holder may burn, so the supply can only go down: a burn before this
        // plan must not block it. Anything above the Pons supply (or zero) is not a Pons launch.
        uint256 supply = _word(omega, abi.encodeWithSignature("totalSupply()"), "tokens.omega.totalSupply()");
        if (supply == 0 || supply > PONS_SUPPLY) {
            revert ExternalCheckFailed("tokens.omega: total supply is not a Pons supply (0 < supply <= 1,000,000,000)");
        }
        console2.log("external ok: HoodLock locker / $OMEGA (Pons supply, 18 decimals)");
    }

    function _checkRewards(address locker, address omega, address adapter) internal {
        if (adapter.code.length == 0) {
            _check(false, "HoodLockEligibilityAdapter deployed");
            return;
        }
        HoodLockEligibilityAdapter a = HoodLockEligibilityAdapter(adapter);
        _check(address(a.LOCKER()) == locker, "HoodLockEligibilityAdapter.LOCKER == HoodLock RobinhoodLocker");
        _check(a.OMEGA() == omega, "HoodLockEligibilityAdapter.OMEGA == tokens.omega");
        (address owner, uint256 amount) = a.eligibleAmount(type(uint256).max);
        _check(owner == address(0) && amount == 0, "eligibleAmount answers for an unknown lock (0)");
    }

    function _writeRewards(address adapter, string memory path) internal {
        string memory o = "rewards";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "deployer", deployer);
        string memory out = vm.serializeAddress(o, "eligibilityAdapter", adapter);
        vm.writeJson(out, path);
        console2.log("wrote", path);
    }
}
