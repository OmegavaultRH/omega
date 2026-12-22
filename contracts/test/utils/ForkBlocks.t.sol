// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ForkBlocks} from "./ForkBlocks.sol";

/// Offline: the pin rules of ForkBlocks (no fork is created here).
contract ForkBlocksTest is Test {
    function test_pins() public view {
        string memory json = vm.readFile("../tests/fork-blocks.json");
        uint256 rh = vm.parseJsonUint(json, ".4663.block");
        uint256 base = vm.parseJsonUint(json, ".8453.block");
        assertGt(rh, 144_087_309); // agent wallet factory v2, Robinhood Chain
        assertGt(base, 73_755_371); // agent wallet factory v2, Base

        (bool latest, uint256 b) = ForkBlocks.resolve("base_mainnet", 8453, "");
        assertFalse(latest);
        assertEq(b, base);
        (latest,) = ForkBlocks.resolve("rh_mainnet", 4663, ""); // public RPC without old state
        assertTrue(latest);
        (latest,) = ForkBlocks.resolve("https://rpc.mainnet.chain.robinhood.com/", 4663, "");
        assertTrue(latest);
        (latest, b) = ForkBlocks.resolve("https://archive.example/v2/key", 4663, "");
        assertFalse(latest);
        assertEq(b, rh);
        (latest,) = ForkBlocks.resolve("http://127.0.0.1:8545", 8453, "");
        assertTrue(latest);
        (latest,) = ForkBlocks.resolve("https://ethereum-rpc.publicnode.com", 1, "");
        assertTrue(latest);

        (latest,) = ForkBlocks.resolve("base_mainnet", 8453, "latest");
        assertTrue(latest);
        (latest, b) = ForkBlocks.resolve("rh_mainnet", 4663, "pinned");
        assertFalse(latest);
        assertEq(b, rh);
        (latest, b) = ForkBlocks.resolve("rh_mainnet", 4663, "144000000");
        assertFalse(latest);
        assertEq(b, 144_000_000);
    }
}
