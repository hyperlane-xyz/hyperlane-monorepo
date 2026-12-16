import { utils as ethersUtils } from 'ethers';
import { z } from 'zod';

import {
  type ChainName,
  ChainTechnicalStack,
  type MultiProvider,
  type NormalizedScale,
  TOKEN_HYP_STANDARDS,
  TokenStandard,
  type WarpCoreConfig,
  normalizeScale,
} from '@hyperlane-xyz/sdk';
import { type Address, ProtocolType, assert } from '@hyperlane-xyz/utils';

import { readYamlOrJson } from '../utils/files.js';

const DECIMAL_STRING_REGEX = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const DIGITS_ONLY_REGEX = /^\d+$/;

export const MAX_UINT32_DOMAIN = 0xffffffff;
export const MAX_TIMER_DELAY_MS = 2_147_483_647;
export const DEFAULT_MAX_TRANSFER_ATTEMPTS = 3;

function hasNonZeroDigit(decimalValue: string): boolean {
  for (const ch of decimalValue) {
    if (ch >= '1' && ch <= '9') return true;
  }
  return false;
}

function isValidUint32NumericSelector(value: string): boolean {
  if (!DIGITS_ONLY_REGEX.test(value)) {
    return true;
  }
  const parsed = BigInt(value);
  return parsed >= 0n && parsed <= BigInt(MAX_UINT32_DOMAIN);
}

export const NonNegativeDecimalStringSchema = z
  .string()
  .trim()
  .regex(DECIMAL_STRING_REGEX, 'Expected a non-negative decimal string');

export const PositiveDecimalStringSchema =
  NonNegativeDecimalStringSchema.refine(
    hasNonZeroDigit,
    'Expected a positive decimal string greater than 0',
  );

export const EvmAddressSchema = z
  .string()
  .trim()
  .refine((val) => ethersUtils.isAddress(val), 'Expected a valid EVM address')
  .transform((val) => ethersUtils.getAddress(val));

export const OriginSelectorSchema = z.union([
  z
    .string()
    .trim()
    .min(1)
    .refine(
      isValidUint32NumericSelector,
      `Numeric origin domain ID must be within uint32 range (0..${MAX_UINT32_DOMAIN})`,
    ),
  z.number().int().min(0).max(MAX_UINT32_DOMAIN),
]);

export type OriginSelector = z.infer<typeof OriginSelectorSchema>;

export const RouterScaleConfigSchema = z.union([
  z.number().int().positive(),
  z.object({
    numerator: z.number().int().positive(),
    denominator: z.number().int().positive(),
  }),
]);

export type RouterScaleConfig = z.infer<typeof RouterScaleConfigSchema>;

export const DusterRouterConfigSchema = z.object({
  address: EvmAddressSchema,
  symbol: z.string().trim().min(1).optional(),
  decimals: z.number().int().min(0).max(36).optional(),
  scale: RouterScaleConfigSchema.optional(),
  minTransferAmount: NonNegativeDecimalStringSchema.optional(),
});

export type DusterRouterConfig = z.infer<typeof DusterRouterConfigSchema>;

export const DusterChainConfigSchema = z.object({
  enabled: z.boolean().optional(),
  dustAmount: PositiveDecimalStringSchema.optional(),
  maxRecipientBalance: NonNegativeDecimalStringSchema.optional(),
  minTransferAmount: NonNegativeDecimalStringSchema.optional(),
  minFunderBalance: NonNegativeDecimalStringSchema.optional(),
  allowedOrigins: z.array(OriginSelectorSchema).optional(),
  confirmations: z.number().int().nonnegative().optional(),
  lookbackBlocks: z.number().int().nonnegative().optional(),
  maxBlockRange: z.number().int().positive().optional(),
  maxDustsPerCycle: z.number().int().positive().optional(),
  routers: z
    .array(z.union([EvmAddressSchema, DusterRouterConfigSchema]))
    .optional(),
});

export type DusterChainConfig = z.infer<typeof DusterChainConfigSchema>;

