import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers.js';
import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { constants } from 'ethers';
import hre from 'hardhat';
import sinon from 'sinon';

import {
  Mailbox__factory,
  ProxyAdmin,
  ProxyAdmin__factory,
  QuotedCalls__factory,
  TestRecipient__factory,
  TimelockController__factory,
  ValidatorAnnounce__factory,
} from '@hyperlane-xyz/core';
import { assert, eqAddress, objMap } from '@hyperlane-xyz/utils';

import { TestChainName } from '../consts/testChains.js';
import { HookConfig, HookType } from '../hook/types.js';
import { HyperlaneIsmFactory } from '../ism/HyperlaneIsmFactory.js';
import { IsmConfig, IsmType } from '../ism/types.js';
import { MultiProvider } from '../providers/MultiProvider.js';
import { AnnotatedEV5Transaction } from '../providers/ProviderType.js';
import { contractDouble } from '../test/contractDouble.js';
import { randomAddress, testCoreConfig } from '../test/testUtils.js';
import { normalizeConfig } from '../utils/ism.js';

import { EvmCoreModule } from './EvmCoreModule.js';
import { HyperlaneCoreDeployer } from './HyperlaneCoreDeployer.js';
import { PERMIT2_ADDRESS } from './contracts.js';
import {
  CoreConfig,
  CoreConfigHookFieldKey,
  shouldDeployQuotedCalls,
} from './types.js';

chai.use(chaiAsPromised);

