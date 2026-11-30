import { ethers } from 'ethers';
import { Logger } from 'pino';
import { Log, parseEventLogs } from 'viem';

import { HypXERC20Lockbox__factory } from '@hyperlane-xyz/core';
import {
  Address,
  assert,
  bytes32ToAddress,
  eqAddress,
  isNullish,
  normalizeAddress,
  rootLogger,
  strip0x,
} from '@hyperlane-xyz/utils';

import { proxyImplementation } from '../deploy/proxy.js';
import { MultiProtocolProvider } from '../providers/MultiProtocolProvider.js';
import { MultiProvider } from '../providers/MultiProvider.js';
import { EvmEventLogsReader } from '../rpc/evm/EvmEventLogsReader.js';
import { GetEventLogsResponse } from '../rpc/evm/types.js';
import { ChainName, ChainNameOrId } from '../types.js';
import { throwIfNotMissingSelectorRevert } from '../utils/contract.js';
import { WarpCoreConfig } from '../warp/types.js';

import { EVM_TOKEN_TYPE_TO_STANDARD, TokenStandard } from './TokenStandard.js';
import { EvmXERC20AevoAdapter } from './adapters/EvmTokenAdapter.js';
import { TokenType } from './config.js';
import {
  WarpRouteDeployConfig,
  XERC20TokenExtraBridgesLimits,
  XERC20Type,
  isXERC20TokenConfig,
} from './types.js';
import {
  AEVO_OUTSTANDING_SELECTOR,
  AEVO_XERC20_SELECTORS,
  BRIDGE_LIMITS_SET_EVENT_SELECTOR,
  CONFIGURATION_CHANGED_EVENT_SELECTOR,
  XERC20_VS_ABI,
} from './xerc20-abi.js';
import { limitsAreZero, readXERC20Limits } from './xerc20-limits.js';

// Bridge config types for Velodrome (VS) and Standard (WL) XERC20
type BridgeConfigBase = {
  chain: ChainName;
  type: typeof TokenType.XERC20Lockbox | typeof TokenType.XERC20;
  xERC20Address: Address;
  bridgeAddress: Address;
  decimals: number;
  owner: Address;
};

export type BridgeConfigVS = BridgeConfigBase & {
  bufferCap: number;
  rateLimitPerSecond: number;
};

export type BridgeConfigWL = BridgeConfigBase & {
  mint: number;
  burn: number;
};

export type GetExtraLockboxesOptions = {
  chain: ChainNameOrId;
  xERC20Address: Address;
  multiProvider: MultiProvider;
  logger?: Logger;
  /** Known token type, when the caller has already derived it. */
  type?: XERC20Type;
  /**
   * The warp route's own router. Its limits are reported separately as
   * warpRouteLimits, so leaving it in here would double count the route as a
   * bridge of itself.
   */
  warpRouteAddress?: Address;
};

// xERC20 tokens emit ConfigurationChanged rarely, so scanning them over the
// 500 block default is prohibitively slow. 1_000_000 was measured on base
// specifically, which declares no pagination.maxBlockRange: the token's full
// history was covered in 22 requests (~2.3s). Providers that cap the span
// reject the chunk, and getLogsFromRpc halves the range until it is accepted.
export const XERC20_LOG_SCAN_BLOCK_RANGE = 1_000_000;

/**
 * Reads the bridges the xERC20 holds non-zero limits for, other than the warp
 * route's own router.
 *
 * Neither xERC20 interface can list its bridges: every limit getter is keyed by
 * a bridge address, so the set of addresses is only observable through the
 * events the token emitted when those limits were set. Those events are
 * therefore read for the addresses alone, and every limit is then read from the
 * token, so a bridge reconfigured by something that emits nothing this SDK
 * parses is still reported at the limits it currently holds.
 */
