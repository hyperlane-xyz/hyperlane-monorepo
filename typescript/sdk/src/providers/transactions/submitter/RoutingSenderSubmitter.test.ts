import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { BigNumber, Wallet, constants, providers, utils } from 'ethers';
import { pino } from 'pino';
import sinon from 'sinon';
import { Writable } from 'stream';

import {
  IAccessManager__factory,
  TimelockController__factory,
} from '@hyperlane-xyz/core';
import {
  Address,
  ProtocolType,
  assert,
  eqAddress,
  retryAsync,
  rootLogger,
} from '@hyperlane-xyz/utils';

import {
  TestChainName,
  test1,
  testCosmosChain,
  testSealevelChain,
  testStarknetChain,
} from '../../../consts/testChains.js';
import { ChainMetadata } from '../../../metadata/chainMetadataTypes.js';
import { InterchainAccount } from '../../../middleware/account/InterchainAccount.js';
import { blockAt } from '../../../test/aevoChainStubs.js';
import { MultiProvider } from '../../MultiProvider.js';
import { EV5TransactionWithMetadata } from '../../ProviderType.js';

import {
  ROUTING_SENDER_SUBMIT_ATTEMPTS,
  RoutedTxBucket,
  RoutingBucketKind,
  RoutingSenderSubmissionError,
  RoutingSenderSubmitter,
  eqSenderAddress,
} from './RoutingSenderSubmitter.js';
import { TxSubmitterInterface } from './TxSubmitterInterface.js';
import { TxSubmitterType } from './TxSubmitterTypes.js';
import { EV5AccessManagerSubmitter } from './ethersV5/EV5AccessManagerSubmitter.js';
import { EV5GnosisSafeTxBuilder } from './ethersV5/EV5GnosisSafeTxBuilder.js';
import { EV5JsonRpcSubmissionError } from './ethersV5/EV5JsonRpcTxSubmitter.js';
import { RoutingSenderSubmitterProps } from './ethersV5/types.js';
import { SubmitterFactory, getSubmitter } from './submitterBuilderGetter.js';
import { NestedSubmitterMetadata, SubmitterMetadata } from './types.js';

chai.use(chaiAsPromised);

const CHAIN = TestChainName.test1;
const OWNER_A: Address = '0x7232Ad76d905ae9D8D00379359DDa744a7A21C46';
const OWNER_B: Address = '0x32e02dDB233958834fcB5E93b11E254F8D1EAd1b';
const STRANGER: Address = '0x10E0271ec47d55511a047516f2a7301801d55eaB';
const SAFE_B: Address = '0x00000000000000000000000000000000000000dd';
const TIMELOCK: Address = '0x00000000000000000000000000000000000000ee';

const STARKNET_UNPADDED: Address =
  '0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7';
// Spelled out of the unpadded address so no 64 hex char literal appears here.
const STARKNET_PADDED: Address = `0x0${STARKNET_UNPADDED.slice(2)}`;
const STARKNET_OTHER: Address =
  '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const COSMOS_OWNER: Address =
  'testcosmos1qyqszqgpqyqszqgpqyqszqgpqyqszqgpxywp58';
const COSMOS_OTHER: Address =
  'testcosmos1qgpqyqszqgpqyqszqgpqyqszqgpqyqszhqgyl3';
const TRON_OWNER: Address = '0xa1B2c3d4E5f60718293a4B5C6d7E8F9012345678';
const TRON_OWNER_BASE58: Address = 'TQiBwkXtUUNygicvHJVVDCDKyVFr2YNTey';
const TRON_OTHER_BASE58: Address = 'TEcDLtXWeAzYZnukix3kqSowitctahJ8T7';
// Two valid ed25519 public keys whose base58 spellings differ only in the
// casing of their third character: they are different accounts.
const SEALEVEL_OWNER: Address = 'DDeK1sBSsLLsuDiknEtMuUuXLmMKovVUhvXfCTxkWTVB';
const SEALEVEL_OTHER: Address = 'DDEK1sBSsLLsuDiknEtMuUuXLmMKovVUhvXfCTxkWTVB';
const RADIX_OWNER: Address =
  'account_rdx12xl2meqtelz47mwp3nzd72jkwyallg5yxr9hkc75ac4qztsxulfpew';
const RADIX_OTHER: Address =
  'account_rdx12yfx5atksn0ctreywz9l72j25a90nxp0et2ufhf6hf0rd57vxfwtwk';
const ALEO_OWNER: Address =
  'aleo1rhgdu77hgyqd3xjj8ucu3jj9r2krwz6mnzyd80gncr5fxcwlh5rsvzp9px';
const ALEO_OTHER: Address =
  'aleo1d5hg2z3ma00382pngntdp68e74zv54jdxy249qhaujhks9c72yrs33ddah';

const testTronChain: ChainMetadata = {
  chainId: 3448148188,
  domainId: 3448148188,
  name: 'trontest',
  protocol: ProtocolType.Tron,
  rpcUrls: [{ http: 'http://127.0.0.1:9090' }],
};

const testRadixChain: ChainMetadata = {
  chainId: 240,
  domainId: 1919118692,
  name: 'radixtest',
  protocol: ProtocolType.Radix,
  rpcUrls: [{ http: 'http://127.0.0.1:3333' }],
};

const testAleoChain: ChainMetadata = {
  chainId: 1,
  domainId: 1634038886,
  name: 'aleotest',
  protocol: ProtocolType.Aleo,
  rpcUrls: [{ http: 'http://127.0.0.1:3030' }],
};

const ownerASubmitter: NestedSubmitterMetadata = {
  type: TxSubmitterType.JSON_RPC,
  chain: CHAIN,
  userAddress: OWNER_A,
};
const ownerBSubmitter: NestedSubmitterMetadata = {
  type: TxSubmitterType.GNOSIS_TX_BUILDER,
  chain: CHAIN,
  safeAddress: SAFE_B,
  version: '1.0',
};
const fallbackSubmitter: NestedSubmitterMetadata = {
  type: TxSubmitterType.IMPERSONATED_ACCOUNT,
  chain: CHAIN,
  userAddress: STRANGER,
};

function buildConfig(
  submitters: Record<Address, NestedSubmitterMetadata>,
  chain: string = CHAIN,
): RoutingSenderSubmitterProps {
  return {
    type: TxSubmitterType.ROUTING_SENDER,
    chain,
    submitters,
    fallbackSubmitter,
  };
}

function tx(
  sender: Address | undefined,
  data: string,
  chain: string = CHAIN,
): EV5TransactionWithMetadata {
  return {
    chain,
    sender,
    annotation: `annotation ${data}`,
    transaction: { to: OWNER_A, data },
  };
}

function fakeReceipt(transactionHash: string): providers.TransactionReceipt {
  return {
    to: OWNER_A,
    from: OWNER_A,
    contractAddress: OWNER_A,
    transactionIndex: 0,
    gasUsed: BigNumber.from(0),
    logsBloom: '0x',
    blockHash: '0x',
    transactionHash,
    logs: [],
    blockNumber: 1,
    confirmations: 1,
    cumulativeGasUsed: BigNumber.from(0),
    effectiveGasPrice: BigNumber.from(0),
    byzantium: true,
    type: 2,
    status: 1,
  };
}

