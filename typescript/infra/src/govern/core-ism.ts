import { constants, utils } from 'ethers';
import {
  DomainRoutingIsm__factory,
  IInterchainSecurityModule__factory,
  Mailbox__factory,
  PausableIsm__factory,
  StaticAggregationIsm__factory,
  TimelockController__factory,
} from '@hyperlane-xyz/core';
import {
  ChainMap,
  CoreConfig,
  HyperlaneIsmFactory,
  IsmConfig,
  IsmType,
  ModuleType,
  MultiProvider,
  incrementalRouterBytecode,
  moduleMatchesConfig,
} from '@hyperlane-xyz/sdk';
import {
  assert,
  concurrentMap,
  eqAddress,
  formatStandardHookMetadata,
} from '@hyperlane-xyz/utils';

import { icaOwnerChain } from '../../config/environments/mainnet3/owners.js';
import { projectCoreShadow } from '../../scripts/core-shadow.js';
import {
  CoreSetup,
  coreAccounts,
  coreDelays,
} from '../../scripts/keys/core-setup.js';

type Stage = NonNullable<CoreSetup['staged']>;

const STALE_STAGE =
  'Verify no Safe proposal, ICA message or timelock operation is outstanding before removing only "staged" from the setup file and staging again.';

export function routeAction(
  incremental: boolean,
  existing: number[],
  desired: number[],
  changed: number[],
) {
  const removed = existing.filter((id) => !desired.includes(id));
  assert(
    !removed.length,
    `Refusing to drop enrolled origins: ${removed.join(', ')}`,
  );
  if (!incremental || changed.length) return 'replace';
  return desired.some((id) => !existing.includes(id)) ? 'append' : 'none';
}

function staticChild(config: IsmConfig): boolean {
  if (typeof config === 'string') return false;
  if (config.type === IsmType.AGGREGATION)
    return config.modules.every(staticChild);
  return (
    config.type === IsmType.MESSAGE_ID_MULTISIG ||
    config.type === IsmType.MERKLE_ROOT_MULTISIG
  );
}

