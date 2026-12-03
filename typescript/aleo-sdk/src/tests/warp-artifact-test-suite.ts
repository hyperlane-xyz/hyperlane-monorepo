import { expect } from 'chai';

import { AltVM } from '@hyperlane-xyz/provider-sdk';
import type { ISigner } from '@hyperlane-xyz/provider-sdk/altvm';
import { ArtifactState } from '@hyperlane-xyz/provider-sdk/artifact';
import type {
  AnnotatedTx,
  TxReceipt,
} from '@hyperlane-xyz/provider-sdk/module';
import type {
  DeployedRawWarpArtifact,
  RawCollateralWarpArtifactConfig,
  RawNativeWarpArtifactConfig,
  RawSyntheticWarpArtifactConfig,
  WarpType,
} from '@hyperlane-xyz/provider-sdk/warp';
import { assert, eqAddressAleo } from '@hyperlane-xyz/utils';

import { type AleoSigner } from '../clients/signer.js';
import { type AleoHookArtifactManager } from '../hook/hook-artifact-manager.js';
import { type AleoIsmArtifactManager } from '../ism/ism-artifact-manager.js';
import { TEST_ALEO_BURN_ADDRESS } from '../testing/constants.js';
import { type AleoWarpArtifactManager } from '../warp/warp-artifact-manager.js';

const DOMAIN_1 = 42;
const DOMAIN_2 = 96;

export interface WarpTestSuiteContext {
  aleoSigner: AleoSigner;
  providerSdkSigner: ISigner<AnnotatedTx, TxReceipt>;
  artifactManager: AleoWarpArtifactManager;
  ismArtifactManager: AleoIsmArtifactManager;
  hookArtifactManager: AleoHookArtifactManager;
  mailboxAddress: string;
  /**
   * When provided, all tests reuse this pre-deployed token instead of calling
   * `writer.create()`. Used for token types with a fixed program name (native)
   * where multiple deployments are not possible.
   */
  preDeployedToken?: DeployedRawWarpArtifact;
}

export interface WarpTokenTestCase {
  type: WarpType;
  name: string;
  getConfig: () =>
    | RawNativeWarpArtifactConfig
    | RawCollateralWarpArtifactConfig
    | RawSyntheticWarpArtifactConfig;
  expectedFields?: Record<string, unknown>;
}

/**
 * Shared test suite for warp token artifact CRUD, ISM updates, hook updates,
 * and generic readWarpToken. Call inside a `describe` block after setting up
 * the context in a `before` hook.
 */
