import { expect } from 'chai';
import { BigNumber, Wallet, providers } from 'ethers';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import sinon from 'sinon';

import { PartialRegistry } from '@hyperlane-xyz/registry';
import {
  EV5GnosisSafeTxBuilder,
  EV5JsonRpcSubmissionError,
  EV5JsonRpcTxSubmitter,
  type EV5TransactionWithMetadata,
  MultiProtocolProvider,
  MultiProvider,
  TxSubmitterType,
  testChainMetadata,
  testSealevelChain,
} from '@hyperlane-xyz/sdk';
import { ProtocolType, assert, rootLogger } from '@hyperlane-xyz/utils';

import { submitTransactions } from '../commands/submit.js';
import { type WriteCommandContext } from '../context/types.js';
import { EV5FileSubmitter } from '../submitters/EV5FileSubmitter.js';
import { readYamlOrJson, writeYamlOrJson } from '../utils/files.js';

import {
  getTransactions,
  prepareExternalSubmission,
  runExternalSubmit,
  validateExternalTransactions,
} from './submit.js';

describe('external submission', () => {
  const tempDirs: string[] = [];
  const signer = Wallet.createRandom();
  const tx = {
    chainId: Number(testChainMetadata.test1.chainId),
    from: signer.address,
    to: Wallet.createRandom().address,
    data: '0x12345678',
  };
  const txWithMetadata: EV5TransactionWithMetadata = {
    chain: 'test1',
    sender: undefined,
    transaction: tx,
  };

  let multiProvider: MultiProvider;
  let provider: providers.JsonRpcProvider;
  let getBalance: sinon.SinonStub;
  let getFeeData: sinon.SinonStub;
  let estimateGas: sinon.SinonStub;

  beforeEach(() => {
    provider = new providers.JsonRpcProvider('http://127.0.0.1:8545');
    multiProvider = MultiProvider.createTestMultiProvider({ provider });
    getFeeData = sinon.stub(provider, 'getFeeData').resolves({
      gasPrice: BigNumber.from(2),
      maxFeePerGas: BigNumber.from(3),
      maxPriorityFeePerGas: BigNumber.from(1),
      lastBaseFeePerGas: BigNumber.from(1),
    });
    getBalance = sinon
      .stub(provider, 'getBalance')
      .resolves(BigNumber.from(1_000_000));
    estimateGas = sinon
      .stub(multiProvider, 'estimateGas')
      .resolves(BigNumber.from(21_000));
  });

  afterEach(() => {
    sinon.restore();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true });
  });

  describe('prepareExternalSubmission', () => {
    it('preflights an EVM transaction with EIP-1559 fees', async () => {
      const plans = await prepareExternalSubmission({
        context: { multiProvider },
        signer,
        transactions: [txWithMetadata],
      });

      expect(plans).to.have.length(1);
      expect(plans[0].chain).to.equal('test1');
      expect(plans[0].requiredBalance.eq(63_000)).to.equal(true);
    });

    it('budgets the declared gas limit and fee cap', async () => {
      const plans = await prepareExternalSubmission({
        context: { multiProvider },
        signer,
        transactions: [
          {
            chain: 'test1',
            sender: undefined,
            transaction: {
              ...tx,
              gasLimit: BigNumber.from(30_000),
              maxFeePerGas: BigNumber.from(5),
            },
          },
        ],
      });

      expect(plans[0].requiredBalance.eq(150_000)).to.equal(true);
    });

    it('validates the complete input before making RPC requests', async () => {
      let error: Error | undefined;
      try {
        await prepareExternalSubmission({
          context: { multiProvider },
          signer,
          transactions: [
            txWithMetadata,
            {
              chain: 'test1',
              sender: undefined,
              transaction: { ...tx, from: Wallet.createRandom().address },
            },
          ],
        });
      } catch (caught) {
        error = caught instanceof Error ? caught : new Error(String(caught));
      }

      expect(error?.message).to.include('does not match external signer');
      expect(getFeeData.called).to.equal(false);
    });

    it('rejects non-Ethereum transactions', async () => {
      const nonEvmMultiProvider = new MultiProvider({
        ...testChainMetadata,
        [testSealevelChain.name]: testSealevelChain,
      });

      let error: Error | undefined;
      try {
        await prepareExternalSubmission({
          context: { multiProvider: nonEvmMultiProvider },
          signer,
          transactions: [
            {
              chain: testSealevelChain.name,
              sender: undefined,
              transaction: {
                ...tx,
                chainId: Number(testSealevelChain.chainId),
              },
            },
          ],
        });
      } catch (caught) {
        error = caught instanceof Error ? caught : new Error(String(caught));
      }

      expect(error?.message).to.include(
        'External EVM signers cannot submit transactions',
      );
    });

    it('rejects an insufficient signer balance', async () => {
      getBalance.resolves(BigNumber.from(1));

      let error: Error | undefined;
      try {
        await prepareExternalSubmission({
          context: { multiProvider },
          signer,
          transactions: [txWithMetadata],
        });
      } catch (caught) {
        error = caught instanceof Error ? caught : new Error(String(caught));
      }

      expect(error?.message).to.include('insufficient balance');
    });
  });

  describe('runExternalSubmit', () => {
    it('rejects transactions that do not estimate independently', async () => {
      estimateGas
        .onFirstCall()
        .resolves(BigNumber.from(21_000))
        .onSecondCall()
        .rejects(new Error('execution reverted'));
      const submit = sinon.stub(EV5JsonRpcTxSubmitter.prototype, 'submit');
      const receiptsPath = mkdtempSync(
        join(tmpdir(), 'hyperlane-external-receipts-'),
      );
      tempDirs.push(receiptsPath);

      let error: Error | undefined;
      try {
        await runExternalSubmit({
          context: { multiProvider, skipConfirmation: true },
          signer,
          transactions: [tx, tx],
          receiptsFilepath: receiptsPath,
        });
      } catch (caught) {
        error = caught instanceof Error ? caught : new Error(String(caught));
      }

      expect(error?.message).to.include(
        'Transaction 2 on test1 cannot be estimated independently',
      );
      expect(error?.message).to.include(
        'Split state-dependent transactions into separate submit runs',
      );
      expect(submit.called).to.equal(false);
    });

    it('validates the complete external batch before submission', async () => {
      const submit = sinon.stub(EV5JsonRpcTxSubmitter.prototype, 'submit');
      const receiptsPath = mkdtempSync(
        join(tmpdir(), 'hyperlane-external-receipts-'),
      );
      tempDirs.push(receiptsPath);

      let error: Error | undefined;
      try {
        await runExternalSubmit({
          context: { multiProvider, skipConfirmation: true },
          signer,
          transactions: [
            tx,
            {
              ...tx,
              maxFeePerGas: { _isBigNumber: true, _hex: '-0x01' },
            },
          ],
          receiptsFilepath: receiptsPath,
        });
      } catch (caught) {
        error = caught instanceof Error ? caught : new Error(String(caught));
      }

      expect(error?.message).to.include('Invalid');
      expect(submit.called).to.equal(false);
      expect(getFeeData.called).to.equal(false);
    });

    it('writes partial submission progress before rethrowing', async () => {
      // CAST: minimal ethers receipt fixture; serialization is the behavior under test.
      const receipt = {
        transactionHash: '0x01',
        status: 1,
      } as providers.TransactionReceipt;
      sinon
        .stub(EV5JsonRpcTxSubmitter.prototype, 'submit')
        .rejects(
          new EV5JsonRpcSubmissionError(
            'confirmation timeout',
            [{ transactionHash: '0x01', receipt }, { transactionHash: '0x02' }],
            new Error('confirmation timeout'),
          ),
        );
      const receiptsPath = mkdtempSync(
        join(tmpdir(), 'hyperlane-external-receipts-'),
      );
      tempDirs.push(receiptsPath);

      let error: Error | undefined;
      try {
        await runExternalSubmit({
          context: { multiProvider, skipConfirmation: true },
          signer,
          transactions: [tx],
          receiptsFilepath: receiptsPath,
        });
      } catch (caught) {
        error = caught instanceof Error ? caught : new Error(String(caught));
      }

      expect(error?.message).to.include('confirmation timeout');
      const files = readdirSync(receiptsPath);
      expect(files).to.have.length(1);
      expect(files[0]).to.include('jsonRpc-partial');
      expect(readYamlOrJson(join(receiptsPath, files[0]))).to.deep.equal([
        { transactionHash: '0x01', receipt },
        { transactionHash: '0x02' },
      ]);
    });
  });

  describe('validateExternalTransactions', () => {
    it('normalizes supported numeric and access-list fields', () => {
      const [validated] = validateExternalTransactions(
        [
          {
            ...tx,
            accessList: {
              [Wallet.createRandom().address]: [`0x${'00'.repeat(32)}`],
            },
            gasLimit: '0x5208',
            maxFeePerGas: '3',
            maxPriorityFeePerGas: 1,
            type: 2,
            value: '0',
          },
        ],
        multiProvider,
      );

      expect(BigNumber.isBigNumber(validated.transaction.gasLimit)).to.equal(
        true,
      );
      expect(validated.transaction.gasLimit?.toString()).to.equal('21000');
      expect(validated.transaction.accessList).to.have.length(1);
    });

    it('rejects unsupported transaction fields', () => {
      expect(() =>
        validateExternalTransactions(
          [{ ...tx, ccipReadEnabled: true }],
          multiProvider,
        ),
      ).to.throw('Unrecognized key');
    });

    it('rejects incompatible fee fields', () => {
      expect(() =>
        validateExternalTransactions(
          [{ ...tx, gasPrice: 1, maxFeePerGas: 2 }],
          multiProvider,
        ),
      ).to.throw('gasPrice cannot be combined');
    });

    it('rejects negative serialized values', () => {
      expect(() =>
        validateExternalTransactions(
          [{ ...tx, maxFeePerGas: '-1' }],
          multiProvider,
        ),
      ).to.throw('Invalid');
    });

    it('accepts raw transactions and transactions with metadata', () => {
      const sender = signer.address;
      const validated = validateExternalTransactions(
        [
          {
            chainId: tx.chainId,
            from: tx.from,
            to: tx.to,
            data: tx.data,
            annotation: 'raw',
          },
          {
            chain: 'test2',
            sender,
            annotation: 'with metadata',
            transaction: {
              chainId: Number(testChainMetadata.test2.chainId),
              from: tx.from,
              to: tx.to,
              data: tx.data,
              gasLimit: '0x5208',
            },
          },
        ],
        multiProvider,
      );

      expect(validated).to.have.length(2);
      expect(validated[0]).to.deep.equal({
        chain: 'test1',
        sender: undefined,
        annotation: 'raw',
        transaction: tx,
      });
      expect(validated[1].chain).to.equal('test2');
      expect(validated[1].sender).to.equal(sender);
      expect(validated[1].annotation).to.equal('with metadata');
      expect(validated[1].transaction.gasLimit?.toString()).to.equal('21000');
    });

    it('rejects unsupported transaction fields inside transactions with metadata', () => {
      expect(() =>
        validateExternalTransactions(
          [
            {
              chain: 'test1',
              transaction: {
                chainId: tx.chainId,
                from: tx.from,
                to: tx.to,
                data: tx.data,
                ccipReadEnabled: true,
              },
            },
          ],
          multiProvider,
        ),
      ).to.throw('Unrecognized key');
    });
  });

  describe('getTransactions', () => {
    const writeTransactionsFile = (content: unknown): string => {
      const dir = mkdtempSync(join(tmpdir(), 'hyperlane-submit-transactions-'));
      tempDirs.push(dir);
      const filepath = join(dir, 'transactions.json');
      writeFileSync(filepath, JSON.stringify(content));
      return filepath;
    };

    const rawTx = {
      chainId: tx.chainId,
      from: tx.from,
      to: tx.to,
      data: tx.data,
      annotation: 'raw transfer',
    };
    const test2Tx = {
      chainId: Number(testChainMetadata.test2.chainId),
      to: tx.to,
      data: '0xabcdef01',
    };
    const envelope = {
      chain: 'test2',
      sender: signer.address,
      annotation: 'enroll router',
      transaction: test2Tx,
    };

    it('reads a file of raw transactions', () => {
      const transactions = getTransactions(
        writeTransactionsFile([rawTx]),
        multiProvider,
      );

      expect(transactions).to.deep.equal([
        {
          chain: 'test1',
          sender: undefined,
          annotation: 'raw transfer',
          transaction: tx,
        },
      ]);
    });

    it('reads a file of transactions with metadata', () => {
      const transactions = getTransactions(
        writeTransactionsFile([envelope]),
        multiProvider,
      );

      expect(transactions).to.deep.equal([
        {
          chain: 'test2',
          sender: signer.address,
          annotation: 'enroll router',
          transaction: test2Tx,
        },
      ]);
    });

    it('reads a file mixing both formats', () => {
      const transactions = getTransactions(
        writeTransactionsFile([rawTx, envelope]),
        multiProvider,
      );

      expect(transactions.map(({ chain }) => chain)).to.deep.equal([
        'test1',
        'test2',
      ]);
      expect(transactions.map(({ sender }) => sender)).to.deep.equal([
        undefined,
        signer.address,
      ]);
      expect(transactions.map(({ transaction }) => transaction)).to.deep.equal([
        tx,
        test2Tx,
      ]);
    });

    it('reads back the transactions written by the file submitter', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'hyperlane-submit-transactions-'));
      tempDirs.push(dir);
      const filepath = join(dir, 'transactions.json');
      const transaction = {
        chainId: tx.chainId,
        from: tx.from,
        to: tx.to,
        data: tx.data,
        value: BigNumber.from(5),
      };
      await new EV5FileSubmitter({ chain: 'test1', filepath }).submit(
        { chain: 'test1', sender: undefined, transaction },
        {
          chain: 'test2',
          sender: signer.address,
          annotation: 'enroll router',
          transaction: test2Tx,
        },
      );

      const transactions = getTransactions(filepath, multiProvider);

      expect(transactions).to.have.length(2);
      expect(transactions[0].chain).to.equal('test1');
      expect(transactions[0].sender).to.equal(undefined);
      const { transaction: first } = transactions[0];
      expect(first).to.have.property('to', tx.to);
      assert('value' in first, 'Expected the EVM transaction to have a value');
      expect(BigNumber.from(first.value).toNumber()).to.equal(5);
      expect(transactions[1]).to.deep.equal({
        chain: 'test2',
        sender: signer.address,
        annotation: 'enroll router',
        transaction: test2Tx,
      });
    });

    it('rejects an entry that is neither format', () => {
      expect(() =>
        getTransactions(writeTransactionsFile([{ to: tx.to }]), multiProvider),
      ).to.throw(
        'Transaction 1 of the transactions file has neither a chain nor a chainId',
      );
    });

    it('rejects a raw transaction without a valid shape', () => {
      expect(() =>
        getTransactions(
          writeTransactionsFile([{ chainId: tx.chainId, to: 1 }]),
          multiProvider,
        ),
      ).to.throw('Transactions file contains an invalid EVM transaction');
    });

    it('reads a transaction with metadata that has no sender', () => {
      const transactions = getTransactions(
        writeTransactionsFile([{ chain: 'test2', transaction: test2Tx }]),
        multiProvider,
      );

      expect(transactions).to.deep.equal([
        {
          chain: 'test2',
          sender: undefined,
          annotation: undefined,
          transaction: test2Tx,
        },
      ]);
    });

    it('rejects a transaction with metadata with a misspelled key', () => {
      expect(() =>
        getTransactions(
          writeTransactionsFile([
            { chain: 'test2', sendr: signer.address, transaction: test2Tx },
          ]),
          multiProvider,
        ),
      ).to.throw('Unrecognized key');
    });

    it('rejects a transaction with metadata with an invalid sender', () => {
      expect(() =>
        getTransactions(
          writeTransactionsFile([
            { chain: 'test2', sender: 'not-an-address', transaction: test2Tx },
          ]),
          multiProvider,
        ),
      ).to.throw('Invalid EVM address');
    });

    it('rejects an entry that is both a raw transaction and a transaction with metadata', () => {
      expect(() =>
        getTransactions(
          writeTransactionsFile([
            {
              chainId: test2Tx.chainId,
              to: test2Tx.to,
              data: test2Tx.data,
              chain: 'test2',
              transaction: test2Tx,
            },
          ]),
          multiProvider,
        ),
      ).to.throw('Unrecognized keys: \\"chainId\\", \\"to\\", \\"data\\"');
    });
  });
});

