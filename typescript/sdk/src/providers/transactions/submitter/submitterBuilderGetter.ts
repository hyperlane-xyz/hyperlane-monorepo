import { Wallet } from 'ethers';

import {
  Address,
  ProtocolType,
  assert,
  eqAddress,
  isNullish,
} from '@hyperlane-xyz/utils';

import { ChainMap, ChainName, ProtocolMap } from '../../../types.js';
import { MultiProvider } from '../../MultiProvider.js';

import { EvmIcaTxSubmitter } from './IcaTxSubmitter.js';
import { RoutingSenderSubmitter } from './RoutingSenderSubmitter.js';
import { TxSubmitterInterface } from './TxSubmitterInterface.js';
import { TxSubmitterType } from './TxSubmitterTypes.js';
import { TxSubmitterBuilder } from './builder/TxSubmitterBuilder.js';
import { SubmissionStrategy } from './builder/types.js';
import { EV5AccessManagerSubmitter } from './ethersV5/EV5AccessManagerSubmitter.js';
import { EV5GnosisSafeTxBuilder } from './ethersV5/EV5GnosisSafeTxBuilder.js';
import { EV5GnosisSafeTxSubmitter } from './ethersV5/EV5GnosisSafeTxSubmitter.js';
import { EV5ImpersonatedAccountTxSubmitter } from './ethersV5/EV5ImpersonatedAccountTxSubmitter.js';
import { EV5JsonRpcTxSubmitter } from './ethersV5/EV5JsonRpcTxSubmitter.js';
import { EV5TimelockSubmitter } from './ethersV5/EV5TimelockSubmitter.js';
import {
  assertJsonRpcSignerSettings,
  parseHttpSignerUrl,
} from './httpSignerUrl.js';
import type { SubmitterGetter } from './types.js';
import { SubmitterMetadata } from './types.js';

export type SubmitterBuilderSettings = {
  submissionStrategy: SubmissionStrategy;
  multiProvider: MultiProvider;
  coreAddressesByChain: ChainMap<Record<string, string>>;
  additionalSubmitterFactories?: ProtocolMap<Record<string, SubmitterFactory>>;
};

export async function getSubmitterBuilder<TProtocol extends ProtocolType>({
  submissionStrategy,
  multiProvider,
  coreAddressesByChain,
  additionalSubmitterFactories,
}: SubmitterBuilderSettings): Promise<TxSubmitterBuilder<TProtocol>> {
  const submitter = await getSubmitter<TProtocol>(
    multiProvider,
    submissionStrategy.submitter,
    coreAddressesByChain,
    additionalSubmitterFactories,
  );

  return new TxSubmitterBuilder<TProtocol>(submitter);
}

export type SubmitterFactory<TProtocol extends ProtocolType = any> = (
  multiProvider: MultiProvider,
  metadata: SubmitterMetadata,
  coreAddressesByChain: ChainMap<Record<string, string>>,
  getSubmitterFn: SubmitterGetter,
) => Promise<TxSubmitterInterface<TProtocol>> | TxSubmitterInterface<TProtocol>;

export const routingSenderSubmitterFactory: SubmitterFactory = (
  multiProvider,
  metadata,
  coreAddressesByChain,
  getSubmitterFn,
) => {
  assert(
    metadata.type === TxSubmitterType.ROUTING_SENDER,
    `Invalid metadata type: ${metadata.type}, expected ${TxSubmitterType.ROUTING_SENDER}`,
  );
  return RoutingSenderSubmitter.fromConfig(
    metadata,
    multiProvider,
    coreAddressesByChain,
    getSubmitterFn,
  );
};

// The errors of an invalid key quote it, so they are replaced by one that
// names the chain only.
function getKeyAddress(chain: ChainName, privateKey: string): Address {
  try {
    return new Wallet(privateKey).address;
  } catch {
    throw new Error(
      `${TxSubmitterType.JSON_RPC} submitter on ${chain} has an invalid privateKey`,
    );
  }
}

