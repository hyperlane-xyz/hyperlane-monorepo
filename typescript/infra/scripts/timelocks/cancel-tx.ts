import yargs from 'yargs';

import {
  LogFormat,
  LogLevel,
  configureRootLogger,
  rootLogger,
} from '@hyperlane-xyz/utils';

import { Contexts } from '../../config/contexts.js';
import { getGovernanceTimelocks } from '../../config/environments/mainnet3/governance/utils.js';
import { withTimelockPurpose } from '../../src/governance.js';
import { Role } from '../../src/roles.js';
import { deleteTimelockTx } from '../../src/utils/timelock.js';
import { withChain } from '../agent-utils.js';
import { getEnvironmentConfig } from '../core-utils.js';

async function main() {
  configureRootLogger(LogFormat.Pretty, LogLevel.Info);

  const { chain, tx, governanceType, purpose } = await withTimelockPurpose(
    withChain(
      yargs(process.argv.slice(2)).option('tx', {
        type: 'string',
        description: 'Timelock operation ID to cancel',
        demandOption: true,
      }),
    ),
  ).argv;

  if (!chain) {
    rootLogger.error('No chain provided');
    process.exit(1);
  }

  if (!tx) {
    rootLogger.error('No transaction hash provided');
    process.exit(1);
  }

  const timelocks = getGovernanceTimelocks(governanceType, purpose);

  const currentChainTimelock = timelocks[chain];
  if (!currentChainTimelock) {
    rootLogger.error(`No timelock contract found for chain ${chain}`);
    process.exit(1);
  }

  const envConfig = getEnvironmentConfig('mainnet3');
  const multiProvider = await envConfig.getMultiProvider(
    Contexts.Hyperlane,
    Role.Deployer,
    true,
    [chain],
  );

  const cancelled = await deleteTimelockTx(
    chain,
    currentChainTimelock,
    tx,
    multiProvider,
  );
  if (!cancelled) throw new Error(`Operation ${tx} is not pending on ${chain}`);
}

main()
  .then()
  .catch((e) => {
    rootLogger.error(e);
    process.exit(1);
  });
