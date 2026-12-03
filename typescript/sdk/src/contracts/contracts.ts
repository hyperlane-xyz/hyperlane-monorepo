import { constants } from 'ethers';

import { Ownable, Ownable__factory } from '@hyperlane-xyz/core';
import type { TronJsonRpcProvider } from '@hyperlane-xyz/tron-sdk/runtime';
import {
  Address,
  EvmChainId,
  ProtocolType,
  ValueOf,
  addressToByteHexString,
  assert,
  eqAddress,
  hexOrBase58ToHex,
  isEVMLike,
  isZeroishAddressEvm,
  objFilter,
  objMap,
  pick,
  rootLogger,
} from '@hyperlane-xyz/utils';

import type { EthersLikeProvider } from '../deploy/proxy.js';
import { ChainMetadataManager } from '../metadata/ChainMetadataManager.js';
import { MultiProvider } from '../providers/MultiProvider.js';
import { EV5TransactionWithMetadata } from '../providers/ProviderType.js';
import {
  ChainMap,
  ChainName,
  ChainNameOrId,
  Connection,
  OwnableConfig,
} from '../types.js';

import {
  HyperlaneAddresses,
  HyperlaneAddressesMap,
  HyperlaneContracts,
  HyperlaneContractsMap,
  HyperlaneFactories,
} from './types.js';

export function serializeContractsMap<F extends HyperlaneFactories>(
  contractsMap: HyperlaneContractsMap<F>,
): HyperlaneAddressesMap<F> {
  return objMap(contractsMap, (_, contracts) => {
    return serializeContracts(contracts);
  });
}

export function serializeContracts<F extends HyperlaneFactories>(
  contracts: HyperlaneContracts<F>,
): any {
  return objMap(contracts, (key, contract) => {
    // Deployers must omit optional contracts instead of setting undefined;
    // every present leaf is expected to serialize to an address.
    assert(
      contract,
      `Cannot serialize missing contract for key ${String(key)}`,
    );
    return contract.address ? contract.address : serializeContracts(contract);
  });
}

function getFactory<F extends HyperlaneFactories>(
  key: keyof F,
  factories: F,
): ValueOf<F> {
  if (!(key in factories)) {
    throw new Error(`Factories entry missing for ${key.toString()}`);
  }
  return factories[key];
}

export function filterAddressesMap<F extends HyperlaneFactories>(
  addressesMap: HyperlaneAddressesMap<any>,
  factories: F,
): HyperlaneAddressesMap<F> {
  const factoryKeys = Object.keys(factories);
  // Filter out addresses that we do not have factories for
  const pickedAddressesMap = objMap(addressesMap, (_, addresses) =>
    pick(addresses, factoryKeys),
  );

  const chainsWithMissingAddresses = new Set<string>();
  const filledAddressesMap = objMap(
    pickedAddressesMap,
    (chainName, addresses) =>
      objMap(addresses, (key, value) => {
        if (!value) {
          rootLogger.warn(
            `Missing address for contract "${key}" on chain ${chainName}`,
          );
          chainsWithMissingAddresses.add(chainName);
          return constants.AddressZero;
        }
        return value;
      }),
  );
  // Add summary warning if any addresses were missing
  if (chainsWithMissingAddresses.size > 0) {
    rootLogger.warn(
      `Warning: Core deployment incomplete for chain(s): ${Array.from(
        chainsWithMissingAddresses,
      ).join(', ')}. ` +
        `Please run 'core deploy' again for these chains to fix the deployment.`,
    );
  }

  // Filter out chains for which we do not have a complete set of addresses
  return objFilter(
    filledAddressesMap,
    (_, addresses): addresses is HyperlaneAddresses<F> => {
      return Object.keys(addresses).every((a) => factoryKeys.includes(a));
    },
  );
}

export function filterChainMapToProtocol(
  contractsMap: ChainMap<any>,
  protocolType: ProtocolType,
  metadataManager: ChainMetadataManager<any>,
): ChainMap<any> {
  return objFilter(
    contractsMap,
    (c, _addrs): _addrs is any =>
      metadataManager.tryGetChainMetadata(c)?.protocol === protocolType,
  );
}

export function filterChainMapExcludeProtocol(
  contractsMap: ChainMap<any>,
  protocolType: ProtocolType,
  metadataManager: ChainMetadataManager<any>,
): ChainMap<any> {
  return objFilter(
    contractsMap,
    (c, _addrs): _addrs is any =>
      metadataManager.tryGetChainMetadata(c)?.protocol !== protocolType,
  );
}

