#!/usr/bin/env node
import 'zod/compile';

import { DEFAULT_GITHUB_REGISTRY } from '@hyperlane-xyz/registry';
import { getRegistry } from '@hyperlane-xyz/registry/fs';
import { HyperlaneIgp, MultiProvider } from '@hyperlane-xyz/sdk';
import {
  applyRpcUrlOverridesFromEnv,
  createServiceLogger,
  rootLogger,
} from '@hyperlane-xyz/utils';

import { KeyFunderConfigLoader } from './config/KeyFunderConfig.js';
import { KeyFunder } from './core/KeyFunder.js';
import {
  isCosmosProtocol,
  type CosmosChainClient,
} from './cosmos/CosmosChainClient.js';
import { KeyFunderMetrics } from './metrics/Metrics.js';
import { configureKeyFunderSigners } from './utils/keyFunderSigners.js';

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
    const chainsToProcess = configLoader.getChainsToProcess();
    logger.info(
      { chains: configuredChains, activeChains: chainsToProcess },
      'Loaded keyfunder configuration',
    );

    const registryUri = process.env.REGISTRY_URI ?? DEFAULT_GITHUB_REGISTRY;
    const registry = getRegistry({
      registryUris: [registryUri],
      enableProxy: true,
      logger: rootLogger,
    });
    logger.info({ registryUri }, 'Initialized registry');

    const chainMetadata = await registry.getMetadata();
    const overriddenChains = applyRpcUrlOverridesFromEnv(chainMetadata, {
      chainNames: chainsToProcess,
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

    const metrics = new KeyFunderMetrics(
      config.metrics,
      config.metrics?.labels,
    );

    const multiProvider = new MultiProvider(chainMetadata);
    // Tron's JSON-RPC rejects eth_sendRawTransaction, so Tron chains need a
    // TronWallet (native HTTP wallet API) for the funding write path. Cosmos
    // and CosmosNative chains use CosmJS clients; other chains use a standard
    // ethers Wallet. setSharedSigner can't be mixed with per-chain signers, so
    // wire every active chain explicitly.
    const { cosmosClientErrors, cosmosChains, tronChains } =
      await configureKeyFunderSigners({
        config,
        chainMetadata,
        multiProvider,
        privateKey,
        logger,
        metrics,
        cosmosClients,
      });
    logger.info(
      { tronChains, cosmosChains, totalChains: chainsToProcess.length },
      'Initialized MultiProvider and chain signers',
    );

    let igp: HyperlaneIgp | undefined;
    const igpAddresses: Record<string, { interchainGasPaymaster: string }> = {};
    for (const chain of chainsToProcess) {
      const cfg = config.chains[chain];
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

    const funder = new KeyFunder(multiProvider, config, {
      logger,
      metrics,
      skipIgpClaim: process.env.SKIP_IGP_CLAIM === 'true',
      igp,
      cosmosClients,
      cosmosClientErrors,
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
