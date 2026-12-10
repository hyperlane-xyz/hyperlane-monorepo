import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { stringify as yamlStringify } from 'yaml';
import { z } from 'zod';

import {
  type ChainSubmissionStrategy,
  type SubmitterMetadata,
  TxSubmitterType,
  WarpRouteDeployConfigSchema,
} from '@hyperlane-xyz/sdk';
import { assert, eqAddress, rootLogger } from '@hyperlane-xyz/utils';
import { writeYaml } from '@hyperlane-xyz/utils/fs';

import {
  type FileSubmitterMetadata,
  getWarpFeeSubmitter,
} from '../../../config/environments/mainnet3/warp/configGetters/utils.js';
import { WARP_FEES_TURNKEY_OWNER } from '../../../config/environments/mainnet3/governance/utils.js';
import { awSafes } from '../../../config/environments/mainnet3/governance/safe/aw.js';
import { getChainAddresses } from '../../../config/registry.js';
import { getWarpConfig } from '../../../config/warp.js';
import { Owner, determineGovernanceType } from '../../../src/governance.js';
import { getEnvironmentConfig } from '../../core-utils.js';

const warpRouteId = 'oUSDT/production';
const environment = 'mainnet3';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const strategyFilePath = resolve(
  __dirname,
  `../../../config/environments/${environment}/warp/strategies/ousdt.yaml`,
);

const ICA_OWNER_CHAIN = 'ethereum';
const ICA_OWNER_SAFE = awSafes[ICA_OWNER_CHAIN];
const TURNKEY_FEE_FILEPATH = '/tmp/ousdt-turnkey-fees.json';

type FeeSubmitterMetadata = SubmitterMetadata | FileSubmitterMetadata;

type ChainSubmissionStrategyWithFeeSubmitter =
  ChainSubmissionStrategy[string] & {
    feeSubmitter?: FeeSubmitterMetadata;
  };

type OUSDTChainSubmissionStrategy = Record<
  string,
  ChainSubmissionStrategyWithFeeSubmitter
>;

async function main() {
  const envConfig = getEnvironmentConfig(environment);
  const multiProvider = await envConfig.getMultiProvider();

  const rawWarpConfig = await getWarpConfig(
    multiProvider,
    envConfig,
    warpRouteId,
  );

  const parsed = WarpRouteDeployConfigSchema.safeParse(rawWarpConfig);
  if (!parsed.success) {
    rootLogger.error('Error parsing warp config:');
    console.dir(rawWarpConfig, { depth: null });
    console.dir(z.treeifyError(parsed.error), { depth: null });
    return;
  }

  const originInterchainAccountRouter =
    getChainAddresses()[ICA_OWNER_CHAIN]?.interchainAccountRouter;
  assert(
    originInterchainAccountRouter,
    `Could not fetch originInterchainAccountRouter for ${ICA_OWNER_CHAIN}`,
  );

  const chainSubmissionStrategy: OUSDTChainSubmissionStrategy = {};
  for (const [chain, config] of Object.entries(parsed.data)) {
    const { ownerType } = await determineGovernanceType(chain, config.owner);

    const ownerChainSubmitter: SubmitterMetadata = {
      chain: ICA_OWNER_CHAIN,
      type: TxSubmitterType.GNOSIS_TX_BUILDER,
      version: '1.0',
      safeAddress: ICA_OWNER_SAFE,
    };

    const icaSubmitter: SubmitterMetadata = {
      chain: ICA_OWNER_CHAIN,
      type: TxSubmitterType.INTERCHAIN_ACCOUNT,
      owner: ICA_OWNER_SAFE,
      destinationChain: chain,
      internalSubmitter: ownerChainSubmitter,
    };

    switch (ownerType) {
      case Owner.SAFE:
        chainSubmissionStrategy[chain] = {
          submitter: {
            chain,
            type: TxSubmitterType.GNOSIS_TX_BUILDER,
            version: '1.0',
            safeAddress: config.owner,
          },
        };
        break;
      case Owner.ICA:
        chainSubmissionStrategy[chain] = {
          submitter: icaSubmitter,
        };
        break;
      case Owner.TIMELOCK:
        // By default timelock go through ICAs, apart from the owner chain.
        // On the owner chain, the safe controls the timelock without an ICA wrapper.
        chainSubmissionStrategy[chain] = {
          submitter: {
            chain,
            type: TxSubmitterType.TIMELOCK_CONTROLLER,
            timelockAddress: config.owner,
            proposerSubmitter:
              chain === ICA_OWNER_CHAIN ? ownerChainSubmitter : icaSubmitter,
          },
        };
        break;
      default:
        chainSubmissionStrategy[chain] = {
          submitter: {
            chain,
            type: TxSubmitterType.JSON_RPC,
          },
        };
        break;
    }

    if (config.tokenFee !== undefined) {
      const feeOwner = config.tokenFee.owner;
      assert(feeOwner, `Missing tokenFee owner for ${chain}`);
      // Turnkey-owned fee contracts are submitted from file; WarpFees-owned
      // contracts still route through the WarpFees Safe/ICA.
      chainSubmissionStrategy[chain].feeSubmitter = eqAddress(
        feeOwner,
        WARP_FEES_TURNKEY_OWNER,
      )
        ? {
            chain,
            filepath: TURNKEY_FEE_FILEPATH,
            type: 'file',
          }
        : getWarpFeeSubmitter(
            chain,
            ICA_OWNER_CHAIN,
            originInterchainAccountRouter,
          );
    }
  }

  rootLogger.info('Generated strategy:');
  rootLogger.info(yamlStringify(chainSubmissionStrategy, null, 2));
  rootLogger.info(`Wrote strategy to ${strategyFilePath}`);
  writeYaml(strategyFilePath, chainSubmissionStrategy);
}

main().catch((err) => rootLogger.error('Error:', err));