/** A child submitter that submits nothing and returns no receipt. */
function idleChild<TProtocol extends ProtocolType>(
  type: TxSubmitterType,
): TxSubmitterInterface<TProtocol> {
  return { txSubmitterType: type, submit: async () => [] };
}

interface Submission {
  type: string;
  sender: Address | undefined;
  data: (string | undefined)[];
  annotations: (string | undefined)[];
}

interface RecordingOptions {
  /** Number of submit calls failing before the child starts succeeding. */
  failuresByType?: Partial<Record<string, number>>;
}

/**
 * Builds the routing submitter through the registered factory, with the
 * child factories replaced by ones recording what they build and submit.
 */
async function buildRoutingSubmitter(
  config: RoutingSenderSubmitterProps,
  { failuresByType = {} }: RecordingOptions = {},
) {
  const builds: string[] = [];
  const submissions: Submission[] = [];
  const attempts: string[] = [];
  const remainingFailures = new Map<string, number>(
    Object.entries(failuresByType).map(([type, count]) => [type, count ?? 0]),
  );
  const recordingFactory: SubmitterFactory = (_multiProvider, metadata) => {
    builds.push(metadata.type);
    const child: TxSubmitterInterface<ProtocolType.Ethereum> = {
      txSubmitterType: metadata.type,
      submit: async (...txs: EV5TransactionWithMetadata[]) => {
        attempts.push(metadata.type);
        const remaining = remainingFailures.get(metadata.type) ?? 0;
        if (remaining > 0) {
          remainingFailures.set(metadata.type, remaining - 1);
          throw new Error(`${metadata.type} submission failed`);
        }
        submissions.push({
          type: metadata.type,
          sender: txs[0]?.sender,
          data: txs.map(({ transaction }) => transaction.data),
          annotations: txs.map(({ annotation }) => annotation),
        });
        return txs.map(({ transaction }) =>
          fakeReceipt(`${metadata.type}:${transaction.data}`),
        );
      },
    };
    return child;
  };
  const factories: Record<string, SubmitterFactory> = {
    [TxSubmitterType.JSON_RPC]: recordingFactory,
    [TxSubmitterType.GNOSIS_TX_BUILDER]: recordingFactory,
    [TxSubmitterType.IMPERSONATED_ACCOUNT]: recordingFactory,
    [TxSubmitterType.TIMELOCK_CONTROLLER]: recordingFactory,
  };

  const routing = await getSubmitter<ProtocolType.Ethereum>(
    MultiProvider.createTestMultiProvider(),
    config,
    {},
    { [ProtocolType.Ethereum]: factories },
  );
  assert(
    routing instanceof RoutingSenderSubmitter,
    `Expected a ${TxSubmitterType.ROUTING_SENDER} submitter`,
  );
  return { routing, builds, submissions, attempts };
}

async function captureRoutingError(
  submission: Promise<unknown>,
): Promise<RoutingSenderSubmissionError> {
  try {
    await submission;
  } catch (error) {
    if (error instanceof RoutingSenderSubmissionError) return error;
    throw error;
  }
  throw new Error('Expected the routed submission to fail');
}

function hash(byte: string): string {
  return `0x${byte.repeat(32)}`;
}

function fakeResponse(
  transactionHash: string,
  chainId: number,
): providers.TransactionResponse {
  return {
    hash: transactionHash,
    confirmations: 0,
    from: OWNER_A,
    nonce: 0,
    gasLimit: BigNumber.from(0),
    data: '0x',
    value: BigNumber.from(0),
    chainId,
    wait: async () => fakeReceipt(transactionHash),
  };
}

function summarize<TTx>(buckets: RoutedTxBucket<TTx>[]) {
  return buckets.map((bucket) => ({
    owner:
      bucket.kind === RoutingBucketKind.Sender
        ? bucket.sender
        : RoutingBucketKind.Fallback,
    submitter: bucket.submitter.type,
    senders: bucket.transactions.map(({ sender }) => sender),
    annotations: bucket.transactions.map(({ annotation }) => annotation),
  }));
}

function multiProtocolProvider(): MultiProvider {
  return new MultiProvider({
    [TestChainName.test1]: test1,
    [testStarknetChain.name]: testStarknetChain,
    [testCosmosChain.name]: testCosmosChain,
    [testTronChain.name]: testTronChain,
    [testSealevelChain.name]: testSealevelChain,
    [testRadixChain.name]: testRadixChain,
    [testAleoChain.name]: testAleoChain,
  });
}

function buildWithoutChildren(
  config: RoutingSenderSubmitterProps,
): RoutingSenderSubmitter<ProtocolType> {
  return RoutingSenderSubmitter.fromConfig(
    config,
    multiProtocolProvider(),
    {},
    () => {
      throw new Error('No child is built');
    },
  );
}

