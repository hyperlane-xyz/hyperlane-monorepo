import { expect } from 'chai';
import { BigNumber } from 'ethers';
import { pino } from 'pino';
import sinon from 'sinon';

import { MultiProvider } from '@hyperlane-xyz/sdk';
import { ProtocolType, bytesToAddressCosmos } from '@hyperlane-xyz/utils';

import {
  ChainConfigSchema,
  IgpConfigSchema,
  KeyFunderConfigSchema,
  RoleConfigSchema,
  SweepConfigSchema,
  type KeyFunderConfig,
} from '../config/types.js';
import {
  assertCosmosAddressPrefix,
  deriveCosmosAddressFromPrivateKey,
  isCosmosProtocol,
  type CosmosChainClient,
} from '../cosmos/CosmosChainClient.js';
import { KeyFunderMetrics } from '../metrics/Metrics.js';

import { KeyFunder } from './KeyFunder.js';

const CELESTIA_FUNDER = bytesToAddressCosmos(
  new Uint8Array(20).fill(0x11),
  'celestia',
);
const CELESTIA_RELAYER = bytesToAddressCosmos(
  new Uint8Array(20).fill(0x22),
  'celestia',
);
const CELESTIA_SWEEP = bytesToAddressCosmos(
  new Uint8Array(20).fill(0x33),
  'celestia',
);
const KYVE_RELAYER = bytesToAddressCosmos(
  new Uint8Array(20).fill(0x44),
  'kyve',
);
const NEUTRON_FUNDER = bytesToAddressCosmos(
  new Uint8Array(20).fill(0x55),
  'neutron',
);
const NEUTRON_RELAYER = bytesToAddressCosmos(
  new Uint8Array(20).fill(0x66),
  'neutron',
);
const NEUTRON_IGP = bytesToAddressCosmos(
  new Uint8Array(32).fill(0x77),
  'neutron',
);
const COSMOS_NATIVE_IGP_ID = `0x${'ab'.repeat(32)}`;
const EVM_RELAYER = `0x${'12'.repeat(20)}`;
const TEST_PRIVKEY_HEX = `0x${'01'.repeat(32)}`;

class MockCosmosChainClient implements CosmosChainClient {
  readonly balances = new Map<string, BigNumber>();
  igpClaimable = BigNumber.from(0);
  readonly sentTransfers: Array<{ recipient: string; amount: BigNumber }> = [];
  readonly claimedIgps: string[] = [];
  disconnected = false;

  constructor(
    private readonly chain: string,
    private readonly bech32Prefix: string,
    private readonly funderAddress: string,
    funderBalance: BigNumber,
  ) {
    this.balances.set(funderAddress, funderBalance);
  }

  getFunderAddress(): string {
    return this.funderAddress;
  }

  async getBalance(address: string): Promise<BigNumber> {
    assertCosmosAddressPrefix(address, this.bech32Prefix, this.chain);
    return this.balances.get(address) ?? BigNumber.from(0);
  }

  async sendNativeTokens(
    recipient: string,
    amount: BigNumber,
  ): Promise<{ transactionHash: string }> {
    assertCosmosAddressPrefix(recipient, this.bech32Prefix, this.chain);
    const currentFunder =
      this.balances.get(this.funderAddress) ?? BigNumber.from(0);
    this.balances.set(this.funderAddress, currentFunder.sub(amount));
    const currentRecipient = this.balances.get(recipient) ?? BigNumber.from(0);
    this.balances.set(recipient, currentRecipient.add(amount));
    this.sentTransfers.push({ recipient, amount });
    return { transactionHash: `cosmos-tx-${this.sentTransfers.length}` };
  }

  async getIgpClaimableBalance(igpAddress: string): Promise<BigNumber> {
    void igpAddress;
    return this.igpClaimable;
  }

  async claimIgp(igpAddress: string): Promise<{ transactionHash: string }> {
    this.claimedIgps.push(igpAddress);
    const currentFunder =
      this.balances.get(this.funderAddress) ?? BigNumber.from(0);
    this.balances.set(this.funderAddress, currentFunder.add(this.igpClaimable));
    this.igpClaimable = BigNumber.from(0);
    return { transactionHash: `cosmos-igp-claim-${this.claimedIgps.length}` };
  }

  disconnect(): void {
    this.disconnected = true;
  }
}

