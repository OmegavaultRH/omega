// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// TEST ONLY. Never deploy.
//
// Classical pool ragequit takes a proof (now PLONK) since circuit revision 2 (red team RT2-P-07). Suites that test pool
// bookkeeping rather than the proof system (registry, invariants, actions with mock DEXes, older red-team checks) use
// PreimageRagequitVerifier: it checks the SAME statement as circuits/src/ragequit.circom, but from a witness carried
// in the clear in `proof[0..1]`. Real PLONK ragequit proofs are covered by test/privacy/OmegaPrivacyPool.t.sol,
// test/privacy/actions/ShieldedActionsProofs.t.sol and test/redteam2/privacy/RT2RagequitPreimage.t.sol.

import {PrivacyPoolBase} from "../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../src/privacy/OmegaPrivacyPool.sol";
import {IPoseidon1, IPoseidon2, IPoseidon3, IRagequitVerifier} from "../../src/privacy/interfaces/IPoseidon.sol";

/// TEST ONLY: accepts (proof[0..1] = [nullifier, secret]) iff pub[0] == Poseidon(value, label, Poseidon(nullifier, secret)),
/// pub[1] == Poseidon(nullifier), value < 2^128 and label != 0 (the ragequit circuit's constraints). It reveals the
/// witness, which is exactly what the real verifier exists to avoid: never use it outside tests.
contract PreimageRagequitVerifier is IRagequitVerifier {
    IPoseidon1 internal immutable H1;
    IPoseidon2 internal immutable H2;
    IPoseidon3 internal immutable H3;

    constructor(IPoseidon1 h1, IPoseidon2 h2, IPoseidon3 h3) {
        H1 = h1;
        H2 = h2;
        H3 = h3;
    }

    function verifyProof(uint256[24] calldata a, uint256[5] calldata pub)
        external
        view
        returns (bool)
    {
        if (pub[2] >= 2 ** 128 || pub[3] == 0) return false;
        uint256 pre = H2.poseidon([a[0], a[1]]);
        return pub[0] == H3.poseidon([pub[2], pub[3], pre]) && pub[1] == H1.poseidon([a[0]]);
    }
}

/// Arguments of `OmegaPrivacyPool.ragequit` for a pool built with PreimageRagequitVerifier. Compute them BEFORE
/// vm.prank / vm.expectRevert: this makes external (view) calls.
function preimageRagequit(
    IPoseidon1 h1,
    IPoseidon2 h2,
    IPoseidon3 h3,
    OmegaPrivacyPool pool,
    address depositor,
    uint256 value,
    uint256 label,
    uint256 nullifier,
    uint256 secret
) view returns (uint256[24] memory proof, uint256[5] memory pub) {
    (proof[0], proof[1]) = (nullifier, secret);
    uint256 r = pool.SNARK_SCALAR_FIELD();
    // value + r style inputs must reach the pool unchanged (RT-03 checks); hash the reduced value like the circuit.
    pub[0] = h3.poseidon([value % r, label, h2.poseidon([nullifier, secret])]);
    pub[1] = h1.poseidon([nullifier]);
    pub[2] = value;
    pub[3] = label;
    pub[4] = pool.ragequitContext(depositor);
}
