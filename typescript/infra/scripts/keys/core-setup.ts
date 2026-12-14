import fs from 'node:fs';
import { constants, utils } from 'ethers';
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
  CANCELLER_ROLE,
  EXECUTOR_ROLE,
  EvmEventLogsReader,
  EvmIsmReader,
  EvmTimelockDeployer,
  HyperlaneIsmFactory,
  InterchainAccount,
  IsmType,
  IsmConfig,
  isContractAddress,
  MultiProvider,
  ModuleType,
  PROPOSER_ROLE,
  ZChainName,
  defaultMultisigConfigs,
} from '@hyperlane-xyz/sdk';
import {
  ProtocolType,
  addressToBytes32,
  assert,
  eqAddress,
  rootLogger,
} from '@hyperlane-xyz/utils';
import { readJson, writeJson } from '@hyperlane-xyz/utils/fs';

import { Contexts } from '../../config/contexts.js';
import { createUpgradeMultiProvider } from '../../src/aggregation-hook-upgrade/provider.js';
import { getEnvironmentConfig } from '../core-utils.js';

import { awSafes } from '../../config/environments/mainnet3/governance/safe/aw.js';
import { regularSafes } from '../../config/environments/mainnet3/governance/safe/regular.js';
import {
  coreAddress as address,
  TimelockPurpose,
} from '../../config/environments/mainnet3/governance/timelock/core.js';
import {
  DEPLOYER,
  icaOwnerChain,
} from '../../config/environments/mainnet3/owners.js';
import { getEnvAddresses } from '../../config/registry.js';
import { chainsToSkip } from '../../src/config/chain.js';
import { GovernanceType } from '../../src/governanceTypes.js';
import { getTimelockLogBlockRange } from '../../src/utils/timelock.js';
import { isEthereumProtocolChain } from '../../src/utils/utils.js';
import {
  IcaRouterVersion,
  selectIcaRouterAddresses,
} from '../check/ica-router-version.js';

const origin = icaOwnerChain;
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
    staged: z
      .object({
        active: address,
        router: address.optional(),
        replacement: address.optional(),
        additions: z.record(ZChainName, address),
      })
      .strict()
      .optional(),
  })
  .strict();
export type CoreSetup = z.infer<typeof coreSetupSchema>;

export const coreSetupOption = {
  type: 'string',
  requiresArg: true,
  description:
    'Single-destination mainnet3 core setup JSON for v3 accounts, timelocks and ISM governance.',
} as const;

// Acquire before reading so concurrent deploys cannot overwrite checkpoints.
export async function withCoreSetup(
  file: string,
  chains: string[] | undefined,
  write: boolean,
  run: (setup: CoreSetup, save?: (state: CoreSetup) => void) => Promise<void>,
) {
  if (!write) return run(readCoreSetup(file, chains));
  const target = fs.realpathSync(file);
  const lock = `${target}.lock`;
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  try {
    await run(readCoreSetup(target, chains), (state) => {
      const temp = `${target}.${process.pid}.tmp`;
      writeJson(temp, coreSetupSchema.parse(state));
      fs.renameSync(temp, target);
    });
  } finally {
    fs.unlinkSync(lock);
  }
}

function readCoreSetup(file: string, chains?: string[]) {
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
  return [validator.address.toLowerCase(), key.toLowerCase()].sort();
}

export const coreDelays = {
  [TimelockPurpose.CoreConfig]: 2 * 86400,
  [TimelockPurpose.CoreUpgrade]: 30 * 86400,
};

function coreRouters(
  chain: string,
  multiProvider: MultiProvider,
  addresses = getEnvAddresses('mainnet3'),
) {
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
  return accountsForRouters(chain, daoIsm, coreRouters(chain, multiProvider));
}