describe('submitTransactions', () => {
  const CHAIN = 'test1';
  const OWNER_A = '0x7232Ad76d905ae9D8D00379359DDa744a7A21C46';
  const OWNER_B = '0x32e02dDB233958834fcB5E93b11E254F8D1EAd1b';
  const SAFE_A = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  const SAFE_B = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';
  const chainId = Number(testChainMetadata.test1.chainId);

  let directory: string;
  let receiptsDir: string;
  let context: WriteCommandContext;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'hyperlane-submit-'));
    receiptsDir = join(directory, 'receipts');
    const signer = Wallet.createRandom();
    const multiProvider = new MultiProvider(testChainMetadata);
    multiProvider.setSharedSigner(signer);
    context = {
      altVmSigners: {},
      altVmProviders: {},
      chainMetadata: testChainMetadata,
      key: {},
      multiProtocolProvider: new MultiProtocolProvider(testChainMetadata),
      multiProvider,
      registry: new PartialRegistry({ chainMetadata: testChainMetadata }),
      signer,
      skipConfirmation: true,
      supportedProtocols: [ProtocolType.Ethereum],
    };
    sinon
      .stub(EV5GnosisSafeTxBuilder, 'create')
      .callsFake(
        async (builderMultiProvider, props) =>
          new EV5GnosisSafeTxBuilder(
            builderMultiProvider,
            props,
            Object.create(null),
            Object.create(null),
          ),
      );
    sinon
      .stub(EV5GnosisSafeTxBuilder.prototype, 'submit')
      .callsFake(async function (
        this: EV5GnosisSafeTxBuilder,
        ...txs: EV5TransactionWithMetadata[]
      ) {
        return {
          version: this.props.version,
          chainId: String(chainId),
          meta: { createdFromSafeAddress: this.props.safeAddress },
          transactions: txs.map(({ transaction }) => ({
            data: transaction.data,
          })),
        };
      });
  });

  afterEach(() => {
    sinon.restore();
    rmSync(directory, { recursive: true, force: true });
  });

  function safeBuilder(safeAddress: string) {
    return {
      type: TxSubmitterType.GNOSIS_TX_BUILDER,
      safeAddress,
      version: '1.0',
    };
  }

  function tx(sender: string, data: string): EV5TransactionWithMetadata {
    return {
      chain: CHAIN,
      sender,
      transaction: { chainId, to: SAFE_B, data },
    };
  }

  function writtenFiles() {
    return readdirSync(receiptsDir)
      .sort()
      .map((file) => ({
        file: file.replace(/-\d+-receipts\.json$/, ''),
        content: readYamlOrJson(join(receiptsDir, file)),
      }));
  }

  async function submitWith(
    submitter: Record<string, unknown>,
    transactions: EV5TransactionWithMetadata[],
  ): Promise<void> {
    const strategyPath = join(directory, 'strategy.yaml');
    writeYamlOrJson(strategyPath, { [CHAIN]: { submitter } });
    await submitTransactions({
      context,
      transactions,
      strategyPath,
      receiptsFilepath: receiptsDir,
    });
  }

  it('writes the payloads of a routingSender submitter as one importable bundle per Safe', async () => {
    await submitWith(
      {
        type: TxSubmitterType.ROUTING_SENDER,
        submitters: {
          [OWNER_A]: safeBuilder(SAFE_A),
          [OWNER_B]: safeBuilder(SAFE_B),
        },
        fallbackSubmitter: safeBuilder(SAFE_A),
      },
      [tx(OWNER_A, '0xa1'), tx(OWNER_B, '0xb1'), tx(OWNER_A, '0xa2')],
    );

    expect(writtenFiles()).to.deep.equal([
      {
        file: `combined-chainId${chainId}-safe${SAFE_A.slice(0, 8)}`,
        content: {
          version: '1.0',
          chainId: String(chainId),
          meta: { createdFromSafeAddress: SAFE_A },
          transactions: [{ data: '0xa1' }, { data: '0xa2' }],
        },
      },
      {
        file: `combined-chainId${chainId}-safe${SAFE_B.slice(0, 8)}`,
        content: {
          version: '1.0',
          chainId: String(chainId),
          meta: { createdFromSafeAddress: SAFE_B },
          transactions: [{ data: '0xb1' }],
        },
      },
    ]);
  });

  it('writes the payload of a gnosisSafeTxBuilder submitter as the bundle of its Safe', async () => {
    await submitWith(safeBuilder(SAFE_A), [tx(OWNER_A, '0xa1')]);

    expect(writtenFiles()).to.deep.equal([
      {
        file: `combined-chainId${chainId}-safe${SAFE_A.slice(0, 8)}`,
        content: {
          version: '1.0',
          chainId: String(chainId),
          meta: { createdFromSafeAddress: SAFE_A },
          transactions: [{ data: '0xa1' }],
        },
      },
    ]);
  });

  it('logs the EVM transactions sent before a failure and writes no results', async () => {
    const failure = new Error('nonce too low');
    const sent = '0x' + 'ab'.repeat(32);
    sinon
      .stub(EV5JsonRpcTxSubmitter.prototype, 'submit')
      .rejects(
        new EV5JsonRpcSubmissionError(
          'second transaction failed',
          [{ transactionHash: sent }],
          failure,
        ),
      );
    const info = sinon.stub(rootLogger, 'info');
    let error: unknown;
    try {
      error = await submitWith(
        { type: TxSubmitterType.JSON_RPC, chain: CHAIN },
        [tx(OWNER_A, '0x01'), tx(OWNER_A, '0x02')],
      ).then(
        () => undefined,
        (reason: unknown) => reason,
      );
    } finally {
      info.restore();
    }

    assert(
      error instanceof EV5JsonRpcSubmissionError,
      'Expected the jsonRpc error to be rethrown',
    );
    expect(error.cause).to.equal(failure);
    expect(
      info.getCalls().map(({ args }) => args.map(String).join(' ')),
    ).to.include(`Transactions sent on ${CHAIN} before the failure: [${sent}]`);
    expect(existsSync(receiptsDir)).to.equal(false);
  });
});
