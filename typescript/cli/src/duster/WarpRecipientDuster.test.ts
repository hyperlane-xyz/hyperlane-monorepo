import { expect } from 'chai';
import { BigNumber, Wallet, constants, providers, utils } from 'ethers';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { TokenRouter__factory } from '@hyperlane-xyz/core';
import {
  type ChainMetadata,
  MultiProtocolProvider,
  MultiProvider,
  TokenStandard,
  type WarpCoreConfig,
} from '@hyperlane-xyz/sdk';
import { PartialRegistry } from '@hyperlane-xyz/registry';
import { ProtocolType, addressToBytes32 } from '@hyperlane-xyz/utils';

import {
  WarpRecipientDuster,
  decodeEvmRecipientBytes32,
  resolveConfirmedBlockNumber,
} from './WarpRecipientDuster.js';
import { runWarpRouteDuster } from './runner.js';
import { buildDusterChainTargets, loadDusterConfigFile } from './types.js';

const ROUTER_IFACE = TokenRouter__factory.createInterface();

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
  public logs: providers.Log[] = [];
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

  override async getBlockNumber(): Promise<number> {
    return this.currentBlockNumber;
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
    const to = utils.getAddress(String(resolvedTo));
    const value = BigNumber.from(resolvedVal ?? 0).toBigInt();

    if (this.options?.failForRecipients?.has(to.toLowerCase())) {
      throw new Error(`Simulated RPC sendTransaction failure for ${to}`);
    }

    const txHash = makeHash((this.nonceCounter++).toString(16));
    const shouldRevert =
      this.options?.revertForRecipients?.has(to.toLowerCase()) ?? false;

    if (!shouldRevert) {
      const funderBal = this.mockProvider.getStoredBalance(FUNDER_ADDRESS);
      this.mockProvider.setBalance(FUNDER_ADDRESS, funderBal - value);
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
      wait: async () =>
        ({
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
          effectiveGasPrice: BigNumber.from(1_000_000_000),
          byzantium: true,
          type: 2,
          status: shouldRevert ? 0 : 1,
        }) satisfies providers.TransactionReceipt,
    };
  }
}

function createMockSigner(
  mockProvider: MockDusterProvider,
  options?: {
    failForRecipients?: Set<string>;
    revertForRecipients?: Set<string>;
  },
): {
  signer: Wallet;
  sentTxs: SentDustTx[];
} {
  const signer = new MockDusterSigner(mockProvider, options);
  return { signer, sentTxs: signer.sentTxs };
}

