import { type EncodeObject } from '@cosmjs/proto-signing';
import { AccountRole, address } from '@solana/kit';
import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { Wallet } from 'ethers';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import sinon from 'sinon';

import { COSMOS_MODULE_MESSAGE_REGISTRY } from '@hyperlane-xyz/cosmos-sdk';
import { loadProtocolProviders } from '@hyperlane-xyz/deploy-sdk';
import { AltVMFileSubmitter } from '@hyperlane-xyz/deploy-sdk/AltVMFileSubmitter';
import { type AltVM } from '@hyperlane-xyz/provider-sdk';
import {
  type AnnotatedTx,
  type TransactionWithMetadata,
  type TxReceipt,
} from '@hyperlane-xyz/provider-sdk/module';
import { PartialRegistry } from '@hyperlane-xyz/registry';
import {
  type ParsedPrintableSvmTransaction,
  SealevelSigner as SvmSigner,
} from '@hyperlane-xyz/sealevel-sdk';
import {
  type ChainMap,
  type ChainMetadata,
  MultiProtocolProvider,
  MultiProvider,
  RoutingSenderSubmissionError,
  TxSubmitterType,
  testChainMetadata,
  testCosmosChain,
  testSealevelChain,
} from '@hyperlane-xyz/sdk';
import { ProtocolType, assert, rootLogger } from '@hyperlane-xyz/utils';

import { submitTransactions } from '../commands/submit.js';
import { type WriteCommandContext } from '../context/types.js';
import { CustomTxSubmitterType } from '../submitters/types.js';
import { readYamlOrJson, writeYamlOrJson } from '../utils/files.js';

import { getTransactionChains, getTransactions } from './submit.js';

chai.use(chaiAsPromised);

const SVM_CHAIN = testSealevelChain.name;
const COSMOS_CHAIN = 'testcosmosnative';
const COSMOS_CHAIN_2 = 'testcosmosnative2';
const RADIX_CHAIN = 'testradix';
const STARKNET_CHAIN = 'teststarknet';
const ALEO_CHAIN = 'testaleo';
const UNSUPPORTED_CHAIN = testCosmosChain.name;

// Deterministic test-only keys.
const SVM_KEY =
  '0x0000000000000000000000000000000000000000000000000000000000000001';
const OTHER_SVM_OWNER = 'zUeFx6cfxedG2JnFtMKkTXnxgPa5M44tyaF9RrPunCp';
const SVM_PROGRAM = '2gqSMt66ZABt82TTQgrdxf7tJ4eQpLuYj6N29ieBQrH2';
const SVM_TOKEN_PDA = '11111111111111111111111111111112';
const COSMOS_OWNER = 'hyp1jq304cthpx0lwhpqzrdjrcza559ukyy3sc4dw5';
const COSMOS_NEW_OWNER = 'hyp1x2ehm4jpvqvdvxzn9zwqcqzl8xwfwd5gwm8y6k';
const COSMOS_TOKEN =
  '0x726f757465725f61707000000000000000000000000000010000000000000000';
const EVM_ADDRESS = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const STARKNET_CONTRACT =
  '0x0444444444444444444444444444444444444444444444444444444444444444';