export async function getExtraLockBoxConfigs({
  xERC20Address,
  chain,
  multiProvider,
  logger = rootLogger,
  type: knownType,
  warpRouteAddress,
}: GetExtraLockboxesOptions): Promise<XERC20TokenExtraBridgesLimits[]> {
  const type =
    knownType ??
    (await deriveXERC20TokenType(multiProvider, chain, xERC20Address));

  // Which other contracts may mint an Aevo token is not modelled: only the
  // authority and cap of the warp route's own router are.
  if (type === XERC20Type.Aevo) {
    return [];
  }

  const bridges = new Set(
    await discoverConfiguredBridges({
      xERC20Address,
      chain,
      multiProvider,
      logger,
      type,
    }),
  );

  if (warpRouteAddress) {
    bridges.delete(normalizeAddress(warpRouteAddress));
  }

  if (bridges.size === 0) {
    return [];
  }

  const limitsByBridge = await readXERC20Limits({
    multiProtocolProvider:
      MultiProtocolProvider.fromMultiProvider(multiProvider),
    chain: multiProvider.getChainName(chain),
    xERC20Address,
    bridges: [...bridges],
    type,
  });

  const extraBridges: XERC20TokenExtraBridgesLimits[] = [];
  for (const bridge of bridges) {
    const limits = limitsByBridge[bridge];
    assert(
      limits,
      `Missing xERC20 limits for bridge ${bridge} on chain ${multiProvider.getChainName(chain)}`,
    );
    assert(
      limits.type !== XERC20Type.Aevo,
      `Bridge ${bridge} of ${xERC20Address} on chain ${multiProvider.getChainName(chain)} holds Aevo limits, which extra bridges do not carry`,
    );

    // A bridge holding no limits can neither mint nor burn, which is how a
    // bridge is deactivated.
    if (limitsAreZero(limits)) {
      continue;
    }

    extraBridges.push({ lockbox: bridge, limits });
  }

  return extraBridges;
}

/**
 * The event announcing a bridge's limits, whose signature differs by
 * implementation. Both put the bridge in the only indexed parameter, so the
 * scan below reads it out of topics[1] without decoding the payload.
 */
function bridgeLimitsEventSelector(type: XERC20Type): string {
  return type === XERC20Type.Standard
    ? BRIDGE_LIMITS_SET_EVENT_SELECTOR
    : CONFIGURATION_CHANGED_EVENT_SELECTOR;
}

/**
 * Every address the token has ever announced limits for, whether or not those
 * limits are still in force: the limits are read from the token afterwards, so
 * a bridge the events show as deactivated is dropped on what it holds now
 * rather than on what it was last announced with.
 *
 * A failed scan is raised rather than answered as an empty set, because the
 * events are the only place the addresses exist and "no bridges" from a failed
 * read is indistinguishable from a token that genuinely has none.
 */
async function discoverConfiguredBridges({
  xERC20Address,
  chain,
  multiProvider,
  logger,
  type,
}: {
  xERC20Address: Address;
  chain: ChainNameOrId;
  multiProvider: MultiProvider;
  logger: Logger;
  type: XERC20Type;
}): Promise<Address[]> {
  const logsReader = EvmEventLogsReader.fromConfig(
    { chain, paginationBlockRange: XERC20_LOG_SCAN_BLOCK_RANGE },
    multiProvider,
    logger,
  );

  // Resolved once and handed to both reads below. A reader left to derive it
  // reads it over whichever source it was built on, and deriving it over the
  // RPC bisects `eth_getCode` through historical blocks: a chain serving no
  // archive state answers eth_getLogs over its whole history but refuses that
  // bisection, so the RPC read would fail on the one thing it can do.
  const query = {
    contractAddress: xERC20Address,
    eventTopic: bridgeLimitsEventSelector(type),
    fromBlock: await logsReader.getContractDeploymentBlock(xERC20Address),
  };

  let logs = await logsReader.getLogsByTopic(query);

  const answeredByExplorer =
    multiProvider.tryGetEvmExplorerMetadataList(chain).length > 0;
  if (logs.length === 0 && answeredByExplorer) {
    // The token holds limits for at least the warp route's own router, so it
    // has announced at least one bridge and an empty answer is an explorer that
    // could not answer rather than a token with nothing to report.
    //
    // Deliberately this caller's policy rather than EvmEventLogsReader's: a
    // timelock with no salted operations and a freshly deployed blacklist are
    // both legitimately empty, and confirming those over the RPC would spend a
    // whole-history scan to learn what the explorer already answered correctly.
    logger.debug(
      {
        chain: multiProvider.getChainName(chain),
        xERC20Address,
      },
      'Block explorer announced no xERC20 bridges, re-reading over the RPC',
    );

    logs = await EvmEventLogsReader.fromConfig(
      {
        chain,
        paginationBlockRange: XERC20_LOG_SCAN_BLOCK_RANGE,
        useRPC: true,
      },
      multiProvider,
      logger,
    ).getLogsByTopic(query);
  }

  return bridgeAddressesFromLogs(logs, xERC20Address, chain, multiProvider);
}

