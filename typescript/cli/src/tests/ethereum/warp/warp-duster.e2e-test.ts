import { expect } from 'chai';
import { Wallet, utils } from 'ethers';
import fs from 'fs';
import path from 'path';
import { $ } from 'zx';

import { createWarpRouteConfigId } from '@hyperlane-xyz/registry';
import {
  type ChainMetadata,
  TokenType,
  type WarpCoreConfig,
  type WarpRouteDeployConfig,
} from '@hyperlane-xyz/sdk';
import { toWei } from '@hyperlane-xyz/utils';

import { readYamlOrJson, writeYamlOrJson } from '../../../utils/files.js';
import { deployOrUseExistingCore } from '../commands/core.js';
import { deployToken, localTestRunCmdPrefix } from '../commands/helpers.js';
import {
  hyperlaneWarpDeploy,
  hyperlaneWarpDusterRaw,
} from '../commands/warp.js';
import {
  ANVIL_DEPLOYER_ADDRESS,
  ANVIL_KEY,
  CHAIN_3_METADATA_PATH,
  CHAIN_NAME_2,
  CHAIN_NAME_3,
  CORE_CONFIG_PATH,
  DEFAULT_E2E_TEST_TIMEOUT,
  REGISTRY_PATH,
  TEMP_PATH,
  getKeyFlags,
} from '../consts.js';
import { createLocalProvider } from '../localProvider.js';

describe('hyperlane warp duster e2e tests', async function () {
  this.timeout(2 * DEFAULT_E2E_TEST_TIMEOUT);

  let warpRouteId: string;
  let warpDeploymentPath: string;
  let warpCoreConfigPath: string;
  let warpRouteDeployConfig: WarpRouteDeployConfig;
  let warpCoreConfig: WarpCoreConfig;
  let chain3Metadata: ChainMetadata;

  before(async () => {
    const [chain2Addresses, chain3Addresses] = await Promise.all([
      deployOrUseExistingCore(CHAIN_NAME_2, CORE_CONFIG_PATH, ANVIL_KEY),
      deployOrUseExistingCore(CHAIN_NAME_3, CORE_CONFIG_PATH, ANVIL_KEY),
    ]);

    const tokenChain2 = await deployToken(ANVIL_KEY, CHAIN_NAME_2);
    const tokenSymbol = await tokenChain2.symbol();

    warpRouteId = createWarpRouteConfigId(
      tokenSymbol,
      [CHAIN_NAME_2, CHAIN_NAME_3].sort().join('-'),
    );
    const basePath = `${REGISTRY_PATH}/deployments/warp_routes/${warpRouteId}`;
    warpDeploymentPath = `${basePath}-deploy.yaml`;
    warpCoreConfigPath = `${basePath}-config.yaml`;

    warpRouteDeployConfig = {
      [CHAIN_NAME_2]: {
        type: TokenType.collateral,
        token: tokenChain2.address,
        mailbox: chain2Addresses.mailbox,
        owner: ANVIL_DEPLOYER_ADDRESS,
      },
      [CHAIN_NAME_3]: {
        type: TokenType.synthetic,
        mailbox: chain3Addresses.mailbox,
        owner: ANVIL_DEPLOYER_ADDRESS,
      },
    };
    writeYamlOrJson(warpDeploymentPath, warpRouteDeployConfig);
    await hyperlaneWarpDeploy(warpDeploymentPath, warpRouteId);

    warpCoreConfig = readYamlOrJson(warpCoreConfigPath);
    chain3Metadata = readYamlOrJson(CHAIN_3_METADATA_PATH);
  });

  beforeEach(() => {
    writeYamlOrJson(warpDeploymentPath, warpRouteDeployConfig);
    writeYamlOrJson(warpCoreConfigPath, warpCoreConfig);
  });

  it('runs config-driven dryRun without prompting for a signing key and funds zero-gas recipients in live mode', async () => {
    const freshRecipient = Wallet.createRandom().address;
    const destProvider = createLocalProvider(chain3Metadata.rpcUrls[0].http);

    // Bridge tokens to a fresh zero-ETH recipient on anvil3
    await $`${localTestRunCmdPrefix()} hyperlane warp send \
      --relay \
      --registry ${REGISTRY_PATH} \
      --origin ${CHAIN_NAME_2} \
      --destination ${CHAIN_NAME_3} \
      --recipient ${freshRecipient} \
      --warp-route-id ${warpRouteId} \
      ${getKeyFlags(ANVIL_KEY)} \
      --verbosity debug \
      --yes \
      --amount ${toWei(1)}`;

    expect((await destProvider.getBalance(freshRecipient)).toBigInt()).to.equal(
      0n,
    );

    const dusterDir = fs.mkdtempSync(path.join(TEMP_PATH, 'warp-duster-e2e-'));
    try {
      const stateFile = path.join(dusterDir, 'state.json');
      const dusterConfigPath = path.join(dusterDir, 'duster-config.yaml');
      writeYamlOrJson(dusterConfigPath, {
        warpRouteId,
        dryRun: true,
        dustAmount: '0.002',
        lookbackBlocks: 25,
        stateFile,
        chains: {
          [CHAIN_NAME_3]: {
            enabled: true,
          },
        },
      });

      // Invoke CLI with config setting dryRun: true and NO signing key
      const dryOutput = await hyperlaneWarpDusterRaw({
        configPath: dusterConfigPath,
        chains: [CHAIN_NAME_3],
        once: true,
      });
      const combinedDryLogs = `${dryOutput.stdout}\n${dryOutput.stderr}`;
      expect(combinedDryLogs).to.not.include('Please enter the private key');
      expect(combinedDryLogs).to.include('Dry-run cycle finished: 1 recipient');
      expect(fs.existsSync(stateFile)).to.be.false;
      expect(
        (await destProvider.getBalance(freshRecipient)).toBigInt(),
      ).to.equal(0n);

      // Now run live --once with signing key against the same stateFile
      const liveOutput = await hyperlaneWarpDusterRaw({
        warpRouteId,
        chains: [CHAIN_NAME_3],
        dustAmount: '0.002',
        lookbackBlocks: 25,
        stateFile,
        once: true,
        privateKey: ANVIL_KEY,
      });
      const combinedLiveLogs = `${liveOutput.stdout}\n${liveOutput.stderr}`;
      expect(combinedLiveLogs).to.include(
        'Duster cycle finished: 1 recipient(s) dusted',
      );
      expect(
        (await destProvider.getBalance(freshRecipient)).toBigInt(),
      ).to.equal(utils.parseEther('0.002').toBigInt());
    } finally {
      fs.rmSync(dusterDir, { recursive: true, force: true });
    }
  });
});
