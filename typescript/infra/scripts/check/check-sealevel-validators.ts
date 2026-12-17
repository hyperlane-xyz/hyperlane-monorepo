import chalk from 'chalk';
// eslint-disable-next-line
import fs from 'fs';

import {
  ChainMap,
  ChainName,
  defaultMultisigConfigs,
  CompositeIsmConfigSchema,
} from '@hyperlane-xyz/sdk';
import { rootLogger } from '@hyperlane-xyz/utils';
import { readJson } from '@hyperlane-xyz/utils/fs';
import {
  LEGACY_MULTISIG_MAX_THRESHOLD,
  getMultisigRoutingNode,
  ismConfigDir,
  ismConfigPath,
  SvmIsmType,
} from '../../src/utils/svm-ism.js';

import { getArgs } from '../agent-utils.js';

type SealevelMultisigConfig = {
  threshold: number;
  validators: string[];
};

function getDirectories(source: string): string[] {
  return fs
    .readdirSync(source, { withFileTypes: true })
    .filter((dirent) => dirent.isDirectory())
    .map((dirent) => dirent.name);
}

function checkValidatorsForChain(
  chainName: ChainName,
  type: SvmIsmType,
  config: ChainMap<SealevelMultisigConfig>,
): void {
  rootLogger.info(`\nChain: ${chainName}`);

  const tableData = [];
  const discrepancies: ChainMap<{
    missing: string[];
    extra: string[];
    threshold?: string;
  }> = {};

  for (const [chain, multisigConfig] of Object.entries(config)) {
    const validators: string[] = multisigConfig.validators;
    const defaultValidators = defaultMultisigConfigs[chain]?.validators ?? [];

    const defaultThreshold = defaultMultisigConfigs[chain]?.threshold ?? 0;
    const expectedThreshold =
      type === SvmIsmType.Multisig
        ? Math.min(defaultThreshold, LEGACY_MULTISIG_MAX_THRESHOLD)
        : defaultThreshold;
    const sealevelThreshold = multisigConfig.threshold;

    const missingValidators = validators.filter(
      (v: string) => !defaultValidators.map((v) => v.address).includes(v),
    );
    const extraValidators = defaultValidators
      .filter(
        ({ address: validatorAddress }) =>
          !validators.includes(validatorAddress),
      )
      .map((v) => v.address);

    const matches =
      missingValidators.length === 0 &&
      extraValidators.length === 0 &&
      expectedThreshold === sealevelThreshold;

    tableData.push({
      Chain: chain,
      Expected: `${expectedThreshold} of ${defaultValidators.length}`,
      Sealevel: `${sealevelThreshold} of ${validators.length}`,
      Match: matches ? '✅' : '⚠️',
    });

    if (!matches) {
      discrepancies[chain] = {
        missing: missingValidators,
        extra: extraValidators,
        threshold:
          expectedThreshold === sealevelThreshold
            ? undefined
            : `Expected threshold ${expectedThreshold}, got ${sealevelThreshold}`,
      };
    }
  }

  // eslint-disable-next-line no-console
  console.table(tableData);

  if (Object.keys(discrepancies).length > 0) {
    rootLogger.warn(
      chalk.bold.red(
        `\nDiscrepancies found for ${chainName}. Please review below.`,
      ),
    );

    rootLogger.info(`\nDiscrepancies Summary for ${chainName}:`);
    for (const [chain, { missing, extra, threshold }] of Object.entries(
      discrepancies,
    )) {
      rootLogger.info(`\nChain: ${chain}`);
      if (threshold) rootLogger.info(threshold);
      if (missing.length > 0) {
        rootLogger.info('In sealevel but not default:');
        missing.forEach((validator) => rootLogger.info(`  - ${validator}`));
      }
      if (extra.length > 0) {
        rootLogger.info('In default but not in sealevel:');
        extra.forEach((validator) => rootLogger.info(`  - ${validator}`));
      }
    }
  } else {
    rootLogger.info(
      chalk.bold.green(
        `\nValidators match for all ${tableData.length} configured origins on ${chainName}.`,
      ),
    );
  }

  rootLogger.info(
    '\n########################################################################################################################\n',
  );
}

async function main() {
  const { environment } = await getArgs().argv;

  for (const type of Object.values(SvmIsmType)) {
    const dir = ismConfigDir(environment, type);
    if (!fs.existsSync(dir)) continue;
    for (const chain of getDirectories(dir)) {
      const file = ismConfigPath(environment, chain, type);
      if (!fs.existsSync(file)) {
        rootLogger.warn(`Missing ISM config: ${file}`);
        continue;
      }
      rootLogger.info(`Checking ${file}`);
      const config =
        type === SvmIsmType.Composite
          ? getMultisigRoutingNode(
              CompositeIsmConfigSchema.parse(readJson(file)).root,
            ).domains
          : readJson<ChainMap<SealevelMultisigConfig>>(file);
      if (Object.keys(config).length === 0) {
        rootLogger.warn(`No origins configured in ${file}`);
        continue;
      }
      checkValidatorsForChain(chain, type, config);
    }
  }
}

main().catch((error) => {
  rootLogger.error(error);
  process.exitCode = 1;
});
