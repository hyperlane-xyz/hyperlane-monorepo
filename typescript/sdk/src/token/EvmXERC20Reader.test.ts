import { expect } from 'chai';
import { BigNumber, providers, utils } from 'ethers';
import sinon from 'sinon';

import { Address, ProtocolType, assert } from '@hyperlane-xyz/utils';

import { ChainMetadata, RpcUrl } from '../metadata/chainMetadataTypes.js';
import { MultiProvider } from '../providers/MultiProvider.js';
import { HyperlaneJsonRpcProvider } from '../providers/SmartProvider/HyperlaneJsonRpcProvider.js';
import { ProviderMethod } from '../providers/SmartProvider/ProviderMethods.js';
import { EvmEventLogsReader } from '../rpc/evm/EvmEventLogsReader.js';
import {
  errorStringRevertError,
  ethersCallExceptionWithNestedError,
  missingSelectorError,
  networkError,
} from '../test/errors.js';

import { DEFAULT_CONTRACT_READ_CONCURRENCY } from '../consts/concurrency.js';

import { EvmXERC20Reader } from './EvmXERC20Reader.js';
import {
  EvmXERC20AevoAdapter,
  EvmXERC20VSAdapter,
} from './adapters/EvmTokenAdapter.js';
import {
  AevoMintAuthority,
  RateLimitMidPoint,
} from './adapters/ITokenAdapter.js';
import { AevoXERC20Limits, VeloXERC20Limits } from './xerc20-limits.js';
import { XERC20AevoCapType, XERC20Type } from './types.js';
import { CONFIGURATION_CHANGED_EVENT_SELECTOR } from './xerc20-abi.js';

const CHAIN_NAME = 'paginatedchain';
const CHAIN_ID = 31_337_000;
const RPC_URL = 'http://provider';
const XERC20_ADDRESS = '0x0000000000000000000000000000000000000abc';
const LATEST_BLOCK = 100;
const MAX_BLOCK_RANGE = 5;
// The xERC20 has no code before this block, which is what the deployment block
// search reads to place the lower bound of the scan.
const DEPLOYMENT_BLOCK = 8;
const CONTRACT_BYTECODE = '0x60806040';

// Configured once, early enough in the chain's history that a scan reaching
// only the most recent maxBlockRange * 10 blocks would miss it.
const BRIDGE_ONLY_EARLY = '0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa';
const BRIDGE_RECENT = '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB';
const BRIDGE_DEACTIVATED = '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC';
// Configured early and reconfigured recently.
const BRIDGE_RECONFIGURED = '0xDDdDddDdDdddDDddDDddDDDDdDdDDdDDdDDDDDDd';

type BlockTag = number | 'latest' | 'earliest';

interface RawLog {
  address: string;
  blockHash: string;
  blockNumber: string;
  data: string;
  logIndex: string;
  removed: boolean;
  topics: string[];
  transactionHash: string;
  transactionIndex: string;
}

function configurationChangedLog(params: {
  bridge: Address;
  bufferCap: number;
  rateLimitPerSecond: number;
  blockNumber: number;
}): RawLog {
  return {
    address: XERC20_ADDRESS,
    blockHash: utils.hexZeroPad(utils.hexValue(params.blockNumber), 32),
    blockNumber: utils.hexValue(params.blockNumber),
    data: utils.defaultAbiCoder.encode(
      ['uint112', 'uint128'],
      [params.bufferCap, params.rateLimitPerSecond],
    ),
    logIndex: '0x0',
    removed: false,
    topics: [
      CONFIGURATION_CHANGED_EVENT_SELECTOR,
      utils.hexZeroPad(params.bridge.toLowerCase(), 32),
    ],
    transactionHash: utils.hexZeroPad(utils.hexValue(params.blockNumber), 32),
    transactionIndex: '0x0',
  };
}