function bridgeAddressesFromLogs(
  logs: GetEventLogsResponse[],
  xERC20Address: Address,
  chain: ChainNameOrId,
  multiProvider: MultiProvider,
): Address[] {
  return logs.map((log) => {
    const [, bridgeTopic] = log.topics;
    assert(
      bridgeTopic,
      `Bridge limits log of ${xERC20Address} on chain ${multiProvider.getChainName(chain)} carries no bridge topic`,
    );

    return normalizeAddress(bytes32ToAddress(bridgeTopic));
  });
}

export type ConfigurationChangedLog = Log<
  bigint,
  number,
  false,
  undefined,
  true,
  typeof XERC20_VS_ABI,
  'ConfigurationChanged'
>;

/**
 * Parses ConfigurationChanged logs and keeps only the most recent configuration
 * of each bridge, keyed by its normalized address.
 *
 * A bridge can be reconfigured more than once in the same block, so the block
 * number alone is not a total order over the logs and logIndex breaks the tie.
 */
export function latestConfigurationPerBridge(
  logs: Log[],
): Map<Address, ConfigurationChangedLog> {
  const parsedLogs = parseEventLogs({
    abi: XERC20_VS_ABI,
    eventName: 'ConfigurationChanged',
    logs,
  });

  const latestPerBridge = new Map<Address, ConfigurationChangedLog>();
  for (const log of parsedLogs) {
    const bridge = normalizeAddress(log.args.bridge);
    const current = latestPerBridge.get(bridge);
    const isMostRecentLogForBridge =
      !current ||
      log.blockNumber > current.blockNumber ||
      (log.blockNumber === current.blockNumber &&
        log.logIndex > current.logIndex);

    if (isMostRecentLogForBridge) {
      latestPerBridge.set(bridge, log);
    }
  }

  return latestPerBridge;
}

/**
 * Derives bridge configurations for Velodrome XERC20 tokens.
 * Extracts bufferCap and rateLimitPerSecond limits from warp deploy config.
 * @param warpDeployConfig - Warp route deployment configuration
 * @param warpCoreConfig - Warp core configuration with token metadata
 * @param multiProvider - Multi-chain provider for contract interactions
 * @returns Array of bridge configurations for Velodrome XERC20
 */
