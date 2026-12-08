import { Logger } from 'pino';

import {
  DomainRoutingHook,
  FallbackDomainRoutingHook,
} from '@hyperlane-xyz/core';
import { Address, addBufferToGasLimit, eqAddress } from '@hyperlane-xyz/utils';

import { submitBatched } from '../deploy/utils.js';
import { ChainTechnicalStack } from '../metadata/chainMetadataTypes.js';
import { MultiProvider } from '../providers/MultiProvider.js';
import { ChainName } from '../types.js';

import {
  AggregationHookConfig,
  DelayedFlowRouterHookConfig,
  DerivedHookConfig,
  HookConfig,
  HookType,
  IgpVersion,
  LayerZeroV2HookConfig,
  NetFlowRateLimitedHookConfig,
  WormholeHookConfig,
} from './types.js';

function merkleTreeReference(hook: HookConfig): Address | undefined {
  if (typeof hook === 'string') return hook;
  return hook.type === HookType.MERKLE_TREE ? hook.address : undefined;
}

// Preserve explicitly pinned tree identities before normalization strips addresses.
export function pinAmountRoutingMerkleTrees(
  current: HookConfig | undefined,
  target: HookConfig | undefined,
): void {
  if (typeof target !== 'object' || target.type !== HookType.AMOUNT_ROUTING)
    return;
  for (const key of ['lowerHook', 'upperHook'] as const) {
    const pinned = merkleTreeReference(target[key]);
    if (!pinned) continue;
    target[key] = pinned;
    if (
      typeof current === 'object' &&
      current.type === HookType.AMOUNT_ROUTING
    ) {
      current[key] = merkleTreeReference(current[key]) ?? current[key];
    }
  }
}

/**
 * Strips the PREDICATE sub-hook from an aggregation hook config.
 * If the aggregation contains exactly one non-predicate hook, unwraps it.
 * Returns the hook unchanged if no predicate is found or multiple remain.
 */
export function stripPredicateSubHook(
  hook: DerivedHookConfig | string,
): DerivedHookConfig | string {
  if (typeof hook === 'string' || hook.type !== HookType.AGGREGATION)
    return hook;

  const agg = hook as AggregationHookConfig;
  const remaining = agg.hooks.filter(
    (h) =>
      typeof h === 'string' ||
      (h as DerivedHookConfig).type !== HookType.PREDICATE,
  );

  if (remaining.length === agg.hooks.length) return hook; // no predicate found
  if (remaining.length === 1) return remaining[0] as DerivedHookConfig | string;
  // Multiple non-predicate hooks remain — can't construct without on-chain address
  return hook;
}

function hookTreeContains(
  hook: HookConfig | undefined,
  predicate: (hook: Exclude<HookConfig, string>) => boolean,
): boolean {
  if (!hook || typeof hook === 'string') return false;
  if (predicate(hook)) return true;
  if (hook.type === HookType.AGGREGATION) {
    return hook.hooks.some((child) => hookTreeContains(child, predicate));
  }
  if (hook.type === HookType.ROUTING) {
    return Object.values(hook.domains).some((child) =>
      hookTreeContains(child, predicate),
    );
  }
  if (hook.type === HookType.FALLBACK_ROUTING) {
    return (
      Object.values(hook.domains).some((child) =>
        hookTreeContains(child, predicate),
      ) || hookTreeContains(hook.fallback, predicate)
    );
  }
  if (hook.type === HookType.AMOUNT_ROUTING) {
    return (
      hookTreeContains(hook.lowerHook, predicate) ||
      hookTreeContains(hook.upperHook, predicate)
    );
  }
  if (hook.type === HookType.ARB_L2_TO_L1) {
    return hookTreeContains(hook.childHook, predicate);
  }
  return false;
}

export function hookTreeContainsRateLimited(
  hook: HookConfig | undefined,
): boolean {
  return hookTreeContains(hook, (node) => node.type === HookType.RATE_LIMITED);
}