describe('EvmCoreModule', async () => {
  const CHAIN = TestChainName.test4;
  const DELAY = 1892391283182;
  let config: CoreConfig;
  let signer: SignerWithAddress;
  let multiProvider: MultiProvider;
  let evmCoreModule: EvmCoreModule;
  let proxyAdminContract: any;
  let mailboxContract: any;
  let validatorAnnounceContract: any;
  let quotedCallsContract: any;
  let testRecipientContract: any;
  let timelockControllerContract: any;
  async function sendTxs(txs: AnnotatedEV5Transaction[]) {
    for (const tx of txs) {
      await multiProvider.sendTransaction(CHAIN, tx);
    }
  }
  before(async () => {
    [signer] = await hre.ethers.getSigners();
    multiProvider = MultiProvider.createTestMultiProvider({ signer });
    config = {
      ...testCoreConfig([CHAIN])[CHAIN],
      owner: signer.address,
      upgrade: {
        timelock: {
          delay: DELAY,
          roles: {
            executor: signer.address,
            proposer: signer.address,
          },
        },
      },
    };

    evmCoreModule = await EvmCoreModule.create({
      chain: CHAIN,
      config,
      multiProvider,
    });

    const {
      proxyAdmin,
      mailbox,
      validatorAnnounce,
      quotedCalls,
      testRecipient,
      timelockController,
    } = evmCoreModule.serialize();

    proxyAdminContract = ProxyAdmin__factory.connect(
      proxyAdmin!,
      multiProvider.getProvider(CHAIN),
    );

    mailboxContract = Mailbox__factory.connect(
      mailbox!,
      multiProvider.getProvider(CHAIN),
    );

    validatorAnnounceContract = ValidatorAnnounce__factory.connect(
      validatorAnnounce!,
      multiProvider.getProvider(CHAIN),
    );

    quotedCallsContract = QuotedCalls__factory.connect(
      quotedCalls!,
      multiProvider.getProvider(CHAIN),
    );

    testRecipientContract = TestRecipient__factory.connect(
      testRecipient!,
      multiProvider.getProvider(CHAIN),
    );

    timelockControllerContract = TimelockController__factory.connect(
      timelockController!,
      multiProvider.getProvider(CHAIN),
    );
  });

  describe('Create', async () => {
    it('should create deploy an ICA', () => {
      const { interchainAccountRouter } = evmCoreModule.serialize();
      expect(interchainAccountRouter).to.exist;
    });

    it('should deploy ISM factories', () => {
      // Each ISM factory is a contract that is deployed by the core module
      // Ignore IGP because it's not part of the default config
      const { interchainGasPaymaster: _, ...coreContracts } =
        evmCoreModule.serialize();

      objMap(coreContracts as any, (_, address) => {
        expect(address).to.exist;
        expect(address).to.not.equal(constants.AddressZero);
      });
    });

    it('should deploy proxyAdmin', () => {
      expect(evmCoreModule.serialize().proxyAdmin).to.exist;
    });

    it('should set proxyAdmin owner to deployer', async () => {
      expect(await proxyAdminContract.owner()).to.equal(signer.address);
    });

    it('should deploy mailbox', async () => {
      const mailboxAddress = evmCoreModule.serialize().mailbox;
      expect(mailboxAddress).to.exist;

      // Check that it's actually a mailbox by calling one of it's methods
      expect(await mailboxContract.localDomain()).to.equal(
        multiProvider.getDomainId(CHAIN),
      );
    });

    it('should set mailbox owner to config owner', async () => {
      expect(await mailboxContract.owner()).to.equal(config.owner);
    });

    it('should recover a mailbox owned by its configured owner override', async () => {
      const [, topLevelOwner, mailboxOwner] = await hre.ethers.getSigners();
      const ownerOverrideConfig: CoreConfig = {
        ...config,
        owner: topLevelOwner.address,
        defaultIsm: await mailboxContract.defaultIsm(),
        defaultHook: await mailboxContract.defaultHook(),
        requiredHook: await mailboxContract.requiredHook(),
        ownerOverrides: {
          ...config.ownerOverrides,
          mailbox: mailboxOwner.address,
        },
      };
      const ismFactory = HyperlaneIsmFactory.fromAddressesMap(
        { [CHAIN]: evmCoreModule.serialize() },
        multiProvider,
      );
      const deployer = new HyperlaneCoreDeployer(multiProvider, ismFactory);
      const proxyAdmin = await deployer.deployContract(CHAIN, 'proxyAdmin', []);
      const params = {
        config: ownerOverrideConfig,
        proxyAdmin: proxyAdmin.address,
        coreDeployer: deployer,
        multiProvider,
        chain: CHAIN,
      };

      const initial = await EvmCoreModule.deployMailbox(params);
      const recovered = await EvmCoreModule.deployMailbox(params);

      expect(recovered.address).to.equal(initial.address);
      expect(await recovered.owner()).to.equal(mailboxOwner.address);
    });

    it('should deploy mailbox default Ism', async () => {
      expect(await mailboxContract.defaultIsm()).to.not.equal(
        constants.AddressZero,
      );
    });

    it('should deploy mailbox default hook', async () => {
      expect(await mailboxContract.defaultHook()).to.not.equal(
        constants.AddressZero,
      );
    });

    it('should deploy mailbox required hook', async () => {
      expect(await mailboxContract.requiredHook()).to.not.equal(
        constants.AddressZero,
      );
    });

    it('should deploy validatorAnnounce', async () => {
      expect(evmCoreModule.serialize().validatorAnnounce).to.exist;
      expect(await validatorAnnounceContract.owner()).to.equal(signer.address);
    });

    it('should deploy quotedCalls with canonical permit2', async () => {
      expect(evmCoreModule.serialize().quotedCalls).to.exist;
      expect(await quotedCallsContract.PERMIT2()).to.equal(PERMIT2_ADDRESS);
    });

    it('should deploy quotedCalls with custom permit2', async () => {
      const customPermit2 = randomAddress();
      const module = await EvmCoreModule.create({
        chain: CHAIN,
        config: { ...config, permit2: customPermit2 },
        multiProvider,
      });
      const { quotedCalls: qcAddress } = module.serialize();
      expect(qcAddress).to.exist;
      const qc = QuotedCalls__factory.connect(
        qcAddress!,
        multiProvider.getProvider(CHAIN),
      );
      expect(eqAddress(await qc.PERMIT2(), customPermit2)).to.be.true;
    });

    it('should skip quotedCalls when disabled', async () => {
      const module = await EvmCoreModule.create({
        chain: CHAIN,
        config: { ...config, deployQuotedCalls: false },
        multiProvider,
      });

      expect(module.serialize().quotedCalls).to.be.undefined;
    });

    it('should deploy testRecipient', async () => {
      expect(evmCoreModule.serialize().testRecipient).to.exist;
      expect(await testRecipientContract.owner()).to.equal(signer.address);
    });

    it('should deploy timelock if upgrade is set', async () => {
      expect(evmCoreModule.serialize().timelockController).to.exist;
      expect(await timelockControllerContract.getMinDelay()).to.equal(DELAY);
    });
  });

  describe(`${EvmCoreModule.prototype.update.name} (Ism Updates)`, async () => {
    const ismConfigToUpdate: IsmConfig[] = [
      {
        type: IsmType.TRUSTED_RELAYER,
        relayer: randomAddress(),
      },
      {
        type: IsmType.FALLBACK_ROUTING,
        owner: randomAddress(),
        domains: {},
      },
      {
        type: IsmType.PAUSABLE,
        owner: randomAddress(),
        paused: false,
      },
    ];

    it('should deploy and set a new defaultIsm', async () => {
      for (const ismConfig of ismConfigToUpdate) {
        const evmCoreModuleInstance = new EvmCoreModule(multiProvider, {
          chain: CHAIN,
          config,
          addresses: {
            ...evmCoreModule.serialize(),
          },
        });

        const expectedConfig: CoreConfig = {
          ...(await evmCoreModuleInstance.read()),
          defaultIsm: ismConfig,
        };
        await sendTxs(await evmCoreModuleInstance.update(expectedConfig));
        const updatedDefaultIsm = normalizeConfig(
          (await evmCoreModuleInstance.read()).defaultIsm,
        );

        expect(updatedDefaultIsm).to.deep.equal(ismConfig);
      }
    });

    it('should not deploy and set a new Ism if the config is the same', async () => {
      const evmCoreModuleInstance = new EvmCoreModule(multiProvider, {
        chain: CHAIN,
        config,
        addresses: {
          ...evmCoreModule.serialize(),
        },
      });

      const existingConfig: CoreConfig = await evmCoreModuleInstance.read();
      const updateTxs = await evmCoreModuleInstance.update(existingConfig);

      expect(updateTxs.length).to.equal(0);
    });

    it('should not auto-deploy missing quotedCalls when disabled', async () => {
      const { quotedCalls: _, ...addresses } = evmCoreModule.serialize();
      const evmCoreModuleInstance = new EvmCoreModule(multiProvider, {
        chain: CHAIN,
        config: { ...config, deployQuotedCalls: false },
        addresses,
      });

      const existingConfig: CoreConfig = await evmCoreModuleInstance.read();
      const updateTxs = await evmCoreModuleInstance.update({
        ...existingConfig,
        deployQuotedCalls: false,
      });

      expect(updateTxs.length).to.equal(0);
      expect(evmCoreModuleInstance.serialize().quotedCalls).to.be.undefined;
    });

    it('should not deploy quotedCalls when the on-chain read fails', async () => {
      const { quotedCalls: _, ...addresses } = evmCoreModule.serialize();
      const evmCoreModuleInstance = new EvmCoreModule(multiProvider, {
        chain: CHAIN,
        config,
        addresses,
      });
      expect(shouldDeployQuotedCalls(config)).to.be.true;

      const nonceBefore = await signer.getTransactionCount();
      const deploySpy = sinon.spy(
        HyperlaneCoreDeployer.prototype,
        'deployQuotedCalls',
      );
      const connectStub = sinon.stub(ProxyAdmin__factory, 'connect').returns(
        contractDouble<ProxyAdmin>({
          owner: () =>
            Promise.reject(new Error('ProxyAdmin owner read failed')),
        }),
      );

      try {
        await expect(evmCoreModuleInstance.update(config)).to.be.rejectedWith(
          'ProxyAdmin owner read failed',
        );
        expect(deploySpy.notCalled).to.be.true;
      } finally {
        connectStub.restore();
        deploySpy.restore();
      }

      expect(await signer.getTransactionCount()).to.equal(nonceBefore);
      expect(evmCoreModuleInstance.serialize().quotedCalls).to.be.undefined;
    });

    it('should deploy missing quotedCalls once when enabled', async () => {
      const { quotedCalls: _, ...addresses } = evmCoreModule.serialize();
      const evmCoreModuleInstance = new EvmCoreModule(multiProvider, {
        chain: CHAIN,
        config,
        addresses,
      });
      const expectedConfig: CoreConfig = await evmCoreModuleInstance.read();
      expect(shouldDeployQuotedCalls(expectedConfig)).to.be.true;

      const deploySpy = sinon.spy(
        HyperlaneCoreDeployer.prototype,
        'deployQuotedCalls',
      );

      try {
        await evmCoreModuleInstance.update(expectedConfig);
        expect(deploySpy.calledOnce).to.be.true;

        const { quotedCalls } = evmCoreModuleInstance.serialize();
        assert(quotedCalls, 'Expected quotedCalls to be deployed');
        const qc = QuotedCalls__factory.connect(
          quotedCalls,
          multiProvider.getProvider(CHAIN),
        );
        expect(await qc.PERMIT2()).to.equal(PERMIT2_ADDRESS);

        await evmCoreModuleInstance.update(expectedConfig);
        expect(deploySpy.calledOnce).to.be.true;
        expect(evmCoreModuleInstance.serialize().quotedCalls).to.equal(
          quotedCalls,
        );
      } finally {
        deploySpy.restore();
      }
    });

    it('should update a mutable Ism', async () => {
      const evmCoreModule = await EvmCoreModule.create({
        multiProvider,
        chain: CHAIN,
        config: {
          ...config,
          defaultIsm: {
            type: IsmType.ROUTING,
            owner: signer.address,
            domains: {},
          },
        },
      });

      const defaultIsmToUpdate: IsmConfig = normalizeConfig({
        type: IsmType.ROUTING,
        owner: signer.address,
        domains: {
          test2: { type: IsmType.TEST_ISM },
        },
      });
      const updates = await evmCoreModule.update({
        ...config,
        defaultIsm: defaultIsmToUpdate,
      });

      expect(updates.length).to.equal(1);
      await sendTxs(updates);

      const latestDefaultIsmConfig = normalizeConfig(
        (await evmCoreModule.read()).defaultIsm,
      );
      expect(latestDefaultIsmConfig).to.deep.equal(defaultIsmToUpdate);
    });

    it('should update the owner only if they are different', async () => {
      const evmCoreModule = await EvmCoreModule.create({
        chain: CHAIN,
        config,
        multiProvider,
      });
      const newOwner = randomAddress();
      let latestConfig = normalizeConfig(await evmCoreModule.read());
      expect(latestConfig.owner).to.not.equal(newOwner);

      await sendTxs(
        await evmCoreModule.update({
          ...config,
          owner: newOwner,
        }),
      );

      latestConfig = normalizeConfig(await evmCoreModule.read());
      expect(latestConfig.owner).to.equal(newOwner);

      // No op if the same owner
      const txs = await evmCoreModule.update({
        ...config,
        owner: newOwner,
      });
      expect(txs.length).to.equal(0);
    });
  });

  describe(`${EvmCoreModule.prototype.update.name} (Hook Updates)`, async () => {
    const hookFields: CoreConfigHookFieldKey[] = [
      'requiredHook',
      'defaultHook',
    ];

    const testHookUpdate = async (
      hookType: CoreConfigHookFieldKey,
      newHookConfig: HookConfig,
      hookAddressGetter: () => Promise<string>,
    ) => {
      const evmCoreModuleInstance = new EvmCoreModule(multiProvider, {
        chain: CHAIN,
        config,
        addresses: {
          ...evmCoreModule.serialize(),
        },
      });

      const expectedConfig: CoreConfig = {
        ...(await evmCoreModuleInstance.read()),
        [hookType]: newHookConfig,
      };

      const updateTxs = await evmCoreModuleInstance.update(expectedConfig);
      expect(updateTxs.length).to.be.greaterThan(0);

      await sendTxs(updateTxs);

      const updatedConfig = await evmCoreModuleInstance.read();
      expect(updatedConfig[hookType]).to.not.equal(constants.AddressZero);

      // Verify the hook was actually updated by checking the mailbox
      const newHookAddress = await hookAddressGetter();
      expect(newHookAddress).to.not.equal(constants.AddressZero);
    };

    const hookAddressGetters: Record<
      CoreConfigHookFieldKey,
      () => Promise<string>
    > = {
      requiredHook: () => mailboxContract.requiredHook(),
      defaultHook: () => mailboxContract.defaultHook(),
    };

    for (const hookField of hookFields) {
      it(`should update the ${hookField}`, async () => {
        const newHookConfig: HookConfig = {
          type: HookType.ROUTING,
          domains: {},
          owner: signer.address,
        };

        await testHookUpdate(
          hookField,
          newHookConfig,
          hookAddressGetters[hookField],
        );
      });

      it(`should deploy a new ${hookField} when config requires new deployment`, async () => {
        const evmCoreModuleInstance = new EvmCoreModule(multiProvider, {
          chain: CHAIN,
          config,
          addresses: {
            ...evmCoreModule.serialize(),
          },
        });

        // Get the current hook address before update
        const initialConfig = await evmCoreModuleInstance.read();
        const currentHookAddress = await hookAddressGetters[hookField]();

        // Create a different hook config that requires deployment
        const newHookConfig: HookConfig = {
          type: HookType.PROTOCOL_FEE,
          maxProtocolFee: '100000000000000000', // 0.1 ether in wei
          protocolFee: '50000000000000000', // 0.05 ether in wei
          beneficiary: randomAddress(),
          owner: signer.address,
        };

        const expectedConfig: CoreConfig = {
          ...initialConfig,
          [hookField]: newHookConfig,
        };

        const updateTxs = await evmCoreModuleInstance.update(expectedConfig);
        expect(updateTxs.length).to.be.greaterThan(0);

        await sendTxs(updateTxs);

        const newHookAddress = await hookAddressGetters[hookField]();
        expect(newHookAddress).to.not.equal(currentHookAddress);
        expect(newHookAddress).to.not.equal(constants.AddressZero);
      });
    }

    it('should not update hooks if config is the same', async () => {
      const evmCoreModuleInstance = new EvmCoreModule(multiProvider, {
        chain: CHAIN,
        config,
        addresses: {
          ...evmCoreModule.serialize(),
        },
      });

      const existingConfig: CoreConfig = await evmCoreModuleInstance.read();
      const updateTxs = await evmCoreModuleInstance.update(existingConfig);

      expect(updateTxs.length).to.equal(0);
    });
  });
});
