// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// =====================================================================================================
//  EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS.  Local prototype, not reviewed, not audited.
// =====================================================================================================

import {IShieldedRagequitPool} from "../interfaces/IShieldedAction.sol";

/// @title ShieldedExit
/// @notice Ragequit path for notes that a shielded-action contract deposits. The pool records that contract as the
///         note's depositor, and pool ragequit requires msg.sender == depositor, so without this the note could only
///         leave through an ASP-approved withdrawal.
///
///         Every deposit made by an action carries an `exitCommitment = keccak256(abi.encode(exitOwner, salt))`
///         taken from the action data (which the spend proof's context commits to, so a relayer cannot change it).
///         The contract records label → exitCommitment. Later, `exitOwner` (and only it: msg.sender must hash to the
///         commitment with the revealed salt) can make this contract ragequit the note as its depositor and receive
///         the FULL value in the same transaction. The contract keeps nothing (balance-delta checked).
///         Classical pools: the exit owner supplies the pool's ragequit proof (circuit revision 2, RT2-P-07), made
///         for depositor = this contract; the note's nullifier and secret are never published.
///
///         Privacy: exitOwner is not on-chain until it is used; using it publicly links exitOwner to the note
///         (as any ragequit does). Choose a fresh address.
abstract contract ShieldedExit {
    /// pool => label => exitCommitment (0 = none / used)
    mapping(address pool => mapping(uint256 label => bytes32)) public exitCommitmentOf;
    uint256 private _exitLock = 1;

    event ExitRegistered(address indexed pool, uint256 indexed label, bytes32 exitCommitment);
    event ExitRagequit(address indexed pool, uint256 indexed label, address indexed exitOwner, uint256 amount);

    error NoExitCommitment();
    error NotExitOwner();
    error ExitReentrancy();
    error ExitTransferFailed();
    error ExitRetained();

    uint256 private constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    function exitCommitmentFor(address exitOwner, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode(exitOwner, salt));
    }

    /// @dev Call right after this contract's `pool.deposit` returned (label = keccak(SCOPE, depositNonce) mod r).
    function _registerExit(address pool, bytes32 exitCommitment) internal {
        if (exitCommitment == bytes32(0)) revert NoExitCommitment();
        IShieldedRagequitPool p = IShieldedRagequitPool(pool);
        uint256 label = uint256(keccak256(abi.encodePacked(p.SCOPE(), p.depositNonce()))) % R;
        exitCommitmentOf[pool][label] = exitCommitment;
        emit ExitRegistered(pool, label, exitCommitment);
    }

    /// @notice Exit owner ragequits a note this contract deposited (OmegaPrivacyPool). Pays msg.sender the full value.
    /// @dev Red team RT2-P-07: takes the pool's ragequit proof (circuit revision 2) instead of the note's nullifier
    ///      and secret, so the calldata (even of a reverted call) no longer lets anyone withdraw an ASP-approved note.
    ///      The proof's context must be `pool.ragequitContext(address(this))` (this contract is the depositor), and
    ///      the exit commitment binds msg.sender, so a copied proof and salt are useless to anyone but the exit owner.
    ///      pub = [commitment, nullifierHash, value, label, context].
    function exitRagequit(
        address pool,
        uint256[24] calldata proof,
        uint256[5] calldata pub,
        bytes32 salt
    ) external {
        _exit(
            pool,
            pub[3],
            salt,
            abi.encodeWithSignature("ragequit(uint256[24],uint256[5])", proof, pub)
        );
    }

    /// @notice Same for a QuantumAuthPrivacyPool note: the ML-DSA signature must authorize ragequit by THIS contract
    ///         (pool.ragequitAuthMessage(value, label, nullifierHash, address(this))).
    function exitRagequitPQ(
        address pool,
        uint256 value,
        uint256 label,
        uint256 nullifier,
        uint256 secret,
        bytes calldata pqPublicKey,
        bytes calldata pqSignature,
        bytes32 salt
    ) external {
        _exit(
            pool,
            label,
            salt,
            abi.encodeWithSignature(
                "ragequit(uint256,uint256,uint256,uint256,bytes,bytes)", value, label, nullifier, secret, pqPublicKey, pqSignature
            )
        );
    }

    function _exit(address pool, uint256 label, bytes32 salt, bytes memory call) private {
        if (_exitLock != 1) revert ExitReentrancy();
        _exitLock = 2;
        bytes32 c = exitCommitmentOf[pool][label];
        if (c == bytes32(0)) revert NoExitCommitment();
        if (exitCommitmentFor(msg.sender, salt) != c) revert NotExitOwner();
        delete exitCommitmentOf[pool][label];

        address asset = IShieldedRagequitPool(pool).ASSET();
        uint256 before = _exitBalance(asset);
        (bool ok, bytes memory ret) = pool.call(call);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        uint256 got = _exitBalance(asset) - before;
        _exitPush(asset, msg.sender, got);
        if (_exitBalance(asset) != before) revert ExitRetained();
        emit ExitRagequit(pool, label, msg.sender, got);
        _exitLock = 1;
    }

    function _exitBalance(address asset) private view returns (uint256) {
        if (asset == address(0)) return address(this).balance;
        (bool ok, bytes memory ret) = asset.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!ok || ret.length < 32) revert ExitTransferFailed();
        return abi.decode(ret, (uint256));
    }

    function _exitPush(address asset, address to, uint256 amount) private {
        if (amount == 0) return;
        if (asset == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert ExitTransferFailed();
        } else {
            (bool ok, bytes memory ret) = asset.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
            if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert ExitTransferFailed();
        }
    }
}
