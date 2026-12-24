import {
  RECEIVED_TRANSFER_REMOTE_TOPIC0,
  decodeReceivedTransferLog,
} from './codec.js';
import {
  type DecodedReceivedTransfer,
  type WarpDustAction,
  type WarpDustChainAdapter,
  type WarpDustChainPolicy,
  type WarpDustEngineOptions,
  type WarpDustPersistedState,
  type WarpDustRecipientHistory,
} from './types.js';

const DEFAULT_COOLDOWN_MS = 60 * 60 * 1000;
const DEFAULT_MAX_DUSTS_PER_RECIPIENT = 3;
const DEFAULT_MAX_BLOCK_RANGE = 2000;
const DEFAULT_CONFIRMATIONS = 1;
const DEFAULT_LOOKBACK_BLOCKS = 100;
const MAX_PROCESSED_EVENT_CACHE = 10_000;

export class WarpRecipientDuster {
  private readonly chains: Record<string, WarpDustChainPolicy>;
  private readonly adapters: Record<string, WarpDustChainAdapter>;
  private readonly cooldownMs: number;
  private readonly maxDustsPerRecipient: number;
  private readonly dryRun: boolean;
  private readonly now: () => number;

  private readonly lastProcessedBlock = new Map<string, number>();
  private readonly processedEvents = new Set<string>();
  private readonly recipientHistory = new Map<
    string,
    WarpDustRecipientHistory
  >();

  constructor(
    options: WarpDustEngineOptions,
    adapters: Record<string, WarpDustChainAdapter>,
  ) {
    this.chains = options.chains;
    this.adapters = adapters;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.maxDustsPerRecipient =
      options.maxDustsPerRecipient ?? DEFAULT_MAX_DUSTS_PER_RECIPIENT;
    this.dryRun = options.dryRun ?? false;
    this.now = options.now ?? (() => Date.now());
  }

  public hydrate(state: Partial<WarpDustPersistedState>): void {
    for (const [chain, block] of Object.entries(
      state.lastProcessedBlock ?? {},
    )) {
      if (Number.isInteger(block) && block >= 0) {
        this.lastProcessedBlock.set(chain, block);
      }
    }
    for (const id of state.processedEvents ?? []) {
      this.processedEvents.add(id);
    }
    for (const [key, hist] of Object.entries(state.recipientHistory ?? {})) {
      if (hist && typeof hist.count === 'number') {
        this.recipientHistory.set(key, {
          count: hist.count,
          lastDustedAtMs: hist.lastDustedAtMs ?? 0,
        });
      }
    }
  }

  public get state(): WarpDustPersistedState {
    const events = [...this.processedEvents];
    const boundedEvents =
      events.length > MAX_PROCESSED_EVENT_CACHE
        ? events.slice(events.length - MAX_PROCESSED_EVENT_CACHE)
        : events;
    return {
      lastProcessedBlock: Object.fromEntries(this.lastProcessedBlock),
      processedEvents: boundedEvents,
      recipientHistory: Object.fromEntries(this.recipientHistory),
    };
  }

  public async pollAll(): Promise<WarpDustAction[]> {
    const actions: WarpDustAction[] = [];
    for (const chain of Object.keys(this.chains)) {
      const chainActions = await this.pollChain(chain);
      actions.push(...chainActions);
    }
    return actions;
  }

  public async pollChain(chain: string): Promise<WarpDustAction[]> {
    const policy = this.chains[chain];
    const adapter = this.adapters[chain];
    if (!policy || !adapter || policy.routers.length === 0) {
      return [];
    }

    const confirmations = Math.max(
      0,
      policy.confirmations ?? DEFAULT_CONFIRMATIONS,
    );
    const lookback = Math.max(
      0,
      policy.lookbackBlocks ?? DEFAULT_LOOKBACK_BLOCKS,
    );
    const maxRange = Math.max(
      1,
      policy.maxBlockRange ?? DEFAULT_MAX_BLOCK_RANGE,
    );

    const headBlock = await adapter.getBlockNumber();
    const safeHead = headBlock - confirmations;
    if (safeHead < 0) return [];

    const prevCursor = this.lastProcessedBlock.get(chain);
    const startBlock =
      prevCursor !== undefined
        ? prevCursor + 1
        : Math.max(0, safeHead - lookback);
    if (startBlock > safeHead) return [];

    const actions: WarpDustAction[] = [];
    const normalizedRouters = [
      ...new Set(policy.routers.map((r) => r.toLowerCase())),
    ];

    for (let from = startBlock; from <= safeHead; from += maxRange) {
      const to = Math.min(from + maxRange - 1, safeHead);
      const rawLogs = await adapter.getLogs({
        addresses: normalizedRouters,
        topic0: RECEIVED_TRANSFER_REMOTE_TOPIC0,
        fromBlock: from,
        toBlock: to,
      });

      for (const rawLog of rawLogs) {
        const decoded = decodeReceivedTransferLog(rawLog);
        if (!decoded) continue;
        const action = await this.evaluateAndDust(
          chain,
          policy,
          adapter,
          decoded,
        );
        actions.push(action);
      }

      this.lastProcessedBlock.set(chain, to);
    }

    return actions;
  }

