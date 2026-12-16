import { expect } from 'chai';
import { BigNumber, Wallet, ethers } from 'ethers';
import { pino } from 'pino';
import sinon from 'sinon';

import { type ChainMetadata, MultiProvider } from '@hyperlane-xyz/sdk';
import { ProtocolType, bytesToAddressCosmos } from '@hyperlane-xyz/utils';

import type { KeyFunderConfig } from '../config/types.js';
import { KeyFunder } from '../core/KeyFunder.js';
import type { CosmosChainClient } from '../cosmos/CosmosChainClient.js';
import { KeyFunderMetrics } from '../metrics/Metrics.js';

import {
  configureKeyFunderSigners,
  createEvmSigner,
} from './keyFunderSigners.js';

const TEST_HEX_KEY_1 = `0x${'11'.repeat(32)}`;
const TEST_HEX_KEY_2 = `0x${'22'.repeat(32)}`;
const TEST_MNEMONIC = `${'abandon '.repeat(11)}about`;
const EVM_RELAYER = `0x${'33'.repeat(20)}`;
const CELESTIA_FUNDER = bytesToAddressCosmos(
  new Uint8Array(20).fill(0x41),
  'celestia',
);
const CELESTIA_RELAYER = bytesToAddressCosmos(
  new Uint8Array(20).fill(0x42),
  'celestia',
);
const NEUTRON_FUNDER = bytesToAddressCosmos(
  new Uint8Array(20).fill(0x51),
  'neutron',
);
const NEUTRON_RELAYER = bytesToAddressCosmos(
  new Uint8Array(20).fill(0x52),
  'neutron',
);

function buildChainMetadata(): Record<string, ChainMetadata> {
  return {
    ethereum: {
      name: 'ethereum',
      chainId: 1,
      domainId: 1,
      protocol: ProtocolType.Ethereum,
      rpcUrls: [{ http: 'https://eth-rpc.example.com' }],
      nativeToken: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    },
    arbitrum: {
      name: 'arbitrum',
      chainId: 42161,
      domainId: 42161,
      protocol: ProtocolType.Ethereum,
      rpcUrls: [{ http: 'https://arb-rpc.example.com' }],
      nativeToken: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    },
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
  };
}

function createFakeCosmosClient(funderAddress: string): CosmosChainClient {
  return {
    getFunderAddress: () => funderAddress,
    getBalance: async (addr: string) =>
      addr === funderAddress
        ? BigNumber.from('50000000')
        : BigNumber.from('10000000'),
    sendNativeTokens: async () => ({ transactionHash: 'cosmos-tx-1' }),
    getIgpClaimableBalance: async () => BigNumber.from(0),
    claimIgp: async () => ({ transactionHash: 'cosmos-claim-1' }),
    disconnect: () => undefined,
  };
}

