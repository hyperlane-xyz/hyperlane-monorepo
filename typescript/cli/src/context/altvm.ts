import { input, password } from '@inquirer/prompts';

import {
  type AltVM,
  type ChainMetadataForAltVM,
  type ProtocolProvider,
  getProtocolProvider,
  hasProtocol,
} from '@hyperlane-xyz/provider-sdk';
import {
  type AnnotatedTx,
  type TxReceipt,
} from '@hyperlane-xyz/provider-sdk/module';
import { isHttpSignerUrl } from '@hyperlane-xyz/sdk';
import { assert, ProtocolType } from '@hyperlane-xyz/utils';
import { SealevelSigner } from '@hyperlane-xyz/sealevel-sdk';

import { type ExtendedChainSubmissionStrategy } from '../submitters/types.js';

import {
  JSON_RPC_SUBMITTER_TYPE,
  resolveAltVmAccountAddress,
} from './altvm-signer-config.js';
import { type SignerKeyProtocolMap } from './types.js';
import { HttpRemoteKitSigner } from './strategies/signer/HttpRemoteKitSigner.js';
import { HttpSignerClient } from './strategies/signer/HttpSignerClient.js';
import {
  parseSignerSource,
  SignerSourceType,
} from './strategies/signer/signerSource.js';

export const altVmPrompts = {
  input,
  password,
};

type ChainMetadataManagerLike = {
  getChainMetadata: (chain: string) => ChainMetadataForAltVM;
};

type ChainMap<T> = Record<string, T>;

async function loadPrivateKey(
  keyByProtocol: SignerKeyProtocolMap,
  promptedKeyByProtocol: Partial<Record<ProtocolType, string>>,
  strategyConfig: Partial<ExtendedChainSubmissionStrategy>,
  protocol: ProtocolType,
  chain: string,
): Promise<string> {
  // 1. A strategy's explicit private key remains chain-specific and wins.
  let strategyRequiresKey = false;
  let unsupportedSubmitterType: string | undefined;
  const chainStrategy = strategyConfig[chain];
  if (chainStrategy) {
    const rawConfig = chainStrategy.submitter;

    if (rawConfig.type === JSON_RPC_SUBMITTER_TYPE) {
      if (rawConfig.privateKey) {
        return rawConfig.privateKey;
      }
      if (rawConfig.signerUrl) {
        return rawConfig.signerUrl;
      }
      strategyRequiresKey = protocol !== ProtocolType.Starknet;
    } else {
      unsupportedSubmitterType = rawConfig.type;
    }
  }

  // 2. Try the protocol key from --key.{protocol}.
  const explicitKey = keyByProtocol[protocol];
  if (explicitKey) {
    return explicitKey;
  }

  if (unsupportedSubmitterType) {
    throw new Error(
      `unsupported submitter type in strategy config for chain ${chain}: ${unsupportedSubmitterType}`,
    );
  }

  if (strategyRequiresKey) {
    throw new Error(
      `missing private key in strategy config for chain ${chain}`,
    );
  }

  // 3. Finally, if no key flag or strategy was provided we prompt the user.
  // Cache prompted values locally so explicit per-chain strategy keys still win.
  const promptedKey = promptedKeyByProtocol[protocol];
  if (promptedKey) {
    return promptedKey;
  }

  const fallbackKey = await altVmPrompts.password({
    message: `Please enter the private key for chain ${chain} (will be re-used for other chains with the same protocol type)`,
  });
  promptedKeyByProtocol[protocol] = fallbackKey;
  return fallbackKey;
}

/**
 * The signer source a chain is configured with, without prompting: its
 * strategy jsonRpc privateKey or signerUrl, then its protocol's --key, as
 * loadPrivateKey resolves them.
 */
function getConfiguredSignerSource(
  keyByProtocol: SignerKeyProtocolMap,
  strategyConfig: Partial<ExtendedChainSubmissionStrategy>,
  protocol: ProtocolType,
  chain: string,
): string | undefined {
  const submitter = strategyConfig[chain]?.submitter;
  if (submitter?.type === JSON_RPC_SUBMITTER_TYPE) {
    if (submitter.privateKey) return submitter.privateKey;
    if (submitter.signerUrl) return submitter.signerUrl;
  }
  return keyByProtocol[protocol] || undefined;
}

function assertHttpSigningSupported(protocol: ProtocolType): void {
  assert(
    protocol === ProtocolType.Sealevel,
    `HTTP signing is not supported for ${protocol} chains`,
  );
}

