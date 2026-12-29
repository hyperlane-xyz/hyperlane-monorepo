import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';

import {
  TxSubmitterBuilder,
  type TxSubmitterInterface,
  TxSubmitterType,
} from '@hyperlane-xyz/sdk';
import { ProtocolType, rootLogger } from '@hyperlane-xyz/utils';

import { readYamlOrJson } from '../utils/files.js';

import {
  type SafeTxBuilderPayload,
  splitSafeTxBuilderPayloads,
  submitBatch,
  writeCombinedBundles,
  writeReceipts,
} from './results.js';

describe('splitSafeTxBuilderPayloads', () => {
  const SAFE_ADDRESS = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  const ACCESS_MANAGER = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';

  interface SafePayloadFixture {
    version: string;
    chainId: string;
    meta: Record<string, unknown>;
    transactions: Array<{ to: string; value: string; data: string }>;
  }

  interface DeferredTxFixture {
    to: string;
    data: string;
    chainId: number;
  }

  interface ReceiptFixture {
    transactionHash: string;
    blockNumber: number;
    cumulativeGasUsed: string;
  }

  type SubmitResultItem =
    | SafePayloadFixture
    | DeferredTxFixture
    | ReceiptFixture;

  const scheduleCall = {
    to: ACCESS_MANAGER,
    value: '0',
    data: '0xf801a698',
  };
  const payload: SafePayloadFixture = {
    version: '1.0',
    chainId: '31347',
    meta: { createdFromSafeAddress: SAFE_ADDRESS },
    transactions: [scheduleCall],
  };
  const payloadWithMeta: SafePayloadFixture = {
    version: '1.0',
    chainId: '31347',
    meta: { name: 'Warp apply', createdFromSafeAddress: SAFE_ADDRESS },
    transactions: [scheduleCall, scheduleCall],
  };
  const firstExecuteTx: DeferredTxFixture = {
    to: ACCESS_MANAGER,
    data: '0x1cff79cd01',
    chainId: 31347,
  };
  const secondExecuteTx: DeferredTxFixture = {
    to: ACCESS_MANAGER,
    data: '0x1cff79cd02',
    chainId: 31347,
  };
  const receipt: ReceiptFixture = {
    transactionHash: `0x${'ab'.repeat(32)}`,
    blockNumber: 12,
    cumulativeGasUsed: '21000',
  };

  interface Case {
    name: string;
    result: void | SubmitResultItem | SubmitResultItem[];
    expectedSafePayloads: SafePayloadFixture[];
    expectedRest: void | SubmitResultItem | SubmitResultItem[];
  }

  const cases: Case[] = [
    {
      name: 'no result',
      result: undefined,
      expectedSafePayloads: [],
      expectedRest: undefined,
    },
    {
      name: 'a bare payload',
      result: payload,
      expectedSafePayloads: [payload],
      expectedRest: undefined,
    },
    {
      name: 'a single receipt',
      result: receipt,
      expectedSafePayloads: [],
      expectedRest: receipt,
    },
    {
      name: 'an empty array',
      result: [],
      expectedSafePayloads: [],
      expectedRest: [],
    },
    {
      name: 'receipts followed by deferred execute txs',
      result: [receipt, firstExecuteTx],
      expectedSafePayloads: [],
      expectedRest: [receipt, firstExecuteTx],
    },
    {
      name: 'a payload followed by deferred execute txs',
      result: [payload, firstExecuteTx, secondExecuteTx],
      expectedSafePayloads: [payload],
      expectedRest: [firstExecuteTx, secondExecuteTx],
    },
    {
      name: 'an array holding only a payload',
      result: [payloadWithMeta],
      expectedSafePayloads: [payloadWithMeta],
      expectedRest: undefined,
    },
    {
      name: 'multiple payloads mixed with deferred execute txs',
      result: [payload, firstExecuteTx, payloadWithMeta],
      expectedSafePayloads: [payload, payloadWithMeta],
      expectedRest: [firstExecuteTx],
    },
  ];

  for (const testCase of cases) {
    it(`splits ${testCase.name}`, () => {
      const { safePayloads, rest } = splitSafeTxBuilderPayloads(
        testCase.result,
      );

      expect(safePayloads).to.deep.equal(testCase.expectedSafePayloads);
      expect(rest).to.deep.equal(testCase.expectedRest);
    });
  }

  it('does not mutate the input payload meta', () => {
    splitSafeTxBuilderPayloads([payload, firstExecuteTx]);

    expect(payload.meta).to.deep.equal({
      createdFromSafeAddress: SAFE_ADDRESS,
    });
  });
});

