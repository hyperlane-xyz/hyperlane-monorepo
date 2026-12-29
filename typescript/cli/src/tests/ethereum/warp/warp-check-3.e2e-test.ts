import { expect } from 'chai';
import { Wallet } from 'ethers';
import { zeroAddress } from 'viem';

import { type ERC20Test } from '@hyperlane-xyz/core';
import { type ChainAddresses } from '@hyperlane-xyz/registry';
import {
  type HookConfig,
  HookType,
  type IsmConfig,
  IsmType,
  TokenType,
  type WarpCoreConfig,
  type WarpRouteDeployConfig,
  randomAddress,
} from '@hyperlane-xyz/sdk';
import { type Address, addressToBytes32 } from '@hyperlane-xyz/utils';

import { readYamlOrJson, writeYamlOrJson } from '../../../utils/files.js';
import { deployOrUseExistingCore } from '../commands/core.js';
import { deployToken } from '../commands/helpers.js';
import {
  hyperlaneWarpApply,
  hyperlaneWarpCheckRaw,
  hyperlaneWarpDeploy,
} from '../commands/warp.js';
import {
  ANVIL_KEY,
  CHAIN_NAME_2,
  CHAIN_NAME_3,
  CORE_CONFIG_PATH,
  DEFAULT_E2E_TEST_TIMEOUT,
  WARP_DEPLOY_OUTPUT_PATH,
  getCombinedWarpRoutePath,
  getWarpRouteId,
} from '../consts.js';