export const DusterConfigFileSchema = z
  .object({
    warpRouteId: z.string().trim().min(1).optional(),
    warpRouteIds: z.array(z.string().trim().min(1)).optional(),
    dustAmount: PositiveDecimalStringSchema.optional(),
    maxRecipientBalance: NonNegativeDecimalStringSchema.default('0'),
    minTransferAmount: NonNegativeDecimalStringSchema.optional(),
    minFunderBalance: NonNegativeDecimalStringSchema.optional(),
    allowedOrigins: z.array(OriginSelectorSchema).optional(),
    pollIntervalMs: z.number().int().positive().default(10_000),
    lookbackBlocks: z.number().int().nonnegative().default(0),
    maxBlockRange: z.number().int().positive().default(2_000),
    confirmations: z.number().int().nonnegative().optional(),
    recipientCooldownMs: z.number().int().nonnegative().default(86_400_000),
    maxDustsPerCycle: z.number().int().positive().default(50),
    maxTransferAttempts: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_MAX_TRANSFER_ATTEMPTS),
    stateFile: z.string().trim().min(1).optional(),
    dryRun: z.boolean().default(false),
    chains: z.record(z.string(), DusterChainConfigSchema).default({}),
  })
  .refine(
    (cfg) => {
      if (cfg.warpRouteId) return true;
      if (cfg.warpRouteIds && cfg.warpRouteIds.length > 0) return true;
      return Object.values(cfg.chains).some(
        (chainCfg) =>
          chainCfg.enabled !== false &&
          Boolean(chainCfg.routers && chainCfg.routers.length > 0),
      );
    },
    {
      message:
        'Duster config must specify warpRouteId, warpRouteIds, or at least one enabled chain with routers',
    },
  );

export type DusterConfigFile = z.infer<typeof DusterConfigFileSchema>;

export const DEFAULT_DUST_AMOUNT = '0.0001';
export const DEFAULT_POLL_INTERVAL_MS = 10_000;
export const DEFAULT_MAX_BLOCK_RANGE = 2_000;
export const DEFAULT_RECIPIENT_COOLDOWN_MS = 86_400_000;
export const DEFAULT_MAX_DUSTS_PER_CYCLE = 50;

export interface MonitoredRouter {
  address: Address;
  symbol: string;
  decimals: number;
  minTransferAmountBaseUnits: bigint;
  scale?: NormalizedScale;
  standard?: TokenStandard;
}

export interface DusterChainTarget {
  chainName: ChainName;
  nativeSymbol: string;
  nativeDecimals: number;
  dustAmountWei: bigint;
  maxRecipientBalanceWei: bigint;
  minFunderBalanceWei: bigint;
  allowedOriginDomains?: ReadonlySet<number>;
  confirmations?: number;
  lookbackBlocks: number;
  maxBlockRange: number;
  maxDustsPerCycle: number;
  routers: MonitoredRouter[];
}

export type DustActionStatus =
  | 'dusted'
  | 'dry-run'
  | 'skipped-balance'
  | 'skipped-cooldown'
  | 'skipped-cap'
  | 'skipped-funder-balance'
  | 'failed'
  | 'failed-terminal';

export interface DustActionRecord {
  chainName: ChainName;
  routerAddress: Address;
  recipient: Address;
  originDomain: number;
  transferAmountBaseUnits: bigint;
  transferTxHash: string;
  blockNumber: number;
  recipientBalanceWei: bigint;
  dustAmountWei: bigint;
  status: DustActionStatus;
  dustTxHash?: string;
  error?: string;
  checkpointError?: string;
  attempt?: number;
}

export interface ChainCycleSummary {
  chainName: ChainName;
  fromBlock: number;
  toBlock: number;
  eventsObserved: number;
  eligibleTransfers: number;
  dustedCount: number;
  dryRunCount: number;
  skippedCount: number;
  failedCount: number;
  terminalFailedCount: number;
  checkpointErrors: string[];
  chainError?: string;
  actions: DustActionRecord[];
}

export interface DustCycleSummary {
  chains: ChainCycleSummary[];
  totalEventsObserved: number;
  totalDusted: number;
  totalDryRun: number;
  totalSkipped: number;
  totalFailed: number;
  totalTerminalFailed: number;
  totalCheckpointErrors: number;
}

