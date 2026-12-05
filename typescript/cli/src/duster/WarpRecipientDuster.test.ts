import { expect } from 'chai';
import { BigNumber, Wallet, constants, providers, utils } from 'ethers';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';

import { TokenRouter__factory } from '@hyperlane-xyz/core';
import { PartialRegistry } from '@hyperlane-xyz/registry';
import {
  type ChainMap,
  type ChainMetadata,
  MultiProtocolProvider,
  MultiProvider,
  type NormalizedScale,
  TokenStandard,
  type WarpCoreConfig,
} from '@hyperlane-xyz/sdk';
import { ProtocolType, addressToBytes32 } from '@hyperlane-xyz/utils';

import { resolveChains } from '../context/strategies/chain/chainResolver.js';
import { duster as dusterCommand } from '../commands/warp.js';

import {
  WarpRecipientDuster,
  decodeEvmRecipientBytes32,
  resolveConfirmedBlockNumber,
} from './WarpRecipientDuster.js';
import { runWarpRouteDuster } from './runner.js';
import {
  MAX_TIMER_DELAY_MS,
  MAX_UINT32_DOMAIN,
  buildDusterChainTargets,
  loadDusterConfigFile,
} from './types.js';

const ROUTER_IFACE = TokenRouter__factory.createInterface();
const SCALE_NUMERATOR_SIGHASH = ROUTER_IFACE.getSighash('scaleNumerator');
const SCALE_DENOMINATOR_SIGHASH = ROUTER_IFACE.getSighash('scaleDenominator');

const ROUTER_ADDR_A = '0x1111111111111111111111111111111111111111';
const ROUTER_ADDR_B = '0x2222222222222222222222222222222222222222';
const RECIPIENT_ALICE = '0x3333333333333333333333333333333333333333';
const RECIPIENT_BOB = '0x4444444444444444444444444444444444444444';
const RECIPIENT_CAROL = '0x5555555555555555555555555555555555555555';
const FUNDER_ADDRESS = '0x9999999999999999999999999999999999999999';

function makeHash(byteHex: string): string {
  return '0x' + byteHex.padStart(2, '0').repeat(32);
}

interface MockTransferLogInput {
  routerAddress?: string;
  originDomain: number;
  recipientBytes32: string;
  amountOrId: bigint;
  blockNumber: number;
  logIndex?: number;
  txHashByte?: string;
}

function encodeReceivedTransferLog(input: MockTransferLogInput): providers.Log {
  const encoded = ROUTER_IFACE.encodeEventLog(
    ROUTER_IFACE.getEvent('ReceivedTransferRemote'),
    [
      input.originDomain,
      input.recipientBytes32,
      BigNumber.from(input.amountOrId),
    ],
  );
  return {
    blockNumber: input.blockNumber,
    blockHash: makeHash('aa'),
    transactionIndex: 0,
    removed: false,
    address: utils.getAddress(input.routerAddress ?? ROUTER_ADDR_A),
    data: encoded.data,
    topics: encoded.topics,
    transactionHash: makeHash(input.txHashByte ?? 'bb'),
    logIndex: input.logIndex ?? 0,
  };
}

class MockDusterProvider extends providers.BaseProvider {
  public currentBlockNumber: number;
  public finalizedBlockNumber: number | null = null;
  public throwOnFinalizedTag = false;
  public throwOnGetLogs = false;
  public gasPriceWei = 1_000_000_000n;
  public estimatedGasLimit = 21_000n;
  public logs: providers.Log[] = [];
  public routerScales = new Map<string, NormalizedScale>();
  public onGetLogsHook?: () => Promise<void>;
  public getLogsCalls: Array<{
    fromBlock: number;
    toBlock: number;
    address: string;
  }> = [];
  public balances = new Map<string, bigint>();

  constructor(initialBlock = 100) {
    super({ name: 'mock', chainId: 1337 });
    this.currentBlockNumber = initialBlock;
    this.balances.set(
      FUNDER_ADDRESS.toLowerCase(),
      utils.parseEther('10').toBigInt(),
    );
  }

  setBalance(address: string, wei: bigint): void {
    this.balances.set(address.toLowerCase(), wei);
  }

  getStoredBalance(address: string): bigint {
    return this.balances.get(address.toLowerCase()) ?? 0n;
  }

  setRouterScale(address: string, scale: NormalizedScale): void {
    this.routerScales.set(address.toLowerCase(), scale);
  }

  override async getBlockNumber(): Promise<number> {
    return this.currentBlockNumber;
  }

  override async getGasPrice(): Promise<BigNumber> {
    return BigNumber.from(this.gasPriceWei);
  }

  override async estimateGas(
    _transaction: utils.Deferrable<providers.TransactionRequest>,
  ): Promise<BigNumber> {
    return BigNumber.from(this.estimatedGasLimit);
  }

  override async call(
    transaction: utils.Deferrable<providers.TransactionRequest>,
  ): Promise<string> {
    const resolvedTo = String((await transaction.to) ?? '').toLowerCase();
    const resolvedData = String((await transaction.data) ?? '');
    const scale = this.routerScales.get(resolvedTo) ?? {
      numerator: 1n,
      denominator: 1n,
    };
    if (resolvedData.startsWith(SCALE_NUMERATOR_SIGHASH)) {
      return utils.defaultAbiCoder.encode(['uint256'], [scale.numerator]);
    }
    if (resolvedData.startsWith(SCALE_DENOMINATOR_SIGHASH)) {
      return utils.defaultAbiCoder.encode(['uint256'], [scale.denominator]);
    }
    throw new Error(`Unexpected eth_call data ${resolvedData} in unit test`);
  }

  override async getBlock(
    blockHashOrBlockTag: providers.BlockTag | Promise<providers.BlockTag>,
  ): Promise<providers.Block> {
    const tag = await blockHashOrBlockTag;
    const makeBlock = (num: number): providers.Block => ({
      hash: makeHash('dd'),
      parentHash: makeHash('ee'),
      number: num,
      timestamp: 1_700_000_000,
      nonce: '0x0000000000000000',
      difficulty: 0,
      _difficulty: BigNumber.from(0),
      gasLimit: BigNumber.from(30_000_000),
      gasUsed: BigNumber.from(0),
      miner: constants.AddressZero,
      extraData: '0x',
      transactions: [],
    });
    if (tag === 'finalized' || tag === 'safe') {
      if (this.throwOnFinalizedTag) {
        throw new Error(`Unsupported block tag: ${String(tag)}`);
      }
      if (this.finalizedBlockNumber === null) {
        return makeBlock(-1);
      }
      return makeBlock(this.finalizedBlockNumber);
    }
    const num = typeof tag === 'number' ? tag : this.currentBlockNumber;
    return makeBlock(num);
  }

