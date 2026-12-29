import { confirm } from '@inquirer/prompts';
import { BigNumber, type Signer, utils as ethersUtils } from 'ethers';
import { z } from 'zod';

import { type TransactionWithMetadata } from '@hyperlane-xyz/provider-sdk/module';
import {
  type AnnotatedEV5Transaction,
  type ChainName,
  type ChainNameOrId,
  EV5JsonRpcSubmissionError,
  EV5JsonRpcTxSubmitter,
  type EV5TransactionWithMetadata,
  type MultiProvider,
  type ProtocolTransactionWithMetadata,
} from '@hyperlane-xyz/sdk';
import {
  ProtocolType,
  assert,
  eqAddress,
  errorToString,
  isEVMLike,
  isNullish,
  isValidAddress,
  isValidAddressEvm,
} from '@hyperlane-xyz/utils';

import { type CommandContext } from '../context/types.js';
import { logGray, logTable } from '../logger.js';
import { writeReceipts } from '../submitters/results.js';
import { isRecord } from '../submitters/types.js';
import { readYamlOrJson } from '../utils/files.js';

interface ExternalSubmissionPlan {
  chain: ChainName;
  transactions: EV5TransactionWithMetadata[];
  signerAddress: string;
  balance: BigNumber;
  requiredBalance: BigNumber;
}

const ExternalBigNumberSchema = z
  .union([
    z.number().int().safe().nonnegative(),
    z.string().regex(/^(?:0x[0-9a-fA-F]+|[0-9]+)$/),
  ])
  .transform((value) => BigNumber.from(value))
  .refine((value) => !value.isNegative(), 'Value must be non-negative');

const EvmAddressSchema = z
  .string()
  .refine(isValidAddressEvm, 'Invalid EVM address');
const EvmDataSchema = z
  .string()
  .regex(/^0x(?:[0-9a-fA-F]{2})*$/, 'Invalid EVM transaction data');
const StorageKeySchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, 'Invalid access-list storage key');
const AccessListRecordSchema = z
  .record(z.string(), z.array(StorageKeySchema))
  .refine(
    (accessList) => Object.keys(accessList).every(isValidAddressEvm),
    'Invalid access-list address',
  );
const AccessListSchema = z
  .union([
    z.array(
      z.strictObject({
        address: EvmAddressSchema,
        storageKeys: z.array(StorageKeySchema),
      }),
    ),
    z.array(z.tuple([EvmAddressSchema, z.array(StorageKeySchema)])),
    AccessListRecordSchema,
  ])
  .transform((accessList) => ethersUtils.accessListify(accessList));

const ExternalTransactionSchema = z
  .strictObject({
    accessList: AccessListSchema.optional(),
    annotation: z.string().optional(),
    chainId: z.number().int().safe().positive(),
    data: EvmDataSchema.optional(),
    from: EvmAddressSchema.optional(),
    gasLimit: ExternalBigNumberSchema.optional(),
    gasPrice: ExternalBigNumberSchema.optional(),
    maxFeePerGas: ExternalBigNumberSchema.optional(),
    maxPriorityFeePerGas: ExternalBigNumberSchema.optional(),
    nonce: z.number().int().safe().nonnegative().optional(),
    to: EvmAddressSchema.optional(),
    type: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
    value: ExternalBigNumberSchema.optional(),
  })
  .superRefine((transaction, context) => {
    if (
      transaction.gasPrice !== undefined &&
      (transaction.maxFeePerGas !== undefined ||
        transaction.maxPriorityFeePerGas !== undefined)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'gasPrice cannot be combined with EIP-1559 fee fields',
      });
    }
    if (
      transaction.maxFeePerGas !== undefined &&
      transaction.maxPriorityFeePerGas?.gt(transaction.maxFeePerGas)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'maxPriorityFeePerGas cannot exceed maxFeePerGas',
      });
    }
    if (
      transaction.type === 0 &&
      (transaction.accessList !== undefined ||
        transaction.maxFeePerGas !== undefined ||
        transaction.maxPriorityFeePerGas !== undefined)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Type 0 transactions cannot use access lists or EIP-1559 fees',
      });
    }
    if (
      transaction.type === 1 &&
      (transaction.maxFeePerGas !== undefined ||
        transaction.maxPriorityFeePerGas !== undefined)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Type 1 transactions cannot use EIP-1559 fee fields',
      });
    }
    if (transaction.type === 2 && transaction.gasPrice !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Type 2 transactions cannot use gasPrice',
      });
    }
  });

