import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  MultiProvider,
  TokenStandard,
  TxSubmitterType,
  type WarpCoreConfig,
} from '@hyperlane-xyz/sdk';
import { ProtocolType } from '@hyperlane-xyz/utils';

import { type ExtendedSubmissionStrategy } from '../../../submitters/types.js';

import { getSubmitterChains, resolveChains } from './chainResolver.js';

type Submitter = ExtendedSubmissionStrategy['submitter'];

describe('getSubmitterChains', () => {
  it('should return chain for a JSON_RPC submitter', () => {
    const submitter: Submitter = {
      type: TxSubmitterType.JSON_RPC,
      chain: 'ethereum',
    };
    expect(getSubmitterChains(submitter)).to.deep.equal(['ethereum']);
  });

  it('should return chain for a Gnosis Safe submitter', () => {
    const submitter: Submitter = {
      type: TxSubmitterType.GNOSIS_SAFE,
      chain: 'arbitrum',
      safeAddress: '0x0000000000000000000000000000000000000001',
    };
    expect(getSubmitterChains(submitter)).to.deep.equal(['arbitrum']);
  });

  it('should return origin, destination, and internal submitter chains for an ICA submitter', () => {
    const submitter: Submitter = {
      type: TxSubmitterType.INTERCHAIN_ACCOUNT,
      chain: 'ethereum',
      owner: '0x0000000000000000000000000000000000000001',
      destinationChain: 'arbitrum',
      internalSubmitter: {
        type: TxSubmitterType.JSON_RPC,
        chain: 'ethereum',
      },
    };
    expect(getSubmitterChains(submitter)).to.deep.equal([
      'ethereum',
      'arbitrum',
      'ethereum',
    ]);
  });

  it('should return chain and proposer submitter chains for a Timelock submitter', () => {
    const submitter: Submitter = {
      type: TxSubmitterType.TIMELOCK_CONTROLLER,
      chain: 'optimism',
      timelockAddress: '0x0000000000000000000000000000000000000002',
      proposerSubmitter: {
        type: TxSubmitterType.JSON_RPC,
        chain: 'optimism',
      },
    };
    const result = getSubmitterChains(submitter);
    expect(result).to.deep.equal(['optimism', 'optimism']);
  });

  it('should return chain and proposer submitter chains for an AccessManager submitter', () => {
    const submitter: Submitter = {
      type: TxSubmitterType.ACCESS_MANAGER,
      chain: 'optimism',
      accessManagerAddress: '0x0000000000000000000000000000000000000002',
      proposerSubmitter: {
        type: TxSubmitterType.GNOSIS_TX_BUILDER,
        chain: 'optimism',
        safeAddress: '0x0000000000000000000000000000000000000003',
        version: '1.0',
      },
    };
    expect(getSubmitterChains(submitter)).to.deep.equal([
      'optimism',
      'optimism',
    ]);
  });

  it('should include the ICA origin chain for an AccessManager with an ICA proposer', () => {
    const submitter: Submitter = {
      type: TxSubmitterType.ACCESS_MANAGER,
      chain: 'arbitrum',
      accessManagerAddress: '0x0000000000000000000000000000000000000002',
      proposerSubmitter: {
        type: TxSubmitterType.INTERCHAIN_ACCOUNT,
        chain: 'ethereum',
        owner: '0x0000000000000000000000000000000000000001',
        destinationChain: 'arbitrum',
        internalSubmitter: {
          type: TxSubmitterType.JSON_RPC,
          chain: 'ethereum',
        },
      },
    };
    expect(getSubmitterChains(submitter)).to.deep.equal([
      'arbitrum',
      'ethereum',
      'arbitrum',
      'ethereum',
    ]);
  });

  it('should handle nested ICA with Gnosis Safe internal submitter', () => {
    const submitter: Submitter = {
      type: TxSubmitterType.INTERCHAIN_ACCOUNT,
      chain: 'ethereum',
      owner: '0x0000000000000000000000000000000000000001',
      destinationChain: 'arbitrum',
      internalSubmitter: {
        type: TxSubmitterType.GNOSIS_SAFE,
        chain: 'ethereum',
        safeAddress: '0x0000000000000000000000000000000000000003',
      },
    };
    expect(getSubmitterChains(submitter)).to.deep.equal([
      'ethereum',
      'arbitrum',
      'ethereum',
    ]);
  });
});

