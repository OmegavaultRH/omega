// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// Minimal declaration of the halmos symbolic cheatcodes (same address and signatures as halmos-cheatcodes/SVM.sol).
interface SVM {
    function createUint(uint256 bitSize, string memory name) external pure returns (uint256);
    function createUint256(string memory name) external pure returns (uint256);
    function createBytes(uint256 byteSize, string memory name) external pure returns (bytes memory);
    function createBytes32(string memory name) external pure returns (bytes32);
    function createAddress(string memory name) external pure returns (address);
    function createBool(string memory name) external pure returns (bool);
    function createCalldata(string memory contractName) external pure returns (bytes memory);
    function enableSymbolicStorage(address) external;
}

abstract contract SymTest {
    SVM internal constant svm = SVM(address(uint160(uint256(keccak256("svm cheat code")))));
}
