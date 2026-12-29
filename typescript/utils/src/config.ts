import { WithAddress } from './types.js';

/**
 * Utilities for normalizing and comparing configuration objects.
 * Used across ISM, Hook, and other Hyperlane configurations.
 */

/**
 * Recursively normalizes a config object for comparison by:
 * - Removing address and ownerOverrides fields (deployment-specific)
 * - Lowercasing all string values (except 'type' fields)
 * - Sorting specific arrays (validators, blacklistedIds, modules, hooks)
 *
 * @param obj - Configuration object to normalize
 * @returns Normalized configuration object
 */
export function normalizeConfig(obj: WithAddress<any>): any {
  return sortArraysInConfig(lowerCaseConfig(obj));
}

/**
 * Recursively lowercases string values in a config object while:
 * - Removing 'address' and 'ownerOverrides' properties
 * - Preserving 'type' property values as-is
 *
 * @param obj - Object to process
 * @returns Processed object with lowercase strings
 */
function lowerCaseConfig(obj: any): any {
  if (Array.isArray(obj)) {
    return obj.map(normalizeConfig);
  } else if (obj !== null && typeof obj === 'object') {
    const newObj: any = {};
    for (const key in obj) {
      if (key !== 'address' && key !== 'ownerOverrides') {
        newObj[key] = key === 'type' ? obj[key] : normalizeConfig(obj[key]);
      }
    }
    return newObj;
  } else if (typeof obj === 'string') {
    return obj.toLowerCase();
  }

  return obj;
}

/**
 * Serializes a config value so that values that are deep-equal (lodash
 * `isEqual`) always produce the same key: object keys are sorted, keys with an
 * undefined value are kept, and each primitive type has its own encoding.
 *
 * @param value - Config value to serialize
 * @returns Canonical key of the value
 */
export function canonicalConfigKey(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalConfigKey).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(
        ([key, entry]) => `${JSON.stringify(key)}:${canonicalConfigKey(entry)}`,
      );
    return `{${entries.join(',')}}`;
  }
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'number':
      return `n:${String(value)}`;
    case 'bigint':
      return `b:${value.toString()}`;
    default:
      return String(value);
  }
}

function configMemberTypeKey(member: unknown): string {
  if (member !== null && typeof member === 'object') {
    return 'type' in member ? String(member.type) : '';
  }
  return String(member);
}

function compareConfigMembers(a: unknown, b: unknown): number {
  const aKey = configMemberTypeKey(a);
  const bKey = configMemberTypeKey(b);
  if (aKey !== bKey) return aKey < bKey ? -1 : 1;

  const aContent = canonicalConfigKey(a);
  const bContent = canonicalConfigKey(b);
  if (aContent === bContent) return 0;
  return aContent < bContent ? -1 : 1;
}

/**
 * Recursively sorts arrays in a config object with special handling for:
 * - validators and blacklistedIds: sorted in lexicographical order
 * - modules/hooks: sorted by their 'type' property (or their value for
 *   address members), then by their content
 *
 * @param config - Configuration object to sort
 * @returns Configuration object with sorted arrays
 */
export function sortArraysInConfig(config: any): any {
  // Check if the current object is an array
  if (Array.isArray(config)) {
    return config.map(sortArraysInConfig);
  }
  // Check if it's an object and not null
  else if (typeof config === 'object' && config !== null) {
    const sortedConfig: any = {};
    for (const key in config) {
      if (
        (key === 'validators' || key === 'blacklistedIds') &&
        Array.isArray(config[key])
      ) {
        // Sort in lexicographical order (since they're already lowercase)
        sortedConfig[key] = [...config[key]].sort();
      } else if (
        (key === 'modules' || key === 'hooks') &&
        Array.isArray(config[key])
      ) {
        sortedConfig[key] = config[key]
          .map(sortArraysInConfig)
          .sort(compareConfigMembers);
      } else {
        // Recursively apply sorting to other fields
        sortedConfig[key] = sortArraysInConfig(config[key]);
      }
    }
    return sortedConfig;
  }

  return config;
}