describe('writeCombinedBundles', () => {
  const SAFE_A = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  const SAFE_B = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-bundles-'));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function safePayload(createdFromSafeAddress: string, data: string) {
    return {
      version: '1.0',
      chainId: '31347',
      meta: { createdFromSafeAddress },
      transactions: [{ to: SAFE_A, value: '0', data }],
    };
  }

  it('writes one bundle per Safe the payloads were created from', () => {
    const paths = writeCombinedBundles(directory, [
      safePayload(SAFE_A, '0x01'),
      safePayload(SAFE_B, '0x02'),
      safePayload(SAFE_A, '0x03'),
    ]);

    const bundles = paths.map((bundlePath) => ({
      file: path.basename(bundlePath).replace(/-\d+-receipts\.json$/, ''),
      bundle: readYamlOrJson(bundlePath),
    }));
    expect(bundles).to.deep.equal([
      {
        file: `combined-chainId31347-safe${SAFE_A.slice(0, 8)}`,
        bundle: {
          version: '1.0',
          chainId: '31347',
          meta: { createdFromSafeAddress: SAFE_A },
          transactions: [
            { to: SAFE_A, value: '0', data: '0x01' },
            { to: SAFE_A, value: '0', data: '0x03' },
          ],
        },
      },
      {
        file: `combined-chainId31347-safe${SAFE_B.slice(0, 8)}`,
        bundle: {
          version: '1.0',
          chainId: '31347',
          meta: { createdFromSafeAddress: SAFE_B },
          transactions: [{ to: SAFE_A, value: '0', data: '0x02' }],
        },
      },
    ]);
  });

  it('does not mutate the input payloads', () => {
    const payloads = [safePayload(SAFE_A, '0x01'), safePayload(SAFE_A, '0x02')];

    writeCombinedBundles(directory, payloads);

    expect(payloads).to.deep.equal([
      safePayload(SAFE_A, '0x01'),
      safePayload(SAFE_A, '0x02'),
    ]);
  });
});

