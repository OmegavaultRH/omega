// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {PrivacyPoolBase} from "../../src/privacy/PrivacyPoolBase.sol";
import {OmegaPrivacyPool} from "../../src/privacy/OmegaPrivacyPool.sol";
import {IFeeSink} from "../../src/privacy/interfaces/IFeeSink.sol";
import {
    IPoseidon1, IPoseidon2, IPoseidon3, IWithdrawVerifier, IRagequitVerifier
} from "../../src/privacy/interfaces/IPoseidon.sol";
import {PoseidonBytecode} from "../../src/privacy/generated/PoseidonBytecode.sol";
import {WithdrawVerifier} from "../../src/privacy/generated/WithdrawVerifier.sol";
import {RagequitVerifier} from "../../src/privacy/generated/RagequitVerifier.sol";
import {MockFeeSink} from "./PrivacyMocks.sol";
import {PreimageRagequitVerifier, preimageRagequit} from "./RagequitTestSupport.sol";

/// Loads circuits/fixtures/privacy_fixtures.json (real PLONK proofs from circuits/scripts/fixtures.js).
abstract contract PrivacyTestBase is Test {
    string internal fx;
    IPoseidon1 internal h1;
    IPoseidon2 internal h2;
    IPoseidon3 internal h3;
    MockFeeSink internal sink;
    /// Real PLONK ragequit verifier (circuit revision 2) and the TEST-ONLY preimage stand-in (RagequitTestSupport).
    IRagequitVerifier internal rqVerifier;
    IRagequitVerifier internal rqPreimage;
    address internal postman = makeAddr("postman");
    uint256 internal constant FEE_BPS = 50;
    /// Test pools use 0.01 units as the minimum deposit (red team RT-08 / RT-10).
    uint256 internal constant MIN_DEPOSIT = 0.01 ether;

    struct WFix {
        PrivacyPoolBase.Withdrawal w;
        uint256[24] proof;
        uint256[] pub;
    }

    function _baseSetUp() internal {
        fx = vm.readFile("circuits/fixtures/privacy_fixtures.json");
        assertEq(vm.parseJsonUint(fx, ".chainId"), block.chainid, "fixtures built for another chain id");
        assertEq(vm.parseJsonUint(fx, ".feeBps"), FEE_BPS);
        h1 = IPoseidon1(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_1));
        h2 = IPoseidon2(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_2));
        h3 = IPoseidon3(PoseidonBytecode.deploy(PoseidonBytecode.POSEIDON_3));
        sink = new MockFeeSink();
        rqVerifier = IRagequitVerifier(address(new RagequitVerifier()));
        rqPreimage = IRagequitVerifier(address(new PreimageRagequitVerifier(h1, h2, h3)));
    }

    function _addr(string memory key) internal view returns (address) {
        return vm.parseJsonAddress(fx, string.concat(".addresses.", key));
    }

    function _u(string memory key) internal view returns (uint256) {
        return vm.parseJsonUint(fx, key);
    }

    /// Pool with the real ragequit verifier (fixture proofs in `.<pool>.ragequits`).
    function _deployPool(address at, address asset, IWithdrawVerifier verifier) internal returns (OmegaPrivacyPool) {
        return _deployPool(at, asset, verifier, rqVerifier);
    }

    function _deployPool(address at, address asset, IWithdrawVerifier verifier, IRagequitVerifier rq)
        internal
        returns (OmegaPrivacyPool)
    {
        deployCodeTo(
            "OmegaPrivacyPool.sol:OmegaPrivacyPool",
            abi.encode(asset, FEE_BPS, IFeeSink(address(sink)), postman, MIN_DEPOSIT, h1, h2, h3, verifier, rq, address(0)),
            at
        );
        return OmegaPrivacyPool(payable(at));
    }

    /// Real ragequit proof from the fixtures, e.g. ".native.ragequits.carol".
    function _rqFix(string memory p) internal view returns (uint256[24] memory proof, uint256[5] memory pub) {
        proof = _proofAt(p);
        uint256[] memory pp = vm.parseJsonUintArray(fx, string.concat(p, ".pub"));
        for (uint256 i = 0; i < 5; i++) pub[i] = pp[i];
    }

    /// Ragequit arguments for a pool built with `rqPreimage` (TEST ONLY). Call before vm.prank / vm.expectRevert.
    function _rqPre(OmegaPrivacyPool p, address depositor, uint256 value, uint256 label, uint256 n, uint256 s)
        internal
        view
        returns (uint256[24] memory, uint256[5] memory)
    {
        return preimageRagequit(h1, h2, h3, p, depositor, value, label, n, s);
    }

    /// prefix like ".native.withdrawals.full"
    function _w(string memory p) internal view returns (WFix memory f) {
        f.w = PrivacyPoolBase.Withdrawal({
            processor: vm.parseJsonAddress(fx, string.concat(p, ".processor")),
            recipient: vm.parseJsonAddress(fx, string.concat(p, ".recipient")),
            feeRecipient: vm.parseJsonAddress(fx, string.concat(p, ".feeRecipient")),
            relayFee: vm.parseJsonUint(fx, string.concat(p, ".relayFee")),
            data: vm.parseJsonBytes(fx, string.concat(p, ".data"))
        });
        f.proof = _proofAt(p);
        f.pub = vm.parseJsonUintArray(fx, string.concat(p, ".pub"));
    }

    /// PLONK proof (uint256[24]) at `<p>.proof` of the fixtures file.
    function _proofAt(string memory p) internal view returns (uint256[24] memory proof) {
        uint256[] memory x = vm.parseJsonUintArray(fx, string.concat(p, ".proof"));
        require(x.length == 24, "fixture proof is not 24 words");
        for (uint256 i = 0; i < 24; i++) proof[i] = x[i];
    }

    function _pub6(WFix memory f) internal pure returns (uint256[6] memory p) {
        for (uint256 i = 0; i < 6; i++) p[i] = f.pub[i];
    }

    function _pub7(WFix memory f) internal pure returns (uint256[7] memory p) {
        for (uint256 i = 0; i < 7; i++) p[i] = f.pub[i];
    }
}
