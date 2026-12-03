import { type Logger } from 'pino';

import {
  type EV5TransactionWithMetadata,
  type TxSubmitterInterface,
  type TxSubmitterType,
} from '@hyperlane-xyz/sdk';
import {
  type ProtocolType,
  assert,
  isNullish,
  rootLogger,
} from '@hyperlane-xyz/utils';

import { readYamlOrJson, writeYamlOrJson } from '../utils/files.js';

import { CustomTxSubmitterType, type FileTxSubmitterProps } from './types.js';

/** A transaction with its metadata as written to file: `sender` is omitted when unknown. */
interface FileTransactionWithMetadata {
  chain: string;
  sender?: string;
  annotation?: string;
  transaction: EV5TransactionWithMetadata['transaction'];
}

function toFileTransactionWithMetadata(
  tx: EV5TransactionWithMetadata,
): FileTransactionWithMetadata {
  const entry: FileTransactionWithMetadata = {
    chain: tx.chain,
    transaction: tx.transaction,
  };
  if (!isNullish(tx.sender)) {
    entry.sender = tx.sender;
  }
  if (!isNullish(tx.annotation)) {
    entry.annotation = tx.annotation;
  }
  return entry;
}

const fileWriteQueue = new Map<string, Promise<void>>();

async function withFileLock<T>(
  filepath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = fileWriteQueue.get(filepath) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => next);
  fileWriteQueue.set(filepath, queued);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (fileWriteQueue.get(filepath) === queued) {
      fileWriteQueue.delete(filepath);
    }
  }
}

export class EV5FileSubmitter implements TxSubmitterInterface<ProtocolType.Ethereum> {
  txSubmitterType: TxSubmitterType =
    CustomTxSubmitterType.FILE as TxSubmitterType;
  protected readonly logger: Logger = rootLogger.child({
    module: 'file-submitter',
  });
  constructor(public readonly props: FileTxSubmitterProps) {}

  async submit(...txs: EV5TransactionWithMetadata[]): Promise<[]> {
    const filepath = this.props.filepath.trim();
    await withFileLock(filepath, async () => {
      const allTxs: unknown[] = txs.map(toFileTransactionWithMetadata);

      // Attempt to append transactions to existing filepath.
      try {
        const maybeExistingTxs = readYamlOrJson(filepath); // Can throw if file is empty
        assert(
          Array.isArray(maybeExistingTxs),
          `Target filepath ${filepath} has existing data, but is not an array. Overwriting.`,
        );
        allTxs.unshift(...maybeExistingTxs);
      } catch (e) {
        this.logger.debug(`Invalid transactions read from ${filepath}: ${e}`);
      }

      writeYamlOrJson(filepath, allTxs);
      this.logger.debug(`Transactions written to ${filepath}`);
    });
    return [];
  }
}
