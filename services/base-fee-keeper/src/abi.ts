/** Minimal ABIs of the Base fee contracts the keeper reads and calls (contracts/src/economics, contracts/src/fees). */
import { parseAbi } from 'viem';

export const FEE_COLLECTOR_ABI = parseAbi([
  'struct Receipt { address asset; uint64 blockNumber; uint64 timestamp; uint8 status; uint256 amount; bytes32 productId; bytes32 receiptId; uint256 settlementId; }',
  'struct AssetTotals { uint256 received; uint256 refunded; uint256 settled; uint256 pending; }',
  'function getReceipt(bytes32 key) view returns (Receipt)',
  'function totals(address asset) view returns (AssetTotals)',
  'function router() view returns (address)',
  'function paused() view returns (bool)',
  'function receiptKey(bytes32 productId, bytes32 receiptId) pure returns (bytes32)',
  'event FeeReceived(bytes32 indexed key, bytes32 indexed productId, bytes32 indexed receiptId, address asset, uint256 amount, uint64 blockNumber, uint64 timestamp)',
  'event ReceiptSettled(bytes32 indexed key, uint256 indexed settlementId, address asset, uint256 amount)',
]);

export const FEE_SINK_ABI = parseAbi([
  'function flush(address asset) returns (bytes32 key)',
  'function flushCount() view returns (uint256)',
  'function PRODUCT_ID() view returns (bytes32)',
  'function COLLECTOR() view returns (address)',
  'function receivePoolFees(address asset, uint256 amount) payable',
  'event Flushed(address indexed asset, uint256 amount, bytes32 indexed receiptId, bytes32 key)',
]);

export const FORWARDER_ABI = parseAbi([
  'struct Quote { uint256 outputAmount; address exclusiveRelayer; uint32 quoteTimestamp; uint32 fillDeadline; uint32 exclusivityDeadline; }',
  'function settleAndBridge(address asset, bytes32[] keys, uint256 notAfter, uint256 settlementId, Quote q) returns (uint256 total)',
  'function bridgeBalance(address asset, Quote q) returns (uint256 amount)',
  'function MAX_BRIDGE_FEE_BPS() view returns (uint16)',
  'function MAX_FILL_WINDOW() view returns (uint32)',
  'function MAX_QUOTE_AGE() view returns (uint32)',
  'function COLLECTOR() view returns (address)',
  'function SPOKE_POOL() view returns (address)',
  'function WRAPPED_NATIVE() view returns (address)',
  'function DESTINATION_CHAIN_ID() view returns (uint256)',
  'function DESTINATION_SINK() view returns (address)',
  'function REFUND_WINDOW() view returns (uint256)',
  'function outputTokenFor(address) view returns (address)',
  'event Bridged(address indexed asset, uint256 amount, uint256 outputAmount, uint256 settlementId)',
  'error NothingToBridge()',
  'error AssetNotRouted(address asset)',
  'error OutputTooLow(uint256 amount, uint256 outputAmount)',
  'error OutputTooHigh(uint256 amount, uint256 outputAmount)',
  'error BadDeadline()',
  'error StaleQuote()',
  'error TooEarly(uint256 notAfter, uint256 latestAllowed)',
  'error ReceiptNotReceived(bytes32 key, uint8 status)',
  'error AssetMismatch(bytes32 key, address expected, address actual)',
  'error SettlementTooEarly(bytes32 key, uint64 receivedAt, uint256 notAfter)',
  'error BackingShortfall(address asset, uint256 balance, uint256 liabilities)',
]);

export const ERC20_BALANCE_ABI = parseAbi(['function balanceOf(address) view returns (uint256)']);
