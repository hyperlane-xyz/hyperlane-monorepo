#!/usr/bin/env node
import 'zod/compile';

import { Wallet } from 'ethers';

import { DEFAULT_GITHUB_REGISTRY } from '@hyperlane-xyz/registry';
import { getRegistry } from '@hyperlane-xyz/registry/fs';
import { ChainMetadata, HyperlaneIgp, MultiProvider } from '@hyperlane-xyz/sdk';
import { TronWallet } from '@hyperlane-xyz/tron-sdk';
import {
  ProtocolType,
  applyRpcUrlOverridesFromEnv,
  assert,
  createServiceLogger,
  rootLogger,
} from '@hyperlane-xyz/utils';

import { KeyFunderConfigLoader } from './config/KeyFunderConfig.js';
import { KeyFunder } from './core/KeyFunder.js';
import {
  connectCosmosChainClient,
  isCosmosProtocol,
  type CosmosChainClient,
} from './cosmos/CosmosChainClient.js';
import { KeyFunderMetrics } from './metrics/Metrics.js';

function getPrivateKeyForChain(chain: string, defaultKey: string): string {
  const envKey = `HYP_KEY_${chain.toUpperCase().replace(/-/g, '_')}`;
  const chainKey = process.env[envKey]?.trim();
  return chainKey && chainKey.length > 0 ? chainKey : defaultKey;
}

async function main(): Promise<void> {
  const VERSION = process.env.SERVICE_VERSION ?? 'dev';

  const configFile = process.env.KEYFUNDER_CONFIG_FILE;
  if (!configFile) {
    rootLogger.error('KEYFUNDER_CONFIG_FILE environment variable is required');
    process.exit(1);
  }

  const privateKey = process.env.HYP_KEY;
  if (!privateKey) {
    rootLogger.error('HYP_KEY environment variable is required');
    process.exit(1);
  }

  const logger = await createServiceLogger({
    service: 'keyfunder',
    version: VERSION,
  });

  logger.info(
    { version: VERSION, configFile },
    'Starting Hyperlane KeyFunder Service',
  );

  const cosmosClients: Record<string, CosmosChainClient> = {};

  try {
    const configLoader = KeyFunderConfigLoader.load(configFile);
    const config = configLoader.config;
    const configuredChains = configLoader.getConfiguredChains();
    logger.info({ chains: configuredChains }, 'Loaded keyfunder configuration');

    const registryUri = process.env.REGISTRY_URI ?? DEFAULT_GITHUB_REGISTRY;
    const registry = getRegistry({
      registryUris: [registryUri],
      enableProxy: true,
      logger: rootLogger,
    });
    logger.info({ registryUri }, 'Initialized registry');

    const chainMetadata = await registry.getMetadata();
    const overriddenChains = applyRpcUrlOverridesFromEnv(chainMetadata, {
      chainNames: configuredChains,
    });
    if (overriddenChains.length > 0) {
      logger.info(
        { chains: overriddenChains, count: overriddenChains.length },
        'Applied RPC overrides from environment variables',
      );
    }
    logger.info(
      `Loaded metadata for ${Object.keys(chainMetadata).length} chains`,
    );

    const multiProvider = new MultiProvider(chainMetadata);
    // Tron's JSON-RPC rejects eth_sendRawTransaction, so Tron chains need a
    // TronWallet (native HTTP wallet API) for the funding write path. Cosmos
    // and CosmosNative chains use CosmJS clients; other chains use a standard
    // ethers Wallet. setSharedSigner can't be mixed with per-chain signers, so
    // wire every configured chain explicitly.
    const defaultEvmSigner = new Wallet(privateKey);
    const tronChains: string[] = [];
    const cosmosChains: string[] = [];

    for (const chain of configuredChains) {
      const metadata: ChainMetadata | undefined = chainMetadata[chain];
      assert(metadata, `Missing metadata for chain: ${chain}`);
      const chainPrivateKey = getPrivateKeyForChain(chain, privateKey);

      if (isCosmosProtocol(metadata.protocol)) {
        cosmosClients[chain] = await connectCosmosChainClient(
          metadata,
          chainPrivateKey,
        );
        cosmosChains.push(chain);
      } else if (metadata.protocol === ProtocolType.Tron) {
        assert(
          metadata.rpcUrls.length,
          `No RPC URLs configured for Tron chain: ${chain}`,
        );
        const rpcUrl = metadata.rpcUrls[0].http;
        multiProvider.setSigner(chain, new TronWallet(chainPrivateKey, rpcUrl));
        tronChains.push(chain);
      } else {
        const signer =
          chainPrivateKey === privateKey
            ? defaultEvmSigner
            : new Wallet(chainPrivateKey);
        multiProvider.setSigner(chain, signer);
      }
    }
    logger.info(
      { tronChains, cosmosChains, totalChains: configuredChains.length },
      'Initialized MultiProvider and chain signers',
    );

    let igp: HyperlaneIgp | undefined;
    const igpAddresses: Record<string, { interchainGasPaymaster: string }> = {};
    for (const [chain, cfg] of Object.entries(config.chains)) {
      if (cfg.igp && !isCosmosProtocol(chainMetadata[chain]?.protocol)) {
        igpAddresses[chain] = { interchainGasPaymaster: cfg.igp.address };
      }
    }

    if (Object.keys(igpAddresses).length > 0) {
      igp = HyperlaneIgp.fromAddressesMap(igpAddresses, multiProvider);
      logger.info(
        { chains: Object.keys(igpAddresses) },
        'Initialized IGP contracts',
      );
    }

    const metrics = new KeyFunderMetrics(
      config.metrics,
      config.metrics?.labels,
    );

    const funder = new KeyFunder(multiProvider, config, {
      logger,
      metrics,
      skipIgpClaim: process.env.SKIP_IGP_CLAIM === 'true',
      igp,
      cosmosClients,
    });

    let fundingError: Error | undefined;
    try {
      await funder.fundAllChains();
    } catch (error) {
      fundingError = error instanceof Error ? error : new Error(String(error));
    }

    // Always push metrics, even on failure (matches original fund-keys-from-deployer.ts behavior)
    await metrics.push();
    logger.info('Metrics pushed to gateway');

    if (fundingError) {
      throw fundingError;
    }

    logger.info('KeyFunder completed successfully');
    process.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack : undefined;
    logger.error({ error: message, stack }, 'KeyFunder failed');
    process.exit(1);
  } finally {
    for (const client of Object.values(cosmosClients)) {
      client.disconnect();
    }
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error ? error.stack : undefined;
  rootLogger.error({ error: message, stack }, 'Fatal error');
  process.exit(1);
});
