// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {OmegaRelayFeeWrapper} from "../../src/fees/OmegaRelayFeeWrapper.sol";
import {IRelayDepository} from "../../src/fees/interfaces/IRelayDepository.sol";
import {IOmegaFeeConfig} from "../../src/economics/interfaces/IOmegaFeeConfig.sol";
import {ForkBlocks} from "../utils/ForkBlocks.sol";

interface IWethF {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
    function allowance(address, address) external view returns (uint256);
}

/// FORK TEST (Robinhood Chain 4663): OmegaRelayFeeWrapper against the LIVE Relay depository and the LIVE Omega core
/// (OmegaFeeConfig BRIDGE_FAST, bridge OmegaFeeSink). Local EVM only; synthetic user, no keys, nothing broadcast.
///   OMEGA_FORK=1 [OMEGA_FORK_RPC=http://127.0.0.1:8831] forge test --match-contract RelayFeeWrapperFork -vv
contract RelayFeeWrapperForkTest is Test {
    address internal constant DEPOSITORY = 0x4cD00E387622C35bDDB9b4c962C136462338BC31;
    address internal constant FEE_CONFIG = 0x63380b032F05Cfe174beb0e70C843870C8F67aD2;
    address internal constant BRIDGE_SINK = 0x187fd516686b65EdE81816F37dbA2091F4df2052;
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    bytes32 internal constant NATIVE_DEPOSIT = keccak256("RelayNativeDeposit(address,uint256,bytes32)");
    bytes32 internal constant ERC20_DEPOSIT = keccak256("RelayErc20Deposit(address,address,uint256,bytes32)");

    bool internal forked;
    address internal user = makeAddr("fork-relay-user");
    OmegaRelayFeeWrapper internal w;

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public {
        if (!vm.envOr("OMEGA_FORK", false)) return;
        ForkBlocks.select(vm.envOr("OMEGA_FORK_RPC", string("rh_mainnet")), 4663);
        require(block.chainid == 4663, "not 4663");
        forked = true;
        w = new OmegaRelayFeeWrapper(IOmegaFeeConfig(FEE_CONFIG), BRIDGE_SINK, IRelayDepository(DEPOSITORY));
        vm.deal(user, 10 ether);
    }

    function test_fork_liveRate() public onlyFork {
        (uint256 fee, uint16 bps, uint256 total) = w.quoteFee(1 ether);
        assertEq(bps, IOmegaFeeConfig(FEE_CONFIG).feeBps(keccak256("BRIDGE_FAST")));
        assertEq(total, 1 ether + fee);
    }

    function test_fork_native_userCreditedByLiveDepository() public onlyFork {
        bytes32 id = keccak256("fork relay order eth");
        (uint256 fee,,) = w.quoteFee(0.01 ether);
        uint256 sinkBefore = BRIDGE_SINK.balance;
        uint256 depBefore = DEPOSITORY.balance;
        vm.recordLogs();
        vm.prank(user);
        w.depositNative{value: 0.01 ether + fee}(id, 0.01 ether, 10, uint64(block.timestamp + 600));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool seen;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter != DEPOSITORY || logs[i].topics[0] != NATIVE_DEPOSIT) continue;
            (address from, uint256 amount, bytes32 oid) = abi.decode(logs[i].data, (address, uint256, bytes32));
            assertEq(from, user, "live depository credits the USER");
            assertEq(amount, 0.01 ether, "exactly the order amount");
            assertEq(oid, id);
            seen = true;
        }
        assertTrue(seen, "RelayNativeDeposit emitted");
        assertEq(DEPOSITORY.balance - depBefore, 0.01 ether);
        assertEq(BRIDGE_SINK.balance - sinkBefore, fee);
        assertEq(address(w).balance, 0);
    }

    function test_fork_erc20_userCreditedByLiveDepository() public onlyFork {
        bytes32 id = keccak256("fork relay order weth");
        uint256 amt = 0.05 ether;
        (uint256 fee,,) = w.quoteFee(amt);
        vm.startPrank(user);
        IWethF(WETH).deposit{value: 1 ether}();
        IWethF(WETH).approve(address(w), amt + fee);
        uint256 sinkBefore = IWethF(WETH).balanceOf(BRIDGE_SINK);
        uint256 depBefore = IWethF(WETH).balanceOf(DEPOSITORY);
        vm.recordLogs();
        w.depositErc20(WETH, amt, id, 10, uint64(block.timestamp + 600));
        vm.stopPrank();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool seen;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (logs[i].emitter != DEPOSITORY || logs[i].topics[0] != ERC20_DEPOSIT) continue;
            (address from, address token, uint256 amount, bytes32 oid) = abi.decode(logs[i].data, (address, address, uint256, bytes32));
            assertEq(from, user, "live depository credits the USER");
            assertEq(token, WETH);
            assertEq(amount, amt);
            assertEq(oid, id);
            seen = true;
        }
        assertTrue(seen, "RelayErc20Deposit emitted");
        assertEq(IWethF(WETH).balanceOf(DEPOSITORY) - depBefore, amt);
        assertEq(IWethF(WETH).balanceOf(BRIDGE_SINK) - sinkBefore, fee);
        assertEq(IWethF(WETH).balanceOf(address(w)), 0);
        assertEq(IWethF(WETH).allowance(address(w), DEPOSITORY), 0);
        assertEq(IWethF(WETH).allowance(user, address(w)), 0, "exact approval used up");
    }
}