async function loadAccountAddress(
  strategyConfig: Partial<ExtendedChainSubmissionStrategy>,
  protocol: ProtocolType,
  chain: string,
): Promise<string | undefined> {
  if (protocol !== ProtocolType.Starknet) {
    return undefined;
  }

  const resolved = resolveAltVmAccountAddress(strategyConfig, protocol, chain);
  if (resolved) return resolved;

  const promptedAddress = await altVmPrompts.input({
    message: `Please enter the Starknet account contract address for chain ${chain}`,
  });
  const accountAddress = promptedAddress.trim();
  assert(
    accountAddress,
    `Missing Starknet account contract address for chain ${chain}`,
  );
  return accountAddress;
}

export type AltVmProtocolRegistry = {
  getProtocolProvider: (
    protocol: ProtocolType,
  ) => Pick<ProtocolProvider, 'createSigner'>;
  hasProtocol: (protocol: ProtocolType) => boolean;
};

function redactKey(text: string, key: string): string {
  const unprefixedKey = key.replace(/^0x/i, '');
  if (!unprefixedKey) return text;
  const escapedKey = unprefixedKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(escapedKey, 'gi'), '[REDACTED]');
}

/**
 * Creates the AltVM signer of a chain from a private key or an HTTP signer
 * source. `httpClients` is shared across calls so an HTTP signer URL keeps a
 * single client.
 */
export async function createAltVmSignerFromKey({
  metadata,
  key,
  accountAddress,
  httpClients,
  protocolRegistry = { getProtocolProvider, hasProtocol },
}: {
  metadata: ChainMetadataForAltVM;
  key: string;
  accountAddress?: string;
  httpClients: Map<string, HttpSignerClient>;
  protocolRegistry?: AltVmProtocolRegistry;
}): Promise<AltVM.ISigner<AnnotatedTx, TxReceipt>> {
  const source = parseSignerSource(key);
  switch (source.type) {
    case SignerSourceType.HTTP: {
      assertHttpSigningSupported(metadata.protocol);
      const cacheKey = source.url.href;
      const client =
        httpClients.get(cacheKey) ?? new HttpSignerClient(source.url);
      httpClients.set(cacheKey, client);
      const remoteSigner = await HttpRemoteKitSigner.create(
        metadata.name,
        source.expectedAddress,
        client,
      );
      return SealevelSigner.connectWithSigner(metadata, remoteSigner);
    }
    case SignerSourceType.PRIVATE_KEY:
      try {
        return await protocolRegistry
          .getProtocolProvider(metadata.protocol)
          .createSigner(metadata, {
            privateKey: source.privateKey,
            accountAddress,
          });
      } catch (error: unknown) {
        // The protocol SDKs may quote an invalid key in their errors.
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Failed to create the ${metadata.protocol} signer of chain ${metadata.name} from its private key: ${redactKey(message, source.privateKey)}`,
        );
      }
    default: {
      const _exhaustive: never = source;
      throw new Error(`Unhandled signer source: ${String(_exhaustive)}`);
    }
  }
}

export async function createAltVMSigners(
  metadataManager: ChainMetadataManagerLike,
  chains: string[],
  keyByProtocol: SignerKeyProtocolMap,
  strategyConfig: Partial<ExtendedChainSubmissionStrategy>,
  protocolRegistry: AltVmProtocolRegistry = {
    getProtocolProvider,
    hasProtocol,
  },
) {
  const signers: ChainMap<AltVM.ISigner<AnnotatedTx, TxReceipt>> = {};
  const promptedKeyByProtocol: Partial<Record<ProtocolType, string>> = {};
  const httpClients = new Map<string, HttpSignerClient>();

  for (const chain of chains) {
    const metadata = metadataManager.getChainMetadata(chain);

    if (!protocolRegistry.hasProtocol(metadata.protocol)) {
      continue;
    }

    // Rejected before any prompt, so the user is not asked for an account
    // address that cannot be used.
    const configuredSource = getConfiguredSignerSource(
      keyByProtocol,
      strategyConfig,
      metadata.protocol,
      chain,
    );
    if (configuredSource && isHttpSignerUrl(configuredSource)) {
      assertHttpSigningSupported(metadata.protocol);
    }

    const accountAddress = await loadAccountAddress(
      strategyConfig,
      metadata.protocol,
      chain,
    );
    const key = await loadPrivateKey(
      keyByProtocol,
      promptedKeyByProtocol,
      strategyConfig,
      metadata.protocol,
      chain,
    );

    signers[chain] = await createAltVmSignerFromKey({
      metadata,
      key,
      accountAddress,
      httpClients,
      protocolRegistry,
    });
  }

  return signers;
}