describe('resolveChains — STATUS command', () => {
  const statusArgv = (overrides: Record<string, any> = {}) => ({
    _: ['status'],
    ...overrides,
  });

  it('returns only origin when origin provided', async () => {
    const result = await resolveChains(statusArgv({ origin: 'bsc' }));
    expect(result).to.deep.equal(['bsc']);
  });

  it('returns empty array when origin not provided', async () => {
    const result = await resolveChains(statusArgv());
    expect(result).to.deep.equal([]);
  });
});

describe('resolveChains — HOOK_APPLY command', () => {
  let temporaryDirectory: string;

  beforeEach(() => {
    temporaryDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'hook-apply-chains-'),
    );
  });

  afterEach(() => {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  function writeStrategy(
    strategy: Record<string, ExtendedSubmissionStrategy>,
  ): string {
    const filepath = path.join(temporaryDirectory, 'strategy.json');
    fs.writeFileSync(filepath, JSON.stringify(strategy));
    return filepath;
  }

  it('includes the ICA origin needed by its internal submitter', async () => {
    const strategy = writeStrategy({
      arbitrum: {
        submitter: {
          type: TxSubmitterType.INTERCHAIN_ACCOUNT,
          chain: 'ethereum',
          destinationChain: 'arbitrum',
          owner: '0x0000000000000000000000000000000000000001',
          internalSubmitter: {
            type: TxSubmitterType.JSON_RPC,
            chain: 'ethereum',
          },
        },
      },
    });

    expect(
      await resolveChains({
        _: ['hook', 'apply'],
        chain: 'arbitrum',
        strategy,
      }),
    ).to.deep.equal(['arbitrum', 'ethereum']);
  });

  it('does not provision chains from unrelated strategy entries', async () => {
    const strategy = writeStrategy({
      arbitrum: {
        submitter: { type: TxSubmitterType.JSON_RPC, chain: 'arbitrum' },
      },
      optimism: {
        submitter: {
          type: TxSubmitterType.INTERCHAIN_ACCOUNT,
          chain: 'ethereum',
          destinationChain: 'optimism',
          owner: '0x0000000000000000000000000000000000000001',
          internalSubmitter: {
            type: TxSubmitterType.JSON_RPC,
            chain: 'ethereum',
          },
        },
      },
    });

    expect(
      await resolveChains({
        _: ['hook', 'apply'],
        chain: 'arbitrum',
        strategy,
      }),
    ).to.deep.equal(['arbitrum']);
  });

  it('preserves direct submission without a strategy', async () => {
    expect(
      await resolveChains({ _: ['hook', 'apply'], chain: 'arbitrum' }),
    ).to.deep.equal(['arbitrum']);
  });
});