describe('submitBatch', () => {
  const CHAIN = 'anvil2';
  const SAFE_A = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  const SAFE_B = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';
  const ACCESS_MANAGER = '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0';
  const multiProvider = { getProtocol: () => ProtocolType.Ethereum };
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'submit-results-'));
  });

  afterEach(() => {
    sinon.restore();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function safePayload(createdFromSafeAddress: string, data: string) {
    return {
      version: '1.0',
      chainId: '31337',
      meta: { createdFromSafeAddress },
      transactions: [{ to: ACCESS_MANAGER, value: '0', data }],
    };
  }

  /** A submitter whose submission results in `result`. */
  function submitterOf(result: unknown): TxSubmitterBuilder<ProtocolType> {
    // CAST: test double returning the Safe payloads, deferred txs and
    // receipts that submitters return, which are not typed as receipts.
    const submitter = {
      txSubmitterType: TxSubmitterType.JSON_RPC,
      submit: async () => result,
    } as unknown as TxSubmitterInterface<ProtocolType>;
    return new TxSubmitterBuilder(submitter);
  }

  function submit(result: unknown) {
    return submitBatch({
      multiProvider,
      chain: CHAIN,
      submitter: submitterOf(result),
      transactions: [],
    });
  }

  const receipt = {
    transactionHash: `0x${'ab'.repeat(32)}`,
    blockNumber: 12,
    cumulativeGasUsed: '21000',
  };
  const executeTx = {
    to: ACCESS_MANAGER,
    data: '0x1cff79cd01',
    chainId: 31337,
  };

  interface Case {
    name: string;
    result: unknown;
    expectedSafePayloads: SafeTxBuilderPayload[];
    expectedReceipts: unknown;
  }

  const cases: Case[] = [
    {
      name: 'returns nothing for no result',
      result: undefined,
      expectedSafePayloads: [],
      expectedReceipts: undefined,
    },
    {
      name: 'returns a bare Safe payload apart',
      result: safePayload(SAFE_A, '0x01'),
      expectedSafePayloads: [safePayload(SAFE_A, '0x01')],
      expectedReceipts: undefined,
    },
    {
      name: 'returns receipts as receipts',
      result: [receipt],
      expectedSafePayloads: [],
      expectedReceipts: [receipt],
    },
    {
      name: 'returns an empty result as receipts',
      result: [],
      expectedSafePayloads: [],
      expectedReceipts: [],
    },
    {
      name: 'returns the payloads of a routed result apart from its receipts',
      result: [
        receipt,
        safePayload(SAFE_A, '0x01'),
        safePayload(SAFE_B, '0x02'),
        safePayload(SAFE_A, '0x03'),
      ],
      expectedSafePayloads: [
        safePayload(SAFE_A, '0x01'),
        safePayload(SAFE_B, '0x02'),
        safePayload(SAFE_A, '0x03'),
      ],
      expectedReceipts: [receipt],
    },
    {
      name: 'returns the payload of a timelock apart from its deferred execute txs',
      result: [safePayload(SAFE_A, '0x01'), executeTx],
      expectedSafePayloads: [safePayload(SAFE_A, '0x01')],
      expectedReceipts: [executeTx],
    },
  ];

  for (const c of cases) {
    it(`${c.name}, writing nothing`, async () => {
      const { safePayloads, receipts } = await submit(c.result);

      expect(safePayloads).to.deep.equal(c.expectedSafePayloads);
      expect(receipts).to.deep.equal(c.expectedReceipts);
      expect(fs.readdirSync(directory)).to.deep.equal([]);
    });
  }

  it('logs a failure, rethrows the original error and writes nothing', async () => {
    const failure = new Error('broadcast failed');
    const info = sinon.stub(rootLogger, 'info');
    const submitter = new TxSubmitterBuilder<ProtocolType>({
      txSubmitterType: TxSubmitterType.JSON_RPC,
      submit: async () => {
        throw failure;
      },
    });

    const error = await submitBatch({
      multiProvider,
      chain: CHAIN,
      submitter,
      transactions: [],
    }).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    info.restore();

    expect(error).to.equal(failure);
    expect(
      info.getCalls().map(({ args }) => args.map(String).join(' ')),
    ).to.include(
      `⛔️ Failed to submit 0 transaction(s) on ${CHAIN}: broadcast failed`,
    );
    expect(fs.readdirSync(directory)).to.deep.equal([]);
  });

  interface UnknownProgressCase {
    name: string;
    submitterType: string;
    expectedLogs: string[];
  }

  const unknownProgressCases: UnknownProgressCase[] = [
    {
      name: 'logs that an AltVM submitter that sends may have sent transactions before failing',
      submitterType: 'jsonRPC',
      expectedLogs: [
        `⛔️ Failed to submit 0 transaction(s) on ${CHAIN}: send failed`,
        `Transactions sent by an AltVM jsonRPC submitter before it failed are not reported, so some may have been sent: check ${CHAIN} before submitting again.`,
      ],
    },
    {
      name: 'does not log that an AltVM file submitter may have sent transactions',
      submitterType: 'file',
      expectedLogs: [
        `⛔️ Failed to submit 0 transaction(s) on ${CHAIN}: send failed`,
      ],
    },
  ];

  for (const c of unknownProgressCases) {
    it(c.name, async () => {
      // CAST: test double of a submitter of any type that fails.
      const failing = {
        txSubmitterType: c.submitterType,
        submit: async () => {
          throw new Error('send failed');
        },
      } as unknown as TxSubmitterInterface<ProtocolType>;
      const info = sinon.stub(rootLogger, 'info');

      await submitBatch({
        multiProvider: { getProtocol: () => ProtocolType.Sealevel },
        chain: CHAIN,
        submitter: new TxSubmitterBuilder(failing),
        transactions: [],
      }).catch(() => undefined);

      expect(
        info.getCalls().map(({ args }) => args.map(String).join(' ')),
      ).to.deep.equal(c.expectedLogs);
    });
  }
});

describe('writeReceipts', () => {
  const CHAIN = 'anvil2';
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'submit-receipts-'));
  });

  afterEach(() => {
    sinon.restore();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('writes receipts with methods and bigints as their data to the file of the label, logging only its path', () => {
    const withMethods = {
      transactionHash: `0x${'cd'.repeat(32)}`,
      slot: 42n,
      receipt: { blockNumber: 7, isSuccess: () => true },
    };
    const info = sinon.stub(rootLogger, 'info');

    const receiptPath = writeReceipts({
      receiptsDir: directory,
      chain: CHAIN,
      protocol: ProtocolType.Sealevel,
      label: 'jsonRPC',
      receipts: [withMethods],
    });

    expect(fs.readdirSync(directory)).to.deep.equal([
      path.basename(receiptPath),
    ]);
    expect(path.basename(receiptPath)).to.match(
      new RegExp(`^${CHAIN}-jsonRPC-\\d+-receipts\\.json$`),
    );
    expect(readYamlOrJson(receiptPath)).to.deep.equal([
      {
        transactionHash: withMethods.transactionHash,
        slot: '42',
        receipt: { blockNumber: 7 },
      },
    ]);
    expect(
      info.getCalls().map(({ args }) => args.map(String).join(' ')),
    ).to.deep.equal([
      `Transaction receipts for ${ProtocolType.Sealevel} chain ${CHAIN} successfully written to ${receiptPath}`,
    ]);
  });
});
