import { expect } from 'chai';

import { AltVM, assertTransactionMetadata } from '@hyperlane-xyz/provider-sdk';
import { ISigner } from '@hyperlane-xyz/provider-sdk/altvm';
import {
  ArtifactDeployed,
  ArtifactState,
} from '@hyperlane-xyz/provider-sdk/artifact';
import {
  DeployedHookAddress,
  IgpHookConfig,
  MerkleTreeHookConfig,
} from '@hyperlane-xyz/provider-sdk/hook';
import { AnnotatedTx, TxReceipt } from '@hyperlane-xyz/provider-sdk/module';
import { assert, eqAddressRadix } from '@hyperlane-xyz/utils';

import { RadixSigner } from '../clients/signer.js';
import { RadixHookArtifactManager } from '../hook/hook-artifact-manager.js';
import {
  DEFAULT_E2E_TEST_TIMEOUT,
  TEST_RADIX_BURN_ADDRESS,
  TEST_RADIX_DEPLOYER_ADDRESS,
  TEST_RADIX_PRIVATE_KEY,
} from '../testing/constants.js';

import { DEPLOYED_TEST_CHAIN_METADATA } from './e2e-test.setup.js';

describe('Radix Hooks (e2e)', function () {
  this.timeout(DEFAULT_E2E_TEST_TIMEOUT);

  let radixSigner: RadixSigner;
  let providerSdkSigner: ISigner<AnnotatedTx, TxReceipt>;
  let artifactManager: RadixHookArtifactManager;

  const DOMAIN_1 = 42;
  const DOMAIN_2 = 96;

  before(async () => {
    radixSigner = await RadixSigner.connectWithSigner(
      DEPLOYED_TEST_CHAIN_METADATA,
      TEST_RADIX_PRIVATE_KEY,
    );

    providerSdkSigner = radixSigner;

    const gateway = (radixSigner as any).gateway;
    const base = (radixSigner as any).base;
    const nativeTokenDenom =
      DEPLOYED_TEST_CHAIN_METADATA.nativeToken?.denom ?? 'xrd';
    // Use deployer address as mailbox for testing purposes
    const mailboxAddress = TEST_RADIX_DEPLOYER_ADDRESS;
    artifactManager = new RadixHookArtifactManager(
      {
        chainName: DEPLOYED_TEST_CHAIN_METADATA.name,
        nativeTokenDenom,
        addresses: { mailbox: mailboxAddress },
      },
      gateway,
      base,
    );
  });

  describe('MerkleTree Hook', () => {
    it('should create a MerkleTree hook', async () => {
      const config: MerkleTreeHookConfig = {
        type: AltVM.HookType.MERKLE_TREE,
      };

      const writer = artifactManager.createWriter(
        AltVM.HookType.MERKLE_TREE,
        radixSigner,
      );
      const [result, receipts] = await writer.create({ config });

      expect(result.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(result.config.type).to.equal(AltVM.HookType.MERKLE_TREE);
      expect(result.deployed.address).to.be.a('string').and.not.be.empty;
      expect(receipts).to.be.an('array').with.length.greaterThan(0);
    });

    it('should read a MerkleTree hook', async () => {
      const config: MerkleTreeHookConfig = {
        type: AltVM.HookType.MERKLE_TREE,
      };

      const writer = artifactManager.createWriter(
        AltVM.HookType.MERKLE_TREE,
        radixSigner,
      );
      const [deployedHook] = await writer.create({ config });

      const reader = artifactManager.createReader(AltVM.HookType.MERKLE_TREE);
      const readHook = await reader.read(deployedHook.deployed.address);

      expect(readHook.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(readHook.config.type).to.equal(AltVM.HookType.MERKLE_TREE);
      expect(readHook.deployed.address).to.equal(deployedHook.deployed.address);
    });

    it('should return no transactions when calling update on MerkleTree hook', async () => {
      const config: MerkleTreeHookConfig = {
        type: AltVM.HookType.MERKLE_TREE,
      };

      const writer = artifactManager.createWriter(
        AltVM.HookType.MERKLE_TREE,
        radixSigner,
      );
      const [deployedHook] = await writer.create({ config });

      // MerkleTree hooks are immutable
      const txs = await writer.update(deployedHook);
      expect(txs).to.be.an('array').with.length(0);
    });
  });

  describe('IGP Hook', () => {
    it('should create an IGP hook', async () => {
      const config: IgpHookConfig = {
        type: AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        beneficiary: TEST_RADIX_DEPLOYER_ADDRESS,
        oracleKey: TEST_RADIX_DEPLOYER_ADDRESS,
        overhead: {
          [DOMAIN_1]: 50000,
          [DOMAIN_2]: 100000,
        },
        oracleConfig: {
          [DOMAIN_1]: {
            gasPrice: '1000000000',
            tokenExchangeRate: '10000000000',
          },
          [DOMAIN_2]: {
            gasPrice: '2000000000',
            tokenExchangeRate: '15000000000',
          },
        },
      };

      const writer = artifactManager.createWriter(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        radixSigner,
      );
      const [result, receipts] = await writer.create({ config });

      expect(result.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(result.config.type).to.equal(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
      );
      expect(result.deployed.address).to.be.a('string').and.not.be.empty;
      expect(receipts).to.be.an('array').with.length.greaterThan(0);
    });

    it('should read an IGP hook', async () => {
      const config: IgpHookConfig = {
        type: AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        beneficiary: TEST_RADIX_DEPLOYER_ADDRESS,
        oracleKey: TEST_RADIX_DEPLOYER_ADDRESS,
        overhead: {
          [DOMAIN_1]: 50000,
        },
        oracleConfig: {
          [DOMAIN_1]: {
            gasPrice: '1000000000',
            tokenExchangeRate: '10000000000',
          },
        },
      };

      const writer = artifactManager.createWriter(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        radixSigner,
      );
      const [deployedHook] = await writer.create({ config });

      const reader = artifactManager.createReader(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
      );
      const readHook = await reader.read(deployedHook.deployed.address);

      expect(readHook.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(readHook.config.type).to.equal(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
      );
      expect(readHook.deployed.address).to.equal(deployedHook.deployed.address);

      // Verify config matches (excluding beneficiary/oracleKey which are placeholders)
      expect(readHook.config.owner).to.equal(config.owner);
      expect(readHook.config.overhead).to.deep.equal(config.overhead);

      // Verify oracle config (note: tokenDecimals is not stored on-chain for Radix)
      const readOracleConfig = readHook.config.oracleConfig[DOMAIN_1];
      const expectedOracleConfig = config.oracleConfig[DOMAIN_1];
      assert(readOracleConfig, `Missing oracle config for domain ${DOMAIN_1}`);
      assert(
        expectedOracleConfig,
        `Missing expected oracle config for domain ${DOMAIN_1}`,
      );
      expect(readOracleConfig.gasPrice).to.equal(expectedOracleConfig.gasPrice);
      expect(readOracleConfig.tokenExchangeRate).to.equal(
        expectedOracleConfig.tokenExchangeRate,
      );
    });

    it('should create IGP hook with specified owner different from signer', async () => {
      const config: IgpHookConfig = {
        type: AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        owner: TEST_RADIX_BURN_ADDRESS, // Different from signer
        beneficiary: TEST_RADIX_DEPLOYER_ADDRESS,
        oracleKey: TEST_RADIX_DEPLOYER_ADDRESS,
        overhead: {
          [DOMAIN_1]: 50000,
        },
        oracleConfig: {
          [DOMAIN_1]: {
            gasPrice: '1000000000',
            tokenExchangeRate: '10000000000',
          },
        },
      };

      const writer = artifactManager.createWriter(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        radixSigner,
      );
      const [deployedHook] = await writer.create({ config });

      const reader = artifactManager.createReader(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
      );
      const readHook = await reader.read(deployedHook.deployed.address);

      // Verify ownership was transferred
      expect(eqAddressRadix(readHook.config.owner, TEST_RADIX_BURN_ADDRESS)).to
        .be.true;
    });

    it('should update IGP hook gas configs', async () => {
      const initialConfig: IgpHookConfig = {
        type: AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        beneficiary: TEST_RADIX_DEPLOYER_ADDRESS,
        oracleKey: TEST_RADIX_DEPLOYER_ADDRESS,
        overhead: {
          [DOMAIN_1]: 50000,
        },
        oracleConfig: {
          [DOMAIN_1]: {
            gasPrice: '1000000000',
            tokenExchangeRate: '10000000000',
          },
        },
      };

      const writer = artifactManager.createWriter(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        radixSigner,
      );
      const [deployedHook] = await writer.create({ config: initialConfig });

      // Update with new gas config
      const updatedConfig: ArtifactDeployed<
        IgpHookConfig,
        DeployedHookAddress
      > = {
        ...deployedHook,
        config: {
          ...deployedHook.config,
          overhead: {
            [DOMAIN_1]: 60000, // Changed
            [DOMAIN_2]: 100000, // New domain
          },
          oracleConfig: {
            [DOMAIN_1]: {
              gasPrice: '2000000000', // Changed
              tokenExchangeRate: '12000000000', // Changed
            },
            [DOMAIN_2]: {
              gasPrice: '3000000000',
              tokenExchangeRate: '15000000000',
            },
          },
        },
      };

      const txs = await writer.update(updatedConfig);
      expect(txs).to.be.an('array').with.length.greaterThan(0);

      // Execute the update transactions
      for (const tx of txs) {
        assertTransactionMetadata(tx, {
          chain: DEPLOYED_TEST_CHAIN_METADATA.name,
          sender: radixSigner.getSignerAddress(),
        });
        await providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
      }

      // Verify the updates
      const reader = artifactManager.createReader(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
      );
      const readHook = await reader.read(deployedHook.deployed.address);

      expect(readHook.config.overhead[DOMAIN_1]).to.equal(60000);
      expect(readHook.config.overhead[DOMAIN_2]).to.equal(100000);
      const domain1OracleConfig = readHook.config.oracleConfig[DOMAIN_1];
      const domain2OracleConfig = readHook.config.oracleConfig[DOMAIN_2];
      assert(
        domain1OracleConfig,
        `Missing oracle config for domain ${DOMAIN_1}`,
      );
      assert(
        domain2OracleConfig,
        `Missing oracle config for domain ${DOMAIN_2}`,
      );
      expect(domain1OracleConfig.gasPrice).to.equal('2000000000');
      expect(domain2OracleConfig.gasPrice).to.equal('3000000000');
    });

    it('should transfer ownership of IGP hook via update', async () => {
      const initialConfig: IgpHookConfig = {
        type: AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        beneficiary: TEST_RADIX_DEPLOYER_ADDRESS,
        oracleKey: TEST_RADIX_DEPLOYER_ADDRESS,
        overhead: {
          [DOMAIN_1]: 50000,
        },
        oracleConfig: {
          [DOMAIN_1]: {
            gasPrice: '1000000000',
            tokenExchangeRate: '10000000000',
          },
        },
      };

      const writer = artifactManager.createWriter(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        radixSigner,
      );
      const [deployedHook] = await writer.create({ config: initialConfig });

      // Update ownership
      const updatedConfig: ArtifactDeployed<
        IgpHookConfig,
        DeployedHookAddress
      > = {
        ...deployedHook,
        config: {
          ...deployedHook.config,
          owner: TEST_RADIX_BURN_ADDRESS,
        },
      };

      const txs = await writer.update(updatedConfig);
      expect(txs).to.be.an('array').with.length.greaterThan(0);

      // Execute the update transactions
      for (const tx of txs) {
        assertTransactionMetadata(tx, {
          chain: DEPLOYED_TEST_CHAIN_METADATA.name,
          sender: radixSigner.getSignerAddress(),
        });
        await providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
      }

      // Verify ownership transfer
      const reader = artifactManager.createReader(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
      );
      const readHook = await reader.read(deployedHook.deployed.address);

      expect(eqAddressRadix(readHook.config.owner, TEST_RADIX_BURN_ADDRESS)).to
        .be.true;
    });

    it('should return no update transactions when config is unchanged', async () => {
      const config: IgpHookConfig = {
        type: AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        beneficiary: TEST_RADIX_DEPLOYER_ADDRESS,
        oracleKey: TEST_RADIX_DEPLOYER_ADDRESS,
        overhead: {
          [DOMAIN_1]: 50000,
        },
        oracleConfig: {
          [DOMAIN_1]: {
            gasPrice: '1000000000',
            tokenExchangeRate: '10000000000',
          },
        },
      };

      const writer = artifactManager.createWriter(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        radixSigner,
      );
      const [deployedHook] = await writer.create({ config });

      // Try to update with same config
      const txs = await writer.update(deployedHook);
      expect(txs).to.be.an('array').with.length(0);
    });

    it('should update gas configs AND transfer ownership (ownership last)', async () => {
      // This test exposes the bug where ownership transfer happens before gas config updates
      // The ownership transfer MUST be the last transaction, otherwise the gas config
      // updates will fail because the signer is no longer the owner
      const initialConfig: IgpHookConfig = {
        type: AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        beneficiary: TEST_RADIX_DEPLOYER_ADDRESS,
        oracleKey: TEST_RADIX_DEPLOYER_ADDRESS,
        overhead: {
          [DOMAIN_1]: 50000,
        },
        oracleConfig: {
          [DOMAIN_1]: {
            gasPrice: '1000000000',
            tokenExchangeRate: '10000000000',
          },
        },
      };

      const writer = artifactManager.createWriter(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        radixSigner,
      );
      const [deployedHook] = await writer.create({ config: initialConfig });

      // Update BOTH gas config AND ownership
      const updatedConfig: ArtifactDeployed<
        IgpHookConfig,
        DeployedHookAddress
      > = {
        ...deployedHook,
        config: {
          ...deployedHook.config,
          owner: TEST_RADIX_BURN_ADDRESS, // Transfer ownership
          overhead: {
            [DOMAIN_1]: 60000, // Also update gas config
            [DOMAIN_2]: 100000, // Add new domain
          },
          oracleConfig: {
            [DOMAIN_1]: {
              gasPrice: '2000000000', // Changed
              tokenExchangeRate: '12000000000', // Changed
            },
            [DOMAIN_2]: {
              gasPrice: '3000000000',
              tokenExchangeRate: '15000000000',
            },
          },
        },
      };

      const txs = await writer.update(updatedConfig);
      expect(txs).to.be.an('array').with.length.greaterThan(0);

      // Verify ownership transfer is the LAST transaction
      const lastTx = txs[txs.length - 1];
      assert(lastTx, 'Expected at least one update transaction');
      expect(lastTx.annotation).to.include('owner');

      // Execute all transactions - this will fail if ownership transfer is not last
      for (const tx of txs) {
        assertTransactionMetadata(tx, {
          chain: DEPLOYED_TEST_CHAIN_METADATA.name,
          sender: radixSigner.getSignerAddress(),
        });
        await providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
      }

      // Verify both gas config updates AND ownership transfer succeeded
      const reader = artifactManager.createReader(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
      );
      const readHook = await reader.read(deployedHook.deployed.address);

      // Verify gas configs were updated
      expect(readHook.config.overhead[DOMAIN_1]).to.equal(60000);
      expect(readHook.config.overhead[DOMAIN_2]).to.equal(100000);
      const domain1OracleConfig = readHook.config.oracleConfig[DOMAIN_1];
      const domain2OracleConfig = readHook.config.oracleConfig[DOMAIN_2];
      assert(
        domain1OracleConfig,
        `Missing oracle config for domain ${DOMAIN_1}`,
      );
      assert(
        domain2OracleConfig,
        `Missing oracle config for domain ${DOMAIN_2}`,
      );
      expect(domain1OracleConfig.gasPrice).to.equal('2000000000');
      expect(domain2OracleConfig.gasPrice).to.equal('3000000000');

      // Verify ownership was transferred
      expect(eqAddressRadix(readHook.config.owner, TEST_RADIX_BURN_ADDRESS)).to
        .be.true;
    });
  });

  describe('Generic hook reading via readHook', () => {
    it('should detect and read MerkleTree hook', async () => {
      const config: MerkleTreeHookConfig = {
        type: AltVM.HookType.MERKLE_TREE,
      };

      const writer = artifactManager.createWriter(
        AltVM.HookType.MERKLE_TREE,
        radixSigner,
      );
      const [deployedHook] = await writer.create({ config });

      // Read via generic readHook (without knowing the type)
      const readHook = await artifactManager.readHook(
        deployedHook.deployed.address,
      );

      expect(readHook.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(readHook.config.type).to.equal(AltVM.HookType.MERKLE_TREE);
      expect(readHook.deployed.address).to.equal(deployedHook.deployed.address);
    });

    it('should detect and read IGP hook', async () => {
      const config: IgpHookConfig = {
        type: AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        beneficiary: TEST_RADIX_DEPLOYER_ADDRESS,
        oracleKey: TEST_RADIX_DEPLOYER_ADDRESS,
        overhead: {
          [DOMAIN_1]: 50000,
        },
        oracleConfig: {
          [DOMAIN_1]: {
            gasPrice: '1000000000',
            tokenExchangeRate: '10000000000',
          },
        },
      };

      const writer = artifactManager.createWriter(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
        radixSigner,
      );
      const [deployedHook] = await writer.create({ config });

      // Read via generic readHook (without knowing the type)
      const readHook = await artifactManager.readHook(
        deployedHook.deployed.address,
      );

      expect(readHook.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(readHook.config.type).to.equal(
        AltVM.HookType.INTERCHAIN_GAS_PAYMASTER,
      );
      expect(readHook.deployed.address).to.equal(deployedHook.deployed.address);
    });
  });
});
