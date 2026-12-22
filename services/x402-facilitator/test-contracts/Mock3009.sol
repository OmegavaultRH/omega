// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC1271 {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4);
}

/// Test token: EIP-3009 transferWithAuthorization (bytes overload: ECDSA for EOAs, ERC-1271 for contracts).
/// silentReuse = true mimics USDG: a used nonce emits AuthorizationAlreadyUsed and returns without moving funds.
contract Mock3009 {
    event Transfer(address indexed from, address indexed to, uint256 value);
    event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce);
    event AuthorizationAlreadyUsed(address indexed authorizer, bytes32 indexed nonce);
    error InvalidSignature();
    error InsufficientFunds();

    bytes32 public constant TRANSFER_WITH_AUTHORIZATION_TYPEHASH =
        keccak256("TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)");
    bytes32 public nameHash;
    bytes32 public versionHash;
    bool public silentReuse;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(bytes32 => bool)) public authorizationState;

    /// Runtime code is placed at the real token address with anvil_setCode, then init sets the domain.
    function init(string calldata name, string calldata version, bool silent) external {
        nameHash = keccak256(bytes(name)); versionHash = keccak256(bytes(version)); silentReuse = silent;
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            nameHash, versionHash, block.chainid, address(this)));
    }

    function mint(address to, uint256 v) external { balanceOf[to] += v; emit Transfer(address(0), to, v); }

    function transfer(address to, uint256 v) external returns (bool) {
        if (balanceOf[msg.sender] < v) revert InsufficientFunds();
        balanceOf[msg.sender] -= v; balanceOf[to] += v; emit Transfer(msg.sender, to, v); return true;
    }

    function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes calldata signature) external {
        require(block.timestamp > validAfter, "not yet valid");
        require(block.timestamp < validBefore, "expired");
        if (authorizationState[from][nonce]) {
            if (silentReuse) { emit AuthorizationAlreadyUsed(from, nonce); return; }
            revert("authorization is used");
        }
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(),
            keccak256(abi.encode(TRANSFER_WITH_AUTHORIZATION_TYPEHASH, from, to, value, validAfter, validBefore, nonce))));
        if (!_valid(from, digest, signature)) revert InvalidSignature();
        if (balanceOf[from] < value) revert InsufficientFunds();
        authorizationState[from][nonce] = true;
        emit AuthorizationUsed(from, nonce);
        balanceOf[from] -= value; balanceOf[to] += value;
        emit Transfer(from, to, value);
    }

    function _valid(address signer, bytes32 digest, bytes calldata sig) internal view returns (bool) {
        if (signer.code.length > 0) {
            (bool ok, bytes memory r) = signer.staticcall(abi.encodeCall(IERC1271.isValidSignature, (digest, sig)));
            return ok && r.length >= 32 && abi.decode(r, (bytes32)) == bytes32(IERC1271.isValidSignature.selector);
        }
        if (sig.length != 65) return false;
        bytes32 r_; bytes32 s_; uint8 v_;
        assembly { r_ := calldataload(sig.offset) s_ := calldataload(add(sig.offset, 32)) v_ := byte(0, calldataload(add(sig.offset, 64))) }
        address rec = ecrecover(digest, v_, r_, s_);
        return rec != address(0) && rec == signer;
    }
}

/// Test wallet: ERC-1271 that accepts a digest only if registered, and signed by its agent key.
contract MockAgentWallet {
    address public immutable agent;
    mapping(bytes32 => bool) public registered;
    constructor(address a) { agent = a; }
    function register(bytes32 digest) external { registered[digest] = true; }
    function pay(address token, address to, uint256 v) external { Mock3009(token).transfer(to, v); }
    function isValidSignature(bytes32 digest, bytes calldata sig) external view returns (bytes4) {
        if (!registered[digest] || sig.length != 65) return 0xffffffff;
        bytes32 r_; bytes32 s_; uint8 v_;
        assembly { r_ := calldataload(sig.offset) s_ := calldataload(add(sig.offset, 32)) v_ := byte(0, calldataload(add(sig.offset, 64))) }
        return ecrecover(digest, v_, r_, s_) == agent ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}
