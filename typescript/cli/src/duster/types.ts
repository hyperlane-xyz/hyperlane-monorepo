export interface WarpDustChainPolicy {
  /** Router contract address(es) emitting ReceivedTransferRemote on this chain */
  routers: string[];
  /** Native gas amount (in wei) to send (or target balance when topUp is true) */
  dustAmountWei: bigint;
  /** Maximum native balance (in wei) a recipient may hold to qualify (default: 0n) */
  maxRecipientBalanceWei?: bigint;
  /** If true, send (dustAmountWei - recipientBalance) instead of fixed dustAmountWei */
  topUp?: boolean;
  /** Minimum warped token amount required to qualify for gas dusting (anti-spam) */
  minTransferAmount?: bigint;
  /** Optional allowlist of Hyperlane origin domain IDs */
  allowedOrigins?: number[];
  /** Minimum native balance (in wei) the duster wallet must retain after dusting */
  minSenderReserveWei?: bigint;
  /** Max blocks queried per eth_getLogs chunk (default: 2000) */
  maxBlockRange?: number;
  /** Block confirmations required before processing logs (default: 1) */
  confirmations?: number;
  /** Initial lookback window when no cursor is cached (default: 100) */
  lookbackBlocks?: number;
}

export interface WarpDustEngineOptions {
  chains: Record<string, WarpDustChainPolicy>;
  /** Cooldown per (chain, recipient) in milliseconds (default: 3_600_000 = 1h) */
  cooldownMs?: number;
  /** Maximum lifetime dust payouts per (chain, recipient) (default: 3) */
  maxDustsPerRecipient?: number;
  /** Observe and log eligible recipients without sending transactions */
  dryRun?: boolean;
  /** Clock provider for deterministic testing */
  now?: () => number;
  /** Optional error reporter invoked when polling an individual chain fails */
  onChainError?: (chain: string, error: unknown) => void;
}

export interface WarpDustRawLog {
  address: string;
  topics: readonly string[];
  data: string;
  blockNumber: number;
  transactionHash: string;
  logIndex: number;
}

export interface DecodedReceivedTransfer {
  router: string;
  origin: number;
  recipient: string;
  amount: bigint;
  blockNumber: number;
  transactionHash: string;
  logIndex: number;
  eventId: string;
}

export interface WarpDustRecipientHistory {
  count: number;
  lastDustedAtMs: number;
}

export interface WarpDustPersistedState {
  lastProcessedBlock: Record<string, number>;
  processedEvents: string[];
  recipientHistory: Record<string, WarpDustRecipientHistory>;
}

export type WarpDustDecisionReason =
  | 'dusted'
  | 'dry-run'
  | 'duplicate-event'
  | 'origin-filtered'
  | 'transfer-too-small'
  | 'sufficient-balance'
  | 'zero-topup'
  | 'cooldown-active'
  | 'recipient-cap-reached'
  | 'insufficient-sender-balance';

export interface WarpDustAction {
  chain: string;
  recipient: string;
  origin: number;
  transferAmount: bigint;
  recipientBalanceWei: bigint;
  dustSentWei: bigint;
  plannedDustWei?: bigint;
  reason: WarpDustDecisionReason;
  sourceTxHash: string;
  dustTxHash?: string;
}

export interface WarpDustChainAdapter {
  getBlockNumber(): Promise<number>;
  getLogs(params: {
    addresses: string[];
    topic0: string;
    fromBlock: number;
    toBlock: number;
  }): Promise<WarpDustRawLog[]>;
  getNativeBalance(address: string): Promise<bigint>;
  getSenderBalance(): Promise<bigint>;
  estimateTransferFeeWei?(to: string, amountWei: bigint): Promise<bigint>;
  sendNativeDust(to: string, amountWei: bigint): Promise<string>;
}
