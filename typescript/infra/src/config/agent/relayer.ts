import { BigNumberish } from 'ethers';
import { Logger } from 'pino';
import { z } from 'zod';

import { warpConfigToWarpAddresses } from '@hyperlane-xyz/registry';
import {
  AgentConfig,
  AgentChainMetadata,
  ChainMap,
  GasPaymentEnforcement,
  HyperlaneAddressesMap,
  HyperlaneFactories,
  IsmCacheConfig,
  MatchingList,
  TOKEN_CROSS_COLLATERAL_STANDARDS,
  TOKEN_STANDARD_TO_PROTOCOL,
  TokenConnectionType,
  RelayerConfig as RelayerAgentConfig,
  parseTokenConnectionId,
  type WarpCoreConfig,
} from '@hyperlane-xyz/sdk';
import {
  Address,
  ProtocolType,
  ZERO_ADDRESS_HEX_32,
  addressToBytes32,
  assert,
  isAddressEvm,
  isEVMLike,
  isValidAddressEvm,
  objMap,
  retryAsync,
  rootLogger,
} from '@hyperlane-xyz/utils';

import {
  getChain,
  getDomainId,
  getIcaRouterAddresses,
  getWarpAddresses,
} from '../../../config/registry.js';
import { AgentAwsUser } from '../../agents/aws/user.js';
import { Role } from '../../roles.js';
import { HelmStatefulSetValues } from '../infrastructure.js';

import {
  AgentConfigHelper,
  KeyConfig,
  RootAgentConfig,
  defaultChainSignerKeyConfig,
} from './agent.js';

const HEX_PREFIX_REGEX = /^0x/;

export interface MetricAppContext {
  name: string;
  matchingList: MatchingList;
}

export interface RelayerCacheConfig {
  enabled: boolean;
  defaultExpirationSeconds?: number;
}

export interface RelayerBatchConfig {
  bypassBatchSimulation?: boolean;
  defaultBatchSize?: number;
  batchSizeOverrides?: ChainMap<number>;
  maxSubmitQueueLength?: ChainMap<number>;
}

export type AddressLookupTableOverride = { matchingList: MatchingList } & (
  | { addressLookupTable: string; addressLookupTables?: never }
  | {
      addressLookupTable?: never;
      addressLookupTables: [string, ...string[]];
    }
);

/**
 * Builds destination-process ALT overrides from registered warp routes.
 * Routes without SVM ALT metadata are ignored. Each generated override matches
 * the destination warp program and supplies the complete ordered ALT bundle.
 */
export function buildWarpRouteProcessAltOverrides(
  warpRoutes: readonly WarpCoreConfig[],
): ChainMap<AddressLookupTableOverride[]> {
  const overrides: ChainMap<AddressLookupTableOverride[]> = {};

  for (const route of warpRoutes) {
    const altAddresses = route.options?.sealevel?.altAddresses;
    if (!altAddresses) continue;

    for (const [chainName, alts] of Object.entries(altAddresses)) {
      const destinationToken = route.tokens.find(
        (token) => token.chainName === chainName,
      );
      assert(
        destinationToken?.addressOrDenom,
        `Warp ALT metadata references missing token on ${chainName}`,
      );

      const chainOverrides = overrides[chainName] ?? [];
      chainOverrides.push({
        matchingList: [
          {
            recipientAddress: addressToBytes32(destinationToken.addressOrDenom),
          },
        ],
        addressLookupTables: [alts.core, ...alts.warpSpecific],
      });
      overrides[chainName] = chainOverrides;
    }
  }

  return overrides;
}