export async function deriveBridgesConfig(
  warpDeployConfig: WarpRouteDeployConfig,
  warpCoreConfig: WarpCoreConfig,
  multiProvider: MultiProvider,
): Promise<BridgeConfigVS[]> {
  const bridgesConfig: BridgeConfigVS[] = [];

  for (const [chainName, chainConfig] of Object.entries(warpDeployConfig)) {
    if (!isXERC20TokenConfig(chainConfig)) {
      throw new Error(
        `Chain "${chainName}" is not an xERC20 compliant deployment`,
      );
    }

    const { token, type, owner, xERC20 } = chainConfig;

    const decimals = warpCoreConfig.tokens.find(
      (t) => t.chainName === chainName,
    )?.decimals;
    if (!decimals) {
      throw new Error(`Missing "decimals" for chain: ${chainName}`);
    }

    if (!xERC20 || xERC20.warpRouteLimits.type !== XERC20Type.Velo) {
      rootLogger.debug(
        `Skip deriving bridges config because ${XERC20Type.Velo} type is expected`,
      );
      continue;
    }

    if (
      !xERC20.warpRouteLimits.bufferCap ||
      !xERC20.warpRouteLimits.rateLimitPerSecond
    ) {
      throw new Error(`Missing "limits" for chain: ${chainName}`);
    }

    let xERC20Address = token;
    const bridgeAddress = warpCoreConfig.tokens.find(
      (t) => t.chainName === chainName,
    )?.addressOrDenom;
    if (!bridgeAddress) {
      throw new Error(
        `Missing router address for chain ${chainName} and type ${type}`,
      );
    }

    const {
      bufferCap: bufferCapStr,
      rateLimitPerSecond: rateLimitPerSecondStr,
    } = xERC20.warpRouteLimits;
    const bufferCap = Number(bufferCapStr);
    const rateLimitPerSecond = Number(rateLimitPerSecondStr);

    if (type === TokenType.XERC20Lockbox) {
      const provider = multiProvider.getProvider(chainName);
      const hypXERC20Lockbox = HypXERC20Lockbox__factory.connect(
        bridgeAddress,
        provider,
      );

      xERC20Address = await hypXERC20Lockbox.xERC20();
    }

    if (xERC20.extraBridges) {
      for (const extraLockboxLimit of xERC20.extraBridges) {
        const { lockbox, limits } = extraLockboxLimit;
        assert(
          limits.type === XERC20Type.Velo,
          `Only supports ${XERC20Type.Velo}`,
        );
        const {
          bufferCap: extraBufferCap,
          rateLimitPerSecond: extraRateLimit,
        } = limits;

        if (!extraBufferCap || !extraRateLimit) {
          throw new Error(
            `Missing "bufferCap" or "rateLimitPerSecond" limits for extra lockbox: ${lockbox} on chain: ${chainName}`,
          );
        }

        bridgesConfig.push({
          chain: chainName as ChainName,
          type,
          xERC20Address,
          bridgeAddress: lockbox,
          owner,
          decimals,
          bufferCap: Number(extraBufferCap),
          rateLimitPerSecond: Number(extraRateLimit),
        });
      }
    }

    bridgesConfig.push({
      chain: chainName as ChainName,
      type,
      xERC20Address,
      bridgeAddress,
      owner,
      decimals,
      bufferCap,
      rateLimitPerSecond,
    });
  }

  return bridgesConfig;
}

/**
 * Derives bridge configurations for Standard XERC20 tokens.
 * Extracts mint and burn limits from warp deploy config.
 * @param chains - Optional list of chains to filter by
 * @param warpDeployConfig - Warp route deployment configuration
 * @param warpCoreConfig - Warp core configuration with token metadata
 * @param multiProvider - Multi-chain provider for contract interactions
 * @returns Array of bridge configurations for Standard XERC20
 */