export const PendingDustSubmissionSchema = z.object({
  recipient: EvmAddressSchema,
  funder: EvmAddressSchema,
  nonce: z.number().int().nonnegative(),
  valueWei: z.string().regex(DIGITS_ONLY_REGEX),
  blockNumber: z.number().int().nonnegative(),
  submittedHeadBlock: z.number().int().nonnegative(),
  submittedAtMs: z.number().int().nonnegative(),
  txHash: z.string().optional(),
});

export type PendingDustSubmission = z.infer<typeof PendingDustSubmissionSchema>;

export const DusterPersistedStateSchema = z.object({
  lastProcessedBlocks: z
    .record(z.string(), z.number().int().nonnegative())
    .default({}),
  pendingStartBlocks: z
    .record(z.string(), z.number().int().nonnegative())
    .default({}),
  dustedRecipients: z
    .record(z.string(), z.record(z.string(), z.number().int().nonnegative()))
    .default({}),
  completedTransfers: z
    .record(z.string(), z.record(z.string(), z.number().int().nonnegative()))
    .default({}),
  transferFailureCounts: z
    .record(z.string(), z.record(z.string(), z.number().int().nonnegative()))
    .default({}),
  pendingSubmissions: z
    .record(z.string(), z.record(z.string(), PendingDustSubmissionSchema))
    .default({}),
});

export type DusterPersistedState = z.infer<typeof DusterPersistedStateSchema>;

interface RawDusterConfigSnapshot {
  configPath: string;
  raw: unknown;
}

const configSnapshotCache = new WeakMap<object, RawDusterConfigSnapshot>();

export function captureDusterConfigSnapshot(
  carrier: object,
  configPath: string,
): unknown {
  const cached = configSnapshotCache.get(carrier);
  if (cached && cached.configPath === configPath) {
    return cached.raw;
  }
  const raw = readYamlOrJson(configPath);
  configSnapshotCache.set(carrier, { configPath, raw });
  return raw;
}

export function loadDusterConfigFile(
  configPath: string,
  snapshotCarrier?: object,
): DusterConfigFile {
  const raw = snapshotCarrier
    ? captureDusterConfigSnapshot(snapshotCarrier, configPath)
    : readYamlOrJson(configPath);
  const parsed = DusterConfigFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `Invalid warp duster configuration at "${configPath}":\n${z.prettifyError(parsed.error)}`,
    );
  }
  return parsed.data;
}

export function parseUnitsBigInt(amount: string, decimals: number): bigint {
  return ethersUtils.parseUnits(amount, decimals).toBigInt();
}

export function isEligibleEvmWarpRouterStandard(
  standard: TokenStandard,
): boolean {
  if (standard === TokenStandard.EvmHypNative) {
    return false;
  }
  return (
    TOKEN_HYP_STANDARDS.includes(standard) ||
    standard === TokenStandard.EvmHypEverclearCollateral ||
    standard === TokenStandard.EvmHypEverclearEth
  );
}

function parseNumericUint32Domain(
  rawValue: number | string,
  label: string,
): number {
  if (typeof rawValue === 'number') {
    assert(
      Number.isInteger(rawValue) &&
        rawValue >= 0 &&
        rawValue <= MAX_UINT32_DOMAIN,
      `Origin domain "${label}" in warp duster allowedOrigins must be an integer within uint32 range (0..${MAX_UINT32_DOMAIN})`,
    );
    return rawValue;
  }
  const parsed = BigInt(rawValue);
  assert(
    parsed >= 0n && parsed <= BigInt(MAX_UINT32_DOMAIN),
    `Origin domain "${label}" in warp duster allowedOrigins must be within uint32 range (0..${MAX_UINT32_DOMAIN})`,
  );
  return Number(parsed);
}

function resolveOriginDomains(
  multiProvider: MultiProvider,
  selectors: readonly OriginSelector[] | undefined,
): Set<number> | undefined {
  if (!selectors || selectors.length === 0) {
    return undefined;
  }
  const domains = new Set<number>();
  for (const selector of selectors) {
    if (typeof selector === 'number') {
      domains.add(parseNumericUint32Domain(selector, String(selector)));
      continue;
    }
    const trimmed = selector.trim();
    if (DIGITS_ONLY_REGEX.test(trimmed)) {
      domains.add(parseNumericUint32Domain(trimmed, trimmed));
      continue;
    }
    if (/^[+-]?\d+$/.test(trimmed)) {
      throw new Error(
        `Origin domain "${trimmed}" in warp duster allowedOrigins must be within uint32 range (0..${MAX_UINT32_DOMAIN})`,
      );
    }
    const domainId = multiProvider.tryGetDomainId(trimmed);
    assert(
      domainId !== null,
      `Unknown origin chain "${trimmed}" in warp duster allowedOrigins`,
    );
    domains.add(domainId);
  }
  return domains;
}

