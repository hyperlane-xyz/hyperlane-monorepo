import type { Logger } from 'pino';
import { v4 as uuidv4 } from 'uuid';

import type { MultiProtocolCore } from '@hyperlane-xyz/sdk';
import type { Address, Domain } from '@hyperlane-xyz/utils';
import {
  ProtocolType,
  assert,
  parseWarpRouteMessage,
} from '@hyperlane-xyz/utils';

import { createStatusAdapters } from '../bridges/status/index.js';
import type { ExternalBridgeRegistry } from '../interfaces/IExternalBridge.js';
import type { StatusAdaptersByKind } from '../interfaces/ITokenBridgeStatusAdapter.js';
import type { ConfirmedBlockTags } from '../interfaces/IMonitor.js';
import type {
  ExplorerMessage,
  IExplorerClient,
} from '../utils/ExplorerClient.js';
import { isReceiptFinalized } from '../utils/receiptFinality.js';
import {
  BLOCKED_ACTION_WARNING_AGE_MS,
  getActionHoldReason,
} from './actionDiagnostics.js';
import { getConfirmedBlockTag } from '../utils/blockTag.js';

import type {
  CreateRebalanceActionParams,
  CreateRebalanceIntentParams,
  IActionTracker,
  UpdateRebalanceActionExecutionParams,
} from './IActionTracker.js';
import { ExplorerRowLimitError } from './pendingTransferMiddlewares/PendingTransferMiddleware.js';
import type {
  ActionType,
  IRebalanceActionStore,
  IRebalanceIntentStore,
  ITransferStore,
  PartialInventoryIntent,
  RebalanceAction,
  RebalanceIntent,
  Transfer,
} from './types.js';

export const TRANSFER_SYNC_ROW_LIMIT_MESSAGE =
  'Transfer sync hit the Explorer row limit';

export interface ActionTrackerConfig {
  routersByDomain: Record<number, string>; // Domain ID → router address (source of truth for routers and domains)
  isIgnoredTransfer?: (messageId: string) => boolean; // True when a pending-transfer middleware ignored the message on the latest Explorer query
  isIgnoredRebalanceAction?: (messageId: string) => boolean; // True when a pending-transfer middleware ignores the rebalance message
  bridges: Address[]; // Bridge contract addresses for rebalance action queries
  rebalancerAddress: Address;
  inventorySignerAddresses?: Address[]; // Optional - for excluding inventory signers from user transfers query
  intentTTL: number; // Expiry for uncommitted intents; never a release deadline for reserved work.
}

enum SourceTransactionOutcome {
  Pending = 'pending',
  Succeeded = 'succeeded',
  Failed = 'failed',
}

/**
 * ActionTracker implementation managing the lifecycle of tracked entities.
 */
export class ActionTracker implements IActionTracker {
  private readonly statusAdaptersByKind: StatusAdaptersByKind;

  constructor(
    private readonly transferStore: ITransferStore,
    private readonly rebalanceIntentStore: IRebalanceIntentStore,
    private readonly rebalanceActionStore: IRebalanceActionStore,
    private readonly explorerClient: IExplorerClient,
    private readonly core: MultiProtocolCore,
    private readonly config: ActionTrackerConfig,
    private readonly logger: Logger,
    statusAdaptersByKind?: StatusAdaptersByKind,
  ) {
    this.statusAdaptersByKind =
      statusAdaptersByKind ?? createStatusAdapters(this.logger);
  }

  // === Lifecycle ===

  async initialize(): Promise<void> {
    this.logger.info('ActionTracker initializing');

    // Log config for debugging
    this.logger.debug(
      {
        routersByDomain: this.config.routersByDomain,
        bridges: this.config.bridges,
        rebalancerAddress: this.config.rebalancerAddress,
      },
      'ActionTracker config',
    );

    // 1. Startup recovery: query Explorer for inflight rebalance messages
    const inflightMessages =
      await this.explorerClient.getInflightRebalanceActions(
        {
          bridges: this.config.bridges,
          routersByDomain: this.config.routersByDomain,
          rebalancerAddress: this.config.rebalancerAddress,
          inventorySignerAddresses: this.config.inventorySignerAddresses,
        },
        this.logger,
      );

    this.logger.info(
      { count: inflightMessages.length },
      'Found inflight rebalance messages during startup',
    );

    // 2. For each message, create synthetic intent + action
    await this.recoverActions(inflightMessages);

    // 3. Sync all stores
    await this.syncRebalanceActions();
    await this.syncTransfers();
    await this.syncRebalanceIntents();

    // Log store contents for debugging
    await this.logStoreContents();

    this.logger.info('ActionTracker initialized');
  }

  // === Sync Operations ===

