import { Address } from '@hyperlane-xyz/utils';

export interface DeployedAggregationMember<C> {
  address: Address;
  config: C;
}

export interface TargetAggregationMember<C, T> {
  config: C;
  target: T;
}

export interface AggregationMemberPair<T> {
  address: Address;
  targetConfig: T;
}

/**
 * Pairs the deployed members of an aggregation with the members of its target.
 * Members with equal configs are paired first, then the single remaining
 * deployed and target member of each key. Returns null when the remaining
 * members of a key cannot be paired one to one. Pairs are in deployed order.
 */
export function pairAggregationMembers<C, T>({
  current,
  targets,
  keyOf,
  equals,
}: {
  current: ReadonlyArray<DeployedAggregationMember<C>>;
  targets: ReadonlyArray<TargetAggregationMember<C, T>>;
  keyOf: (config: C) => string;
  equals: (a: C, b: C) => boolean;
}): AggregationMemberPair<T>[] | null {
  if (current.length !== targets.length) return null;

  const pairedTargetIndexByCurrentIndex = new Map<number, number>();
  const pairedTargetIndexes = new Set<number>();

  for (const [targetIndex, { config }] of targets.entries()) {
    const currentIndex = current.findIndex(
      (member, index) =>
        !pairedTargetIndexByCurrentIndex.has(index) &&
        equals(member.config, config),
    );
    if (currentIndex === -1) continue;
    pairedTargetIndexByCurrentIndex.set(currentIndex, targetIndex);
    pairedTargetIndexes.add(targetIndex);
  }

  const leftoverTargetIndexesByKey = new Map<string, number[]>();
  for (const [targetIndex, { config }] of targets.entries()) {
    if (pairedTargetIndexes.has(targetIndex)) continue;
    const key = keyOf(config);
    leftoverTargetIndexesByKey.set(key, [
      ...(leftoverTargetIndexesByKey.get(key) ?? []),
      targetIndex,
    ]);
  }

  const leftoverCurrentIndexesByKey = new Map<string, number[]>();
  for (const [currentIndex, { config }] of current.entries()) {
    if (pairedTargetIndexByCurrentIndex.has(currentIndex)) continue;
    const key = keyOf(config);
    leftoverCurrentIndexesByKey.set(key, [
      ...(leftoverCurrentIndexesByKey.get(key) ?? []),
      currentIndex,
    ]);
  }

  for (const [key, currentIndexes] of leftoverCurrentIndexesByKey) {
    const targetIndexes = leftoverTargetIndexesByKey.get(key) ?? [];
    if (currentIndexes.length !== 1 || targetIndexes.length !== 1) return null;
    const [currentIndex] = currentIndexes;
    const [targetIndex] = targetIndexes;
    pairedTargetIndexByCurrentIndex.set(currentIndex, targetIndex);
  }

  const pairs: AggregationMemberPair<T>[] = [];
  for (const [currentIndex, { address }] of current.entries()) {
    const targetIndex = pairedTargetIndexByCurrentIndex.get(currentIndex);
    if (targetIndex === undefined) return null;
    pairs.push({ address, targetConfig: targets[targetIndex].target });
  }
  return pairs;
}