const EVM_SUBMITTERS_FACTORIES: Record<string, SubmitterFactory> = {
  [TxSubmitterType.JSON_RPC]: async (multiProvider, metadata) => {
    assert(
      metadata.type === TxSubmitterType.JSON_RPC,
      `Invalid metadata type: ${metadata.type}, expected ${TxSubmitterType.JSON_RPC}`,
    );
    assertJsonRpcSignerSettings(metadata);
    // The chain signer sends the transactions, so a privateKey or signerUrl
    // is only accepted when it is the one of that signer.
    if (!isNullish(metadata.privateKey)) {
      const keyAddress = getKeyAddress(metadata.chain, metadata.privateKey);
      const signerAddress = await multiProvider.getSignerAddress(
        metadata.chain,
      );
      assert(
        eqAddress(keyAddress, signerAddress),
        `${TxSubmitterType.JSON_RPC} submitter on ${metadata.chain} has a privateKey for ${keyAddress}, but transactions on ${metadata.chain} are signed by ${signerAddress}`,
      );
    }
    if (!isNullish(metadata.signerUrl)) {
      const { expectedAddress } = parseHttpSignerUrl(metadata.signerUrl);
      const signerAddress = await multiProvider.getSignerAddress(
        metadata.chain,
      );
      assert(
        eqAddress(expectedAddress, signerAddress),
        `${TxSubmitterType.JSON_RPC} submitter on ${metadata.chain} has a signerUrl for ${expectedAddress}, but transactions on ${metadata.chain} are signed by ${signerAddress}`,
      );
    }
    return new EV5JsonRpcTxSubmitter(multiProvider, metadata);
  },
  [TxSubmitterType.IMPERSONATED_ACCOUNT]: (multiProvider, metadata) => {
    assert(
      metadata.type === TxSubmitterType.IMPERSONATED_ACCOUNT,
      `Invalid metadata type: ${metadata.type}, expected ${TxSubmitterType.IMPERSONATED_ACCOUNT}`,
    );
    return new EV5ImpersonatedAccountTxSubmitter(multiProvider, metadata);
  },
  [TxSubmitterType.GNOSIS_SAFE]: (multiProvider, metadata) => {
    assert(
      metadata.type === TxSubmitterType.GNOSIS_SAFE,
      `Invalid metadata type: ${metadata.type}, expected ${TxSubmitterType.GNOSIS_SAFE}`,
    );
    return EV5GnosisSafeTxSubmitter.create(multiProvider, metadata);
  },
  [TxSubmitterType.GNOSIS_TX_BUILDER]: (multiProvider, metadata) => {
    assert(
      metadata.type === TxSubmitterType.GNOSIS_TX_BUILDER,
      `Invalid metadata type: ${metadata.type}, expected ${TxSubmitterType.GNOSIS_TX_BUILDER}`,
    );
    return EV5GnosisSafeTxBuilder.create(multiProvider, metadata);
  },
  [TxSubmitterType.INTERCHAIN_ACCOUNT]: (
    multiProvider,
    metadata,
    coreAddressesByChain,
    getSubmitterFn,
  ) => {
    assert(
      metadata.type === TxSubmitterType.INTERCHAIN_ACCOUNT,
      `Invalid metadata type: ${metadata.type}, expected ${TxSubmitterType.INTERCHAIN_ACCOUNT}`,
    );
    return EvmIcaTxSubmitter.fromConfig(
      metadata,
      multiProvider,
      coreAddressesByChain,
      getSubmitterFn,
    );
  },
  [TxSubmitterType.TIMELOCK_CONTROLLER]: (
    multiProvider,
    metadata,
    coreAddressesByChain,
    getSubmitterFn,
  ) => {
    assert(
      metadata.type === TxSubmitterType.TIMELOCK_CONTROLLER,
      `Invalid metadata type: ${metadata.type}, expected ${TxSubmitterType.TIMELOCK_CONTROLLER}`,
    );

    return EV5TimelockSubmitter.fromConfig(
      metadata,
      multiProvider,
      coreAddressesByChain,
      getSubmitterFn,
    );
  },
  [TxSubmitterType.ACCESS_MANAGER]: (
    multiProvider,
    metadata,
    coreAddressesByChain,
    getSubmitterFn,
  ) => {
    assert(
      metadata.type === TxSubmitterType.ACCESS_MANAGER,
      `Invalid metadata type: ${metadata.type}, expected ${TxSubmitterType.ACCESS_MANAGER}`,
    );

    return EV5AccessManagerSubmitter.fromConfig(
      metadata,
      multiProvider,
      coreAddressesByChain,
      getSubmitterFn,
    );
  },
  [TxSubmitterType.ROUTING_SENDER]: routingSenderSubmitterFactory,
};