describe('configureKeyFunderSigners', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('supports a mnemonic HYP_KEY on Cosmos-only configurations without constructing an EVM Wallet', async () => {
    const chainMetadata = buildChainMetadata();
    const multiProvider = new MultiProvider(chainMetadata);
    const connectCosmosClientFn = sinon
      .stub()
      .resolves(createFakeCosmosClient(CELESTIA_FUNDER));

    const config: KeyFunderConfig = {
      version: '1',
      roles: { relayer: { address: CELESTIA_RELAYER } },
      chains: {
        celestia: { balances: { relayer: '5' } },
      },
    };

    const setup = await configureKeyFunderSigners({
      config,
      chainMetadata,
      multiProvider,
      privateKey: TEST_MNEMONIC,
      logger: pino({ level: 'silent' }),
      env: {},
      connectCosmosClientFn,
    });

    expect(setup.cosmosChains).to.deep.equal(['celestia']);
    sinon.assert.calledOnceWithExactly(
      connectCosmosClientFn,
      chainMetadata.celestia,
      TEST_MNEMONIC,
    );
  });

  it('reuses the default EVM Wallet across EVM chains and applies per-chain overrides when configured', async () => {
    const chainMetadata = buildChainMetadata();
    const provider = sinon.createStubInstance(ethers.providers.JsonRpcProvider);
    const multiProvider = new MultiProvider(chainMetadata);
    sinon.stub(multiProvider, 'getProvider').returns(provider);
    const setSignerSpy = sinon.spy(multiProvider, 'setSigner');

    const config: KeyFunderConfig = {
      version: '1',
      roles: { relayer: { address: EVM_RELAYER } },
      chains: {
        ethereum: { balances: { relayer: '1' } },
        arbitrum: { balances: { relayer: '1' } },
      },
    };

    await configureKeyFunderSigners({
      config,
      chainMetadata,
      multiProvider,
      privateKey: TEST_HEX_KEY_1,
      logger: pino({ level: 'silent' }),
      env: {},
    });

    sinon.assert.calledTwice(setSignerSpy);
    const ethSigner = setSignerSpy.firstCall.args[1];
    const arbSigner = setSignerSpy.secondCall.args[1];
    expect(ethSigner).to.equal(arbSigner);

    // With HYP_KEY_ARBITRUM override, arbitrum gets its own Wallet.
    const overrideMultiProvider = new MultiProvider(chainMetadata);
    sinon.stub(overrideMultiProvider, 'getProvider').returns(provider);
    const overrideSpy = sinon.spy(overrideMultiProvider, 'setSigner');
    await configureKeyFunderSigners({
      config,
      chainMetadata,
      multiProvider: overrideMultiProvider,
      privateKey: TEST_HEX_KEY_1,
      logger: pino({ level: 'silent' }),
      env: { HYP_KEY_ARBITRUM: TEST_HEX_KEY_2 },
    });
    expect(overrideSpy.firstCall.args[1]).to.not.equal(
      overrideSpy.secondCall.args[1],
    );
    expect(await overrideSpy.secondCall.args[1].getAddress()).to.equal(
      new Wallet(TEST_HEX_KEY_2).address,
    );
  });

  it('sanitizes invalid EVM private key errors for both HYP_KEY and HYP_KEY_<CHAIN> without leaking secret material', async () => {
    let directError: unknown;
    try {
      createEvmSigner('ethereum', TEST_MNEMONIC, 'HYP_KEY');
    } catch (error) {
      directError = error;
    }
    expect(directError).to.be.instanceOf(Error);
    expect((directError as Error).message).to.equal(
      'Invalid EVM private key for chain ethereum in HYP_KEY',
    );
    expect((directError as Error).message).to.not.include('abandon');
    expect((directError as Error).message).to.not.include('about');

    const chainMetadata = buildChainMetadata();
    const provider = sinon.createStubInstance(ethers.providers.JsonRpcProvider);
    const multiProvider = new MultiProvider(chainMetadata);
    sinon.stub(multiProvider, 'getProvider').returns(provider);
    const config: KeyFunderConfig = {
      version: '1',
      roles: { relayer: { address: EVM_RELAYER } },
      chains: {
        ethereum: { balances: { relayer: '1' } },
        arbitrum: { balances: { relayer: '1' } },
      },
    };

    let overrideError: unknown;
    try {
      await configureKeyFunderSigners({
        config,
        chainMetadata,
        multiProvider,
        privateKey: TEST_HEX_KEY_1,
        logger: pino({ level: 'silent' }),
        env: { HYP_KEY_ARBITRUM: TEST_MNEMONIC },
      });
    } catch (error) {
      overrideError = error;
    }
    expect(overrideError).to.be.instanceOf(Error);
    expect((overrideError as Error).message).to.equal(
      'Invalid EVM private key for chain arbitrum in HYP_KEY_ARBITRUM',
    );
    expect((overrideError as Error).message).to.not.include('abandon');
  });

  it('skips chainsToSkip before connecting Cosmos clients and isolates per-chain Cosmos RPC failures', async () => {
    const chainMetadata = buildChainMetadata();
    const multiProvider = new MultiProvider(chainMetadata);
    const provider = sinon.createStubInstance(ethers.providers.JsonRpcProvider);
    (provider as unknown as { _isProvider: boolean })._isProvider = true;
    provider.getBalance.resolves(ethers.utils.parseEther('10'));
    multiProvider.setProvider('ethereum', provider);

    const metrics = new KeyFunderMetrics(undefined);
    const connectCosmosClientFn = sinon.stub();
    connectCosmosClientFn
      .withArgs(chainMetadata.celestia, TEST_HEX_KEY_1)
      .rejects(new Error('celestia RPC unavailable'));
    connectCosmosClientFn
      .withArgs(chainMetadata.neutron, TEST_HEX_KEY_1)
      .resolves(createFakeCosmosClient(NEUTRON_FUNDER));

    const config: KeyFunderConfig = {
      version: '1',
      roles: {
        relayer: {
          address: EVM_RELAYER,
          chainAddresses: {
            celestia: CELESTIA_RELAYER,
            neutron: NEUTRON_RELAYER,
          },
        },
      },
      chains: {
        ethereum: { balances: { relayer: '5' } },
        celestia: { balances: { relayer: '5' } },
        neutron: { balances: { relayer: '5' } },
      },
      chainsToSkip: ['neutron'],
    };

    // First verify chainsToSkip skips neutron before connectCosmosChainClient is called,
    // and celestia's RPC failure does not block ethereum funding!
    const cosmosClients: Record<string, CosmosChainClient> = {};
    const setup = await configureKeyFunderSigners({
      config,
      chainMetadata,
      multiProvider,
      privateKey: TEST_HEX_KEY_1,
      logger: pino({ level: 'silent' }),
      metrics,
      cosmosClients,
      env: {},
      connectCosmosClientFn,
    });

    // neutron was in chainsToSkip so connectCosmosClientFn was only called for celestia.
    sinon.assert.calledOnceWithExactly(
      connectCosmosClientFn,
      chainMetadata.celestia,
      TEST_HEX_KEY_1,
    );
    expect(setup.cosmosChains).to.deep.equal([]);
    expect(setup.cosmosClientErrors.celestia.message).to.equal(
      'celestia RPC unavailable',
    );

    const funder = new KeyFunder(multiProvider, config, {
      logger: pino({ level: 'silent' }),
      metrics,
      cosmosClients,
      cosmosClientErrors: setup.cosmosClientErrors,
    });

    // ethereum succeeds (10 ETH >= 5 ETH desired) while celestia fails cleanly without aborting ethereum!
    await funder.fundAllChains();

    const metricsOutput = await metrics.getRegistry().metrics();
    expect(metricsOutput).to.include(
      'hyperlane_keyfunder_chain_funding_success{chain="ethereum"} 1',
    );
    expect(metricsOutput).to.include(
      'hyperlane_keyfunder_chain_funding_success{chain="celestia"} 0',
    );
    expect(metricsOutput).to.not.include('chain="neutron"');

    // Also verify a healthy Cosmos chain (neutron) still connects and gets funded
    // when another Cosmos chain (celestia) fails to connect.
    const multiVmMetrics = new KeyFunderMetrics(undefined);
    const multiVmCosmosClients: Record<string, CosmosChainClient> = {};
    const multiVmConfig: KeyFunderConfig = {
      ...config,
      chainsToSkip: [],
    };
    const multiVmSetup = await configureKeyFunderSigners({
      config: multiVmConfig,
      chainMetadata,
      multiProvider,
      privateKey: TEST_HEX_KEY_1,
      logger: pino({ level: 'silent' }),
      metrics: multiVmMetrics,
      cosmosClients: multiVmCosmosClients,
      env: {},
      connectCosmosClientFn,
    });
    expect(multiVmSetup.cosmosChains).to.deep.equal(['neutron']);
    const multiVmFunder = new KeyFunder(multiProvider, multiVmConfig, {
      logger: pino({ level: 'silent' }),
      metrics: multiVmMetrics,
      cosmosClients: multiVmCosmosClients,
      cosmosClientErrors: multiVmSetup.cosmosClientErrors,
    });
    await multiVmFunder.fundAllChains();

    const multiVmMetricsOutput = await multiVmMetrics.getRegistry().metrics();
    expect(multiVmMetricsOutput).to.include(
      'hyperlane_keyfunder_chain_funding_success{chain="ethereum"} 1',
    );
    expect(multiVmMetricsOutput).to.include(
      'hyperlane_keyfunder_chain_funding_success{chain="neutron"} 1',
    );
    expect(multiVmMetricsOutput).to.include(
      'hyperlane_keyfunder_chain_funding_success{chain="celestia"} 0',
    );
  });
});