// Stage contracts separately from call preparation. Both paths read back the
// full routing table, including origins absent from the local config.
export async function planCoreIsms(
  multiProvider: MultiProvider,
  setup: CoreSetup,
  core: ChainMap<CoreConfig>,
  mailboxAddress: string,
  factory: HyperlaneIsmFactory,
  stage: boolean,
  saveStage?: (state: Stage) => void,
) {
  const { chain, awIca, coreConfig, coreUpgrade } = setup;
  assert(awIca && coreConfig && coreUpgrade, 'Incomplete core setup');
  const { defaultIsm } = projectCoreShadow(core, [chain], {
    [chain]: { awIca, coreConfig, coreUpgrade },
  })[chain];
  assert(
    typeof defaultIsm !== 'string' && defaultIsm.type === IsmType.AGGREGATION,
    'Expected aggregation',
  );
  const [target, pauser] = defaultIsm.modules;
  assert(
    typeof target !== 'string' &&
      target.type === IsmType.INCREMENTAL_ROUTING &&
      typeof pauser !== 'string' &&
      pauser.type === IsmType.PAUSABLE,
    'Expected incremental routing and pauser',
  );
  const provider = multiProvider.getProvider(chain);
  const mailbox = Mailbox__factory.connect(mailboxAddress, provider);
  const contracts = factory.getContracts(chain);
  assert(
    contracts.incrementalDomainRoutingIsmFactory,
    'Missing incremental routing factory',
  );
  const [incrementalCode, active] = await Promise.all([
    incrementalRouterBytecode(contracts),
    mailbox.defaultIsm(),
  ]);
  const domains = Object.entries(target.domains).map(([name, config]) => ({
    name,
    config,
    id: multiProvider.getDomainId(name),
  }));
  const desired = domains.map(({ id }) => id);
  assert(new Set(desired).size === desired.length, 'Duplicate origin domain');
  const matches = (address: string, config: IsmConfig) =>
    moduleMatchesConfig(
      chain,
      address,
      structuredClone(config),
      multiProvider,
      contracts,
      mailboxAddress,
    );

  const expectedOwner = target.owner;
  // Each SDK comparison of an aggregated child can issue two reads at once.
  const concurrency = Math.min(
    2,
    multiProvider.tryGetRpcConcurrency(chain) ?? 2,
  );
  async function inspect(address: string, verified?: ChainMap<string>) {
    const wrapper = StaticAggregationIsm__factory.connect(address, provider);
    const [modules, threshold] = await wrapper.modulesAndThreshold('0x');
    assert(
      threshold === 2 && modules.length === 2,
      'Expected a 2-of-2 wrapper',
    );
    const firstIsRouter =
      (await IInterchainSecurityModule__factory.connect(
        modules[0],
        provider,
      ).moduleType()) === ModuleType.ROUTING;
    const [routerAddress, pausable] = firstIsRouter
      ? modules
      : [modules[1], modules[0]];
    return { pausable, ...(await inspectRouter(routerAddress, verified)) };
  }

  async function inspectRouter(
    routerAddress: string,
    verified?: ChainMap<string>,
  ) {
    const router = DomainRoutingIsm__factory.connect(routerAddress, provider);
    const incremental =
      (await provider.getCode(routerAddress)).toLowerCase() ===
      incrementalCode.toLowerCase();
    if (incremental)
      assert(
        eqAddress(await router.owner(), expectedOwner),
        'Unexpected incremental router owner',
      );
    const existing = (await router.domains()).map((id) => id.toNumber());
    const routes: ChainMap<string> = {};
    const changed: number[] = [];
    await concurrentMap(
      concurrency,
      domains.filter(({ id }) => existing.includes(id)),
      async ({ id, name, config }) => {
        const child = await router.module(id);
        // In a replacement, unchanged origins must still point at exactly the
        // static child verified on the active router during this same check.
        const previous = verified?.[name];
        if (previous) {
          assert(
            eqAddress(child, previous),
            `Unexpected staged child for unchanged origin ${name}. ${STALE_STAGE}`,
          );
        }
        if ((previous && staticChild(config)) || (await matches(child, config)))
          routes[name] = child;
        else changed.push(id);
      },
    );
    return {
      router,
      routes,
      action: routeAction(incremental, existing, desired, changed),
    };
  }

  const current = await inspect(active);
  const pausable = PausableIsm__factory.connect(current.pausable, provider);
  assert(
    eqAddress(await pausable.owner(), pauser.owner) &&
      !(await pausable.paused()),
    'Unexpected pauser or paused default ISM',
  );
  if ('address' in pauser && typeof pauser.address === 'string')
    assert(
      eqAddress(pauser.address, current.pausable),
      'Pauser address mismatch',
    );
  const { action, router, routes } = current;
  let staged = setup.staged;
  if (staged?.replacement && eqAddress(staged.replacement, active))
    staged = undefined;
  if (staged?.router || staged?.replacement)
    assert(
      eqAddress(staged.active, active) && action === 'replace',
      `Resolve the outstanding replacement. ${STALE_STAGE}`,
    );
  if (action === 'none') return { action, active };
  const missing = domains.filter(({ name }) => !routes[name]);
  for (const { config, name } of missing)
    assert(staticChild(config), `Unsupported mutable child on ${name}`);
  const deploy = async (config: IsmConfig) =>
    (
      await factory.deploy({
        destination: chain,
        mailbox: mailboxAddress,
        config: structuredClone(config),
      })
    ).address;
  if (stage && !staged?.replacement) {
    const next: Stage = { active, additions: {} };
    if (action === 'replace') {
      let routing = staged?.router;
      if (routing) {
        const resumed = await inspectRouter(routing, routes);
        assert(
          resumed.action === 'none',
          `Staged router differs from the target. ${STALE_STAGE}`,
        );
      } else {
        routing = await deploy({
          ...target,
          domains: { ...target.domains, ...routes },
        });
        saveStage?.({ ...next, router: routing });
      }
      next.replacement = await deploy({
        type: IsmType.AGGREGATION,
        threshold: 2,
        modules: [routing, current.pausable],
      });
    } else {
      for (const { name, config } of missing)
        next.additions[name] = await deploy(config);
    }
    staged = next;
  }
  assert(
    staged && eqAddress(staged.active, active),
    'Stage the current ISM changes before exporting calls',
  );
  if (action === 'append') {
    const additions = [];
    for (const { name, id, config } of missing) {
      const ism: string = staged.additions[name];
      assert(
        ism && (await matches(ism, config)),
        `Missing or stale staged child for ${name}`,
      );
      additions.push({ domain: id, ism });
    }
    if (additions.length === 1) {
      await router.callStatic.set(additions[0].domain, additions[0].ism, {
        from: awIca,
      });
    } else {
      await router.callStatic.setIsms(additions, { from: awIca });
    }
    const data =
      additions.length === 1
        ? router.interface.encodeFunctionData('set', [
            additions[0].domain,
            additions[0].ism,
          ])
        : router.interface.encodeFunctionData('setIsms', [additions]);
    return {
      action,
      active,
      staged,
      additions,
      key: 'awIca' as const,
      call: { to: router.address, data },
    };
  }
  const replacement = staged.replacement;
  assert(
    replacement && !eqAddress(active, replacement),
    'Stage a replacement ISM',
  );
  const next = await inspect(replacement, routes);
  const wrapperAddress = await contracts.staticAggregationIsmFactory.getAddress(
    [next.router.address, current.pausable].sort(),
    2,
  );
  assert(
    eqAddress(wrapperAddress, replacement),
    'Expected the staged static aggregation ISM',
  );
  assert(
    next.action === 'none' && eqAddress(current.pausable, next.pausable),
    `Staged wrapper differs from the target. ${STALE_STAGE}`,
  );
  const controller = TimelockController__factory.connect(coreConfig, provider);
  const data = mailbox.interface.encodeFunctionData('setDefaultIsm', [
    replacement,
  ]);
  const salt = utils.keccak256(
    utils.defaultAbiCoder.encode(['address', 'address'], [active, replacement]),
  );
  const args = [mailbox.address, 0, data, constants.HashZero, salt] as const;
  const operationId = await controller.hashOperation(...args);
  assert(
    !(await controller.isOperation(operationId)),
    `Operation already scheduled or executed: ${operationId}`,
  );
  const delay = coreDelays.coreConfig;
  assert(setup.regularIca, 'Missing timelock proposer');
  await controller.callStatic.schedule(...args, delay, {
    from: setup.regularIca,
  });
  return {
    action,
    active,
    staged,
    key: 'regularIca' as const,
    operationId,
    delay,
    salt,
    call: {
      to: controller.address,
      data: controller.interface.encodeFunctionData('schedule', [
        ...args,
        delay,
      ]),
    },
  };
}

