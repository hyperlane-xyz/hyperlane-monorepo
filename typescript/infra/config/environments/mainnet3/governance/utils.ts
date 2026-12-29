import { ChainMap, ChainName } from '@hyperlane-xyz/sdk';
import { Address, assert } from '@hyperlane-xyz/utils';

import { GovernanceType } from '../../../../src/governanceTypes.js';

import { awIcasLegacy } from './ica/_awLegacy.js';
import { regularIcasLegacy } from './ica/_regularLegacy.js';
import { awIcas } from './ica/aw.js';
import { regularIcas } from './ica/regular.js';
import { warpFeesIcas } from './ica/warpFees.js';
import { awSafes } from './safe/aw.js';
import { irregularSafes } from './safe/irregular.js';
import { ousdtSafes } from './safe/ousdt.js';
import { regularSafes } from './safe/regular.js';
import { warpFeesSafes } from './safe/warpFees.js';
import {
  awSigners,
  awSvmSigners,
  awSvmThreshold,
  awThreshold,
} from './signers/aw.js';
import { irregularSigners, irregularThreshold } from './signers/irregular.js';
import {
  regularSigners,
  regularSvmSigners,
  regularSvmThreshold,
  regularThreshold,
} from './signers/regular.js';
import { warpFeesSigners, warpFeesThreshold } from './signers/warpFees.js';
import { awTimelocks } from './timelock/aw.js';
import { coreTimelocks, TimelockPurpose } from './timelock/core.js';
import { irregularTimelocks } from './timelock/irregular.js';
import { regularTimelocks } from './timelock/regular.js';

export function getGovernanceTimelocks(
  governanceType: GovernanceType,
  purpose = TimelockPurpose.Governance,
  requestedChains: ChainName[] = [],
): ChainMap<Address> {
  if (purpose !== TimelockPurpose.Governance) {
    const controllers = Object.fromEntries(
      coreTimelocks
        .filter(
          (entry) =>
            entry.governanceType === governanceType &&
            entry.purpose === purpose,
        )
        .map(({ chain, address }) => [chain, address]),
    );
    for (const chain of requestedChains) {
      assert(
        controllers[chain],
        `No ${governanceType} ${purpose} timelock on ${chain}`,
      );
    }
    return controllers;
  }
  switch (governanceType) {
    case GovernanceType.Regular:
      return regularTimelocks;
    case GovernanceType.AbacusWorks:
      return awTimelocks;
    case GovernanceType.WarpFees:
      return {};
    case GovernanceType.Irregular:
      return irregularTimelocks;
    case GovernanceType.OUSDT:
      return {};
    default:
      throw new Error(`Unsupported governance type: ${governanceType}`);
  }
}

export function getGovernanceSafes(governanceType: GovernanceType) {
  switch (governanceType) {
    case GovernanceType.Regular:
      return regularSafes;
    case GovernanceType.AbacusWorks:
      return awSafes;
    case GovernanceType.WarpFees:
      return warpFeesSafes;
    case GovernanceType.Irregular:
      return irregularSafes;
    case GovernanceType.OUSDT:
      return ousdtSafes;
    default:
      throw new Error(`Unsupported governance type: ${governanceType}`);
  }
}

export function getLegacyGovernanceIcas(governanceType: GovernanceType) {
  switch (governanceType) {
    case GovernanceType.Regular:
      return regularIcasLegacy;
    case GovernanceType.AbacusWorks:
      return awIcasLegacy;
    case GovernanceType.WarpFees:
      return {};
    case GovernanceType.Irregular:
      return {};
    case GovernanceType.OUSDT:
      return {};
    default:
      throw new Error(`Unsupported governance type: ${governanceType}`);
  }
}