function accountsForRouters(
  chain: string,
  daoIsm: string,
  ica: InterchainAccount,
) {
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
  const contracts = factory.getContracts(chain);
  const deployIsm = async (config: IsmConfig) =>
    (await factory.deploy({ destination: chain, mailbox, config })).address;
  type Field = Exclude<keyof CoreSetup, 'chain' | 'recoveryKey' | 'staged'>;
  async function resolve(field: Field, create: () => Promise<string>) {
    let value = setup[field];
    if (!value) {
      assert(save && step === 'accounts', `Missing ${field} for ${chain}`);
      value = address.parse(await create());
      setup[field] = value;
      save(setup);
    }
    return value;
  }

  // Check both registry entries before deploying any recovery modules.
  const ica = coreRouters(chain, multiProvider, addresses);
  const source = ica.contractsMap[origin].interchainAccountRouter;
  const destination = ica.contractsMap[chain].interchainAccountRouter;
  await Promise.all(
    [origin, chain].map(async (name) => {
      const router = ica.contractsMap[name].interchainAccountRouter;
      assert(
        eqAddress(await router.mailbox(), addresses[name].mailbox),
        `Wrong v3 router mailbox on ${name}`,
      );
    }),
  );
  const defaultIsm = await resolve('defaultIsm', () =>
    deployIsm({ type: IsmType.MAILBOX_DEFAULT }),
  );
  const derived = await new EvmIsmReader(multiProvider, chain).deriveIsmConfig(
    defaultIsm,
  );
  assert(
    typeof derived !== 'string' &&
      derived.type === IsmType.MAILBOX_DEFAULT &&
      eqAddress(
        await DefaultIsm__factory.connect(defaultIsm, provider).mailbox(),
        mailbox,
      ),
    'Expected ownerless DefaultIsm for the destination mailbox',
  );
  const recoveryIsm = await resolve('recoveryIsm', () =>
    deployIsm({ type: IsmType.MESSAGE_ID_MULTISIG, validators, threshold: 2 }),
  );
  const recovery = IMultisigIsm__factory.connect(recoveryIsm, provider);
  const [recoveryAddress, moduleType, [actual, threshold]] = await Promise.all([
    contracts.staticMessageIdMultisigIsmFactory.getAddress(validators, 2),
    recovery.moduleType(),
    recovery.validatorsAndThreshold('0x'),
  ]);
  assert(
    eqAddress(recoveryIsm, recoveryAddress) &&
      moduleType === ModuleType.MESSAGE_ID_MULTISIG &&
      threshold === 2 &&
      actual.length === 2 &&
      actual.every((v, i) => eqAddress(v, validators[i])),
    'Unexpected recovery validator set or order',
  );
  const modules = [defaultIsm, recoveryIsm]
    .map((a) => utils.getAddress(a))
    .sort();
  const daoIsm = await resolve('daoIsm', () =>
    deployIsm({ type: IsmType.AGGREGATION, modules, threshold: 1 }),
  );
  const [daoAddress, [children, required]] = await Promise.all([
    contracts.staticAggregationIsmFactory.getAddress(modules, 1),
    StaticAggregationIsm__factory.connect(daoIsm, provider).modulesAndThreshold(
      '0x',
    ),
  ]);
  assert(
    eqAddress(daoIsm, daoAddress) &&
      required === 1 &&
      children.length === 2 &&
      [defaultIsm, recoveryIsm].every((c) =>
        children.some((a) => eqAddress(a, c)),
      ),
    'Unexpected DAO ISM',
  );

  const accounts = accountsForRouters(chain, daoIsm, ica);
  for (const key of ['regularIca', 'awIca'] as const) {
    const config = accounts[key];
    const [expected, local, remote] = await Promise.all([
      ica.getAccount(chain, config),
      destination[
        'getLocalInterchainAccount(uint32,bytes32,bytes32,address,bytes32)'
      ](
        multiProvider.getDomainId(origin),
        addressToBytes32(config.owner),
        addressToBytes32(source.address),
        daoIsm,
        constants.HashZero,
      ),
      // Tron uses a different CREATE2 prefix from Ethereum.
      multiProvider.getProtocol(chain) === ProtocolType.Ethereum
        ? source['getRemoteInterchainAccount(address,address,address,bytes32)'](
            config.owner,
            destination.address,
            daoIsm,
            constants.HashZero,
          )
        : undefined,
    ]);
    assert(eqAddress(expected, local), `Unexpected v3 derivation for ${key}`);
    if (remote !== undefined)
      assert(
        eqAddress(expected, remote),
        `Origin and destination disagree on ${key}`,
      );
    const deployed = await resolve(key, () => ica.deployAccount(chain, config));
    assert(
      eqAddress(deployed, expected) &&
        (await isContractAddress(multiProvider, chain, deployed)),
      `Incorrect ${key} on ${chain}`,
    );
  }

  if (step === 'accounts') return;
  for (const purpose of [
    TimelockPurpose.CoreConfig,
    TimelockPurpose.CoreUpgrade,
  ] as const) {
    await provisionController(multiProvider, setup, purpose, save);
  }
}

