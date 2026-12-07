#! /usr/bin/env node
import 'zod/compile';

import chalk from 'chalk';
import yargs from 'yargs';

import { LogLevel, type LogFormat } from '@hyperlane-xyz/utils';

import { avsCommand } from './src/commands/avs.js';
import { configCommand } from './src/commands/config.js';
import { coreCommand } from './src/commands/core.js';
import { forkCommand } from './src/commands/fork.js';
import { hookCommand } from './src/commands/hook.js';
import { icaCommand } from './src/commands/ica.js';
import { ismCommand } from './src/commands/ism.js';
import {
  disableProxyCommandOption,
  githubAuthTokenOption,
  keyCommandOption,
  logFormatCommandOption,
  logLevelCommandOption,
  overrideRegistryUriCommandOption,
  registryUrisCommandOption,
  skipConfirmationOption,
  strategyCommandOption,
} from './src/commands/options.js';
import { registryCommand } from './src/commands/registry.js';
import { relayerCommand } from './src/commands/relayer.js';
import { sendCommand } from './src/commands/send.js';
import { statusCommand } from './src/commands/status.js';
import { strategyCommand } from './src/commands/strategy.js';
import { submitCommand } from './src/commands/submit.js';
import { messageCommand } from './src/commands/message.js';
import { addressCommand } from './src/commands/utils.js';
import { validatorCommand } from './src/commands/validator.js';
import { warpCommand } from './src/commands/warp.js';
import { xerc20Command } from './src/commands/xerc20.js';
import { contextMiddleware, signerMiddleware } from './src/context/context.js';
import { configureLogger, errorRed } from './src/logger.js';
import { checkVersion } from './src/utils/version-check.js';
import { VERSION } from './src/version.js';

function ignoreBrokenPipe(stream: NodeJS.WriteStream) {
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') return;
    throw err;
  });
}

ignoreBrokenPipe(process.stdout);
ignoreBrokenPipe(process.stderr);

// Avoid startup text and version notices in machine-readable status mode.
const args = process.argv.slice(2);
const jsonStatusRequested =
  args.includes('status') &&
  (args.includes('--json') || args.includes('--json=true')) &&
  !args.includes('--no-json') &&
  !args.includes('--json=false');

if (!jsonStatusRequested) {
  console.log(chalk.blue('Hyperlane'), chalk.magentaBright('CLI'));
}

if (!jsonStatusRequested && !process.env.CI && process.env.HYPERLANE_SKIP_VERSION_CHECK !== '1') {
  await checkVersion();
}

try {
  await yargs(process.argv.slice(2))
    .scriptName('hyperlane')
    .option('log', logFormatCommandOption)
    .option('verbosity', logLevelCommandOption)
    .option('registry', registryUrisCommandOption)
    .option('authToken', githubAuthTokenOption)
    .option('overrides', overrideRegistryUriCommandOption)
    .option('key', keyCommandOption)
    .option('disableProxy', disableProxyCommandOption)
    .option('yes', skipConfirmationOption)
    .option('strategy', strategyCommandOption)
    .global(['log', 'verbosity', 'registry', 'overrides', 'yes'])
    .middleware([
      (argv) => {
        const jsonStatus = argv._[0] === 'status' && argv.json === true;
        if (jsonStatus && (argv.relay || !argv.origin || (!argv.id && !argv.dispatchTx))) {
          throw new Error('--json requires --origin and --id or --dispatchTx, and cannot be combined with --relay');
        }
        configureLogger(
          argv.log as LogFormat,
          jsonStatus ? LogLevel.Off : (argv.verbosity as LogLevel),
        );
      },
      contextMiddleware,
      signerMiddleware,
    ])
    .command(avsCommand)
    .command(configCommand)
    .command(coreCommand)
    .command(hookCommand)
    .command(icaCommand)
    .command(ismCommand)
    .command(registryCommand)
    .command(relayerCommand)
    .command(sendCommand)
    .command(statusCommand)
    .command(strategyCommand)
    .command(submitCommand)
    .command(addressCommand)
    .command(messageCommand)
    .command(validatorCommand)
    .command(warpCommand)
    .command(xerc20Command)
    .command(forkCommand)
    .version(VERSION)
    .demandCommand()
    .strict()
    .help()
    .parserConfiguration({
      'parse-numbers': false,
    })
    .showHelpOnFail(false).argv;
} catch (error: any) {
  if (jsonStatusRequested) {
    console.error('Error: ' + error.message);
  } else {
    errorRed('Error: ' + error.message);
  }
  process.exit(1);
}
