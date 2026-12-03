import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';

import { AltVM } from '@hyperlane-xyz/provider-sdk';
import { type ISigner } from '@hyperlane-xyz/provider-sdk/altvm';
import {
  type ArtifactDeployed,
  ArtifactState,
} from '@hyperlane-xyz/provider-sdk/artifact';
import {
  type AnnotatedTx,
  type TxReceipt,
} from '@hyperlane-xyz/provider-sdk/module';
import {
  type DeployedWarpAddress,
  type RawCollateralWarpArtifactConfig,
  type RawSyntheticWarpArtifactConfig,
  type RawWarpArtifactConfig,
  type WarpArtifactConfig,
  type WarpType,
} from '@hyperlane-xyz/provider-sdk/warp';
import {
  ZERO_ADDRESS_HEX_32,
  assert,
  eqAddressCosmos,
} from '@hyperlane-xyz/utils';

import { type CosmosNativeSigner } from '../clients/signer.js';
import { CosmosIsmArtifactManager } from '../ism/ism-artifact-manager.js';
import { CosmosMailboxArtifactManager } from '../mailbox/mailbox-artifact-manager.js';
import {
  DEFAULT_E2E_TEST_TIMEOUT,
  TEST_COSMOS_CHAIN_METADATA,
} from '../testing/constants.js';
import { createSigner } from '../testing/utils.js';
import { CosmosWarpArtifactManager } from '../warp/warp-artifact-manager.js';

chai.use(chaiAsPromised);

