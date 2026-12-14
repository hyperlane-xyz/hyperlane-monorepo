import { z } from 'zod';

import { ChainMap, CoreConfig, IsmType, ZChainName } from '@hyperlane-xyz/sdk';
import {
  assert,
  isEmptyAddress,
  isValidAddressEvm,
} from '@hyperlane-xyz/utils';
import { readJson } from '@hyperlane-xyz/utils/fs';

import { TimelockPurpose } from '../config/environments/mainnet3/governance/timelock/core.js';
import { chainsToSkip } from '../src/config/chain.js';

import { Modules } from './agent-utils.js';

export const coreShadowOption = {
  type: 'string',
  requiresArg: true,
  description:
    'Preview mainnet3 core with proposed coreConfig, coreUpgrade and awIca addresses from JSON',
} as const;

const address = z
  .string()
  .refine((value) => isValidAddressEvm(value) && !isEmptyAddress(value));
const targets = z.record(
  ZChainName,
  z
    .object({
      [TimelockPurpose.CoreConfig]: address,
      [TimelockPurpose.CoreUpgrade]: address,
      awIca: address,
    })
    .strict(),
);

// Only replace the selected owners and the routing child. In particular, use
// Tron's connected domains and retain the deployed pauser on legacy chains.
export function projectCoreShadow(
  core: ChainMap<CoreConfig>,
  chains: string[],
  input: unknown,
): ChainMap<CoreConfig> {
  const staged = targets.parse(input);
  assert(
    chains.length > 0 && chains.length === Object.keys(staged).length,
    'Select exactly the destinations in --coreShadow',
  );
  const result: ChainMap<CoreConfig> = {};
  for (const chain of chains) {
    const config = core[chain];
    assert(
      config &&
        !config.remove &&
        ![...chainsToSkip, 'ethereum', 'krown', 'viction'].includes(chain),
      `Unsupported core shadow destination: ${chain}`,
    );
    const target = staged[chain];
    assert(target, `Missing shadow owners for ${chain}`);
    const { coreConfig, coreUpgrade, awIca } = target;
    assert(
      new Set(Object.values(target).map((a) => a.toLowerCase())).size === 3,
      `Expected distinct owners on ${chain}`,
    );
    const { defaultIsm } = config;
    assert(
      typeof defaultIsm !== 'string' &&
        defaultIsm.type === IsmType.AGGREGATION &&
        defaultIsm.threshold === 2 &&
        defaultIsm.modules.length === 2,
      `Expected a 2-of-2 default ISM on ${chain}`,
    );
    const [routing, pausable] = defaultIsm.modules;
    assert(
      typeof routing !== 'string' &&
        routing.type === IsmType.ROUTING &&
        typeof pausable !== 'string' &&
        pausable.type === IsmType.PAUSABLE,
      `Expected routing and pausable ISMs on ${chain}`,
    );
    result[chain] = {
      ...config,
      ownerOverrides: {
        ...config.ownerOverrides,
        mailbox: coreConfig,
        proxyAdmin: coreUpgrade,
      },
      defaultIsm: {
        ...defaultIsm,
        modules: [
          {
            type: IsmType.INCREMENTAL_ROUTING,
            domains: routing.domains,
            owner: awIca,
          },
          pausable,
        ],
      },
    };
  }
  return result;
}

export function readCoreShadow(
  file: string,
  environment: string,
  module: Modules,
  chains: string[] | undefined,
  core: ChainMap<CoreConfig>,
) {
  assert(
    environment === 'mainnet3' && module === Modules.CORE,
    '--coreShadow requires mainnet3 core',
  );
  return projectCoreShadow(core, chains ?? [], readJson(file));
}