describe('resolveChains — WARP_DUSTER command', () => {
  let temporaryDirectory: string;

  beforeEach(() => {
    temporaryDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'warp-duster-chains-'),
    );
  });

  afterEach(() => {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  function makeDusterContext(warpRoutes: Record<string, WarpCoreConfig>) {
    const multiProvider = new MultiProvider({
      ethereum: {
        name: 'ethereum',
        chainId: 1,
        domainId: 1,
        protocol: ProtocolType.Ethereum,
        rpcUrls: [{ http: 'http://127.0.0.1:8545' }],
      },
      arbitrum: {
        name: 'arbitrum',
        chainId: 42161,
        domainId: 42161,
        protocol: ProtocolType.Ethereum,
        rpcUrls: [{ http: 'http://127.0.0.1:8546' }],
      },
      solanamainnet: {
        name: 'solanamainnet',
        chainId: 1399811149,
        domainId: 1399811149,
        protocol: ProtocolType.Sealevel,
        rpcUrls: [{ http: 'http://127.0.0.1:8899' }],
      },
    });

    const registry = {
      listRegistryContent: async () => ({
        deployments: {
          warpRoutes: Object.fromEntries(
            Object.keys(warpRoutes).map((k) => [k, k]),
          ),
          warpDeployConfig: {},
        },
      }),
      getWarpRoute: async (id: string) => warpRoutes[id] ?? null,
      getWarpRoutes: async () => warpRoutes,
    };

    return { multiProvider, registry, skipConfirmation: true };
  }

  it('filters mixed EVM + Sealevel warp routes to EVM destination chains only', async () => {
    const routeId = 'USDC/ethereum-solanamainnet';
    const context = makeDusterContext({
      [routeId]: {
        tokens: [
          {
            chainName: 'ethereum',
            standard: TokenStandard.EvmHypCollateral,
            name: 'USD Coin',
            symbol: 'USDC',
            decimals: 6,
            addressOrDenom: '0x1111111111111111111111111111111111111111',
          },
          {
            chainName: 'solanamainnet',
            standard: TokenStandard.SealevelHypSynthetic,
            name: 'USD Coin',
            symbol: 'USDC',
            decimals: 6,
            addressOrDenom: '11111111111111111111111111111111',
          },
        ],
      },
    });

    const chains = await resolveChains({
      _: ['warp', 'duster'],
      warpRouteId: routeId,
      context,
    });
    expect(chains).to.deep.equal(['ethereum']);
  });

  it('rejects explicitly requested non-EVM chains in --chains', async () => {
    const routeId = 'USDC/ethereum-solanamainnet';
    const context = makeDusterContext({
      [routeId]: {
        tokens: [
          {
            chainName: 'ethereum',
            standard: TokenStandard.EvmHypCollateral,
            name: 'USD Coin',
            symbol: 'USDC',
            decimals: 6,
            addressOrDenom: '0x1111111111111111111111111111111111111111',
          },
          {
            chainName: 'solanamainnet',
            standard: TokenStandard.SealevelHypSynthetic,
            name: 'USD Coin',
            symbol: 'USDC',
            decimals: 6,
            addressOrDenom: '11111111111111111111111111111111',
          },
        ],
      },
    });

    let caughtError: unknown;
    try {
      await resolveChains({
        _: ['warp', 'duster'],
        warpRouteId: routeId,
        chains: ['solanamainnet'],
        context,
      });
    } catch (err) {
      caughtError = err;
    }
    expect(caughtError).to.be.instanceOf(Error);
    if (caughtError instanceof Error) {
      expect(caughtError.message).to.include('solanamainnet');
      expect(caughtError.message).to.include('supports EVM chains only');
    }
  });

  it('does not restore disabled or native-only chains via empty-set fallback', async () => {
    const nativeRouteId = 'ETH/ethereum-arbitrum';
    const context = makeDusterContext({
      [nativeRouteId]: {
        tokens: [
          {
            chainName: 'ethereum',
            standard: TokenStandard.EvmHypNative,
            name: 'Ether',
            symbol: 'ETH',
            decimals: 18,
            addressOrDenom: '0x1111111111111111111111111111111111111111',
          },
          {
            chainName: 'arbitrum',
            standard: TokenStandard.EvmHypSynthetic,
            name: 'Ether',
            symbol: 'ETH',
            decimals: 18,
            addressOrDenom: '0x2222222222222222222222222222222222222222',
          },
        ],
      },
    });

    // Excludes native-only ethereum leg during signer chain resolution
    const eligibleChains = await resolveChains({
      _: ['warp', 'duster'],
      warpRouteId: nativeRouteId,
      context,
    });
    expect(eligibleChains).to.deep.equal(['arbitrum']);

    // Explicitly requesting a chain disabled in config rejects instead of restoring it
    const disabledConfigPath = path.join(
      temporaryDirectory,
      'disabled-chain.json',
    );
    fs.writeFileSync(
      disabledConfigPath,
      JSON.stringify({
        warpRouteId: nativeRouteId,
        chains: {
          arbitrum: {
            enabled: false,
          },
        },
      }),
    );

    let disabledErr: unknown;
    try {
      await resolveChains({
        _: ['warp', 'duster'],
        config: disabledConfigPath,
        chains: ['arbitrum'],
        context: makeDusterContext({
          [nativeRouteId]: {
            tokens: [
              {
                chainName: 'arbitrum',
                standard: TokenStandard.EvmHypSynthetic,
                name: 'Ether',
                symbol: 'ETH',
                decimals: 18,
                addressOrDenom: '0x2222222222222222222222222222222222222222',
              },
            ],
          },
        }),
      });
    } catch (err) {
      disabledErr = err;
    }
    expect(disabledErr).to.be.instanceOf(Error);
    if (disabledErr instanceof Error) {
      expect(disabledErr.message).to.include('No eligible EVM chains found');
    }
  });

  it('resolves multiple symbol-only routes that split the requested --chains list', async () => {
    const configPath = path.join(temporaryDirectory, 'multi-symbol.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        warpRouteIds: ['USDC', 'DAI'],
      }),
    );

    const context = makeDusterContext({
      'USDC/ethereum-solanamainnet': {
        tokens: [
          {
            chainName: 'ethereum',
            standard: TokenStandard.EvmHypCollateral,
            name: 'USD Coin',
            symbol: 'USDC',
            decimals: 6,
            addressOrDenom: '0x1111111111111111111111111111111111111111',
          },
          {
            chainName: 'solanamainnet',
            standard: TokenStandard.SealevelHypSynthetic,
            name: 'USD Coin',
            symbol: 'USDC',
            decimals: 6,
            addressOrDenom: '11111111111111111111111111111111',
          },
        ],
      },
      'DAI/arbitrum-solanamainnet': {
        tokens: [
          {
            chainName: 'arbitrum',
            standard: TokenStandard.EvmHypCollateral,
            name: 'Dai',
            symbol: 'DAI',
            decimals: 18,
            addressOrDenom: '0x2222222222222222222222222222222222222222',
          },
          {
            chainName: 'solanamainnet',
            standard: TokenStandard.SealevelHypSynthetic,
            name: 'Dai',
            symbol: 'DAI',
            decimals: 9,
            addressOrDenom: '11111111111111111111111111111111',
          },
        ],
      },
    });

    const chains = await resolveChains({
      _: ['warp', 'duster'],
      config: configPath,
      chains: ['ethereum', 'arbitrum'],
      context,
    });
    expect(chains).to.deep.equal(['ethereum', 'arbitrum']);
  });

  it('rejects non-array --chains values at dispatch validation', async () => {
    const context = makeDusterContext({});
    let validationErr: unknown;
    try {
      await resolveChains({
        _: ['warp', 'duster'],
        chains: 'ethereum',
        context,
      });
    } catch (err) {
      validationErr = err;
    }
    expect(validationErr).to.be.instanceOf(Error);
    if (validationErr instanceof Error) {
      expect(validationErr.message).to.include(
        'Expected --chains to be an array',
      );
    }
  });

  it('resolves explicit router chains from a duster config file', async () => {
    const configPath = path.join(temporaryDirectory, 'duster.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        dustAmount: '0.0005',
        chains: {
          arbitrum: {
            routers: ['0x2222222222222222222222222222222222222222'],
          },
        },
      }),
    );

    const context = makeDusterContext({});
    const chains = await resolveChains({
      _: ['warp', 'dust'],
      config: configPath,
      context,
    });
    expect(chains).to.deep.equal(['arbitrum']);
  });
});
