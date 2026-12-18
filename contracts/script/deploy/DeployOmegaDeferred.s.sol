// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {OmegaDeployBase} from "./OmegaDeployBase.sol";
import {Roles} from "../../src/economics/lib/Roles.sol";
import {AssetRegistry} from "../../src/economics/AssetRegistry.sol";
import {BuybackReserve} from "../../src/economics/BuybackReserve.sol";
import {BuybackExecutor} from "../../src/economics/BuybackExecutor.sol";
import {BurnVerifier} from "../../src/economics/BurnVerifier.sol";
import {HoodLockEligibilityAdapter} from "../../src/economics/HoodLockEligibilityAdapter.sol";
import {IRobinhoodLockerView} from "../../src/economics/interfaces/IRobinhoodLockerView.sol";
import {noInitialConfig} from "../../src/economics/lib/BuybackInit.sol";

/// @title DeployOmegaDeferred — the parts that wait on founder inputs, deployed onto an existing economics stack.
/// @notice Run after DeployOmegaMainnet once tokens.lock + tokens.lockBurnMethod and/or tokens.omega
///         are filled in the same config. Reads the existing deployment from $OMEGA_DEPLOYMENT (default: config
///         `output`) and rewrites it with the new addresses.
///
///         Deploys BurnVerifier + BuybackExecutor (if $LOCK is known and they do not exist yet) and the
///         HoodLockEligibilityAdapter (if $OMEGA is known and it does not exist yet), and the shielded-action contracts
///         (if privacy.shieldedActions.deploy is true, the deployment has a PrivacyPoolRegistry and they do not exist yet). The deployer is temporary admin
///         of the NEW contracts only and renounces at the end. The one step the deployer cannot do, because the
///         BuybackReserve admin is already the multisig, is printed as calldata for the admin multisig:
///             BuybackReserve.bindExecutor(<BuybackExecutor>)   (one-shot, irrevocable)
contract DeployOmegaDeferred is OmegaDeployBase {
    Deployment internal d;

    function run() external returns (Deployment memory) {
        _loadConfig();
        if (msg.sender != deployer) revert Config("msg.sender != config.deployer: pass --sender <config.deployer>");
        string memory path = vm.envOr("OMEGA_DEPLOYMENT", vm.parseJsonString(cfg, ".output"));
        d = _readDeployment(path);
        if (d.buybackReserve == address(0)) revert Config("no economics deployment found in the deployment file");

        address lock = _a(".tokens.lock");
        address omega = _a(".tokens.omega");
        bool doBuyback = lock != address(0) && d.buybackExecutor == address(0);
        bool doEligibility = omega != address(0) && d.eligibilityAdapter == address(0);
        bool doShielded = _shieldedWanted() && d.shieldedSwapAdapter == address(0);
        if (doShielded && (d.privacyPoolRegistry == address(0) || d.swapFeeAdapter == address(0))) {
            revert Config("privacy.shieldedActions.deploy needs an existing PrivacyPoolRegistry and OmegaSwapFeeAdapter in the deployment file");
        }
        if (lock == address(0)) console2.log("SKIPPED BurnVerifier + BuybackExecutor: $LOCK not set");
        if (omega == address(0)) console2.log("SKIPPED HoodLockEligibilityAdapter: $OMEGA not set");
        if (!doBuyback && !doEligibility && !doShielded) {
            console2.log("nothing to deploy");
            return d;
        }

        BurnVerifier.BurnMethod method;
        if (doBuyback) {
            if (BuybackReserve(payable(d.buybackReserve)).executor() != address(0)) {
                revert Config("BuybackReserve already has an executor bound");
            }
            string memory m = vm.parseJsonString(cfg, ".tokens.lockBurnMethod");
            if (keccak256(bytes(m)) == keccak256("SupplyReducingBurn")) method = BurnVerifier.BurnMethod.SupplyReducingBurn;
            else if (keccak256(bytes(m)) == keccak256("IrrecoverableTransfer")) method = BurnVerifier.BurnMethod.IrrecoverableTransfer;
            else revert Config("tokens.lockBurnMethod must be SupplyReducingBurn or IrrecoverableTransfer");
            _validateErc20(lock, "tokens.lock");
            if (lock == _a(".external.weth")) revert Config("tokens.lock equals weth");
            _validateUniswap(_a(".external.uniswapV3Factory"), _a(".external.swapRouter02"), _a(".external.weth"));
        }
        if (doEligibility) {
            _validateErc20(omega, "tokens.omega");
            _validateLocker(_a(".external.hoodlockLocker"));
        }
        if (doShielded) _validateShieldedExternals();
        address admin = _role("admin");
        address guardian = _role("buybackGuardian");
        address manager = _role("marketManager");

        vm.startBroadcast(deployer);
        if (doBuyback) {
            BurnVerifier bv = new BurnVerifier(deployer, lock, method);
            BuybackExecutor x = new BuybackExecutor(
                deployer,
                AssetRegistry(d.assetRegistry),
                BuybackReserve(payable(d.buybackReserve)),
                bv,
                lock,
                _u(".economics.maxSlippageBps"),
                _a(".external.uniswapV3Factory"),
                _a(".external.weth"),
                _u(".economics.buybackConfigDelay"),
                noInitialConfig()
            );
            bv.bindExecutor(address(x));
            x.grantRole(x.BUYBACK_GUARDIAN_ROLE(), guardian);
            x.grantRole(x.MARKET_MANAGER_ROLE(), manager);
            Roles(address(bv)).grantRole(bytes32(0), admin);
            Roles(address(bv)).renounceRole(bytes32(0));
            Roles(address(x)).grantRole(bytes32(0), admin);
            Roles(address(x)).renounceRole(bytes32(0));
            d.burnVerifier = address(bv);
            d.buybackExecutor = address(x);
        }
        if (doEligibility) {
            d.eligibilityAdapter =
                address(new HoodLockEligibilityAdapter(IRobinhoodLockerView(_a(".external.hoodlockLocker")), omega));
        }
        if (doShielded) d = _deployShieldedContracts(d);
        vm.stopBroadcast();

        if (doBuyback) {
            bytes32[4] memory roles = [
                bytes32(0), keccak256("KEEPER_ROLE"), keccak256("MARKET_MANAGER_ROLE"), keccak256("BUYBACK_GUARDIAN_ROLE")
            ];
            for (uint256 k = 0; k < roles.length; ++k) {
                if (Roles(d.buybackExecutor).hasRole(roles[k], deployer)) revert DeployerStillHoldsRole(d.buybackExecutor, roles[k]);
            }
            if (Roles(d.burnVerifier).hasRole(bytes32(0), deployer)) revert DeployerStillHoldsRole(d.burnVerifier, bytes32(0));
            console2.log("ASSERTED: deployer holds no role in BurnVerifier / BuybackExecutor");
            console2.log("BurnVerifier", d.burnVerifier);
            console2.log("BuybackExecutor", d.buybackExecutor);
            console2.log("ADMIN MULTISIG ACTION (one-shot): to", d.buybackReserve);
            console2.logBytes(abi.encodeCall(BuybackReserve.bindExecutor, (d.buybackExecutor)));
        }
        if (doEligibility) console2.log("HoodLockEligibilityAdapter", d.eligibilityAdapter);
        if (doShielded) {
            address[4] memory sh = [d.shieldedSwapAdapter, d.shieldedSendAdapter, d.shieldedBridgeAdapter, d.shieldedBatchSwap];
            for (uint256 i = 0; i < sh.length; ++i) {
                if (sh[i] != address(0) && _hasAdminSurface(sh[i])) revert DeployerStillHoldsRole(sh[i], bytes32(0));
            }
            console2.log("ShieldedSwapAdapter", d.shieldedSwapAdapter);
            console2.log("ShieldedSendAdapter", d.shieldedSendAdapter);
            console2.log("ShieldedBridgeAdapter", d.shieldedBridgeAdapter);
            console2.log("ShieldedBatchSwap", d.shieldedBatchSwap);
        }
        _writeDeployment(d, path);
        return d;
    }
}