export function getGovernanceIcas(governanceType: GovernanceType) {
  switch (governanceType) {
    case GovernanceType.Regular:
      return regularIcas;
    case GovernanceType.AbacusWorks:
      return awIcas;
    case GovernanceType.WarpFees:
      return warpFeesIcas;
    case GovernanceType.Irregular:
      return {};
    case GovernanceType.OUSDT:
      return {};
    default:
      throw new Error(`Unknown governance type: ${governanceType}`);
  }
}

export function getGovernanceSigners(governanceType: GovernanceType): {
  signers: Address[];
  threshold: number;
} {
  switch (governanceType) {
    case GovernanceType.Regular:
      return {
        signers: regularSigners,
        threshold: regularThreshold,
      };
    case GovernanceType.AbacusWorks:
      return {
        signers: awSigners,
        threshold: awThreshold,
      };
    case GovernanceType.WarpFees:
      return {
        signers: warpFeesSigners,
        threshold: warpFeesThreshold,
      };
    case GovernanceType.Irregular:
      return {
        signers: irregularSigners,
        threshold: irregularThreshold,
      };
    default:
      throw new Error(
        `Unsupported method for governance type: ${governanceType}`,
      );
  }
}

/**
 * SVM signer sets for governance types whose Squads vaults are managed via
 * this repo. Only Regular and AbacusWorks currently have SVM signer sets
 * configured (see governance/signers/*.ts).
 */
export function getGovernanceSvmSigners(governanceType: GovernanceType): {
  signers: Address[];
  threshold: number;
} {
  switch (governanceType) {
    case GovernanceType.Regular:
      return {
        signers: regularSvmSigners,
        threshold: regularSvmThreshold,
      };
    case GovernanceType.AbacusWorks:
      return {
        signers: awSvmSigners,
        threshold: awSvmThreshold,
      };
    default:
      throw new Error(
        `Unsupported governance type for SVM signers: ${governanceType}`,
      );
  }
}

export function getSafeChains(): Set<ChainName> {
  return new Set([
    ...Object.keys(getGovernanceSafes(GovernanceType.AbacusWorks)),
    ...Object.keys(getGovernanceSafes(GovernanceType.WarpFees)),
    ...Object.keys(getGovernanceSafes(GovernanceType.Regular)),
    ...Object.keys(getGovernanceSafes(GovernanceType.Irregular)),
    ...Object.keys(getGovernanceSafes(GovernanceType.OUSDT)),
  ]);
}

export function getAllSafesForChain(chain: ChainName): string[] {
  return Object.values(GovernanceType)
    .map((governanceType) => getGovernanceSafes(governanceType)[chain])
    .filter((safe) => safe !== undefined);
}

export function getSafesByGovernanceForChain(
  chain: ChainName,
): Array<{ governanceType: GovernanceType; safe: Address }> {
  return Object.values(GovernanceType)
    .map((governanceType) => ({
      governanceType,
      safe: getGovernanceSafes(governanceType)[chain],
    }))
    .filter(
      (entry): entry is { governanceType: GovernanceType; safe: Address } =>
        entry.safe !== undefined,
    );
}

/**
 * Turnkey "EVM Warp Fees Owner" key. Warp routes whose EVM fee contracts have
 * been rotated to Turnkey treasury custody use this as the fee owner instead of
 * the per-chain WarpFees Safe/ICA returned by getWarpFeeOwner.
 */
export const WARP_FEES_TURNKEY_OWNER: Address =
  '0xe95C605096A1AD38BaC3E5210e145952Cbdc6998';

/**
 * Get the owner address for warp fee contracts on a given chain.
 * - Ethereum: Uses Safe from warpFeesSafes
 * - Other chains: Uses ICA from warpFeesIcas
 */
export function getWarpFeeOwner(chain: ChainName): Address {
  const safes = getGovernanceSafes(GovernanceType.WarpFees);
  if (safes[chain]) {
    return safes[chain];
  }

  const icas = getGovernanceIcas(GovernanceType.WarpFees);
  if (icas[chain]) {
    return icas[chain];
  }

  throw new Error(`No warp fee owner configured for chain: ${chain}`);
}