export async function deriveStandardBridgesConfig(
  chains: ChainName[] = [],
  warpDeployConfig: WarpRouteDeployConfig,
  warpCoreConfig: WarpCoreConfig,
  multiProvider: MultiProvider,
): Promise<BridgeConfigWL[]> {
  const bridgesConfig: BridgeConfigWL[] = [];

  for (const [chainName, chainConfig] of Object.entries(warpDeployConfig)) {
    if (chains.length > 0 && !chains.includes(chainName as ChainName)) {
      rootLogger.debug(
        `Skipping ${chainName} because its not included in chains`,
      );
      continue;
    }

    if (!isXERC20TokenConfig(chainConfig)) {
      throw new Error(
        `Chain "${chainName}" is not an xERC20 compliant deployment`,
      );
    }

    const { token, type, owner, xERC20 } = chainConfig;

    const decimals = warpCoreConfig.tokens.find(
      (t) => t.chainName === chainName,
    )?.decimals;
    if (!decimals) {
      throw new Error(`Missing "decimals" for chain: ${chainName}`);
    }

    if (!xERC20 || xERC20.warpRouteLimits.type !== XERC20Type.Standard) {
      rootLogger.debug(
        `Skip deriving bridges config because ${XERC20Type.Standard} type is expected`,
      );
      continue;
    }
    if (!xERC20.warpRouteLimits.mint || !xERC20.warpRouteLimits.burn) {
      throw new Error(`Missing "limits" for chain: ${chainName}`);
    }

    let xERC20Address = token;
    const bridgeAddress = warpCoreConfig.tokens.find(
      (t) => t.chainName === chainName,
    )?.addressOrDenom;
    if (!bridgeAddress) {
      throw new Error(
        `Missing router address for chain ${chainName} and type ${type}`,
      );
    }

    const mint = Number(xERC20.warpRouteLimits.mint);
    const burn = Number(xERC20.warpRouteLimits.burn);

    if (type === TokenType.XERC20Lockbox) {
      const provider = multiProvider.getProvider(chainName);
      const hypXERC20Lockbox = HypXERC20Lockbox__factory.connect(
        bridgeAddress,
        provider,
      );

      xERC20Address = await hypXERC20Lockbox.xERC20();
    }

    if (xERC20.extraBridges) {
      for (const extraLockboxLimit of xERC20.extraBridges) {
        const { lockbox, limits } = extraLockboxLimit;
        assert(
          limits.type === XERC20Type.Standard,
          `Only supports ${XERC20Type.Standard}`,
        );

        const extraBridgeMint = Number(limits.mint);
        const extraBridgeBurn = Number(limits.burn);

        if (!extraBridgeMint || !extraBridgeBurn) {
          throw new Error(
            `Missing "extraBridgeMint" or "extraBridgeBurn" limits for extra lockbox: ${lockbox} on chain: ${chainName}`,
          );
        }

        bridgesConfig.push({
          chain: chainName as ChainName,
          type,
          xERC20Address,
          bridgeAddress: lockbox,
          owner,
          decimals,
          mint: extraBridgeMint,
          burn: extraBridgeBurn,
        });
      }
    }

    bridgesConfig.push({
      chain: chainName as ChainName,
      type,
      xERC20Address,
      bridgeAddress,
      owner,
      decimals,
      mint,
      burn,
    });
  }

  return bridgesConfig;
}

/**
 * Thrown when a contract exposes none of the Standard, Velodrome or Aevo xERC20
 * interfaces, so which getter would answer its limits is unknown.
 *
 * Typed rather than a bare Error so a caller can tell it apart from a failure
 * to read the bytecode at all, which says nothing about the contract and must
 * not be treated as an answer.
 */
export class UnknownXERC20TypeError extends Error {
  static {
    this.prototype.name = this.name;
  }
}

/**
 * The type whose limit interface the bytecode of the token, or of the EIP-1967
 * implementation behind it, carries, or undefined when it carries none of them.
 *
 * Only that answer is undefined: an address without bytecode, the token's or
 * its implementation's, and a failure to read it throw, as neither says
 * anything of the contract.
 */
async function detectXERC20Type(
  multiProvider: MultiProvider,
  chain: ChainNameOrId,
  address: Address,
): Promise<XERC20Type | undefined> {
  const provider = multiProvider.getProvider(chain);
  let normalizedCode = (await provider.getCode(address)).toLowerCase();
  if (normalizedCode === '0x') {
    throw new Error(
      `Unable to detect XERC20 type for ${address}. Contract has no bytecode.`,
    );
  }

  const setBufferCapSelector = ethers.utils
    .id('setBufferCap(address,uint256)')
    .slice(2, 10)
    .toLowerCase();
  const setLimitsSelector = ethers.utils
    .id('setLimits(address,uint256,uint256)')
    .slice(2, 10)
    .toLowerCase();
  // Every Aevo selector is required: a token with only some of them cannot be
  // read or written through the Aevo adapter.
  const aevoSelectors = AEVO_XERC20_SELECTORS.map((selector) =>
    strip0x(selector).toLowerCase(),
  );
  const carriesAevoSelectors = (code: string) =>
    aevoSelectors.every((selector) => code.includes(selector));

  // xERC20 tokens are commonly deployed behind a proxy whose bytecode does not
  // embed the implementation's selectors; inspect the implementation in that case.
  //
  // Keyed on the EIP-1967 implementation slot alone. A UUPS proxy keeps its
  // upgrade logic in the implementation and leaves the admin slot empty, so
  // deciding this on an admin the way isProxy does would skip the only bytecode
  // that carries the selectors and leave the token looking like no type.
  if (
    !normalizedCode.includes(setBufferCapSelector) &&
    !normalizedCode.includes(setLimitsSelector) &&
    !carriesAevoSelectors(normalizedCode)
  ) {
    const implementation = await proxyImplementation(provider, address);
    if (!eqAddress(implementation, ethers.constants.AddressZero)) {
      normalizedCode = (await provider.getCode(implementation)).toLowerCase();
      if (normalizedCode === '0x') {
        throw new Error(
          `Unable to detect XERC20 type for ${address}. Its EIP-1967 implementation ${implementation} has no bytecode.`,
        );
      }
    }
  }

  // Prefer Velodrome if both selectors are present, and either over Aevo.
  if (normalizedCode.includes(setBufferCapSelector)) {
    return XERC20Type.Velo;
  }

  if (normalizedCode.includes(setLimitsSelector)) {
    return XERC20Type.Standard;
  }

  if (carriesAevoSelectors(normalizedCode)) {
    return XERC20Type.Aevo;
  }

  return undefined;
}