type ChainNameResolver = Pick<MultiProvider, 'getChainName'>;

function toTransactionWithMetadata(
  {
    chain,
    sender,
    annotation,
    transaction,
  }: {
    chain: ChainNameOrId;
    sender?: string;
    annotation?: string;
    transaction: AnnotatedEV5Transaction;
  },
  multiProvider: ChainNameResolver,
): EV5TransactionWithMetadata {
  const { annotation: transactionAnnotation, ...rawTransaction } = transaction;
  return {
    chain: multiProvider.getChainName(chain),
    sender,
    annotation: annotation ?? transactionAnnotation,
    transaction: rawTransaction,
  };
}

/**
 * A transactions file entry is either a raw EVM transaction, whose chain is
 * resolved from its `chainId`, or a transaction with its metadata.
 */
function transactionFileEntrySchema<
  TTransaction extends AnnotatedEV5Transaction & { chainId: number },
>(
  transactionSchema: z.ZodType<TTransaction>,
  multiProvider: ChainNameResolver,
) {
  const transactionWithMetadataSchema = z.strictObject({
    chain: z.string(),
    sender: EvmAddressSchema.optional(),
    annotation: z.string().optional(),
    transaction: transactionSchema,
  });
  return z.union([
    transactionWithMetadataSchema.transform((entry) =>
      toTransactionWithMetadata(entry, multiProvider),
    ),
    transactionSchema.transform((transaction) =>
      toTransactionWithMetadata(
        { chain: transaction.chainId, transaction },
        multiProvider,
      ),
    ),
  ]);
}

export function validateExternalTransactions(
  transactions: unknown[],
  multiProvider: ChainNameResolver,
): EV5TransactionWithMetadata[] {
  return z
    .array(transactionFileEntrySchema(ExternalTransactionSchema, multiProvider))
    .min(1)
    .parse(transactions);
}

export async function runExternalSubmit({
  context,
  signer,
  transactions,
  receiptsFilepath,
}: {
  context: Pick<CommandContext, 'multiProvider' | 'skipConfirmation'>;
  signer: Signer;
  transactions: unknown[];
  receiptsFilepath: string;
}): Promise<void> {
  const validatedTransactions = validateExternalTransactions(
    transactions,
    context.multiProvider,
  );
  const plans = await prepareExternalSubmission({
    context,
    signer,
    transactions: validatedTransactions,
  });

  logGray('External signer submission plan');
  logTable(
    plans.flatMap((plan) =>
      plan.transactions.map(({ transaction }) => ({
        chain: plan.chain,
        signer: plan.signerAddress,
        target: transaction.to ?? '(contract creation)',
        selector:
          typeof transaction.data === 'string' && transaction.data.length >= 10
            ? transaction.data.slice(0, 10)
            : '(none)',
        value: BigNumber.from(transaction.value ?? 0).toString(),
      })),
    ),
  );

  if (!context.skipConfirmation) {
    const confirmed = await confirm({
      message: `Submit ${validatedTransactions.length} transaction(s) with the external signer?`,
      default: false,
    });
    assert(confirmed, 'Transaction submission cancelled');
  }

  for (const plan of plans) {
    const submitter = new EV5JsonRpcTxSubmitter(
      context.multiProvider,
      { chain: plan.chain },
      signer,
    );

    try {
      const receipts = await submitter.submit(...plan.transactions);
      writeReceipts({
        receiptsDir: receiptsFilepath,
        chain: plan.chain,
        protocol: context.multiProvider.getProtocol(plan.chain),
        label: 'jsonRpc',
        receipts,
      });
    } catch (error) {
      if (
        error instanceof EV5JsonRpcSubmissionError &&
        error.submittedTransactions.length > 0
      ) {
        writeReceipts({
          receiptsDir: receiptsFilepath,
          chain: plan.chain,
          protocol: context.multiProvider.getProtocol(plan.chain),
          label: 'jsonRpc-partial',
          receipts: error.submittedTransactions,
        });
      }
      throw error;
    }
  }
}

