import { expect } from 'chai';

import { assertTransactionMetadata } from '@hyperlane-xyz/provider-sdk';
import { ArtifactState } from '@hyperlane-xyz/provider-sdk/artifact';
import { MailboxOnChain } from '@hyperlane-xyz/provider-sdk/mailbox';
import {
  assert,
  eqAddressRadix,
  ZERO_ADDRESS_HEX_32,
} from '@hyperlane-xyz/utils';

import { RadixSigner } from '../clients/signer.js';
import { RadixMailboxArtifactManager } from '../mailbox/mailbox-artifact-manager.js';
import { RadixMailboxWriter } from '../mailbox/mailbox.js';
import {
  DEFAULT_E2E_TEST_TIMEOUT,
  OTHER_RADIX_PRIVATE_KEY,
  OTHER_TEST_RADIX_DEPLOYER_ADDRESS,
  TEST_RADIX_BURN_ADDRESS,
  TEST_RADIX_DEPLOYER_ADDRESS,
  TEST_RADIX_PRIVATE_KEY,
} from '../testing/constants.js';
import { transactionManifestToString } from '../utils/utils.js';

import { DEPLOYED_TEST_CHAIN_METADATA } from './e2e-test.setup.js';

describe('Radix Mailbox (e2e)', function () {
  this.timeout(DEFAULT_E2E_TEST_TIMEOUT);

  let radixSigner: RadixSigner;
  let otherRadixSigner: RadixSigner;
  let artifactManager: RadixMailboxArtifactManager;

  // Test domain ID for mailbox
  const TEST_DOMAIN_ID = 999999;

  // We'll create test ISM and Hook addresses (can be burn address for testing)
  const TEST_ISM_ADDRESS = TEST_RADIX_BURN_ADDRESS;
  const TEST_HOOK_ADDRESS = TEST_RADIX_BURN_ADDRESS;

  before(async () => {
    radixSigner = await RadixSigner.connectWithSigner(
      DEPLOYED_TEST_CHAIN_METADATA,
      TEST_RADIX_PRIVATE_KEY,
    );

    const gateway = radixSigner.getGatewayClient();
    const base = radixSigner.getBaseClient();
    artifactManager = new RadixMailboxArtifactManager(
      {
        chainName: DEPLOYED_TEST_CHAIN_METADATA.name,
        domainId: TEST_DOMAIN_ID,
      },
      gateway,
      base,
    );

    otherRadixSigner = await RadixSigner.connectWithSigner(
      DEPLOYED_TEST_CHAIN_METADATA,
      OTHER_RADIX_PRIVATE_KEY,
    );

    const xrdAddress = DEPLOYED_TEST_CHAIN_METADATA.nativeToken?.denom;
    assert(xrdAddress, 'Expected the XRD resource address to be set');
    await radixSigner.sendAndConfirmTransaction({
      networkId: base.getNetworkId(),
      manifest: await base.transfer({
        from_address: TEST_RADIX_DEPLOYER_ADDRESS,
        to_address: OTHER_TEST_RADIX_DEPLOYER_ADDRESS,
        resource_address: xrdAddress,
        amount: '1000',
      }),
    });
  });

  describe('Mailbox Artifact Operations', () => {
    it('should create a mailbox with ISM and hooks', async () => {
      const config: MailboxOnChain = {
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        defaultIsm: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_ISM_ADDRESS },
        },
        defaultHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
        requiredHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
      };

      const writer = artifactManager.createWriter('mailbox', radixSigner);
      const [result, receipts] = await writer.create({ config });

      expect(result.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(result.config.owner).to.equal(TEST_RADIX_DEPLOYER_ADDRESS);
      expect(result.deployed.address).to.be.a('string').and.not.be.empty;
      expect(result.deployed.domainId).to.equal(TEST_DOMAIN_ID);
      expect(receipts).to.be.an('array').with.length.greaterThan(0);

      // Verify all setters were called (create + 3 setters + optional owner transfer)
      // Should be at least 4 receipts (create + setIsm + setDefaultHook + setRequiredHook)
      expect(receipts.length).to.be.greaterThanOrEqual(4);
    });

    it('should skip optional mailbox setters when zero addresses are provided', async () => {
      const zeroAddressConfig: MailboxOnChain = {
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        defaultIsm: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: ZERO_ADDRESS_HEX_32 },
        },
        defaultHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: ZERO_ADDRESS_HEX_32 },
        },
        requiredHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: ZERO_ADDRESS_HEX_32 },
        },
      };

      const writer = artifactManager.createWriter('mailbox', radixSigner);
      const [deployedMailbox, receipts] = await writer.create({
        config: zeroAddressConfig,
      });

      expect(receipts).to.be.an('array').with.length(1);

      const reader = artifactManager.createReader('mailbox');
      const readMailbox = await reader.read(deployedMailbox.deployed.address);

      expect(readMailbox.config.defaultIsm.deployed.address).to.equal(
        ZERO_ADDRESS_HEX_32,
      );
      expect(readMailbox.config.defaultHook.deployed.address).to.equal(
        ZERO_ADDRESS_HEX_32,
      );
      expect(readMailbox.config.requiredHook.deployed.address).to.equal(
        ZERO_ADDRESS_HEX_32,
      );
    });

    it('should read a mailbox configuration from chain', async () => {
      const config: MailboxOnChain = {
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        defaultIsm: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_ISM_ADDRESS },
        },
        defaultHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
        requiredHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
      };

      const writer = artifactManager.createWriter('mailbox', radixSigner);
      const [deployedMailbox] = await writer.create({ config });

      const reader = artifactManager.createReader('mailbox');
      const readMailbox = await reader.read(deployedMailbox.deployed.address);

      expect(readMailbox.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(readMailbox.config.owner).to.equal(TEST_RADIX_DEPLOYER_ADDRESS);
      expect(readMailbox.deployed.address).to.equal(
        deployedMailbox.deployed.address,
      );
      expect(readMailbox.deployed.domainId).to.equal(TEST_DOMAIN_ID);

      // Verify ISM and hooks are set correctly
      expect(readMailbox.config.defaultIsm.deployed.address).to.equal(
        TEST_ISM_ADDRESS,
      );
      expect(readMailbox.config.defaultHook.deployed.address).to.equal(
        TEST_HOOK_ADDRESS,
      );
      expect(readMailbox.config.requiredHook.deployed.address).to.equal(
        TEST_HOOK_ADDRESS,
      );
    });

    it('should update mailbox when ISM changes', async () => {
      // Create initial mailbox
      const initialConfig: MailboxOnChain = {
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        defaultIsm: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_ISM_ADDRESS },
        },
        defaultHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
        requiredHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
      };

      const writer = artifactManager.createWriter('mailbox', radixSigner);
      const [deployedMailbox] = await writer.create({ config: initialConfig });

      // Update with new ISM address (use deployer address as different address)
      const newIsmAddress = TEST_RADIX_DEPLOYER_ADDRESS;
      const updatedConfig: MailboxOnChain = {
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        defaultIsm: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: newIsmAddress },
        },
        defaultHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
        requiredHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
      };

      const updateTxs = await writer.update({
        artifactState: ArtifactState.DEPLOYED,
        config: updatedConfig,
        deployed: deployedMailbox.deployed,
      });

      // Should have 1 transaction to update the ISM
      expect(updateTxs).to.be.an('array').with.length(1);
      const [updateTx] = updateTxs;
      assert(updateTx, 'Expected one update transaction');
      expect(updateTx.annotation).to.include('default ISM');
    });

    it('should update mailbox when owner changes', async () => {
      // Create initial mailbox
      const initialConfig: MailboxOnChain = {
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        defaultIsm: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_ISM_ADDRESS },
        },
        defaultHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
        requiredHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
      };

      const writer = artifactManager.createWriter('mailbox', radixSigner);
      const [deployedMailbox] = await writer.create({ config: initialConfig });

      // Update with new owner
      const newOwner = TEST_RADIX_BURN_ADDRESS;
      const updatedConfig: MailboxOnChain = {
        owner: newOwner,
        defaultIsm: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_ISM_ADDRESS },
        },
        defaultHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
        requiredHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
      };

      const updateTxs = await writer.update({
        artifactState: ArtifactState.DEPLOYED,
        config: updatedConfig,
        deployed: deployedMailbox.deployed,
      });

      // Should have 1 transaction to transfer ownership
      expect(updateTxs).to.be.an('array').with.length(1);
      const [updateTx] = updateTxs;
      assert(updateTx, 'Expected one update transaction');
      expect(updateTx.annotation).to.include('ownership');
    });

    it('should build update transactions for the current owner when it is not the signer', async () => {
      const buildConfig = (
        owner: string,
        ismAndHookAddress: string,
      ): MailboxOnChain => ({
        owner,
        defaultIsm: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: ismAndHookAddress },
        },
        defaultHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: ismAndHookAddress },
        },
        requiredHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: ismAndHookAddress },
        },
      });

      // Built directly rather than via the artifact manager so update() returns
      // the concrete Radix transaction type, whose manifest can be inspected.
      const writer = new RadixMailboxWriter(
        {
          chainName: DEPLOYED_TEST_CHAIN_METADATA.name,
          domainId: TEST_DOMAIN_ID,
        },
        radixSigner.getGatewayClient(),
        radixSigner.getBaseSigner(),
        radixSigner.getBaseClient(),
      );
      const [deployedMailbox] = await writer.create({
        config: buildConfig(TEST_RADIX_DEPLOYER_ADDRESS, ZERO_ADDRESS_HEX_32),
      });

      const ownershipTxs = await writer.update({
        artifactState: ArtifactState.DEPLOYED,
        config: buildConfig(
          OTHER_TEST_RADIX_DEPLOYER_ADDRESS,
          ZERO_ADDRESS_HEX_32,
        ),
        deployed: deployedMailbox.deployed,
      });
      expect(ownershipTxs).to.have.length(1);
      for (const tx of ownershipTxs) {
        assertTransactionMetadata(tx, {
          chain: DEPLOYED_TEST_CHAIN_METADATA.name,
          sender: TEST_RADIX_DEPLOYER_ADDRESS,
        });
        expect(tx.annotation).to.be.a('string');
      }
      for (const tx of ownershipTxs) {
        await radixSigner.sendAndConfirmTransaction(tx.transaction);
      }

      const reader = artifactManager.createReader('mailbox');
      const mailboxAddress = deployedMailbox.deployed.address;
      const ownedByOther = await reader.read(mailboxAddress);
      expect(
        eqAddressRadix(
          ownedByOther.config.owner,
          OTHER_TEST_RADIX_DEPLOYER_ADDRESS,
        ),
      ).to.be.true;

      const updateTxs = await writer.update({
        artifactState: ArtifactState.DEPLOYED,
        config: buildConfig(TEST_RADIX_BURN_ADDRESS, TEST_RADIX_BURN_ADDRESS),
        deployed: deployedMailbox.deployed,
      });
      expect(updateTxs).to.have.length(4);
      for (const tx of updateTxs) {
        assertTransactionMetadata(tx, {
          chain: DEPLOYED_TEST_CHAIN_METADATA.name,
          sender: OTHER_TEST_RADIX_DEPLOYER_ADDRESS,
        });
        expect(tx.annotation).to.be.a('string');
      }

      const networkId = radixSigner.getBaseClient().getNetworkId();
      for (const tx of updateTxs) {
        assert(
          typeof tx.transaction.manifest !== 'string',
          'Expected a TransactionManifest object',
        );
        const manifestString = await transactionManifestToString(
          tx.transaction.manifest,
          networkId,
        );
        expect(manifestString).to.include(OTHER_TEST_RADIX_DEPLOYER_ADDRESS);
        expect(manifestString).not.to.include(TEST_RADIX_DEPLOYER_ADDRESS);

        await otherRadixSigner.sendAndConfirmTransaction(tx.transaction);
      }

      const updated = await reader.read(mailboxAddress);
      expect(updated.config.defaultIsm.deployed.address).to.equal(
        TEST_RADIX_BURN_ADDRESS,
      );
      expect(updated.config.defaultHook.deployed.address).to.equal(
        TEST_RADIX_BURN_ADDRESS,
      );
      expect(updated.config.requiredHook.deployed.address).to.equal(
        TEST_RADIX_BURN_ADDRESS,
      );
      expect(eqAddressRadix(updated.config.owner, TEST_RADIX_BURN_ADDRESS)).to
        .be.true;
    });

    it('should return no transactions when mailbox state matches desired state', async () => {
      // Create mailbox
      const config: MailboxOnChain = {
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        defaultIsm: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_ISM_ADDRESS },
        },
        defaultHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
        requiredHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
      };

      const writer = artifactManager.createWriter('mailbox', radixSigner);
      const [deployedMailbox] = await writer.create({ config });

      // Update with same config
      const updateTxs = await writer.update(deployedMailbox);

      // Should have no update transactions since nothing changed
      expect(updateTxs).to.be.an('array').with.length(0);
    });

    it('should use readMailbox convenience method', async () => {
      const config: MailboxOnChain = {
        owner: TEST_RADIX_DEPLOYER_ADDRESS,
        defaultIsm: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_ISM_ADDRESS },
        },
        defaultHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
        requiredHook: {
          artifactState: ArtifactState.UNDERIVED,
          deployed: { address: TEST_HOOK_ADDRESS },
        },
      };

      const writer = artifactManager.createWriter('mailbox', radixSigner);
      const [deployedMailbox] = await writer.create({ config });

      // Use the convenience method
      const readMailbox = await artifactManager.readMailbox(
        deployedMailbox.deployed.address,
      );

      expect(readMailbox.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(readMailbox.deployed.address).to.equal(
        deployedMailbox.deployed.address,
      );
    });
  });
});