const RADIX_NETWORK_ID = 1;
const chainMetadata: ChainMap<ChainMetadata> = {
  test1: testChainMetadata.test1,
  [SVM_CHAIN]: testSealevelChain,
  [UNSUPPORTED_CHAIN]: testCosmosChain,
  [COSMOS_CHAIN_2]: {
    name: COSMOS_CHAIN_2,
    protocol: ProtocolType.CosmosNative,
    chainId: 'hyperlane-local-2',
    domainId: 75898673,
    bech32Prefix: 'hyp',
    slip44: 118,
    restUrls: [{ http: 'http://127.0.0.1:1318' }],
    grpcUrls: [{ http: 'http://127.0.0.1:9091' }],
    rpcUrls: [{ http: 'http://127.0.0.1:26658' }],
    gasPrice: { amount: '0.2', denom: 'uhyp' },
    nativeToken: { name: 'TEST', symbol: 'TEST', decimals: 6, denom: 'uhyp' },
  },
  [COSMOS_CHAIN]: {
    name: COSMOS_CHAIN,
    protocol: ProtocolType.CosmosNative,
    chainId: 'hyperlane-local',
    domainId: 75898670,
    bech32Prefix: 'hyp',
    slip44: 118,
    restUrls: [{ http: 'http://127.0.0.1:1317' }],
    grpcUrls: [{ http: 'http://127.0.0.1:9090' }],
    rpcUrls: [{ http: 'http://127.0.0.1:26657' }],
    gasPrice: { amount: '0.2', denom: 'uhyp' },
    nativeToken: { name: 'TEST', symbol: 'TEST', decimals: 6, denom: 'uhyp' },
  },
  [RADIX_CHAIN]: {
    name: RADIX_CHAIN,
    protocol: ProtocolType.Radix,
    chainId: RADIX_NETWORK_ID,
    domainId: 75898671,
    rpcUrls: [{ http: 'http://127.0.0.1:3333' }],
  },
  [STARKNET_CHAIN]: {
    name: STARKNET_CHAIN,
    protocol: ProtocolType.Starknet,
    chainId: '0x534e5f5345504f4c4941',
    domainId: 5854809,
    rpcUrls: [{ http: 'http://127.0.0.1:5050' }],
  },
  [ALEO_CHAIN]: {
    name: ALEO_CHAIN,
    protocol: ProtocolType.Aleo,
    chainId: 1,
    domainId: 75898672,
    rpcUrls: [{ http: 'http://127.0.0.1:3030' }],
  },
};

/** A Cosmos warp token owner transfer, as the Cosmos warp writer builds it. */
function cosmosOwnerTx(): EncodeObject {
  const { MsgSetToken } = COSMOS_MODULE_MESSAGE_REGISTRY;
  return {
    typeUrl: MsgSetToken.proto.type,
    value: MsgSetToken.proto.converter.create({
      owner: COSMOS_OWNER,
      token_id: COSMOS_TOKEN,
      new_owner: COSMOS_NEW_OWNER,
      renounce_ownership: false,
    }),
  };
}

function ownerInstructionTx(owner: string) {
  return {
    feePayer: address(owner),
    instructions: [
      {
        programAddress: address(SVM_PROGRAM),
        accounts: [
          { address: address(SVM_TOKEN_PDA), role: AccountRole.WRITABLE },
          { address: address(owner), role: AccountRole.READONLY_SIGNER },
        ],
        data: new Uint8Array([7]),
      },
    ],
  };
}

describe('AltVM transactions files', () => {
  let directory: string;
  let multiProvider: MultiProvider;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'hyperlane-submit-altvm-'));
    multiProvider = new MultiProvider(chainMetadata);
  });

  afterEach(() => {
    sinon.restore();
    rmSync(directory, { recursive: true, force: true });
  });

  function writeFile(entries: unknown[]): string {
    const filepath = join(directory, `transactions-${Date.now()}.json`);
    writeYamlOrJson(filepath, entries, 'json');
    return filepath;
  }

  it('resolves the chain of every entry without parsing its transaction', () => {
    const filepath = writeFile([
      { chainId: Number(testChainMetadata.test1.chainId), to: '0x01' },
      { chain: SVM_CHAIN, transaction: { not: 'parsed' } },
      { chain: COSMOS_CHAIN, sender: COSMOS_OWNER, transaction: {} },
    ]);

    expect(getTransactionChains(filepath, multiProvider)).to.deep.equal([
      'test1',
      SVM_CHAIN,
      COSMOS_CHAIN,
    ]);
  });

  interface FileRejectionCase {
    name: string;
    entries: () => unknown[];
    error: string;
  }

  const fileRejectionCases: FileRejectionCase[] = [
    {
      name: 'a sender that is not an address of the chain protocol',
      entries: () => [
        {
          chain: COSMOS_CHAIN,
          sender: EVM_ADDRESS,
          transaction: cosmosOwnerTx(),
        },
      ],
      error: `Transaction 1 on ${COSMOS_CHAIN} has the sender ${EVM_ADDRESS}, which is not a valid ${ProtocolType.CosmosNative} address`,
    },
    {
      name: 'a raw transaction on an AltVM chain',
      entries: () => [
        { chainId: testSealevelChain.chainId, transaction_base58: 'abc' },
      ],
      error: `Transaction 1 on ${SVM_CHAIN} (${ProtocolType.Sealevel}) is not a {chain, sender, annotation, transaction} entry. Regenerate the transactions file with a file submitter`,
    },
  ];

  for (const c of fileRejectionCases) {
    it(`rejects ${c.name}`, () => {
      const filepath = writeFile(c.entries());

      expect(() => getTransactions(filepath, multiProvider)).to.throw(c.error);
    });
  }
});