function createTestMultiProvider(
  chainOverrides?: Partial<Record<string, Partial<ChainMetadata>>>,
): MultiProvider {
  const baseMetadata: Record<string, ChainMetadata> = {
    originchain: {
      name: 'originchain',
      chainId: 100,
      domainId: 100,
      protocol: ProtocolType.Ethereum,
      rpcUrls: [{ http: 'http://127.0.0.1:8545' }],
      nativeToken: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      blocks: { confirmations: 1, reorgPeriod: 0 },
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

    it('enforces minTransferAmount, allowedOrigins, and skips self/router/native legs', async () => {
      const mp = createTestMultiProvider();
      const provider = new MockDusterProvider(30);
      const { signer, sentTxs } = createMockSigner(provider);
      mp.setProvider('destchain', provider);
      mp.setSigner('destchain', signer);

      provider.logs.push(
        // Below minTransferAmount (1 USDC = 1_000_000)
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_ALICE),
          amountOrId: 500_000n,
          blockNumber: 28,
          logIndex: 0,
        }),
        // Disallowed origin domain (999 != 100)
        encodeReceivedTransferLog({
          originDomain: 999,
          recipientBytes32: addressToBytes32(RECIPIENT_BOB),
          amountOrId: 5_000_000n,
          blockNumber: 28,
          logIndex: 1,
        }),
        // Self-transfer to funder address & router address
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(FUNDER_ADDRESS),
          amountOrId: 5_000_000n,
          blockNumber: 29,
          logIndex: 0,
        }),
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(ROUTER_ADDR_A),
          amountOrId: 5_000_000n,
          blockNumber: 29,
          logIndex: 1,
        }),
        // Valid transfer to Carol
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_CAROL),
          amountOrId: 2_000_000n,
          blockNumber: 30,
          logIndex: 0,
        }),
      );

      const targets = buildDusterChainTargets({
        multiProvider: mp,
        warpCoreConfigs: [
          {
            tokens: [
              ...SAMPLE_WARP_CORE_CONFIG.tokens,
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
      expect(sentTxs).to.have.lengthOf(1);
      expect(sentTxs[0].to).to.equal(utils.getAddress(RECIPIENT_CAROL));
    });

    it('chunks log queries by maxBlockRange, persists state across restarts, and retries failed recipients without double-dusting', async () => {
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
        }),
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_CAROL),
          amountOrId: 1_000_000n,
          blockNumber: 13,
          logIndex: 0,
        }),
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_BOB),
          amountOrId: 1_000_000n,
          blockNumber: 14,
          logIndex: 1,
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

      // Restart from persisted stateFile after RPC recovers for Bob:
      // Cursor stays at 12 (end of last fully succeeded chunk), Carol is NOT double-dusted, Bob IS dusted!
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
      expect(sentTxs.map((t) => t.to)).to.deep.equal([
        utils.getAddress(RECIPIENT_ALICE),
        utils.getAddress(RECIPIENT_CAROL),
        utils.getAddress(RECIPIENT_BOB),
      ]);
    });

    it('supports dry-run mode without any signer and enforces minFunderBalance in live mode', async () => {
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

      // Dry-run works with no signer attached to MultiProvider
      const dryRunDuster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 50,
        recipientCooldownMs: 60_000,
        dryRun: true,
      });

      const drySummary = await dryRunDuster.runCycle();
      expect(drySummary.totalDryRun).to.equal(1);
      expect(drySummary.totalDusted).to.equal(0);

      // Live mode halts dusting when funder balance would drop below minFunderBalance
      const { signer, sentTxs } = createMockSigner(provider);
      mp.setSigner('destchain', signer);
      provider.setBalance(FUNDER_ADDRESS, utils.parseEther('1.001').toBigInt());

      const liveDuster = new WarpRecipientDuster(mp, targets, {
        pollIntervalMs: 50,
        recipientCooldownMs: 60_000,
        dryRun: false,
      });

      const lowFunderSummary = await liveDuster.runCycle();
      expect(lowFunderSummary.totalDusted).to.equal(0);
      expect(lowFunderSummary.chains[0].actions[0].status).to.equal(
        'skipped-funder-balance',
      );
      expect(sentTxs).to.have.lengthOf(0);

      // Daemon start/stop halts promptly on AbortController abort
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      await dryRunDuster.start(controller.signal);
    });

    it('runs a single cycle via runWarpRouteDuster (--once) and records reverted dust txs as failed', async () => {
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
        }),
        encodeReceivedTransferLog({
          originDomain: 100,
          recipientBytes32: addressToBytes32(RECIPIENT_BOB),
          amountOrId: 3_000_000n,
          blockNumber: 40,
          logIndex: 0,
        }),
      );

      const registry = new PartialRegistry({
        chainMetadata: mp.metadata,
      });

      const summary = await runWarpRouteDuster({
        context: {
          registry,
          chainMetadata: mp.metadata,
          multiProvider: mp,
          multiProtocolProvider: new MultiProtocolProvider(mp.metadata),
          altVmProviders: {},
          altVmSigners: {},
          supportedProtocols: [ProtocolType.Ethereum],
          key: {},
          skipConfirmation: true,
          warpCoreConfig: SAMPLE_WARP_CORE_CONFIG,
        },
        warpRouteId: 'USDC/originchain-destchain',
        chains: ['destchain'],
        dustAmount: '0.0015',
        lookbackBlocks: 3,
        once: true,
      });

      expect(summary).to.not.be.undefined;
      expect(summary?.totalDusted).to.equal(1);
      expect(summary?.totalFailed).to.equal(1);
    });
  });
});