  private async evaluateAndDust(
    chain: string,
    policy: WarpDustChainPolicy,
    adapter: WarpDustChainAdapter,
    event: DecodedReceivedTransfer,
  ): Promise<WarpDustAction> {
    const base = {
      chain,
      recipient: event.recipient,
      origin: event.origin,
      transferAmount: event.amount,
      sourceTxHash: event.transactionHash,
    };

    if (this.processedEvents.has(event.eventId)) {
      return {
        ...base,
        recipientBalanceWei: 0n,
        dustSentWei: 0n,
        reason: 'duplicate-event',
      };
    }

    if (
      policy.allowedOrigins &&
      policy.allowedOrigins.length > 0 &&
      !policy.allowedOrigins.includes(event.origin)
    ) {
      this.processedEvents.add(event.eventId);
      return {
        ...base,
        recipientBalanceWei: 0n,
        dustSentWei: 0n,
        reason: 'origin-filtered',
      };
    }

    const minTransfer = policy.minTransferAmount ?? 1n;
    if (event.amount < minTransfer) {
      this.processedEvents.add(event.eventId);
      return {
        ...base,
        recipientBalanceWei: 0n,
        dustSentWei: 0n,
        reason: 'transfer-too-small',
      };
    }

    const recipientKey = `${chain}:${event.recipient}`;
    const history = this.recipientHistory.get(recipientKey);
    const nowMs = this.now();
    if (history) {
      if (history.count >= this.maxDustsPerRecipient) {
        this.processedEvents.add(event.eventId);
        return {
          ...base,
          recipientBalanceWei: 0n,
          dustSentWei: 0n,
          reason: 'recipient-cap-reached',
        };
      }
      if (
        this.cooldownMs > 0 &&
        nowMs - history.lastDustedAtMs < this.cooldownMs
      ) {
        this.processedEvents.add(event.eventId);
        return {
          ...base,
          recipientBalanceWei: 0n,
          dustSentWei: 0n,
          reason: 'cooldown-active',
        };
      }
    }

    return this.executeDustIfNeeded(
      base,
      policy,
      adapter,
      event.eventId,
      recipientKey,
      history,
      nowMs,
    );
  }

  private async executeDustIfNeeded(
    base: Omit<
      WarpDustAction,
      'recipientBalanceWei' | 'dustSentWei' | 'reason' | 'dustTxHash'
    >,
    policy: WarpDustChainPolicy,
    adapter: WarpDustChainAdapter,
    eventId: string,
    recipientKey: string,
    history: WarpDustRecipientHistory | undefined,
    nowMs: number,
  ): Promise<WarpDustAction> {
    const recipientBalanceWei = await adapter.getNativeBalance(base.recipient);
    const maxEligibleBalance = policy.maxRecipientBalanceWei ?? 0n;

    if (recipientBalanceWei > maxEligibleBalance) {
      this.processedEvents.add(eventId);
      return {
        ...base,
        recipientBalanceWei,
        dustSentWei: 0n,
        reason: 'sufficient-balance',
      };
    }

    const plannedDustWei = policy.topUp
      ? policy.dustAmountWei > recipientBalanceWei
        ? policy.dustAmountWei - recipientBalanceWei
        : 0n
      : policy.dustAmountWei;

    if (plannedDustWei <= 0n) {
      this.processedEvents.add(eventId);
      return {
        ...base,
        recipientBalanceWei,
        dustSentWei: 0n,
        reason: 'zero-topup',
      };
    }

    if (this.dryRun) {
      this.processedEvents.add(eventId);
      return {
        ...base,
        recipientBalanceWei,
        dustSentWei: plannedDustWei,
        reason: 'dry-run',
      };
    }

    const senderBalanceWei = await adapter.getSenderBalance();
    const reserveWei = policy.minSenderReserveWei ?? 0n;
    if (senderBalanceWei < plannedDustWei + reserveWei) {
      return {
        ...base,
        recipientBalanceWei,
        dustSentWei: 0n,
        reason: 'insufficient-sender-balance',
      };
    }

    const dustTxHash = await adapter.sendNativeDust(
      base.recipient,
      plannedDustWei,
    );
    this.processedEvents.add(eventId);
    this.recipientHistory.set(recipientKey, {
      count: (history?.count ?? 0) + 1,
      lastDustedAtMs: nowMs,
    });

    return {
      ...base,
      recipientBalanceWei,
      dustSentWei: plannedDustWei,
      reason: 'dusted',
      dustTxHash,
    };
  }
}
