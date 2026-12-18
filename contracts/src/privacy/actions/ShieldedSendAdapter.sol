// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// =====================================================================================================
//  EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS.  Local prototype, not reviewed, not audited.
// =====================================================================================================

import {ShieldedActionBase} from "./ShieldedActionBase.sol";
import {IShieldedPoolRegistry} from "../interfaces/IShieldedAction.sol";
import {IOmegaFeeConfig} from "../../economics/interfaces/IOmegaFeeConfig.sol";

/// @notice ERC-5564 singleton announcer (0x55649E01B5Df198D18D95b5cc5051630cfD45564 where verified; for 4663 see
///         packages/chain/src/stealth.ts STEALTH_DEPLOYMENTS).
interface IERC5564Announcer {
    function announce(uint256 schemeId, address stealthAddress, bytes memory ephemeralPubKey, bytes memory metadata)
        external;
}

/// @title ShieldedSendAdapter
/// @notice Private send: a spent note pays someone else without passing through a public account of the sender.
///         Two modes, chosen by the sender and fixed in the proof's context:
///         - MODE_NOTE: re-deposit the amount into `pool` (the same pool or another registered pool of the same
///           asset) with the RECIPIENT's precommitment. The recipient's wallet generates a "receive code"
///           = (pool, precommitment) and keeps the note secrets; the sender never learns them. The new note's
///           deposit fee and MIN_DEPOSIT are the target pool's.
///         - MODE_STEALTH: pay the amount to an ERC-5564 stealth address (scheme 1, secp256k1 with view tags)
///           and announce it through the ERC-5564 announcer singleton (caller = this adapter) so a standard
///           scanner finds it; with no announcer configured, the adapter emits the same-shaped event itself.
///           The stealth address must have no code (it is an EOA derived by the sender).
///         Omega fee: RELAY_MARGIN (OmegaFeeConfig, default 0.10 %) of the spent amount goes to FEE_SINK before the send;
///         the recipient gets the rest. `maxFeeBps` in the action (bound by the proof) caps it. The relay's own fee in
///         the Withdrawal covers gas only.
/// @dev Notes created in MODE_NOTE have this adapter as their on-chain depositor. Their ragequit path is the
///      recipient's exit commitment (part of the receive code): the exit owner calls `exitRagequit` here and gets
///      the full value (ShieldedExit).
contract ShieldedSendAdapter is ShieldedActionBase {
    uint8 public constant MODE_NOTE = 1;
    uint8 public constant MODE_STEALTH = 2;
    /// ERC-5564 scheme id 1: secp256k1 with view tags.
    uint256 public constant STEALTH_SCHEME_ID = 1;
    bytes32 public constant FEE_PRODUCT = keccak256("RELAY_MARGIN");
    /// ERC-5564 metadata function selector for native ETH transfers.
    bytes4 internal constant ETH_SELECTOR = 0xeeeeeeee;
    /// ERC-20 `transfer(address,uint256)` selector, used in ERC-5564 metadata for tokens.
    bytes4 internal constant TRANSFER_SELECTOR = 0xa9059cbb;

    struct SendAction {
        uint8 mode;
        address pool; // MODE_NOTE: target pool (registered, same asset). MODE_STEALTH: must be 0
        uint256 precommitment; // MODE_NOTE: recipient's precommitment. MODE_STEALTH: must be 0
        address stealthAddress; // MODE_STEALTH: ERC-5564 stealth address. MODE_NOTE: must be 0
        bytes ephemeralPubKey; // MODE_STEALTH: 33-byte compressed secp256k1 key. MODE_NOTE: empty
        uint8 viewTag; // MODE_STEALTH: ERC-5564 view tag. MODE_NOTE: 0
        bytes32 exitCommitment; // MODE_NOTE: keccak256(abi.encode(exitOwner, salt)) chosen by the RECIPIENT. MODE_STEALTH: 0
        uint16 maxFeeBps; // highest Omega fee (RELAY_MARGIN) the sender accepts; the current rate is charged
    }

    /// Same field layout as ERC-5564 `IERC5564Announcer.Announcement`, emitted by this adapter (caller = adapter).
    event Announcement(
        uint256 indexed schemeId,
        address indexed stealthAddress,
        address indexed caller,
        bytes ephemeralPubKey,
        bytes metadata
    );
    event ShieldedSend(address indexed sourcePool, uint8 mode, address indexed target, uint256 amount);

    /// ERC-5564 announcer, or address(0) to emit `Announcement` from this adapter instead.
    IERC5564Announcer public immutable ANNOUNCER;

    constructor(IShieldedPoolRegistry registry, IERC5564Announcer announcer, IOmegaFeeConfig feeConfig, address feeSink)
        ShieldedActionBase(registry, feeConfig, feeSink)
    {
        if (address(announcer) != address(0) && address(announcer).code.length == 0) revert InvalidConfig();
        ANNOUNCER = announcer;
    }

    function encodeNote(address pool, uint256 precommitment, bytes32 exitCommitment, uint16 maxFeeBps)
        external
        pure
        returns (bytes memory)
    {
        return abi.encode(SendAction(MODE_NOTE, pool, precommitment, address(0), "", 0, exitCommitment, maxFeeBps));
    }

    function encodeStealth(address stealthAddress, bytes calldata ephemeralPubKey, uint8 viewTag, uint16 maxFeeBps)
        external
        pure
        returns (bytes memory)
    {
        return abi.encode(
            SendAction(MODE_STEALTH, address(0), 0, stealthAddress, ephemeralPubKey, viewTag, bytes32(0), maxFeeBps)
        );
    }

    /// @notice Omega fee this adapter would take from `amount` right now.
    function quoteFee(uint256 amount) external view returns (uint256 fee, uint16 bps) {
        bps = _feeBps(FEE_PRODUCT);
        fee = amount * bps / 10_000;
    }

    function _act(address sourcePool, address asset, uint256 amount, bytes calldata data) internal override {
        SendAction memory a = abi.decode(data, (SendAction));
        if (a.mode != MODE_NOTE && a.mode != MODE_STEALTH) revert InvalidAction();
        uint16 bps = _feeBps(FEE_PRODUCT);
        if (bps > a.maxFeeBps) revert FeeAboveSigned(bps, a.maxFeeBps);
        amount -= _takeFee(FEE_PRODUCT, asset, amount, bps);
        if (a.mode == MODE_NOTE) {
            if (a.stealthAddress != address(0) || a.ephemeralPubKey.length != 0 || a.viewTag != 0) revert InvalidAction();
            _depositInto(a.pool, asset, amount, a.precommitment, a.exitCommitment);
            emit ShieldedSend(sourcePool, MODE_NOTE, a.pool, amount);
        } else if (a.mode == MODE_STEALTH) {
            if (a.pool != address(0) || a.precommitment != 0 || a.exitCommitment != bytes32(0)) revert InvalidAction();
            address s = a.stealthAddress;
            if (s == address(0) || s.code.length != 0 || a.ephemeralPubKey.length != 33) revert InvalidAction();
            bytes1 prefix = a.ephemeralPubKey[0];
            if (prefix != 0x02 && prefix != 0x03) revert InvalidAction();
            _push(asset, s, amount);
            bytes memory metadata = asset == NATIVE
                ? abi.encodePacked(bytes1(a.viewTag), ETH_SELECTOR, address(0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE), amount)
                : abi.encodePacked(bytes1(a.viewTag), TRANSFER_SELECTOR, asset, amount);
            if (address(ANNOUNCER) != address(0)) {
                ANNOUNCER.announce(STEALTH_SCHEME_ID, s, a.ephemeralPubKey, metadata);
            } else {
                emit Announcement(STEALTH_SCHEME_ID, s, address(this), a.ephemeralPubKey, metadata);
            }
            emit ShieldedSend(sourcePool, MODE_STEALTH, s, amount);
        } else {
            revert InvalidAction();
        }
    }
}
