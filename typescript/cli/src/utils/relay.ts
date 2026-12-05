import { type TransactionReceipt } from '@ethersproject/providers';

import { Mailbox__factory } from '@hyperlane-xyz/core';
import { type IRegistry } from '@hyperlane-xyz/registry';
import { HyperlaneRelayer } from '@hyperlane-xyz/relayer';
import {
  type AnyProtocolReceipt,
  type ChainMap,
  type ChainName,
  type DispatchedMessage,
  HookType,
  HyperlaneCore,
  type MultiProvider,
  type TxSubmitterBuilder,
  TxSubmitterType,
} from '@hyperlane-xyz/sdk';
import { type ProtocolType, isEVMLike } from '@hyperlane-xyz/utils';

import { log, logDebug, logGreen } from '../logger.js';
import { type ExtendedSubmissionStrategy } from '../submitters/types.js';

/**
 * Workaround helper for bypassing bad hook derivation when self-relaying.
 */
export function stubMerkleTreeConfig(
  relayer: HyperlaneRelayer,
  chain: string,
  hookAddress: string,
  merkleAddress: string,
) {
  relayer.hydrate({
    hook: {
      [chain]: {
        [hookAddress]: {
          type: HookType.MERKLE_TREE,
          address: merkleAddress,
        },
      },
    },
    ism: {},
    backlog: [],
  });
}

/**
 * Picks the receipts to self relay. A routingSender submission relays every
 * receipt dispatching a message when any of its children may relay, as its
 * results do not tell which child produced each receipt. Any other submission
 * relays its first receipt.
 */
export function canSelfRelay(
  selfRelay: boolean,
  config: ExtendedSubmissionStrategy,
  transactionReceipts: Awaited<
    ReturnType<TxSubmitterBuilder<ProtocolType>['submit']>
  >,
): { relay: true; txReceipts: TransactionReceipt[] } | { relay: false } {
  if (!transactionReceipts) {
    return { relay: false };
  }

  if (!selfRelay || !canSelfRelayFromConfig(config.submitter)) {
    return { relay: false };
  }

  const results = Array.isArray(transactionReceipts)
    ? transactionReceipts
    : [transactionReceipts];
  const candidates =
    config.submitter.type === TxSubmitterType.ROUTING_SENDER
      ? results
      : results.slice(0, 1);
  // The receipt of an AccessManager schedule dispatches no message
  const txReceipts = candidates
    .filter(isEvmReceipt)
    .filter(
      (receipt) => HyperlaneCore.getDispatchedMessages(receipt).length > 0,
    );

  if (txReceipts.length === 0) {
    return { relay: false };
  }

  return { relay: true, txReceipts };
}

// Extremely naive way to narrow the type
function isEvmReceipt(
  receipt: AnyProtocolReceipt,
): receipt is TransactionReceipt {
  return 'cumulativeGasUsed' in receipt;
}

/**
 * Recursively traverse the submitter config to check if it allows transaction self relaying
 */
function canSelfRelayFromConfig(
  config: ExtendedSubmissionStrategy['submitter'],
): boolean {
  if (config.type === TxSubmitterType.INTERCHAIN_ACCOUNT) {
    const { internalSubmitter } = config;
    // An authorized AccessManager executes the callRemote right away, which
    // dispatches the message. A timelock only ever schedules it.
    return (
      internalSubmitter.type === TxSubmitterType.JSON_RPC ||
      (internalSubmitter.type === TxSubmitterType.ACCESS_MANAGER &&
        internalSubmitter.proposerSubmitter.type === TxSubmitterType.JSON_RPC)
    );
  } else if (
    config.type === TxSubmitterType.TIMELOCK_CONTROLLER ||
    config.type === TxSubmitterType.ACCESS_MANAGER
  ) {
    return canSelfRelayFromConfig(config.proposerSubmitter);
  } else if (config.type === TxSubmitterType.ROUTING_SENDER) {
    return (
      Object.values(config.submitters).some(canSelfRelayFromConfig) ||
      canSelfRelayFromConfig(config.fallbackSubmitter)
    );
  }

  return false;
}

export type RunSelfRelayOptions = {
  core?: HyperlaneCore;
  multiProvider: MultiProvider<{}>;
  registry: IRegistry;
  txReceipt: TransactionReceipt;
  successMessage?: string;
};

export async function logDeliveryTime(
  origin: ChainName,
  destination: ChainName,
  dispatchBlockNumber: number,
  messageId: string,
  chainAddresses: ChainMap<Record<string, string>>,
  multiProvider: MultiProvider,
): Promise<void> {
  if (
    !isEVMLike(multiProvider.getProtocol(origin)) ||
    !isEVMLike(multiProvider.getProtocol(destination))
  ) {
    return;
  }
  try {
    const mailboxAddress = chainAddresses[destination]?.mailbox;
    if (!mailboxAddress) return;

    const mailbox = Mailbox__factory.connect(
      mailboxAddress,
      multiProvider.getProvider(destination),
    );
    const processedBlockNum = await mailbox.processedAt(messageId);
    const [dispatchBlock, processedBlock] = await Promise.all([
      multiProvider.getProvider(origin).getBlock(dispatchBlockNumber),
      multiProvider.getProvider(destination).getBlock(processedBlockNum),
    ]);
    if (dispatchBlock && processedBlock) {
      logGreen(
        `Delivery time: ${processedBlock.timestamp - dispatchBlock.timestamp}s`,
      );
    }
  } catch (error: unknown) {
    logDebug(
      `Failed to log delivery time for ${origin}→${destination} message ${messageId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function runSelfRelay({
  registry,
  multiProvider,
  txReceipt,
  core,
  successMessage,
}: RunSelfRelayOptions): Promise<void> {
  const chainAddresses = await registry.getAddresses();
  core = core ?? HyperlaneCore.fromAddressesMap(chainAddresses, multiProvider);

  const relayer = new HyperlaneRelayer({ core });

  const messageIndex: number = 0;
  const message: DispatchedMessage =
    HyperlaneCore.getDispatchedMessages(txReceipt)[messageIndex];

  const originChain = multiProvider.getChainName(message.parsed.origin);
  const hookAddress = await core.getSenderHookAddress(message);
  const merkleAddress = chainAddresses[originChain].merkleTreeHook;
  stubMerkleTreeConfig(relayer, originChain, hookAddress, merkleAddress);

  log('Attempting self-relay of message...');
  await relayer.relayMessage(txReceipt, messageIndex, message);
  logGreen(successMessage ?? 'Message was self relayed successfully');
}
