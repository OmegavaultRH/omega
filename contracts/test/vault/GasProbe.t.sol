// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console} from "forge-std/console.sol";
import {VaultTestBase} from "./VaultTestBase.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {OmegaVaultTypes as T} from "../../src/vault/OmegaVaultTypes.sol";

/// @notice Splits measured gas into "vault logic" and "mock verifier" so the Stylus estimate can be
///         substituted for the mock. Numbers are logged; assertions only guard against regressions.
contract VaultGasProbeTest is VaultTestBase {
    function _calldataGas(bytes memory cd) internal pure returns (uint256 g, uint256 nz) {
        for (uint256 i; i < cd.length; i++) {
            if (cd[i] != 0) {
                g += 16;
                nz++;
            } else {
                g += 4;
            }
        }
    }

    function test_gasProbe_transferNative() public {
        T.Action memory a = _transferAction(vault, dev1, address(0), 1 ether, alice);
        T.Auth memory au = _auth(vault, dev1, a);
        bytes32 digest = _actionDigest(address(vault), a);

        uint256 g0 = gasleft();
        mock.verify(au.pubkey, abi.encodePacked(digest), au.signature);
        uint256 mockGas = g0 - gasleft();

        bytes memory cd = abi.encodeCall(OmegaVault.transfer, (a, au));
        (uint256 cdGas, uint256 nz) = _calldataGas(cd);
        g0 = gasleft();
        vault.transfer(a, au);
        uint256 total = g0 - gasleft();
        console.log("calldata bytes (mock sig is mostly zero bytes)", cd.length, "non-zero", nz);
        console.log("calldata gas (EVM 16/4 rule, mock bytes)", cdGas);
        console.log("calldata gas if key+sig were non-zero (real ML-DSA)", cdGas + (1952 + 3309 - 64) * 12);
        console.log("transfer execution gas incl. mock verify", total);
        console.log("mock verify gas (external call)", mockGas);
        console.log("vault logic gas excl. verifier", total - mockGas);
        assertLt(total - mockGas, 160_000);
    }
}
