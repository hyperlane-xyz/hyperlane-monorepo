import { expect } from 'chai';
import { Wallet } from 'ethers';

import {
  type CoreConfig,
  HookType,
  IsmType,
  type MerkleTreeHookConfig,
  type ProtocolFeeHookConfig,
  ProtocolFeeSchema,
  randomAddress,
} from '@hyperlane-xyz/sdk';
import {
  type Address,
  ProtocolType,
  normalizeAddress,
  toWei,
} from '@hyperlane-xyz/utils';

import { readYamlOrJson } from '../../../utils/files.js';
import { HyperlaneE2ECoreTestCommands } from '../../commands/core.js';
import {
  CONFIRM_DETECTED_OWNER_STEP,
  KeyBoardKeys,
  type TestPromptAction,
  handlePrompts,
} from '../../commands/helpers.js';
import {
  ANVIL_KEY,
  CHAIN_NAME_2,
  CORE_CONFIG_PATH,
  CORE_CONFIG_PATH_2,
  DEFAULT_E2E_TEST_TIMEOUT,
  REGISTRY_PATH,
} from '../consts.js';

describe('hyperlane core init e2e tests', async function () {
  this.timeout(2 * DEFAULT_E2E_TEST_TIMEOUT);

  const hyperlaneCore = new HyperlaneE2ECoreTestCommands(
    ProtocolType.Ethereum,
    CHAIN_NAME_2,
    REGISTRY_PATH,
    CORE_CONFIG_PATH,
    CORE_CONFIG_PATH_2,
  );

  function assertCoreInitConfig(
    coreConfig: CoreConfig,
    owner: Address,
    feeHookOwner: Address = owner,
    feeHookBeneficiary: Address = feeHookOwner,
  ): void {
    expect(coreConfig.owner).to.equal(owner);
    expect(coreConfig.proxyAdmin?.owner).to.equal(owner);

    const defaultHookConfig = coreConfig.defaultHook as MerkleTreeHookConfig;
    expect(defaultHookConfig.type).to.equal(HookType.MERKLE_TREE);

    const requiredHookConfig = coreConfig.requiredHook as ProtocolFeeHookConfig;
    expect(requiredHookConfig.type).to.equal(HookType.PROTOCOL_FEE);
    expect(normalizeAddress(requiredHookConfig.owner)).to.equal(feeHookOwner);
    expect(normalizeAddress(requiredHookConfig.beneficiary)).to.equal(
      feeHookBeneficiary,
    );
  }

  describe('hyperlane core init', () => {
    it('should successfully generate the core contract deployment config', async () => {
      const output = hyperlaneCore.init().stdio('pipe');

      const owner = normalizeAddress(randomAddress());
      const feeHookOwner = normalizeAddress(randomAddress());
      const steps: TestPromptAction[] = [
        {
          check: (currentOutput) =>
            currentOutput.includes('Enter the desired owner address:'),
          input: `${owner}${KeyBoardKeys.ENTER}`,
        },
        {
          check: (currentOutput) =>
            currentOutput.includes(
              'For trusted relayer ISM, enter relayer address:',
            ),
          input: `${owner}${KeyBoardKeys.ENTER}`,
        },
        {
          check: (currentOutput) =>
            currentOutput.includes(
              'For Protocol Fee Hook, enter owner address:',
            ),
          input: `${feeHookOwner}${KeyBoardKeys.ENTER}`,
        },
        {
          check: (currentOutput) =>
            !!currentOutput.match(/Use this same address \((.*?)\) for/),
          input: KeyBoardKeys.ENTER,
        },
      ];

      const finalOutput = await handlePrompts(output, steps);

      expect(finalOutput.exitCode).to.equal(0);

      const deploymentCoreConfig: CoreConfig =
        readYamlOrJson(CORE_CONFIG_PATH_2);
      assertCoreInitConfig(deploymentCoreConfig, owner, feeHookOwner);
    });

    it('should prompt for the protocol fees in ether when using --advanced', async () => {
      const output = hyperlaneCore
        .init(undefined, undefined, true)
        .stdio('pipe');

      const owner = normalizeAddress(randomAddress());
      const feeHookOwner = normalizeAddress(randomAddress());
      const steps: TestPromptAction[] = [
        {
          check: (currentOutput) =>
            currentOutput.includes('Enter the desired owner address:'),
          input: `${owner}${KeyBoardKeys.ENTER}`,
        },
        {
          check: (currentOutput) => currentOutput.includes('Select ISM type'),
          // Scroll up through the ISM type list and select the test ISM
          input: `${KeyBoardKeys.ARROW_UP.repeat(3)}${KeyBoardKeys.ENTER}`,
        },
        {
          check: (currentOutput) =>
            currentOutput.includes('Select default hook type'),
          // Select the merkle tree hook
          input: `${KeyBoardKeys.ARROW_DOWN}${KeyBoardKeys.ENTER}`,
        },
        {
          check: (currentOutput) =>
            currentOutput.includes('Select required hook type'),
          // Select the protocol fee hook
          input: `${KeyBoardKeys.ARROW_DOWN.repeat(2)}${KeyBoardKeys.ENTER}`,
        },
        {
          check: (currentOutput) =>
            currentOutput.includes(
              'For Protocol Fee Hook, enter owner address:',
            ),
          input: `${feeHookOwner}${KeyBoardKeys.ENTER}`,
        },
        {
          check: (currentOutput) =>
            !!currentOutput.match(/Use this same address \((.*?)\) for/),
          input: KeyBoardKeys.ENTER,
        },
        {
          check: (currentOutput) =>
            currentOutput.includes(
              'Enter max protocol fee for protocol fee hook (ether):',
            ),
          input: `i${KeyBoardKeys.ENTER}`,
        },
        {
          check: (currentOutput) =>
            currentOutput.includes(
              'Default is set to 0.1 ether; between 0.001 and 0.1 ether is recommended.',
            ),
          input: `0.05${KeyBoardKeys.ENTER}`,
        },
        {
          check: (currentOutput) =>
            currentOutput.includes(
              'Enter protocol fee for protocol fee hook (ether):',
            ),
          input: `i${KeyBoardKeys.ENTER}`,
        },
        {
          check: (currentOutput) =>
            currentOutput.includes(
              'Default is set to 0 ether; must be less than max protocol fee of 0.05 ether.',
            ),
          input: `0.01${KeyBoardKeys.ENTER}`,
        },
        {
          check: (currentOutput) =>
            currentOutput.includes(
              'Enter the desired ProxyAdmin owner address:',
            ),
          input: `${owner}${KeyBoardKeys.ENTER}`,
        },
      ];

      const finalOutput = await handlePrompts(output, steps);

      expect(finalOutput.exitCode).to.equal(0);

      const deploymentCoreConfig: CoreConfig =
        readYamlOrJson(CORE_CONFIG_PATH_2);
      assertCoreInitConfig(deploymentCoreConfig, owner, feeHookOwner);
      expect(deploymentCoreConfig.defaultIsm).to.deep.equal({
        type: IsmType.TEST_ISM,
      });

      const requiredHookConfig = ProtocolFeeSchema.parse(
        deploymentCoreConfig.requiredHook,
      );
      expect(requiredHookConfig.maxProtocolFee).to.equal(toWei('0.05'));
      expect(requiredHookConfig.protocolFee).to.equal(toWei('0.01'));
    });
  });

  describe('HYP_KEY=... hyperlane core init', () => {
    it('should successfully generate the core contract deployment config when confirming owner prompts', async () => {
      const owner = new Wallet(ANVIL_KEY).address;
      const steps: TestPromptAction[] = [
        CONFIRM_DETECTED_OWNER_STEP,
        {
          check: (currentOutput) =>
            !!currentOutput.match(/Use this same address \((.*?)\) for/),
          input: KeyBoardKeys.ENTER,
        },
      ];

      const output = hyperlaneCore.init(undefined, ANVIL_KEY).stdio('pipe');

      const finalOutput = await handlePrompts(output, steps);

      expect(finalOutput.exitCode).to.equal(0);

      const deploymentCoreConfig: CoreConfig =
        readYamlOrJson(CORE_CONFIG_PATH_2);
      assertCoreInitConfig(deploymentCoreConfig, owner);
    });

    it('should successfully generate the core contract deployment config when not confirming owner prompts', async () => {
      const owner = new Wallet(ANVIL_KEY).address;
      const feeHookOwner = normalizeAddress(randomAddress());
      const steps: TestPromptAction[] = [
        CONFIRM_DETECTED_OWNER_STEP,
        {
          check: (currentOutput) =>
            !!currentOutput.match(/Use this same address \((.*?)\) for/),
          input: `no${KeyBoardKeys.ENTER}`,
        },
        {
          check: (currentOutput) =>
            currentOutput.includes('Enter beneficiary address for'),
          input: `${feeHookOwner}${KeyBoardKeys.ENTER}`,
        },
      ];

      const output = hyperlaneCore.init(undefined, ANVIL_KEY).stdio('pipe');

      const finalOutput = await handlePrompts(output, steps);

      expect(finalOutput.exitCode).to.equal(0);

      const deploymentCoreConfig: CoreConfig =
        readYamlOrJson(CORE_CONFIG_PATH_2);
      assertCoreInitConfig(
        deploymentCoreConfig,
        owner,
        undefined,
        feeHookOwner,
      );
    });
  });

  describe('hyperlane core init --key ...', () => {
    it('should successfully generate the core contract deployment config when confirming owner prompts', async () => {
      const owner = new Wallet(ANVIL_KEY).address;
      const steps: TestPromptAction[] = [
        CONFIRM_DETECTED_OWNER_STEP,
        {
          check: (currentOutput) =>
            !!currentOutput.match(/Use this same address \((.*?)\) for/),
          input: KeyBoardKeys.ENTER,
        },
      ];

      const output = hyperlaneCore.init(ANVIL_KEY).stdio('pipe');

      const finalOutput = await handlePrompts(output, steps);

      expect(finalOutput.exitCode).to.equal(0);

      const deploymentCoreConfig: CoreConfig =
        readYamlOrJson(CORE_CONFIG_PATH_2);
      assertCoreInitConfig(deploymentCoreConfig, owner);
    });

    it('should successfully generate the core contract deployment config when not confirming owner prompts', async () => {
      const owner = new Wallet(ANVIL_KEY).address;
      const feeHookOwner = normalizeAddress(randomAddress());
      const steps: TestPromptAction[] = [
        CONFIRM_DETECTED_OWNER_STEP,
        {
          check: (currentOutput) =>
            !!currentOutput.match(/Use this same address \((.*?)\) for/),
          input: `no${KeyBoardKeys.ENTER}`,
        },
        {
          check: (currentOutput) =>
            currentOutput.includes('Enter beneficiary address for'),
          input: `${feeHookOwner}${KeyBoardKeys.ENTER}`,
        },
      ];

      const output = hyperlaneCore.init(ANVIL_KEY).stdio('pipe');

      const finalOutput = await handlePrompts(output, steps);

      expect(finalOutput.exitCode).to.equal(0);

      const deploymentCoreConfig: CoreConfig =
        readYamlOrJson(CORE_CONFIG_PATH_2);
      assertCoreInitConfig(
        deploymentCoreConfig,
        owner,
        undefined,
        feeHookOwner,
      );
    });
  });
});
