// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PrivacyTestBase} from "../../../privacy/PrivacyTestBase.sol";
import {PrivacyPoolBase} from "../../../../src/privacy/PrivacyPoolBase.sol";
import {QuantumAuthPrivacyPool} from "../../../../src/privacy/QuantumAuthPrivacyPool.sol";
import {IFeeSink} from "../../../../src/privacy/interfaces/IFeeSink.sol";
import {IPoolPQVerifier} from "../../../../src/privacy/interfaces/IPoolPQVerifier.sol";
import {IWithdrawPQVerifier} from "../../../../src/privacy/interfaces/IPoseidon.sol";
import {TestOnlyAcceptAllWithdrawPQVerifier, TestOnlyMockPQVerifier} from "../../../privacy/PrivacyMocks.sol";

/// Red team round 5: the QuantumAuth pool must refuse each of its 7 public signals >= r BEFORE any verifier runs
/// (the raw snarkjs PLONK template would accept an aliased signal from a prover that builds the transcript for it,
/// see RT5PlonkAliasAndWiring; the generated verifiers now refuse it too, this pool check is the first layer).
/// Shown with a PLONK verifier AND an ML-DSA verifier that accept everything.
contract RT5AcceptAllPQAuth is IPoolPQVerifier {
    function verify(bytes calldata, bytes calldata, bytes calldata) external pure returns (bool) {
        return true;
    }
}

contract RT5QuantumFieldChecksTest is PrivacyTestBase {
    uint256 internal constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    function setUp() public {
        _baseSetUp();
    }

    function test_quantumPool_everySignalAliasRefused() public {
        QuantumAuthPrivacyPool q = new QuantumAuthPrivacyPool(
            address(0), FEE_BPS, IFeeSink(address(sink)), postman, MIN_DEPOSIT, h1, h2, h3,
            IWithdrawPQVerifier(address(new TestOnlyAcceptAllWithdrawPQVerifier())),
            IPoolPQVerifier(address(new RT5AcceptAllPQAuth())), address(0)
        );
        WFix memory f = _w(".pq.withdrawals.partial");
        bytes memory pk = vm.parseJsonBytes(fx, ".pq.withdrawals.partial.authPk");
        for (uint256 i = 0; i < 7; i++) {
            uint256[7] memory p = _pub7(f);
            p[i] = p[i] + R;
            vm.prank(f.w.processor);
            vm.expectRevert(PrivacyPoolBase.InvalidPublicSignal.selector);
            q.withdraw(f.w, f.proof, p, pk, hex"00");
        }
        // boundary: exactly r is refused
        uint256[7] memory b = _pub7(f);
        b[1] = R;
        vm.prank(f.w.processor);
        vm.expectRevert(PrivacyPoolBase.InvalidPublicSignal.selector);
        q.withdraw(f.w, f.proof, b, pk, hex"00");
    }
}
