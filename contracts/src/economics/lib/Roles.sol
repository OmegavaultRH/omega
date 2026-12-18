// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title Roles — minimal role-based access control written for this package.
/// @notice Deliberately small: one admin role that grants/revokes, named roles, self-renounce.
///         No role enumeration, no role-admin hierarchy, no upgrade hooks.
abstract contract Roles {
    bytes32 public constant DEFAULT_ADMIN_ROLE = 0x00;

    mapping(bytes32 role => mapping(address account => bool)) private _members;

    event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender);
    event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender);

    error MissingRole(bytes32 role, address account);
    error ZeroAddress();

    constructor(address admin) {
        if (admin == address(0)) revert ZeroAddress();
        _grant(DEFAULT_ADMIN_ROLE, admin);
    }

    modifier onlyRole(bytes32 role) {
        if (!_members[role][msg.sender]) revert MissingRole(role, msg.sender);
        _;
    }

    function hasRole(bytes32 role, address account) public view returns (bool) {
        return _members[role][account];
    }

    function grantRole(bytes32 role, address account) public virtual onlyRole(DEFAULT_ADMIN_ROLE) {
        if (account == address(0)) revert ZeroAddress();
        _grant(role, account);
    }

    function revokeRole(bytes32 role, address account) public virtual onlyRole(DEFAULT_ADMIN_ROLE) {
        _revoke(role, account);
    }

    /// @notice Give up a role held by the caller. Renouncing DEFAULT_ADMIN_ROLE is permanent.
    function renounceRole(bytes32 role) public virtual {
        _revoke(role, msg.sender);
    }

    /// @return changed true if `account` did not hold `role` before.
    function _grant(bytes32 role, address account) internal returns (bool changed) {
        if (!_members[role][account]) {
            _members[role][account] = true;
            emit RoleGranted(role, account, msg.sender);
            return true;
        }
    }

    /// @return changed true if `account` held `role` before.
    function _revoke(bytes32 role, address account) internal returns (bool changed) {
        if (_members[role][account]) {
            _members[role][account] = false;
            emit RoleRevoked(role, account, msg.sender);
            return true;
        }
    }
}
