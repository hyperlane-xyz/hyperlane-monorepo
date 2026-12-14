import { rejects } from 'node:assert/strict';
import { expect } from 'chai';
import { providers, utils } from 'ethers';
import {
  IncrementalDomainRoutingIsmFactory__factory,
  InterchainAccountRouter__factory,
  Mailbox__factory,
  TimelockController__factory,
} from '@hyperlane-xyz/core';
import { assert, bytes32ToAddress, parseMessage } from '@hyperlane-xyz/utils';
import { getCore } from '../config/environments/mainnet3/core.js';
import { planCoreIsms, prepareCoreIsmCalls } from '../src/govern/core-ism.js';
import {
  ChainMap,
  IsmConfig,
  HyperlaneIsmFactory,
  IsmType,
  MultiProvider,
} from '@hyperlane-xyz/sdk';

import { DEPLOYER } from '../config/environments/mainnet3/owners.js';
import { getChain, getEnvAddresses } from '../config/registry.js';
import {
  CoreSetup,
  provisionCore,
  coreSetupSchema,
} from '../scripts/keys/core-setup.js';

// Local Anvil forks of Ethereum (18545) and Base (18546). No live signer.
(process.env.CORE_FORK_TEST === '1' ? describe : describe.skip)(
  'core provisioning on Base',
  function () {
    this.timeout(240000);
    const provider = new providers.JsonRpcProvider('http://127.0.0.1:18546');
    const ethereum = new providers.JsonRpcProvider('http://127.0.0.1:18545');
    const multiProvider = new MultiProvider({
      bsc: getChain('bsc'),
      arbitrum: getChain('arbitrum'),
      optimism: getChain('optimism'),
      base: {
        ...getChain('base'),
        blockExplorers: [],
        blocks: { confirmations: 1 },
      },
      ethereum: {
        ...getChain('ethereum'),
        blockExplorers: [],
        blocks: { confirmations: 1 },
      },
    });
    const setup: CoreSetup = {
      chain: 'base',
      recoveryKey: utils.getAddress(
        '0x1111111111111111111111111111111111111111',
      ),
    };
    let snapshot: string;
    let originSnapshot: string;
    const accounts: [providers.JsonRpcProvider, string][] = [];
    async function impersonate(
      fork: providers.JsonRpcProvider,
      account: string,
    ) {
      await fork.send('anvil_impersonateAccount', [account]);
      accounts.push([fork, account]);
      await fork.send('anvil_setBalance', [account, '0x56BC75E2D63100000']);
      return fork.getSigner(account);
    }
    before(async () => {
      for (const fork of [provider, ethereum])
        expect(await fork.send('web3_clientVersion', [])).to.match(/anvil/i);
      originSnapshot = await ethereum.send('evm_snapshot', []);
      snapshot = await provider.send('evm_snapshot', []);
      await provider.send('anvil_impersonateAccount', [DEPLOYER]);
      await provider.send('anvil_setBalance', [
        DEPLOYER,
        '0x56BC75E2D63100000',
      ]);
      multiProvider.setProviders({ base: provider, ethereum });
      multiProvider.setSigner('base', provider.getSigner(DEPLOYER));
    });
    after(async () => {
      for (const [fork, address] of accounts)
        await fork.send('anvil_stopImpersonatingAccount', [address]);
      if (originSnapshot) await ethereum.send('evm_revert', [originSnapshot]);
      if (snapshot) {
        await provider.send('anvil_stopImpersonatingAccount', [DEPLOYER]);
        await provider.send('evm_revert', [snapshot]);
      }
    });
    before(async () => {
      const writes: CoreSetup[] = [];
      const save = (state: CoreSetup) => writes.push({ ...state });
      await provisionCore(multiProvider, setup, 'accounts', save);
      await provisionCore(multiProvider, setup, 'controllers', save);
      expect(writes).to.have.length(7);
    });
    it('checks provisioned contracts without redeploying', async () => {
      const writes: CoreSetup[] = [];
      const save = (state: CoreSetup) => writes.push({ ...state });
      expect(setup.regularIca).not.to.equal(setup.awIca);
      expect(setup.coreConfig).not.to.equal(setup.coreUpgrade);
      const before = await provider.getTransactionCount(DEPLOYER);
      await provisionCore(multiProvider, setup, 'accounts', save);
      await provisionCore(multiProvider, setup, 'controllers', save);
      expect(writes).to.have.length(0);
      expect(await provider.getTransactionCount(DEPLOYER)).to.equal(before);
    });

    it('delivers an AW append and a delayed Regular replacement through v3', async () => {
      const addresses = getEnvAddresses('mainnet3');
      const base = addresses.base;
      const incremental = await multiProvider.handleDeploy(
        'base',
        new IncrementalDomainRoutingIsmFactory__factory(),
        [],
      );
      const factory = HyperlaneIsmFactory.fromAddressesMap(
        {
          base: {
            ...base,
            incrementalDomainRoutingIsmFactory: incremental.address,
          },
        },
        multiProvider,
      );
      const mailbox = Mailbox__factory.connect(base.mailbox, provider);
      const owner = await impersonate(provider, await mailbox.owner());
      const fromMailbox = await impersonate(provider, mailbox.address);
      const { awIca, coreConfig } = setup;
      assert(awIca && coreConfig, 'Missing core setup');
      const current = getCore().base;
      const wrapper = current.defaultIsm;
      assert(
        typeof wrapper !== 'string' && wrapper.type === IsmType.AGGREGATION,
        'Expected wrapper',
      );
      const [router, pauser] = wrapper.modules;
      assert(
        typeof router !== 'string' && router.type === IsmType.ROUTING,
        'Expected router',
      );
      const { ethereum: eth, arbitrum, optimism } = router.domains;
      const initial = await factory.deploy({
        destination: 'base',
        config: {
          ...wrapper,
          modules: [
            {
              type: IsmType.INCREMENTAL_ROUTING,
              owner: awIca,
              domains: { ethereum: eth },
            },
            pauser,
          ],
        },
      });
      await (
        await mailbox.connect(owner).setDefaultIsm(initial.address)
      ).wait();
      await (await mailbox.connect(owner).transferOwnership(coreConfig)).wait();
      const domains: ChainMap<IsmConfig> = {
        ethereum: eth,
        arbitrum,
        optimism,
      };
      const core = {
        base: {
          ...current,
          defaultIsm: { ...wrapper, modules: [{ ...router, domains }, pauser] },
        },
      };
      const plan = (
        stage: boolean,
        checkpoint?: (next: NonNullable<CoreSetup['staged']>) => void,
      ) =>
        planCoreIsms(
          multiProvider,
          setup,
          core,
          mailbox.address,
          factory,
          stage,
          checkpoint,
        );
      async function dispatch(action: 'append' | 'replace') {
        if (action === 'replace') {
          await rejects(
            plan(true, (next) => {
              setup.staged = coreSetupSchema.parse({
                ...setup,
                staged: next,
              }).staged;
              throw new Error('interrupted before wrapper');
            }),
            /interrupted before wrapper/,
          );
          expect(setup.staged?.router).to.be.a('string');
        }
        const before = await provider.getTransactionCount(DEPLOYER);
        const staged = await plan(true);
        if (action === 'replace')
          expect(await provider.getTransactionCount(DEPLOYER)).to.equal(
            before + 1,
          );
        setup.staged = coreSetupSchema.parse({
          ...setup,
          staged: staged.staged,
        }).staged;
        const checked = await plan(false);
        expect(checked.action).to.equal(action);
        const [tx] = await prepareCoreIsmCalls(
          multiProvider,
          setup,
          mailbox.address,
          checked,
        );
        const safe = await impersonate(ethereum, tx.safe);
        const receipt = await (
          await safe.sendTransaction({
            to: tx.to,
            data: tx.data,
            value: tx.value,
          })
        ).wait();
        const log = receipt.logs.find(
          (l) =>
            l.address.toLowerCase() ===
              addresses.ethereum.mailbox.toLowerCase() &&
            l.topics[0] === mailbox.interface.getEventTopic('Dispatch'),
        );
        assert(log, 'Missing Dispatch');
        const msg = parseMessage(mailbox.interface.parseLog(log).args.message);
        expect(bytes32ToAddress(msg.recipient).toLowerCase()).to.equal(
          base.interchainAccountRouterV3.toLowerCase(),
        );
        // Deliver exactly the emitted body at the Mailbox boundary on the second fork.
        const destination = InterchainAccountRouter__factory.connect(
          bytes32ToAddress(msg.recipient),
          fromMailbox,
        );
        await (
          await destination.handle(msg.origin, msg.sender, msg.body)
        ).wait();
        return checked;
      }
      const batch = await dispatch('append');
      expect(batch.additions).to.have.length(2);
      expect((await plan(false)).action).to.equal('none');
      domains.bsc = router.domains.bsc;
      await rejects(plan(false), /Missing or stale staged child/);
      const single = await dispatch('append');
      expect(single.additions).to.have.length(1);
      expect(await mailbox.defaultIsm()).to.equal(initial.address);
      expect((await plan(false)).action).to.equal('none');
      domains.ethereum = arbitrum;
      const replacement = await dispatch('replace');
      assert(
        replacement.operationId && replacement.call && replacement.staged,
        'Missing schedule',
      );
      const timelock = TimelockController__factory.connect(
        coreConfig,
        provider.getSigner(0),
      );
      expect(
        await timelock.isOperationPending(replacement.operationId),
      ).to.equal(true);
      const [to, value, data, predecessor, salt] =
        timelock.interface.decodeFunctionData(
          'schedule',
          replacement.call.data,
        );
      expect(await timelock.isOperationReady(replacement.operationId)).to.equal(
        false,
      );
      await rejects(
        timelock.callStatic.execute(to, value, data, predecessor, salt),
        /revert/i,
      );
      await rejects(plan(false), /already scheduled/);
      await provider.send('evm_increaseTime', [172800]);
      await provider.send('evm_mine', []);
      await (await timelock.execute(to, value, data, predecessor, salt)).wait();
      expect(await mailbox.defaultIsm()).to.equal(
        replacement.staged.replacement,
      );
      expect((await plan(false)).action).to.equal('none');
    });
  },
);