export async function deriveXERC20TokenType(
  multiProvider: MultiProvider,
  chain: ChainNameOrId,
  address: Address,
): Promise<XERC20Type> {
  const type = await detectXERC20Type(multiProvider, chain, address);
  if (isNullish(type)) {
    throw new UnknownXERC20TypeError(
      `Unable to detect XERC20 type for ${address}. Contract does not implement Standard, Velodrome or Aevo XERC20 interface.`,
    );
  }

  return type;
}

// A Standard token, like a token of no known type, keeps the standard that
// tokenTypeToStandard gives an xERC20 router. The other types have a standard of
// their own.
const EVM_XERC20_TYPE_TO_STANDARD: Record<XERC20Type, TokenStandard> = {
  [XERC20Type.Standard]: EVM_TOKEN_TYPE_TO_STANDARD[TokenType.XERC20],
  [XERC20Type.Velo]: TokenStandard.EvmHypVSXERC20,
  [XERC20Type.Aevo]: TokenStandard.EvmHypAevoXERC20,
};

/**
 * Whether the token answers a call of the getter of what a minter has minted.
 * It is asked of the token itself, as the getter is in its implementation when
 * it is behind a proxy. A call that fails for any other reason than a missing
 * getter is thrown: it says nothing of whether the token has one.
 */
async function hasAevoOutstandingGetter(
  multiProvider: MultiProvider,
  chain: ChainNameOrId,
  token: Address,
): Promise<boolean> {
  const adapter = new EvmXERC20AevoAdapter(
    multiProvider.getChainName(chain),
    MultiProtocolProvider.fromMultiProvider(multiProvider),
    { token },
  );

  try {
    await adapter.getOutstanding(ethers.constants.AddressZero);
    return true;
  } catch (error: unknown) {
    throwIfNotMissingSelectorRevert(error);
    return false;
  }
}

/**
 * The standard of an EVM router over the xERC20 token at the address: the one
 * `tokenTypeToStandard` gives an xERC20 router for a Standard token or one of
 * no known type, and the standard of its own for a Velodrome or Aevo token.
 *
 * Throws for an Aevo token without the getter of what a minter has minted: the
 * Aevo standard reads the bridged supply and the limits that depend on it
 * through that getter, so it would pass for one it cannot read.
 */
export async function deriveEvmXERC20Standard(
  multiProvider: MultiProvider,
  chain: ChainNameOrId,
  xERC20Address: Address,
): Promise<TokenStandard> {
  const type = await detectXERC20Type(multiProvider, chain, xERC20Address);
  if (isNullish(type)) return EVM_TOKEN_TYPE_TO_STANDARD[TokenType.XERC20];

  assert(
    type !== XERC20Type.Aevo ||
      (await hasAevoOutstandingGetter(multiProvider, chain, xERC20Address)),
    `Unable to derive the standard of ${xERC20Address}. It carries the Aevo XERC20 limit selectors but not the outstanding getter ${AEVO_OUTSTANDING_SELECTOR}, which the Aevo standard reads its limits and bridged supply with.`,
  );

  return EVM_XERC20_TYPE_TO_STANDARD[type];
}