const defaultSubmitterFactories: ProtocolMap<Record<string, SubmitterFactory>> =
  {
    [ProtocolType.Ethereum]: EVM_SUBMITTERS_FACTORIES,
    [ProtocolType.Tron]: EVM_SUBMITTERS_FACTORIES,
  };

/**
 * Retrieves a transaction submitter instance based on the provided metadata.
 * This function acts as a factory, using a registry of submitter builders
 * to construct the appropriate submitter for the given protocol and submission strategy.
 * It allows for extending the default registry with custom submitter types.
 *
 * @param multiProvider - The MultiProvider instance
 * @param submitterMetadata - The metadata defining the type and configuration of the submitter.
 * @param coreAddressesByChain - The address of the core Hyperlane deployments by chain. Used for filling some default values for the submission strategies.
 * @param additionalSubmitterFactories optional extension to extend the default registry. Can override if specifying the same key.
 * @returns A promise that resolves to an instance of a TxSubmitterInterface.
 * @throws If no submitter factory is registered for the type specified in the metadata.
 */
export async function getSubmitter<TProtocol extends ProtocolType>(
  multiProvider: MultiProvider,
  submitterMetadata: SubmitterMetadata,
  coreAddressesByChain: ChainMap<Record<string, string>>,
  additionalSubmitterFactories: ProtocolMap<
    Record<string, SubmitterFactory>
  > = {} as ProtocolMap<{}>,
): Promise<TxSubmitterInterface<TProtocol>> {
  const mergedSubmitterRegistry = {
    ...defaultSubmitterFactories,
  };

  for (const [p, factories] of Object.entries(additionalSubmitterFactories)) {
    if (!factories) continue;
    const protocol = p as ProtocolType;

    if (mergedSubmitterRegistry[protocol]) {
      mergedSubmitterRegistry[protocol] = {
        ...mergedSubmitterRegistry[protocol],
        ...factories,
      };
    } else {
      mergedSubmitterRegistry[protocol] = {
        ...factories,
      };
    }
  }

  const protocolType = multiProvider.getProtocol(submitterMetadata.chain);

  if (!mergedSubmitterRegistry[protocolType]) {
    throw new Error(
      `No submitter factories registered for protocol ${protocolType}`,
    );
  }

  const factory =
    mergedSubmitterRegistry[protocolType]![submitterMetadata.type];

  if (!factory) {
    throw new Error(
      `No submitter factory registered for protocol ${protocolType} and type ${submitterMetadata.type}`,
    );
  }
  // Thread additionalSubmitterFactories through nested submitter resolution
  // (e.g. an ICA/timelock submitter resolving its internalSubmitter) so custom
  // factories like the CLI's `file` submitter remain available recursively. The
  // parent's factories are always merged in so a nested caller passing its own
  // (or an empty) factory map can never drop them and re-introduce the bug at
  // recursion depth >= 2.
  const getSubmitterWithInheritedFactories: SubmitterGetter = (
    nestedMultiProvider,
    nestedMetadata,
    nestedCoreAddresses,
    nestedFactories,
  ) =>
    getSubmitter(nestedMultiProvider, nestedMetadata, nestedCoreAddresses, {
      ...additionalSubmitterFactories,
      ...nestedFactories,
    });

  return factory(
    multiProvider,
    submitterMetadata,
    coreAddressesByChain,
    getSubmitterWithInheritedFactories,
  );
}