describe('KeyFunder Cosmos support', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('Cosmos config schemas', () => {
    it('accepts Cosmos Bech32 addresses and per-chain role addresses', () => {
      expect(RoleConfigSchema.safeParse({ address: CELESTIA_RELAYER }).success)
        .to.be.true;
      expect(
        RoleConfigSchema.safeParse({
          address: EVM_RELAYER,
          chainAddresses: {
            celestia: CELESTIA_RELAYER,
            kyve: KYVE_RELAYER,
          },
        }).success,
      ).to.be.true;
      expect(
        RoleConfigSchema.safeParse({
          chainAddresses: { celestia: CELESTIA_RELAYER },
        }).success,
      ).to.be.true;
    });

    it('rejects role configs with neither address nor chainAddresses or invalid Bech32', () => {
      expect(RoleConfigSchema.safeParse({}).success).to.be.false;
      expect(RoleConfigSchema.safeParse({ chainAddresses: {} }).success).to.be
        .false;
      expect(
        RoleConfigSchema.safeParse({
          address: `ibc/${'AA'.repeat(32)}`,
        }).success,
      ).to.be.false;
      expect(
        RoleConfigSchema.safeParse({
          address: 'celestia1invalidchecksum',
        }).success,
      ).to.be.false;
    });

    it('accepts CosmosNative 32-byte hex IGP IDs and CosmWasm Bech32 IGP addresses', () => {
      expect(
        IgpConfigSchema.safeParse({
          address: COSMOS_NATIVE_IGP_ID,
          claimThreshold: '1.5',
        }).success,
      ).to.be.true;
      expect(
        IgpConfigSchema.safeParse({
          address: NEUTRON_IGP,
          claimThreshold: '2',
        }).success,
      ).to.be.true;
    });

    it('accepts Cosmos Bech32 sweep addresses', () => {
      expect(
        SweepConfigSchema.safeParse({
          enabled: true,
          address: CELESTIA_SWEEP,
          threshold: '10',
        }).success,
      ).to.be.true;
    });

    it('rejects chain balances when a role has no address for that chain', () => {
      const missingChainAddr = KeyFunderConfigSchema.safeParse({
        version: '1',
        roles: {
          'hyperlane-relayer': {
            chainAddresses: { celestia: CELESTIA_RELAYER },
          },
        },
        chains: {
          kyve: {
            balances: { 'hyperlane-relayer': '500' },
          },
        },
      });
      expect(missingChainAddr.success).to.be.false;

      const validMultiVm = KeyFunderConfigSchema.safeParse({
        version: '1',
        roles: {
          'hyperlane-relayer': {
            address: EVM_RELAYER,
            chainAddresses: {
              celestia: CELESTIA_RELAYER,
              kyve: KYVE_RELAYER,
            },
          },
        },
        chains: {
          ethereum: { balances: { 'hyperlane-relayer': '1' } },
          celestia: {
            balances: { 'hyperlane-relayer': '12' },
            igp: { address: COSMOS_NATIVE_IGP_ID, claimThreshold: '2.4' },
            sweep: {
              enabled: true,
              address: CELESTIA_SWEEP,
              threshold: '18',
            },
          },
          kyve: { balances: { 'hyperlane-relayer': '500' } },
        },
      });
      expect(validMultiVm.success).to.be.true;
      expect(
        ChainConfigSchema.safeParse({
          balances: { 'hyperlane-relayer': '12' },
        }).success,
      ).to.be.true;
    });
  });

  describe('Cosmos helper utilities', () => {
    it('identifies Cosmos and CosmosNative protocols', () => {
      expect(isCosmosProtocol(ProtocolType.Cosmos)).to.be.true;
      expect(isCosmosProtocol(ProtocolType.CosmosNative)).to.be.true;
      expect(isCosmosProtocol(ProtocolType.Ethereum)).to.be.false;
      expect(isCosmosProtocol(ProtocolType.Tron)).to.be.false;
      expect(isCosmosProtocol(undefined)).to.be.false;
    });

    it('derives deterministic Bech32 addresses from hex private keys per chain prefix', async () => {
      const celestiaAddr = await deriveCosmosAddressFromPrivateKey(
        TEST_PRIVKEY_HEX,
        'celestia',
      );
      const kyveAddr = await deriveCosmosAddressFromPrivateKey(
        TEST_PRIVKEY_HEX,
        'kyve',
      );
      expect(celestiaAddr.startsWith('celestia1')).to.be.true;
      expect(kyveAddr.startsWith('kyve1')).to.be.true;
      expect(celestiaAddr).to.not.equal(kyveAddr);
    });

    it('rejects Bech32 prefix mismatches', () => {
      expect(() => {
        assertCosmosAddressPrefix(KYVE_RELAYER, 'celestia', 'celestia');
      }).to.throw(/prefix/i);
    });
  });

  describe('KeyFunder funding, IGP claim, and sweep on Cosmos chains', () => {
    function createCosmosMultiProvider() {
      return new MultiProvider({
        celestia: {
          name: 'celestia',
          chainId: 'celestia',
          domainId: 1128614981,
          protocol: ProtocolType.CosmosNative,
          bech32Prefix: 'celestia',
          slip44: 118,
          rpcUrls: [{ http: 'https://celestia-rpc.example.com' }],
          restUrls: [{ http: 'https://celestia-rest.example.com' }],
          grpcUrls: [{ http: 'https://celestia-grpc.example.com:443' }],
          nativeToken: {
            name: 'Celestia',
            symbol: 'TIA',
            decimals: 6,
            denom: 'utia',
          },
          gasPrice: { amount: '0.002', denom: 'utia' },
        },
        neutron: {
          name: 'neutron',
          chainId: 'neutron-1',
          domainId: 1853125230,
          protocol: ProtocolType.Cosmos,
          bech32Prefix: 'neutron',
          slip44: 118,
          rpcUrls: [{ http: 'https://neutron-rpc.example.com' }],
          restUrls: [{ http: 'https://neutron-rest.example.com' }],
          grpcUrls: [{ http: 'https://neutron-grpc.example.com:443' }],
          nativeToken: {
            name: 'Neutron',
            symbol: 'NTRN',
            decimals: 6,
            denom: 'untrn',
          },
          gasPrice: { amount: '0.0053', denom: 'untrn' },
        },
      });
    }

    it('claims IGP fees, funds 6-decimal deficits via chainAddresses, sweeps surplus, and records metrics', async () => {
      const multiProvider = createCosmosMultiProvider();
      const metrics = new KeyFunderMetrics(undefined);

      // Funder starts with 40 TIA (40_000_000 utia), IGP has 5 TIA claimable (threshold 2.4 TIA).
      // After claiming 5 TIA -> funder has 45 TIA.
      // Relayer has 2 TIA (< 40% of 12 TIA desired) -> needs 10 TIA -> funder drops to 35 TIA.
      // Sweep threshold 15 TIA: trigger = 30 TIA, target = 22.5 TIA -> 35 > 30, sweeps 12.5 TIA!
      const celestiaClient = new MockCosmosChainClient(
        'celestia',
        'celestia',
        CELESTIA_FUNDER,
        BigNumber.from('40000000'),
      );
      celestiaClient.balances.set(CELESTIA_RELAYER, BigNumber.from('2000000'));
      celestiaClient.igpClaimable = BigNumber.from('5000000');

      // Neutron relayer has 8 NTRN (>= 40% of 10 NTRN desired) -> skipped!
      const neutronClient = new MockCosmosChainClient(
        'neutron',
        'neutron',
        NEUTRON_FUNDER,
        BigNumber.from('50000000'),
      );
      neutronClient.balances.set(NEUTRON_RELAYER, BigNumber.from('8000000'));
      neutronClient.igpClaimable = BigNumber.from('1000000'); // below 2 NTRN threshold

      const config: KeyFunderConfig = {
        version: '1',
        roles: {
          'hyperlane-relayer': {
            address: EVM_RELAYER,
            chainAddresses: {
              celestia: CELESTIA_RELAYER,
              neutron: NEUTRON_RELAYER,
            },
          },
        },
        chains: {
          celestia: {
            balances: { 'hyperlane-relayer': '12' },
            igp: { address: COSMOS_NATIVE_IGP_ID, claimThreshold: '2.4' },
            sweep: {
              enabled: true,
              address: CELESTIA_SWEEP,
              threshold: '15',
              targetMultiplier: 1.5,
              triggerMultiplier: 2.0,
            },
          },
          neutron: {
            balances: { 'hyperlane-relayer': '10' },
            igp: { address: NEUTRON_IGP, claimThreshold: '2' },
          },
        },
      };

      const keyFunder = new KeyFunder(multiProvider, config, {
        logger: pino({ level: 'silent' }),
        metrics,
        cosmosClients: {
          celestia: celestiaClient,
          neutron: neutronClient,
        },
      });

      await keyFunder.fundAllChains();

      expect(celestiaClient.claimedIgps).to.deep.equal([COSMOS_NATIVE_IGP_ID]);
      expect(neutronClient.claimedIgps).to.deep.equal([]);

      expect(celestiaClient.sentTransfers).to.have.lengthOf(2);
      expect(celestiaClient.sentTransfers[0].recipient).to.equal(
        CELESTIA_RELAYER,
      );
      expect(celestiaClient.sentTransfers[0].amount.toString()).to.equal(
        '10000000',
      );
      expect(celestiaClient.sentTransfers[1].recipient).to.equal(
        CELESTIA_SWEEP,
      );
      expect(celestiaClient.sentTransfers[1].amount.toString()).to.equal(
        '12500000',
      );

      expect(neutronClient.sentTransfers).to.have.lengthOf(0);

      const metricsText = await metrics.getRegistry().metrics();
      expect(metricsText).to.include(
        `hyperlane_keyfunder_funding_amount{chain="celestia",address="${CELESTIA_RELAYER}",role="hyperlane-relayer"} 10`,
      );
      expect(metricsText).to.include(
        'hyperlane_keyfunder_igp_balance{chain="celestia"} 5',
      );
      expect(metricsText).to.include(
        'hyperlane_keyfunder_sweep_amount{chain="celestia"} 12.5',
      );
      expect(metricsText).to.include(
        'hyperlane_keyfunder_chain_funding_success{chain="celestia"} 1',
      );
      expect(metricsText).to.include(
        'hyperlane_keyfunder_chain_funding_success{chain="neutron"} 1',
      );
    });

    it('rejects erc20GasToken configuration on Cosmos chains', async () => {
      const multiProvider = createCosmosMultiProvider();
      const celestiaClient = new MockCosmosChainClient(
        'celestia',
        'celestia',
        CELESTIA_FUNDER,
        BigNumber.from('40000000'),
      );
      const config: KeyFunderConfig = {
        version: '1',
        roles: {
          'hyperlane-relayer': { address: CELESTIA_RELAYER },
        },
        chains: {
          celestia: {
            erc20GasToken: {
              address: EVM_RELAYER,
              decimals: 6,
            },
            balances: { 'hyperlane-relayer': '12' },
          },
        },
      };

      const keyFunder = new KeyFunder(multiProvider, config, {
        logger: pino({ level: 'silent' }),
        cosmosClients: { celestia: celestiaClient },
      });

      let caughtError: unknown;
      try {
        await keyFunder.fundChain('celestia');
      } catch (error) {
        caughtError = error;
      }
      expect(caughtError).to.be.instanceOf(Error);
      expect((caughtError as Error).message).to.include('erc20GasToken');
    });

    it('rejects excess fractional decimals in sweep, claim, or role balances before any IGP claim or funding transfer', async () => {
      for (const invalidCase of [
        {
          label: 'sweep.threshold',
          patch: (cfg: KeyFunderConfig) => {
            cfg.chains.celestia.sweep = {
              enabled: true,
              address: CELESTIA_SWEEP,
              threshold: '0.0000001',
              targetMultiplier: 1.5,
              triggerMultiplier: 2.0,
            };
          },
        },
        {
          label: 'igp.claimThreshold',
          patch: (cfg: KeyFunderConfig) => {
            cfg.chains.celestia.igp = {
              address: COSMOS_NATIVE_IGP_ID,
              claimThreshold: '1.0000005',
            };
          },
        },
        {
          label: 'balances.hyperlane-relayer',
          patch: (cfg: KeyFunderConfig) => {
            cfg.chains.celestia.balances = {
              'hyperlane-relayer': '12.0000009',
            };
          },
        },
      ]) {
        const multiProvider = createCosmosMultiProvider();
        const celestiaClient = new MockCosmosChainClient(
          'celestia',
          'celestia',
          CELESTIA_FUNDER,
          BigNumber.from('40000000'),
        );
        celestiaClient.balances.set(CELESTIA_RELAYER, BigNumber.from(0));
        celestiaClient.igpClaimable = BigNumber.from('9000000');

        const config: KeyFunderConfig = {
          version: '1',
          roles: {
            'hyperlane-relayer': { address: CELESTIA_RELAYER },
          },
          chains: {
            celestia: {
              balances: { 'hyperlane-relayer': '12' },
              igp: { address: COSMOS_NATIVE_IGP_ID, claimThreshold: '2' },
              sweep: {
                enabled: true,
                address: CELESTIA_SWEEP,
                threshold: '15',
                targetMultiplier: 1.5,
                triggerMultiplier: 2.0,
              },
            },
          },
        };
        invalidCase.patch(config);

        const keyFunder = new KeyFunder(multiProvider, config, {
          logger: pino({ level: 'silent' }),
          cosmosClients: { celestia: celestiaClient },
        });

        let precisionError: unknown;
        try {
          await keyFunder.fundChain('celestia');
        } catch (error) {
          precisionError = error;
        }
        expect(precisionError).to.be.instanceOf(Error);
        expect((precisionError as Error).message).to.include(invalidCase.label);
        expect((precisionError as Error).message).to.include('6 decimals');
        expect(celestiaClient.claimedIgps).to.have.lengthOf(0);
        expect(celestiaClient.sentTransfers).to.have.lengthOf(0);
      }
    });

    it('accepts amounts with extra trailing fractional zeros on 6-decimal chains', async () => {
      const multiProvider = createCosmosMultiProvider();
      const celestiaClient = new MockCosmosChainClient(
        'celestia',
        'celestia',
        CELESTIA_FUNDER,
        BigNumber.from('40000000'),
      );
      celestiaClient.balances.set(CELESTIA_RELAYER, BigNumber.from('2000000'));
      celestiaClient.igpClaimable = BigNumber.from('5000000');

      const config: KeyFunderConfig = {
        version: '1',
        roles: {
          'hyperlane-relayer': { address: CELESTIA_RELAYER },
        },
        chains: {
          celestia: {
            balances: { 'hyperlane-relayer': '12.00000000' },
            igp: {
              address: COSMOS_NATIVE_IGP_ID,
              claimThreshold: '2.40000000',
            },
            sweep: {
              enabled: true,
              address: CELESTIA_SWEEP,
              threshold: '15.00000000',
              targetMultiplier: 1.5,
              triggerMultiplier: 2.0,
            },
          },
        },
      };

      const keyFunder = new KeyFunder(multiProvider, config, {
        logger: pino({ level: 'silent' }),
        cosmosClients: { celestia: celestiaClient },
      });

      await keyFunder.fundChain('celestia');
      expect(celestiaClient.claimedIgps).to.deep.equal([COSMOS_NATIVE_IGP_ID]);
      expect(celestiaClient.sentTransfers).to.have.lengthOf(2);
    });

    it('fails fast when funder balance is insufficient or CosmosChainClient is missing', async () => {
      const multiProvider = createCosmosMultiProvider();
      const lowBalanceClient = new MockCosmosChainClient(
        'celestia',
        'celestia',
        CELESTIA_FUNDER,
        BigNumber.from('3000000'), // 3 TIA < 12 TIA needed
      );

      const config: KeyFunderConfig = {
        version: '1',
        roles: {
          'hyperlane-relayer': { address: CELESTIA_RELAYER },
        },
        chains: {
          celestia: { balances: { 'hyperlane-relayer': '12' } },
        },
      };

      const insufficientFunder = new KeyFunder(multiProvider, config, {
        logger: pino({ level: 'silent' }),
        cosmosClients: { celestia: lowBalanceClient },
      });

      let insufficientErr: unknown;
      try {
        await insufficientFunder.fundChain('celestia');
      } catch (error) {
        insufficientErr = error;
      }
      expect(insufficientErr).to.be.instanceOf(Error);
      expect((insufficientErr as Error).message).to.include(
        'Insufficient funder balance on celestia',
      );
      expect(lowBalanceClient.sentTransfers).to.have.lengthOf(0);

      const missingClientFunder = new KeyFunder(multiProvider, config, {
        logger: pino({ level: 'silent' }),
      });

      let missingClientErr: unknown;
      try {
        await missingClientFunder.fundChain('celestia');
      } catch (error) {
        missingClientErr = error;
      }
      expect(missingClientErr).to.be.instanceOf(Error);
      expect((missingClientErr as Error).message).to.include(
        'Missing CosmosChainClient for Cosmos chain: celestia',
      );
    });
  });
});