  async syncTransfers(
    confirmedBlockTags?: ConfirmedBlockTags,
  ): Promise<boolean> {
    this.logger.debug('Syncing transfers');

    // Build list of addresses to exclude (rebalancer + optional inventory signer)
    const excludeTxSenders = [this.config.rebalancerAddress];
    if (this.config.inventorySignerAddresses) {
      excludeTxSenders.push(...this.config.inventorySignerAddresses);
    }

    let inflightMessages: ExplorerMessage[];
    try {
      inflightMessages = await this.explorerClient.getInflightUserTransfers(
        {
          routersByDomain: this.config.routersByDomain,
          excludeTxSenders,
        },
        this.logger,
      );
    } catch (error: unknown) {
      if (error instanceof ExplorerRowLimitError) {
        this.logger.error(
          { error: error.message },
          TRANSFER_SYNC_ROW_LIMIT_MESSAGE,
        );
      }
      throw error;
    }

    this.logger.debug(
      { count: inflightMessages.length },
      'Received inflight user transfers from Explorer',
    );

    let newTransfers = 0;
    let completedTransfers = 0;
    let ignoredTransfers = 0;
    let requiresFreshBalances = false;

    for (const msg of inflightMessages) {
      const transfer = await this.transferStore.get(msg.msg_id);

      if (!transfer) {
        this.logger.debug(
          {
            msgId: msg.msg_id,
            origin: msg.origin_domain_id,
            destination: msg.destination_domain_id,
            sender: msg.sender,
            recipient: msg.recipient,
            messageBodyLength: msg.message_body?.length,
            messageBodyPreview: msg.message_body?.substring(0, 66),
          },
          'Processing new transfer message',
        );

        try {
          const { amount } = parseWarpRouteMessage(msg.message_body);
          const newTransfer: Transfer = {
            id: msg.msg_id,
            status: 'in_progress',
            messageId: msg.msg_id,
            origin: msg.origin_domain_id,
            destination: msg.destination_domain_id,
            sender: msg.sender,
            recipient: msg.recipient,
            amount,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          await this.transferStore.save(newTransfer);
          newTransfers++;
          this.logger.debug(
            { id: newTransfer.id, amount: amount.toString() },
            'Created new transfer',
          );
        } catch (error) {
          this.logger.warn(
            {
              msgId: msg.msg_id,
              messageBody: msg.message_body,
              messageBodyLength: msg.message_body?.length,
              origin: msg.origin_domain_id,
              destination: msg.destination_domain_id,
              error: error instanceof Error ? error.message : String(error),
            },
            'Failed to parse message body, skipping transfer',
          );
        }
      }
    }

    const existingTransfers =
      await this.transferStore.getByStatus('in_progress');
    for (const transfer of existingTransfers) {
      if (this.config.isIgnoredTransfer?.(transfer.messageId)) {
        ignoredTransfers++;
        continue;
      }

      const blockTag = await this.getConfirmedBlockTag(
        transfer.destination,
        confirmedBlockTags,
      );
      const delivered = await this.isMessageDelivered(
        transfer.messageId,
        transfer.destination,
        blockTag,
      );

      if (delivered) {
        await this.transferStore.update(transfer.id, { status: 'complete' });
        completedTransfers++;
        requiresFreshBalances ||= typeof blockTag !== 'number';
        this.logger.debug({ id: transfer.id }, 'Transfer completed');
      }
    }

    const inProgressCount = (await this.getInProgressTransfers()).length;
    this.logger.info(
      {
        newTransfers,
        completed: completedTransfers,
        ignored: ignoredTransfers,
        inProgress: inProgressCount,
      },
      'Transfers synced',
    );
    return requiresFreshBalances;
  }

  async syncRebalanceIntents(): Promise<void> {
    this.logger.debug('Syncing rebalance intents');

    // Check in_progress intents for completion or TTL expiry
    const inProgressIntents =
      await this.rebalanceIntentStore.getByStatus('in_progress');
    const actionsByIntent = await this.getActionsByIntent(inProgressIntents);
    const now = Date.now();
    for (const { intent, actions } of actionsByIntent) {
      const completedAmount = this.getCompletedAmountForIntent(actions);
      if (completedAmount >= intent.amount) {
        await this.rebalanceIntentStore.update(intent.id, {
          status: 'complete',
        });
        this.logger.debug({ id: intent.id }, 'RebalanceIntent completed');
      } else if (now - intent.createdAt > this.config.intentTTL) {
        const sourceStartedActions = actions.filter(
          (action) =>
            action.status === 'in_progress' ||
            (action.type === 'inventory_movement' &&
              action.status === 'complete'),
        );
        if (sourceStartedActions.length > 0) {
          this.logger.warn(
            {
              intentId: intent.id,
              actionIds: sourceStartedActions.map((action) => action.id),
            },
            'RebalanceIntent exceeded TTL but has source-started actions; retry remains suppressed for this process lifetime',
          );
          continue;
        }

        await this.rebalanceIntentStore.update(intent.id, {
          status: 'failed',
        });

        this.logger.debug(
          {
            id: intent.id,
            origin: intent.origin,
            destination: intent.destination,
            amount: intent.amount.toString(),
            ageMs: now - intent.createdAt,
            ttlMs: this.config.intentTTL,
          },
          'RebalanceIntent TTL expiry details',
        );
        this.logger.warn(
          { id: intent.id },
          'RebalanceIntent expired due to TTL',
        );
      }
    }

    this.logger.debug('Rebalance intents synced');
  }

  async syncRebalanceActions(
    confirmedBlockTags?: ConfirmedBlockTags,
  ): Promise<boolean> {
    this.logger.debug('Syncing rebalance actions');

    let discoveredActions = 0;
    let completedActions = 0;
    let ignoredActions = 0;
    let requiresFreshBalances = false;

    const inflightMessages =
      await this.explorerClient.getInflightRebalanceActions(
        {
          bridges: this.config.bridges,
          routersByDomain: this.config.routersByDomain,
          rebalancerAddress: this.config.rebalancerAddress,
          inventorySignerAddresses: this.config.inventorySignerAddresses,
        },
        this.logger,
      );

    this.logger.debug(
      { count: inflightMessages.length },
      'Found inflight rebalance actions from Explorer',
    );

    ({ discovered: discoveredActions, ignored: ignoredActions } =
      await this.recoverActions(inflightMessages));

    // Check delivery status for all in-progress actions in our store.
    // Movable-collateral actions may use an adapter-owned settlement ref;
    // inventory_movement actions are synced separately via bridge APIs.
    const inProgressActions =
      await this.rebalanceActionStore.getByStatus('in_progress');
    for (const action of inProgressActions) {
      if (
        action.pendingApproval &&
        action.submissionState === 'not_submitted'
      ) {
        await this.reconcilePendingApproval(action);
        continue;
      }
      if (
        !action.messageId &&
        !action.externalExecutionRef &&
        (await this.reconcileFailedSource(action))
      )
        continue;
      if (action.externalExecutionRef) {
        const statusAdapter = this.statusAdaptersByKind.get(
          action.externalExecutionRef.kind,
        );
        if (!statusAdapter) {
          this.logger.warn(
            {
              actionId: action.id,
              statusAdapterKind: action.externalExecutionRef.kind,
            },
            'No status adapter registered for movable collateral action',
          );
          requiresFreshBalances = true;
          continue;
        }

        const blockTag = await this.getConfirmedBlockTag(
          action.destination,
          confirmedBlockTags,
        );

        try {
          const status = await statusAdapter.pollStatus(
            action.externalExecutionRef,
            {
              core: this.core,
              destination: action.destination,
              blockTag,
            },
          );
          const settlementRef = status.ref ?? action.externalExecutionRef;
          // Keep positive balance-inclusion evidence through later lookup failures
          // or pending responses that omit it. Only verified completion removes the credit.
          const balanceMayIncludePendingSettlement =
            action.externalExecutionRef.data
              .balanceMayIncludePendingSettlement === true ||
            (status.status === 'pending' &&
              status.balanceMayIncludePendingSettlement === true);
          if (
            balanceMayIncludePendingSettlement &&
            status.status !== 'complete'
          ) {
            requiresFreshBalances = true;
          }
          await this.rebalanceActionStore.update(action.id, {
            externalExecutionRef:
              balanceMayIncludePendingSettlement && status.status !== 'complete'
                ? {
                    ...settlementRef,
                    data: {
                      ...settlementRef.data,
                      balanceMayIncludePendingSettlement: true,
                    },
                  }
                : settlementRef,
            lastBridgeStatus: status.status,
            ...(status.status === 'complete' && status.receivingTxHash
              ? { destinationTxHash: status.receivingTxHash }
              : {}),
          });

          if (status.status === 'complete') {
            await this.completeRebalanceAction(action.id);
            completedActions++;
            if (typeof blockTag !== 'number') requiresFreshBalances = true;
            this.logger.debug(
              { id: action.id, statusAdapterKind: statusAdapter.kind },
              'RebalanceAction completed',
            );
          } else if (status.status === 'failed') {
            this.logger.warn(
              {
                id: action.id,
                intentId: action.intentId,
                statusAdapterKind: statusAdapter.kind,
                error: status.error,
              },
              'Source-committed rebalance remains suppressed for this process lifetime',
            );
          }
        } catch (error) {
          this.logger.warn(
            {
              actionId: action.id,
              statusAdapterKind: statusAdapter.kind,
              error,
            },
            'Failed to poll movable collateral settlement status',
          );
          requiresFreshBalances = true;
        }
        continue;
      }

      // Backward compatibility for recovered/pre-adapter Hyperlane actions.
      if (!action.messageId) {
        continue;
      }

      const blockTag = await this.getConfirmedBlockTag(
        action.destination,
        confirmedBlockTags,
      );
      const delivered = await this.isMessageDelivered(
        action.messageId,
        action.destination,
        blockTag,
      );

      if (delivered) {
        await this.completeRebalanceAction(action.id);
        completedActions++;
        requiresFreshBalances ||= typeof blockTag !== 'number';
        this.logger.debug({ id: action.id }, 'RebalanceAction completed');
      }
    }

    const remainingActions =
      await this.rebalanceActionStore.getByStatus('in_progress');
    const ignoredInProgressActions = remainingActions.filter((action) =>
      this.isIgnoredTrackedRebalanceAction(action),
    ).length;
    const inProgressCount = remainingActions.length;
    this.logger.info(
      {
        discovered: discoveredActions,
        completed: completedActions,
        ignored: ignoredActions,
        ignoredInProgress: ignoredInProgressActions,
        inProgress: inProgressCount,
      },
      'Actions synced',
    );
    return requiresFreshBalances;
  }

  // === Transfer Queries ===

  async getTransfer(id: string): Promise<Transfer | undefined> {
    return this.transferStore.get(id);
  }

  async getInProgressTransfers(): Promise<Transfer[]> {
    const transfers = await this.transferStore.getByStatus('in_progress');
    // Ignored transfers stay stored, so their reservation returns once a
    // middleware stops ignoring them, e.g. when a deny rule expires.
    return transfers.filter(
      (transfer) => !this.config.isIgnoredTransfer?.(transfer.messageId),
    );
  }

  async getTransfersByDestination(destination: Domain): Promise<Transfer[]> {
    return this.transferStore.getByDestination(destination);
  }

  // === RebalanceIntent Queries ===

  async getRebalanceIntent(id: string): Promise<RebalanceIntent | undefined> {
    return this.rebalanceIntentStore.get(id);
  }

  async getActiveRebalanceIntents(): Promise<RebalanceIntent[]> {
    // Only return in_progress intents - their origin tx is confirmed
    // so simulation only needs to add to destination (origin already deducted on-chain)
    const intents = await this.rebalanceIntentStore.getByStatus('in_progress');
    const isIgnored = this.config.isIgnoredRebalanceAction;
    if (!isIgnored) return intents;

    // A movable-collateral intent has one message action: the Rebalancer
    // creates one per route and recoverAction one per message.
    const actions = await this.rebalanceActionStore.getByStatus('in_progress');
    const ignoredIntentIds = new Set<string>();
    const countedIntentIds = new Set<string>();
    for (const action of actions) {
      if (action.type !== 'rebalance_message' || !action.messageId) continue;
      if (isIgnored(action.messageId)) ignoredIntentIds.add(action.intentId);
      else countedIntentIds.add(action.intentId);
    }

    // Ignored actions keep their status, so the intent counts again once a
    // middleware stops ignoring its message, e.g. when a deny rule expires.
    return intents.filter(
      (intent) =>
        intent.executionMethod === 'inventory' ||
        !ignoredIntentIds.has(intent.id) ||
        countedIntentIds.has(intent.id),
    );
  }

  async getRebalanceIntentsByDestination(
    destination: Domain,
  ): Promise<RebalanceIntent[]> {
    return this.rebalanceIntentStore.getByDestination(destination);
  }

  // === RebalanceIntent Management ===

  async createRebalanceIntent(
    params: CreateRebalanceIntentParams,
  ): Promise<RebalanceIntent> {
    const intent: RebalanceIntent = {
      id: uuidv4(),
      status: 'not_started',
      origin: params.origin,
      destination: params.destination,
      amount: params.amount,
      bridge: params.bridge,
      priority: params.priority,
      strategyType: params.strategyType,
      executionMethod: params.executionMethod,
      externalBridge: params.externalBridge,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    await this.rebalanceIntentStore.save(intent);
    this.logger.debug(
      {
        id: intent.id,
        origin: intent.origin,
        destination: intent.destination,
        executionMethod: intent.executionMethod,
      },
      'Created RebalanceIntent',
    );

    return intent;
  }

  async completeRebalanceIntent(id: string): Promise<void> {
    await this.rebalanceIntentStore.update(id, { status: 'complete' });
    this.logger.info({ id }, 'Intent completed');
  }

  async cancelRebalanceIntent(id: string): Promise<void> {
    await this.rebalanceIntentStore.update(id, { status: 'cancelled' });
    this.logger.debug({ id }, 'Cancelled RebalanceIntent');
  }

  async failRebalanceIntent(id: string): Promise<void> {
    await this.rebalanceIntentStore.update(id, { status: 'failed' });
    this.logger.info({ id }, 'Intent failed');
  }

  // === RebalanceAction Queries ===

  async getRebalanceAction(id: string): Promise<RebalanceAction | undefined> {
    return this.rebalanceActionStore.get(id);
  }

  async getInProgressActions(
    includeIgnored = true,
  ): Promise<RebalanceAction[]> {
    const actions = await this.rebalanceActionStore.getByStatus('in_progress');
    return includeIgnored
      ? actions
      : actions.filter(
          (action) => !this.isIgnoredTrackedRebalanceAction(action),
        );
  }

  // === RebalanceAction Management ===

  async createRebalanceAction(
    params: CreateRebalanceActionParams,
  ): Promise<RebalanceAction> {
    const action: RebalanceAction = {
      id: uuidv4(),
      status: 'in_progress',
      type: params.type,
      intentId: params.intentId,
      messageId: params.messageId,
      txHash: params.txHash,
      submissionState:
        params.txHash || params.messageId || params.externalExecutionRef
          ? 'submitted'
          : 'not_submitted',
      externalBridgeTransferId: params.externalBridgeTransferId,
      externalBridgeId: params.externalBridgeId,
      externalExecutionRef: params.externalExecutionRef,
      origin: params.origin,
      destination: params.destination,
      amount: params.amount,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const intent = await this.rebalanceIntentStore.get(params.intentId);
    if (!intent) {
      throw new Error(`RebalanceIntent ${params.intentId} not found`);
    }
    assert(
      intent.status === 'not_started' || intent.status === 'in_progress',
      `RebalanceIntent ${params.intentId} is not active`,
    );

    // Record suppression before the action. A crash in between cannot result in
    // a broadcast because callers wait for this method before sending.
    if (intent.status === 'not_started') {
      await this.rebalanceIntentStore.update(intent.id, {
        status: 'in_progress',
      });
      this.logger.debug(
        { intentId: intent.id },
        'Transitioned RebalanceIntent to in_progress',
      );
    }

    await this.rebalanceActionStore.save(action);

    this.logger.debug(
      { id: action.id, intentId: action.intentId, type: action.type },
      'Created RebalanceAction',
    );

    return action;
  }

  async updateRebalanceActionExecution(
    id: string,
    params: UpdateRebalanceActionExecutionParams,
  ): Promise<void> {
    await this.rebalanceActionStore.update(id, params);
    this.logger.debug(
      {
        id,
        messageId: params.messageId,
        txHash: params.txHash,
        externalBridgeTransferId: params.externalBridgeTransferId,
        statusAdapterKind: params.externalExecutionRef?.kind,
      },
      'Updated RebalanceAction execution identity',
    );
  }

  async completeRebalanceAction(id: string): Promise<void> {
    const action = await this.rebalanceActionStore.get(id);
    if (!action) {
      throw new Error(`RebalanceAction ${id} not found`);
    }

    await this.rebalanceActionStore.update(id, { status: 'complete' });

    // Check if parent intent is now complete (derive from action states)
    await this.checkAndCompleteIntent(action.intentId);

    this.logger.info(
      { id, intentId: action.intentId, type: action.type },
      'Action completed',
    );
  }

  /**
   * Check if an intent is fully fulfilled based on completed action amounts.
   * Only `inventory_deposit` and `rebalance_message` actions count toward fulfillment.
   */
  private async checkAndCompleteIntent(intentId: string): Promise<void> {
    const intent = await this.rebalanceIntentStore.get(intentId);
    if (!intent || intent.status === 'complete') return;

    const completedAmount = this.getCompletedAmountForIntent(
      await this.getActionsForIntent(intentId),
    );

    if (completedAmount >= intent.amount) {
      await this.rebalanceIntentStore.update(intentId, { status: 'complete' });
      this.logger.debug(
        { intentId, completedAmount: completedAmount.toString() },
        'RebalanceIntent fully fulfilled',
      );
    }
  }

  /**
   * Get the total completed amount for an intent from its actions.
   * Only `inventory_deposit` and `rebalance_message` actions count.
   */
  private getCompletedAmountForIntent(actions: RebalanceAction[]): bigint {
    return actions
      .filter(
        (a) =>
          a.status === 'complete' &&
          (a.type === 'inventory_deposit' || a.type === 'rebalance_message'),
      )
      .reduce((sum, a) => sum + a.amount, 0n);
  }

  async failRebalanceAction(id: string): Promise<void> {
    await this.rebalanceActionStore.update(id, { status: 'failed' });
    this.logger.info({ id }, 'Action failed');
  }

  // === RebalanceAction Queries ===

  async getActionsByType(type: ActionType): Promise<RebalanceAction[]> {
    const allActions = await this.rebalanceActionStore.getAll();
    return allActions.filter((action) => action.type === type);
  }

  async getInflightInventoryMovements(origin: Domain): Promise<bigint> {
    const allActions = await this.rebalanceActionStore.getAll();
    const inflightMovements = allActions.filter(
      (action) =>
        action.type === 'inventory_movement' &&
        action.status === 'in_progress' &&
        action.origin === origin,
    );

    return inflightMovements.reduce(
      (sum, action) => sum + action.amount,
      BigInt(0),
    );
  }

  /**
   * Get inventory intents that are in_progress or not_started but not fully settled.
   * Intents with in-flight actions are included with movement and deposit flags.
   * Returns enriched data with computed values derived from action states.
   *
   * NOTE: We include 'not_started' intents because they may have been created
   * but failed to execute (e.g., all bridges failed viability check). Without
   * checking for these, we would create duplicate intents every polling cycle.
   */
  async getPartiallyFulfilledInventoryIntents(): Promise<
    PartialInventoryIntent[]
  > {
    // Query both in_progress AND not_started intents
    // not_started intents may exist if execution failed before any action was created
    const [inProgressIntents, notStartedIntents] = await Promise.all([
      this.rebalanceIntentStore.getByStatus('in_progress'),
      this.rebalanceIntentStore.getByStatus('not_started'),
    ]);

    const inventoryIntents = [
      ...inProgressIntents,
      ...notStartedIntents,
    ].filter((intent) => intent.executionMethod === 'inventory');
    const partialIntents: PartialInventoryIntent[] = [];

    const actionsByIntent = await this.getActionsByIntent(inventoryIntents);
    for (const { intent, actions } of actionsByIntent) {
      // Any source-started bridge movement blocks automatic retries. Keep the
      // intent active so the rebalancer waits instead of creating another intent.
      // A timeout or not_found status is not proof that the source transaction
      // did not commit.
      const hasInflightMovement = actions.some(
        (a) => a.status === 'in_progress' && a.type === 'inventory_movement',
      );

      // Only inventory_deposit amounts advance fulfillment. inventory_movement
      // amounts stay in source-local units and only gate retries.
      const completedAmount = actions
        .filter(
          (a) => a.status === 'complete' && a.type === 'inventory_deposit',
        )
        .reduce((sum, a) => sum + a.amount, 0n);

      const inflightAmount = actions
        .filter(
          (a) => a.status === 'in_progress' && a.type === 'inventory_deposit',
        )
        .reduce((sum, a) => sum + a.amount, 0n);

      const remaining = intent.amount - completedAmount - inflightAmount;

      if (remaining > 0n || inflightAmount > 0n) {
        partialIntents.push({
          intent,
          completedAmount,
          remaining,
          hasInflightMovement,
          hasInflightDeposit: inflightAmount > 0n,
        });
      }
    }

    return partialIntents;
  }

  private async getActionsByIntent(intents: RebalanceIntent[]) {
    const groups = new Map<
      string,
      { intent: RebalanceIntent; actions: RebalanceAction[] }
    >();
    for (const intent of intents) {
      groups.set(intent.id, { intent, actions: [] });
    }
    if (groups.size > 0) {
      for (const action of await this.rebalanceActionStore.getAll()) {
        groups.get(action.intentId)?.actions.push(action);
      }
    }
    return groups.values();
  }

  /**
   * Get all actions associated with a specific intent.
   */
  async getActionsForIntent(intentId: string): Promise<RebalanceAction[]> {
    const allActions = await this.rebalanceActionStore.getAll();
    return allActions.filter((a) => a.intentId === intentId);
  }

  async syncInventoryMovementActions(
    externalBridgeRegistry: Partial<ExternalBridgeRegistry>,
  ): Promise<{ completed: number; failed: number }> {
    this.logger.debug('Syncing inventory movement actions');

    let completed = 0;

    // Get all in-progress inventory_movement actions
    const inProgressActions =
      await this.rebalanceActionStore.getByStatus('in_progress');
    const inventoryMovements = inProgressActions.filter(
      (a) => a.type === 'inventory_movement',
    );

    this.logger.debug(
      { count: inventoryMovements.length },
      'Found in-progress inventory movements',
    );

    for (const action of inventoryMovements) {
      // Skip if no txHash (shouldn't happen but be safe)
      if (!action.txHash) {
        this.logger.warn(
          { actionId: action.id },
          'Inventory movement action has no txHash',
        );
        continue;
      }

      // Skip if no externalBridgeId (shouldn't happen but be safe)
      if (!action.externalBridgeId) {
        this.logger.warn(
          { actionId: action.id },
          'Inventory movement action has no externalBridgeId',
        );
        continue;
      }

      const externalBridge = externalBridgeRegistry[action.externalBridgeId];
      if (!externalBridge) {
        this.logger.warn(
          { actionId: action.id, bridgeId: action.externalBridgeId },
          'Bridge not found in registry',
        );
        continue;
      }

      try {
        const status = await externalBridge.getStatus(
          action.txHash,
          action.origin,
          action.destination,
          action.externalBridgeTransferId,
        );

        if (status.status === 'complete') {
          await this.completeRebalanceAction(action.id);
          completed++;
          this.logger.info(
            {
              actionId: action.id,
              txHash: action.txHash,
              receivedAmount: status.receivedAmount?.toString(),
            },
            'Inventory movement completed',
          );
        } else if (status.status === 'failed') {
          await this.rebalanceActionStore.update(action.id, {
            lastBridgeStatus: 'failed',
          });
          this.logger.error(
            {
              actionId: action.id,
              txHash: action.txHash,
              error: status.error,
            },
            'Source-committed inventory movement remains reserved pending reconciliation',
          );
        } else if (status.status === 'pending') {
          await this.rebalanceActionStore.update(action.id, {
            lastBridgeStatus: 'pending',
          });
          this.logger.debug(
            {
              actionId: action.id,
              txHash: action.txHash,
              substatus: status.substatus,
            },
            'Inventory movement still pending',
          );
        } else if (status.status === 'not_found') {
          await this.rebalanceActionStore.update(action.id, {
            lastBridgeStatus: 'not_found',
          });
          this.logger.debug(
            {
              actionId: action.id,
              txHash: action.txHash,
            },
            'Inventory movement not found',
          );
        }
      } catch (error) {
        this.logger.error(
          {
            actionId: action.id,
            txHash: action.txHash,
            error,
          },
          'Failed to get inventory movement status; action remains reserved',
        );
      }
    }

    if (inventoryMovements.length > 0) {
      this.logger.info(
        {
          completed,
          reserved: inventoryMovements.length - completed,
        },
        'Inventory movements synced',
      );
    }

    // A provider failure is not proof that its source funds are available again.
    return { completed, failed: 0 };
  }

  private async reconcilePendingApproval(
    action: RebalanceAction,
  ): Promise<void> {
    const txHash = action.pendingApproval?.txHash;
    if (!txHash) return; // A lost broadcast response without an identity requires operator reconciliation.
    try {
      if (
        (await this.getSourceTransactionOutcome(action.origin, txHash)) ===
        SourceTransactionOutcome.Pending
      )
        return;
      // The approval is settled, and the primary transaction was never submitted.
      // A retry reads current allowance and sets its exact cap before sending.
      await this.rebalanceActionStore.update(action.id, {
        pendingApproval: undefined,
      });
      await this.failReconciledAction(action);
    } catch (error) {
      this.logger.warn(
        { actionId: action.id, approvalTxHash: txHash, error },
        'Approval reconciliation failed; source work remains reserved',
      );
    }
  }

  private async getSourceTransactionOutcome(
    origin: Domain,
    txHash: string,
  ): Promise<SourceTransactionOutcome> {
    const mp = this.core.multiProvider;
    const protocol = mp.getProtocol(origin);
    if (protocol === ProtocolType.Sealevel) {
      const {
        value: [status],
      } = await mp
        .getSolanaWeb3Provider(origin)
        .getSignatureStatuses([txHash], { searchTransactionHistory: true });
      if (status?.confirmationStatus !== 'finalized')
        return SourceTransactionOutcome.Pending;
      return status.err != null
        ? SourceTransactionOutcome.Failed
        : SourceTransactionOutcome.Succeeded;
    }
    assert(
      protocol === ProtocolType.Ethereum || protocol === ProtocolType.Tron,
      'Unsupported source reconciliation protocol',
    );
    const provider = mp.getEthersV5Provider(origin);
    const receipt = await provider.getTransactionReceipt(txHash);
    if (!receipt || (receipt.status !== 0 && receipt.status !== 1))
      return SourceTransactionOutcome.Pending;
    if (
      !(await isReceiptFinalized(
        provider,
        receipt,
        mp.getChainMetadata(origin).blocks,
        protocol,
      ))
    )
      return SourceTransactionOutcome.Pending;
    return receipt.status === 0
      ? SourceTransactionOutcome.Failed
      : SourceTransactionOutcome.Succeeded;
  }

  private async reconcileFailedSource(
    action: RebalanceAction,
  ): Promise<boolean> {
    if (!action.txHash || action.finalizedSourceTxHash === action.txHash)
      return false;
    try {
      const outcome = await this.getSourceTransactionOutcome(
        action.origin,
        action.txHash,
      );
      if (outcome === SourceTransactionOutcome.Succeeded) {
        await this.rebalanceActionStore.update(action.id, {
          finalizedSourceTxHash: action.txHash,
        });
        return false;
      }
      if (outcome !== SourceTransactionOutcome.Failed) return false;
      await this.failReconciledAction(action);
      this.logger.info(
        { actionId: action.id, txHash: action.txHash },
        'Finalized source failure released the action',
      );
      return true;
    } catch (error) {
      this.logger.warn(
        { actionId: action.id, txHash: action.txHash, error },
        'Source reconciliation failed; action remains reserved',
      );
      return false;
    }
  }

  private async failReconciledAction(action: RebalanceAction): Promise<void> {
    await this.failRebalanceAction(action.id);
    // Inventory keeps its partial intent so already delivered amounts are not repeated.
    if (action.type === 'rebalance_message') {
      const actions = await this.getActionsForIntent(action.intentId);
      if (actions.every((candidate) => candidate.status === 'failed')) {
        await this.failRebalanceIntent(action.intentId);
      }
    }
  }

  // === Debug Helpers ===

  /**
   * Log the contents of all stores.
   * Logs each item separately for full visibility (avoids [Object] truncation).
   */
  async logStoreContents(): Promise<void> {
    const transfers = await this.transferStore.getAll();
    const intents = await this.rebalanceIntentStore.getAll();
    const actions = await this.rebalanceActionStore.getAll();

    const activeIntents = intents.filter((i) =>
      ['not_started', 'in_progress'].includes(i.status),
    );
    const inProgressTransfers = transfers.filter(
      (t) => t.status === 'in_progress',
    );
    const inProgressActions = actions.filter((a) => a.status === 'in_progress');

    // Log summary
    this.logger.info(
      {
        transfers: inProgressTransfers.length,
        intents: activeIntents.length,
        actions: inProgressActions.length,
      },
      'Store summary',
    );

    // Log each transfer separately
    for (const t of inProgressTransfers) {
      this.logger.info(
        {
          type: 'transfer',
          origin: t.origin,
          destination: t.destination,
          amount: t.amount.toString(),
          messageId: t.messageId,
        },
        'In-progress transfer',
      );
    }

    // Log each intent separately
    for (const i of activeIntents) {
      this.logger.info(
        {
          type: 'intent',
          id: i.id,
          origin: i.origin,
          destination: i.destination,
          amount: i.amount.toString(),
          status: i.status,
          bridge: i.bridge,
        },
        'Active intent',
      );
    }

    // Log each action separately
    for (const a of inProgressActions) {
      const ageMs = Date.now() - a.createdAt;
      if (
        ageMs > BLOCKED_ACTION_WARNING_AGE_MS &&
        !this.isIgnoredTrackedRebalanceAction(a)
      ) {
        this.logger.warn(
          {
            actionId: a.id,
            intentId: a.intentId,
            origin: a.origin,
            destination: a.destination,
            ageMs,
            holdReason: getActionHoldReason(a),
            txHash: a.txHash,
            pendingApproval: a.pendingApproval,
            submissionState: a.submissionState,
            externalBridgeId: a.externalBridgeId,
            externalBridgeTransferId: a.externalBridgeTransferId,
            lastBridgeStatus: a.lastBridgeStatus,
          },
          'Action blocked beyond warning age; reconcile before retry or restart',
        );
      }
      this.logger.info(
        {
          type: 'action',
          id: a.id,
          origin: a.origin,
          destination: a.destination,
          amount: a.amount.toString(),
          messageId: a.messageId,
          intentId: a.intentId,
        },
        'In-progress action',
      );
    }
  }

  // === Private Helpers ===

  private isIgnoredTrackedRebalanceAction(action: RebalanceAction): boolean {
    return (
      action.type === 'rebalance_message' &&
      action.messageId !== undefined &&
      this.config.isIgnoredRebalanceAction?.(action.messageId) === true
    );
  }

  /**
   * Get the confirmed block tag for delivery checks.
   * Uses cached value from Monitor event if available, otherwise computes on-demand.
   */
  private async getConfirmedBlockTag(
    destination: Domain,
    confirmedBlockTags?: ConfirmedBlockTags,
  ): Promise<string | number | undefined> {
    const chainName = this.core.multiProvider.getChainName(destination);

    // If tags provided (from Monitor event), use cached value
    if (confirmedBlockTags) {
      return confirmedBlockTags[chainName];
    }

    // Otherwise compute on-demand (e.g., during initialize())
    return getConfirmedBlockTag(
      this.core.multiProvider,
      chainName,
      this.logger,
    );
  }

  private async isMessageDelivered(
    messageId: string,
    destination: Domain,
    blockTag?: string | number,
  ): Promise<boolean> {
    try {
      const chainName = this.core.multiProvider.getChainName(destination);
      const delivered = await this.core
        .adapter(chainName)
        .isDelivered(messageId, blockTag);

      this.logger.debug(
        { messageId, destination: chainName, delivered, blockTag },
        'Checked message delivery',
      );

      return delivered;
    } catch (error) {
      this.logger.warn(
        { messageId, destination, error },
        'Failed to check message delivery status',
      );
      throw error;
    }
  }

  private isIgnoredRebalanceMessage(msg: ExplorerMessage): boolean {
    if (!this.config.isIgnoredRebalanceAction?.(msg.msg_id)) return false;

    this.logger.debug(
      {
        msgId: msg.msg_id,
        origin: msg.origin_domain_id,
        destination: msg.destination_domain_id,
      },
      'Not recovering ignored rebalance message',
    );
    return true;
  }

  /** Index once per Explorer batch, including identities discovered in that batch. */
  private async recoverActions(
    messages: ExplorerMessage[],
  ): Promise<{ discovered: number; ignored: number }> {
    if (messages.length === 0) return { discovered: 0, ignored: 0 };
    const byMessage = new Map<string, RebalanceAction>();
    const byTransaction = new Map<string, RebalanceAction>();
    const key = (origin: number, destination: number, identity: string) =>
      `${origin}:${destination}:${identity.startsWith('0x') ? identity.toLowerCase() : identity}`;
    const index = (action: RebalanceAction) => {
      byMessage.set(
        key(action.origin, action.destination, action.messageId ?? action.id),
        action,
      );
      if (action.txHash) {
        byTransaction.set(
          key(action.origin, action.destination, action.txHash),
          action,
        );
      }
    };
    for (const action of await this.rebalanceActionStore.getAll())
      index(action);

    let discovered = 0;
    let ignored = 0;
    for (const msg of messages) {
      const messageKey = key(
        msg.origin_domain_id,
        msg.destination_domain_id,
        msg.msg_id,
      );
      let existing = byMessage.get(messageKey);
      if (!existing) {
        const byHash = byTransaction.get(
          key(
            msg.origin_domain_id,
            msg.destination_domain_id,
            msg.origin_tx_hash,
          ),
        );
        // A transaction can dispatch multiple messages. Link only an unclassified source submission.
        if (byHash && !byHash.messageId) existing = byHash;
      }
      // Match source submissions before excluding newly discovered denied messages.
      if (!existing && this.isIgnoredRebalanceMessage(msg)) {
        ignored++;
        continue;
      }
      const action = await this.recoverAction(msg, existing);
      if (action) {
        index(action);
        if (!existing) discovered++;
      }
    }
    return { discovered, ignored };
  }

  private async recoverAction(
    msg: ExplorerMessage,
    existing?: RebalanceAction,
  ): Promise<RebalanceAction | undefined> {
    if (existing) {
      if (!existing.messageId || !existing.txHash) {
        await this.updateRebalanceActionExecution(existing.id, {
          messageId: msg.msg_id,
          txHash: msg.origin_tx_hash,
        });
      }
      this.logger.debug(
        { id: existing.id, messageId: msg.msg_id },
        'Action already exists, linked recovered execution identity',
      );
      return { ...existing, messageId: msg.msg_id, txHash: msg.origin_tx_hash };
    }

    this.logger.debug(
      {
        msgId: msg.msg_id,
        origin: msg.origin_domain_id,
        destination: msg.destination_domain_id,
        sender: msg.sender,
        recipient: msg.recipient,
        txHash: msg.origin_tx_hash,
        messageBodyLength: msg.message_body?.length,
        messageBodyPreview: msg.message_body?.substring(0, 66),
      },
      'Recovering rebalance action',
    );

    try {
      // Create synthetic intent
      const { amount } = parseWarpRouteMessage(msg.message_body);
      // Hasura returns block timestamps as UTC without 'Z' suffix (e.g. "2024-01-15T12:30:45").
      // Null when the scraper hasn't indexed the origin block yet, so fall back to now.
      // Note: when null, TTL effectively extends by scraper lag since recoverAction won't update createdAt later.
      const createdAt = msg.send_occurred_at
        ? new Date(msg.send_occurred_at + 'Z').getTime()
        : Date.now();
      assert(
        !isNaN(createdAt),
        `Invalid send_occurred_at timestamp: ${msg.send_occurred_at}`,
      );
      const intent: RebalanceIntent = {
        id: uuidv4(),
        status: 'in_progress',
        origin: msg.origin_domain_id,
        destination: msg.destination_domain_id,
        amount,
        priority: undefined,
        strategyType: undefined,
        createdAt,
        updatedAt: Date.now(),
      };

      await this.rebalanceIntentStore.save(intent);
      this.logger.debug(
        { id: intent.id, amount: amount.toString(), createdAt },
        'Created synthetic RebalanceIntent',
      );

      // Create action (recovered actions are always rebalance_message type)
      const action: RebalanceAction = {
        id: msg.msg_id,
        status: 'in_progress',
        type: 'rebalance_message',
        intentId: intent.id,
        messageId: msg.msg_id,
        txHash: msg.origin_tx_hash,
        origin: msg.origin_domain_id,
        destination: msg.destination_domain_id,
        amount,
        createdAt,
        updatedAt: Date.now(),
      };

      await this.rebalanceActionStore.save(action);
      this.logger.debug(
        { id: action.id, intentId: action.intentId, amount: amount.toString() },
        'Recovered RebalanceAction',
      );
      return action;
    } catch (error) {
      this.logger.warn(
        {
          msgId: msg.msg_id,
          messageBody: msg.message_body,
          messageBodyLength: msg.message_body?.length,
          origin: msg.origin_domain_id,
          destination: msg.destination_domain_id,
          txHash: msg.origin_tx_hash,
          error: error instanceof Error ? error.message : String(error),
        },
        'Failed to parse message body during recovery, skipping action',
      );
      return undefined;
    }
  }
}
