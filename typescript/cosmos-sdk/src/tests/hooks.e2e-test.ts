import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';

import { AltVM, assertTransactionMetadata } from '@hyperlane-xyz/provider-sdk';
import { type ISigner } from '@hyperlane-xyz/provider-sdk/altvm';
import {
  type ArtifactDeployed,
  ArtifactState,
  type ArtifactWriter,
} from '@hyperlane-xyz/provider-sdk/artifact';
import {
  type DeployedHookAddress,
  type HookType,
  type IgpHookConfig,
  type MerkleTreeHookConfig,
} from '@hyperlane-xyz/provider-sdk/hook';
import {
  type AnnotatedTx,
  type TxReceipt,
} from '@hyperlane-xyz/provider-sdk/module';
import { ZERO_ADDRESS_HEX_32, assert } from '@hyperlane-xyz/utils';

import { type CosmosNativeSigner } from '../clients/signer.js';
import { CosmosHookArtifactManager } from '../hook/hook-artifact-manager.js';
import { CosmosIsmArtifactManager } from '../ism/ism-artifact-manager.js';
import { CosmosMailboxArtifactManager } from '../mailbox/mailbox-artifact-manager.js';
import { TEST_COSMOS_CHAIN_METADATA } from '../testing/constants.js';
import { createSigner } from '../testing/utils.js';

chai.use(chaiAsPromised);