export function attachContracts<F extends HyperlaneFactories>(
  addresses: HyperlaneAddresses<F>,
  factories: F,
): HyperlaneContracts<F> {
  return objMap(addresses, (key, address: Address) => {
    const factory = getFactory(key, factories);
    return factory.attach(address) as Awaited<ReturnType<ValueOf<F>['deploy']>>;
  });
}

export function attachContractsMap<F extends HyperlaneFactories>(
  addressesMap: HyperlaneAddressesMap<any>,
  factories: F,
): HyperlaneContractsMap<F> {
  const filteredAddressesMap = filterAddressesMap(addressesMap, factories);
  return objMap(filteredAddressesMap, (_, addresses) =>
    attachContracts(addresses, factories),
  ) as HyperlaneContractsMap<F>;
}

export function attachContractsMapAndGetForeignDeployments<
  F extends HyperlaneFactories,
>(
  addressesMap: HyperlaneAddressesMap<any>,
  factories: F,
  metadataManager: ChainMetadataManager<any>,
): {
  contractsMap: HyperlaneContractsMap<F>;
  foreignDeployments: ChainMap<Address>;
} {
  const contractsMap = attachContractsMap(
    objFilter(addressesMap, (c, _addrs): _addrs is HyperlaneAddresses<F> => {
      const protocol = metadataManager.tryGetChainMetadata(c)?.protocol;
      return !!protocol && isEVMLike(protocol);
    }),
    factories,
  );

  // TODO: This function shouldn't need to be aware of application types like collateral / synthetic / native etc. Ideally this should work for any app, not just warp routes. is it safe to assume this is always an object containing 1 key/value pair, and that the value will always be an address?
  const foreignDeployments = objMap(
    objFilter(addressesMap, (c, _addrs): _addrs is any => {
      const protocol = metadataManager.tryGetChainMetadata(c)?.protocol;
      return !!protocol && !isEVMLike(protocol);
    }),
    (chain, addresses) => {
      const router =
        addresses.router ||
        addresses.collateral ||
        addresses.synthetic ||
        addresses.native;
      const protocolType = metadataManager.tryGetChainMetadata(chain)?.protocol;

      if (!router || typeof router !== 'string') {
        throw new Error(`Router address not found for ${chain}`);
      }

      if (!protocolType) {
        throw new Error(`Protocol type not found for ${chain}`);
      }

      switch (protocolType) {
        case ProtocolType.Tron:
        case ProtocolType.Ethereum:
          throw new Error('EVM-like chain should not have foreign deployments');

        case ProtocolType.Cosmos:
        case ProtocolType.CosmosNative:
        case ProtocolType.Starknet:
          return router;

        case ProtocolType.Aleo:
          return addressToByteHexString(router, ProtocolType.Aleo);

        case ProtocolType.Radix:
          return addressToByteHexString(router, ProtocolType.Radix);

        case ProtocolType.Sealevel:
          return hexOrBase58ToHex(router);

        default:
          throw new Error(`Unsupported protocol type: ${protocolType}`);
      }
    },
  );

  return {
    contractsMap,
    foreignDeployments,
  };
}

export function attachAndConnectContracts<F extends HyperlaneFactories>(
  addresses: HyperlaneAddresses<F>,
  factories: F,
  connection: Connection,
): HyperlaneContracts<F> {
  const contracts = attachContracts(addresses, factories);
  return connectContracts(contracts, connection);
}

export function connectContracts<F extends HyperlaneFactories>(
  contracts: HyperlaneContracts<F>,
  connection: Connection,
): HyperlaneContracts<F> {
  const connectedContracts = objMap(contracts, (_, contract) => {
    if (!contract.connect) {
      return undefined;
    }
    return contract.connect(connection);
  });
  return Object.fromEntries(
    Object.entries(connectedContracts).filter(([_, contract]) => !!contract),
  ) as HyperlaneContracts<F>;
}

export function connectContractsMap<F extends HyperlaneFactories>(
  contractsMap: ChainMap<HyperlaneContracts<F>>,
  multiProvider: MultiProvider,
): ChainMap<HyperlaneContracts<F>> {
  return objMap(contractsMap, (chain, contracts) =>
    connectContracts(contracts, multiProvider.getSignerOrProvider(chain)),
  );
}

// NOTE: does not perform any onchain checks
export function filterOwnableContracts(contracts: HyperlaneContracts<any>): {
  [key: string]: Ownable;
} {
  return objFilter(
    contracts,
    (_, contract): contract is Ownable => 'owner' in contract.functions,
  );
}