export function hookTreeContainsLegacyIgp(
  hook: HookConfig | undefined,
): boolean {
  return hookTreeContains(
    hook,
    (node) =>
      node.type === HookType.INTERCHAIN_GAS_PAYMASTER &&
      node.igpVersion === IgpVersion.Legacy,
  );
}

/**
 * The hook-surface view of a warp-route hybrid hook/ISM. One contract instance
 * is installed as BOTH the router's hook and its ISM, so the same node is
 * declared on both surfaces; the ISM-surface counterpart lives in
 * ../ism/types.js and shares these `type` strings.
 */
export type HybridHookNodeConfig =
  | NetFlowRateLimitedHookConfig
  | DelayedFlowRouterHookConfig;

/**
 * A combined hook/ISM leaf. These leaves are deployed once and installed on
 * both router surfaces; generic EVM module reconciliation must treat them as
 * opaque addresses instead of trying to deploy a second hook instance.
 *
 * This is intentionally broader than `HybridHookNodeConfig`: the latter is
 * the warp-router flow-control subset consumed by `warpHybridPlan`.
 */
export type CombinedHookIsmHookConfig =
  | HybridHookNodeConfig
  | WormholeHookConfig
  | LayerZeroV2HookConfig;

export function isHybridHookNode(
  hook: HookConfig | undefined,
): hook is HybridHookNodeConfig {
  return (
    !!hook &&
    typeof hook === 'object' &&
    (hook.type === HookType.NET_FLOW_RATE_LIMITED ||
      hook.type === HookType.DELAYED_FLOW_ROUTER)
  );
}

export function isCombinedHookIsmHookNode(
  hook: HookConfig | undefined,
): hook is CombinedHookIsmHookConfig {
  return (
    isHybridHookNode(hook) ||
    (!!hook &&
      typeof hook === 'object' &&
      (hook.type === HookType.WORMHOLE || hook.type === HookType.LAYER_ZERO_V2))
  );
}

/**
 * Rebuilds a hook tree, applying `mapNode` to every hybrid hook/ISM node and
 * leaving every other node identical. The traversal covers the same containers
 * as `hookTreeContains`, so the two agree on what "in the tree" means.
 */
export function mapHybridHookNodes(
  hook: HookConfig,
  mapNode: (node: HybridHookNodeConfig) => HookConfig,
): HookConfig {
  return mapHookTreeNodes(hook, isHybridHookNode, mapNode);
}

/**
 * Rebuilds a hook tree, mapping every node accepted by `predicate`.
 * Matching nodes are treated as leaves and their children are not traversed.
 */
export function mapHookTreeNodes<T extends HookConfig>(
  hook: HookConfig,
  predicate: (hook: HookConfig | undefined) => hook is T,
  mapNode: (node: T) => HookConfig,
): HookConfig {
  if (typeof hook === 'string') return hook;
  if (predicate(hook)) return mapNode(hook);

  switch (hook.type) {
    case HookType.AGGREGATION:
      return {
        ...hook,
        hooks: hook.hooks.map((child) =>
          mapHookTreeNodes(child, predicate, mapNode),
        ),
      };
    case HookType.ROUTING:
      return {
        ...hook,
        domains: Object.fromEntries(
          Object.entries(hook.domains).map(([domain, child]) => [
            domain,
            mapHookTreeNodes(child, predicate, mapNode),
          ]),
        ),
      };
    case HookType.FALLBACK_ROUTING:
      return {
        ...hook,
        domains: Object.fromEntries(
          Object.entries(hook.domains).map(([domain, child]) => [
            domain,
            mapHookTreeNodes(child, predicate, mapNode),
          ]),
        ),
        fallback: mapHookTreeNodes(hook.fallback, predicate, mapNode),
      };
    case HookType.AMOUNT_ROUTING:
      return {
        ...hook,
        lowerHook: mapHookTreeNodes(hook.lowerHook, predicate, mapNode),
        upperHook: mapHookTreeNodes(hook.upperHook, predicate, mapNode),
      };
    case HookType.ARB_L2_TO_L1:
      return {
        ...hook,
        childHook: mapHookTreeNodes(hook.childHook, predicate, mapNode),
      };
    default:
      return hook;
  }
}

