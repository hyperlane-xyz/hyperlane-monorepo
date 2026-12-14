import fs from 'node:fs';
import { constants } from 'ethers';
import { z } from 'zod';

import {
  DefaultIsm__factory,
  IMultisigIsm__factory,
  StaticAggregationIsm__factory,
  TimelockController__factory,
} from '@hyperlane-xyz/core';
import {
  AccountConfig,
  AW_VALIDATOR_ALIAS,
  EvmTimelockDeployer,
  HyperlaneIsmFactory,
  InterchainAccount,
  IsmType,
  MultiProvider,
  ModuleType,
  TimelockConfig,
  ZChainName,
  defaultMultisigConfigs,
} from '@hyperlane-xyz/sdk';
import {
  ProtocolType,
  addressToBytes32,
  assert,
  eqAddress,
  isEmptyAddress,
  isValidAddressEvm,
  rootLogger,
} from '@hyperlane-xyz/utils';
import { readJson, writeJson } from '@hyperlane-xyz/utils/fs';

import { awSafes } from '../../config/environments/mainnet3/governance/safe/aw.js';
import { regularSafes } from '../../config/environments/mainnet3/governance/safe/regular.js';
import { TimelockPurpose } from '../../config/environments/mainnet3/governance/timelock/core.js';
import {
  DEPLOYER,
  icaOwnerChain,
} from '../../config/environments/mainnet3/owners.js';
import { getEnvAddresses } from '../../config/registry.js';
import { chainsToSkip } from '../../src/config/chain.js';
import { GovernanceType } from '../../src/governanceTypes.js';
import { timelockConfigMatches } from '../../src/utils/timelock.js';
import { isEthereumProtocolChain } from '../../src/utils/utils.js';
import {
  IcaRouterVersion,
  selectIcaRouterAddresses,
} from '../check/ica-router-version.js';

const origin = icaOwnerChain;
const address = z
  .string()
  .refine((a) => isValidAddressEvm(a) && !isEmptyAddress(a));
export const coreSetupSchema = z
  .object({
    chain: ZChainName,
    recoveryKey: address,
    defaultIsm: address.optional(),
    recoveryIsm: address.optional(),
    daoIsm: address.optional(),
    regularIca: address.optional(),
    awIca: address.optional(),
    coreConfig: address.optional(),
    coreUpgrade: address.optional(),
  })
  .strict();
export type CoreSetup = z.infer<typeof coreSetupSchema>;

export const coreSetupOption = {
  type: 'string',
  requiresArg: true,
  description:
    'Single-destination mainnet3 core setup JSON. Check both identities or update the file with --deploy.',
} as const;

export function readCoreSetup(file: string, chains?: string[]) {
  const setup = coreSetupSchema.parse(readJson(file));
  const { chain } = setup;
  assert(
    chains?.length === 1 && chains[0] === chain,
    'Specify exactly the destination in --coreSetup with --chains',
  );
  assert(
    ![origin, 'krown', 'viction', ...chainsToSkip].includes(chain) &&
      isEthereumProtocolChain(chain) &&
      getEnvAddresses('mainnet3')[chain],
    `Unsupported core destination: ${chain}`,
  );
  return setup;
}

export function recoveryValidators(key: string) {
  const validator = defaultMultisigConfigs[origin].validators.find(
    (v) => v.alias === AW_VALIDATOR_ALIAS,
  );
  assert(
    validator && !eqAddress(key, validator.address),
    'Expected distinct Ethereum AW and recovery validators',
  );
  return [validator.address, key].sort();
}

export const coreDelays = {
  [TimelockPurpose.CoreConfig]: 2 * 86400,
  [TimelockPurpose.CoreUpgrade]: 30 * 86400,
};

function coreRouters(chain: string, multiProvider: MultiProvider) {
  const addresses = getEnvAddresses('mainnet3');
  const routers = selectIcaRouterAddresses(
    { [origin]: addresses[origin], [chain]: addresses[chain] },
    IcaRouterVersion.V3,
    [origin, chain],
  );
  return InterchainAccount.fromAddressesMap(routers, multiProvider);
}