export async function prepareExternalSubmission({
  context,
  signer,
  transactions,
}: {
  context: Pick<CommandContext, 'multiProvider'>;
  signer: Signer;
  transactions: EV5TransactionWithMetadata[];
}): Promise<ExternalSubmissionPlan[]> {
  assert(transactions.length > 0, 'No transactions found in file');
  const signerAddress = await signer.getAddress();
  const transactionsByChain = new Map<
    ChainName,
    EV5TransactionWithMetadata[]
  >();

  // Resolve and validate the complete input before any RPC preflight or send.
  for (const transaction of transactions) {
    const { chain } = transaction;
    assert(
      context.multiProvider.getProtocol(chain) === ProtocolType.Ethereum,
      `External EVM signers cannot submit transactions on ${chain}`,
    );
    const { from } = transaction.transaction;
    if (from) {
      assert(
        eqAddress(from, signerAddress),
        `Transaction sender ${from} does not match external signer ${signerAddress} on ${chain}`,
      );
    }

    const chainTransactions = transactionsByChain.get(chain) ?? [];
    chainTransactions.push(transaction);
    transactionsByChain.set(chain, chainTransactions);
  }

  return Promise.all(
    Array.from(transactionsByChain, async ([chain, chainTransactions]) => {
      const provider = context.multiProvider.getProvider(chain);
      const [feeData, balance] = await Promise.all([
        provider.getFeeData(),
        provider.getBalance(signerAddress),
      ]);

      let requiredBalance = BigNumber.from(0);
      for (const [
        transactionIndex,
        transaction,
      ] of chainTransactions.entries()) {
        const populatedTransaction = transaction.transaction;
        const preparedTransaction = await context.multiProvider.prepareTx(
          chain,
          populatedTransaction,
          signerAddress,
        );
        let estimatedGas: BigNumber;
        try {
          // Preflight does not mutate state; every transaction must stand alone.
          estimatedGas = await context.multiProvider.estimateGas(
            chain,
            populatedTransaction,
            signerAddress,
          );
        } catch (error) {
          throw new Error(
            `Transaction ${transactionIndex + 1} on ${chain} cannot be estimated independently against current on-chain state. Split state-dependent transactions into separate submit runs: ${errorToString(error)}`,
            { cause: error },
          );
        }
        if (preparedTransaction.gasLimit !== undefined) {
          assert(
            BigNumber.from(preparedTransaction.gasLimit).gte(estimatedGas),
            `Transaction gas limit is below the estimate on ${chain}`,
          );
        }
        const gasLimit = preparedTransaction.gasLimit ?? estimatedGas;
        const maxFeePerGas =
          preparedTransaction.maxFeePerGas ??
          preparedTransaction.gasPrice ??
          feeData.maxFeePerGas ??
          feeData.gasPrice;
        assert(maxFeePerGas, `Could not determine gas price for ${chain}`);
        requiredBalance = requiredBalance
          .add(BigNumber.from(gasLimit).mul(maxFeePerGas))
          .add(preparedTransaction.value ?? 0);
      }

      assert(
        balance.gte(requiredBalance),
        `External signer ${signerAddress} has insufficient balance on ${chain}: requires at least ${requiredBalance.toString()} wei, found ${balance.toString()} wei`,
      );

      return {
        chain,
        transactions: chainTransactions,
        signerAddress,
        balance,
        requiredBalance,
      };
    }),
  );
}

type TransactionFileChainResolver = Pick<
  MultiProvider,
  'getChainName' | 'getProtocol'
>;

function readTransactionsFile(transactionsFilepath: string): unknown[] {
  const transactions = readYamlOrJson<unknown>(transactionsFilepath.trim());
  assert(
    Array.isArray(transactions),
    'Transactions file must contain an array',
  );
  return transactions;
}