// Incomplete basic relayer agent config
export interface BaseRelayerConfig {
  // Secret Manager name only; the database URL is injected by External Secrets.
  messageActivityDatabaseUrlSecret?: string;
  // URLs are injected from per-chain Secret Manager secrets by Helm.
  mevSubmission?: ChainMap<
    Pick<
      NonNullable<AgentChainMetadata['mevSubmission']>,
      'icaRouter' | 'additionalIcaRouters'
    >
  >;
  gasPaymentEnforcement: GasPaymentEnforcement[];
  whitelist?: MatchingList;
  blacklist?: MatchingList;
  ccipReadAllowedDomains?: string[];
  addressBlacklist?: string;
  runtimeDenylist?: RuntimeDenylistConfig;
  transactionGasLimit?: BigNumberish;
  skipTransactionGasLimitFor?: string[];
  metricAppContextsGetter?: () => MetricAppContext[];
  ismCacheConfigs?: Array<IsmCacheConfig>;
  processAltOverrides?: ChainMap<AddressLookupTableOverride[]>;
  dbBootstrap?: boolean;
  cache?: RelayerCacheConfig;
  batch?: RelayerBatchConfig;
  txIdIndexingEnabled?: boolean;
  igpIndexingEnabled?: boolean;
  websocketUrl?: string;
  // A number of blocks, or a block tag (e.g. 'safe' / 'finalized') for EVM chains.
  reorgPeriodOverrides?: ChainMap<number | string>;
  interval?: number;
  relayApi?: RelayApiConfig;
}

function isValidRuntimeDenylistUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol === 'file:') return hostname.length === 0;
    return (
      (protocol === 'https:' || protocol === 'http:') && hostname.length > 0
    );
  } catch {
    return false;
  }
}

export interface RuntimeDenylistConfig {
  url: string;
  pollIntervalSecs?: number;
}

export interface RelayApiConfig {
  enabled: boolean;
  port?: number;
  rateLimitMaxRequests?: number;
  rateLimitWindowSecs?: number;
  corsOrigins?: string;
}

// Full relayer-specific agent config for a single chain
export type RelayerConfig = Omit<RelayerAgentConfig, keyof AgentConfig> &
  Pick<BaseRelayerConfig, 'reorgPeriodOverrides'>;
// Config intended to be set as configMap values, these are usually really long
// and are intended to derisk hitting max env var length limits. The message
// blacklist alone is ~43 KB and grows with every denylist PR.
export type RelayerConfigMapConfig = Pick<
  RelayerConfig,
  'addressBlacklist' | 'blacklist' | 'gasPaymentEnforcement' | 'ismCacheConfigs'
>;
// Config that will be embedded into relayer docker image because
// of its large size.
export type RelayerAppContextConfig = Pick<RelayerConfig, 'metricAppContexts'>;
// The rest of the config is intended to be set as env vars.
export type RelayerEnvConfig = Omit<
  Omit<RelayerConfig, keyof RelayerAppContextConfig>,
  keyof RelayerConfigMapConfig
>;

// See rust/main/helm/values.yaml for the full list of options and their defaults.
// This is at `.hyperlane.relayer` in the values file.
export interface HelmRelayerValues extends HelmStatefulSetValues {
  messageActivityDatabaseUrlSecret?: string;
  aws: boolean;
  // Config intended to be set as env vars
  envConfig?: RelayerEnvConfig;
  // Config intended to be set as configMap values
  configMapConfig?: RelayerConfigMapConfig;
  // Config for setting up the database
  dbBootstrap?: RelayerDbBootstrapConfig;
  // Config for the cache
  cacheDefaultExpirationSeconds?: number;
  // Config for the relay API
  relayApi?: RelayApiConfig;
}

export interface RelayerDbBootstrapConfig {
  enabled: boolean;
  bucket: string;
  object_targz: string;
}

// See rust/main/helm/values.yaml for the full list of options and their defaults.
// This is at `.hyperlane.relayerChains` in the values file.
export interface HelmRelayerChainValues {
  name: string;
  signer: KeyConfig;
  ccsSigner?: KeyConfig;
}

// Pinned so the same monorepo commit always builds the same list and an
// upstream push can't change or break a deploy. Bump it to pick up new entries.
const OFAC_LISTS_COMMIT = 'abad1e7bc0956b89211f8eaa28a4fc795188738d';

export class RelayerConfigHelper extends AgentConfigHelper<RelayerConfig> {
  readonly relayerConfig: BaseRelayerConfig;
  readonly logger: Logger<never>;

  constructor(agentConfig: RootAgentConfig) {
    if (!agentConfig.relayer)
      throw Error('Relayer is not defined for this context');
    super(agentConfig, agentConfig.relayer);

    this.relayerConfig = agentConfig.relayer;
    this.logger = rootLogger.child({ module: 'RelayerConfigHelper' });
  }