export async function provisionController(
  multiProvider: MultiProvider,
  setup: CoreSetup,
  purpose: keyof typeof coreDelays,
  save?: (state: CoreSetup) => void,
) {
  const { chain, regularIca: proposer } = setup;
  assert(proposer, 'Missing Regular ICA');
  const minimumDelay = coreDelays[purpose];
  let controller = setup[purpose];
  if (!controller) {
    assert(save, `Missing ${purpose} for ${chain}`);
    const config = {
      minimumDelay,
      proposers: [proposer],
      executors: [constants.AddressZero],
      cancellers: [DEPLOYER],
    };
    // Checkpoint before the role transactions. deployContracts reuses this
    // deployer's cached controller. Never change roles on an imported address.
    const deployer = new EvmTimelockDeployer(multiProvider);
    const deployed = await deployer.deployContract(
      chain,
      'TimelockController',
      [minimumDelay, config.proposers, config.executors, DEPLOYER],
    );
    controller = address.parse(deployed.address);
    setup[purpose] = controller;
    save(setup);
    await deployer.deployContracts(chain, config);
  }

  const provider = multiProvider.getProvider(chain);
  const contract = TimelockController__factory.connect(controller, provider);
  const blockTag = await provider.getBlockNumber();
  // OZ AccessControl isn't enumerable. Check each grant against current state
  // so revoked roles, including the temporary deployer admin, don't count.
  const reader = EvmEventLogsReader.fromConfig(
    { chain, paginationBlockRange: getTimelockLogBlockRange(chain) },
    multiProvider,
  );
  const [delay, admin, grants] = await Promise.all([
    contract.getMinDelay({ blockTag }),
    contract.TIMELOCK_ADMIN_ROLE({ blockTag }),
    reader.getLogsByTopic({
      contractAddress: controller,
      eventTopic: contract.interface.getEventTopic('RoleGranted'),
      toBlock: blockTag,
    }),
  ]);
  assert(delay.eq(minimumDelay), `Wrong delay for ${purpose} on ${chain}`);
  const expected = new Map([
    [admin, controller],
    [PROPOSER_ROLE, proposer],
    [CANCELLER_ROLE, DEPLOYER],
    [EXECUTOR_ROLE, constants.AddressZero],
  ]);
  const holders = new Map<string, { role: string; account: string }>();
  const key = (role: string, account: string) =>
    `${role}:${account.toLowerCase()}`;
  for (const { data, topics } of grants) {
    const [role, account] = contract.interface.decodeEventLog(
      'RoleGranted',
      data,
      [...topics],
    );
    holders.set(key(role, account), { role, account });
  }
  // Both temporary constructor grants must also be covered by the history.
  for (const [role, account] of [
    ...expected,
    [admin, DEPLOYER],
    [CANCELLER_ROLE, proposer],
  ]) {
    assert(
      holders.has(key(role, account)),
      `Missing ${purpose} grant for ${account} on ${chain}`,
    );
  }
  await Promise.all(
    [...holders.values()].map(async ({ role, account }) => {
      const owner = expected.get(role);
      const active = await contract.hasRole(role, account, { blockTag });
      assert(
        active === (!!owner && eqAddress(account, owner)),
        `Unexpected ${purpose} role ${role} for ${account} on ${chain}`,
      );
    }),
  );
}

export function getCoreMultiProvider(chain: string, deploy: boolean) {
  return createUpgradeMultiProvider({
    envConfig: getEnvironmentConfig('mainnet3'),
    context: Contexts.Hyperlane,
    chains: [origin, chain],
    signed: deploy,
  });
}

export async function runCoreSetup(
  file: string,
  step: 'accounts' | 'controllers',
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
  await withCoreSetup(file, args.chains, args.deploy, async (setup, save) => {
    const multiProvider = await getCoreMultiProvider(setup.chain, args.deploy);
    if (args.deploy)
      assert(
        eqAddress(await multiProvider.getSignerAddress(setup.chain), DEPLOYER),
        'Expected evm-deployer',
      );
    await provisionCore(multiProvider, setup, step, save);
    rootLogger.info(setup, 'Verified core setup');
  });
}