const CONFIGURATION_LOGS: RawLog[] = [
  configurationChangedLog({
    bridge: BRIDGE_ONLY_EARLY,
    bufferCap: 1_000,
    rateLimitPerSecond: 10,
    blockNumber: 10,
  }),
  configurationChangedLog({
    bridge: BRIDGE_RECONFIGURED,
    bufferCap: 2_000,
    rateLimitPerSecond: 20,
    blockNumber: 20,
  }),
  configurationChangedLog({
    bridge: BRIDGE_RECENT,
    bufferCap: 3_000,
    rateLimitPerSecond: 30,
    blockNumber: 60,
  }),
  configurationChangedLog({
    bridge: BRIDGE_DEACTIVATED,
    bufferCap: 4_000,
    rateLimitPerSecond: 40,
    blockNumber: 70,
  }),
  configurationChangedLog({
    bridge: BRIDGE_RECONFIGURED,
    bufferCap: 5_000,
    rateLimitPerSecond: 50,
    blockNumber: 80,
  }),
  configurationChangedLog({
    bridge: BRIDGE_DEACTIVATED,
    bufferCap: 0,
    rateLimitPerSecond: 0,
    blockNumber: 90,
  }),
];

function decodeBlockTag(tag: unknown): BlockTag {
  if (tag === 'latest' || tag === 'earliest') return tag;
  assert(
    typeof tag === 'string',
    `Expected a hex block tag, got ${typeof tag}`,
  );
  return BigNumber.from(tag).toNumber();
}

function resolveBlockTag(tag: BlockTag): number {
  if (tag === 'latest') return LATEST_BLOCK;
  if (tag === 'earliest') return 0;
  return tag;
}

// Records the block windows the transport was asked to serve and answers each
// one with the fixture logs that fall inside it. eth_getCode is answered from
// DEPLOYMENT_BLOCK so the reader's deployment block search has something to
// converge on.
function stubTransport(): Array<[BlockTag, BlockTag]> {
  const served: Array<[BlockTag, BlockTag]> = [];
  sinon.stub(providers.JsonRpcProvider.prototype, 'perform').callsFake(
    async (
      method: string,
      params: {
        blockTag?: unknown;
        filter?: { fromBlock?: unknown; toBlock?: unknown };
      },
    ) => {
      if (method === ProviderMethod.GetBlockNumber) return LATEST_BLOCK;
      if (method === ProviderMethod.GetCode) {
        const block = resolveBlockTag(decodeBlockTag(params.blockTag));
        return block >= DEPLOYMENT_BLOCK ? CONTRACT_BYTECODE : '0x';
      }
      if (method !== ProviderMethod.GetLogs) {
        throw new Error(`Unexpected method ${method}`);
      }
      if (!params.filter) throw new Error('Missing log filter');
      const window: [BlockTag, BlockTag] = [
        decodeBlockTag(params.filter.fromBlock),
        decodeBlockTag(params.filter.toBlock),
      ];
      served.push(window);

      const fromBlock = resolveBlockTag(window[0]);
      const toBlock = resolveBlockTag(window[1]);
      return CONFIGURATION_LOGS.filter((log) => {
        const blockNumber = BigNumber.from(log.blockNumber).toNumber();
        return blockNumber >= fromBlock && blockNumber <= toBlock;
      });
    },
  );
  return served;
}

function createReader(pagination: RpcUrl['pagination']): EvmXERC20Reader {
  const metadata: ChainMetadata = {
    chainId: CHAIN_ID,
    domainId: CHAIN_ID,
    name: CHAIN_NAME,
    protocol: ProtocolType.Ethereum,
    rpcUrls: [{ http: RPC_URL, pagination }],
  };
  const multiProvider = new MultiProvider({ [CHAIN_NAME]: metadata });
  multiProvider.setProvider(
    CHAIN_NAME,
    new HyperlaneJsonRpcProvider(
      { http: RPC_URL, pagination },
      { chainId: CHAIN_ID, name: CHAIN_NAME },
    ),
  );
  return new EvmXERC20Reader(multiProvider, CHAIN_NAME);
}

const OVERRIDE_BRIDGE: Address = '0xEeEeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const LIMIT_BRIDGES: Address[] = Array.from(
  { length: 12 },
  (_value, index) =>
    `0x${(index + 1).toString(16).padStart(2, '0').repeat(20)}`,
);