  async buildConfig(): Promise<RelayerConfig> {
    const baseConfig = this.relayerConfig!;

    const relayerConfig: RelayerConfig = {
      relayChains: this.relayChains.join(','),
      reorgPeriodOverrides:
        baseConfig.reorgPeriodOverrides &&
        Object.fromEntries(
          Object.entries(baseConfig.reorgPeriodOverrides).filter(
            ([chain, period]) => period !== getChain(chain).blocks?.reorgPeriod,
          ),
        ),
      gasPaymentEnforcement: JSON.stringify(baseConfig.gasPaymentEnforcement),
    };

    if (baseConfig.ccipReadAllowedDomains) {
      relayerConfig.ccipReadAllowedDomains =
        baseConfig.ccipReadAllowedDomains.join(',');
    }
    if (baseConfig.whitelist) {
      relayerConfig.whitelist = JSON.stringify(baseConfig.whitelist);
    }
    if (baseConfig.blacklist) {
      relayerConfig.blacklist = JSON.stringify(baseConfig.blacklist);
    }

    relayerConfig.addressBlacklist = (await this.getSanctionedAddresses()).join(
      ',',
    );

    if (baseConfig.runtimeDenylist) {
      const { url, pollIntervalSecs } = baseConfig.runtimeDenylist;
      // Same checks as the agent schema and the relayer, so a bad value fails
      // the deploy rather than the relayer's startup. Don't echo the URL,
      // which can carry a token.
      assert(
        isValidRuntimeDenylistUrl(url),
        'runtimeDenylist.url must be a valid https://, http:// or file:// URL',
      );
      assert(
        pollIntervalSecs === undefined ||
          (Number.isInteger(pollIntervalSecs) && pollIntervalSecs > 0),
        'runtimeDenylist.pollIntervalSecs must be a positive integer',
      );
      relayerConfig.runtimeDenylistUrl = url;
      if (pollIntervalSecs !== undefined) {
        relayerConfig.runtimeDenylistPollIntervalSecs = pollIntervalSecs;
      }
    }

    if (baseConfig.transactionGasLimit) {
      relayerConfig.transactionGasLimit =
        baseConfig.transactionGasLimit.toString();
    }
    if (baseConfig.skipTransactionGasLimitFor) {
      relayerConfig.skipTransactionGasLimitFor =
        baseConfig.skipTransactionGasLimitFor.join(',');
    }
    if (baseConfig.metricAppContextsGetter) {
      relayerConfig.metricAppContexts = baseConfig.metricAppContextsGetter();
    }
    if (baseConfig.ismCacheConfigs) {
      relayerConfig.ismCacheConfigs = baseConfig.ismCacheConfigs;
    }
    relayerConfig.allowContractCallCaching = baseConfig.cache?.enabled ?? false;
    relayerConfig.txIdIndexingEnabled = baseConfig.txIdIndexingEnabled ?? true;
    relayerConfig.igpIndexingEnabled = baseConfig.igpIndexingEnabled ?? true;
    if (baseConfig.websocketUrl !== undefined) {
      relayerConfig.websocketUrl = baseConfig.websocketUrl;
    }
    if (baseConfig.relayApi !== undefined) {
      relayerConfig.relayApiEnabled = baseConfig.relayApi.enabled;
      if (baseConfig.relayApi.port !== undefined) {
        relayerConfig.relayApiPort = baseConfig.relayApi.port;
      }
      if (baseConfig.relayApi.rateLimitMaxRequests !== undefined) {
        relayerConfig.relayApiRateLimitMaxRequests =
          baseConfig.relayApi.rateLimitMaxRequests;
      }
      if (baseConfig.relayApi.rateLimitWindowSecs !== undefined) {
        relayerConfig.relayApiRateLimitWindowSecs =
          baseConfig.relayApi.rateLimitWindowSecs;
      }
      if (baseConfig.relayApi.corsOrigins !== undefined) {
        relayerConfig.relayApiCorsOrigins = baseConfig.relayApi.corsOrigins;
      }
    }

    return relayerConfig;
  }

