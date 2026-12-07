import { writeFile } from 'node:fs/promises';

import { type DispatchedMessage, HyperlaneCore } from '@hyperlane-xyz/sdk';

import { type CommandContext } from '../context/types.js';

export type MessageStatusRecord = {
  id: string;
  origin: number;
  destination: number;
  destinationChain: string | null;
} & (
  | { status: 'pending' }
  | { status: 'unknown'; reason: 'delivery_query_failed' }
  | {
      status: 'delivered';
      processedTx: string | null;
      receiptStatus: 'available' | 'unavailable';
    }
);

// Keep the evidence collector independent of the CLI logger and signer path.
export async function collectMessageStatus(
  messages: readonly DispatchedMessage[],
  core: Pick<HyperlaneCore, 'isDelivered' | 'getProcessedReceipt'>,
): Promise<MessageStatusRecord[]> {
  const records: MessageStatusRecord[] = [];
  for (const message of messages) {
    const identity = {
      id: message.id,
      origin: message.parsed.origin,
      destination: message.parsed.destination,
      destinationChain: message.parsed.destinationChain ?? null,
    };
    let delivered: boolean;
    try {
      delivered = await core.isDelivered(message);
    } catch {
      // RPC errors can contain credentials. Do not include raw error strings.
      records.push({
        ...identity,
        status: 'unknown',
        reason: 'delivery_query_failed',
      });
      continue;
    }
    if (!delivered) {
      records.push({ ...identity, status: 'pending' });
      continue;
    }
    try {
      const receipt = await core.getProcessedReceipt(message);
      records.push({
        ...identity,
        status: 'delivered',
        processedTx: receipt.transactionHash,
        receiptStatus: 'available',
      });
    } catch {
      records.push({
        ...identity,
        status: 'delivered',
        processedTx: null,
        receiptStatus: 'unavailable',
      });
    }
  }
  return records;
}

export async function writeMessageStatusReport({
  context,
  origin,
  dispatchTx,
  messageId,
  output,
}: {
  context: CommandContext;
  origin: string;
  dispatchTx: string;
  messageId?: string;
  output: string;
}): Promise<boolean> {
  const addresses = await context.registry.getAddresses();
  const core = HyperlaneCore.fromAddressesMap(addresses, context.multiProvider);
  const receipt = await context.multiProvider
    .getProvider(origin)
    .getTransactionReceipt(dispatchTx);
  if (!receipt) {
    throw new Error('Dispatch transaction receipt not found');
  }
  const dispatched = core.getDispatchedMessages(receipt);
  const messages = messageId
    ? dispatched.filter((message) => message.id === messageId)
    : dispatched;
  if (!messages.length) {
    throw new Error('No matching dispatched messages found');
  }

  const records = await collectMessageStatus(messages, core);
  // Use an explicit file because CLI startup banners and log messages may
  // otherwise contaminate JSON on stdout. Never overwrite existing evidence.
  await writeFile(
    output,
    JSON.stringify(
      { version: 1, origin, dispatchTx: receipt.transactionHash, records },
      null,
      2,
    ) + '\n',
    { encoding: 'utf8', flag: 'wx', mode: 0o600 },
  );
  return records.every((record) => record.status !== 'unknown');
}