describe('Cosmos Warp Artifacts (e2e)', function () {
  this.timeout(DEFAULT_E2E_TEST_TIMEOUT);

  let cosmosSigner: CosmosNativeSigner;
  let providerSdkSigner: ISigner<AnnotatedTx, TxReceipt>;
  let otherProviderSdkSigner: ISigner<AnnotatedTx, TxReceipt>;
  let artifactManager: CosmosWarpArtifactManager;
  let mailboxAddress: string;
  let deployerAddress: string;
  let newOwnerAddress: string;
  let testIsmAddress: string;
  let secondIsmAddress: string;

  const DOMAIN_1 = 42;
  const DOMAIN_2 = 96;

  before(async () => {
    cosmosSigner = await createSigner('alice');
    providerSdkSigner = cosmosSigner;
    deployerAddress = cosmosSigner.getSignerAddress();

    // Create new owner address (using bob signer)
    otherProviderSdkSigner = await createSigner('bob');
    newOwnerAddress = otherProviderSdkSigner.getSignerAddress();

    const rpcUrls = cosmosSigner.getRpcUrls();

    artifactManager = new CosmosWarpArtifactManager({
      chainName: TEST_COSMOS_CHAIN_METADATA.name,
      rpcUrls,
    });

    // Create ISM addresses for tests using artifact manager
    const ismArtifactManager = new CosmosIsmArtifactManager({
      chainName: TEST_COSMOS_CHAIN_METADATA.name,
      rpcUrls,
    });
    const ismWriter = ismArtifactManager.createWriter(
      AltVM.IsmType.TEST_ISM,
      cosmosSigner,
    );
    const [ism1] = await ismWriter.create({
      config: { type: AltVM.IsmType.TEST_ISM },
    });
    testIsmAddress = ism1.deployed.address;

    const [ism2] = await ismWriter.create({
      config: { type: AltVM.IsmType.TEST_ISM },
    });
    secondIsmAddress = ism2.deployed.address;

    // Set up mailbox for tests using artifact manager
    const mailboxArtifactManager = new CosmosMailboxArtifactManager({
      chainName: TEST_COSMOS_CHAIN_METADATA.name,
      rpcUrls,
      domainId: 1234,
    });
    const mailboxWriter = mailboxArtifactManager.createWriter(
      'mailbox',
      cosmosSigner,
    );
    const [mailbox] = await mailboxWriter.create({
      config: {
        owner: deployerAddress,
        defaultIsm: {
          deployed: { address: testIsmAddress },
          artifactState: ArtifactState.UNDERIVED,
        },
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
  });

  // Table-driven tests for both token types
  const tokenTestCases: Array<{
    type: WarpType;
    name: string;
    getConfig: () =>
      | RawCollateralWarpArtifactConfig
      | RawSyntheticWarpArtifactConfig;
    expectedFields?: Record<string, any>;
  }> = [
    {
      type: AltVM.TokenType.collateral,
      name: 'collateral',
      getConfig: () => ({
        type: AltVM.TokenType.collateral,
        owner: deployerAddress,
        mailbox: mailboxAddress,
        token: 'uhyp',
        name: '',
        symbol: '',
        decimals: 0,
        remoteRouters: {},
        destinationGas: {},
      }),
      expectedFields: {
        token: 'uhyp',
        name: '',
        symbol: '',
        decimals: 0,
      },
    },
    {
      type: AltVM.TokenType.synthetic,
      name: 'synthetic',
      getConfig: () => ({
        type: AltVM.TokenType.synthetic,
        owner: deployerAddress,
        mailbox: mailboxAddress,
        name: '',
        symbol: '',
        decimals: 0,
        remoteRouters: {},
        destinationGas: {},
      }),
      expectedFields: {
        name: '',
        symbol: '',
        decimals: 0,
      },
    },
  ];

  tokenTestCases.forEach(({ type, name, getConfig, expectedFields }) => {
    describe(`${name} token`, () => {
      it('should create and read token', async () => {
        const config = getConfig();

        const writer = artifactManager.createWriter(type, cosmosSigner);
        const [result, receipts] = await writer.create({ config });

        expect(result.artifactState).to.equal(ArtifactState.DEPLOYED);
        expect(result.config.type).to.equal(type);
        expect(result.deployed.address).to.be.a('string').and.not.be.empty;
        expect(receipts).to.be.an('array').with.length.greaterThan(0);

        // Verify expected fields
        if (expectedFields) {
          for (const [field, expectedValue] of Object.entries(expectedFields)) {
            expect((result.config as any)[field]).to.equal(expectedValue);
          }
        }

        // Read back the token
        const reader = artifactManager.createReader(type);
        const readToken = await reader.read(result.deployed.address);

        expect(readToken.artifactState).to.equal(ArtifactState.DEPLOYED);
        expect(readToken.config.type).to.equal(type);
        expect(readToken.deployed.address).to.equal(result.deployed.address);
      });

      it('should enroll remote routers', async () => {
        const initialConfig = getConfig();

        const writer = artifactManager.createWriter(type, cosmosSigner);
        const [deployedToken] = await writer.create({
          config: initialConfig,
        });

        // Update with remote routers
        const updatedConfig: ArtifactDeployed<any, DeployedWarpAddress> = {
          ...deployedToken,
          config: {
            ...deployedToken.config,
            remoteRouters: {
              [DOMAIN_1]: {
                address:
                  '0xc2c6885c3c9e16064d86ce46b7a1ac57888a1e60b2ce88d2504347d3418399c4',
              },
              [DOMAIN_2]: {
                address:
                  '0x1aac830e4d71000c25149af643b5a18c7a907e2d36147d8b57c5847b03ea5528',
              },
            },
            destinationGas: {
              [DOMAIN_1]: '100000',
              [DOMAIN_2]: '200000',
            },
          },
        };

        const txs = await writer.update(updatedConfig);
        expect(txs).to.be.an('array').with.length.greaterThan(0);

        for (const tx of txs) {
          await providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
        }

        // Verify
        const reader = artifactManager.createReader(type);
        const readToken = await reader.read(deployedToken.deployed.address);
        const router1 = readToken.config.remoteRouters[DOMAIN_1];
        const router2 = readToken.config.remoteRouters[DOMAIN_2];
        assert(router1, `Expected router for domain ${DOMAIN_1}`);
        assert(router2, `Expected router for domain ${DOMAIN_2}`);

        expect(router1.address).to.equal(
          '0xc2c6885c3c9e16064d86ce46b7a1ac57888a1e60b2ce88d2504347d3418399c4',
        );
        expect(router2.address).to.equal(
          '0x1aac830e4d71000c25149af643b5a18c7a907e2d36147d8b57c5847b03ea5528',
        );
        expect(readToken.config.destinationGas[DOMAIN_1]).to.equal('100000');
        expect(readToken.config.destinationGas[DOMAIN_2]).to.equal('200000');
      });

      it('should unenroll removed routers', async () => {
        const initialConfig = getConfig();
        initialConfig.remoteRouters = {
          [DOMAIN_1]: {
            address:
              '0xc2c6885c3c9e16064d86ce46b7a1ac57888a1e60b2ce88d2504347d3418399c4',
          },
          [DOMAIN_2]: {
            address:
              '0x1aac830e4d71000c25149af643b5a18c7a907e2d36147d8b57c5847b03ea5528',
          },
        };
        initialConfig.destinationGas = {
          [DOMAIN_1]: '100000',
          [DOMAIN_2]: '200000',
        };

        const writer = artifactManager.createWriter(type, cosmosSigner);
        const [deployedToken] = await writer.create({
          config: initialConfig,
        });

        // Remove DOMAIN_2
        const updatedConfig: ArtifactDeployed<any, DeployedWarpAddress> = {
          ...deployedToken,
          config: {
            ...deployedToken.config,
            remoteRouters: {
              [DOMAIN_1]: {
                address:
                  '0xc2c6885c3c9e16064d86ce46b7a1ac57888a1e60b2ce88d2504347d3418399c4',
              },
            },
            destinationGas: {
              [DOMAIN_1]: '100000',
            },
          },
        };

        const txs = await writer.update(updatedConfig);
        expect(txs).to.be.an('array').with.length.greaterThan(0);

        for (const tx of txs) {
          await providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
        }

        // Verify DOMAIN_2 was unenrolled
        const reader = artifactManager.createReader(type);
        const readToken = await reader.read(deployedToken.deployed.address);

        expect(readToken.config.remoteRouters[DOMAIN_1]).to.exist;
        expect(readToken.config.remoteRouters[DOMAIN_2]).to.be.undefined;
      });

      it('should update when only destination gas changes', async () => {
        const initialConfig = getConfig();
        const routerAddress =
          '0xc2c6885c3c9e16064d86ce46b7a1ac57888a1e60b2ce88d2504347d3418399c4';

        // Create with initial gas value
        initialConfig.remoteRouters = {
          [DOMAIN_1]: { address: routerAddress },
        };
        initialConfig.destinationGas = {
          [DOMAIN_1]: '100000',
        };

        const writer = artifactManager.createWriter(type, cosmosSigner);
        const [deployedToken] = await writer.create({
          config: initialConfig,
        });

        // Verify initial gas value
        const reader = artifactManager.createReader(type);
        const readToken1 = await reader.read(deployedToken.deployed.address);
        expect(readToken1.config.destinationGas[DOMAIN_1]).to.equal('100000');

        // Update only gas (router address unchanged)
        const updatedConfig: ArtifactDeployed<any, DeployedWarpAddress> = {
          ...deployedToken,
          config: {
            ...deployedToken.config,
            remoteRouters: {
              [DOMAIN_1]: { address: routerAddress }, // Same address
            },
            destinationGas: {
              [DOMAIN_1]: '200000', // Changed gas
            },
          },
        };

        const txs = await writer.update(updatedConfig);
        expect(txs).to.be.an('array').with.length.greaterThan(0);

        // Execute update
        for (const tx of txs) {
          await providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
        }

        // Verify gas changed
        const readToken2 = await reader.read(deployedToken.deployed.address);
        expect(readToken2.config.destinationGas[DOMAIN_1]).to.equal('200000');
        const router = readToken2.config.remoteRouters[DOMAIN_1];
        assert(router, `Expected router for domain ${DOMAIN_1}`);
        expect(eqAddressCosmos(router.address, routerAddress)).to.be.true;
      });

      it('should transfer ownership via update (ownership last)', async () => {
        const initialConfig = getConfig();

        const writer = artifactManager.createWriter(type, cosmosSigner);
        const [deployedToken] = await writer.create({
          config: initialConfig,
        });

        const customIsmAddress = testIsmAddress;

        // Update routers, ISM, AND ownership
        const updatedConfig: ArtifactDeployed<
          WarpArtifactConfig,
          DeployedWarpAddress
        > = {
          ...deployedToken,
          config: {
            ...deployedToken.config,
            owner: newOwnerAddress,
            interchainSecurityModule: {
              artifactState: ArtifactState.UNDERIVED,
              deployed: {
                address: customIsmAddress,
              },
            },
            remoteRouters: {
              [DOMAIN_1]: {
                address:
                  '0xc2c6885c3c9e16064d86ce46b7a1ac57888a1e60b2ce88d2504347d3418399c4',
              },
            },
            destinationGas: {
              [DOMAIN_1]: '100000',
            },
          },
        };

        const txs = await writer.update(updatedConfig as any);
        expect(txs).to.be.an('array').with.length.greaterThan(0);

        // Verify ownership transfer is the LAST transaction
        const lastTx = txs[txs.length - 1];
        assert(lastTx, 'Expected at least one update transaction');
        expect(lastTx.annotation).to.include('owner');

        // Execute all transactions
        for (const tx of txs) {
          await providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
        }

        // Verify router enrollment, ISM, AND ownership transfer succeeded
        const reader = artifactManager.createReader(type);
        const readToken = await reader.read(deployedToken.deployed.address);
        const router = readToken.config.remoteRouters[DOMAIN_1];
        assert(router, `Expected router for domain ${DOMAIN_1}`);

        expect(router.address).to.equal(
          '0xc2c6885c3c9e16064d86ce46b7a1ac57888a1e60b2ce88d2504347d3418399c4',
        );
        assert(
          readToken.config.interchainSecurityModule?.deployed.address,
          'ISM address should be set',
        );
        expect(
          eqAddressCosmos(
            readToken.config.interchainSecurityModule.deployed.address,
            customIsmAddress,
          ),
        ).to.be.true;
        expect(eqAddressCosmos(readToken.config.owner, newOwnerAddress)).to.be
          .true;
      });

      it('should return no update transactions when config is unchanged', async () => {
        const config = getConfig();

        const writer = artifactManager.createWriter(type, cosmosSigner);
        const [deployedToken] = await writer.create({ config });

        const txs = await writer.update(deployedToken);
        expect(txs).to.be.an('array').with.length(0);
      });

      describe('ISM updates', function () {
        // Note: Cosmos does not support unsetting ISM (changing from address to undefined)
        // because the underlying chain code doesn't support it yet

        it('should set ISM when changed from undefined to address', async () => {
          const initialConfig = getConfig();
          // Start with no ISM
          initialConfig.interchainSecurityModule = undefined;

          const writer = artifactManager.createWriter(type, cosmosSigner);
          const [deployedToken] = await writer.create({
            config: initialConfig,
          });

          // Verify ISM is unset
          const reader = artifactManager.createReader(type);
          const readToken1 = await reader.read(deployedToken.deployed.address);
          expect(readToken1.config.interchainSecurityModule).to.be.undefined;

          // Update to set ISM
          const customIsmAddress = testIsmAddress;
          const updatedConfig: ArtifactDeployed<any, DeployedWarpAddress> = {
            ...deployedToken,
            config: {
              ...deployedToken.config,
              interchainSecurityModule: {
                artifactState: ArtifactState.UNDERIVED,
                deployed: {
                  address: customIsmAddress,
                },
              },
            },
          };

          const txs = await writer.update(updatedConfig);
          expect(txs).to.be.an('array').with.length.greaterThan(0);

          // Execute update
          for (const tx of txs) {
            await providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
          }

          // Verify ISM is now set
          const readToken2 = await reader.read(deployedToken.deployed.address);
          assert(
            readToken2.config.interchainSecurityModule?.deployed.address,
            'ISM address should be set',
          );
          expect(
            eqAddressCosmos(
              readToken2.config.interchainSecurityModule.deployed.address,
              customIsmAddress,
            ),
          ).to.be.true;
        });

        it('should change ISM when updated to different address', async () => {
          const initialConfig = getConfig();
          const firstIsmAddress = testIsmAddress;

          // Create with first ISM
          initialConfig.interchainSecurityModule = {
            artifactState: ArtifactState.UNDERIVED,
            deployed: {
              address: firstIsmAddress,
            },
          };

          const writer = artifactManager.createWriter(type, cosmosSigner);
          const [deployedToken] = await writer.create({
            config: initialConfig,
          });

          // Verify first ISM is set
          const reader = artifactManager.createReader(type);
          const readToken1 = await reader.read(deployedToken.deployed.address);
          assert(
            readToken1.config.interchainSecurityModule?.deployed.address,
            'ISM address should be set',
          );
          expect(
            eqAddressCosmos(
              readToken1.config.interchainSecurityModule.deployed.address,
              firstIsmAddress,
            ),
          ).to.be.true;

          // Update to second ISM
          const updatedConfig: ArtifactDeployed<any, DeployedWarpAddress> = {
            ...deployedToken,
            config: {
              ...deployedToken.config,
              interchainSecurityModule: {
                artifactState: ArtifactState.UNDERIVED,
                deployed: {
                  address: secondIsmAddress,
                },
              },
            },
          };

          const txs = await writer.update(updatedConfig);
          expect(txs).to.be.an('array').with.length.greaterThan(0);

          // Execute update
          for (const tx of txs) {
            await providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
          }

          // Verify ISM changed to second address
          const readToken2 = await reader.read(deployedToken.deployed.address);
          assert(
            readToken2.config.interchainSecurityModule?.deployed.address,
            'ISM address should be set',
          );
          expect(
            eqAddressCosmos(
              readToken2.config.interchainSecurityModule.deployed.address,
              secondIsmAddress,
            ),
          ).to.be.true;
        });

        it('should not generate ISM update tx when ISM unchanged', async () => {
          const initialConfig = getConfig();
          const customIsmAddress = testIsmAddress;

          // Create with ISM
          initialConfig.interchainSecurityModule = {
            artifactState: ArtifactState.UNDERIVED,
            deployed: {
              address: customIsmAddress,
            },
          };

          const writer = artifactManager.createWriter(type, cosmosSigner);
          const [deployedToken] = await writer.create({
            config: initialConfig,
          });

          // Update with same ISM (no change)
          const txs = await writer.update(deployedToken);

          // Should have no transactions (ISM unchanged)
          expect(txs).to.be.an('array').with.length(0);
        });

        it('should not generate ISM update tx when both undefined', async () => {
          const initialConfig = getConfig();
          // Create without ISM
          initialConfig.interchainSecurityModule = undefined;

          const writer = artifactManager.createWriter(type, cosmosSigner);
          const [deployedToken] = await writer.create({
            config: initialConfig,
          });

          // Update with ISM still undefined (no change)
          const txs = await writer.update(deployedToken);

          // Should have no transactions (ISM still undefined)
          expect(txs).to.be.an('array').with.length(0);
        });

        it('should not generate ISM update tx when current ism is undefined and the 0 address is provided in the config', async () => {
          const initialConfig = getConfig();

          const writer = artifactManager.createWriter(type, cosmosSigner);
          const [deployedToken] = await writer.create({
            config: initialConfig,
          });

          const updatedConfig: ArtifactDeployed<
            RawWarpArtifactConfig,
            DeployedWarpAddress
          > = {
            ...deployedToken,
            config: {
              ...deployedToken.config,
              interchainSecurityModule: {
                artifactState: ArtifactState.UNDERIVED,
                deployed: {
                  address: '0x0000000000000000000000000000000000000000',
                },
              },
            },
          };

          // Try to update with ISM still undefined (should not generate tx)
          const txs = await writer.update(updatedConfig);

          // Should generate 0 transactions (ISM unchanged)
          expect(txs).to.be.an('array').with.length(0);
        });
      });

      it('should encode all update transactions with current owner as sender after ownership transfer', async () => {
        const initialConfig = getConfig();

        // Create with initial state
        initialConfig.remoteRouters = {
          [DOMAIN_1]: {
            address:
              '0xc2c6885c3c9e16064d86ce46b7a1ac57888a1e60b2ce88d2504347d3418399c4',
          },
        };
        initialConfig.destinationGas = {
          [DOMAIN_1]: '100000',
        };

        const writer = artifactManager.createWriter(type, cosmosSigner);
        const [deployedToken] = await writer.create({
          config: initialConfig,
        });

        const signerAddress = cosmosSigner.getSignerAddress();

        // Transfer ownership to bob (newOwnerAddress)
        const ownershipTransferConfig: ArtifactDeployed<
          any,
          DeployedWarpAddress
        > = {
          ...deployedToken,
          config: {
            ...deployedToken.config,
            owner: newOwnerAddress,
          },
        };

        const ownershipTxs = await writer.update(ownershipTransferConfig);
        for (const tx of ownershipTxs) {
          await providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
        }

        // Read token to verify ownership transfer
        const tokenAfterOwnershipTransfer = await writer.read(
          deployedToken.deployed.address,
        );
        expect(
          eqAddressCosmos(
            tokenAfterOwnershipTransfer.config.owner,
            newOwnerAddress,
          ),
        ).to.be.true;

        // Now perform multiple updates: ISM set, router unenroll, new router enroll
        const updatedConfig: ArtifactDeployed<any, DeployedWarpAddress> = {
          ...tokenAfterOwnershipTransfer,
          deployed: deployedToken.deployed,
          config: {
            ...tokenAfterOwnershipTransfer.config,
            interchainSecurityModule: {
              artifactState: ArtifactState.UNDERIVED,
              deployed: {
                address: secondIsmAddress,
              },
            },
            remoteRouters: {
              // Remove DOMAIN_1, add DOMAIN_2
              [DOMAIN_2]: {
                address:
                  '0x1aac830e4d71000c25149af643b5a18c7a907e2d36147d8b57c5847b03ea5528',
              },
            },
            destinationGas: {
              [DOMAIN_2]: '200000',
            },
          },
        };

        const updateTxs = await writer.update(updatedConfig);
        expect(updateTxs).to.be.an('array').with.length.greaterThan(0);

        // Validate ALL update transactions are encoded for the CURRENT owner (not signer)
        for (const tx of updateTxs) {
          expect(tx.sender).to.equal(newOwnerAddress);
          expect(tx.transaction).not.to.have.property('annotation');

          // Cosmos transactions have the owner in the value field
          const txValue = tx.transaction['value'];
          expect(txValue).to.have.property('owner');

          // Transaction must be encoded for current owner (newOwnerAddress), not signer
          expect(eqAddressCosmos(txValue.owner, newOwnerAddress)).to.be.true;
          expect(eqAddressCosmos(txValue.owner, signerAddress)).to.be.false;

          // Execute transaction
          await otherProviderSdkSigner.sendAndConfirmTransaction(
            tx.transaction,
          );
        }

        // Verify all updates succeeded
        const finalToken = await writer.read(deployedToken.deployed.address);

        assert(
          finalToken.config.interchainSecurityModule?.deployed.address,
          'Expected ism address to be defined',
        );
        expect(
          eqAddressCosmos(
            finalToken.config.interchainSecurityModule?.deployed.address,
            secondIsmAddress,
          ),
        ).to.be.true;
        expect(finalToken.config.remoteRouters[DOMAIN_1]).to.be.undefined;
        expect(finalToken.config.remoteRouters[DOMAIN_2]).to.exist;
        expect(finalToken.config.destinationGas[DOMAIN_2]).to.equal('200000');
      });
    });
  });

  describe('Generic warp token reading via readWarpToken', () => {
    tokenTestCases.forEach(({ type, name, getConfig }) => {
      it(`should detect and read ${name} token`, async () => {
        const config = getConfig();

        const writer = artifactManager.createWriter(type, cosmosSigner);
        const [deployedToken] = await writer.create({ config });

        // Read via generic readWarpToken (without knowing the type)
        const readToken = await artifactManager.readWarpToken(
          deployedToken.deployed.address,
        );

        expect(readToken.artifactState).to.equal(ArtifactState.DEPLOYED);
        expect(readToken.config.type).to.equal(type);
        expect(readToken.deployed.address).to.equal(
          deployedToken.deployed.address,
        );
      });
    });
  });
});