/**
 * The chain of a transactions file entry: the `chain` of a transaction with
 * its metadata, or the `chainId` of a raw EVM transaction.
 */
function getEntryChain(
  entry: unknown,
  index: number,
  multiProvider: ChainNameResolver,
): ChainName {
  assert(
    isRecord(entry),
    `Transaction ${index + 1} of the transactions file is not an object`,
  );
  const { chain, chainId } = entry;
  const chainNameOrId =
    typeof chain === 'string'
      ? chain
      : typeof chainId === 'number'
        ? chainId
        : undefined;
  assert(
    !isNullish(chainNameOrId),
    `Transaction ${index + 1} of the transactions file has neither a chain nor a chainId`,
  );
  return multiProvider.getChainName(chainNameOrId);
}

/**
 * The chains the transactions of a transactions file are sent on, one per
 * transaction, without parsing the transactions.
 */
export function getTransactionChains(
  transactionsFilepath: string,
  multiProvider: ChainNameResolver,
): ChainName[] {
  return readTransactionsFile(transactionsFilepath).map((entry, index) =>
    getEntryChain(entry, index, multiProvider),
  );
}

const AltVmTransactionFileEntrySchema = z.strictObject({
  chain: z.string(),
  sender: z.string().optional(),
  annotation: z.string().optional(),
  transaction: z.record(z.string(), z.unknown()),
});

/**
 * An AltVM entry of a transactions file: a transaction with its metadata,
 * whose transaction, in the printable form the chain's file submitter
 * writes, the chain's signer reads when sending it.
 */
function parseAltVmTransactionFileEntry(
  entry: unknown,
  index: number,
  chain: ChainName,
  protocol: ProtocolType,
): TransactionWithMetadata {
  assert(
    isRecord(entry) && 'chain' in entry && 'transaction' in entry,
    `Transaction ${index + 1} on ${chain} (${protocol}) is not a {chain, sender, annotation, transaction} entry. Regenerate the transactions file with a file submitter`,
  );
  const { sender, annotation, transaction } =
    AltVmTransactionFileEntrySchema.parse(entry);
  assert(
    isNullish(sender) || isValidAddress(sender, protocol),
    `Transaction ${index + 1} on ${chain} has the sender ${sender}, which is not a valid ${protocol} address`,
  );
  return { chain, sender, annotation, transaction };
}

/**
 * Reads the transactions of a transactions file. On EVM chains an entry is a
 * raw transaction or a transaction with its metadata; on AltVM chains it must
 * be a transaction with its metadata.
 */
export function getTransactions(
  transactionsFilepath: string,
  multiProvider: TransactionFileChainResolver,
): ProtocolTransactionWithMetadata<ProtocolType>[] {
  const FileTransactionSchema = z.custom<
    AnnotatedEV5Transaction & { chainId: number }
  >(
    isAnnotatedEvmTransaction,
    'Transactions file contains an invalid EVM transaction',
  );
  const evmEntrySchema = transactionFileEntrySchema(
    FileTransactionSchema,
    multiProvider,
  );

  const transactions: ProtocolTransactionWithMetadata<ProtocolType>[] = [];
  for (const [index, entry] of readTransactionsFile(
    transactionsFilepath,
  ).entries()) {
    const chain = getEntryChain(entry, index, multiProvider);
    const protocol = multiProvider.getProtocol(chain);
    transactions.push(
      isEVMLike(protocol)
        ? evmEntrySchema.parse(entry)
        : parseAltVmTransactionFileEntry(entry, index, chain, protocol),
    );
  }
  return transactions;
}

function isAnnotatedEvmTransaction(
  value: unknown,
): value is AnnotatedEV5Transaction & { chainId: number } {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  // A raw transaction never nests one; such an entry is a malformed envelope.
  if ('transaction' in value) return false;
  if (!('chainId' in value) || typeof value.chainId !== 'number') return false;
  if ('from' in value && value.from != null && typeof value.from !== 'string')
    return false;
  if ('to' in value && value.to != null && typeof value.to !== 'string')
    return false;
  if ('data' in value && value.data != null && typeof value.data !== 'string')
    return false;
  return true;
}