  override async getBalance(
    addressOrName: string | Promise<string>,
  ): Promise<BigNumber> {
    const resolved = await addressOrName;
    return BigNumber.from(this.getStoredBalance(resolved));
  }

  override async getLogs(filter: providers.Filter): Promise<providers.Log[]> {
    if (this.onGetLogsHook) {
      await this.onGetLogsHook();
    }
    if (this.throwOnGetLogs) {
      throw new Error('Simulated RPC getLogs failure');
    }
    const fromBlock =
      typeof filter.fromBlock === 'number' ? filter.fromBlock : 0;
    const toBlock =
      typeof filter.toBlock === 'number'
        ? filter.toBlock
        : this.currentBlockNumber;
    const targetAddr =
      typeof filter.address === 'string' ? filter.address.toLowerCase() : '';
    this.getLogsCalls.push({ fromBlock, toBlock, address: targetAddr });

    const topic0 = Array.isArray(filter.topics) ? filter.topics[0] : undefined;
    return this.logs.filter((log) => {
      if (log.blockNumber < fromBlock || log.blockNumber > toBlock) {
        return false;
      }
      if (targetAddr && log.address.toLowerCase() !== targetAddr) {
        return false;
      }
      if (typeof topic0 === 'string' && log.topics[0] !== topic0) {
        return false;
      }
      return true;
    });
  }

  override async perform(
    method: string,
    _params: Record<string, unknown>,
  ): Promise<unknown> {
    throw new Error(`Unexpected BaseProvider.perform(${method}) in unit test`);
  }
}

interface SentDustTx {
  to: string;
  value: bigint;
  txHash: string;
}

class MockDusterSigner extends Wallet {
  public readonly sentTxs: SentDustTx[] = [];
  private nonceCounter = 1;

  constructor(
    private readonly mockProvider: MockDusterProvider,
    private readonly options?: {
      failForRecipients?: Set<string>;
      revertForRecipients?: Set<string>;
      onBeforeConfirm?: () => void | Promise<void>;
    },
  ) {
    super(Wallet.createRandom().privateKey, mockProvider);
  }

  override async getAddress(): Promise<string> {
    return FUNDER_ADDRESS;
  }

  override async sendTransaction(
    tx: utils.Deferrable<providers.TransactionRequest>,
  ): Promise<providers.TransactionResponse> {
    const resolvedTo = await tx.to;
    const resolvedVal = await tx.value;
    const resolvedGasPrice = await tx.gasPrice;
    const to = utils.getAddress(String(resolvedTo));
    const value = BigNumber.from(resolvedVal ?? 0).toBigInt();

    if (this.options?.failForRecipients?.has(to.toLowerCase())) {
      throw new Error(`Simulated RPC sendTransaction failure for ${to}`);
    }

    const txHash = makeHash((this.nonceCounter++).toString(16));
    const shouldRevert =
      this.options?.revertForRecipients?.has(to.toLowerCase()) ?? false;
    const effectiveGasPriceWei =
      resolvedGasPrice != null
        ? BigNumber.from(resolvedGasPrice).toBigInt()
        : this.mockProvider.gasPriceWei;
    const gasFeeWei = 21_000n * effectiveGasPriceWei;

    if (!shouldRevert) {
      const funderBal = this.mockProvider.getStoredBalance(FUNDER_ADDRESS);
      this.mockProvider.setBalance(
        FUNDER_ADDRESS,
        funderBal - value - gasFeeWei,
      );
      const recipBal = this.mockProvider.getStoredBalance(to);
      this.mockProvider.setBalance(to, recipBal + value);
      this.sentTxs.push({ to, value, txHash });
    }

    return {
      hash: txHash,
      to,
      from: FUNDER_ADDRESS,
      nonce: this.nonceCounter,
      gasLimit: BigNumber.from(21_000),
      data: '0x',
      value: BigNumber.from(value),
      chainId: 1337,
      confirmations: 1,
      wait: async () => {
        if (this.options?.onBeforeConfirm) {
          await this.options.onBeforeConfirm();
        }
        return {
          to,
          from: FUNDER_ADDRESS,
          contractAddress: '',
          transactionIndex: 0,
          gasUsed: BigNumber.from(21_000),
          logsBloom: '0x',
          blockHash: makeHash('cc'),
          transactionHash: txHash,
          logs: [],
          blockNumber: this.mockProvider.currentBlockNumber,
          confirmations: 1,
          cumulativeGasUsed: BigNumber.from(21_000),
          effectiveGasPrice: BigNumber.from(effectiveGasPriceWei),
          byzantium: true,
          type: 2,
          status: shouldRevert ? 0 : 1,
        } satisfies providers.TransactionReceipt;
      },
    };
  }
}

function createMockSigner(
  mockProvider: MockDusterProvider,
  options?: {
    failForRecipients?: Set<string>;
    revertForRecipients?: Set<string>;
    onBeforeConfirm?: () => void | Promise<void>;
  },
): {
  signer: Wallet;
  sentTxs: SentDustTx[];
} {
  const signer = new MockDusterSigner(mockProvider, options);
  return { signer, sentTxs: signer.sentTxs };
}

function createTestMultiProvider(
  chainOverrides?: ChainMap<Partial<ChainMetadata>>,
): MultiProvider {
  const baseMetadata: ChainMap<ChainMetadata> = {
    originchain: {
      name: 'originchain',
      chainId: 100,
      domainId: 100,
      protocol: ProtocolType.Ethereum,
      rpcUrls: [{ http: 'http://127.0.0.1:8545' }],
      nativeToken: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      blocks: { confirmations: 1, reorgPeriod: 0 },
      ...chainOverrides?.originchain,
    },
    destchain: {
      name: 'destchain',
      chainId: 200,
      domainId: 200,
      protocol: ProtocolType.Ethereum,
      rpcUrls: [{ http: 'http://127.0.0.1:8546' }],
      nativeToken: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      blocks: { confirmations: 1, reorgPeriod: 0 },
      ...chainOverrides?.destchain,
    },
  };
  return new MultiProvider(baseMetadata);
}

