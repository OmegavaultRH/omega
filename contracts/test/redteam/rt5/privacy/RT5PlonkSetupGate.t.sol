// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {OmegaDeployBase} from "../../../../script/deploy/OmegaDeployBase.sol";

contract RT5PlonkSetupGateHarness is OmegaDeployBase {
    function setCfg(string memory c) external {
        cfg = c;
    }

    function check(bool requireConfig) external view {
        _checkPlonkSetup(requireConfig);
    }

    function checkVerifier(string memory name, string memory zkeySha, uint256 nPub) external view {
        _checkGeneratedVerifier(name, zkeySha, nPub);
    }
}

/// Red team round 5, item 2: the privacy deploy gate is the PLONK setup (published Hermez ptau blake2b + pinned zkey
/// sha256 + verifiers that bound every public signal below r), replacing the Groth16 single-party-setup flag.
contract RT5PlonkSetupGateTest is Test {
    RT5PlonkSetupGateHarness internal h;

    string internal constant PTAU =
        "982372c867d229c236091f767e703253249a9b432c1710b4f326306bfa2428a17b06240359606cfe4d580b10a5a1f63fbed499527069c18ae17060472969ae6e";

    function setUp() public {
        h = new RT5PlonkSetupGateHarness();
    }

    function _cfg(string memory ptau, string memory rq) internal pure returns (string memory) {
        return string.concat(
            '{"privacy":{"setup":{"ptauBlake2b":"', ptau, '","zkeySha256":{',
            '"withdraw":"75260778450f9bbd73941e2e6dc21f200466f205df1cd80584f01407f9b7ebd5",',
            '"withdrawPQ":"45a0b47375a79ae944f469c7ef17591ecc7c43b62a69e1fc4f43a7efd14448e8",',
            '"ragequit":"', rq, '"}}}}'
        );
    }

    function test_pinnedSetup_andRepoVerifiers_pass() public {
        h.setCfg(_cfg(PTAU, "180dd8ca07a7efb01b5bd09ae40f54e59da1d83e2d461f1f55515c8e19ce0f1c"));
        h.check(true);
        // add-on path: no .privacy.setup in its config, the committed verifiers are still checked
        h.setCfg('{"privacy":{}}');
        h.check(false);
    }

    function test_missingSetup_refusedWhenRequired() public {
        h.setCfg('{"privacy":{}}');
        vm.expectRevert(abi.encodeWithSelector(OmegaDeployBase.Config.selector, "privacy.setup.ptauBlake2b missing: set it to the published Hermez powersOfTau28_hez_final_15 blake2b"));
        h.check(true);
    }

    function test_otherPtau_refused() public {
        h.setCfg(_cfg("00", "180dd8ca07a7efb01b5bd09ae40f54e59da1d83e2d461f1f55515c8e19ce0f1c"));
        vm.expectRevert(abi.encodeWithSelector(OmegaDeployBase.Config.selector, "privacy.setup.ptauBlake2b is not the published Hermez powersOfTau28_hez_final_15 hash"));
        h.check(true);
        // present but wrong is refused even when the config is optional
        vm.expectRevert();
        h.check(false);
    }

    function test_otherZkey_refused() public {
        h.setCfg(_cfg(PTAU, "180dd8ca07a7efb01b5bd09ae40f54e59da1d83e2d461f1f55515c8e19ce0f1d"));
        vm.expectRevert(abi.encodeWithSelector(OmegaDeployBase.Config.selector, "privacy.setup.zkeySha256.ragequit differs from the pinned PLONK zkey hash"));
        h.check(true);
    }

    /// The red-team raw template (no public-signal field checks, no generator header) is refused as a verifier source.
    function test_verifierWithoutFieldChecks_refused() public {
        vm.expectRevert(abi.encodeWithSelector(OmegaDeployBase.Config.selector, "RagequitVerifier.sol: generator header does not record the pinned zkey hash"));
        h.checkVerifier("RagequitVerifier", "180dd8ca07a7efb01b5bd09ae40f54e59da1d83e2d461f1f55515c8e19ce0f1d", 5);
        // 6 signals asked of a 5-signal verifier: the 6th field check does not exist
        vm.expectRevert(abi.encodeWithSelector(OmegaDeployBase.Config.selector, "RagequitVerifier.sol: missing the public-signal field check (regenerate with circuits/scripts/export-solidity.js)"));
        h.checkVerifier("RagequitVerifier", "180dd8ca07a7efb01b5bd09ae40f54e59da1d83e2d461f1f55515c8e19ce0f1c", 6);
    }
}
