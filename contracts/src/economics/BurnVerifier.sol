// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Roles} from "./lib/Roles.sol";
import {ReentrancyGuard} from "./lib/ReentrancyGuard.sol";
import {Economics} from "./lib/Economics.sol";
import {AssetTransfer} from "./lib/AssetTransfer.sol";
import {IBurnableToken, IERC20Like} from "./interfaces/IERC20Like.sol";

/// @title BurnVerifier — destroys purchased $LOCK and proves it.
/// @notice Holds $LOCK delivered by the BuybackExecutor, queued per purchase id, and destroys it with
///         ONE method fixed at deployment:
///
///   SupplyReducingBurn    — calls LOCK.burn(amount) and verifies BOTH totalSupply and this contract's
///                           balance fell by exactly `amount`. Recorded as a supply reduction.
///   IrrecoverableTransfer — transfers to 0x…dEaD and verifies the dead address balance rose and this
///                           contract's balance fell by exactly `amount`. Recorded distinctly as an
///                           "irrecoverable transfer, not supply reduction": totalSupply is unchanged
///                           and the tokens are only provably unreachable under the assumption that
///                           nobody holds a key for 0x…dEaD.
///
///         Burning is permissionless (anyone may push a queued purchase into the burn). If a burn
///         fails, the $LOCK stays queued for that purchase id and can be retried; it can never be
///         moved anywhere else. Transaction hashes for each burn are in the event logs.
contract BurnVerifier is Roles, ReentrancyGuard {
    using AssetTransfer for address;

    enum BurnMethod {
        SupplyReducingBurn,
        IrrecoverableTransfer
    }

    struct BurnRecord {
        uint256 purchaseId;
        uint256 amount;
        BurnMethod method;
        uint64 blockNumber;
        uint64 timestamp;
        uint256 supplyBefore;
        uint256 supplyAfter;
    }

    address public immutable LOCK;
    BurnMethod public immutable METHOD;
    address public constant IRRECOVERABLE_ADDRESS = Economics.DEAD;

    address public executor;
    uint256 public totalQueued;
    uint256 public totalSupplyBurned; // SupplyReducingBurn only
    uint256 public totalIrrecoverable; // IrrecoverableTransfer only
    mapping(uint256 purchaseId => uint256) public queuedByPurchase;
    BurnRecord[] private _burns;

    event ExecutorBound(address indexed executor);
    event BurnQueued(uint256 indexed purchaseId, uint256 amount);
    /// @dev Supply-reducing destruction, verified by totalSupply delta.
    event LockBurned(
        uint256 indexed burnId, uint256 indexed purchaseId, uint256 amount, uint256 supplyBefore, uint256 supplyAfter
    );
    /// @dev Irrecoverable transfer, NOT a supply reduction.
    event LockSentToIrrecoverableAddress(
        uint256 indexed burnId, uint256 indexed purchaseId, uint256 amount, address irrecoverableAddress
    );
    event BurnAttemptFailed(uint256 indexed purchaseId, bytes reason);

    error ExecutorAlreadyBound();
    error NotExecutor();
    error NothingQueued(uint256 purchaseId);
    error UnbackedQueue(uint256 balance, uint256 required);
    error BurnNotVerified(uint256 expected, uint256 supplyDelta, uint256 balanceDelta);
    error OnlySelf();
    error ZeroAmount();
    error InsufficientGas();

    constructor(address admin, address lock, BurnMethod method) Roles(admin) {
        if (lock == address(0)) revert ZeroAddress();
        LOCK = lock;
        METHOD = method;
    }

    function bindExecutor(address executor_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (executor != address(0)) revert ExecutorAlreadyBound();
        if (executor_ == address(0)) revert ZeroAddress();
        executor = executor_;
        emit ExecutorBound(executor_);
    }

    /// @notice Executor-only. Queues `amount` of $LOCK already delivered here for purchase `purchaseId`.
    function queueBurn(uint256 purchaseId, uint256 amount) external {
        if (msg.sender != executor) revert NotExecutor();
        if (amount == 0) revert ZeroAmount();
        uint256 required = totalQueued + amount;
        uint256 bal = LOCK.balanceOf(address(this));
        if (bal < required) revert UnbackedQueue(bal, required);
        totalQueued = required;
        queuedByPurchase[purchaseId] += amount;
        emit BurnQueued(purchaseId, amount);
    }

    /// @notice Destroy the $LOCK queued for `purchaseId`. Permissionless. Reverts (and keeps it queued)
    ///         if destruction cannot be verified.
    function burn(uint256 purchaseId) public nonReentrant returns (uint256 burnId) {
        uint256 amount = queuedByPurchase[purchaseId];
        if (amount == 0) revert NothingQueued(purchaseId);
        queuedByPurchase[purchaseId] = 0;
        totalQueued -= amount;

        uint256 balBefore = LOCK.balanceOf(address(this));
        uint256 supplyBefore = IERC20Like(LOCK).totalSupply();
        uint256 supplyAfter;
        burnId = _burns.length;

        if (METHOD == BurnMethod.SupplyReducingBurn) {
            IBurnableToken(LOCK).burn(amount);
            supplyAfter = IERC20Like(LOCK).totalSupply();
            uint256 balDelta = balBefore - LOCK.balanceOf(address(this));
            uint256 supplyDelta = supplyBefore > supplyAfter ? supplyBefore - supplyAfter : 0;
            if (supplyDelta != amount || balDelta != amount) revert BurnNotVerified(amount, supplyDelta, balDelta);
            totalSupplyBurned += amount;
            emit LockBurned(burnId, purchaseId, amount, supplyBefore, supplyAfter);
        } else {
            uint256 deadBefore = LOCK.balanceOf(Economics.DEAD);
            LOCK.safeTransfer(Economics.DEAD, amount);
            supplyAfter = IERC20Like(LOCK).totalSupply();
            uint256 deadDelta = LOCK.balanceOf(Economics.DEAD) - deadBefore;
            uint256 balDelta = balBefore - LOCK.balanceOf(address(this));
            if (deadDelta != amount || balDelta != amount) revert BurnNotVerified(amount, deadDelta, balDelta);
            totalIrrecoverable += amount;
            emit LockSentToIrrecoverableAddress(burnId, purchaseId, amount, Economics.DEAD);
        }

        _burns.push(
            BurnRecord({
                purchaseId: purchaseId,
                amount: amount,
                method: METHOD,
                blockNumber: uint64(block.number),
                timestamp: uint64(block.timestamp),
                supplyBefore: supplyBefore,
                supplyAfter: supplyAfter
            })
        );
    }

    /// @notice Like `burn` but records a failure event instead of reverting. The $LOCK stays queued.
    ///         If the inner call failed because the caller supplied too little gas (EIP-150 63/64 rule),
    ///         this reverts instead of recording a failure, so a permissionless caller cannot fabricate
    ///         `BurnAttemptFailed` records (red-team RT-08, RT-08c).
    function tryBurn(uint256 purchaseId) external returns (bool ok, uint256 burnId) {
        uint256 gasBefore = gasleft();
        try this.burn(purchaseId) returns (uint256 id) {
            return (true, id);
        } catch (bytes memory reason) {
            // EIP-150 keeps 1/64 per call frame, so an out-of-gas k frames deep (verifier > burn > token >
            // hook/proxy > ...) hands back about k/64 of gasBefore. The original 1/63 check only covered an
            // out-of-gas in `burn` itself; RT-08c measured fake failures for out-of-gas 2+ frames deep. Same
            // threshold as BuybackExecutor (RT-08b): gasBefore/8 covers nesting up to ~7 frames. A genuine
            // burn failure that used up more than 7/8 of the gas also reverts; the $LOCK stays queued either
            // way, only the BurnAttemptFailed record is lost.
            if (gasleft() <= gasBefore / 8) revert InsufficientGas();
            emit BurnAttemptFailed(purchaseId, reason);
            return (false, 0);
        }
    }

    function burnCount() external view returns (uint256) {
        return _burns.length;
    }

    function getBurn(uint256 burnId) external view returns (BurnRecord memory) {
        return _burns[burnId];
    }
}