  // Get the signer configuration for each chain by the chain name.
  async signers(): Promise<ChainMap<KeyConfig>> {
    const chainSigners: ChainMap<KeyConfig> = {};

    if (this.aws) {
      const awsUser = new AgentAwsUser(
        this.runEnv,
        this.context,
        Role.Relayer,
        this.aws.region,
      );
      await awsUser.createIfNotExists();
      const awsKey = (await awsUser.createKeyIfNotExists(this)).keyConfig;

      // AWS keys only work for EVM-like chains
      for (const chainName of this.relayChains) {
        if (isEVMLike(getChain(chainName).protocol)) {
          chainSigners[chainName] = awsKey;
        }
      }
    }

    // For any chains that were not configured with AWS keys, fill in the defaults
    for (const chainName of this.relayChains) {
      if (chainSigners[chainName] !== undefined) {
        continue;
      }
      chainSigners[chainName] = defaultChainSignerKeyConfig(chainName);
    }

    return chainSigners;
  }

  async getSanctionedAddresses() {
    // Exploit rules live in the environment's runtime registry feed.
    // Only mainnet relays real value and needs the static OFAC list.
    const sanctionedEthereumAddresses =
      this.runEnv === 'mainnet3' ? await this.fetchOfacEvmAddresses() : [];
    const uniqueAddresses = new Set(
      sanctionedEthereumAddresses.map((address) => address.toLowerCase()),
    );

    return Array.from(uniqueAddresses);
  }

  // All Ethereum-style addresses from
  // https://github.com/0xB10C/ofac-sanctioned-digital-currency-addresses/tree/lists
  private async fetchOfacEvmAddresses(): Promise<string[]> {
    const currencies = ['ARB', 'BSC', 'ETC', 'ETH', 'USDC', 'USDT'];

    const schema = z.array(z.string());

    const allSanctionedAddresses = await Promise.all(
      currencies.map(async (currency) => {
        const rawUrl = `https://raw.githubusercontent.com/0xB10C/ofac-sanctioned-digital-currency-addresses/${OFAC_LISTS_COMMIT}/sanctioned_addresses_${currency}.json`;
        this.logger.debug(
          {
            currency,
            rawUrl,
          },
          'Fetching sanctioned addresses',
        );
        const sanctionedAddresses = await retryAsync(
          async () => {
            const json = await fetch(rawUrl);
            return schema.parse(await json.json());
          },
          3, // attempts
          1000, // 1s base delay
        );
        return sanctionedAddresses;
      }),
    );

    return allSanctionedAddresses.flat().filter((address) => {
      if (!isValidAddressEvm(address)) {
        this.logger.debug(
          { address },
          'Invalid sanctioned address, throwing out',
        );
        return false;
      }
      return true;
    });
  }

  // Returns whether the relayer requires AWS credentials
  get requiresAwsCredentials(): boolean {
    // If AWS is present on the agentConfig, we are using AWS keys and need credentials regardless.
    if (!this.aws) {
      this.logger.warn(
        `Relayer does not have AWS credentials. Be sure this is a non-k8s-based environment!`,
      );
      return false;
    }

    return true;
  }

  get role(): Role {
    return Role.Relayer;
  }

  get relayChains(): Array<string> {
    return this.contextChainNames[Role.Relayer];
  }
}

// Gets the matching list for the given warp route using addresses from the registry.
export function warpRouteMatchingList(warpRouteId: string): MatchingList {
  return matchingList(getWarpAddresses(warpRouteId));
}

function routerBytes32(address: Address, protocol: ProtocolType): string {
  // Tron registry entries can use either base58 or a 20-byte EVM hex address.
  return addressToBytes32(
    address,
    protocol === ProtocolType.Tron && isAddressEvm(address)
      ? ProtocolType.Ethereum
      : protocol,
  ).toLowerCase();
}

