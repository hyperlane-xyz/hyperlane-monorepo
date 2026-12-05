import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { readYamlOrJson } from '../utils/files.js';

import { splitSafeTxBuilderPayloads, writeCombinedBundles } from './results.js';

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
