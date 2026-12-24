import { createHash } from 'node:crypto';

import { formatNativeUnits } from './codec.js';
import { type WarpDustAction, type WarpDustChainPolicy } from './types.js';

export interface WarpDustFileChainConfig {
  dustAmount?: string;
  maxRecipientBalance?: string;
  topUp?: boolean;
  minTransferAmount?: string;
  allowedOrigins?: number[];
  minSenderReserve?: string;
  maxBlockRange?: number;
  confirmations?: number;
  lookbackBlocks?: number;
}

export interface WarpDustFileConfig {
  cooldownSec?: number;
  maxDustsPerRecipient?: number;
  includeNativeRoutes?: boolean;
  chains?: Record<string, WarpDustFileChainConfig>;
}

/**
 * Derives a deterministic default checkpoint filename scoped to the resolved monitored route
 * so separate warp routes sharing the same local registry never collide on block cursors.
 */
export function resolveDefaultDusterCachePath(
  baseDir: string,
  policies: Record<string, Pick<WarpDustChainPolicy, 'routers'>>,
  warpRouteId?: string,
): string {
  const signature = Object.keys(policies)
    .sort()
    .map((chain) => {
      const routers = [
        ...new Set(policies[chain]!.routers.map((r) => r.toLowerCase())),
      ].sort();
      return `${chain}:${routers.join(',')}`;
    })
    .join('|');
  const digest = createHash('sha256')
    .update(signature)
    .digest('hex')
    .slice(0, 12);
  const slug = warpRouteId
    ? `${warpRouteId.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '')}-`
    : '';
  return `${baseDir}/warp-duster-cache-${slug}${digest}.json`;
}

export interface FormattedDustLogEntry {
  level: 'green' | 'blue' | 'warn';
  message: string;
}

export function formatDustActionMessages(
  actions: WarpDustAction[],
  decimalsByChain: Record<string, number>,
): FormattedDustLogEntry[] {
  const entries: FormattedDustLogEntry[] = [];
  for (const action of actions) {
    const decimals = decimalsByChain[action.chain] ?? 18;
    if (action.reason === 'dusted') {
      entries.push({
        level: 'green',
        message: `[${action.chain}] Dusted ${action.recipient} with ${formatNativeUnits(action.dustSentWei, decimals)} native gas (tx: ${action.dustTxHash}, warpTx: ${action.sourceTxHash})`,
      });
    } else if (action.reason === 'dry-run') {
      entries.push({
        level: 'blue',
        message: `[${action.chain}] [DRY-RUN] Would dust ${action.recipient} with ${formatNativeUnits(action.dustSentWei, decimals)} native gas (balance: ${formatNativeUnits(action.recipientBalanceWei, decimals)}, warpTx: ${action.sourceTxHash})`,
      });
    } else if (action.reason === 'insufficient-sender-balance') {
      const planned = action.plannedDustWei ?? action.dustSentWei;
      entries.push({
        level: 'warn',
        message: `[${action.chain}] Insufficient duster wallet balance to send ${formatNativeUnits(planned, decimals)} to ${action.recipient}`,
      });
    }
  }
  return entries;
}

function assertValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Invalid warp duster config: ${message}`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const TOP_LEVEL_KEYS = new Set([
  'cooldownSec',
  'maxDustsPerRecipient',
  'includeNativeRoutes',
  'chains',
]);
const CHAIN_CONFIG_KEYS = new Set([
  'dustAmount',
  'maxRecipientBalance',
  'topUp',
  'minTransferAmount',
  'allowedOrigins',
  'minSenderReserve',
  'maxBlockRange',
  'confirmations',
  'lookbackBlocks',
]);

export function parseWarpDustFileConfig(raw: unknown): WarpDustFileConfig {
  assertValid(isPlainRecord(raw), 'root value must be a YAML/JSON object');
  for (const key of Object.keys(raw)) {
    assertValid(TOP_LEVEL_KEYS.has(key), `unknown top-level key "${key}"`);
  }
  if (raw.cooldownSec !== undefined) {
    assertValid(
      typeof raw.cooldownSec === 'number' &&
        Number.isFinite(raw.cooldownSec) &&
        raw.cooldownSec >= 0,
      'cooldownSec must be a non-negative number',
    );
  }
  if (raw.maxDustsPerRecipient !== undefined) {
    assertValid(
      typeof raw.maxDustsPerRecipient === 'number' &&
        Number.isInteger(raw.maxDustsPerRecipient) &&
        raw.maxDustsPerRecipient >= 0,
      'maxDustsPerRecipient must be a non-negative integer',
    );
  }
  if (raw.includeNativeRoutes !== undefined) {
    assertValid(
      typeof raw.includeNativeRoutes === 'boolean',
      'includeNativeRoutes must be a boolean',
    );
  }
  if (raw.chains !== undefined) {
    assertValid(isPlainRecord(raw.chains), 'chains must be an object map');
    for (const [chain, cfg] of Object.entries(raw.chains)) {
      validateChainConfig(chain, cfg);
    }
  }
  return raw as WarpDustFileConfig;
}

function validateChainConfig(chain: string, cfg: unknown): void {
  assertValid(isPlainRecord(cfg), `chains.${chain} must be an object`);
  for (const key of Object.keys(cfg)) {
    assertValid(
      CHAIN_CONFIG_KEYS.has(key),
      `unknown key "chains.${chain}.${key}"`,
    );
  }
  for (const strKey of [
    'dustAmount',
    'maxRecipientBalance',
    'minTransferAmount',
    'minSenderReserve',
  ] as const) {
    if (cfg[strKey] !== undefined) {
      assertValid(
        typeof cfg[strKey] === 'string' && cfg[strKey].trim().length > 0,
        `chains.${chain}.${strKey} must be a non-empty string`,
      );
    }
  }
  if (cfg.minTransferAmount !== undefined) {
    assertValid(
      /^\d+$/.test((cfg.minTransferAmount as string).trim()),
      `chains.${chain}.minTransferAmount must be a non-negative integer string`,
    );
  }
  if (cfg.topUp !== undefined) {
    assertValid(
      typeof cfg.topUp === 'boolean',
      `chains.${chain}.topUp must be a boolean`,
    );
  }
  if (cfg.allowedOrigins !== undefined) {
    assertValid(
      Array.isArray(cfg.allowedOrigins) &&
        cfg.allowedOrigins.every(
          (id) =>
            typeof id === 'number' &&
            Number.isInteger(id) &&
            id >= 0 &&
            id <= 0xffffffff,
        ),
      `chains.${chain}.allowedOrigins must be an array of uint32 domain IDs`,
    );
  }
  if (cfg.maxBlockRange !== undefined) {
    assertValid(
      typeof cfg.maxBlockRange === 'number' &&
        Number.isInteger(cfg.maxBlockRange) &&
        cfg.maxBlockRange >= 1,
      `chains.${chain}.maxBlockRange must be a positive integer`,
    );
  }
  for (const intKey of ['confirmations', 'lookbackBlocks'] as const) {
    if (cfg[intKey] !== undefined) {
      assertValid(
        typeof cfg[intKey] === 'number' &&
          Number.isInteger(cfg[intKey]) &&
          cfg[intKey] >= 0,
        `chains.${chain}.${intKey} must be a non-negative integer`,
      );
    }
  }
}

export interface DusterPollLoopOptions {
  intervalMs: number;
  once: boolean;
  dryRun: boolean;
  pollTick: () => Promise<void>;
  saveCache: () => void;
  onError: (error: unknown) => void;
  registerSignals?: (onStop: () => void) => () => void;
}

export async function runDusterPollLoop(
  opts: DusterPollLoopOptions,
): Promise<void> {
  const persistIfLive = () => {
    if (!opts.dryRun) opts.saveCache();
  };

  await opts.pollTick();
  persistIfLive();
  if (opts.once) return;

  const registerSignals =
    opts.registerSignals ??
    ((onStop: () => void) => {
      process.once('SIGINT', onStop);
      process.once('SIGTERM', onStop);
      return () => {
        process.removeListener('SIGINT', onStop);
        process.removeListener('SIGTERM', onStop);
      };
    });

  await new Promise<void>((resolve) => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activePoll: Promise<void> | undefined;

    const scheduleNext = () => {
      if (stopped) return;
      timer = setTimeout(runIteration, opts.intervalMs);
    };

    const runIteration = () => {
      timer = undefined;
      if (stopped) return;
      activePoll = (async () => {
        try {
          await opts.pollTick();
          persistIfLive();
        } catch (err) {
          opts.onError(err);
        }
      })();
      void activePoll.then(() => {
        activePoll = undefined;
        if (!stopped) scheduleNext();
      });
    };

    const cleanupSignals = registerSignals(() => {
      if (stopped) return;
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      cleanupSignals();
      void (activePoll ?? Promise.resolve()).then(() => {
        persistIfLive();
        resolve();
      });
    });

    scheduleNext();
  });
}