function createLimitsReader(
  concurrency?: number,
  ReaderClass: typeof EvmXERC20Reader = EvmXERC20Reader,
): EvmXERC20Reader {
  const rpcUrl: RpcUrl = { http: RPC_URL, concurrency };
  const metadata: ChainMetadata = {
    chainId: CHAIN_ID,
    domainId: CHAIN_ID,
    name: CHAIN_NAME,
    protocol: ProtocolType.Ethereum,
    rpcUrls: [rpcUrl],
  };
  const multiProvider = new MultiProvider({ [CHAIN_NAME]: metadata });
  multiProvider.setProvider(
    CHAIN_NAME,
    new HyperlaneJsonRpcProvider(rpcUrl, {
      chainId: CHAIN_ID,
      name: CHAIN_NAME,
    }),
  );
  return new ReaderClass(multiProvider, CHAIN_NAME);
}

function rateLimits(bufferCap: bigint): RateLimitMidPoint {
  return {
    rateLimitPerSecond: 1n,
    bufferCap,
    lastBufferUsedTime: 0,
    bufferStored: 0n,
    midPoint: 0n,
  };
}

describe('EvmXERC20Reader', () => {
  beforeEach(() => {
    // The chain declares no block explorer, so the reader is RPC only and any
    // fetch would be an unintended network call.
    sinon
      .stub(globalThis, 'fetch')
      .rejects(new Error('Unexpected network request'));
  });

  afterEach(() => sinon.restore());

  describe('readOnChainBridges', () => {
    interface BridgeScanCase {
      name: string;
      pagination: RpcUrl['pagination'];
      expectedWindows: Array<[BlockTag, BlockTag]>;
      expectedBridges: Address[];
    }

    const cases: BridgeScanCase[] = [
      {
        // The scan starts at the deployment block rather than block 0 and the
        // transport serves every window between it and the head, so a bridge
        // configured only in the first of them is still reported. The 93 block
        // span is refused as more sub-queries than one request issues and the
        // pagination halves it, so it arrives as two chunks of 46 blocks and
        // the trailing block, each chunk split into windows of five.
        name: 'returns bridges configured before the last maxBlockRange * 10 blocks',
        pagination: { maxBlockRange: MAX_BLOCK_RANGE },
        expectedWindows: [
          [8, 12],
          [13, 17],
          [18, 22],
          [23, 27],
          [28, 32],
          [33, 37],
          [38, 42],
          [43, 47],
          [48, 52],
          [53, 53],
          [54, 58],
          [59, 63],
          [64, 68],
          [69, 73],
          [74, 78],
          [79, 83],
          [84, 88],
          [89, 93],
          [94, 98],
          [99, 99],
          [100, 100],
        ],
        expectedBridges: [
          BRIDGE_ONLY_EARLY,
          BRIDGE_RECENT,
          BRIDGE_RECONFIGURED,
        ],
      },
      {
        name: 'returns every active bridge when the RPC declares no pagination',
        pagination: undefined,
        expectedWindows: [[8, 100]],
        expectedBridges: [
          BRIDGE_ONLY_EARLY,
          BRIDGE_RECENT,
          BRIDGE_RECONFIGURED,
        ],
      },
    ];

    for (const testCase of cases) {
      it(testCase.name, async () => {
        const served = stubTransport();
        const reader = createReader(testCase.pagination);

        const bridges = await reader.readOnChainBridges(
          XERC20_ADDRESS,
          XERC20Type.Velo,
        );

        expect(served).to.deep.equal(testCase.expectedWindows);
        expect(bridges).to.have.members(testCase.expectedBridges);
      });
    }

    it('reads the ConfigurationChanged logs with the xERC20 scan block range', async () => {
      const fromConfig = sinon.spy(EvmEventLogsReader, 'fromConfig');
      const getLogsByTopic = sinon
        .stub(EvmEventLogsReader.prototype, 'getLogsByTopic')
        .resolves([]);
      const reader = createReader({ maxBlockRange: MAX_BLOCK_RANGE });

      const bridges = await reader.readOnChainBridges(
        XERC20_ADDRESS,
        XERC20Type.Velo,
      );

      expect(bridges).to.deep.equal([]);
      expect(fromConfig.calledOnce).to.be.true;
      expect(fromConfig.firstCall.args[0]).to.deep.equal({
        chain: CHAIN_NAME,
        paginationBlockRange: 1_000_000,
      });
      expect(
        getLogsByTopic.calledOnceWithExactly({
          contractAddress: XERC20_ADDRESS,
          eventTopic: CONFIGURATION_CHANGED_EVENT_SELECTOR,
        }),
      ).to.be.true;
    });

    it('reads no logs for a Standard XERC20', async () => {
      const fromConfig = sinon.spy(EvmEventLogsReader, 'fromConfig');
      const reader = createReader({ maxBlockRange: MAX_BLOCK_RANGE });

      const bridges = await reader.readOnChainBridges(
        XERC20_ADDRESS,
        XERC20Type.Standard,
      );

      expect(bridges).to.deep.equal([]);
      expect(fromConfig.notCalled).to.be.true;
    });

    it('reads no logs for an Aevo XERC20', async () => {
      const fromConfig = sinon.spy(EvmEventLogsReader, 'fromConfig');
      const reader = createReader({ maxBlockRange: MAX_BLOCK_RANGE });

      const bridges = await reader.readOnChainBridges(
        XERC20_ADDRESS,
        XERC20Type.Aevo,
      );

      expect(bridges).to.deep.equal([]);
      expect(fromConfig.notCalled).to.be.true;
    });
  });
  describe('readLimits', () => {
    // What the token keeps is mapped to limits by toAevoLimits, which its own
    // table covers; this is the read through the reader.
    it('reads the authority and cap of each bridge of an Aevo XERC20', async () => {
      const [otherBridge] = LIMIT_BRIDGES;
      const getMintAuthority = sinon.stub(
        EvmXERC20AevoAdapter.prototype,
        'getMintAuthority',
      );
      getMintAuthority
        .withArgs(OVERRIDE_BRIDGE)
        .resolves({ authorized: true, cap: 5_000_000n });
      getMintAuthority
        .withArgs(otherBridge)
        .resolves({ authorized: false, cap: 1000n });

      const limits = await createLimitsReader().readLimits(
        XERC20_ADDRESS,
        [OVERRIDE_BRIDGE, otherBridge],
        XERC20Type.Aevo,
      );

      expect(limits).to.deep.equal({
        [OVERRIDE_BRIDGE]: {
          type: XERC20Type.Aevo,
          authorized: true,
          cap: { type: XERC20AevoCapType.Raw, value: '5000000' },
        },
        [otherBridge]: { type: XERC20Type.Aevo, authorized: false },
      });
    });

    it('reports what a subclass override returns for an Aevo XERC20', async () => {
      class OverridingReader extends EvmXERC20Reader {
        protected override toAevoLimits(
          authority: AevoMintAuthority,
        ): AevoXERC20Limits {
          return authority.authorized
            ? {
                type: XERC20Type.Aevo,
                authorized: true,
                cap: {
                  type: XERC20AevoCapType.Raw,
                  value: `overridden-${authority.cap}`,
                },
              }
            : { type: XERC20Type.Aevo, authorized: false };
        }
      }

      sinon
        .stub(EvmXERC20AevoAdapter.prototype, 'getMintAuthority')
        .resolves({ authorized: true, cap: 7n });

      const limits = await createLimitsReader(
        undefined,
        OverridingReader,
      ).readLimits(XERC20_ADDRESS, [OVERRIDE_BRIDGE], XERC20Type.Aevo);

      expect(limits).to.deep.equal({
        [OVERRIDE_BRIDGE]: {
          type: XERC20Type.Aevo,
          authorized: true,
          cap: { type: XERC20AevoCapType.Raw, value: 'overridden-7' },
        },
      });
    });

    // The conversions are protected on a root-exported class, so an override is
    // part of what the class promises. Reading through the module functions
    // directly would leave one silently uncalled.
    it('reports what a subclass override returns', async () => {
      class OverridingReader extends EvmXERC20Reader {
        protected override toVeloLimits(
          rateLimit: RateLimitMidPoint,
        ): VeloXERC20Limits {
          return {
            type: XERC20Type.Velo,
            bufferCap: `overridden-${rateLimit.bufferCap}`,
            rateLimitPerSecond: 'overridden',
          };
        }
      }

      sinon
        .stub(EvmXERC20VSAdapter.prototype, 'getRateLimits')
        .resolves(rateLimits(7n));
      const multiProvider = new MultiProvider({
        [CHAIN_NAME]: {
          chainId: CHAIN_ID,
          domainId: CHAIN_ID,
          name: CHAIN_NAME,
          protocol: ProtocolType.Ethereum,
          rpcUrls: [{ http: RPC_URL }],
        },
      });
      multiProvider.setProvider(
        CHAIN_NAME,
        new HyperlaneJsonRpcProvider(
          { http: RPC_URL },
          { chainId: CHAIN_ID, name: CHAIN_NAME },
        ),
      );

      const limits = await new OverridingReader(
        multiProvider,
        CHAIN_NAME,
      ).readLimits(XERC20_ADDRESS, [OVERRIDE_BRIDGE], XERC20Type.Velo);

      expect(limits).to.deep.equal({
        [OVERRIDE_BRIDGE]: {
          type: XERC20Type.Velo,
          bufferCap: 'overridden-7',
          rateLimitPerSecond: 'overridden',
        },
      });
    });

    interface ConcurrencyCase {
      name: string;
      configured?: number;
      expectedPeak: number;
    }

    // Discovery hands over every address the token ever announced, so an
    // unbounded read opens that whole history at once against one provider.
    const concurrencyCases: ConcurrencyCase[] = [
      {
        name: 'reads no more bridges at once than the chain allows',
        configured: 3,
        expectedPeak: 3,
      },
      {
        name: 'reads one bridge at a time when the chain configures nothing',
        expectedPeak: DEFAULT_CONTRACT_READ_CONCURRENCY,
      },
    ];

    for (const testCase of concurrencyCases) {
      it(testCase.name, async () => {
        let inFlight = 0;
        let peak = 0;
        sinon
          .stub(EvmXERC20VSAdapter.prototype, 'getRateLimits')
          .callsFake(async () => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            await new Promise((resolve) => setImmediate(resolve));
            inFlight -= 1;
            return rateLimits(1n);
          });

        const limits = await createLimitsReader(testCase.configured).readLimits(
          XERC20_ADDRESS,
          LIMIT_BRIDGES,
          XERC20Type.Velo,
        );

        expect(Object.keys(limits)).to.have.members(LIMIT_BRIDGES);
        expect(peak).to.equal(testCase.expectedPeak);
      });
    }
  });

  describe('readOwner', () => {
    const OWNER: Address = '0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa';
    const transportFailure = () =>
      ethersCallExceptionWithNestedError(
        Object.assign(new Error('Too Many Requests'), {
          code: 'SERVER_ERROR',
          status: 429,
          data: '0x',
        }),
      );

    interface MissingGetterCase {
      name: string;
      answer: () => Promise<string>;
    }

    // What a node answers when the token has no owner() to call.
    const missingGetterCases: MissingGetterCase[] = [
      {
        name: 'a revert without data',
        answer: () => Promise.reject(missingSelectorError()),
      },
      {
        name: 'an empty return',
        answer: () => Promise.resolve('0x'),
      },
    ];

    for (const c of missingGetterCases) {
      it(`reads no owner for a token that answers owner() with ${c.name}`, async () => {
        const reader = createLimitsReader();
        sinon.stub(reader.provider, 'call').callsFake(c.answer);

        expect(await reader.readOwner(XERC20_ADDRESS)).to.equal(undefined);
      });
    }

    interface FailureCase {
      name: string;
      error: () => Error;
    }

    // A failure to reach the token says nothing of whether it has an owner, and
    // an owner read as absent is an ownership change that is silently dropped.
    // An empty response of the provider is one of them: it is no answer of the
    // token.
    const failureCases: FailureCase[] = [
      { name: 'a transport failure', error: transportFailure },
      {
        name: 'an empty response from the provider',
        error: () => new Error('Invalid response from provider'),
      },
      { name: 'a network error', error: networkError },
      { name: 'a revert with a reason', error: errorStringRevertError },
    ];

    for (const c of failureCases) {
      it(`rejects with ${c.name} instead of reading no owner`, async () => {
        const reader = createLimitsReader();
        const error = c.error();
        sinon.stub(reader.provider, 'call').rejects(error);

        let thrown: unknown;
        try {
          await reader.readOwner(XERC20_ADDRESS);
        } catch (e) {
          thrown = e;
        }

        expect(thrown).to.equal(error);
      });
    }

    it('reads the owner of the token as a checksummed address', async () => {
      const reader = createLimitsReader();
      sinon
        .stub(reader.provider, 'call')
        .resolves(utils.defaultAbiCoder.encode(['address'], [OWNER]));

      expect(await reader.readOwner(XERC20_ADDRESS)).to.equal(
        utils.getAddress(OWNER),
      );
    });
  });
});