describe('hyperlane warp check e2e tests', async function () {
  this.timeout(2 * DEFAULT_E2E_TEST_TIMEOUT);

  let chain2Addresses: ChainAddresses = {};
  let chain3Addresses: ChainAddresses = {};
  let token: ERC20Test;
  let tokenSymbol: string;
  let ownerAddress: Address;
  let combinedWarpCoreConfigPath: string;
  let warpConfig: WarpRouteDeployConfig;

  before(async function () {
    [chain2Addresses, chain3Addresses] = await Promise.all([
      deployOrUseExistingCore(CHAIN_NAME_2, CORE_CONFIG_PATH, ANVIL_KEY),
      deployOrUseExistingCore(CHAIN_NAME_3, CORE_CONFIG_PATH, ANVIL_KEY),
    ]);

    token = await deployToken(ANVIL_KEY, CHAIN_NAME_2);
    tokenSymbol = await token.symbol();

    combinedWarpCoreConfigPath = getCombinedWarpRoutePath(tokenSymbol, [
      CHAIN_NAME_3,
    ]);
  });

  async function deployAndExportWarpRoute(): Promise<{
    warpConfig: WarpRouteDeployConfig;
    warpRouteId: string;
  }> {
    writeYamlOrJson(WARP_DEPLOY_OUTPUT_PATH, warpConfig);

    const currentWarpId = getWarpRouteId(tokenSymbol, [CHAIN_NAME_3]);

    await hyperlaneWarpDeploy(WARP_DEPLOY_OUTPUT_PATH, currentWarpId);

    return { warpConfig, warpRouteId: currentWarpId };
  }

  // Reset config before each test to avoid test changes intertwining
  beforeEach(async function () {
    ownerAddress = new Wallet(ANVIL_KEY).address;
    warpConfig = {
      [CHAIN_NAME_2]: {
        type: TokenType.collateral,
        token: token.address,
        mailbox: chain2Addresses.mailbox,
        owner: ownerAddress,
      },
      [CHAIN_NAME_3]: {
        type: TokenType.synthetic,
        mailbox: chain3Addresses.mailbox,
        owner: ownerAddress,
      },
    };
  });

  describe('hyperlane warp check --warp-route-id ...', () => {
    it(`should not find any differences between the on chain config and the local one`, async function () {
      const { warpRouteId } = await deployAndExportWarpRoute();

      const output = await hyperlaneWarpCheckRaw({
        warpRouteId,
      });

      expect(output.exitCode).to.equal(0);
      expect(output.text()).to.includes('No violations found');
    });

    describe('when using a custom ISM', () => {
      before(async function () {
        warpConfig[CHAIN_NAME_3].interchainSecurityModule = {
          type: IsmType.TRUSTED_RELAYER,
          relayer: ownerAddress,
        };
      });

      it(`should not find any differences between the on chain config and the local one`, async function () {
        const { warpRouteId } = await deployAndExportWarpRoute();

        const output = await hyperlaneWarpCheckRaw({
          warpRouteId,
        });

        expect(output.exitCode).to.equal(0);
        expect(output.text()).to.includes('No violations found');
      });
    });

    describe('when using a custom hook', () => {
      before(async function () {
        warpConfig[CHAIN_NAME_3].hook = {
          type: HookType.PROTOCOL_FEE,
          protocolFee: '1',
          maxProtocolFee: '1',
          owner: ownerAddress,
          beneficiary: ownerAddress,
        };
      });

      it(`should not find any differences between the on chain config and the local one`, async function () {
        const { warpRouteId } = await deployAndExportWarpRoute();

        const output = await hyperlaneWarpCheckRaw({
          warpRouteId,
        });

        expect(output.exitCode).to.equal(0);
        expect(output.text()).to.includes('No violations found');
      });
    });

    describe('when using aggregations with two pausable members', () => {
      // Fixed owners so that the members of both sides order alike when the
      // owner of the second one is replaced by WRONG_OWNER.
      const OWNER_A = '0x1111111111111111111111111111111111111111';
      const OWNER_B = '0x2222222222222222222222222222222222222222';
      const WRONG_OWNER = '0x3333333333333333333333333333333333333333';
      const MAX_CAPACITY = (86400n * 10n ** 18n).toString();

      function aggregationIsm(ownerOfB: Address, reversed = false): IsmConfig {
        const modules: IsmConfig[] = [
          { type: IsmType.MAILBOX_DEFAULT },
          { type: IsmType.PAUSABLE, owner: OWNER_A, paused: false },
          { type: IsmType.PAUSABLE, owner: ownerOfB, paused: false },
          {
            type: IsmType.RATE_LIMITED,
            owner: ownerAddress,
            maxCapacity: MAX_CAPACITY,
            duration: 86400n,
          },
        ];
        return {
          type: IsmType.AGGREGATION,
          threshold: modules.length,
          modules: reversed ? [...modules].reverse() : modules,
        };
      }

      function aggregationHook(
        ownerOfB: Address,
        reversed = false,
      ): HookConfig {
        const hooks: HookConfig[] = [
          { type: HookType.MAILBOX_DEFAULT },
          { type: HookType.PAUSABLE, owner: OWNER_A, paused: false },
          { type: HookType.PAUSABLE, owner: ownerOfB, paused: false },
          {
            type: HookType.RATE_LIMITED,
            owner: ownerAddress,
            maxCapacity: MAX_CAPACITY,
            duration: 86400n,
          },
        ];
        return {
          type: HookType.AGGREGATION,
          hooks: reversed ? [...hooks].reverse() : hooks,
        };
      }

      function checkWithDeployConfig(
        warpDeployConfig: WarpRouteDeployConfig,
        warpRouteId: string,
      ) {
        writeYamlOrJson(
          combinedWarpCoreConfigPath.replace('-config.yaml', '-deploy.yaml'),
          warpDeployConfig,
        );
        return hyperlaneWarpCheckRaw({ warpRouteId }).stdio('pipe').nothrow();
      }

      it('should not find any differences when the members are listed in either order', async function () {
        warpConfig[CHAIN_NAME_3].interchainSecurityModule =
          aggregationIsm(OWNER_B);
        warpConfig[CHAIN_NAME_3].hook = aggregationHook(OWNER_B);
        const { warpConfig: warpDeployConfig, warpRouteId } =
          await deployAndExportWarpRoute();

        for (const reversed of [false, true]) {
          warpDeployConfig[CHAIN_NAME_3].interchainSecurityModule =
            aggregationIsm(OWNER_B, reversed);
          warpDeployConfig[CHAIN_NAME_3].hook = aggregationHook(
            OWNER_B,
            reversed,
          );

          const output = await checkWithDeployConfig(
            warpDeployConfig,
            warpRouteId,
          );

          expect(output.exitCode).to.equal(0);
          expect(output.text()).to.includes('No violations found');
        }
      });

      it('should find the owner difference of one of the pausable members', async function () {
        warpConfig[CHAIN_NAME_3].interchainSecurityModule =
          aggregationIsm(OWNER_B);
        warpConfig[CHAIN_NAME_3].hook = aggregationHook(OWNER_B);
        const { warpConfig: warpDeployConfig, warpRouteId } =
          await deployAndExportWarpRoute();

        warpDeployConfig[CHAIN_NAME_3].interchainSecurityModule =
          aggregationIsm(WRONG_OWNER, true);

        const output = await checkWithDeployConfig(
          warpDeployConfig,
          warpRouteId,
        );

        expect(output.exitCode).to.equal(1);
        const text = output.text();
        expect(text).to.include(`EXPECTED: "${WRONG_OWNER}"\n`);
        expect(text).to.include(`ACTUAL: "${OWNER_B}"\n`);
        expect(text).to.not.include(`ACTUAL: "${OWNER_A}"\n`);
      });
    });

    it(`should find differences between the local config and the on chain config in the ism`, async function () {
      const { warpConfig: warpDeployConfig, warpRouteId } =
        await deployAndExportWarpRoute();
      warpDeployConfig[CHAIN_NAME_3].interchainSecurityModule = {
        type: IsmType.TRUSTED_RELAYER,
        relayer: ownerAddress,
      };
      const expectedDiffText = `EXPECTED:`;
      const expectedActualText = `ACTUAL: "${zeroAddress.toLowerCase()}"\n`;

      const registryDeployPath = combinedWarpCoreConfigPath.replace(
        '-config.yaml',
        '-deploy.yaml',
      );
      writeYamlOrJson(registryDeployPath, warpDeployConfig);
      const output = await hyperlaneWarpCheckRaw({
        warpRouteId,
      })
        .stdio('pipe')
        .nothrow();

      expect(output.exitCode).to.equal(1);
      expect(output.text().includes(expectedDiffText)).to.be.true;
      expect(output.text().includes(expectedActualText)).to.be.true;
    });

    it(`should find differences between the local config and the on chain config`, async function () {
      const { warpConfig: warpDeployConfig, warpRouteId } =
        await deployAndExportWarpRoute();

      const wrongOwner = randomAddress();
      warpDeployConfig[CHAIN_NAME_3].owner = wrongOwner;

      const expectedDiffText = `EXPECTED: "${wrongOwner.toLowerCase()}"\n`;
      const expectedActualText = `ACTUAL: "${ownerAddress.toLowerCase()}"\n`;

      const registryDeployPath = combinedWarpCoreConfigPath.replace(
        '-config.yaml',
        '-deploy.yaml',
      );
      writeYamlOrJson(registryDeployPath, warpDeployConfig);

      const output = await hyperlaneWarpCheckRaw({
        warpRouteId,
      }).nothrow();

      expect(output.exitCode).to.equal(1);
      expect(output.text().includes(expectedDiffText)).to.be.true;
      expect(output.text().includes(expectedActualText)).to.be.true;
    });

    it(`should find differences in the remoteRouters config between the local and on chain config`, async function () {
      const { warpConfig: warpDeployConfig, warpRouteId } =
        await deployAndExportWarpRoute();

      // Unenroll CHAIN 2 from CHAIN 3
      warpDeployConfig[CHAIN_NAME_3].remoteRouters = {};

      const registryDeployPath = combinedWarpCoreConfigPath.replace(
        '-config.yaml',
        '-deploy.yaml',
      );
      writeYamlOrJson(registryDeployPath, warpDeployConfig);
      await hyperlaneWarpApply(warpRouteId);

      // Reset the config to the original state to trigger the inconsistency
      warpDeployConfig[CHAIN_NAME_3].remoteRouters = undefined;
      writeYamlOrJson(registryDeployPath, warpDeployConfig);

      const warpCore: WarpCoreConfig = readYamlOrJson(
        combinedWarpCoreConfigPath,
      );

      // Find the token for CHAIN_NAME_2 since we're unenrolling it from CHAIN 3
      const chain2Token = warpCore.tokens.find(
        (token) => token.chainName === CHAIN_NAME_2,
      );
      expect(chain2Token).to.not.be.undefined;

      const expectedActualText = `ACTUAL: ""\n`;
      const expectedDiffTextRegex = new RegExp(
        `EXPECTED:\\s*address:\\s*"${addressToBytes32(chain2Token!.addressOrDenom!)}"`,
      );

      const output = await hyperlaneWarpCheckRaw({
        warpRouteId,
      }).nothrow();

      expect(output.exitCode).to.equal(1);
      expect(output.text()).to.match(expectedDiffTextRegex);
      expect(output.text()).to.includes(expectedActualText);
    });
  });
});