export async function prepareCoreIsmCalls(
  multiProvider: MultiProvider,
  setup: CoreSetup,
  mailboxAddress: string,
  plan: Awaited<ReturnType<typeof planCoreIsms>>,
) {
  if (!plan.call) return [];
  const { chain, daoIsm, coreConfig } = setup;
  assert(daoIsm && coreConfig, 'Missing core contracts');
  const mailbox = Mailbox__factory.connect(
    mailboxAddress,
    multiProvider.getProvider(chain),
  );
  assert(
    eqAddress(await mailbox.defaultIsm(), plan.active),
    'Mailbox changed since staging',
  );
  if (plan.action === 'replace')
    assert(
      eqAddress(await mailbox.owner(), coreConfig),
      'Mailbox is not owned by the config timelock',
    );
  const accounts = coreAccounts(chain, daoIsm, multiProvider);
  const config = accounts[plan.key];
  const origin = icaOwnerChain;
  const innerCalls = [plan.call];
  const gasLimit = await accounts.ica.estimateIcaHandleGas({
    origin,
    destination: chain,
    innerCalls,
    config,
  });
  const hookMetadata = formatStandardHookMetadata({
    gasLimit: gasLimit.toBigInt(),
    refundAddress: config.owner,
  });
  const tx = await accounts.ica.getCallRemote({
    chain: origin,
    destination: chain,
    innerCalls,
    config,
    hookMetadata,
  });
  assert(tx.to && tx.data && tx.value, 'Incomplete ICA transaction');
  return [
    {
      to: tx.to,
      data: tx.data,
      // Allow for price changes while collecting signatures. The IGP refunds the Safe.
      value: tx.value.mul(2).toString(),
      safe: config.owner,
      destination: chain,
      ...plan,
    },
  ];
}