/** Metric contexts for CCRs follow the connections of each individual sender. */
export function warpRouteMetricMatchingList(
  routeId: string,
  route: WarpCoreConfig,
): MatchingList {
  const { tokens } = route;
  if (
    !tokens.some(({ standard }) =>
      TOKEN_CROSS_COLLATERAL_STANDARDS.has(standard),
    )
  ) {
    return matchingList(warpConfigToWarpAddresses(route));
  }

  const lanes = new Map<
    string,
    {
      originDomain: number;
      sender: string;
      destinationDomain: number;
      recipients: Set<string>;
    }
  >();
  for (const source of tokens) {
    for (const { token, type } of source.connections ?? []) {
      if (type && type !== TokenConnectionType.Hyperlane) continue;
      const target = parseTokenConnectionId(token);
      const recipient = routerBytes32(target.addressOrDenom, target.protocol);
      const registered = tokens.some(
        ({ chainName, standard, addressOrDenom }) =>
          chainName === target.chainName &&
          TOKEN_STANDARD_TO_PROTOCOL[standard] === target.protocol &&
          addressOrDenom &&
          routerBytes32(addressOrDenom, target.protocol) === recipient,
      );
      assert(registered, `Missing connected router in ${routeId}: ${token}`);
      if (target.chainName === source.chainName) continue;

      assert(
        source.addressOrDenom,
        `Missing source router on ${source.chainName} in ${routeId}`,
      );
      const sender = routerBytes32(
        source.addressOrDenom,
        TOKEN_STANDARD_TO_PROTOCOL[source.standard],
      );
      const originDomain = getDomainId(source.chainName);
      const destinationDomain = getDomainId(target.chainName);
      const key = `${originDomain}:${sender}:${destinationDomain}`;
      const lane = lanes.get(key) ?? {
        originDomain,
        sender,
        destinationDomain,
        recipients: new Set<string>(),
      };
      lane.recipients.add(recipient);
      lanes.set(key, lane);
    }
  }
  return Array.from(
    lanes.values(),
    ({ originDomain, sender, destinationDomain, recipients }) => ({
      originDomain,
      senderAddress: [sender],
      destinationDomain,
      recipientAddress: [...recipients].sort(),
    }),
  );
}

export function routerMatchingList(
  routers: ChainMap<{ router: Address }>,
): MatchingList {
  return matchingList(routers);
}

// Create a matching list for the given senders to any destination or recipient
export function senderMatchingList(
  senders: ChainMap<{ sender: Address }>,
): MatchingList {
  return Object.entries(senders).map(([chain, { sender }]) => ({
    originDomain: getDomainId(chain),
    senderAddress: addressToBytes32(sender),
    destinationDomain: '*',
    recipientAddress: '*',
  }));
}

// A matching list to match messages sent to or from the given address
// between any chains.
export function consistentSenderRecipientMatchingList(
  address: Address,
): MatchingList {
  return [
    {
      originDomain: '*',
      senderAddress: addressToBytes32(address),
      destinationDomain: '*',
      recipientAddress: '*',
    },
    {
      originDomain: '*',
      senderAddress: '*',
      destinationDomain: '*',
      recipientAddress: addressToBytes32(address),
    },
  ];
}

export function chainMapMatchingList(
  chainMap: ChainMap<Address>,
): MatchingList {
  return multiAddressChainMapMatchingList(
    objMap(chainMap, (_chain, address) => [address]),
  );
}

// Create a matching list for chains that have multiple addresses (e.g. mixed token types in one warp route).
// Generates entries for all (source, destination) pairs where sender/recipient arrays include all addresses for that chain.
export function multiAddressChainMapMatchingList(
  chainAddresses: ChainMap<Address[]>,
): MatchingList {
  const chains = Object.keys(chainAddresses);
  const list: MatchingList = [];

  for (const source of chains) {
    for (const destination of chains) {
      if (source === destination) continue;
      list.push({
        originDomain: getDomainId(source),
        senderAddress: Array.from(new Set(chainAddresses[source])).map((addr) =>
          addressToBytes32(addr),
        ),
        destinationDomain: getDomainId(destination),
        recipientAddress: Array.from(new Set(chainAddresses[destination])).map(
          (addr) => addressToBytes32(addr),
        ),
      });
    }
  }

  return list;
}

const metadexVoterMessageTypes = [
  { name: 'allocate_chain', type: 1, direction: 'rootToLeaf' },
  { name: 'allocate_gauge', type: 2, direction: 'rootToLeaf' },
  { name: 'claim_rewards', type: 3, direction: 'rootToLeaf' },
  { name: 'redeem', type: 4, direction: 'leafToRoot' },
  { name: 'set_operator', type: 5, direction: 'rootToLeaf' },
  { name: 'deallocate', type: 6, direction: 'leafToRoot' },
  { name: 'reduce_cooldown', type: 7, direction: 'rootToLeaf' },
  { name: 'emergency_deallocate', type: 8, direction: 'rootToLeaf' },
] as const;

export interface MetadexVoterAdapterTopology {
  /** App context name prefix, e.g. `metadex` or `metadex_staging`. */
  prefix: string;
  rootChain: string;
  leaves: ChainMap<{
    rootAdapter: Address;
    leafAdapters: Address[];
  }>;
}

