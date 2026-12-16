import { Wallet } from 'ethers';
import type { Logger } from 'pino';

import type { ChainMetadata, MultiProvider } from '@hyperlane-xyz/sdk';
import { TronWallet } from '@hyperlane-xyz/tron-sdk';
import { ProtocolType, assert } from '@hyperlane-xyz/utils';

import type { KeyFunderConfig } from '../config/types.js';
import {
  connectCosmosChainClient,
  isCosmosProtocol,
  type CosmosChainClient,
} from '../cosmos/CosmosChainClient.js';
import type { KeyFunderMetrics } from '../metrics/Metrics.js';

export function getChainPrivateKeyEnvVar(chain: string): string {
  return `HYP_KEY_${chain.toUpperCase().replace(/-/g, '_')}`;
}

export function getPrivateKeyForChain(
  chain: string,
  defaultKey: string,
  env: NodeJS.ProcessEnv = process.env,
): { privateKey: string; envVar: string } {
  const envVar = getChainPrivateKeyEnvVar(chain);
  const chainKey = env[envVar]?.trim();
  if (chainKey && chainKey.length > 0) {
    return { privateKey: chainKey, envVar };
  }
  return { privateKey: defaultKey, envVar: 'HYP_KEY' };
}

export function createEvmSigner(
  chain: string,
  privateKey: string,
  envVar: string,
): Wallet {
  try {
    return new Wallet(privateKey);
  } catch {
    throw new Error(`Invalid EVM private key for chain ${chain} in ${envVar}`);
  }
}

export interface ConfigureKeyFunderSignersOptions {
  config: KeyFunderConfig;
  chainMetadata: Record<string, ChainMetadata | undefined>;
  multiProvider: MultiProvider;
  privateKey: string;
  logger: Logger;
  metrics?: KeyFunderMetrics;
  cosmosClients?: Record<string, CosmosChainClient>;
  env?: NodeJS.ProcessEnv;
  connectCosmosClientFn?: typeof connectCosmosChainClient;
}

export interface KeyFunderSignerSetup {
  cosmosClients: Record<string, CosmosChainClient>;
  cosmosClientErrors: Record<string, Error>;
  cosmosChains: string[];
  tronChains: string[];
  activeChains: string[];
}

export async function configureKeyFunderSigners(
  options: ConfigureKeyFunderSignersOptions,
): Promise<KeyFunderSignerSetup> {
  const {
    config,
    chainMetadata,
    multiProvider,
    privateKey,
    logger,
    metrics,
    env = process.env,
    connectCosmosClientFn = connectCosmosChainClient,
  } = options;

  const cosmosClients = options.cosmosClients ?? {};
  const cosmosClientErrors: Record<string, Error> = {};
  const tronChains: string[] = [];
  const cosmosChains: string[] = [];

  const chainsToSkip = new Set(config.chainsToSkip ?? []);
  const activeChains = Object.keys(config.chains).filter(
    (chain) => !chainsToSkip.has(chain),
  );

  // Lazily created only when an EVM chain uses the default HYP_KEY so
  // Cosmos-only configurations with a mnemonic HYP_KEY never invoke ethers Wallet.
  let defaultEvmSigner: Wallet | undefined;

  for (const chain of activeChains) {
    const metadata = chainMetadata[chain];
    assert(metadata, `Missing metadata for chain: ${chain}`);
    const { privateKey: chainPrivateKey, envVar } = getPrivateKeyForChain(
      chain,
      privateKey,
      env,
    );

    if (isCosmosProtocol(metadata.protocol)) {
      try {
        cosmosClients[chain] = await connectCosmosClientFn(
          metadata,
          chainPrivateKey,
        );
        cosmosChains.push(chain);
      } catch (error) {
        const connectionError =
          error instanceof Error ? error : new Error(String(error));
        cosmosClientErrors[chain] = connectionError;
        metrics?.recordChainFundingSuccess(chain, false);
        logger.error(
          { chain, error: connectionError.message },
          'Failed to connect Cosmos chain client',
        );
      }
    } else if (metadata.protocol === ProtocolType.Tron) {
      assert(
        metadata.rpcUrls.length,
        `No RPC URLs configured for Tron chain: ${chain}`,
      );
      const rpcUrl = metadata.rpcUrls[0].http;
      multiProvider.setSigner(chain, new TronWallet(chainPrivateKey, rpcUrl));
      tronChains.push(chain);
    } else {
      let signer: Wallet;
      if (chainPrivateKey === privateKey) {
        defaultEvmSigner ??= createEvmSigner(chain, privateKey, envVar);
        signer = defaultEvmSigner;
      } else {
        signer = createEvmSigner(chain, chainPrivateKey, envVar);
      }
      multiProvider.setSigner(chain, signer);
    }
  }

  return {
    cosmosClients,
    cosmosClientErrors,
    cosmosChains,
    tronChains,
    activeChains,
  };
}