export function appFromAddressesMapHelper<F extends HyperlaneFactories>(
  addressesMap: HyperlaneAddressesMap<any>,
  factories: F,
  multiProvider: MultiProvider,
): {
  contractsMap: HyperlaneContractsMap<F>;
  multiProvider: MultiProvider;
} {
  // Filter out non-EVM-like chains from the addressesMap
  const ethereumAddressesMap = objFilter(
    addressesMap,
    (chain, _): _ is HyperlaneAddresses<F> =>
      isEVMLike(multiProvider.getProtocol(chain)),
  );

  // Attaches contracts for each Ethereum chain for which we have a complete set of addresses
  const contractsMap = attachContractsMap(ethereumAddressesMap, factories);

  // Filters out providers for chains for which we don't have a complete set
  // of addresses
  const intersection = multiProvider.intersect(Object.keys(contractsMap));

  // Filters out contracts for chains for which we don't have a provider
  const filteredContractsMap = pick(contractsMap, intersection.intersection);

  return {
    contractsMap: filteredContractsMap,
    multiProvider,
  };
}

export function transferOwnershipTransactions({
  chain,
  chainId,
  contract,
  actual,
  expected,
  label,
}: {
  chain: ChainName;
  chainId: EvmChainId;
  contract: Address;
  actual: OwnableConfig;
  expected: OwnableConfig;
  label?: string;
}): EV5TransactionWithMetadata[] {
  if (
    eqAddress(actual.owner, expected.owner) ||
    (isZeroishAddressEvm(actual.owner) && isZeroishAddressEvm(expected.owner))
  ) {
    return [];
  }

  if (isZeroishAddressEvm(expected.owner)) {
    return [
      {
        chain,
        sender: actual.owner,
        annotation: `Renouncing ownership of ${label ?? contract} from ${
          actual.owner
        }`,
        transaction: {
          chainId,
          to: contract,
          data: Ownable__factory.createInterface().encodeFunctionData(
            'renounceOwnership',
          ),
        },
      },
    ];
  }

  return [
    {
      chain,
      sender: actual.owner,
      annotation: `Transferring ownership of ${label ?? contract} from ${
        actual.owner
      } to ${expected.owner}`,
      transaction: {
        chainId,
        to: contract,
        data: Ownable__factory.createInterface().encodeFunctionData(
          'transferOwnership',
          [expected.owner],
        ),
      },
    },
  ];
}

/**
 * Providers for chains whose account model has no nonce (Tron) answer liveness
 * directly instead of leaving it to be inferred from `getTransactionCount`.
 *
 * The shape is derived from the Tron provider rather than declared
 * independently so that renaming or removing `isAccountActive` in
 * @hyperlane-xyz/tron-sdk breaks this build, instead of silently reverting the
 * structural check below to the always-zero nonce path.
 */
type AccountActivationProvider = Pick<TronJsonRpcProvider, 'isAccountActive'>;

function canCheckActivation(
  provider: EthersLikeProvider,
): provider is EthersLikeProvider & AccountActivationProvider {
  return (
    'isAccountActive' in provider &&
    typeof provider.isAccountActive === 'function'
  );
}

export async function isAddressActive(
  provider: EthersLikeProvider,
  address: Address,
): Promise<boolean> {
  if (canCheckActivation(provider)) {
    // Deliberately sequential: non-empty code is by itself conclusive, so a
    // contract must not be put at the mercy of an activation endpoint it never
    // needed. Issuing both in parallel would propagate an activation failure
    // for an address we had already proven active.
    const code = await provider.getCode(address);
    if (code !== '0x') {
      return true;
    }

    return provider.isAccountActive(address);
  }

  const [code, txnCount] = await Promise.all([
    provider.getCode(address),
    provider.getTransactionCount(address),
  ]);

  return code !== '0x' || txnCount > 0;
}

/**
 * Checks if the provided address is a contract
 */
export async function isContractAddress(
  multiProvider: MultiProvider,
  chain: ChainNameOrId,
  address: string,
  blockNumber?: number,
) {
  const provider = multiProvider.getProvider(chain);
  const code = await provider.getCode(address, blockNumber);

  return code !== '0x';
}

/**
 * Checks if the provided address is a contract and throws if it isn't
 */
export async function assertIsContractAddress(
  multiProvider: MultiProvider,
  chain: ChainNameOrId,
  address: string,
) {
  assert(
    await isContractAddress(multiProvider, chain, address),
    `Address "${address}" on chain "${chain}" is not a contract`,
  );
}