describe('Cosmos Hooks Artifact API (e2e)', function () {
  this.timeout(100_000);

  let signer: ISigner<AnnotatedTx, TxReceipt>;
  let cosmosSigner: CosmosNativeSigner;
  let artifactManager: CosmosHookArtifactManager;
  let mailboxAddress: string;
  let denom: string;

  before(async () => {
    cosmosSigner = await createSigner('alice');
    signer = cosmosSigner;

    denom = 'uhyp';
    const domainId = 1234;
    const rpcUrls = cosmosSigner.getRpcUrls();

    // Setup: Create ISM and mailbox using artifact managers
    const ismArtifactManager = new CosmosIsmArtifactManager({
      chainName: TEST_COSMOS_CHAIN_METADATA.name,
      rpcUrls,
    });
    const ismWriter = ismArtifactManager.createWriter(
      AltVM.IsmType.TEST_ISM,
      cosmosSigner,
    );
    const [testIsm] = await ismWriter.create({
      config: { type: AltVM.IsmType.TEST_ISM },
    });

    const mailboxArtifactManager = new CosmosMailboxArtifactManager({
      chainName: TEST_COSMOS_CHAIN_METADATA.name,
      rpcUrls,
      domainId,
    });
    const mailboxWriter = mailboxArtifactManager.createWriter(
      'mailbox',
      cosmosSigner,
    );
    const [mailbox] = await mailboxWriter.create({
      config: {
        owner: cosmosSigner.getSignerAddress(),
        defaultIsm: testIsm,
        defaultHook: {
          deployed: { address: ZERO_ADDRESS_HEX_32 },
          artifactState: ArtifactState.UNDERIVED,
        },
        requiredHook: {
          deployed: { address: ZERO_ADDRESS_HEX_32 },
          artifactState: ArtifactState.UNDERIVED,
        },
      },
    });
    mailboxAddress = mailbox.deployed.address;

    // Create hook artifact manager
    artifactManager = new CosmosHookArtifactManager({
      chainName: TEST_COSMOS_CHAIN_METADATA.name,
      rpcUrls,
      nativeTokenDenom: denom,
      addresses: { mailbox: mailboxAddress },
    });
  });

  describe('Immutable Hooks', () => {
    const testCases: Array<{
      name: string;
      type: HookType;
      config: MerkleTreeHookConfig;
    }> = [
      {
        name: 'MerkleTree Hook',
        type: AltVM.HookType.MERKLE_TREE,
        config: { type: AltVM.HookType.MERKLE_TREE },
      },
    ];

    testCases.forEach(({ name, type, config }) => {
      describe(name, () => {
        it(`should create a ${type}`, async () => {
          const writer = artifactManager.createWriter(type, cosmosSigner);
          const [result, receipts] = await writer.create({ config });

          expect(result.artifactState).to.equal(ArtifactState.DEPLOYED);
          expect(result.config.type).to.equal(type);
          expect(result.deployed.address).to.be.a('string').and.not.be.empty;
          expect(receipts).to.be.an('array').with.length.greaterThan(0);
          receipts.forEach((receipt) => {
            expect(receipt['code']).to.equal(0);
          });
        });

        it(`should read a ${type}`, async () => {
          const writer = artifactManager.createWriter(type, cosmosSigner);
          const [deployedHook] = await writer.create({ config });

          const reader = artifactManager.createReader(type);
          const readHook = await reader.read(deployedHook.deployed.address);

          expect(readHook.artifactState).to.equal(ArtifactState.DEPLOYED);
          expect(readHook.config.type).to.equal(type);
          expect(readHook.deployed.address).to.equal(
            deployedHook.deployed.address,
          );
        });

        it('should return no transactions when calling update', async () => {
          const writer = artifactManager.createWriter(type, cosmosSigner);
          const [deployedHook] = await writer.create({ config });

          const txs = await writer.update(deployedHook);
          expect(txs).to.be.an('array').with.length(0);
        });
      });
    });
  });

  describe(AltVM.HookType.INTERCHAIN_GAS_PAYMASTER, () => {
    const baseConfig: IgpHookConfig = {
      type: AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
      owner: '',
      beneficiary: '',
      oracleKey: '',
      overhead: {
        '1234': 50000,
      },
      oracleConfig: {
        '1234': {
          gasPrice: '100',
          tokenExchangeRate: '1000000000000000000',
        },
      },
    };

    let igpWriter: ArtifactWriter<IgpHookConfig, DeployedHookAddress>;

    before(() => {
      const signerAddress = cosmosSigner.getSignerAddress();
      baseConfig.owner = signerAddress;
      baseConfig.beneficiary = signerAddress;
      baseConfig.oracleKey = signerAddress;

      igpWriter = artifactManager.createWriter(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        cosmosSigner,
      );
    });

    it('should create and read the provided config', async () => {
      const [igpHook, receipts] = await igpWriter.create({
        config: baseConfig,
      });

      expect(igpHook.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(igpHook.config.type).to.equal(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
      );
      expect(igpHook.deployed.address).to.be.a('string').and.not.be.empty;
      expect(receipts.length).to.be.greaterThan(1); // Create + gas configs
      receipts.forEach((receipt) => {
        expect(receipt['code']).to.equal(0);
      });

      const reader = artifactManager.createReader(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
      );
      const readHook = await reader.read(igpHook.deployed.address);

      expect(readHook.config.type).to.equal(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
      );
      expect(readHook.config.owner).to.equal(baseConfig.owner);
      expect(readHook.config.overhead['1234']).to.equal(50000);
      const oracleConfig = readHook.config.oracleConfig['1234'];
      assert(oracleConfig, 'Expected oracle config for domain 1234');
      expect(oracleConfig.gasPrice).to.equal('100');
      expect(oracleConfig.tokenExchangeRate).to.equal('1000000000000000000');
    });

    it('should transfer ownership during creation when owner differs from deployer', async () => {
      const bobSigner = await createSigner('bob');
      const bobAddress = bobSigner.getSignerAddress();
      const aliceAddress = cosmosSigner.getSignerAddress();

      // Create config with bob as owner (alice is the deployer)
      const configWithDifferentOwner: IgpHookConfig = {
        ...baseConfig,
        owner: bobAddress,
        beneficiary: bobAddress,
        oracleKey: bobAddress,
      };

      const [igpHook, receipts] = await igpWriter.create({
        config: configWithDifferentOwner,
      });

      expect(igpHook.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(igpHook.deployed.address).to.be.a('string').and.not.be.empty;

      // Should have extra receipt for ownership transfer (create + gas configs + ownership)
      // Expecting: 1 create + 1 gas config + 1 ownership = 3 receipts
      expect(receipts.length).to.equal(3);
      receipts.forEach((receipt) => {
        expect(receipt['code']).to.equal(0);
      });

      // Verify ownership was transferred by reading back the state
      const reader = artifactManager.createReader(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
      );
      const readHook = await reader.read(igpHook.deployed.address);

      // The owner should be bob, NOT alice (the deployer)
      expect(readHook.config.owner).to.equal(bobAddress);
      expect(readHook.config.owner).to.not.equal(aliceAddress);
    });

    it('should update the owner', async () => {
      const [igpHook] = await igpWriter.create({ config: baseConfig });

      const bobSigner = await createSigner('bob');
      const newOwner = bobSigner.getSignerAddress();

      const updatedConfig: ArtifactDeployed<
        IgpHookConfig,
        DeployedHookAddress
      > = {
        ...igpHook,
        config: {
          ...igpHook.config,
          owner: newOwner,
        },
      };

      const txs = await igpWriter.update(updatedConfig);

      expect(txs).to.be.an('array').with.length(1);
      const [tx] = txs;
      assert(tx, 'Expected an IGP owner update transaction');
      assertTransactionMetadata(tx, {
        chain: TEST_COSMOS_CHAIN_METADATA.name,
        sender: cosmosSigner.getSignerAddress(),
      });
      expect(tx.transaction['typeUrl']).to.include('MsgSetIgpOwner');
    });

    it('should add a new destination gas config', async () => {
      const [igpHook] = await igpWriter.create({ config: baseConfig });

      const DOMAIN_2 = 5678;
      const updatedConfig: ArtifactDeployed<
        IgpHookConfig,
        DeployedHookAddress
      > = {
        ...igpHook,
        config: {
          ...igpHook.config,
          overhead: {
            ...igpHook.config.overhead,
            [DOMAIN_2]: 70000,
          },
          oracleConfig: {
            ...igpHook.config.oracleConfig,
            [DOMAIN_2]: {
              gasPrice: '150',
              tokenExchangeRate: '1500000000000000000',
            },
          },
        },
      };

      const txs = await igpWriter.update(updatedConfig);

      expect(txs).to.be.an('array').with.length(1);
      const [tx] = txs;
      assert(tx, 'Expected a destination gas config update transaction');
      assertTransactionMetadata(tx, {
        chain: TEST_COSMOS_CHAIN_METADATA.name,
        sender: cosmosSigner.getSignerAddress(),
      });
      expect(tx.transaction['typeUrl']).to.include(
        'MsgSetDestinationGasConfig',
      );
    });

    it('should update an existing destination gas config', async () => {
      const [igpHook] = await igpWriter.create({ config: baseConfig });

      const DOMAIN_1 = 1234;
      const updatedConfig: ArtifactDeployed<
        IgpHookConfig,
        DeployedHookAddress
      > = {
        ...igpHook,
        config: {
          ...igpHook.config,
          overhead: {
            [DOMAIN_1]: 60000, // Updated from 50000
          },
          oracleConfig: {
            [DOMAIN_1]: {
              gasPrice: '200', // Updated from 100
              tokenExchangeRate: '2000000000000000000', // Updated
            },
          },
        },
      };

      const txs = await igpWriter.update(updatedConfig);

      expect(txs).to.be.an('array').with.length(1);
      const [tx] = txs;
      assert(tx, 'Expected a destination gas config update transaction');
      assertTransactionMetadata(tx, {
        chain: TEST_COSMOS_CHAIN_METADATA.name,
        sender: cosmosSigner.getSignerAddress(),
      });
      expect(tx.transaction['typeUrl']).to.include(
        'MsgSetDestinationGasConfig',
      );
    });

    it('should handle multiple updates at once', async () => {
      const [igpHook] = await igpWriter.create({ config: baseConfig });

      const bobSigner = await createSigner('bob');
      const newOwner = bobSigner.getSignerAddress();

      const DOMAIN_1 = 1234;
      const DOMAIN_2 = 5678;
      const updatedConfig: ArtifactDeployed<
        IgpHookConfig,
        DeployedHookAddress
      > = {
        ...igpHook,
        config: {
          ...igpHook.config,
          owner: newOwner, // Change owner
          overhead: {
            [DOMAIN_1]: 60000, // Update existing
            [DOMAIN_2]: 70000, // Add new
          },
          oracleConfig: {
            [DOMAIN_1]: {
              gasPrice: '200',
              tokenExchangeRate: '2000000000000000000',
            },
            [DOMAIN_2]: {
              gasPrice: '150',
              tokenExchangeRate: '1500000000000000000',
            },
          },
        },
      };

      const txs = await igpWriter.update(updatedConfig);

      // Verify we get the expected transactions (gas configs first, then owner)
      expect(txs).to.be.an('array').with.length(3);
      const [firstTx, secondTx, thirdTx] = txs;
      assert(
        firstTx && secondTx && thirdTx,
        'Expected three update transactions',
      );
      expect(firstTx.transaction['typeUrl']).to.include(
        'MsgSetDestinationGasConfig',
      );
      expect(secondTx.transaction['typeUrl']).to.include(
        'MsgSetDestinationGasConfig',
      );
      expect(thirdTx.transaction['typeUrl']).to.include('MsgSetIgpOwner');

      // Execute the transactions to verify they work
      for (const tx of txs) {
        assertTransactionMetadata(tx, {
          chain: TEST_COSMOS_CHAIN_METADATA.name,
          sender: cosmosSigner.getSignerAddress(),
        });
        const receipt = await signer.sendAndConfirmTransaction(tx.transaction);
        expect(receipt['code']).to.equal(0);
      }

      // Verify the updates were applied by reading back the state
      const reader = artifactManager.createReader(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
      );
      const readHook = await reader.read(igpHook.deployed.address);

      expect(readHook.config.owner).to.equal(newOwner);
      expect(readHook.config.overhead[DOMAIN_1]).to.equal(60000);
      expect(readHook.config.overhead[DOMAIN_2]).to.equal(70000);
      const oracleConfig1 = readHook.config.oracleConfig[DOMAIN_1];
      const oracleConfig2 = readHook.config.oracleConfig[DOMAIN_2];
      assert(oracleConfig1, `Expected oracle config for domain ${DOMAIN_1}`);
      assert(oracleConfig2, `Expected oracle config for domain ${DOMAIN_2}`);
      expect(oracleConfig1.gasPrice).to.equal('200');
      expect(oracleConfig2.gasPrice).to.equal('150');
    });
  });

  describe('readHook (Dynamic Hook Type Detection)', () => {
    const testCases: Array<{
      name: string;
      type: HookType;
      getConfig: () => MerkleTreeHookConfig | IgpHookConfig;
      verifyConfig: (
        readHook: ArtifactDeployed<any, DeployedHookAddress>,
      ) => void;
    }> = [
      {
        name: 'MerkleTree Hook',
        type: AltVM.HookType.MERKLE_TREE,
        getConfig: () => ({
          type: AltVM.HookType.MERKLE_TREE,
        }),
        verifyConfig: (readHook) => {
          expect(readHook.config.type).to.equal(AltVM.HookType.MERKLE_TREE);
        },
      },
      {
        name: 'IGP Hook',
        type: AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        getConfig: () => ({
          type: AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
          owner: cosmosSigner.getSignerAddress(),
          beneficiary: cosmosSigner.getSignerAddress(),
          oracleKey: cosmosSigner.getSignerAddress(),
          overhead: {
            '1234': 50000,
          },
          oracleConfig: {
            '1234': {
              gasPrice: '100',
              tokenExchangeRate: '1000000000000000000',
            },
          },
        }),
        verifyConfig: (readHook) => {
          expect(readHook.config.type).to.equal(
            AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
          );
          const igpHook = readHook as ArtifactDeployed<
            IgpHookConfig,
            DeployedHookAddress
          >;
          expect(igpHook.config.owner).to.equal(
            cosmosSigner.getSignerAddress(),
          );
          expect(igpHook.config.overhead['1234']).to.equal(50000);
          const oracleConfig = igpHook.config.oracleConfig['1234'];
          assert(oracleConfig, 'Expected oracle config for domain 1234');
          expect(oracleConfig.gasPrice).to.equal('100');
          expect(oracleConfig.tokenExchangeRate).to.equal(
            '1000000000000000000',
          );
        },
      },
    ];

    testCases.forEach(({ name, type, getConfig, verifyConfig }) => {
      it(`should read ${name} without specifying type`, async () => {
        const config = getConfig();
        const writer = artifactManager.createWriter(type, cosmosSigner);
        const [deployedHook] = await writer.create({ config });

        const readHook = await artifactManager.readHook(
          deployedHook.deployed.address,
        );

        expect(readHook.artifactState).to.equal(ArtifactState.DEPLOYED);
        expect(readHook.deployed.address).to.equal(
          deployedHook.deployed.address,
        );
        verifyConfig(readHook);
      });
    });

    it('should throw an error for an invalid hook address', async () => {
      const invalidAddress = 'osmo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqmcn030';

      await expect(artifactManager.readHook(invalidAddress)).to.be.rejectedWith(
        'is not a Cosmos hook',
      );
    });
  });
});
