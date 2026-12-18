import { z } from 'zod';

import { TimelockConfigSchema, ZChainName } from '@hyperlane-xyz/sdk';
import {
  Address,
  assert,
  eqAddressEvm,
  isAddressEvm,
  isEmptyAddress,
  isValidAddressEvm,
} from '@hyperlane-xyz/utils';

import { GovernanceType } from '../../../../../src/governanceTypes.js';

import { awTimelocks } from './aw.js';
import deployments from './core.json' with { type: 'json' };
import { irregularTimelocks } from './irregular.js';
import { regularTimelocks } from './regular.js';

export enum TimelockPurpose {
  Governance = 'governance',
  CoreUpgrade = 'coreUpgrade',
  CoreConfig = 'coreConfig',
}

export const coreAddress = z
  .string()
  .refine((a) => isAddressEvm(a) && isValidAddressEvm(a) && !isEmptyAddress(a));

// Deployed controller facts shared with Heimdall. Importing a controller
// does not assign it any targets or change a chain's current owners.
const coreTimelock = TimelockConfigSchema.pick({ minimumDelay: true })
  .extend({
    chain: ZChainName,
    address: coreAddress,
    governanceType: z.enum([
      GovernanceType.Regular,
      GovernanceType.AbacusWorks,
    ]),
    purpose: z.enum([TimelockPurpose.CoreConfig, TimelockPurpose.CoreUpgrade]),
    originChain: ZChainName,
    proposers: z.array(coreAddress).min(1),
    openExecutor: z.boolean(),
  })
  .strict();

export function parseCoreTimelocks(input: unknown) {
  const records = coreTimelock.array().parse(input);
  const purposes = new Set<string>();
  const addresses = new Set<string>();
  for (const { chain, governanceType, purpose, address } of records) {
    const key = `${chain}:${governanceType}:${purpose}`;
    const id = `${chain}:${address.toLowerCase()}`;
    assert(!purposes.has(key), `Duplicate timelock purpose: ${key}`);
    const existing = [awTimelocks, regularTimelocks, irregularTimelocks].some(
      (map) => map[chain] && eqAddressEvm(map[chain], address),
    );
    assert(
      !existing && !addresses.has(id),
      `Duplicate timelock address: ${id}`,
    );
    purposes.add(key);
    addresses.add(id);
  }
  return records;
}

export const coreTimelocks = parseCoreTimelocks(deployments);

export function findCoreTimelock(chain: string, address: Address) {
  return coreTimelocks.find(
    (entry) => entry.chain === chain && eqAddressEvm(entry.address, address),
  );
}
