// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// =====================================================================================================
//  EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS.  Local prototype, not reviewed.
// =====================================================================================================

import {OmegaPrivacyPool} from "./OmegaPrivacyPool.sol";
import {IFeeSink} from "./interfaces/IFeeSink.sol";
import {IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawVerifier, IRagequitVerifier} from "./interfaces/IPoseidon.sol";

/// @title PrivacyPoolFactory
/// @notice CREATE2 deployer for `OmegaPrivacyPool`, used only by the `PrivacyPoolRegistry` that created it.
///         It is a separate contract so that the pool's creation code does not count against the registry's
///         runtime size. It keeps no state other than its registry, holds no funds and has no other function.
/// @dev The deployed pool has no owner and no reference to this factory or to the registry.
contract PrivacyPoolFactory {
    address public immutable REGISTRY;

    struct PoolArgs {
        address asset; // address(0) = native
        uint256 vettingFeeBps;
        IFeeSink feeSink;
        address aspPostman;
        uint256 minDeposit;
        IPoseidon1 h1;
        IPoseidon2 h2;
        IPoseidon3 h3;
        IWithdrawVerifier verifier;
        IRagequitVerifier ragequitVerifier; // circuit revision 2 ragequit proof (red team RT2-P-07)
        address feeConfig; // OmegaFeeConfig for a governed deposit fee, or address(0)
    }

    error NotRegistry();

    constructor() {
        REGISTRY = msg.sender;
    }

    function deploy(bytes32 salt, PoolArgs calldata a) external returns (address pool) {
        if (msg.sender != REGISTRY) revert NotRegistry();
        pool = address(
            new OmegaPrivacyPool{salt: salt}(
                a.asset, a.vettingFeeBps, a.feeSink, a.aspPostman, a.minDeposit, a.h1, a.h2, a.h3, a.verifier, a.ragequitVerifier, a.feeConfig
            )
        );
    }

    function initCodeHash(PoolArgs calldata a) public pure returns (bytes32) {
        return keccak256(
            bytes.concat(
                type(OmegaPrivacyPool).creationCode,
                abi.encode(
                    a.asset, a.vettingFeeBps, a.feeSink, a.aspPostman, a.minDeposit, a.h1, a.h2, a.h3, a.verifier, a.ragequitVerifier, a.feeConfig
                )
            )
        );
    }

    /// @notice The CREATE2 address `deploy(salt, a)` will use (EIP-1014).
    function predict(bytes32 salt, PoolArgs calldata a) external view returns (address) {
        return
            address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initCodeHash(a))))));
    }
}