function isReserveFeeModelSupported(
  technicalStack: ChainTechnicalStack | undefined,
): boolean {
  return (
    technicalStack === undefined ||
    technicalStack === ChainTechnicalStack.Unknown ||
    technicalStack === ChainTechnicalStack.ArbitrumNitro ||
    technicalStack === ChainTechnicalStack.OpStack
  );
}

interface RawMonitoredRouterInfo {
  address: Address;
  symbol: string;
  decimals?: number;
  scale?: NormalizedScale;
  standard?: TokenStandard;
  routerMinTransfer?: string;
}

function collectRawRoutersByChain(params: {
  multiProvider: MultiProvider;
  warpCoreConfigs: readonly WarpCoreConfig[];
  configFile?: DusterConfigFile;
  chainsFilter?: readonly ChainName[];
}): Map<ChainName, Map<string, RawMonitoredRouterInfo>> {
  const { multiProvider, warpCoreConfigs, configFile, chainsFilter } = params;

  const explicitChainsSet =
    chainsFilter && chainsFilter.length > 0 ? new Set(chainsFilter) : undefined;

  if (explicitChainsSet) {
    for (const chain of explicitChainsSet) {
      const protocol = multiProvider.getProtocol(chain);
      assert(
        protocol === ProtocolType.Ethereum,
        `Chain "${chain}" uses protocol "${protocol}" — \`hyperlane warp duster\` currently supports EVM chains only`,
      );
    }
  }

  const rawRoutersByChain = new Map<
    ChainName,
    Map<string, RawMonitoredRouterInfo>
  >();

  const ensureRouterMap = (chainName: ChainName) => {
    let existing = rawRoutersByChain.get(chainName);
    if (!existing) {
      existing = new Map();
      rawRoutersByChain.set(chainName, existing);
    }
    return existing;
  };

  for (const warpCoreConfig of warpCoreConfigs) {
    for (const token of warpCoreConfig.tokens) {
      const protocol = multiProvider.tryGetProtocol(token.chainName);
      if (protocol !== ProtocolType.Ethereum) {
        continue;
      }
      if (explicitChainsSet && !explicitChainsSet.has(token.chainName)) {
        continue;
      }
      if (!isEligibleEvmWarpRouterStandard(token.standard)) {
        continue;
      }
      if (
        !token.addressOrDenom ||
        !ethersUtils.isAddress(token.addressOrDenom)
      ) {
        continue;
      }
      const checksumAddress = ethersUtils.getAddress(token.addressOrDenom);
      const chainRouters = ensureRouterMap(token.chainName);
      const lower = checksumAddress.toLowerCase();
      if (!chainRouters.has(lower)) {
        chainRouters.set(lower, {
          address: checksumAddress,
          symbol: token.symbol,
          decimals: token.decimals,
          scale:
            token.scale !== undefined ? normalizeScale(token.scale) : undefined,
          standard: token.standard,
        });
      }
    }
  }

  if (configFile) {
    for (const [chainName, chainCfg] of Object.entries(configFile.chains)) {
      if (chainCfg.enabled === false) {
        rawRoutersByChain.delete(chainName);
        continue;
      }
      if (explicitChainsSet && !explicitChainsSet.has(chainName)) {
        continue;
      }
      if (!chainCfg.routers || chainCfg.routers.length === 0) {
        continue;
      }
      const protocol = multiProvider.getProtocol(chainName);
      assert(
        protocol === ProtocolType.Ethereum,
        `Configured chain "${chainName}" uses protocol "${protocol}" — \`hyperlane warp duster\` currently supports EVM chains only`,
      );
      const chainRouters = ensureRouterMap(chainName);
      for (const routerEntry of chainCfg.routers) {
        if (typeof routerEntry === 'string') {
          const checksumAddress = ethersUtils.getAddress(routerEntry);
          const lower = checksumAddress.toLowerCase();
          if (!chainRouters.has(lower)) {
            chainRouters.set(lower, {
              address: checksumAddress,
              symbol: 'WARP',
            });
          }
        } else {
          const lower = routerEntry.address.toLowerCase();
          const existing = chainRouters.get(lower);
          chainRouters.set(lower, {
            address: routerEntry.address,
            symbol: routerEntry.symbol ?? existing?.symbol ?? 'WARP',
            decimals: routerEntry.decimals ?? existing?.decimals,
            scale:
              routerEntry.scale !== undefined
                ? normalizeScale(routerEntry.scale)
                : existing?.scale,
            standard: existing?.standard,
            routerMinTransfer:
              routerEntry.minTransferAmount ?? existing?.routerMinTransfer,
          });
        }
      }
    }
  }

  return rawRoutersByChain;
}