describe('RoutingSenderSubmitter', () => {
  describe('route', () => {
    interface RouteCase {
      name: string;
      submitters: Record<Address, NestedSubmitterMetadata>;
      transactions: EV5TransactionWithMetadata[];
      expected: ReturnType<typeof summarize>;
    }

    const cases: RouteCase[] = [
      {
        name: 'keeps the order of the transactions of each sender and orders buckets by first appearance',
        submitters: { [OWNER_A]: ownerASubmitter, [OWNER_B]: ownerBSubmitter },
        transactions: [
          tx(OWNER_B, '0x01'),
          tx(OWNER_A, '0x02'),
          tx(OWNER_B, '0x03'),
          tx(OWNER_A, '0x04'),
        ],
        expected: [
          {
            owner: OWNER_B,
            submitter: TxSubmitterType.GNOSIS_TX_BUILDER,
            senders: [OWNER_B, OWNER_B],
            annotations: ['annotation 0x01', 'annotation 0x03'],
          },
          {
            owner: OWNER_A,
            submitter: TxSubmitterType.JSON_RPC,
            senders: [OWNER_A, OWNER_A],
            annotations: ['annotation 0x02', 'annotation 0x04'],
          },
        ],
      },
      {
        name: 'matches EVM senders regardless of the address casing',
        submitters: { [OWNER_A]: ownerASubmitter },
        transactions: [
          tx(OWNER_A.toLowerCase(), '0x01'),
          tx(OWNER_A.toUpperCase().replace('0X', '0x'), '0x02'),
        ],
        expected: [
          {
            owner: OWNER_A,
            submitter: TxSubmitterType.JSON_RPC,
            senders: [
              OWNER_A.toLowerCase(),
              OWNER_A.toUpperCase().replace('0X', '0x'),
            ],
            annotations: ['annotation 0x01', 'annotation 0x02'],
          },
        ],
      },
      {
        name: 'routes unconfigured and unknown senders to one fallback bucket',
        submitters: { [OWNER_A]: ownerASubmitter },
        transactions: [
          tx(STRANGER, '0x01'),
          tx(undefined, '0x02'),
          tx(OWNER_A, '0x03'),
          tx(STRANGER.toUpperCase().replace('0X', '0x'), '0x04'),
          tx(undefined, '0x05'),
        ],
        expected: [
          {
            owner: RoutingBucketKind.Fallback,
            submitter: TxSubmitterType.IMPERSONATED_ACCOUNT,
            senders: [
              STRANGER,
              undefined,
              STRANGER.toUpperCase().replace('0X', '0x'),
              undefined,
            ],
            annotations: [
              'annotation 0x01',
              'annotation 0x02',
              'annotation 0x04',
              'annotation 0x05',
            ],
          },
          {
            owner: OWNER_A,
            submitter: TxSubmitterType.JSON_RPC,
            senders: [OWNER_A],
            annotations: ['annotation 0x03'],
          },
        ],
      },
      {
        name: 'returns no bucket for no transactions',
        submitters: { [OWNER_A]: ownerASubmitter },
        transactions: [],
        expected: [],
      },
    ];

    for (const { name, submitters, transactions, expected } of cases) {
      it(name, async () => {
        const { routing } = await buildRoutingSubmitter(
          buildConfig(submitters),
        );
        expect(summarize(routing.route(transactions))).to.deep.equal(expected);
      });
    }

    it('routes a Cosmos sender with no configured key to the fallback', () => {
      const routing = buildWithoutChildren(
        buildConfig(
          {
            [COSMOS_OWNER]: {
              type: TxSubmitterType.JSON_RPC,
              chain: testCosmosChain.name,
            },
          },
          testCosmosChain.name,
        ),
      );

      const buckets = routing.route([
        {
          chain: testCosmosChain.name,
          sender: COSMOS_OTHER,
          transaction: { data: '0x01' },
        },
      ]);

      expect(summarize(buckets)).to.deep.equal([
        {
          owner: RoutingBucketKind.Fallback,
          submitter: TxSubmitterType.IMPERSONATED_ACCOUNT,
          senders: [COSMOS_OTHER],
          annotations: [undefined],
        },
      ]);
    });
  });

  describe('addresses of each VM', () => {
    interface VmAddressCase {
      vm: string;
      chain: string;
      protocol: ProtocolType;
      key: Address;
      /** Spellings of `key` a transaction sender may use, `key` included. */
      matchingSenders: Address[];
      /** Other spellings of `key`, rejected as duplicate keys next to it. */
      duplicateKeys: Address[];
      /** Spellings of `key` the address validation of the VM rejects. */
      invalidSpellings: Address[];
      /** Another account, accepted next to `key` and routed apart from it. */
      distinctKey: Address;
      /** An address of another VM, rejected as a key. */
      foreignKey: Address;
    }

    const vmCases: VmAddressCase[] = [
      {
        vm: 'EVM',
        chain: CHAIN,
        protocol: ProtocolType.Ethereum,
        key: OWNER_A,
        matchingSenders: [
          OWNER_A,
          OWNER_A.toLowerCase(),
          OWNER_A.toUpperCase().replace('0X', '0x'),
        ],
        duplicateKeys: [OWNER_A.toLowerCase()],
        invalidSpellings: [],
        distinctKey: OWNER_B,
        foreignKey: SEALEVEL_OWNER,
      },
      {
        vm: 'Starknet',
        chain: testStarknetChain.name,
        protocol: ProtocolType.Starknet,
        key: STARKNET_UNPADDED,
        matchingSenders: [
          STARKNET_UNPADDED,
          STARKNET_PADDED,
          STARKNET_UNPADDED.toUpperCase().replace('0X', '0x'),
          STARKNET_PADDED.toUpperCase().replace('0X', '0x'),
        ],
        duplicateKeys: [
          STARKNET_PADDED,
          STARKNET_UNPADDED.toUpperCase().replace('0X', '0x'),
        ],
        invalidSpellings: [],
        distinctKey: STARKNET_OTHER,
        foreignKey: OWNER_A,
      },
      {
        vm: 'Cosmos',
        chain: testCosmosChain.name,
        protocol: ProtocolType.Cosmos,
        key: COSMOS_OWNER,
        matchingSenders: [COSMOS_OWNER, COSMOS_OWNER.toUpperCase()],
        duplicateKeys: [COSMOS_OWNER.toUpperCase()],
        invalidSpellings: [],
        distinctKey: COSMOS_OTHER,
        foreignKey: OWNER_A,
      },
      {
        vm: 'Tron (base58 key)',
        chain: testTronChain.name,
        protocol: ProtocolType.Tron,
        key: TRON_OWNER_BASE58,
        matchingSenders: [
          TRON_OWNER_BASE58,
          TRON_OWNER,
          TRON_OWNER.toLowerCase(),
        ],
        duplicateKeys: [TRON_OWNER, TRON_OWNER.toLowerCase()],
        invalidSpellings: [],
        distinctKey: TRON_OTHER_BASE58,
        foreignKey: SEALEVEL_OWNER,
      },
      {
        vm: 'Tron (hex key)',
        chain: testTronChain.name,
        protocol: ProtocolType.Tron,
        key: TRON_OWNER,
        matchingSenders: [
          TRON_OWNER,
          TRON_OWNER.toLowerCase(),
          TRON_OWNER_BASE58,
        ],
        duplicateKeys: [TRON_OWNER.toLowerCase(), TRON_OWNER_BASE58],
        invalidSpellings: [],
        distinctKey: TRON_OTHER_BASE58,
        foreignKey: SEALEVEL_OWNER,
      },
      {
        vm: 'Sealevel',
        chain: testSealevelChain.name,
        protocol: ProtocolType.Sealevel,
        key: SEALEVEL_OWNER,
        matchingSenders: [SEALEVEL_OWNER],
        // base58 is case sensitive: another casing is another account.
        duplicateKeys: [],
        invalidSpellings: [],
        distinctKey: SEALEVEL_OTHER,
        foreignKey: OWNER_A,
      },
      {
        vm: 'Radix',
        chain: testRadixChain.name,
        protocol: ProtocolType.Radix,
        key: RADIX_OWNER,
        matchingSenders: [RADIX_OWNER],
        duplicateKeys: [],
        invalidSpellings: [RADIX_OWNER.toUpperCase()],
        distinctKey: RADIX_OTHER,
        foreignKey: OWNER_A,
      },
      {
        vm: 'Aleo',
        chain: testAleoChain.name,
        protocol: ProtocolType.Aleo,
        key: ALEO_OWNER,
        matchingSenders: [ALEO_OWNER],
        duplicateKeys: [],
        invalidSpellings: [ALEO_OWNER.toUpperCase()],
        distinctKey: ALEO_OTHER,
        foreignKey: RADIX_OWNER,
      },
    ];

    function jsonRpcChild(chain: string): NestedSubmitterMetadata {
      return { type: TxSubmitterType.JSON_RPC, chain };
    }

    for (const vmCase of vmCases) {
      const { vm, chain, protocol, key, distinctKey } = vmCase;

      describe(vm, () => {
        for (const sender of vmCase.matchingSenders) {
          it(`routes the sender ${sender} to the submitter keyed by ${key}`, () => {
            const routing = buildWithoutChildren(
              buildConfig({ [key]: jsonRpcChild(chain) }, chain),
            );

            const buckets = routing.route([
              { chain, sender, transaction: { data: '0x01' } },
            ]);

            expect(summarize(buckets)).to.deep.equal([
              {
                owner: key,
                submitter: TxSubmitterType.JSON_RPC,
                senders: [sender],
                annotations: [undefined],
              },
            ]);
          });
        }

        for (const duplicateKey of vmCase.duplicateKeys) {
          it(`rejects the keys ${key} and ${duplicateKey} as the same sender`, () => {
            expect(() =>
              buildWithoutChildren(
                buildConfig(
                  {
                    [key]: jsonRpcChild(chain),
                    [duplicateKey]: jsonRpcChild(chain),
                  },
                  chain,
                ),
              ),
            ).to.throw(
              `routingSender submitter on ${chain} has duplicate submitters for ${key} and ${duplicateKey}`,
            );
          });
        }

        it(`accepts the keys ${key} and ${distinctKey} and routes each sender apart`, () => {
          const routing = buildWithoutChildren(
            buildConfig(
              {
                [key]: jsonRpcChild(chain),
                [distinctKey]: {
                  type: TxSubmitterType.IMPERSONATED_ACCOUNT,
                  chain,
                  userAddress: distinctKey,
                },
              },
              chain,
            ),
          );

          const buckets = routing.route([
            { chain, sender: distinctKey, transaction: { data: '0x01' } },
            { chain, sender: key, transaction: { data: '0x02' } },
          ]);

          expect(summarize(buckets)).to.deep.equal([
            {
              owner: distinctKey,
              submitter: TxSubmitterType.IMPERSONATED_ACCOUNT,
              senders: [distinctKey],
              annotations: [undefined],
            },
            {
              owner: key,
              submitter: TxSubmitterType.JSON_RPC,
              senders: [key],
              annotations: [undefined],
            },
          ]);
        });

        for (const invalidKey of [
          ...vmCase.invalidSpellings,
          vmCase.foreignKey,
        ]) {
          it(`rejects the key ${invalidKey} as not an address of ${protocol}`, () => {
            expect(() =>
              buildWithoutChildren(
                buildConfig({ [invalidKey]: jsonRpcChild(chain) }, chain),
              ),
            ).to.throw(
              `routingSender submitter on ${chain} has the submitter key ${invalidKey}, which is not a valid ${protocol} address`,
            );
          });
        }
      });
    }
  });

  describe('sender keys', () => {
    const STARKNET_CHAIN = testStarknetChain.name;

    interface SenderKeyCase {
      name: string;
      chain: string;
      submitters: Record<Address, NestedSubmitterMetadata>;
      expectedError?: string;
    }

    const cases: SenderKeyCase[] = [
      {
        name: `rejects an ${TxSubmitterType.IMPERSONATED_ACCOUNT} child impersonating another address than its key`,
        chain: CHAIN,
        submitters: {
          [OWNER_A]: {
            type: TxSubmitterType.IMPERSONATED_ACCOUNT,
            chain: CHAIN,
            userAddress: OWNER_B,
          },
        },
        expectedError: `routingSender submitter on ${CHAIN} has a ${TxSubmitterType.IMPERSONATED_ACCOUNT} submitter for ${OWNER_A} with the userAddress ${OWNER_B}`,
      },
      {
        name: `rejects a ${TxSubmitterType.JSON_RPC} child with a userAddress other than its key`,
        chain: CHAIN,
        submitters: {
          [OWNER_A]: {
            type: TxSubmitterType.JSON_RPC,
            chain: CHAIN,
            userAddress: OWNER_B,
          },
        },
        expectedError: `routingSender submitter on ${CHAIN} has a ${TxSubmitterType.JSON_RPC} submitter for ${OWNER_A} with the userAddress ${OWNER_B}`,
      },
      {
        name: `accepts a ${TxSubmitterType.JSON_RPC} child whose userAddress is its key in another casing`,
        chain: CHAIN,
        submitters: {
          [OWNER_A]: {
            type: TxSubmitterType.JSON_RPC,
            chain: CHAIN,
            userAddress: OWNER_A.toLowerCase(),
          },
        },
      },
      {
        name: `accepts a Starknet ${TxSubmitterType.JSON_RPC} child whose userAddress is its key padded to another length`,
        chain: STARKNET_CHAIN,
        submitters: {
          [STARKNET_UNPADDED]: {
            type: TxSubmitterType.JSON_RPC,
            chain: STARKNET_CHAIN,
            userAddress: STARKNET_PADDED,
          },
        },
      },
    ];

    for (const { name, chain, submitters, expectedError } of cases) {
      it(name, () => {
        const build = () =>
          buildWithoutChildren(buildConfig(submitters, chain));

        if (expectedError) {
          expect(build).to.throw(expectedError);
        } else {
          expect(build).to.not.throw();
        }
      });
    }
  });

  describe('submit', () => {
    let sandbox: sinon.SinonSandbox;
    let logLines: string[];

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      logLines = [];
      const destination = new Writable({
        write(chunk, _encoding, callback) {
          logLines.push(String(chunk));
          callback();
        },
      });
      sandbox.stub(rootLogger, 'child').returns(pino(destination));
    });

    afterEach(() => sandbox.restore());

    it('submits each bucket through the child of its sender and returns the receipts in bucket order', async () => {
      const { routing, builds, submissions } = await buildRoutingSubmitter(
        buildConfig({ [OWNER_A]: ownerASubmitter, [OWNER_B]: ownerBSubmitter }),
      );

      const receipts = await routing.submit(
        tx(OWNER_B, '0x01'),
        tx(OWNER_A, '0x02'),
        tx(OWNER_B.toLowerCase(), '0x03'),
      );

      expect(builds).to.deep.equal([
        TxSubmitterType.GNOSIS_TX_BUILDER,
        TxSubmitterType.JSON_RPC,
      ]);
      expect(submissions).to.deep.equal([
        {
          type: TxSubmitterType.GNOSIS_TX_BUILDER,
          sender: OWNER_B,
          data: ['0x01', '0x03'],
          annotations: ['annotation 0x01', 'annotation 0x03'],
        },
        {
          type: TxSubmitterType.JSON_RPC,
          sender: OWNER_A,
          data: ['0x02'],
          annotations: ['annotation 0x02'],
        },
      ]);
      expect(
        receipts.map(({ transactionHash }) => transactionHash),
      ).to.deep.equal([
        `${TxSubmitterType.GNOSIS_TX_BUILDER}:0x01`,
        `${TxSubmitterType.GNOSIS_TX_BUILDER}:0x03`,
        `${TxSubmitterType.JSON_RPC}:0x02`,
      ]);
    });

    it('hands nested child metadata to the submitter getter unchanged', async () => {
      const timelockChild: NestedSubmitterMetadata = {
        type: TxSubmitterType.TIMELOCK_CONTROLLER,
        chain: CHAIN,
        timelockAddress: TIMELOCK,
        proposerSubmitter: { type: TxSubmitterType.JSON_RPC, chain: CHAIN },
      };
      const built: SubmitterMetadata[] = [];
      const routing = RoutingSenderSubmitter.fromConfig(
        buildConfig({ [OWNER_A]: timelockChild }),
        MultiProvider.createTestMultiProvider(),
        {},
        async (_multiProvider, metadata) => {
          built.push(metadata);
          return idleChild(metadata.type);
        },
      );

      await routing.submit(tx(OWNER_A, '0x01'));

      expect(built).to.deep.equal([timelockChild]);
    });

    it('warns about each transaction sent to the fallback submitter', async () => {
      const { routing, submissions } = await buildRoutingSubmitter(
        buildConfig({ [OWNER_A]: ownerASubmitter }),
      );

      await routing.submit(
        tx(OWNER_A, '0x01'),
        tx(STRANGER, '0x02'),
        tx(undefined, '0x03'),
      );

      expect(
        submissions.map(({ type, data }) => ({ type, data })),
      ).to.deep.equal([
        { type: TxSubmitterType.JSON_RPC, data: ['0x01'] },
        { type: TxSubmitterType.IMPERSONATED_ACCOUNT, data: ['0x02', '0x03'] },
      ]);
      const warnings = logLines
        .map((line) => JSON.parse(line))
        .filter(({ level }) => level === 40)
        .map(({ msg }) => msg);
      expect(warnings).to.deep.equal([
        `No submitter is configured on ${CHAIN} for the sender of 2 transaction(s); they go to the fallback ${TxSubmitterType.IMPERSONATED_ACCOUNT} submitter: annotation 0x02 (sender: ${STRANGER}); annotation 0x03 (sender: unknown)`,
      ]);
    });

    it('logs no warning when no transaction goes to the fallback submitter', async () => {
      const { routing } = await buildRoutingSubmitter(
        buildConfig({ [OWNER_A]: ownerASubmitter }),
      );

      await routing.submit(tx(OWNER_A, '0x01'));

      expect(
        logLines
          .map((line) => JSON.parse(line))
          .filter(({ level }) => level === 40),
      ).to.deep.equal([]);
    });

    it('retries a failing bucket without re-submitting the buckets already submitted', async () => {
      const { routing, submissions, attempts } = await buildRoutingSubmitter(
        buildConfig({ [OWNER_A]: ownerASubmitter, [OWNER_B]: ownerBSubmitter }),
        { failuresByType: { [TxSubmitterType.GNOSIS_TX_BUILDER]: 2 } },
      );

      await routing.submit(tx(OWNER_A, '0x01'), tx(OWNER_B, '0x02'));

      expect(attempts).to.deep.equal([
        TxSubmitterType.JSON_RPC,
        TxSubmitterType.GNOSIS_TX_BUILDER,
        TxSubmitterType.GNOSIS_TX_BUILDER,
        TxSubmitterType.GNOSIS_TX_BUILDER,
      ]);
      expect(
        submissions.map(({ type, data }) => ({ type, data })),
      ).to.deep.equal([
        { type: TxSubmitterType.JSON_RPC, data: ['0x01'] },
        { type: TxSubmitterType.GNOSIS_TX_BUILDER, data: ['0x02'] },
      ]);
    });

    it('stops at a bucket failing every attempt, leaving the earlier buckets submitted once and the later ones untouched', async function () {
      this.timeout(10_000);
      const { routing, submissions, attempts } = await buildRoutingSubmitter(
        buildConfig({ [OWNER_A]: ownerASubmitter, [OWNER_B]: ownerBSubmitter }),
        {
          failuresByType: {
            [TxSubmitterType.GNOSIS_TX_BUILDER]: ROUTING_SENDER_SUBMIT_ATTEMPTS,
          },
        },
      );

      const error = await captureRoutingError(
        routing.submit(
          tx(OWNER_A, '0x01'),
          tx(OWNER_B, '0x02'),
          tx(STRANGER, '0x03'),
        ),
      );

      expect(error.message).to.equal(
        `Failed to submit 1 transaction(s) of sender ${OWNER_B} through the ${TxSubmitterType.GNOSIS_TX_BUILDER} submitter on ${CHAIN} after 1 of 3 bucket(s) were submitted: ${TxSubmitterType.GNOSIS_TX_BUILDER} submission failed`,
      );
      expect(
        error.completedResults.map((result) =>
          'transactionHash' in result ? result.transactionHash : undefined,
        ),
      ).to.deep.equal([`${TxSubmitterType.JSON_RPC}:0x01`]);
      expect(error.failedBucket).to.deep.equal({
        kind: RoutingBucketKind.Sender,
        sender: OWNER_B,
        submitterType: TxSubmitterType.GNOSIS_TX_BUILDER,
        transactionCount: 1,
      });
      assert(error.cause instanceof Error, 'Expected an Error cause');
      expect(error.cause.message).to.equal(
        `${TxSubmitterType.GNOSIS_TX_BUILDER} submission failed`,
      );
      expect(attempts).to.deep.equal([
        TxSubmitterType.JSON_RPC,
        ...Array<string>(ROUTING_SENDER_SUBMIT_ATTEMPTS).fill(
          TxSubmitterType.GNOSIS_TX_BUILDER,
        ),
      ]);
      expect(
        submissions.map(({ type, data }) => ({ type, data })),
      ).to.deep.equal([{ type: TxSubmitterType.JSON_RPC, data: ['0x01'] }]);
    });

    it('rebuilds a child whose build failed', async () => {
      let builds = 0;
      const routing = RoutingSenderSubmitter.fromConfig(
        buildConfig({ [OWNER_A]: ownerASubmitter }),
        MultiProvider.createTestMultiProvider(),
        {},
        async (_multiProvider, metadata) => {
          builds += 1;
          if (builds === 1) throw new Error('transient build failure');
          return idleChild(metadata.type);
        },
      );

      await routing.submit(tx(OWNER_A, '0x01'));

      expect(builds).to.equal(2);
    });

    it('reuses a child after an attempt that failed without broadcasting', async () => {
      const { routing, builds, submissions } = await buildRoutingSubmitter(
        buildConfig({ [OWNER_A]: ownerASubmitter }),
        { failuresByType: { [TxSubmitterType.JSON_RPC]: 1 } },
      );

      await routing.submit(tx(OWNER_A, '0x01'));

      expect(builds).to.deep.equal([TxSubmitterType.JSON_RPC]);
      expect(submissions.map(({ data }) => data)).to.deep.equal([['0x01']]);
    });

    it('reuses a child that completed a submission across a later failed attempt', async () => {
      let builds = 0;
      let calls = 0;
      const routing = RoutingSenderSubmitter.fromConfig(
        buildConfig({ [OWNER_A]: ownerASubmitter }),
        MultiProvider.createTestMultiProvider(),
        {},
        async (_multiProvider, metadata) => {
          builds += 1;
          return {
            txSubmitterType: metadata.type,
            submit: async () => {
              calls += 1;
              if (calls === 2) throw new Error('transient failure');
              return [];
            },
          };
        },
      );

      await routing.submit(tx(OWNER_A, '0x01'));
      await routing.submit(tx(OWNER_A, '0x02'));

      expect(calls).to.equal(3);
      expect(builds).to.equal(1);
    });

    it('builds each child once across submissions', async () => {
      const { routing, builds, submissions } = await buildRoutingSubmitter(
        buildConfig({ [OWNER_A]: ownerASubmitter }),
      );

      await routing.submit(tx(OWNER_A, '0x01'));
      await routing.submit(tx(OWNER_A, '0x02'));

      expect(builds).to.deep.equal([TxSubmitterType.JSON_RPC]);
      expect(submissions.map(({ data }) => data)).to.deep.equal([
        ['0x01'],
        ['0x02'],
      ]);
    });

    describe('a child that already broadcast transactions', () => {
      let provider: providers.JsonRpcProvider;
      let signer: Wallet;
      let multiProvider: MultiProvider;
      let sendTransaction: sinon.SinonStub;
      let handleTx: sinon.SinonStub;

      beforeEach(() => {
        provider = new providers.JsonRpcProvider('http://127.0.0.1:8545');
        signer = Wallet.createRandom().connect(provider);
        multiProvider = MultiProvider.createTestMultiProvider({
          signer,
          provider,
        });
        sandbox
          .stub(multiProvider, 'prepareTx')
          .callsFake(async (_chain, request) => request);
        sendTransaction = sandbox.stub(signer, 'sendTransaction');
        handleTx = sandbox.stub(multiProvider, 'handleTx');
      });

      function chainTx(data: string): EV5TransactionWithMetadata {
        return {
          chain: CHAIN,
          sender: OWNER_A,
          annotation: `annotation ${data}`,
          transaction: {
            chainId: multiProvider.getEvmChainId(CHAIN),
            to: OWNER_B,
            data,
          },
        };
      }

      async function buildJsonRpcRouting() {
        const routing = await getSubmitter<ProtocolType.Ethereum>(
          multiProvider,
          buildConfig({ [OWNER_A]: ownerASubmitter }),
          {},
        );
        assert(
          routing instanceof RoutingSenderSubmitter,
          `Expected a ${TxSubmitterType.ROUTING_SENDER} submitter`,
        );
        return routing;
      }

      it('does not resend the confirmed transactions of a jsonRpc child failing on a later one', async () => {
        sendTransaction
          .onFirstCall()
          .resolves(
            fakeResponse(hash('a1'), multiProvider.getEvmChainId(CHAIN)),
          )
          .onSecondCall()
          .resolves(
            fakeResponse(hash('a2'), multiProvider.getEvmChainId(CHAIN)),
          );
        handleTx
          .onFirstCall()
          .resolves(fakeReceipt(hash('a1')))
          .onSecondCall()
          .rejects(new Error('confirmation timeout'));
        const routing = await buildJsonRpcRouting();

        const error = await captureRoutingError(
          routing.submit(chainTx('0x01'), chainTx('0x02')),
        );

        expect(sendTransaction.callCount).to.equal(2);
        expect(error.completedResults).to.deep.equal([]);
        assert(
          error.cause instanceof EV5JsonRpcSubmissionError,
          'Expected the jsonRpc submission error as cause',
        );
        expect(error.cause.submittedTransactions).to.deep.equal([
          { transactionHash: hash('a1'), receipt: fakeReceipt(hash('a1')) },
          { transactionHash: hash('a2') },
        ]);
      });

      it('retries a jsonRpc child whose failure broadcast nothing', async function () {
        this.timeout(10_000);
        sendTransaction
          .onFirstCall()
          .rejects(new Error('nonce too low'))
          .onSecondCall()
          .resolves(
            fakeResponse(hash('b1'), multiProvider.getEvmChainId(CHAIN)),
          );
        handleTx.resolves(fakeReceipt(hash('b1')));
        const routing = await buildJsonRpcRouting();

        const receipts = await routing.submit(chainTx('0x01'));

        expect(sendTransaction.callCount).to.equal(2);
        expect(receipts).to.deep.equal([fakeReceipt(hash('b1'))]);
      });

      describe('through a wrapper submitter over a jsonRpc proposer', () => {
        const ORIGIN_ICA_ROUTER = '0x0000000000000000000000000000000000001ca1';
        const DESTINATION_ICA_ROUTER =
          '0x0000000000000000000000000000000000001ca2';
        const ACCESS_MANAGER = '0x00000000000000000000000000000000000000ab';
        const WARP_ROUTER = '0x0000000000000000000000000000000000000a11';
        // The caller may call it right away, unlike WARP_ROUTER that it can
        // only schedule.
        const IMMEDIATE_TARGET = '0x0000000000000000000000000000000000000a12';
        const WARP_CALL = '0xdeadbeef';
        const accessManagerInterface =
          IAccessManager__factory.createInterface();
        const timelockInterface = TimelockController__factory.createInterface();
        const jsonRpcProposer: NestedSubmitterMetadata = {
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN,
        };

        // Answers the reads of the AccessManager and the timelock: open
        // targets, no timelock delay, no existing operation. canCall lets
        // the caller call IMMEDIATE_TARGET right away and every other
        // target only after a 60s delay.
        beforeEach(() => {
          const answers: Record<string, string> = {
            [accessManagerInterface.getSighash('isTargetClosed')]:
              accessManagerInterface.encodeFunctionResult('isTargetClosed', [
                false,
              ]),
            [accessManagerInterface.getSighash('expiration')]:
              accessManagerInterface.encodeFunctionResult('expiration', [0]),
            [timelockInterface.getSighash('getMinDelay')]:
              timelockInterface.encodeFunctionResult('getMinDelay', [0]),
            [timelockInterface.getSighash('hashOperationBatch')]:
              timelockInterface.encodeFunctionResult('hashOperationBatch', [
                constants.HashZero,
              ]),
            [timelockInterface.getSighash('isOperation')]:
              timelockInterface.encodeFunctionResult('isOperation', [false]),
            [accessManagerInterface.getSighash('hashOperation')]:
              accessManagerInterface.encodeFunctionResult('hashOperation', [
                constants.HashZero,
              ]),
            [accessManagerInterface.getSighash('getSchedule')]:
              accessManagerInterface.encodeFunctionResult('getSchedule', [0]),
          };
          sandbox.stub(provider, 'call').callsFake(async (transaction) => {
            const data = await transaction.data;
            assert(typeof data === 'string', 'Expected call data');
            if (data.startsWith(accessManagerInterface.getSighash('canCall'))) {
              const [, target] = accessManagerInterface.decodeFunctionData(
                'canCall',
                data,
              );
              return accessManagerInterface.encodeFunctionResult(
                'canCall',
                eqAddress(target, IMMEDIATE_TARGET) ? [true, 0] : [false, 60],
              );
            }
            const answer = answers[data.slice(0, 10)];
            assert(answer, `Unexpected call data ${data}`);
            return answer;
          });
          sandbox.stub(provider, 'getBlock').resolves(blockAt(1));
          sandbox
            .stub(InterchainAccount.prototype, 'estimateIcaHandleGas')
            .resolves(BigNumber.from(50_000));
          sandbox
            .stub(InterchainAccount.prototype, 'getCallRemote')
            .resolves({ to: ORIGIN_ICA_ROUTER, data: '0xc0ffee00' });
        });

        interface WrapperCase {
          child: NestedSubmitterMetadata;
          destinationChain: string;
        }

        const wrappers: WrapperCase[] = [
          {
            child: {
              type: TxSubmitterType.INTERCHAIN_ACCOUNT,
              chain: CHAIN,
              owner: OWNER_A,
              destinationChain: TestChainName.test2,
              internalSubmitter: jsonRpcProposer,
            },
            destinationChain: TestChainName.test2,
          },
          {
            child: {
              type: TxSubmitterType.TIMELOCK_CONTROLLER,
              chain: CHAIN,
              timelockAddress: TIMELOCK,
              proposerSubmitter: jsonRpcProposer,
            },
            destinationChain: CHAIN,
          },
          {
            child: {
              type: TxSubmitterType.ACCESS_MANAGER,
              chain: CHAIN,
              accessManagerAddress: ACCESS_MANAGER,
              proposerSubmitter: jsonRpcProposer,
            },
            destinationChain: CHAIN,
          },
        ];

        async function submitThroughWrapper({
          child,
          destinationChain,
        }: WrapperCase): Promise<RoutingSenderSubmissionError> {
          const routing = await getSubmitter<ProtocolType.Ethereum>(
            multiProvider,
            buildConfig({ [OWNER_A]: child }),
            {
              [CHAIN]: { interchainAccountRouter: ORIGIN_ICA_ROUTER },
              [TestChainName.test2]: {
                interchainAccountRouter: DESTINATION_ICA_ROUTER,
              },
            },
          );
          return captureRoutingError(
            routing.submit({
              chain: CHAIN,
              sender: OWNER_A,
              annotation: 'warp call',
              transaction: {
                chainId: multiProvider.getEvmChainId(destinationChain),
                to: WARP_ROUTER,
                data: WARP_CALL,
              },
            }),
          );
        }

        it('keeps an AccessManager child whose proposer partially broadcast, so its later immediate calls stay deferred', async () => {
          const buildAccessManager = sandbox.spy(
            EV5AccessManagerSubmitter,
            'fromConfig',
          );
          sendTransaction.resolves(
            fakeResponse(hash('e1'), multiProvider.getEvmChainId(CHAIN)),
          );
          handleTx.rejects(new Error('reverted'));
          const routing = await getSubmitter<ProtocolType.Ethereum>(
            multiProvider,
            buildConfig({
              [OWNER_A]: {
                type: TxSubmitterType.ACCESS_MANAGER,
                chain: CHAIN,
                accessManagerAddress: ACCESS_MANAGER,
                caller: OWNER_A,
                proposerSubmitter: jsonRpcProposer,
              },
            }),
            {},
          );
          const call = (to: string, annotation: string) => ({
            chain: CHAIN,
            sender: OWNER_A,
            annotation,
            transaction: {
              chainId: multiProvider.getEvmChainId(CHAIN),
              to,
              data: WARP_CALL,
            },
          });

          const error = await captureRoutingError(
            routing.submit(call(WARP_ROUTER, 'scheduled call')),
          );
          const results = await routing.submit(
            call(IMMEDIATE_TARGET, 'immediate call'),
          );

          assert(
            error.cause instanceof EV5JsonRpcSubmissionError,
            'Expected the jsonRpc submission error as cause',
          );
          expect(error.cause.submittedTransactions).to.deep.equal([
            { transactionHash: hash('e1') },
          ]);
          expect(buildAccessManager.callCount).to.equal(1);
          expect(sendTransaction.callCount).to.equal(1);
          const accessManager = utils.getAddress(ACCESS_MANAGER);
          expect(results).to.deep.equal([
            {
              to: accessManager,
              data: accessManagerInterface.encodeFunctionData('execute', [
                IMMEDIATE_TARGET,
                WARP_CALL,
              ]),
              chainId: multiProvider.getEvmChainId(CHAIN),
              from: OWNER_A,
              annotation: `Execute immediate call via AccessManager ${accessManager}`,
            },
          ]);
        });

        it('executes the immediate call of an AccessManager child on the retry of a batch whose proposer broadcast nothing', async () => {
          const buildAccessManager = sandbox.spy(
            EV5AccessManagerSubmitter,
            'fromConfig',
          );
          const response = fakeResponse(
            hash('f1'),
            multiProvider.getEvmChainId(CHAIN),
          );
          sendTransaction
            .onCall(0)
            .resolves(response)
            .onCall(1)
            .rejects(new Error('nonce too low'))
            .onCall(2)
            .resolves(response)
            .onCall(3)
            .resolves(response);
          handleTx.resolves(fakeReceipt(hash('f1')));
          const routing = await getSubmitter<ProtocolType.Ethereum>(
            multiProvider,
            buildConfig({
              [OWNER_A]: {
                type: TxSubmitterType.ACCESS_MANAGER,
                chain: CHAIN,
                accessManagerAddress: ACCESS_MANAGER,
                caller: OWNER_A,
                proposerSubmitter: jsonRpcProposer,
              },
            }),
            {},
          );
          const call = (to: string, annotation: string) => ({
            chain: CHAIN,
            sender: OWNER_A,
            annotation,
            transaction: {
              chainId: multiProvider.getEvmChainId(CHAIN),
              to,
              data: WARP_CALL,
            },
          });

          await routing.submit(call(IMMEDIATE_TARGET, 'earlier call'));
          const results = await routing.submit(
            call(IMMEDIATE_TARGET, 'immediate call'),
            call(WARP_ROUTER, 'delayed call'),
          );

          expect(buildAccessManager.callCount).to.equal(1);
          const sent = sendTransaction.getCalls().map(({ args: [request] }) => {
            const { name, args } = accessManagerInterface.parseTransaction({
              data: String(request.data),
            });
            return `${name}:${args[0]}`;
          });
          const immediate = `execute:${utils.getAddress(IMMEDIATE_TARGET)}`;
          const delayed = `schedule:${utils.getAddress(WARP_ROUTER)}`;
          expect(sent).to.deep.equal([
            immediate,
            immediate,
            immediate,
            delayed,
          ]);
          const accessManager = utils.getAddress(ACCESS_MANAGER);
          expect(results).to.deep.equal([
            fakeReceipt(hash('f1')),
            fakeReceipt(hash('f1')),
            {
              to: accessManager,
              data: accessManagerInterface.encodeFunctionData('execute', [
                WARP_ROUTER,
                WARP_CALL,
              ]),
              chainId: multiProvider.getEvmChainId(CHAIN),
              from: OWNER_A,
              annotation: `Execute delayed call via AccessManager ${accessManager}`,
            },
          ]);
        });

        for (const wrapper of wrappers) {
          it(`does not retry a child of type ${wrapper.child.type} whose jsonRpc proposer already broadcast its transaction`, async () => {
            sendTransaction.resolves(
              fakeResponse(hash('c1'), multiProvider.getEvmChainId(CHAIN)),
            );
            handleTx.rejects(new Error('reverted'));

            const error = await submitThroughWrapper(wrapper);

            expect(sendTransaction.callCount).to.equal(1);
            assert(
              error.cause instanceof EV5JsonRpcSubmissionError,
              'Expected the unwrapped jsonRpc submission error as cause',
            );
            expect(error.cause.submittedTransactions).to.deep.equal([
              { transactionHash: hash('c1') },
            ]);
          });

          it(`retries a child of type ${wrapper.child.type} whose jsonRpc proposer broadcast nothing`, async function () {
            this.timeout(10_000);
            sendTransaction.rejects(new Error('nonce too low'));

            const error = await submitThroughWrapper(wrapper);

            expect(sendTransaction.callCount).to.equal(
              ROUTING_SENDER_SUBMIT_ATTEMPTS,
            );
            assert(
              error.cause instanceof EV5JsonRpcSubmissionError,
              'Expected the unwrapped jsonRpc submission error as cause',
            );
            expect(error.cause.submittedTransactions).to.deep.equal([]);
          });
        }
      });
    });

    describe('the attempts of a failing bucket', () => {
      interface ProtocolAttemptCase {
        name: string;
        chain: string;
        sender: Address;
        child: NestedSubmitterMetadata;
        expectedAttempts: number;
      }

      const protocolCases: ProtocolAttemptCase[] = [
        {
          name: 'attempts an AltVM jsonRpc child once',
          chain: testCosmosChain.name,
          sender: COSMOS_OWNER,
          child: {
            type: TxSubmitterType.JSON_RPC,
            chain: testCosmosChain.name,
          },
          expectedAttempts: 1,
        },
        {
          name: 'attempts an AltVM impersonatedAccount child once',
          chain: testCosmosChain.name,
          sender: COSMOS_OWNER,
          child: {
            type: TxSubmitterType.IMPERSONATED_ACCOUNT,
            chain: testCosmosChain.name,
            userAddress: COSMOS_OWNER,
          },
          expectedAttempts: 1,
        },
        {
          name: 'retries an AltVM child of another type',
          chain: testCosmosChain.name,
          sender: COSMOS_OWNER,
          child: {
            type: TxSubmitterType.GNOSIS_TX_BUILDER,
            chain: testCosmosChain.name,
            safeAddress: SAFE_B,
            version: '1.0',
          },
          expectedAttempts: ROUTING_SENDER_SUBMIT_ATTEMPTS,
        },
        {
          name: 'retries an EVM jsonRpc child failing without a broadcast',
          chain: CHAIN,
          sender: OWNER_A,
          child: ownerASubmitter,
          expectedAttempts: ROUTING_SENDER_SUBMIT_ATTEMPTS,
        },
      ];

      for (const {
        name,
        chain,
        sender,
        child,
        expectedAttempts,
      } of protocolCases) {
        it(name, async function () {
          this.timeout(10_000);
          let attempts = 0;
          const routing = RoutingSenderSubmitter.fromConfig(
            buildConfig({ [sender]: child }, chain),
            multiProtocolProvider(),
            {},
            async (_multiProvider, metadata) => ({
              txSubmitterType: metadata.type,
              submit: async () => {
                attempts += 1;
                throw new Error('child failed');
              },
            }),
          );

          await expect(
            routing.submit(tx(sender, '0x01', chain)),
          ).to.be.rejectedWith(RoutingSenderSubmissionError);
          expect(attempts).to.equal(expectedAttempts);
        });
      }
    });

    it('logs the results of the completed buckets and the transactions the failed one sent, without the child metadata', async () => {
      const PRIVATE_KEY = hash('5e');
      const keyedChild: NestedSubmitterMetadata = {
        type: TxSubmitterType.TIMELOCK_CONTROLLER,
        chain: CHAIN,
        timelockAddress: TIMELOCK,
        proposerSubmitter: {
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN,
          privateKey: PRIVATE_KEY,
        },
      };
      const executeTx = { to: TIMELOCK, data: '0xe38335e5' };
      const multiProvider = MultiProvider.createTestMultiProvider();
      const safePayload = {
        version: '1.0',
        chainId: String(test1.chainId),
        meta: { createdFromSafeAddress: SAFE_B },
        transactions: [{ to: OWNER_A, value: '0', data: '0x02' }],
      };
      const builder = new EV5GnosisSafeTxBuilder(
        multiProvider,
        { chain: CHAIN, safeAddress: SAFE_B, version: '1.0' },
        Object.create(null),
        Object.create(null),
      );
      sandbox.stub(builder, 'submit').resolves(safePayload);
      const factories: Record<string, SubmitterFactory> = {
        [TxSubmitterType.TIMELOCK_CONTROLLER]: () => ({
          txSubmitterType: TxSubmitterType.TIMELOCK_CONTROLLER,
          submit: async () => [fakeReceipt(hash('d1')), executeTx],
        }),
        [TxSubmitterType.GNOSIS_TX_BUILDER]: () => builder,
        [TxSubmitterType.IMPERSONATED_ACCOUNT]: () => ({
          txSubmitterType: TxSubmitterType.IMPERSONATED_ACCOUNT,
          submit: async () => {
            throw new EV5JsonRpcSubmissionError(
              'partially broadcast',
              [{ transactionHash: hash('d3') }],
              new Error('reverted'),
            );
          },
        }),
      };
      const routing = await getSubmitter<ProtocolType.Ethereum>(
        multiProvider,
        buildConfig({ [OWNER_A]: keyedChild, [OWNER_B]: ownerBSubmitter }),
        {},
        { [ProtocolType.Ethereum]: factories },
      );

      const error = await captureRoutingError(
        routing.submit(
          tx(OWNER_A, '0x01'),
          tx(OWNER_B, '0x02'),
          tx(STRANGER, '0x03'),
        ),
      );

      expect(error.completedResults).to.deep.equal([
        fakeReceipt(hash('d1')),
        executeTx,
        safePayload,
      ]);
      const errors = logLines
        .map((line) => JSON.parse(line))
        .filter(({ level }) => level === 50)
        .map(({ msg }) => msg);
      expect(errors).to.deep.equal([
        `The ${TxSubmitterType.IMPERSONATED_ACCOUNT} submitter of the fallback on ${CHAIN} failed after 2 of 3 bucket(s) were submitted. Completed buckets: ${TxSubmitterType.TIMELOCK_CONTROLLER} for sender ${OWNER_A}: [${hash('d1')}, unsent transaction to ${TIMELOCK}]; ${TxSubmitterType.GNOSIS_TX_BUILDER} for sender ${OWNER_B}: [Safe Transaction Builder payload for Safe ${SAFE_B} (1 transaction(s))]; already sent by the failed bucket: [${hash('d3')}]`,
      ]);
      expect(logLines.some((line) => line.includes(PRIVATE_KEY))).to.equal(
        false,
      );
      expect(error.message.includes(PRIVATE_KEY)).to.equal(false);
    });

    it('is not re-run by an outer retry', async function () {
      this.timeout(10_000);
      const { routing, attempts } = await buildRoutingSubmitter(
        buildConfig({ [OWNER_A]: ownerASubmitter }),
        {
          failuresByType: {
            [TxSubmitterType.JSON_RPC]: ROUTING_SENDER_SUBMIT_ATTEMPTS + 1,
          },
        },
      );

      await expect(
        retryAsync(() => routing.submit(tx(OWNER_A, '0x01')), 3, 1),
      ).to.be.rejectedWith(RoutingSenderSubmissionError);
      expect(attempts).to.have.lengthOf(ROUTING_SENDER_SUBMIT_ATTEMPTS);
    });
  });
});

