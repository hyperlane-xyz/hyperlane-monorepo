import {
  AltVM,
  FileSubmitterConfig,
  ITransactionSubmitter,
} from '@hyperlane-xyz/provider-sdk';
import {
  AnnotatedTx,
  TransactionWithMetadata,
  TxReceipt,
} from '@hyperlane-xyz/provider-sdk/module';
import { Logger, assert, isNullish, rootLogger } from '@hyperlane-xyz/utils';
import { readYamlOrJson, writeYamlOrJson } from '@hyperlane-xyz/utils/fs';

/**
 * A transaction with its metadata as written to file: `transaction` is the
 * signer's printable form, and `sender` is omitted when unknown.
 */
interface PrintableTransactionWithMetadata {
  chain: string;
  sender?: string;
  annotation?: string;
  transaction: object;
}

export class AltVMFileSubmitter implements ITransactionSubmitter {
  public readonly txSubmitterType = 'file';

  protected readonly logger: Logger = rootLogger.child({
    module: 'AltVMFileSubmitter',
  });

  constructor(
    public readonly signer: AltVM.ISigner<AnnotatedTx, TxReceipt>,
    public readonly props: FileSubmitterConfig,
  ) {}

  async submit(...txs: TransactionWithMetadata[]): Promise<TxReceipt[]> {
    const filepath = this.props.filepath.trim();
    const allTxs: unknown[] = [];

    // Convert raw transactions to printable ones which can later be signed
    for (const tx of txs) {
      const printable: PrintableTransactionWithMetadata = {
        chain: tx.chain,
        transaction: await this.signer.transactionToPrintableJson(
          tx.transaction,
        ),
      };
      if (!isNullish(tx.sender)) {
        printable.sender = tx.sender;
      }
      if (!isNullish(tx.annotation)) {
        printable.annotation = tx.annotation;
      }
      allTxs.push(printable);
    }

    // Attempt to append transactions to existing filepath.
    try {
      const maybeExistingTxs = readYamlOrJson(filepath); // Can throw if file is empty
      assert(
        Array.isArray(maybeExistingTxs),
        `Target filepath ${filepath} has existing data, but is not an array. Overwriting.`,
      );
      allTxs.unshift(...maybeExistingTxs);
    } catch (e) {
      this.logger.debug(`Invalid transactions read from ${filepath}`, e);
    }

    writeYamlOrJson(filepath, allTxs);
    this.logger.debug(`Transactions written to ${filepath}`);
    return [];
  }
}