export function warpArtifactTestSuite(
  getContext: () => WarpTestSuiteContext,
  testCase: WarpTokenTestCase,
): void {
  const { type, getConfig, expectedFields } = testCase;
  let ctx: WarpTestSuiteContext;

  before(() => {
    ctx = getContext();
  });

  /**
   * Returns a deployed token in the requested initial config state.
   * When ctx.preDeployedToken is set, resets the shared token to match
   * the given config via update transactions instead of deploying fresh.
   */
  async function getDeployedToken(
    config: ReturnType<WarpTokenTestCase['getConfig']>,
  ): Promise<DeployedRawWarpArtifact> {
    const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
    if (ctx.preDeployedToken) {
      const target: DeployedRawWarpArtifact = {
        ...ctx.preDeployedToken,
        config: {
          ...ctx.preDeployedToken.config,
          remoteRouters: config.remoteRouters ?? {},
          destinationGas: config.destinationGas ?? {},
          interchainSecurityModule: config.interchainSecurityModule,
          hook: config.hook,
        },
      };
      const txs = await writer.update(target);
      for (const tx of txs) {
        await ctx.providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
      }
      return target;
    }
    const [deployed] = await writer.create({ config });
    return deployed;
  }

  it('should create and read token', async () => {
    const config = getConfig();

    if (ctx.preDeployedToken) {
      const reader = ctx.artifactManager.createReader(type);
      const readToken = await reader.read(
        ctx.preDeployedToken.deployed.address,
      );

      expect(readToken.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(readToken.config.type).to.equal(type);
      expect(readToken.deployed.address).to.equal(
        ctx.preDeployedToken.deployed.address,
      );
      return;
    }

    const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
    const [result, receipts] = await writer.create({ config });

    expect(result.artifactState).to.equal(ArtifactState.DEPLOYED);
    expect(result.config.type).to.equal(type);
    expect(result.deployed.address).to.be.a('string').and.not.be.empty;
    expect(receipts).to.be.an('array').with.length.greaterThan(0);

    // Read back the token
    const reader = ctx.artifactManager.createReader(type);
    const readToken = await reader.read(result.deployed.address);

    expect(readToken.artifactState).to.equal(ArtifactState.DEPLOYED);
    expect(readToken.config.type).to.equal(type);
    expect(readToken.deployed.address).to.equal(result.deployed.address);

    // Verify expected fields
    if (expectedFields) {
      for (const [field, expectedValue] of Object.entries(expectedFields)) {
        expect((readToken.config as Record<string, unknown>)[field]).to.equal(
          expectedValue,
        );
      }
    }
  });

  it('should enroll remote routers', async () => {
    const initialConfig = getConfig();

    const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
    const deployedToken = await getDeployedToken(initialConfig);

    // Update with remote routers
    const updatedConfig: DeployedRawWarpArtifact = {
      ...deployedToken,
      config: {
        ...deployedToken.config,
        remoteRouters: {
          [DOMAIN_1]: {
            address:
              '0xe98b09dff7176053c651a4dc025af3e4f6a442415e9b85dd076ac0ff66b4b1ed',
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
      await ctx.providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
    }

    // Verify
    const reader = ctx.artifactManager.createReader(type);
    const readToken = await reader.read(deployedToken.deployed.address);
    const domain1Router = readToken.config.remoteRouters[DOMAIN_1];
    const domain2Router = readToken.config.remoteRouters[DOMAIN_2];
    assert(domain1Router, `Missing remote router for ${DOMAIN_1}`);
    assert(domain2Router, `Missing remote router for ${DOMAIN_2}`);

    expect(domain1Router.address).to.equal(
      '0xe98b09dff7176053c651a4dc025af3e4f6a442415e9b85dd076ac0ff66b4b1ed',
    );
    expect(domain2Router.address).to.equal(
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

    const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
    const deployedToken = await getDeployedToken(initialConfig);

    // Remove DOMAIN_2
    const updatedConfig: DeployedRawWarpArtifact = {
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
      await ctx.providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
    }

    // Verify DOMAIN_2 was unenrolled
    const reader = ctx.artifactManager.createReader(type);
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

    const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
    const deployedToken = await getDeployedToken(initialConfig);

    // Verify initial gas value
    const reader = ctx.artifactManager.createReader(type);
    const readToken1 = await reader.read(deployedToken.deployed.address);
    expect(readToken1.config.destinationGas[DOMAIN_1]).to.equal('100000');

    // Update only gas (router address unchanged)
    const updatedConfig: DeployedRawWarpArtifact = {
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
      await ctx.providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
    }

    // Verify gas changed
    const readToken2 = await reader.read(deployedToken.deployed.address);
    const domain1Router = readToken2.config.remoteRouters[DOMAIN_1];
    assert(domain1Router, `Missing remote router for ${DOMAIN_1}`);
    expect(readToken2.config.destinationGas[DOMAIN_1]).to.equal('200000');
    expect(eqAddressAleo(domain1Router.address, routerAddress)).to.be.true;
  });

  it('should transfer ownership via update (ownership last)', async () => {
    if (ctx.preDeployedToken) {
      // Ownership transfer is irreversible — skip to avoid breaking subsequent tests
      return;
    }
    const initialConfig = getConfig();

    const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
    const [deployedToken] = await writer.create({
      config: initialConfig,
    });

    const customIsmAddress = TEST_ALEO_BURN_ADDRESS;

    // Update routers, ISM, AND ownership
    const updatedConfig: DeployedRawWarpArtifact = {
      ...deployedToken,
      config: {
        ...deployedToken.config,
        owner: TEST_ALEO_BURN_ADDRESS,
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

    const txs = await writer.update(updatedConfig);
    expect(txs).to.be.an('array').with.length.greaterThan(0);

    // Verify ownership transfer is the LAST transaction
    const lastTx = txs[txs.length - 1];
    assert(lastTx, 'Expected at least one ownership update transaction');
    expect(lastTx.annotation).to.include('owner');

    // Execute all transactions
    for (const tx of txs) {
      await ctx.providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
    }

    // Verify router enrollment, ISM, AND ownership transfer succeeded
    const reader = ctx.artifactManager.createReader(type);
    const readToken = await reader.read(deployedToken.deployed.address);
    const domain1Router = readToken.config.remoteRouters[DOMAIN_1];
    assert(domain1Router, `Missing remote router for ${DOMAIN_1}`);

    expect(domain1Router.address).to.equal(
      '0xc2c6885c3c9e16064d86ce46b7a1ac57888a1e60b2ce88d2504347d3418399c4',
    );
    expect(readToken.config.interchainSecurityModule?.deployed.address).to.be
      .undefined;
    expect(eqAddressAleo(readToken.config.owner, TEST_ALEO_BURN_ADDRESS)).to.be
      .true;
  });

  it('should return no update transactions when config is unchanged', async () => {
    const config = getConfig();

    const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
    const deployedToken = await getDeployedToken(config);

    const txs = await writer.update(deployedToken);
    expect(txs).to.be.an('array').with.length(0);
  });

  describe('ISM updates', function () {
    it('should unset ISM when changed from address to undefined', async () => {
      const initialConfig = getConfig();

      const ismWriter = ctx.ismArtifactManager.createWriter(
        AltVM.IsmType.TEST_ISM,
        ctx.aleoSigner,
      );
      const [deployedIsm] = await ismWriter.create({
        config: { type: AltVM.IsmType.TEST_ISM },
      });
      const customIsmAddress = deployedIsm.deployed.address;

      // Create with ISM set
      initialConfig.interchainSecurityModule = {
        artifactState: ArtifactState.UNDERIVED,
        deployed: {
          address: customIsmAddress,
        },
      };

      const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
      const deployedToken = await getDeployedToken(initialConfig);

      // Verify ISM is set
      const reader = ctx.artifactManager.createReader(type);
      const readToken1 = await reader.read(deployedToken.deployed.address);
      assert(
        readToken1.config.interchainSecurityModule?.deployed.address,
        'ISM address should exist',
      );
      expect(
        eqAddressAleo(
          readToken1.config.interchainSecurityModule.deployed.address,
          customIsmAddress,
        ),
      ).to.be.true;

      // Update to clear ISM (set to undefined)
      const updatedConfig: DeployedRawWarpArtifact = {
        ...deployedToken,
        config: {
          ...deployedToken.config,
          interchainSecurityModule: undefined,
        },
      };

      const txs = await writer.update(updatedConfig);
      expect(txs).to.be.an('array').with.length.greaterThan(0);

      // Execute update
      for (const tx of txs) {
        await ctx.providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
      }

      // Verify ISM is now unset
      const readToken2 = await reader.read(deployedToken.deployed.address);
      expect(readToken2.config.interchainSecurityModule).to.be.undefined;
    });

    it('should set ISM when changed from undefined to address', async () => {
      const initialConfig = getConfig();
      // Start with no ISM
      initialConfig.interchainSecurityModule = undefined;

      const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
      const deployedToken = await getDeployedToken(initialConfig);

      // Verify ISM is unset
      const reader = ctx.artifactManager.createReader(type);
      const readToken1 = await reader.read(deployedToken.deployed.address);
      expect(readToken1.config.interchainSecurityModule).to.be.undefined;

      // Update to set ISM
      const ismWriter = ctx.ismArtifactManager.createWriter(
        AltVM.IsmType.TEST_ISM,
        ctx.aleoSigner,
      );
      const [deployedIsm] = await ismWriter.create({
        config: { type: AltVM.IsmType.TEST_ISM },
      });
      const customIsmAddress = deployedIsm.deployed.address;

      const updatedConfig: DeployedRawWarpArtifact = {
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
        await ctx.providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
      }

      // Verify ISM is now set
      const readToken2 = await reader.read(deployedToken.deployed.address);
      assert(
        readToken2.config.interchainSecurityModule?.deployed.address,
        'ISM address should exist',
      );
      expect(
        eqAddressAleo(
          readToken2.config.interchainSecurityModule.deployed.address,
          customIsmAddress,
        ),
      ).to.be.true;
    });

    it('should change ISM when updated to different address', async () => {
      const initialConfig = getConfig();

      const ismWriter = ctx.ismArtifactManager.createWriter(
        AltVM.IsmType.TEST_ISM,
        ctx.aleoSigner,
      );
      const [firstIsm] = await ismWriter.create({
        config: { type: AltVM.IsmType.TEST_ISM },
      });
      const firstIsmAddress = firstIsm.deployed.address;
      const [secondIsm] = await ismWriter.create({
        config: { type: AltVM.IsmType.TEST_ISM },
      });
      const secondIsmAddress = secondIsm.deployed.address;

      // Create with first ISM
      initialConfig.interchainSecurityModule = {
        artifactState: ArtifactState.UNDERIVED,
        deployed: {
          address: firstIsmAddress,
        },
      };

      const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
      const deployedToken = await getDeployedToken(initialConfig);

      // Verify first ISM is set
      const reader = ctx.artifactManager.createReader(type);
      const readToken1 = await reader.read(deployedToken.deployed.address);

      assert(
        readToken1.config.interchainSecurityModule?.deployed.address,
        'ISM address should exist',
      );
      expect(
        eqAddressAleo(
          readToken1.config.interchainSecurityModule.deployed.address,
          firstIsmAddress,
        ),
      ).to.be.true;

      // Update to second ISM
      const updatedConfig: DeployedRawWarpArtifact = {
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
        await ctx.providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
      }

      // Verify ISM changed to second address
      const readToken2 = await reader.read(deployedToken.deployed.address);
      assert(
        readToken2.config.interchainSecurityModule?.deployed.address,
        'ISM address should exist',
      );
      expect(
        eqAddressAleo(
          readToken2.config.interchainSecurityModule.deployed.address,
          secondIsmAddress,
        ),
      ).to.be.true;
    });

    it('should not generate ISM update tx when ISM unchanged', async () => {
      const initialConfig = getConfig();
      const customIsmAddress = TEST_ALEO_BURN_ADDRESS;

      // Create with ISM
      initialConfig.interchainSecurityModule = {
        artifactState: ArtifactState.UNDERIVED,
        deployed: {
          address: customIsmAddress,
        },
      };

      const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
      const deployedToken = await getDeployedToken(initialConfig);

      // Update with same ISM (no change)
      const txs = await writer.update(deployedToken);

      // Should have no transactions (ISM unchanged)
      expect(txs).to.be.an('array').with.length(0);
    });

    it('should not generate ISM update tx when both undefined', async () => {
      const initialConfig = getConfig();
      // Create without ISM
      initialConfig.interchainSecurityModule = undefined;

      const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
      const deployedToken = await getDeployedToken(initialConfig);

      // Update with ISM still undefined (no change)
      const txs = await writer.update(deployedToken);

      // Should have no transactions (ISM still undefined)
      expect(txs).to.be.an('array').with.length(0);
    });

    it('should not generate ISM update tx when current ism is undefined and the 0 address is provided in the config', async () => {
      const initialConfig = getConfig();

      const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
      const deployedToken = await getDeployedToken(initialConfig);

      const updatedConfig: DeployedRawWarpArtifact = {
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

  describe('Hook updates', function () {
    it('should unset hook when changed from address to undefined', async () => {
      const initialConfig = getConfig();

      const hookWriter = ctx.hookArtifactManager.createWriter(
        AltVM.HookType.MERKLE_TREE,
        ctx.aleoSigner,
      );
      const [deployedHook] = await hookWriter.create({
        config: { type: AltVM.HookType.MERKLE_TREE },
      });
      const customHookAddress = deployedHook.deployed.address;

      // Create with hook set
      initialConfig.hook = {
        artifactState: ArtifactState.UNDERIVED,
        deployed: {
          address: customHookAddress,
        },
      };

      const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
      const deployedToken = await getDeployedToken(initialConfig);

      // Verify hook is set
      const reader = ctx.artifactManager.createReader(type);
      const readToken1 = await reader.read(deployedToken.deployed.address);
      assert(
        readToken1.config.hook?.deployed.address,
        'Hook address should exist',
      );
      expect(
        eqAddressAleo(
          readToken1.config.hook.deployed.address,
          customHookAddress,
        ),
      ).to.be.true;

      // Update to clear hook (set to undefined)
      const updatedConfig: DeployedRawWarpArtifact = {
        ...deployedToken,
        config: {
          ...deployedToken.config,
          hook: undefined,
        },
      };

      const txs = await writer.update(updatedConfig);
      expect(txs).to.be.an('array').with.length.greaterThan(0);

      // Execute update
      for (const tx of txs) {
        await ctx.providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
      }

      // Verify hook is now unset
      const readToken2 = await reader.read(deployedToken.deployed.address);
      expect(readToken2.config.hook).to.be.undefined;
    });

    it('should set hook when changed from undefined to address', async () => {
      const initialConfig = getConfig();
      // Start with no hook
      initialConfig.hook = undefined;

      const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
      const deployedToken = await getDeployedToken(initialConfig);

      // Verify hook is unset
      const reader = ctx.artifactManager.createReader(type);
      const readToken1 = await reader.read(deployedToken.deployed.address);
      expect(readToken1.config.hook).to.be.undefined;

      // Update to set hook
      const hookWriter = ctx.hookArtifactManager.createWriter(
        AltVM.HookType.MERKLE_TREE,
        ctx.aleoSigner,
      );
      const [deployedHook] = await hookWriter.create({
        config: { type: AltVM.HookType.MERKLE_TREE },
      });
      const customHookAddress = deployedHook.deployed.address;

      const updatedConfig: DeployedRawWarpArtifact = {
        ...deployedToken,
        config: {
          ...deployedToken.config,
          hook: {
            artifactState: ArtifactState.UNDERIVED,
            deployed: {
              address: customHookAddress,
            },
          },
        },
      };

      const txs = await writer.update(updatedConfig);
      expect(txs).to.be.an('array').with.length.greaterThan(0);

      // Execute update
      for (const tx of txs) {
        await ctx.providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
      }

      // Verify hook is now set
      const readToken2 = await reader.read(deployedToken.deployed.address);
      assert(
        readToken2.config.hook?.deployed.address,
        'Hook address should exist',
      );
      expect(
        eqAddressAleo(
          readToken2.config.hook.deployed.address,
          customHookAddress,
        ),
      ).to.be.true;
    });

    it('should change hook when updated to different address', async () => {
      const initialConfig = getConfig();

      const hookWriter = ctx.hookArtifactManager.createWriter(
        AltVM.HookType.MERKLE_TREE,
        ctx.aleoSigner,
      );
      const [firstHook] = await hookWriter.create({
        config: { type: AltVM.HookType.MERKLE_TREE },
      });
      const firstHookAddress = firstHook.deployed.address;
      const [secondHook] = await hookWriter.create({
        config: { type: AltVM.HookType.MERKLE_TREE },
      });
      const secondHookAddress = secondHook.deployed.address;

      // Create with first hook
      initialConfig.hook = {
        artifactState: ArtifactState.UNDERIVED,
        deployed: {
          address: firstHookAddress,
        },
      };

      const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
      const deployedToken = await getDeployedToken(initialConfig);

      // Verify first hook is set
      const reader = ctx.artifactManager.createReader(type);
      const readToken1 = await reader.read(deployedToken.deployed.address);

      assert(
        readToken1.config.hook?.deployed.address,
        'Hook address should exist',
      );
      expect(
        eqAddressAleo(
          readToken1.config.hook.deployed.address,
          firstHookAddress,
        ),
      ).to.be.true;

      // Update to second hook
      const updatedConfig: DeployedRawWarpArtifact = {
        ...deployedToken,
        config: {
          ...deployedToken.config,
          hook: {
            artifactState: ArtifactState.UNDERIVED,
            deployed: {
              address: secondHookAddress,
            },
          },
        },
      };

      const txs = await writer.update(updatedConfig);
      expect(txs).to.be.an('array').with.length.greaterThan(0);

      // Execute update
      for (const tx of txs) {
        await ctx.providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
      }

      // Verify hook changed to second address
      const readToken2 = await reader.read(deployedToken.deployed.address);
      assert(
        readToken2.config.hook?.deployed.address,
        'Hook address should exist',
      );
      expect(
        eqAddressAleo(
          readToken2.config.hook.deployed.address,
          secondHookAddress,
        ),
      ).to.be.true;
    });

    it('should not generate hook update tx when hook unchanged', async () => {
      const initialConfig = getConfig();
      const customHookAddress = TEST_ALEO_BURN_ADDRESS;

      // Create with hook
      initialConfig.hook = {
        artifactState: ArtifactState.UNDERIVED,
        deployed: {
          address: customHookAddress,
        },
      };

      const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
      const deployedToken = await getDeployedToken(initialConfig);

      // Update with same hook (no change)
      const txs = await writer.update(deployedToken);

      // Should have no transactions (hook unchanged)
      expect(txs).to.be.an('array').with.length(0);
    });

    it('should not generate hook update tx when both undefined', async () => {
      const initialConfig = getConfig();
      // Create without hook
      initialConfig.hook = undefined;

      const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
      const deployedToken = await getDeployedToken(initialConfig);

      // Update with hook still undefined (no change)
      const txs = await writer.update(deployedToken);

      // Should have no transactions (hook still undefined)
      expect(txs).to.be.an('array').with.length(0);
    });

    it('should unset hook when changed to zero address', async () => {
      const initialConfig = getConfig();

      // Create a real hook to start with
      const hookWriter = ctx.hookArtifactManager.createWriter(
        AltVM.HookType.MERKLE_TREE,
        ctx.aleoSigner,
      );
      const [deployedHook] = await hookWriter.create({
        config: { type: AltVM.HookType.MERKLE_TREE },
      });
      const customHookAddress = deployedHook.deployed.address;

      // Create with hook set
      initialConfig.hook = {
        artifactState: ArtifactState.UNDERIVED,
        deployed: {
          address: customHookAddress,
        },
      };

      const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
      const deployedToken = await getDeployedToken(initialConfig);

      // Verify hook is set
      const reader = ctx.artifactManager.createReader(type);
      const readToken1 = await reader.read(deployedToken.deployed.address);
      assert(
        readToken1.config.hook?.deployed.address,
        'Hook address should exist',
      );
      expect(
        eqAddressAleo(
          readToken1.config.hook.deployed.address,
          customHookAddress,
        ),
      ).to.be.true;

      // Update to zero address (should unset hook)
      const zeroAddress = TEST_ALEO_BURN_ADDRESS;
      const updatedConfig: DeployedRawWarpArtifact = {
        ...deployedToken,
        config: {
          ...deployedToken.config,
          hook: {
            artifactState: ArtifactState.UNDERIVED,
            deployed: {
              address: zeroAddress,
            },
          },
        },
      };

      const txs = await writer.update(updatedConfig);
      expect(txs).to.be.an('array').with.length.greaterThan(0);

      // Execute update
      for (const tx of txs) {
        await ctx.providerSdkSigner.sendAndConfirmTransaction(tx.transaction);
      }

      // Verify hook is now unset (zero address treated as unset)
      const readToken2 = await reader.read(deployedToken.deployed.address);
      expect(readToken2.config.hook).to.be.undefined;
    });

    it('should not generate hook update tx when current hook is undefined and the 0 address is provided in the config', async () => {
      const initialConfig = getConfig();

      const writer = ctx.artifactManager.createWriter(type, ctx.aleoSigner);
      const deployedToken = await getDeployedToken(initialConfig);

      const updatedConfig: DeployedRawWarpArtifact = {
        ...deployedToken,
        config: {
          ...deployedToken.config,
          hook: {
            artifactState: ArtifactState.UNDERIVED,
            deployed: {
              address: '0x0000000000000000000000000000000000000000',
            },
          },
        },
      };

      // Try to update with Hook still undefined (should not generate tx)
      const txs = await writer.update(updatedConfig);

      // Should generate 0 transactions (Hook unchanged)
      expect(txs).to.be.an('array').with.length(0);
    });
  });

  it(`should detect and read ${testCase.name} token via readWarpToken`, async () => {
    const config = getConfig();

    const deployedToken = await getDeployedToken(config);

    // Read via generic readWarpToken (without knowing the type)
    const readToken = await ctx.artifactManager.readWarpToken(
      deployedToken.deployed.address,
    );

    expect(readToken.artifactState).to.equal(ArtifactState.DEPLOYED);
    expect(readToken.config.type).to.equal(type);
    expect(readToken.deployed.address).to.equal(deployedToken.deployed.address);
  });
}