describe('eqSenderAddress', () => {
  interface Case {
    name: string;
    protocol: ProtocolType;
    a: Address;
    b: Address;
    expected: boolean;
  }

  const cases: Case[] = [
    {
      name: 'matches EVM addresses in another casing',
      protocol: ProtocolType.Ethereum,
      a: OWNER_A,
      b: OWNER_A.toLowerCase(),
      expected: true,
    },
    {
      name: 'rejects different EVM addresses',
      protocol: ProtocolType.Ethereum,
      a: OWNER_A,
      b: OWNER_B,
      expected: false,
    },
    {
      name: 'matches a Tron base58 address and its EVM hex form',
      protocol: ProtocolType.Tron,
      a: TRON_OWNER_BASE58,
      b: TRON_OWNER,
      expected: true,
    },
    {
      name: 'rejects a Tron base58 address and the hex form of another',
      protocol: ProtocolType.Tron,
      a: TRON_OTHER_BASE58,
      b: TRON_OWNER,
      expected: false,
    },
    {
      name: 'matches a Starknet address padded to another length',
      protocol: ProtocolType.Starknet,
      a: STARKNET_UNPADDED,
      b: STARKNET_PADDED,
      expected: true,
    },
    {
      name: 'rejects different Sealevel addresses that differ only in casing',
      protocol: ProtocolType.Sealevel,
      a: SEALEVEL_OWNER,
      b: SEALEVEL_OTHER,
      expected: false,
    },
  ];

  for (const { name, protocol, a, b, expected } of cases) {
    it(name, () => {
      expect(eqSenderAddress(protocol, a, b)).to.equal(expected);
    });
  }
});