export function resolveEligibleDusterChains(params: {
  multiProvider: MultiProvider;
  warpCoreConfigs?: readonly WarpCoreConfig[];
  configFile?: DusterConfigFile;
  chainsFilter?: readonly ChainName[];
}): ChainName[] {
  const rawRoutersByChain = collectRawRoutersByChain({
    multiProvider: params.multiProvider,
    warpCoreConfigs: params.warpCoreConfigs ?? [],
    configFile: params.configFile,
    chainsFilter: params.chainsFilter,
  });

  const eligibleChains = new Set<ChainName>();
  for (const [chainName, routers] of rawRoutersByChain.entries()) {
    if (
      routers.size > 0 &&
      params.configFile?.chains[chainName]?.enabled !== false
    ) {
      eligibleChains.add(chainName);
    }
  }

  if (params.chainsFilter && params.chainsFilter.length > 0) {
    return params.chainsFilter.filter((chain) => eligibleChains.has(chain));
  }

  return Array.from(eligibleChains);
}

export interface BuildDusterTargetsParams {
  multiProvider: MultiProvider;
  warpCoreConfigs?: readonly WarpCoreConfig[];
  configFile?: DusterConfigFile;
  chainsFilter?: readonly ChainName[];
  originsFilter?: readonly OriginSelector[];
  dustAmount?: string;
  maxRecipientBalance?: string;
  minTransferAmount?: string;
  minFunderBalance?: string;
  confirmations?: number;
  lookbackBlocks?: number;
  maxBlockRange?: number;
  maxDustsPerCycle?: number;
}