export function coreAccounts(
  chain: string,
  daoIsm: string,
  multiProvider: MultiProvider,
) {
  const ica = coreRouters(chain, multiProvider);
  const account = (owner: string): AccountConfig => ({
    origin,
    owner,
    localRouter: ica.contractsMap[origin].interchainAccountRouter.address,
    routerOverride: ica.contractsMap[chain].interchainAccountRouter.address,
    ismOverride: daoIsm,
    userSalt: constants.HashZero,
  });
  return {
    ica,
    regularIca: account(regularSafes[origin]),
    awIca: account(awSafes[origin]),
  };
}

export async function provisionCore(
  multiProvider: MultiProvider,
  setup: CoreSetup,
  step: 'accounts' | 'controllers',
  save?: (state: CoreSetup) => void,
) {
  const { chain } = setup;
  const addresses = getEnvAddresses('mainnet3');
  const { mailbox } = addresses[chain];
  const provider = multiProvider.getProvider(chain);
  const validators = recoveryValidators(setup.recoveryKey);
  const factory = HyperlaneIsmFactory.fromAddressesMap(
    { [chain]: addresses[chain] },
    multiProvider,
  );
  const requireCode = async (address: string) => {
    assert(
      (await provider.getCode(address)) !== '0x',
      `Missing code on ${chain} at ${address}`,
    );
  };
  type Field = Exclude<keyof CoreSetup, 'chain' | 'recoveryKey'>;
  async function resolve(field: Field, create: () => Promise<string>) {
    let value = setup[field];
    if (!value) {
      assert(
        save &&
          (step === 'controllers'
            ? field === 'coreConfig' || field === 'coreUpgrade'
            : field !== 'coreConfig' && field !== 'coreUpgrade'),
        `Missing ${field} for ${chain}`,
      );
      value = address.parse(await create());
      setup[field] = value;
      save(setup);
    }
    await requireCode(value);
    return value;
  }

  // Check both registry entries before deploying any recovery modules.
  const routers = coreRouters(chain, multiProvider);
  for (const name of [origin, chain]) {
    const router = routers.contractsMap[name].interchainAccountRouter;
    assert(
      eqAddress(await router.mailbox(), addresses[name].mailbox),
      `Wrong v3 router mailbox on ${name}`,
    );
  }
  const defaultIsm = await resolve(
    'defaultIsm',
    async () =>
      (
        await factory.deploy({
          destination: chain,
          config: { type: IsmType.MAILBOX_DEFAULT },
          mailbox,
        })
      ).address,
  );
  assert(
    eqAddress(
      await DefaultIsm__factory.connect(defaultIsm, provider).mailbox(),
      mailbox,
    ),
    'Wrong default ISM mailbox',
  );
  const recoveryIsm = await resolve(
    'recoveryIsm',
    async () =>
      (
        await factory.deploy({
          destination: chain,
          config: {
            type: IsmType.MESSAGE_ID_MULTISIG,
            validators,
            threshold: 2,
          },
        })
      ).address,
  );
  const recovery = IMultisigIsm__factory.connect(recoveryIsm, provider);
  assert(
    (await recovery.moduleType()) === ModuleType.MESSAGE_ID_MULTISIG,
    'Expected a message ID multisig',
  );
  const [actual, threshold] = await recovery.validatorsAndThreshold('0x');
  assert(
    threshold === 2 &&
      actual.length === 2 &&
      actual.every((v, i) => eqAddress(v, validators[i])),
    'Unexpected recovery validator set or order',
  );
  const daoIsm = await resolve(
    'daoIsm',
    async () =>
      (
        await factory.deploy({
          destination: chain,
          config: {
            type: IsmType.AGGREGATION,
            modules: [defaultIsm, recoveryIsm],
            threshold: 1,
          },
        })
      ).address,
  );
  const [children, required] = await StaticAggregationIsm__factory.connect(
    daoIsm,
    provider,
  ).modulesAndThreshold('0x');
  assert(
    required === 1 &&
      children.length === 2 &&
      [defaultIsm, recoveryIsm].every((c) =>
        children.some((a) => eqAddress(a, c)),
      ),
    'Unexpected DAO ISM',
  );

  const accounts = coreAccounts(chain, daoIsm, multiProvider);
  for (const key of ['regularIca', 'awIca'] as const) {
    const config = accounts[key];
    const expected = await accounts.ica.getAccount(chain, config);
    const local = await routers.contractsMap[chain].interchainAccountRouter[
      'getLocalInterchainAccount(uint32,bytes32,bytes32,address,bytes32)'
    ](
      multiProvider.getDomainId(origin),
      addressToBytes32(config.owner),
      addressToBytes32(
        routers.contractsMap[origin].interchainAccountRouter.address,
      ),
      daoIsm,
      constants.HashZero,
    );
    assert(eqAddress(expected, local), `Unexpected v3 derivation for ${key}`);
    // Tron uses a different CREATE2 prefix from Ethereum.
    if (multiProvider.getProtocol(chain) === ProtocolType.Ethereum) {
      const remote = await routers.contractsMap[origin].interchainAccountRouter[
        'getRemoteInterchainAccount(address,address,address,bytes32)'
      ](
        config.owner,
        routers.contractsMap[chain].interchainAccountRouter.address,
        daoIsm,
        constants.HashZero,
      );
      assert(
        eqAddress(expected, remote),
        `Origin and destination disagree on ${key}`,
      );
    }
    const deployed = await resolve(key, () =>
      accounts.ica.deployAccount(chain, config),
    );
    assert(eqAddress(deployed, expected), `Incorrect ${key} on ${chain}`);
  }

  if (step === 'accounts') return;
  const proposer = setup.regularIca;
  assert(proposer, 'Missing Regular ICA');
  for (const purpose of [
    TimelockPurpose.CoreConfig,
    TimelockPurpose.CoreUpgrade,
  ] as const) {
    const config: TimelockConfig = {
      minimumDelay: coreDelays[purpose],
      proposers: [proposer],
      executors: [constants.AddressZero],
      cancellers: [DEPLOYER],
    };
    const controller = await resolve(purpose, async () => {
      // Each deployer caches by chain and contract name.
      const deployed = await new EvmTimelockDeployer(
        multiProvider,
      ).deployContracts(chain, config);
      return deployed.TimelockController.address;
    });
    const { matches, issues } = await timelockConfigMatches({
      multiProvider,
      chain,
      address: controller,
      expectedConfig: config,
    });
    assert(matches, issues.join(', '));
    const contract = TimelockController__factory.connect(controller, provider);
    const admin = await contract.TIMELOCK_ADMIN_ROLE();
    assert(
      (await contract.hasRole(admin, controller)) &&
        !(await contract.hasRole(admin, DEPLOYER)),
      `Wrong admin for ${purpose}`,
    );
  }
}

export async function runCoreSetup(
  file: string,
  step: 'accounts' | 'controllers',
  multiProvider: MultiProvider,
  args: {
    environment: string;
    chains?: string[];
    ownerChain: string;
    owner?: string;
    governanceType: GovernanceType;
    deploy: boolean;
    warpRouteId?: string;
  },
) {
  assert(
    args.environment === 'mainnet3' &&
      args.ownerChain === origin &&
      !args.owner &&
      !args.warpRouteId &&
      args.governanceType === GovernanceType.Regular,
    '--coreSetup uses the mainnet3 Ethereum Safes without owner or warp overrides',
  );
  const setup = readCoreSetup(file, args.chains);
  if (args.deploy)
    assert(
      eqAddress(await multiProvider.getSignerAddress(setup.chain), DEPLOYER),
      'Expected evm-deployer',
    );
  const save = (state: CoreSetup) => {
    const temp = `${file}.${process.pid}.tmp`;
    writeJson(temp, state);
    fs.renameSync(temp, file);
  };
  await provisionCore(
    multiProvider,
    setup,
    step,
    args.deploy ? save : undefined,
  );
  rootLogger.info(setup, 'Verified core setup');
}