/** Collects matching hook-tree leaves. */
export function collectHookTreeNodes<T extends HookConfig>(
  hook: HookConfig | undefined,
  predicate: (hook: HookConfig | undefined) => hook is T,
): T[] {
  if (!hook) return [];
  const collected: T[] = [];
  mapHookTreeNodes(hook, predicate, (node) => {
    collected.push(node);
    return node;
  });
  return collected;
}

/** Every hybrid hook/ISM node declared anywhere in a hook tree. */
export function collectHybridHookNodes(
  hook: HookConfig | undefined,
): HybridHookNodeConfig[] {
  return collectHookTreeNodes(hook, isHybridHookNode);
}

export function hookTreeContainsHybridHookIsm(
  hook: HookConfig | undefined,
): boolean {
  return collectHybridHookNodes(hook).length > 0;
}

/**
 * Replaces every hybrid hook/ISM node in a hook tree with the address of the
 * deployed instance, so the remaining parent tree can be handed to
 * EvmHookModule — which deploys parents but rejects the hybrid types, whose
 * single instance is deployed once and shared with the ISM surface.
 */
export function resolveHybridHookNodesToAddress(
  hook: HookConfig,
  address: Address,
): HookConfig {
  return mapHybridHookNodes(hook, () => address);
}

/** Replaces any combined hook/ISM leaf with its shared deployed address. */
export function resolveCombinedHookIsmNodesToAddress(
  hook: HookConfig,
  address: Address,
): HookConfig {
  return mapCombinedHookIsmNodes(hook, () => address);
}

export function collapseMatchingCombinedHookIsmNodes(
  hook: HookConfig,
  address: Address,
): HookConfig {
  return mapCombinedHookIsmNodes(hook, (node) => {
    const derivedAddress =
      'address' in node && typeof node.address === 'string'
        ? node.address
        : undefined;
    return derivedAddress && eqAddress(derivedAddress, address)
      ? address
      : node;
  });
}

function mapCombinedHookIsmNodes(
  hook: HookConfig,
  mapNode: (node: CombinedHookIsmHookConfig) => HookConfig,
): HookConfig {
  return mapHookTreeNodes(hook, isCombinedHookIsmHookNode, mapNode);
}

/** ISM-side counterpart: collapse only an already-installed matching leaf. */
export function collapseMatchingHybridHookNodes(
  hook: HookConfig,
  address: Address,
): HookConfig {
  return mapHybridHookNodes(hook, (node) => {
    const derivedAddress =
      'address' in node && typeof node.address === 'string'
        ? node.address
        : undefined;
    return derivedAddress && eqAddress(derivedAddress, address)
      ? address
      : node;
  });
}

/**
 * Sends `configs` to `routingHook.setHooks` in sequential transactions sized
 * per `chain`. See `submitBatched` for the partial-failure semantics.
 */
export async function submitRoutingHookConfigs({
  multiProvider,
  chain,
  routingHook,
  configs,
  logger,
  label,
}: {
  multiProvider: MultiProvider;
  chain: ChainName;
  routingHook: DomainRoutingHook | FallbackDomainRoutingHook;
  configs: DomainRoutingHook.HookConfigStruct[];
  logger: Logger;
  label: string;
}): Promise<void> {
  const overrides = multiProvider.getTransactionOverrides(chain);
  await submitBatched(
    chain,
    configs,
    async (batch) => {
      const estimatedGas = await routingHook.estimateGas.setHooks(batch);
      await multiProvider.handleTx(
        chain,
        routingHook.setHooks(batch, {
          gasLimit: addBufferToGasLimit(estimatedGas),
          ...overrides,
        }),
      );
    },
    logger,
    label,
  );
}

export const isHookCompatible = ({
  hookType,
  chainTechnicalStack,
}: {
  hookType: HookType;
  chainTechnicalStack?: ChainTechnicalStack;
}): boolean =>
  !(
    hookType === HookType.AGGREGATION &&
    chainTechnicalStack === ChainTechnicalStack.ZkSync
  );