/**
 * Creates bounded relayer metric contexts for MetaDEX voter messages.
 * The first byte of the adapter payload is the voter message type.
 */
export function metadexVoterMetricAppContexts(
  topology: MetadexVoterAdapterTopology,
): MetricAppContext[] {
  assert(topology.prefix.length > 0, 'MetaDEX app context prefix is required');
  const rootDomain = getDomainId(topology.rootChain);
  const rootToLeaf: MatchingList = [];
  const leafToRoot: MatchingList = [];

  for (const [leafChain, route] of Object.entries(topology.leaves)) {
    assert(
      leafChain !== topology.rootChain,
      'MetaDEX root chain cannot also be a leaf',
    );
    const rootAdapter = addressToBytes32(route.rootAdapter);
    assert(
      rootAdapter !== ZERO_ADDRESS_HEX_32,
      `Invalid zero MetaDEX root adapter for leaf ${leafChain}`,
    );
    const leafAdapters = Array.from(
      new Set(route.leafAdapters.map((address) => addressToBytes32(address))),
    );
    assert(
      leafAdapters.length > 0,
      `No MetaDEX adapters configured for leaf ${leafChain}`,
    );
    assert(
      leafAdapters.every((address) => address !== ZERO_ADDRESS_HEX_32),
      `Invalid zero MetaDEX leaf adapter for leaf ${leafChain}`,
    );
    const leafDomain = getDomainId(leafChain);
    rootToLeaf.push({
      originDomain: rootDomain,
      senderAddress: rootAdapter,
      destinationDomain: leafDomain,
      recipientAddress: leafAdapters,
    });
    leafToRoot.push({
      originDomain: leafDomain,
      senderAddress: leafAdapters,
      destinationDomain: rootDomain,
      recipientAddress: rootAdapter,
    });
  }
  assert(rootToLeaf.length > 0, 'No MetaDEX leaf routes configured');

  return metadexVoterMessageTypes.map(({ name, type, direction }) => ({
    name: `${topology.prefix}_${name}`,
    matchingList: (direction === 'rootToLeaf' ? rootToLeaf : leafToRoot).map(
      (entry) => ({
        ...entry,
        bodyRegex: `^${type.toString(16).padStart(2, '0')}`,
      }),
    ),
  }));
}

// Create a matching list for the given contract addresses
export function matchingList<F extends HyperlaneFactories>(
  addressesMap: HyperlaneAddressesMap<F>,
): MatchingList {
  return multiAddressChainMapMatchingList(
    objMap(addressesMap, (_chain, addresses) =>
      Array.from(new Set<string>(Object.values(addresses))),
    ),
  );
}

/**
 * ICA Message Types from InterchainAccountMessage.sol
 */
export enum IcaMessageType {
  /** Execute calls on remote ICA */
  CALLS = 0,
  /** Commit to future calls */
  COMMITMENT = 1,
  /** Reveal ISM and commitment (different format, no owner/salt) */
  REVEAL = 2,
}

/**
 * Options for matching ICA message body fields.
 * All fields are optional - omit fields you don't want to match on.
 *
 * Reference: solidity/contracts/middleware/libs/InterchainAccountMessage.sol
 */
export interface IcaBodyMatchOptions {
  /**
   * MessageType (byte 0).
   * Use IcaMessageType enum for type safety.
   */
  messageType?: IcaMessageType;
  /** ICA owner address (bytes 1-33). Not present in REVEAL messages. */
  owner?: Address;
  /** ICA ISM address (bytes 33-65 for CALLS/COMMITMENT, bytes 1-33 for REVEAL) */
  ism?: Address;
  /** User salt (bytes 65-97). Not present in REVEAL messages. */
  salt?: string;
}

/**
 * Create a matching list for Interchain Account (ICA) messages with flexible body field matching.
 *
 * This function creates a matching list that:
 * 1. Matches messages where the body fields equal the specified values for the origin chain
 * 2. Filters by ICA router addresses as sender/recipient (fetched from registry)
 * 3. Only matches on fields that are provided (all fields are optional)
 */