const SAMPLE_WARP_CORE_CONFIG: WarpCoreConfig = {
  tokens: [
    {
      chainName: 'originchain',
      standard: TokenStandard.EvmHypCollateral,
      name: 'USD Coin',
      symbol: 'USDC',
      decimals: 6,
      addressOrDenom: ROUTER_ADDR_B,
    },
    {
      chainName: 'destchain',
      standard: TokenStandard.EvmHypSynthetic,
      name: 'USD Coin',
      symbol: 'USDC',
      decimals: 6,
      addressOrDenom: ROUTER_ADDR_A,
    },
  ],
};

describe('WarpRecipientDuster', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-duster-test-'));
  });

  afterEach(() => {
    sinon.restore();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('decodeEvmRecipientBytes32', () => {
    it('decodes a valid zero-padded bytes32 EVM recipient address', () => {
      const padded = addressToBytes32(RECIPIENT_ALICE);
      expect(decodeEvmRecipientBytes32(padded)).to.equal(
        utils.getAddress(RECIPIENT_ALICE),
      );
    });

    it('rejects zero bytes32 recipient', () => {
      expect(decodeEvmRecipientBytes32(constants.HashZero)).to.be.null;
    });

    it('rejects bytes32 with non-zero upper 12 bytes instead of truncating', () => {
      const nonEvmBytes32 = '0x' + '00'.repeat(11) + '01' + '33'.repeat(20);
      expect(decodeEvmRecipientBytes32(nonEvmBytes32)).to.be.null;
    });

    it('rejects malformed hex inputs', () => {
      expect(decodeEvmRecipientBytes32('0x1234')).to.be.null;
      expect(decodeEvmRecipientBytes32('not-hex')).to.be.null;
    });
  });

  describe('loadDusterConfigFile & buildDusterChainTargets', () => {
    it('loads YAML duster config with per-chain overrides and builds targets', () => {
      const configPath = path.join(tempDir, 'duster.yaml');
      fs.writeFileSync(
        configPath,
        [
          'warpRouteId: USDC/originchain-destchain',
          'dustAmount: "0.0005"',
          'maxRecipientBalance: "0.0001"',
          'minTransferAmount: "5"',
          'pollIntervalMs: 5000',
          'chains:',
          '  destchain:',
          '    dustAmount: "0.001"',
          '    allowedOrigins:',
          '      - originchain',
        ].join('\n'),
      );

      const loaded = loadDusterConfigFile(configPath);
      expect(loaded.warpRouteId).to.equal('USDC/originchain-destchain');
      expect(loaded.pollIntervalMs).to.equal(5000);

      const mp = createTestMultiProvider();
      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        configFile: loaded,
        chainsFilter: ['destchain'],
      });

      expect(targets).to.have.lengthOf(1);
      expect(targets[0].chainName).to.equal('destchain');
      expect(targets[0].dustAmountWei).to.equal(
        utils.parseEther('0.001').toBigInt(),
      );
      expect(targets[0].maxRecipientBalanceWei).to.equal(
        utils.parseEther('0.0001').toBigInt(),
      );
      expect(targets[0].routers[0].minTransferAmountBaseUnits).to.equal(
        5_000_000n,
      );
      expect(targets[0].allowedOriginDomains).to.deep.equal(new Set([100]));
    });

    it('rejects invalid config missing both warpRouteId and explicit routers', () => {
      const configPath = path.join(tempDir, 'invalid.json');
      fs.writeFileSync(
        configPath,
        JSON.stringify({ dustAmount: '0.001', chains: {} }),
      );
      expect(() => loadDusterConfigFile(configPath)).to.throw();
    });

    it('rejects origin domain selectors outside uint32 while accepting 0, max uint32, and named chains', () => {
      const mp = createTestMultiProvider();

      // Valid: 0, "0", MAX_UINT32_DOMAIN, and named chain
      const validTargets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        chainsFilter: ['destchain'],
        originsFilter: ['0', 0, MAX_UINT32_DOMAIN, 'originchain'],
      });
      expect(validTargets[0].allowedOriginDomains).to.deep.equal(
        new Set([0, MAX_UINT32_DOMAIN, 100]),
      );

      // Invalid numeric string > uint32 via CLI originsFilter
      expect(() =>
        buildDusterChainTargets({
          multiProvider: mp,
          warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
          chainsFilter: ['destchain'],
          originsFilter: ['4294967296'],
        }),
      ).to.throw(/uint32/);

      // Invalid numeric string > uint32 in config file
      const overflowCfg = path.join(tempDir, 'overflow-origin.json');
      fs.writeFileSync(
        overflowCfg,
        JSON.stringify({
          warpRouteId: 'USDC/originchain-destchain',
          allowedOrigins: ['4294967296'],
        }),
      );
      expect(() => loadDusterConfigFile(overflowCfg)).to.throw(/uint32/);

      // Invalid numeric number > uint32 in config file
      const overflowNumCfg = path.join(tempDir, 'overflow-origin-num.json');
      fs.writeFileSync(
        overflowNumCfg,
        JSON.stringify({
          warpRouteId: 'USDC/originchain-destchain',
          allowedOrigins: [4294967296],
        }),
      );
      expect(() => loadDusterConfigFile(overflowNumCfg)).to.throw();
    });

    it('preserves registry decimals and symbol when config repeats a router address as shorthand', () => {
      const configPath = path.join(tempDir, 'repeat-router.json');
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          warpRouteId: 'USDC/originchain-destchain',
          minTransferAmount: '1',
          chains: {
            destchain: {
              routers: [
                ROUTER_ADDR_A,
                '0x7777777777777777777777777777777777777777',
              ],
            },
          },
        }),
      );

      const loaded = loadDusterConfigFile(configPath);
      const mp = createTestMultiProvider();
      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        configFile: loaded,
        chainsFilter: ['destchain'],
      });

      const knownRouter = targets[0].routers.find(
        (r) => r.address.toLowerCase() === ROUTER_ADDR_A.toLowerCase(),
      );
      const unknownRouter = targets[0].routers.find(
        (r) =>
          r.address.toLowerCase() ===
          '0x7777777777777777777777777777777777777777',
      );

      expect(knownRouter?.symbol).to.equal('USDC');
      expect(knownRouter?.decimals).to.equal(6);
      expect(knownRouter?.minTransferAmountBaseUnits).to.equal(1_000_000n);

      expect(unknownRouter?.symbol).to.equal('WARP');
      expect(unknownRouter?.decimals).to.equal(18);
      expect(unknownRouter?.minTransferAmountBaseUnits).to.equal(
        utils.parseEther('1').toBigInt(),
      );
    });
  });

  describe('resolveConfirmedBlockNumber', () => {
    it('subtracts numeric reorgPeriod and degrades cleanly when named finality tag fails', async () => {
      const mp = createTestMultiProvider({
        destchain: {
          blocks: { confirmations: 1, reorgPeriod: 'finalized' },
        },
      });
      const provider = new MockDusterProvider(100);
      mp.setProvider('destchain', provider);

      provider.finalizedBlockNumber = 92;
      expect(await resolveConfirmedBlockNumber(mp, 'destchain')).to.equal(92);

      provider.finalizedBlockNumber = null;
      expect(await resolveConfirmedBlockNumber(mp, 'destchain')).to.equal(68);

      provider.throwOnFinalizedTag = true;
      expect(await resolveConfirmedBlockNumber(mp, 'destchain')).to.equal(68);
    });
  });

  describe('end-to-end dusting behavior', () => {
    it('dusts zero-balance recipients on ReceivedTransferRemote and skips funded recipients', async () => {
      const mp = createTestMultiProvider();
      const provider = new MockDusterProvider(50);
      const { signer, sentTxs } = createMockSigner(provider);
      mp.setProvider('destchain', provider);
      mp.setSigner('destchain', signer);

      // Alice has 0 native gas; Bob already has 0.01 ETH
      provider.setBalance(RECIPIENT_ALICE, 0n);
      provider.setBalance(RECIPIENT_BOB, utils.parseEther('0.01').toBigInt());

      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 25_000_000n,
          blockNumber: 48,
          logIndex: 0,
          txHashByte: '11',
        }),
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_BOB),
          amountOrId: 25_000_000n,
          blockNumber: 49,
          logIndex: 1,
          txHashByte: '22',
        }),
      );

      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        chainsFilter: ['destchain'],
        dustAmount: '0.002',
        lookbackBlocks: 5,
      });

      const duster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 1000,
        recipientCooldownMs: 60_000,
        dryRun: false,
      });

      const summary = await duster.runCycle();
      expect(summary.totalEventsObserved).to.equal(2);
      expect(summary.totalDusted).to.equal(1);
      expect(summary.totalSkipped).to.equal(1);
      expect(sentTxs).to.have.lengthOf(1);
      expect(sentTxs[0].to).to.equal(utils.getAddress(RECIPIENT_ALICE));
      expect(sentTxs[0].value).to.equal(utils.parseEther('0.002').toBigInt());
      expect(provider.getStoredBalance(RECIPIENT_ALICE)).to.equal(
        utils.parseEther('0.002').toBigInt(),
      );
    });

    it('deduplicates repeated transfers to the same recipient within a cycle and enforces cooldown across cycles', async () => {
      let fakeNow = 1_700_000_000_000;
      const mp = createTestMultiProvider();
      const provider = new MockDusterProvider(20);
      const { signer, sentTxs } = createMockSigner(provider);
      mp.setProvider('destchain', provider);
      mp.setSigner('destchain', signer);

      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 10_000_000n,
          blockNumber: 19,
          logIndex: 0,
          txHashByte: '31',
        }),
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 15_000_000n,
          blockNumber: 20,
          logIndex: 1,
          txHashByte: '32',
        }),
      );

      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        chainsFilter: ['destchain'],
        dustAmount: '0.001',
        lookbackBlocks: 5,
      });

      const duster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 1000,
        recipientCooldownMs: 3_600_000,
        dryRun: false,
        now: () => fakeNow,
      });

      const first = await duster.runCycle();
      expect(first.totalEventsObserved).to.equal(2);
      expect(first.totalDusted).to.equal(1);
      expect(sentTxs).to.have.lengthOf(1);

      // Even if Alice spends all her dust within the cooldown window, she is not re-dusted until cooldown expires
      provider.setBalance(RECIPIENT_ALICE, 0n);
      provider.currentBlockNumber = 21;
      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 10_000_000n,
          blockNumber: 21,
          logIndex: 0,
          txHashByte: '33',
        }),
      );

      fakeNow += 60_000;
      const second = await duster.runCycle();
      expect(second.totalDusted).to.equal(0);
      expect(second.chains[0].actions[0].status).to.equal('skipped-cooldown');

      // Once cooldown expires, a new transfer to zero-balance Alice is dusted again
      fakeNow += 3_600_000;
      provider.currentBlockNumber = 22;
      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 10_000_000n,
          blockNumber: 22,
          logIndex: 0,
          txHashByte: '34',
        }),
      );

      const third = await duster.runCycle();
      expect(third.totalDusted).to.equal(1);
      expect(sentTxs).to.have.lengthOf(2);
    });

    it('starts the recipient cooldown at transfer confirmation rather than pre-send', async () => {
      let fakeNow = 1_700_000_000_000;
      const mp = createTestMultiProvider();
      const provider = new MockDusterProvider(10);
      // Confirmation takes 70s while cooldown is 60s
      const { signer, sentTxs } = createMockSigner(provider, {
        onBeforeConfirm: () => {
          fakeNow += 70_000;
        },
      });
      mp.setProvider('destchain', provider);
      mp.setSigner('destchain', signer);

      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 5_000_000n,
          blockNumber: 10,
          logIndex: 0,
          txHashByte: '41',
        }),
      );

      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        chainsFilter: ['destchain'],
        dustAmount: '0.001',
        lookbackBlocks: 0,
      });

      const duster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 1000,
        recipientCooldownMs: 60_000,
        dryRun: false,
        now: () => fakeNow,
      });

      const first = await duster.runCycle();
      expect(first.totalDusted).to.equal(1);
      expect(sentTxs).to.have.lengthOf(1);

      // 10s after confirmation (80s after pre-send): cooldown (60s from confirmation) must still be active
      fakeNow += 10_000;
      provider.setBalance(RECIPIENT_ALICE, 0n);
      provider.currentBlockNumber = 11;
      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 5_000_000n,
          blockNumber: 11,
          logIndex: 0,
          txHashByte: '42',
        }),
      );

      const second = await duster.runCycle();
      expect(second.totalDusted).to.equal(0);
      expect(second.chains[0].actions[0].status).to.equal('skipped-cooldown');
    });

    it('enforces minTransferAmount against inbound credited amount (including scaled routers), allowedOrigins, and skips self/router/native legs', async () => {
      const mp = createTestMultiProvider();
      const provider = new MockDusterProvider(30);
      const { signer, sentTxs } = createMockSigner(provider);
      mp.setProvider('destchain', provider);
      mp.setSigner('destchain', signer);

      // Configure 10:1 inbound scale (scaleNumerator=10, scaleDenominator=1) on ROUTER_ADDR_A
      provider.setRouterScale(ROUTER_ADDR_A, {
        numerator: 10n,
        denominator: 1n,
      });

      provider.logs.push(
        // Event amount 2_000_000 -> inbound credited amount 200_000 (0.2 USDC < 1 USDC minTransferAmount)
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 2_000_000n,
          blockNumber: 28,
          logIndex: 0,
          txHashByte: '51',
        }),
        // Disallowed origin domain (999 != 100)
        encodeReceivedTransferLog({
          originDomain: 999,
          recipientBytes32: addressToBytes32(RECIPIENT_BOB),
          amountOrId: 50_000_000n,
          blockNumber: 28,
          logIndex: 1,
          txHashByte: '52',
        }),
        // Self-transfer to funder address & router address
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(FUNDER_ADDRESS),
          amountOrId: 50_000_000n,
          blockNumber: 29,
          logIndex: 0,
          txHashByte: '53',
        }),
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(ROUTER_ADDR_A),
          amountOrId: 50_000_000n,
          blockNumber: 29,
          logIndex: 1,
          txHashByte: '54',
        }),
        // Event amount 20_000_000 -> inbound credited amount 2_000_000 (2 USDC >= 1 USDC) to Carol
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_CAROL),
          amountOrId: 20_000_000n,
          blockNumber: 30,
          logIndex: 0,
          txHashByte: '55',
        }),
      );

      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [
          {
            tokens: [
              SAMPLE_WARP_CORE_CONFIG.tokens[0],
              {
                ...SAMPLE_WARP_CORE_CONFIG.tokens[1],
                scale: { numerator: 10, denominator: 1 },
              },
              // EvmHypNative leg on destchain should be excluded automatically
              {
                chainName: 'destchain',
                standard: TokenStandard.EvmHypNative,
                name: 'Ether',
                symbol: 'ETH',
                decimals: 18,
                addressOrDenom: '0x6666666666666666666666666666666666666666',
              },
            ],
          },
        ],
        chainsFilter: ['destchain'],
        originsFilter: ['originchain'],
        dustAmount: '0.001',
        minTransferAmount: '1',
        lookbackBlocks: 5,
      });

      expect(targets[0].routers).to.have.lengthOf(1);
      expect(targets[0].routers[0].address).to.equal(
        utils.getAddress(ROUTER_ADDR_A),
      );

      const duster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 1000,
        recipientCooldownMs: 60_000,
        dryRun: false,
      });

      const summary = await duster.runCycle();
      expect(summary.totalEventsObserved).to.equal(5);
      expect(summary.chains[0].eligibleTransfers).to.equal(1);
      expect(summary.totalDusted).to.equal(1);
      expect(summary.chains[0].actions[0].transferAmountBaseUnits).to.equal(
        2_000_000n,
      );
      expect(sentTxs).to.have.lengthOf(1);
      expect(sentTxs[0].to).to.equal(utils.getAddress(RECIPIENT_CAROL));
    });

    it('also resolves on-chain scaleNumerator/scaleDenominator when scale is omitted from config', async () => {
      const mp = createTestMultiProvider();
      const provider = new MockDusterProvider(10);
      const { signer, sentTxs } = createMockSigner(provider);
      mp.setProvider('destchain', provider);
      mp.setSigner('destchain', signer);

      provider.setRouterScale(ROUTER_ADDR_A, {
        numerator: 10n,
        denominator: 1n,
      });

      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 2_000_000n,
          blockNumber: 10,
          logIndex: 0,
        }),
      );

      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        chainsFilter: ['destchain'],
        minTransferAmount: '1',
        lookbackBlocks: 0,
      });

      const duster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 1000,
        recipientCooldownMs: 60_000,
        dryRun: false,
      });

      const summary = await duster.runCycle();
      expect(summary.totalDusted).to.equal(0);
      expect(sentTxs).to.have.lengthOf(0);
    });

    it('chunks log queries by maxBlockRange, persists durable state across restarts, and retries failed recipients without double-dusting', async () => {
      const stateFile = path.join(tempDir, 'duster-state.json');
      const mp = createTestMultiProvider();
      const provider = new MockDusterProvider(15);
      const failSet = new Set([RECIPIENT_BOB.toLowerCase()]);
      const { signer, sentTxs } = createMockSigner(provider, {
        failForRecipients: failSet,
      });
      mp.setProvider('destchain', provider);
      mp.setSigner('destchain', signer);

      // Chunk 1: blocks 10..12 (Alice succeeds). Chunk 2: blocks 13..15 (Carol succeeds, Bob fails).
      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 1_000_000n,
          blockNumber: 11,
          logIndex: 0,
          txHashByte: '61',
        }),
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_CAROL),
          amountOrId: 1_000_000n,
          blockNumber: 13,
          logIndex: 0,
          txHashByte: '62',
        }),
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_BOB),
          amountOrId: 1_000_000n,
          blockNumber: 14,
          logIndex: 1,
          txHashByte: '63',
        }),
      );

      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        chainsFilter: ['destchain'],
        dustAmount: '0.001',
        lookbackBlocks: 5,
        maxBlockRange: 3,
      });

      const fsyncSpy = sinon.spy(fs, 'fsyncSync');
      const renameSpy = sinon.spy(fs, 'renameSync');

      const firstDuster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 1000,
        recipientCooldownMs: 3_600_000,
        dryRun: false,
        stateFile,
      });

      const firstSummary = await firstDuster.runCycle();
      expect(
        provider.getLogsCalls.map((c) => [c.fromBlock, c.toBlock]),
      ).to.deep.equal([
        [10, 12],
        [13, 15],
      ]);
      expect(firstSummary.totalDusted).to.equal(2);
      expect(firstSummary.totalFailed).to.equal(1);
      expect(sentTxs.map((t) => t.to)).to.deep.equal([
        utils.getAddress(RECIPIENT_ALICE),
        utils.getAddress(RECIPIENT_CAROL),
      ]);

      // Verify durable checkpointing: fsyncSync called before and after each renameSync
      expect(renameSpy.called).to.be.true;
      expect(fsyncSpy.callCount).to.be.at.least(renameSpy.callCount * 2);

      // Reset Carol's balance to 0 before restarting so her balance cannot mask a lost cooldown record
      provider.setBalance(RECIPIENT_CAROL, 0n);
      failSet.clear();
      provider.getLogsCalls = [];

      const restartedDuster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 1000,
        recipientCooldownMs: 3_600_000,
        dryRun: false,
        stateFile,
      });

      const secondSummary = await restartedDuster.runCycle();
      expect(
        provider.getLogsCalls.map((c) => [c.fromBlock, c.toBlock]),
      ).to.deep.equal([[13, 15]]);
      expect(secondSummary.totalDusted).to.equal(1);
      expect(secondSummary.totalFailed).to.equal(0);

      const carolAction = secondSummary.chains[0].actions.find(
        (a) => a.recipient === utils.getAddress(RECIPIENT_CAROL),
      );
      const bobAction = secondSummary.chains[0].actions.find(
        (a) => a.recipient === utils.getAddress(RECIPIENT_BOB),
      );
      expect(carolAction?.status).to.equal('skipped-cooldown');
      expect(bobAction?.status).to.equal('dusted');

      expect(sentTxs.map((t) => t.to)).to.deep.equal([
        utils.getAddress(RECIPIENT_ALICE),
        utils.getAddress(RECIPIENT_CAROL),
        utils.getAddress(RECIPIENT_BOB),
      ]);
    });

    it('remembers completed payments when replaying a capped chunk with cooldown disabled, without suppressing new transfers', async () => {
      const mp = createTestMultiProvider();
      const provider = new MockDusterProvider(12);
      const { signer, sentTxs } = createMockSigner(provider);
      mp.setProvider('destchain', provider);
      mp.setSigner('destchain', signer);

      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 1_000_000n,
          blockNumber: 10,
          logIndex: 0,
          txHashByte: '71',
        }),
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_BOB),
          amountOrId: 1_000_000n,
          blockNumber: 11,
          logIndex: 0,
          txHashByte: '72',
        }),
      );

      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        chainsFilter: ['destchain'],
        dustAmount: '0.001',
        maxRecipientBalance: '0.01',
        lookbackBlocks: 2,
        maxBlockRange: 5,
        maxDustsPerCycle: 1,
      });

      const duster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 1000,
        recipientCooldownMs: 0,
        dryRun: false,
      });

      // Cycle 1: Alice paid (0.001 <= 0.01), Bob deferred due to maxDustsPerCycle=1
      const cycle1 = await duster.runCycle();
      expect(cycle1.totalDusted).to.equal(1);
      expect(sentTxs.map((t) => t.to)).to.deep.equal([
        utils.getAddress(RECIPIENT_ALICE),
      ]);

      // Before Cycle 2, a new transfer T3 arrives for Alice at block 13 within the same chunk (10..14)
      provider.currentBlockNumber = 13;
      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 1_000_000n,
          blockNumber: 13,
          logIndex: 0,
          txHashByte: '73',
        }),
      );

      // Cycle 2: T1 is remembered as completed; Bob (block 11) gets the cap slot ahead of T3 (block 13)
      const cycle2 = await duster.runCycle();
      expect(cycle2.totalDusted).to.equal(1);
      expect(sentTxs.map((t) => t.to)).to.deep.equal([
        utils.getAddress(RECIPIENT_ALICE),
        utils.getAddress(RECIPIENT_BOB),
      ]);

      // Cycle 3: T1 and T2 are completed; new transfer T3 (block 13) for Alice now gets dusted
      const cycle3 = await duster.runCycle();
      expect(cycle3.totalDusted).to.equal(1);
      expect(sentTxs.map((t) => t.to)).to.deep.equal([
        utils.getAddress(RECIPIENT_ALICE),
        utils.getAddress(RECIPIENT_BOB),
        utils.getAddress(RECIPIENT_ALICE),
      ]);
    });

    it('keeps initial retry boundary fixed across polls and restarts when lookbackBlocks is 0', async () => {
      const stateFile = path.join(tempDir, 'fixed-boundary-state.json');
      const mp = createTestMultiProvider();
      const provider = new MockDusterProvider(100);
      const { signer, sentTxs } = createMockSigner(provider);
      mp.setProvider('destchain', provider);
      mp.setSigner('destchain', signer);

      // Wallet initially too low to cover minFunderBalance (1 ETH) + dustAmount (0.005 ETH) + fee
      provider.setBalance(FUNDER_ADDRESS, utils.parseEther('0.5').toBigInt());
      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 1_000_000n,
          blockNumber: 100,
          logIndex: 0,
          txHashByte: '81',
        }),
      );

      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        chainsFilter: ['destchain'],
        dustAmount: '0.005',
        minFunderBalance: '1',
        lookbackBlocks: 0,
      });

      const firstDuster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 1000,
        recipientCooldownMs: 60_000,
        dryRun: false,
        stateFile,
      });

      const halted = await firstDuster.runCycle();
      expect(halted.totalDusted).to.equal(0);
      expect(halted.chains[0].actions[0].status).to.equal(
        'skipped-funder-balance',
      );

      // Confirmed head advances to 105 and process restarts after wallet is funded
      provider.currentBlockNumber = 105;
      provider.setBalance(FUNDER_ADDRESS, utils.parseEther('5').toBigInt());

      const restarted = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 1000,
        recipientCooldownMs: 60_000,
        dryRun: false,
        stateFile,
      });

      const recovered = await restarted.runCycle();
      expect(recovered.chains[0].fromBlock).to.equal(100);
      expect(recovered.totalDusted).to.equal(1);
      expect(sentTxs).to.have.lengthOf(1);
      expect(sentTxs[0].to).to.equal(utils.getAddress(RECIPIENT_ALICE));
    });

    it('bounds per-transfer retries so a permanently failing recipient marks failed-terminal and unblocks later chunks', async () => {
      const mp = createTestMultiProvider();
      const provider = new MockDusterProvider(15);
      // Alice permanently reverts (e.g. contract without receive()), Bob in chunk 2 is healthy
      const { signer, sentTxs } = createMockSigner(provider, {
        revertForRecipients: new Set([RECIPIENT_ALICE.toLowerCase()]),
      });
      mp.setProvider('destchain', provider);
      mp.setSigner('destchain', signer);

      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 1_000_000n,
          blockNumber: 11,
          logIndex: 0,
          txHashByte: '91',
        }),
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_BOB),
          amountOrId: 1_000_000n,
          blockNumber: 14,
          logIndex: 0,
          txHashByte: '92',
        }),
      );

      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        chainsFilter: ['destchain'],
        dustAmount: '0.001',
        lookbackBlocks: 5,
        maxBlockRange: 3,
      });

      const duster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 1000,
        recipientCooldownMs: 60_000,
        dryRun: false,
        maxTransferAttempts: 2,
      });

      // Poll 1: Alice fails attempt 1/2 (transient, halts chunk 10..12 for retry)
      const poll1 = await duster.runCycle();
      expect(poll1.totalFailed).to.equal(1);
      expect(poll1.totalTerminalFailed).to.equal(0);
      expect(poll1.chains[0].actions[0].status).to.equal('failed');
      expect(poll1.totalDusted).to.equal(0);

      // Poll 2: Alice hits attempt 2/2 -> failed-terminal, chunk 10..12 completes, chunk 13..15 dusts Bob!
      const poll2 = await duster.runCycle();
      expect(poll2.totalTerminalFailed).to.equal(1);
      expect(poll2.totalDusted).to.equal(1);
      expect(poll2.chains[0].actions.map((a) => a.status)).to.deep.equal([
        'failed-terminal',
        'dusted',
      ]);
      expect(sentTxs.map((t) => t.to)).to.deep.equal([
        utils.getAddress(RECIPIENT_BOB),
      ]);
    });

    it('continues scanning healthy chains when another chain RPC fails', async () => {
      const mp = createTestMultiProvider();
      const brokenProvider = new MockDusterProvider(20);
      brokenProvider.throwOnGetLogs = true;
      const healthyProvider = new MockDusterProvider(20);

      const { signer: signerOrigin } = createMockSigner(brokenProvider);
      const { signer: signerDest, sentTxs: destSentTxs } =
        createMockSigner(healthyProvider);

      mp.setProvider('originchain', brokenProvider);
      mp.setSigner('originchain', signerOrigin);
      mp.setProvider('destchain', healthyProvider);
      mp.setSigner('destchain', signerDest);

      healthyProvider.logs.push(
        encodeReceivedTransferLog({
          routerAddress: ROUTER_ADDR_A,
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 5_000_000n,
          blockNumber: 19,
          logIndex: 0,
        }),
      );

      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        dustAmount: '0.001',
        lookbackBlocks: 2,
      });
      expect(targets.map((t) => t.chainName)).to.deep.equal([
        'originchain',
        'destchain',
      ]);

      const duster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 1000,
        recipientCooldownMs: 60_000,
        dryRun: false,
      });

      const summary = await duster.runCycle();
      expect(summary.chains).to.have.lengthOf(2);
      expect(summary.chains[0].chainName).to.equal('originchain');
      expect(summary.chains[0].failedCount).to.equal(1);
      expect(summary.chains[0].chainError).to.include('Simulated RPC getLogs');

      expect(summary.chains[1].chainName).to.equal('destchain');
      expect(summary.chains[1].dustedCount).to.equal(1);
      expect(destSentTxs).to.have.lengthOf(1);
    });

    it('reports checkpoint errors separately from confirmed payments without losing tx hash or double-dusting', async () => {
      const stateFile = path.join(tempDir, 'checkpoint-err-state.json');
      const mp = createTestMultiProvider();
      const provider = new MockDusterProvider(10);
      const { signer, sentTxs } = createMockSigner(provider);
      mp.setProvider('destchain', provider);
      mp.setSigner('destchain', signer);

      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 1_000_000n,
          blockNumber: 10,
          logIndex: 0,
        }),
      );

      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        chainsFilter: ['destchain'],
        dustAmount: '0.001',
        lookbackBlocks: 0,
      });

      const duster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 1000,
        recipientCooldownMs: 60_000,
        dryRun: false,
        stateFile,
      });

      const renameStub = sinon
        .stub(fs, 'renameSync')
        .onSecondCall()
        .throws(new Error('Simulated disk EIO on rename'));
      renameStub.callThrough();

      const summary = await duster.runCycle();
      expect(summary.totalDusted).to.equal(1);
      expect(summary.totalFailed).to.equal(0);
      expect(summary.totalCheckpointErrors).to.equal(1);
      expect(summary.chains[0].actions[0].status).to.equal('dusted');
      expect(summary.chains[0].actions[0].dustTxHash).to.equal(
        sentTxs[0].txHash,
      );
      expect(summary.chains[0].actions[0].checkpointError).to.include(
        'Simulated disk EIO',
      );

      // Next cycle after disk recovers: Alice is not double-dusted and stateFile is persisted
      renameStub.restore();
      const recovered = await duster.runCycle();
      expect(recovered.totalDusted).to.equal(0);
      expect(recovered.totalCheckpointErrors).to.equal(0);
      expect(sentTxs).to.have.lengthOf(1);
      const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      expect(persisted.lastProcessedBlocks.destchain).to.equal(10);
    });

    it('supports dry-run without advancing live stateFile and includes transaction fee in wallet reserve check', async () => {
      const stateFile = path.join(tempDir, 'dry-vs-live-state.json');
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          lastProcessedBlocks: { destchain: 9 },
          dustedRecipients: {},
        }),
      );
      const initialStateContents = fs.readFileSync(stateFile, 'utf8');

      const mp = createTestMultiProvider();
      const provider = new MockDusterProvider(10);
      mp.setProvider('destchain', provider);

      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 1_000_000n,
          blockNumber: 10,
        }),
      );

      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        chainsFilter: ['destchain'],
        dustAmount: '0.005',
        minFunderBalance: '1',
        lookbackBlocks: 2,
      });

      // Dry-run works with no signer attached, advances in-memory cursor across polls, and leaves stateFile untouched
      const dryRunDuster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 50,
        recipientCooldownMs: 60_000,
        dryRun: true,
        stateFile,
      });

      const drySummary1 = await dryRunDuster.runCycle();
      expect(drySummary1.totalDryRun).to.equal(1);
      expect(drySummary1.totalDusted).to.equal(0);
      expect(fs.readFileSync(stateFile, 'utf8')).to.equal(initialStateContents);

      // Second dry-run poll does not repeat already-previewed block 10
      const drySummary2 = await dryRunDuster.runCycle();
      expect(drySummary2.totalDryRun).to.equal(0);
      expect(fs.readFileSync(stateFile, 'utf8')).to.equal(initialStateContents);

      // Live mode starting from the same stateFile still sees block 10!
      // Exact minFunderBalance (1.0 ETH) + dustAmount (0.005 ETH) = 1.005 ETH is rejected because it cannot cover gas fee
      const { signer, sentTxs } = createMockSigner(provider);
      mp.setSigner('destchain', signer);
      provider.setBalance(FUNDER_ADDRESS, utils.parseEther('1.005').toBigInt());

      const liveDuster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 50,
        recipientCooldownMs: 60_000,
        dryRun: false,
        stateFile,
      });

      const exactWithoutFeeSummary = await liveDuster.runCycle();
      expect(exactWithoutFeeSummary.totalDusted).to.equal(0);
      expect(exactWithoutFeeSummary.chains[0].actions[0].status).to.equal(
        'skipped-funder-balance',
      );
      expect(sentTxs).to.have.lengthOf(0);

      // Adding conservative fee headroom (1.006 ETH) allows the send and keeps post-tx funder balance >= 1.0 ETH
      provider.setBalance(FUNDER_ADDRESS, utils.parseEther('1.006').toBigInt());
      const fundedSummary = await liveDuster.runCycle();
      expect(fundedSummary.totalDusted).to.equal(1);
      expect(sentTxs).to.have.lengthOf(1);
      expect(
        provider.getStoredBalance(FUNDER_ADDRESS) >=
          utils.parseEther('1').toBigInt(),
      ).to.be.true;

      // Daemon start/stop halts promptly on AbortController abort
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      await dryRunDuster.start(controller.signal);
    });

    it('guarantees at most one active polling loop when stop() is followed by start() during an in-flight cycle', async () => {
      const mp = createTestMultiProvider();
      const provider = new MockDusterProvider(10);
      mp.setProvider('destchain', provider);

      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [SAMPLE_WARP_CORE_CONFIG],
        chainsFilter: ['destchain'],
        lookbackBlocks: 0,
      });

      const duster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 25,
        recipientCooldownMs: 60_000,
        dryRun: true,
      });

      let activeCycles = 0;
      let maxConcurrentCycles = 0;
      let totalCycles = 0;
      let firstCycleEntered = false;
      let resolveFirstCycle = () => {};
      const firstCycleGate = new Promise<void>((resolve) => {
        resolveFirstCycle = resolve;
      });
      const secondAbort = new AbortController();

      provider.onGetLogsHook = async () => {
        activeCycles += 1;
        totalCycles += 1;
        maxConcurrentCycles = Math.max(maxConcurrentCycles, activeCycles);
        try {
          if (totalCycles === 1) {
            firstCycleEntered = true;
            await firstCycleGate;
          } else if (totalCycles >= 2) {
            secondAbort.abort();
          }
        } finally {
          activeCycles -= 1;
        }
      };

      const firstStartPromise = duster.start();
      try {
        while (!firstCycleEntered) {
          await new Promise((r) => setTimeout(r, 5));
        }

        // Stop and immediately restart while cycle 1 is still in flight
        duster.stop();
        const secondStartPromise = duster.start(secondAbort.signal);

        // Advance confirmed head so the restarted loop executes a log scan on cycle 2
        provider.currentBlockNumber = 11;
        resolveFirstCycle();
        await Promise.all([firstStartPromise, secondStartPromise]);

        expect(maxConcurrentCycles).to.equal(1);
        expect(totalCycles).to.equal(2);
      } finally {
        duster.stop();
        resolveFirstCycle();
      }
    });

    it('runs a single cycle via runWarpRouteDuster (--once), reuses cached config routes, exits nonzero on failed transfers, and rejects timer-overflow pollInterval', async () => {
      const mp = createTestMultiProvider();
      const provider = new MockDusterProvider(40);
      const { signer } = createMockSigner(provider, {
        revertForRecipients: new Set([RECIPIENT_BOB.toLowerCase()]),
      });
      mp.setProvider('destchain', provider);
      mp.setSigner('destchain', signer);

      provider.logs.push(
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 3_000_000n,
          blockNumber: 39,
          logIndex: 0,
          txHashByte: 'a1',
        }),
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_BOB),
          amountOrId: 3_000_000n,
          blockNumber: 40,
          logIndex: 0,
          txHashByte: 'a2',
        }),
      );

      let getWarpRouteCalls = 0;
      const configPath = path.join(tempDir, 'config-only-route.json');
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          warpRouteId: 'USDC/originchain-destchain',
        }),
      );

      const baseRegistry = new PartialRegistry({
        chainMetadata: mp.metadata,
        warpRoutes: [SAMPLE_WARP_CORE_CONFIG],
      });
      const getWarpRouteStub = sinon
        .stub(baseRegistry, 'getWarpRoute')
        .callsFake(() => {
          getWarpRouteCalls += 1;
          return SAMPLE_WARP_CORE_CONFIG;
        });

      const context = {
        registry: baseRegistry,
        chainMetadata: mp.metadata,
        multiProvider: mp,
        multiProtocolProvider: new MultiProtocolProvider(mp.metadata),
        altVmProviders: {},
        altVmSigners: {},
        supportedProtocols: [ProtocolType.Ethereum],
        key: {},
        skipConfirmation: true,
      };

      // Signer chain resolution resolves config-only route during setup
      const resolvedChains = await resolveChains({
        _: ['warp', 'duster'],
        config: configPath,
        chains: ['destchain'],
        context,
      });
      expect(resolvedChains).to.deep.equal(['destchain']);
      const callsDuringResolve = getWarpRouteCalls;
      expect(callsDuringResolve).to.be.greaterThan(0);

      // Runner reuses the cached route selection without calling getWarpRoute again
      const summary = await runWarpRouteDuster({
        context,
        configPath,
        chains: ['destchain'],
        dustAmount: '0.0015',
        lookbackBlocks: 3,
        once: true,
      });

      expect(getWarpRouteStub.callCount).to.equal(callsDuringResolve);
      expect(summary).to.not.be.undefined;
      expect(summary?.totalDusted).to.equal(1);
      expect(summary?.totalFailed).to.equal(1);

      // One-shot CLI command handler exits with status 1 when summary reports failed transfers
      const exitStub = sinon.stub(process, 'exit');
      await dusterCommand.handler({
        _: ['warp', 'duster'],
        $0: 'hyperlane',
        context,
        config: configPath,
        chains: ['destchain'],
        dustAmount: '0.0015',
        lookbackBlocks: 3,
        once: true,
      });
      expect(exitStub.calledWith(1)).to.be.true;
      exitStub.restore();

      // Rejects pollInterval exceeding Node's 32-bit timer limit
      let timerErr: unknown;
      try {
        await runWarpRouteDuster({
          context,
          configPath,
          chains: ['destchain'],
          pollInterval: MAX_TIMER_DELAY_MS + 1,
          once: true,
        });
      } catch (err) {
        timerErr = err;
      }
      expect(timerErr).to.be.instanceOf(Error);
    });
  });
});