describe('submitTransactions on AltVM chains', () => {
  let directory: string;
  let receiptsDir: string;
  let svmSigner: SvmSigner;
  let cosmosBatches: unknown[][];
  let cosmosFailure: Error | undefined;
  let context: WriteCommandContext;
  let sendSvm: sinon.SinonStub;

  before(async () => {
    await loadProtocolProviders(
      new Set([
        ProtocolType.Sealevel,
        ProtocolType.CosmosNative,
        ProtocolType.Radix,
        ProtocolType.Starknet,
      ]),
    );
  });

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'hyperlane-submit-altvm-'));
    receiptsDir = join(directory, 'receipts');
    svmSigner = await SvmSigner.connectWithSigner(testSealevelChain, SVM_KEY);
    sendSvm = sinon
      .stub(svmSigner, 'sendAndConfirmTransaction')
      .callsFake(async () => ({ signature: `svm-${sendSvm.callCount}` }));
    cosmosBatches = [];
    cosmosFailure = undefined;
    const cosmosSigner = {
      getSignerAddress: () => COSMOS_OWNER,
      supportsTransactionBatching: () => true,
      sendAndConfirmBatchTransactions: async (transactions: unknown[]) => {
        if (cosmosFailure) throw cosmosFailure;
        cosmosBatches.push(transactions);
        return { transactionHash: 'cosmos-batch' };
      },
    };
    context = {
      altVmSigners: {
        [SVM_CHAIN]: svmSigner,
        // CAST: test double implementing only the batching signer methods
        // the jsonRpc submitter calls.
        [COSMOS_CHAIN]: cosmosSigner as unknown as AltVM.ISigner<
          AnnotatedTx,
          TxReceipt
        >,
        // CAST: the same test double.
        [COSMOS_CHAIN_2]: cosmosSigner as unknown as AltVM.ISigner<
          AnnotatedTx,
          TxReceipt
        >,
      },
      altVmProviders: {},
      chainMetadata,
      key: {},
      multiProtocolProvider: new MultiProtocolProvider(chainMetadata),
      multiProvider: new MultiProvider(chainMetadata),
      registry: new PartialRegistry({ chainMetadata }),
      signer: Wallet.createRandom(),
      skipConfirmation: true,
      supportedProtocols: [ProtocolType.Sealevel, ProtocolType.CosmosNative],
    };
  });

  afterEach(() => {
    sinon.restore();
    rmSync(directory, { recursive: true, force: true });
  });

  async function printableSvmTx(
    owner: string,
  ): Promise<ParsedPrintableSvmTransaction> {
    return JSON.parse(
      JSON.stringify(
        await svmSigner.transactionToPrintableJson(ownerInstructionTx(owner)),
      ),
    );
  }

  function svmTx(
    sender: string | undefined,
    transaction: ParsedPrintableSvmTransaction,
  ): TransactionWithMetadata {
    return {
      chain: SVM_CHAIN,
      sender,
      transaction,
    };
  }

  function writeStrategy(submitter: Record<string, unknown>): string {
    const strategyPath = join(directory, 'strategy.yaml');
    writeYamlOrJson(strategyPath, { [SVM_CHAIN]: { submitter } });
    return strategyPath;
  }

  it('routes each sender of an exported file to its child, which re-exports it byte for byte', async () => {
    const owner = svmSigner.getSignerAddress();
    const exportedFile = join(directory, 'exported.json');
    const ownerFile = join(directory, 'owner.json');
    const fallbackFile = join(directory, 'fallback.json');
    await new AltVMFileSubmitter(svmSigner, {
      type: 'file',
      chain: SVM_CHAIN,
      filepath: exportedFile,
    }).submit(
      {
        chain: SVM_CHAIN,
        sender: OTHER_SVM_OWNER,
        annotation: 'other owner update',
        transaction: ownerInstructionTx(OTHER_SVM_OWNER),
      },
      {
        chain: SVM_CHAIN,
        sender: owner,
        annotation: 'owner update',
        transaction: ownerInstructionTx(owner),
      },
    );
    const [otherEntry, ownerEntry] = readYamlOrJson<unknown[]>(exportedFile);
    const strategyPath = writeStrategy({
      type: TxSubmitterType.ROUTING_SENDER,
      chain: SVM_CHAIN,
      submitters: {
        [owner]: {
          type: CustomTxSubmitterType.FILE,
          chain: SVM_CHAIN,
          filepath: ownerFile,
        },
      },
      fallbackSubmitter: {
        type: CustomTxSubmitterType.FILE,
        chain: SVM_CHAIN,
        filepath: fallbackFile,
      },
    });

    await submitTransactions({
      context,
      transactions: getTransactions(exportedFile, context.multiProvider),
      strategyPath,
      receiptsFilepath: receiptsDir,
    });

    expect(sendSvm.called).to.equal(false);
    const entries = (path: string) =>
      readYamlOrJson<unknown[]>(path).map((entry) => JSON.stringify(entry));
    expect(entries(ownerFile)).to.deep.equal([JSON.stringify(ownerEntry)]);
    expect(entries(fallbackFile)).to.deep.equal([JSON.stringify(otherEntry)]);
  });

  /** The messages logged while `run` runs. */
  async function loggedDuring(run: () => Promise<unknown>): Promise<string[]> {
    const info = sinon.stub(rootLogger, 'info');
    try {
      await run().catch(() => undefined);
    } finally {
      info.restore();
    }
    return info.getCalls().map(({ args }) => args.map(String).join(' '));
  }

  function cosmosTx(chain: string): TransactionWithMetadata {
    return { chain, sender: COSMOS_OWNER, transaction: cosmosOwnerTx() };
  }

  it('sends a transaction without a sender with the chain signer', async () => {
    await submitTransactions({
      context,
      transactions: [
        {
          chain: COSMOS_CHAIN,
          sender: undefined,
          transaction: cosmosOwnerTx(),
        },
      ],
      receiptsFilepath: receiptsDir,
    });

    expect(cosmosBatches).to.deep.equal([[cosmosOwnerTx()]]);
  });

  it('routes a Starknet sender padded differently from its routingSender key to that child', async () => {
    const signerAddress = `0x${'4'.repeat(63)}`;
    const paddedSender = `0x0${'4'.repeat(63)}`;
    const invoke = {
      kind: 'invoke',
      contractAddress: STARKNET_CONTRACT,
      entrypoint: 'set',
      calldata: [],
    };
    const sent: unknown[][] = [];
    const signer = {
      getSignerAddress: () => signerAddress,
      supportsTransactionBatching: () => true,
      sendAndConfirmBatchTransactions: async (transactions: unknown[]) => {
        sent.push(transactions);
        return { transactionHash: 'batch' };
      },
    };
    // CAST: test double implementing only the signer methods the jsonRpc
    // submitter calls.
    context.altVmSigners[STARKNET_CHAIN] = signer as unknown as AltVM.ISigner<
      AnnotatedTx,
      TxReceipt
    >;
    const fallbackFile = join(directory, 'fallback.json');
    const strategyPath = join(directory, 'strategy.yaml');
    writeYamlOrJson(strategyPath, {
      [STARKNET_CHAIN]: {
        submitter: {
          type: TxSubmitterType.ROUTING_SENDER,
          chain: STARKNET_CHAIN,
          submitters: {
            [signerAddress]: {
              type: TxSubmitterType.JSON_RPC,
              chain: STARKNET_CHAIN,
            },
          },
          fallbackSubmitter: {
            type: CustomTxSubmitterType.FILE,
            chain: STARKNET_CHAIN,
            filepath: fallbackFile,
          },
        },
      },
    });

    await submitTransactions({
      context,
      transactions: [
        { chain: STARKNET_CHAIN, sender: paddedSender, transaction: invoke },
      ],
      strategyPath,
      receiptsFilepath: receiptsDir,
    });

    expect(sent).to.deep.equal([[invoke]]);
    expect(existsSync(fallbackFile)).to.equal(false);
  });

  it('logs that the progress of a failed AltVM jsonRpc submitter is unknown and writes no results', async () => {
    const failure = new Error('broadcast failed');
    cosmosFailure = failure;
    let error: unknown;

    const logs = await loggedDuring(async () => {
      error = await submitTransactions({
        context,
        transactions: [cosmosTx(COSMOS_CHAIN)],
        receiptsFilepath: receiptsDir,
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
    });

    expect(error).to.equal(failure);
    expect(logs).to.include(
      `Transactions sent by an AltVM jsonRPC submitter before it failed are not reported, so some may have been sent: check ${COSMOS_CHAIN} before submitting again.`,
    );
    expect(existsSync(receiptsDir)).to.equal(false);
  });

  it('logs the routingSender results completed before a failure and writes no results', async () => {
    const owner = svmSigner.getSignerAddress();
    const failure = new Error('broadcast failed');
    sendSvm.onSecondCall().rejects(failure);
    const strategyPath = writeStrategy({
      type: TxSubmitterType.ROUTING_SENDER,
      chain: SVM_CHAIN,
      submitters: {
        [owner]: { type: TxSubmitterType.JSON_RPC, chain: SVM_CHAIN },
      },
      fallbackSubmitter: { type: TxSubmitterType.JSON_RPC, chain: SVM_CHAIN },
    });
    let error: unknown;

    const logs = await loggedDuring(async () => {
      error = await submitTransactions({
        context,
        transactions: [
          svmTx(owner, await printableSvmTx(owner)),
          svmTx(undefined, await printableSvmTx(owner)),
        ],
        strategyPath,
        receiptsFilepath: receiptsDir,
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
    });

    assert(
      error instanceof RoutingSenderSubmissionError,
      'Expected the routingSender error to be rethrown',
    );
    expect(error.cause).to.equal(failure);
    expect(logs).to.include(
      `Results of the routingSender buckets completed on ${SVM_CHAIN} before the failure: [svm-1]. The ${TxSubmitterType.JSON_RPC} submitter of the fallback failed with 1 transaction(s). Transactions sent by an AltVM ${TxSubmitterType.JSON_RPC} submitter before it failed are not reported, so some may have been sent: check ${SVM_CHAIN} before submitting again.`,
    );
    expect(existsSync(receiptsDir)).to.equal(false);
  });

  interface UpFrontRejectionCase {
    name: string;
    /** The strategy submitter of each chain, if any. */
    strategy?: () => Record<string, unknown>;
    transactions: () => Promise<TransactionWithMetadata[]>;
    /** Changes to the context, such as a missing signer. */
    setup?: () => void;
    error: () => string;
  }

  const svmOwner = () => svmSigner.getSignerAddress();

  // Every case has a transaction that could be sent on a first chain, so a
  // rejection proves nothing is sent before every chain is checked.
  const upFrontRejectionCases: UpFrontRejectionCase[] = [
    {
      name: 'a chain whose submitter cannot send on it',
      strategy: () => ({
        [COSMOS_CHAIN_2]: {
          submitter: {
            type: TxSubmitterType.GNOSIS_SAFE,
            chain: COSMOS_CHAIN_2,
            safeAddress: EVM_ADDRESS,
          },
        },
      }),
      transactions: async () => [
        cosmosTx(COSMOS_CHAIN),
        cosmosTx(COSMOS_CHAIN_2),
      ],
      error: () =>
        `No submitter factory registered for protocol ${ProtocolType.CosmosNative} and type ${TxSubmitterType.GNOSIS_SAFE}`,
    },
    {
      name: 'a chain of an unsupported protocol',
      transactions: async () => [
        svmTx(svmOwner(), await printableSvmTx(svmOwner())),
        { chain: UNSUPPORTED_CHAIN, sender: undefined, transaction: {} },
      ],
      error: () =>
        `Submitting transactions is not supported on ${UNSUPPORTED_CHAIN} (${ProtocolType.Cosmos})`,
    },
    {
      name: 'an AltVM chain without a signer',
      setup: () => {
        context.altVmSigners = { [SVM_CHAIN]: svmSigner };
      },
      transactions: async () => [
        svmTx(svmOwner(), await printableSvmTx(svmOwner())),
        { chain: COSMOS_CHAIN, sender: COSMOS_OWNER, transaction: {} },
      ],
      error: () =>
        `Missing a ${ProtocolType.CosmosNative} signer for ${COSMOS_CHAIN}: pass --key.${ProtocolType.CosmosNative} or a jsonRpc submitter with a privateKey or signerUrl`,
    },
  ];

  for (const c of upFrontRejectionCases) {
    it(`rejects ${c.name} before sending on any chain`, async () => {
      c.setup?.();
      let strategyPath: string | undefined;
      if (c.strategy) {
        strategyPath = join(directory, 'strategy.yaml');
        writeYamlOrJson(strategyPath, c.strategy());
      }

      await expect(
        submitTransactions({
          context,
          transactions: await c.transactions(),
          strategyPath,
          receiptsFilepath: receiptsDir,
        }),
      ).to.be.rejectedWith(c.error());

      expect(sendSvm.called).to.equal(false);
      expect(cosmosBatches).to.deep.equal([]);
      expect(existsSync(receiptsDir)).to.equal(false);
    });
  }

  it('fails when sending a Sealevel transaction through an impersonatedAccount routingSender child, after the buckets before it', async () => {
    const fallbackFile = join(directory, 'fallback.json');
    const strategyPath = writeStrategy({
      type: TxSubmitterType.ROUTING_SENDER,
      chain: SVM_CHAIN,
      submitters: {
        [OTHER_SVM_OWNER]: {
          type: TxSubmitterType.IMPERSONATED_ACCOUNT,
          chain: SVM_CHAIN,
          userAddress: OTHER_SVM_OWNER,
        },
      },
      fallbackSubmitter: {
        type: CustomTxSubmitterType.FILE,
        chain: SVM_CHAIN,
        filepath: fallbackFile,
      },
    });

    const error = await submitTransactions({
      context,
      transactions: [
        svmTx(svmOwner(), await printableSvmTx(svmOwner())),
        svmTx(OTHER_SVM_OWNER, await printableSvmTx(OTHER_SVM_OWNER)),
      ],
      strategyPath,
      receiptsFilepath: receiptsDir,
    }).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    assert(
      error instanceof RoutingSenderSubmissionError,
      'Expected the routingSender error to be rethrown',
    );
    expect(error.failedBucket).to.deep.equal({
      kind: 'sender',
      sender: OTHER_SVM_OWNER,
      submitterType: TxSubmitterType.IMPERSONATED_ACCOUNT,
      transactionCount: 1,
    });
    assert(
      error.cause instanceof Error,
      'Expected the signer error as the cause of the routingSender error',
    );
    expect(error.cause.message).to.include(
      `Cannot send the transaction on ${SVM_CHAIN}: it requires the signature of ${OTHER_SVM_OWNER}, but the signer is `,
    );
    expect(sendSvm.called).to.equal(false);
    // The fallback bucket was submitted before the failing one.
    expect(
      readYamlOrJson<Array<{ sender?: string }>>(fallbackFile).map(
        ({ sender }) => sender,
      ),
    ).to.deep.equal([svmOwner()]);
    expect(existsSync(receiptsDir)).to.equal(false);
  });
});
