import fs from 'node:fs';
import prompts from 'prompts';

import { HyperlaneIsmFactory } from '@hyperlane-xyz/sdk';
import { assert, eqAddress, rootLogger } from '@hyperlane-xyz/utils';
import { writeJson } from '@hyperlane-xyz/utils/fs';

import {
  DEPLOYER,
  icaOwnerChain,
} from '../config/environments/mainnet3/owners.js';
import { getEnvAddresses } from '../config/registry.js';
import { planCoreIsms, prepareCoreIsmCalls } from '../src/govern/core-ism.js';
import { impersonateAccount, useLocalProvider } from '../src/utils/fork.js';

import { Modules } from './agent-utils.js';
import { getEnvironmentConfig } from './core-utils.js';
import {
  provisionCore,
  getCoreMultiProvider,
  withCoreSetup,
} from './keys/core-setup.js';

export async function runCoreIsms(
  args: {
    environment: string;
    module: Modules;
    chains?: string[];
    fork?: string;
    coreSetup: string;
    coreShadow?: string;
  },
  mode: 'stage' | 'check',
  transactionsFile?: string,
) {
  assert(
    args.environment === 'mainnet3' &&
      args.module === Modules.CORE &&
      args.coreShadow === undefined,
    '--coreSetup requires mainnet3 core without --coreShadow',
  );
  assert(
    !args.fork || !args.chains?.length,
    'Select one destination via --fork or --chains',
  );
  if (transactionsFile) {
    const input = fs.statSync(args.coreSetup);
    const output = fs.statSync(transactionsFile, { throwIfNoEntry: false });
    assert(
      !output || output.dev !== input.dev || output.ino !== input.ino,
      'Choose a separate transaction output file',
    );
  }
  await withCoreSetup(
    args.coreSetup,
    args.fork ? [args.fork] : args.chains,
    mode === 'stage',
    async (setup, save) => {
      const { chain } = setup;
      const config = getEnvironmentConfig('mainnet3');
      let multiProvider = await getCoreMultiProvider(
        chain,
        mode === 'stage' && !args.fork,
      );
      if (args.fork) {
        multiProvider = multiProvider.extendChainMetadata({
          [chain]: { blocks: { confirmations: 1 }, blockExplorers: [] },
        });
        await useLocalProvider(multiProvider, chain);
        if (mode === 'stage')
          multiProvider.setSigner(chain, await impersonateAccount(DEPLOYER));
      }
      await provisionCore(multiProvider, setup, 'controllers');
      const addresses = getEnvAddresses('mainnet3');
      const { mailbox, incrementalDomainRoutingIsmFactory } = addresses[chain];
      assert(
        incrementalDomainRoutingIsmFactory,
        `Missing incremental routing factory on ${chain}`,
      );
      if (mode === 'stage' && !args.fork) {
        assert(
          eqAddress(await multiProvider.getSignerAddress(chain), DEPLOYER),
          'Expected evm-deployer',
        );
        const { confirmed } = await prompts({
          type: 'confirm',
          name: 'confirmed',
          message: `Stage core ISMs on ${chain} and update ${args.coreSetup}?`,
          initial: false,
        });
        if (!confirmed) return;
      }
      const factory = HyperlaneIsmFactory.fromAddressesMap(
        { [chain]: addresses[chain] },
        multiProvider,
      );
      const plan = await planCoreIsms(
        multiProvider,
        setup,
        config.core,
        mailbox,
        factory,
        mode === 'stage',
        save && ((staged) => save({ ...setup, staged })),
      );
      rootLogger.info(plan, 'Core ISM plan');
      if (save) {
        if (plan.staged) save({ ...setup, staged: plan.staged });
        return;
      }
      if (transactionsFile) {
        const calls = await prepareCoreIsmCalls(
          multiProvider,
          setup,
          mailbox,
          plan,
        );
        writeJson(transactionsFile, { [icaOwnerChain]: calls });
      } else
        assert(
          plan.action === 'none',
          `Core ISM changes required on ${chain}: ${plan.action}`,
        );
    },
  );
}