export function icaMatchingList(
  icaMatchers: ChainMap<IcaBodyMatchOptions>,
): MatchingList {
  const matchingList: MatchingList = [];

  // Get all chains that have matchers defined
  const chains = Object.keys(icaMatchers);

  for (const source of chains) {
    // Get the ICA router address from the registry
    const sourceRouters = getIcaRouterAddresses(source).map((router) =>
      addressToBytes32(router),
    );
    if (sourceRouters.length === 0) {
      throw new Error(
        `No ICA router found for chain ${source} in registry. Cannot create ICA matching list.`,
      );
    }

    const matcher = icaMatchers[source];

    // Validate that REVEAL messages don't specify owner or salt
    if (matcher.messageType === IcaMessageType.REVEAL) {
      if (matcher.owner !== undefined) {
        throw new Error(
          `Chain ${source}: REVEAL messages do not have an owner field. Remove 'owner' from IcaBodyMatchOptions.`,
        );
      }
      if (matcher.salt !== undefined) {
        throw new Error(
          `Chain ${source}: REVEAL messages do not have a salt field. Remove 'salt' from IcaBodyMatchOptions.`,
        );
      }
    }

    // Build regex pattern based on message type and which fields are provided
    let bodyRegex = '^';

    // Byte 0: MessageType (2 hex chars)
    if (matcher.messageType !== undefined) {
      // Convert number to 2-digit hex
      const typeHex = matcher.messageType.toString(16).padStart(2, '0');
      bodyRegex += typeHex;
    } else {
      bodyRegex += '.{2}'; // Any 2 hex chars
    }

    // Different layouts based on message type
    if (matcher.messageType === IcaMessageType.REVEAL) {
      // REVEAL format: [0:1] type, [1:33] ISM, [33:65] commitment
      // Bytes 1-33: ICA ISM (64 hex chars for bytes32)
      if (matcher.ism !== undefined) {
        const ismBytes32 = addressToBytes32(matcher.ism).toLowerCase();
        const ismHex = ismBytes32.replace(HEX_PREFIX_REGEX, '');
        bodyRegex += ismHex;
      } else {
        bodyRegex += '.{64}'; // Any 64 hex chars
      }
      // Note: owner and salt don't exist in REVEAL messages
    } else {
      // CALLS/COMMITMENT format: [0:1] type, [1:33] owner, [33:65] ISM, [65:97] salt, [97:??] data
      // Bytes 1-33: ICA owner (64 hex chars for bytes32)
      if (matcher.owner !== undefined) {
        const ownerBytes32 = addressToBytes32(matcher.owner).toLowerCase();
        const ownerHex = ownerBytes32.replace(HEX_PREFIX_REGEX, '');
        bodyRegex += ownerHex;
      } else {
        bodyRegex += '.{64}'; // Any 64 hex chars
      }

      // Bytes 33-65: ICA ISM (64 hex chars for bytes32)
      if (matcher.ism !== undefined) {
        const ismBytes32 = addressToBytes32(matcher.ism).toLowerCase();
        const ismHex = ismBytes32.replace(HEX_PREFIX_REGEX, '');
        bodyRegex += ismHex;
      } else {
        bodyRegex += '.{64}'; // Any 64 hex chars
      }

      // Bytes 65-97: User Salt (64 hex chars for bytes32)
      if (matcher.salt !== undefined) {
        const saltHex = matcher.salt
          .toLowerCase()
          .replace(HEX_PREFIX_REGEX, '');
        bodyRegex += saltHex;
      }
      // Note: We don't add .{64} if salt is not provided, as we may want to match
      // messages regardless of what comes after
    }

    for (const destination of chains) {
      if (source === destination) {
        continue;
      }

      // Get the ICA router address from the registry
      const destinationRouters = getIcaRouterAddresses(destination).map(
        (router) => addressToBytes32(router),
      );
      if (destinationRouters.length === 0) {
        throw new Error(
          `No ICA router found for chain ${destination} in registry. Cannot create ICA matching list.`,
        );
      }

      matchingList.push({
        originDomain: getDomainId(source),
        senderAddress:
          sourceRouters.length === 1 ? sourceRouters[0] : sourceRouters,
        destinationDomain: getDomainId(destination),
        recipientAddress:
          destinationRouters.length === 1
            ? destinationRouters[0]
            : destinationRouters,
        bodyRegex,
      });
    }
  }

  return matchingList;
}
