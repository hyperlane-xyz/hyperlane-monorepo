import { hasProtocol } from '@hyperlane-xyz/provider-sdk';
import {
  type ChainName,
  type ProtocolTransactionWithMetadata,
  type SubmissionStrategy,
  SubmissionStrategySchema,
  type TxSubmitterBuilder,
} from '@hyperlane-xyz/sdk';
import {
  type ProtocolType,
  assert,
  isEVMLike,
  isNullish,
} from '@hyperlane-xyz/utils';

import { getTransactions, runExternalSubmit } from '../config/submit.js';
import { loadExternalEvmSigner } from '../context/externalSigner.js';
import {
  type CommandModuleWithWriteContext,
  type WriteCommandContext,
} from '../context/types.js';
import {
  assertSubmitterStrategySigners,
  getSubmitterByStrategy,
} from '../deploy/warp.js';
import { logBlue, logGray, logRed } from '../logger.js';
import {
  type SafeTxBuilderPayload,
  submitBatch,
  writeCombinedBundles,
  writeReceipts,
} from '../submitters/results.js';
import { isFile, readYamlOrJson } from '../utils/files.js';

import {
  outputFileCommandOption,
  strategyCommandOption,
  transactionsCommandOption,
} from './options.js';

/**
 * Submit command
 */
export const submitCommand: CommandModuleWithWriteContext<{
  transactions: string;
  strategy?: string;
  signerConfig?: string;
  receipts: string;
}> = {
  command: 'submit',
  describe: 'Submit transactions',
  builder: {
    transactions: transactionsCommandOption,
    strategy: strategyCommandOption,
    'signer-config': {
      type: 'string',
      description:
        'Path to a private external signer JSON config. Submits directly on EVM chains; cannot be combined with --strategy. Each transaction must estimate independently against current state; split dependent sequences into separate runs',
    },
    receipts: outputFileCommandOption(
      './generated/transactions/receipts',
      false,
      'Output directory for transaction receipts',
    ),
  },
  handler: async ({
    context,
    transactions: transactionsPath,
    strategy: strategyPath,
    signerConfig: signerConfigPath,
    receipts: receiptsFilepath,
  }) => {
    logGray(`Hyperlane Submit`);
    logGray(`----------------`);

    // Defensive check: if receiptsFilepath exists and is a file, fail with clear error
    if (isFile(receiptsFilepath)) {
      logRed(
        `❌ Error: receipts path '${receiptsFilepath}' exists but is a file. Expected a directory.`,
      );
      process.exit(1);
    }

    assert(
      !(strategyPath && signerConfigPath),
      '--strategy cannot be combined with --signer-config',
    );
    const transactions = getTransactions(
      transactionsPath,
      context.multiProvider,
    );

    if (signerConfigPath) {
      const signer = await loadExternalEvmSigner(signerConfigPath);
      await runExternalSubmit({
        context,
        signer,
        transactions,
        receiptsFilepath,
      });
      logBlue('✅ External signer submission complete');
      process.exit(0);
    }

    await submitTransactions({
      context,
      transactions,
      strategyPath,
      receiptsFilepath,
    });

    process.exit(0);
  },
};

/**
 * Submits the transactions of a transactions file chain by chain, once every
 * chain has been checked to be submittable (see assertChainsSubmittable), and
 * writes the Safe TX Builder payloads of every chain as one bundle per Safe,
 * also when a chain fails.
 */
export async function submitTransactions({
  context,
  transactions,
  strategyPath,
  receiptsFilepath,
}: {
  context: WriteCommandContext;
  transactions: ProtocolTransactionWithMetadata<ProtocolType>[];
  strategyPath?: string;
  receiptsFilepath: string;
}): Promise<void> {
  const chainTransactions = groupTransactionsByChain(transactions);
  await assertChainsSubmittable({
    context,
    chains: [...chainTransactions.keys()],
    strategyPath,
  });

  // Every submitter is built before the first one sends, so a submitter that
  // cannot be built fails before anything is sent.
  const submissions: Array<{
    chain: ChainName;
    transactions: ProtocolTransactionWithMetadata<ProtocolType>[];
    submitter: TxSubmitterBuilder<ProtocolType>;
  }> = [];
  for (const [chain, transactions] of chainTransactions) {
    const { submitter } = await getSubmitterByStrategy<ProtocolType>({
      chain,
      context,
      strategyUrl: strategyPath,
    });
    submissions.push({ chain, transactions, submitter });
  }

  const safePayloads: SafeTxBuilderPayload[] = [];
  try {
    for (const { chain, transactions, submitter } of submissions) {
      const { safePayloads: chainPayloads, receipts } = await submitBatch({
        multiProvider: context.multiProvider,
        chain,
        submitter,
        transactions,
      });
      safePayloads.push(...chainPayloads);
      if (!isNullish(receipts)) {
        writeReceipts({
          receiptsDir: receiptsFilepath,
          chain,
          protocol: context.multiProvider.getProtocol(chain),
          label: submitter.txSubmitterType,
          receipts,
        });
      }
      logBlue(`✅ Submission complete for chain ${chain}`);
    }
  } finally {
    writeCombinedBundles(receiptsFilepath, safePayloads);
  }
}

/**
 * Groups the transactions of a transactions file by chain, in the order each
 * chain first appears, keeping their order within a chain.
 */
function groupTransactionsByChain(
  transactions: ProtocolTransactionWithMetadata<ProtocolType>[],
): Map<ChainName, ProtocolTransactionWithMetadata<ProtocolType>[]> {
  const byChain = new Map<
    ChainName,
    ProtocolTransactionWithMetadata<ProtocolType>[]
  >();
  for (const transaction of transactions) {
    const chainTransactions = byChain.get(transaction.chain) ?? [];
    chainTransactions.push(transaction);
    byChain.set(transaction.chain, chainTransactions);
  }
  return byChain;
}

/**
 * Checks, before anything is sent, that every chain can be submitted on: an
 * AltVM chain must be of a supported protocol and have a signer, and the
 * signers of each chain's submitter must be available (see
 * assertSubmitterStrategySigners). An AltVM chain whose strategy submitter is
 * not a jsonRpc one gets its signer from --key.<protocol>. Whether a
 * transaction can be sent by the submitter it reaches is checked by that
 * submitter and the chain's signer when sending it.
 */
async function assertChainsSubmittable({
  context,
  chains,
  strategyPath,
}: {
  context: WriteCommandContext;
  chains: ChainName[];
  strategyPath?: string;
}): Promise<void> {
  for (const chain of chains) {
    const protocol = context.multiProvider.getProtocol(chain);
    if (!isEVMLike(protocol)) {
      assert(
        hasProtocol(protocol),
        `Submitting transactions is not supported on ${chain} (${protocol})`,
      );
      assert(
        context.altVmSigners[chain],
        `Missing a ${protocol} signer for ${chain}: pass --key.${protocol} or a jsonRpc submitter with a privateKey or signerUrl`,
      );
    }
    await assertSubmitterStrategySigners({
      chain,
      context,
      strategyUrl: strategyPath,
    });
  }
}

/**
 * Retrieves a submission strategy from the provided filepath.
 * @param submissionStrategyFilepath a filepath to the submission strategy file
 * @returns a formatted submission strategy
 */
export function readSubmissionStrategy(
  submissionStrategyFilepath: string,
): SubmissionStrategy {
  const submissionStrategyFileContent = readYamlOrJson(
    submissionStrategyFilepath.trim(),
  );
  return SubmissionStrategySchema.parse(submissionStrategyFileContent);
}