export function buildDusterChainTargets(
  params: BuildDusterTargetsParams,
): DusterChainTarget[] {
  const {
    multiProvider,
    warpCoreConfigs = [],
    configFile,
    chainsFilter,
    originsFilter,
  } = params;

  const rawRoutersByChain = collectRawRoutersByChain({
    multiProvider,
    warpCoreConfigs,
    configFile,
    chainsFilter,
  });

  const targets: DusterChainTarget[] = [];

  for (const [chainName, chainRouters] of rawRoutersByChain.entries()) {
    if (chainRouters.size === 0) {
      continue;
    }
    const chainCfg = configFile?.chains[chainName];
    if (chainCfg?.enabled === false) {
      continue;
    }

    const metadata = multiProvider.getChainMetadata(chainName);
    const nativeSymbol = metadata.nativeToken?.symbol ?? 'ETH';
    const nativeDecimals = metadata.nativeToken?.decimals ?? 18;

    const resolvedDustAmount =
      params.dustAmount ??
      chainCfg?.dustAmount ??
      configFile?.dustAmount ??
      DEFAULT_DUST_AMOUNT;
    const parsedDustAmount =
      PositiveDecimalStringSchema.parse(resolvedDustAmount);

    const resolvedMaxRecipientBalance =
      params.maxRecipientBalance ??
      chainCfg?.maxRecipientBalance ??
      configFile?.maxRecipientBalance ??
      '0';
    const parsedMaxRecipientBalance = NonNegativeDecimalStringSchema.parse(
      resolvedMaxRecipientBalance,
    );

    const resolvedMinFunderBalance =
      params.minFunderBalance ??
      chainCfg?.minFunderBalance ??
      configFile?.minFunderBalance ??
      '0';
    const parsedMinFunderBalance = NonNegativeDecimalStringSchema.parse(
      resolvedMinFunderBalance,
    );

    const chainMinTransfer =
      params.minTransferAmount ??
      chainCfg?.minTransferAmount ??
      configFile?.minTransferAmount;
    const parsedChainMinTransfer =
      chainMinTransfer !== undefined
        ? NonNegativeDecimalStringSchema.parse(chainMinTransfer)
        : undefined;

    const dustAmountWei = parseUnitsBigInt(parsedDustAmount, nativeDecimals);
    assert(
      dustAmountWei > 0n,
      `Dust amount "${parsedDustAmount}" rounds down to 0 base units on ${chainName} (${nativeDecimals} decimals)`,
    );

    const maxRecipientBalanceWei = parseUnitsBigInt(
      parsedMaxRecipientBalance,
      nativeDecimals,
    );
    const minFunderBalanceWei = parseUnitsBigInt(
      parsedMinFunderBalance,
      nativeDecimals,
    );
    if (minFunderBalanceWei > 0n) {
      assert(
        isReserveFeeModelSupported(metadata.technicalStack),
        `minFunderBalance reserve guarantee is not supported on chain "${chainName}" with technicalStack "${metadata.technicalStack}" because additional non-execution fees are not bounded`,
      );
    }

    const originSelectors =
      originsFilter && originsFilter.length > 0
        ? originsFilter
        : (chainCfg?.allowedOrigins ?? configFile?.allowedOrigins);

    const allowedOriginDomains = resolveOriginDomains(
      multiProvider,
      originSelectors,
    );

    const routers: MonitoredRouter[] = [];
    for (const routerInfo of chainRouters.values()) {
      const rawEffectiveMinTransfer =
        params.minTransferAmount ??
        routerInfo.routerMinTransfer ??
        parsedChainMinTransfer;
      const parsedEffectiveMinTransfer =
        rawEffectiveMinTransfer !== undefined
          ? NonNegativeDecimalStringSchema.parse(rawEffectiveMinTransfer)
          : undefined;
      const hasNonZeroMinTransfer =
        parsedEffectiveMinTransfer !== undefined &&
        hasNonZeroDigit(parsedEffectiveMinTransfer);
      if (hasNonZeroMinTransfer) {
        assert(
          routerInfo.decimals !== undefined,
          `Router ${routerInfo.address} on chain "${chainName}" requires explicit \`decimals\` in config when a nonzero minTransferAmount ("${parsedEffectiveMinTransfer}") is configured without a matching Warp Route token entry`,
        );
      }
      const resolvedDecimals = routerInfo.decimals ?? 18;
      const minTransferAmountBaseUnits =
        hasNonZeroMinTransfer && parsedEffectiveMinTransfer !== undefined
          ? parseUnitsBigInt(parsedEffectiveMinTransfer, resolvedDecimals)
          : 0n;
      routers.push({
        address: routerInfo.address,
        symbol: routerInfo.symbol,
        decimals: resolvedDecimals,
        minTransferAmountBaseUnits,
        scale: routerInfo.scale,
        standard: routerInfo.standard,
      });
    }

    targets.push({
      chainName,
      nativeSymbol,
      nativeDecimals,
      dustAmountWei,
      maxRecipientBalanceWei,
      minFunderBalanceWei,
      allowedOriginDomains,
      confirmations:
        params.confirmations ??
        chainCfg?.confirmations ??
        configFile?.confirmations,
      lookbackBlocks:
        params.lookbackBlocks ??
        chainCfg?.lookbackBlocks ??
        configFile?.lookbackBlocks ??
        0,
      maxBlockRange:
        params.maxBlockRange ??
        chainCfg?.maxBlockRange ??
        configFile?.maxBlockRange ??
        DEFAULT_MAX_BLOCK_RANGE,
      maxDustsPerCycle:
        params.maxDustsPerCycle ??
        chainCfg?.maxDustsPerCycle ??
        configFile?.maxDustsPerCycle ??
        DEFAULT_MAX_DUSTS_PER_CYCLE,
      routers,
    });
  }

  assert(
    targets.length > 0,
    'No eligible non-native EVM warp routers found to monitor for recipient dusting',
  );

  return targets;
}
