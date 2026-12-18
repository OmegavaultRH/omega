// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Roles} from "./lib/Roles.sol";
import {ReentrancyGuard} from "./lib/ReentrancyGuard.sol";
import {Economics} from "./lib/Economics.sol";
import {AssetTransfer} from "./lib/AssetTransfer.sol";
import {AssetRegistry} from "./AssetRegistry.sol";

/// @title FeeCollector — intake of Omega's own platform fees, one Receipt per fee.
/// @notice Product fee adapters (one address per product id) deposit fees here. Each deposit creates
///         a Receipt keyed by keccak256(productId, receiptId). State machine:
///
///             None ──collect──▶ Received ──releaseForSettlement (router)──▶ Settled   (terminal)
///                                   │
///                                   └──refund (product adapter)──────────▶ Refunded  (terminal)
///
///         Only Omega's own earnings may be deposited. Excluded by policy (enforced by what each
///         registered adapter is allowed to forward, see docs/settlement-policy.md): $OMEGA trading
///         fees, token-sale proceeds, user principal, TVL, deposits, gas reimbursements, LP principal,
///         third-party/provider fees, pass-through amounts.
///
///         Privacy: a Receipt stores no payer/user address. Funds are pulled from the product adapter,
///         which aggregates user fees before forwarding. Transaction hash is available from the
///         FeeReceived event log (it is not readable onchain).
///
///         Pause scope: `paused` blocks ONLY `collect` (new receipts). Refunds and settlement of
///         already-received receipts continue.
contract FeeCollector is Roles, ReentrancyGuard {
    using AssetTransfer for address;

    bytes32 public constant PRODUCT_MANAGER_ROLE = keccak256("PRODUCT_MANAGER_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    enum ReceiptStatus {
        None,
        Received,
        Settled,
        Refunded
    }

    struct Receipt {
        address asset;
        uint64 blockNumber;
        uint64 timestamp;
        ReceiptStatus status;
        uint256 amount;
        bytes32 productId;
        bytes32 receiptId;
        uint256 settlementId; // 0 until settled
    }

    struct Product {
        address adapter;
        bool active;
        bytes32 metadataHash; // hash of the public fee-methodology document for this product
    }

    /// @notice Per-asset conservation ledger: received - refunded == settled + pending, always.
    struct AssetTotals {
        uint256 received;
        uint256 refunded;
        uint256 settled;
        uint256 pending;
    }

    AssetRegistry public immutable registry;
    address public router;
    bool public paused;
    uint256 public receiptCount;

    mapping(bytes32 productId => Product) private _products;
    mapping(bytes32 key => Receipt) private _receipts;
    mapping(address asset => AssetTotals) private _totals;
    /// @dev The adapter that deposited each receipt. Refund rights are bound to it (and to it still being
    ///      the product's current adapter), so re-pointing a product never hands old receipts to a new
    ///      address. Red-team RT-01.
    mapping(bytes32 key => address) private _receiptAdapter;

    event ProductRegistered(bytes32 indexed productId, address indexed adapter, bytes32 metadataHash);
    event ProductStatusChanged(bytes32 indexed productId, bool active);
    event RouterBound(address indexed router);
    event IntakePaused(address indexed by);
    event IntakeUnpaused(address indexed by);
    event FeeReceived(
        bytes32 indexed key,
        bytes32 indexed productId,
        bytes32 indexed receiptId,
        address asset,
        uint256 amount,
        uint64 blockNumber,
        uint64 timestamp
    );
    event DuplicateReceiptIgnored(bytes32 indexed key, bytes32 indexed productId, bytes32 indexed receiptId);
    event ReceiptRefunded(bytes32 indexed key, bytes32 indexed productId, address asset, uint256 amount, address to);
    event ReceiptSettled(bytes32 indexed key, uint256 indexed settlementId, address asset, uint256 amount);

    error IntakeIsPaused();
    error NotProductAdapter(bytes32 productId, address caller);
    error UnsupportedAsset(address asset);
    error ZeroAmount();
    error ZeroReceiptId();
    error ReceiptConflict(bytes32 key);
    error NativeAmountMismatch(uint256 expected, uint256 value);
    error UnexpectedNativeValue();
    error TransferAmountMismatch(uint256 expected, uint256 received);
    error ReceiptNotReceived(bytes32 key, ReceiptStatus status);
    error AssetMismatch(bytes32 key, address expected, address actual);
    error SettlementTooEarly(bytes32 key, uint64 receivedAt, uint256 notAfter);
    error BackingShortfall(address asset, uint256 balance, uint256 liabilities);
    error NotRouter();
    error RouterAlreadyBound();
    error UnknownProduct(bytes32 productId);
    error RouterNotBound();

    constructor(address admin, AssetRegistry registry_) Roles(admin) {
        if (address(registry_) == address(0)) revert ZeroAddress();
        registry = registry_;
    }

    receive() external payable {
        revert UnexpectedNativeValue();
    }

    // ---------------------------------------------------------------- admin

    /// @notice One-shot, irrevocable binding of the RevenueRouter.
    function bindRouter(address router_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (router != address(0)) revert RouterAlreadyBound();
        if (router_ == address(0)) revert ZeroAddress();
        router = router_;
        emit RouterBound(router_);
    }

    /// @notice Register or re-point a product's fee adapter. Existing receipts keep their status; after a
    ///         re-point they can still settle but can no longer be refunded by anyone (refunds require the
    ///         depositing adapter AND that it is still the product's adapter).
    function registerProduct(bytes32 productId, address adapter, bytes32 metadataHash)
        external
        onlyRole(PRODUCT_MANAGER_ROLE)
    {
        if (adapter == address(0)) revert ZeroAddress();
        _products[productId] = Product({adapter: adapter, active: true, metadataHash: metadataHash});
        emit ProductRegistered(productId, adapter, metadataHash);
    }

    function setProductActive(bytes32 productId, bool active) external onlyRole(PRODUCT_MANAGER_ROLE) {
        if (_products[productId].adapter == address(0)) revert UnknownProduct(productId);
        _products[productId].active = active;
        emit ProductStatusChanged(productId, active);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        paused = true;
        emit IntakePaused(msg.sender);
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        paused = false;
        emit IntakeUnpaused(msg.sender);
    }

    // ---------------------------------------------------------------- intake

    function receiptKey(bytes32 productId, bytes32 receiptId) public pure returns (bytes32) {
        return keccak256(abi.encode(productId, receiptId));
    }

    /// @notice Deposit one fee. Idempotent: a retry with the same (productId, receiptId, asset, amount)
    ///         and no native value is a no-op that returns `created = false` and pulls nothing.
    ///         A retry with different parameters, or carrying native value, reverts (so ETH is returned).
    function collect(bytes32 productId, bytes32 receiptId, address asset, uint256 amount)
        external
        payable
        nonReentrant
        returns (bytes32 key, bool created)
    {
        if (paused) revert IntakeIsPaused();
        // No value may enter before the (one-shot) router binding exists, so the binding is public and
        // fixed before any fee could be pulled by it. Red-team RT-02.
        if (router == address(0)) revert RouterNotBound();
        Product storage p = _products[productId];
        if (!p.active || p.adapter != msg.sender) revert NotProductAdapter(productId, msg.sender);
        if (amount == 0) revert ZeroAmount();
        if (receiptId == bytes32(0)) revert ZeroReceiptId();

        key = receiptKey(productId, receiptId);
        Receipt storage r = _receipts[key];
        if (r.status != ReceiptStatus.None) {
            if (r.asset == asset && r.amount == amount && msg.value == 0) {
                emit DuplicateReceiptIgnored(key, productId, receiptId);
                return (key, false);
            }
            revert ReceiptConflict(key);
        }
        if (!registry.isFeeAsset(asset)) revert UnsupportedAsset(asset);

        if (asset == Economics.NATIVE) {
            if (msg.value != amount) revert NativeAmountMismatch(amount, msg.value);
        } else {
            if (msg.value != 0) revert UnexpectedNativeValue();
            uint256 before = asset.balanceOf(address(this));
            asset.safeTransferFrom(msg.sender, address(this), amount);
            uint256 received = asset.balanceOf(address(this)) - before;
            // Fee-on-transfer (or any non-exact transfer) is rejected, never silently accepted.
            if (received != amount) revert TransferAmountMismatch(amount, received);
        }

        r.asset = asset;
        r.blockNumber = uint64(block.number);
        r.timestamp = uint64(block.timestamp);
        r.status = ReceiptStatus.Received;
        r.amount = amount;
        r.productId = productId;
        r.receiptId = receiptId;
        _receiptAdapter[key] = msg.sender;

        AssetTotals storage t = _totals[asset];
        t.received += amount;
        t.pending += amount;
        unchecked {
            ++receiptCount;
        }
        emit FeeReceived(key, productId, receiptId, asset, amount, uint64(block.number), uint64(block.timestamp));
        return (key, true);
    }

    /// @notice Refund a not-yet-settled receipt in full. Only the adapter that deposited the receipt may
    ///         refund it, and only while it is still the product's adapter. Allowed while intake is paused.
    function refund(bytes32 key, address to) external nonReentrant {
        Receipt storage r = _receipts[key];
        if (r.status != ReceiptStatus.Received) revert ReceiptNotReceived(key, r.status);
        if (_receiptAdapter[key] != msg.sender || _products[r.productId].adapter != msg.sender) {
            revert NotProductAdapter(r.productId, msg.sender);
        }
        if (to == address(0)) revert ZeroAddress();

        r.status = ReceiptStatus.Refunded;
        AssetTotals storage t = _totals[r.asset];
        t.pending -= r.amount;
        t.refunded += r.amount;
        emit ReceiptRefunded(key, r.productId, r.asset, r.amount, to);
        r.asset.send(to, r.amount);
    }

    // ---------------------------------------------------------------- settlement (router only)

    /// @notice Mark `keys` Settled and transfer their sum to the router. All keys must be Received,
    ///         in `asset`, and received at or before `notAfter`. Reverts atomically otherwise.
    function releaseForSettlement(address asset, bytes32[] calldata keys, uint256 notAfter, uint256 settlementId)
        external
        nonReentrant
        returns (uint256 total)
    {
        if (msg.sender != router) revert NotRouter();
        AssetTotals storage t = _totals[asset];
        uint256 bal = asset.balanceOf(address(this));
        if (bal < t.pending) revert BackingShortfall(asset, bal, t.pending);

        for (uint256 i = 0; i < keys.length; ++i) {
            Receipt storage r = _receipts[keys[i]];
            if (r.status != ReceiptStatus.Received) revert ReceiptNotReceived(keys[i], r.status);
            if (r.asset != asset) revert AssetMismatch(keys[i], asset, r.asset);
            if (r.timestamp > notAfter) revert SettlementTooEarly(keys[i], r.timestamp, notAfter);
            r.status = ReceiptStatus.Settled;
            r.settlementId = settlementId;
            total += r.amount;
            emit ReceiptSettled(keys[i], settlementId, asset, r.amount);
        }
        t.pending -= total;
        t.settled += total;
        asset.send(router, total);
    }

    // ---------------------------------------------------------------- views

    function getReceipt(bytes32 key) external view returns (Receipt memory) {
        return _receipts[key];
    }

    /// @notice The adapter that deposited receipt `key` (address(0) if none).
    function receiptAdapter(bytes32 key) external view returns (address) {
        return _receiptAdapter[key];
    }

    function getProduct(bytes32 productId) external view returns (Product memory) {
        return _products[productId];
    }

    function totals(address asset) external view returns (AssetTotals memory) {
        return _totals[asset];
    }
}
