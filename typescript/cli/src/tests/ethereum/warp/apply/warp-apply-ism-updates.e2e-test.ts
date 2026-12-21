import { expect } from 'chai';
import { ethers } from 'ethers';

import { RateLimitedIsm__factory } from '@hyperlane-xyz/core';
import { AltVM } from '@hyperlane-xyz/provider-sdk';
import {
  type AggregationIsmConfig,
  type IsmConfig,
  IsmType,
  type PausableIsmConfig,
  type RateLimitedIsmConfig,
  type WarpCoreConfig,
  type WarpRouteDeployConfig,
  normalizeConfig,
  randomAddress,
} from '@hyperlane-xyz/sdk';
import { type Address, ProtocolType, assert } from '@hyperlane-xyz/utils';

import { readYamlOrJson, writeYamlOrJson } from '../../../../utils/files.js';
import { HyperlaneE2ECoreTestCommands } from '../../../commands/core.js';
import { HyperlaneE2EWarpTestCommands } from '../../../commands/warp.js';
import {
  CORE_CONFIG_PATH_BY_PROTOCOL,
  CORE_READ_CONFIG_PATH_BY_PROTOCOL,
  DEFAULT_E2E_TEST_TIMEOUT,
  DEFAULT_EVM_WARP_CORE_PATH,
  DEFAULT_EVM_WARP_DEPLOY_PATH,
  DEFAULT_EVM_WARP_ID,
  DEFAULT_EVM_WARP_READ_OUTPUT_PATH,
  HYP_DEPLOYER_ADDRESS_BY_PROTOCOL,
  HYP_KEY_BY_PROTOCOL,
  REGISTRY_PATH,
  TEST_CHAIN_METADATA_BY_PROTOCOL,
  TEST_CHAIN_NAMES_BY_PROTOCOL,
  WARP_APPLY_NO_UPDATES_MESSAGE,
} from '../../../constants.js';
import { deployTestOffchainLookupISM } from '../../commands/helpers.js';

const { TokenType } = AltVM;

describe('hyperlane warp apply E2E (ISM updates)', async function () {
  this.timeout(2 * DEFAULT_E2E_TEST_TIMEOUT);

  const evmChain2Core = new HyperlaneE2ECoreTestCommands(
    ProtocolType.Ethereum,
    TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2,
    REGISTRY_PATH,
    CORE_CONFIG_PATH_BY_PROTOCOL.ethereum,
    CORE_READ_CONFIG_PATH_BY_PROTOCOL.ethereum.CHAIN_NAME_2,
  );

  const evmWarpCommands = new HyperlaneE2EWarpTestCommands(
    ProtocolType.Ethereum,
    REGISTRY_PATH,
    DEFAULT_EVM_WARP_READ_OUTPUT_PATH,
  );

  before(async function () {
    await evmChain2Core.deployOrUseExistingCore(HYP_KEY_BY_PROTOCOL.ethereum);
  });

  const testCases: {
    description: string;
    initialIsmConfig?: IsmConfig;
    targetIsmConfig: IsmConfig;
  }[] = [
    {
      description: 'should allow updating the default ism to a new ism',
      // Use the default ism
      targetIsmConfig: {
        type: IsmType.PAUSABLE,
        owner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum,
        paused: false,
      },
    },
    {
      description:
        'should allow updating the ism configuration to the default ism (0 address)',
      targetIsmConfig: ethers.constants.AddressZero,
      initialIsmConfig: {
        type: IsmType.PAUSABLE,
        owner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum,
        paused: false,
      },
    },
    {
      description: 'should pause the pausable ISM',
      initialIsmConfig: {
        type: IsmType.PAUSABLE,
        owner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum,
        paused: false,
      },
      targetIsmConfig: {
        type: IsmType.PAUSABLE,
        owner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum,
        paused: true,
      },
    },
    {
      description: 'should update the offchain lookup ism',
      targetIsmConfig: {
        type: IsmType.OFFCHAIN_LOOKUP,
        owner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum,
        urls: [
          'https://new-server.hyperlane.xyz/api',
          'https://backup-server.hyperlane.xyz/api',
        ],
      },
      initialIsmConfig: {
        type: IsmType.OFFCHAIN_LOOKUP,
        owner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum,
        urls: ['https://server.hyperlane.xyz/api'],
      },
    },
    {
      description:
        'should update the offchain lookup ism if the urls are not in the same order',
      targetIsmConfig: {
        type: IsmType.OFFCHAIN_LOOKUP,
        owner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum,
        urls: [
          'https://new-server.hyperlane.xyz/api',
          'https://backup-server.hyperlane.xyz/api',
        ],
      },
      initialIsmConfig: {
        type: IsmType.OFFCHAIN_LOOKUP,
        owner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum,
        urls: [
          'https://backup-server.hyperlane.xyz/api',
          'https://new-server.hyperlane.xyz/api',
        ],
      },
    },
  ];

  for (const { description, targetIsmConfig, initialIsmConfig } of testCases) {
    it(description, async () => {
      // CLI does not support deploying offchain lookup isms so we do it here
      let ismDeployConfig = initialIsmConfig;
      if (
        typeof initialIsmConfig !== 'string' &&
        initialIsmConfig?.type === IsmType.OFFCHAIN_LOOKUP
      ) {
        const testOffchainLookupIsm = await deployTestOffchainLookupISM(
          HYP_KEY_BY_PROTOCOL.ethereum,
          TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2,
          initialIsmConfig.urls,
          REGISTRY_PATH,
        );

        ismDeployConfig = testOffchainLookupIsm.address;
      }

      const warpDeployConfig: WarpRouteDeployConfig = {
        [TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2]: {
          type: TokenType.native,
          owner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum,
          interchainSecurityModule: ismDeployConfig,
        },
      };

      await writeYamlOrJson(DEFAULT_EVM_WARP_DEPLOY_PATH, warpDeployConfig);
      await evmWarpCommands.deploy(
        HYP_KEY_BY_PROTOCOL.ethereum,
        DEFAULT_EVM_WARP_ID,
      );

      // Write the updated config
      warpDeployConfig[
        TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2
      ].interchainSecurityModule = targetIsmConfig;
      await writeYamlOrJson(DEFAULT_EVM_WARP_DEPLOY_PATH, warpDeployConfig);

      // Apply the changes
      await evmWarpCommands.applyRaw({
        warpRouteId: DEFAULT_EVM_WARP_ID,
        hypKey: HYP_KEY_BY_PROTOCOL.ethereum,
      });

      // Read back the config to verify changes
      const updatedConfig = await evmWarpCommands.readConfig(
        TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2,
        DEFAULT_EVM_WARP_CORE_PATH,
      );

      expect(
        normalizeConfig(
          updatedConfig[TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2]
            .interchainSecurityModule,
        ),
      ).to.deep.equal(normalizeConfig(targetIsmConfig));
    });
  }

  it('should apply a RateLimitedIsm and auto-populate recipient from deployed token address', async () => {
    const maxCapacity = (BigInt(86400) * 10n ** 18n).toString();
    const chain2 = TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2;

    const warpDeployConfig: WarpRouteDeployConfig = {
      [chain2]: {
        type: TokenType.native,
        owner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum,
      },
    };

    await writeYamlOrJson(DEFAULT_EVM_WARP_DEPLOY_PATH, warpDeployConfig);
    await evmWarpCommands.deploy(
      HYP_KEY_BY_PROTOCOL.ethereum,
      DEFAULT_EVM_WARP_ID,
    );

    const warpCoreConfig: WarpCoreConfig = readYamlOrJson(
      DEFAULT_EVM_WARP_CORE_PATH,
    );
    const tokenEntry = warpCoreConfig.tokens.find(
      (t) => t.chainName === chain2,
    );
    expect(tokenEntry).to.exist;
    const tokenAddress = tokenEntry!.addressOrDenom!;

    warpDeployConfig[chain2].interchainSecurityModule = {
      type: IsmType.RATE_LIMITED,
      maxCapacity,
      duration: 86400n,
    };
    await writeYamlOrJson(DEFAULT_EVM_WARP_DEPLOY_PATH, warpDeployConfig);

    await evmWarpCommands.applyRaw({
      warpRouteId: DEFAULT_EVM_WARP_ID,
      hypKey: HYP_KEY_BY_PROTOCOL.ethereum,
    });

    const updatedConfig = await evmWarpCommands.readConfig(
      chain2,
      DEFAULT_EVM_WARP_CORE_PATH,
    );

    const ism = updatedConfig[chain2]
      .interchainSecurityModule as RateLimitedIsmConfig & { address: string };
    expect(ism).to.exist;
    expect(ism.type).to.equal(IsmType.RATE_LIMITED);
    expect(ism.maxCapacity).to.equal(maxCapacity);
    // recipient is stripped from read() output — verify on-chain directly
    expect(ism.address).to.not.be.undefined;
    const chain2Metadata =
      TEST_CHAIN_METADATA_BY_PROTOCOL.ethereum.CHAIN_NAME_2;
    const provider = new ethers.providers.JsonRpcProvider(
      chain2Metadata.rpcUrl,
    );
    const onChainRecipient = await RateLimitedIsm__factory.connect(
      ism.address,
      provider,
    ).recipient();
    expect(onChainRecipient.toLowerCase()).to.equal(tokenAddress.toLowerCase());
  });

  describe('aggregation ISM updates that keep the deployed ISM', () => {
    const chain = TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2;
    const deployer = HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum;

    function pausableModule(owner: Address): PausableIsmConfig {
      return { type: IsmType.PAUSABLE, owner, paused: false };
    }

    const RATE_LIMITED_MAX_CAPACITY = (86400n * 10n ** 18n).toString();

    function rateLimitedModule(owner: Address): RateLimitedIsmConfig {
      return {
        type: IsmType.RATE_LIMITED,
        owner,
        maxCapacity: RATE_LIMITED_MAX_CAPACITY,
        duration: 86400n,
      };
    }

    // warp apply gives it the owner of the warp route
    function rateLimitedModuleWithoutOwner(): RateLimitedIsmConfig {
      return {
        type: IsmType.RATE_LIMITED,
        maxCapacity: RATE_LIMITED_MAX_CAPACITY,
        duration: 86400n,
      };
    }

    function aggregationOf(...modules: IsmConfig[]): AggregationIsmConfig {
      return { type: IsmType.AGGREGATION, threshold: modules.length, modules };
    }

    function warpDeployConfigWithIsm(ism: IsmConfig): WarpRouteDeployConfig {
      return {
        [chain]: {
          type: TokenType.native,
          owner: deployer,
          interchainSecurityModule: ism,
        },
      };
    }

    async function deployWithIsm(ism: IsmConfig) {
      writeYamlOrJson(
        DEFAULT_EVM_WARP_DEPLOY_PATH,
        warpDeployConfigWithIsm(ism),
      );
      await evmWarpCommands.deploy(
        HYP_KEY_BY_PROTOCOL.ethereum,
        DEFAULT_EVM_WARP_ID,
      );
    }

    async function applyWithIsm(ism: IsmConfig) {
      writeYamlOrJson(
        DEFAULT_EVM_WARP_DEPLOY_PATH,
        warpDeployConfigWithIsm(ism),
      );
      return evmWarpCommands.applyRaw({
        warpRouteId: DEFAULT_EVM_WARP_ID,
        hypKey: HYP_KEY_BY_PROTOCOL.ethereum,
      });
    }

    // The ISM of the router as an aggregation, with the sorted addresses of its
    // modules by their type, and the address of each owned module by its
    // lowercased owner.
    async function readRouterAggregationIsm() {
      const config = await evmWarpCommands.readConfig(
        chain,
        DEFAULT_EVM_WARP_CORE_PATH,
      );
      const ism = config[chain].interchainSecurityModule;
      assert(
        ism && typeof ism !== 'string' && ism.type === IsmType.AGGREGATION,
        `Expected an aggregation ISM on ${chain}`,
      );
      const address = 'address' in ism ? ism.address : undefined;
      assert(
        typeof address === 'string',
        `Expected the ISM on ${chain} to have an address`,
      );
      const modules: Record<string, Address[]> = {};
      const modulesByOwner: Record<string, Address> = {};
      for (const module of ism.modules) {
        assert(
          typeof module !== 'string' &&
            'address' in module &&
            typeof module.address === 'string',
          'Expected the modules of the aggregation to have an address',
        );
        modules[module.type] = [
          ...(modules[module.type] ?? []),
          module.address,
        ].sort();
        if ('owner' in module && typeof module.owner === 'string') {
          modulesByOwner[`${module.type}:${module.owner.toLowerCase()}`] =
            module.address;
        }
      }
      return { address, modules, modulesByOwner };
    }

    function moduleOwnedBy(
      aggregation: Awaited<ReturnType<typeof readRouterAggregationIsm>>,
      type: IsmType,
      owner: Address,
    ): Address {
      const address =
        aggregation.modulesByOwner[`${type}:${owner.toLowerCase()}`];
      assert(address, `Expected a ${type} module owned by ${owner}`);
      return address;
    }

    function pausableModuleOwnedBy(
      aggregation: Awaited<ReturnType<typeof readRouterAggregationIsm>>,
      owner: Address,
    ): Address {
      return moduleOwnedBy(aggregation, IsmType.PAUSABLE, owner);
    }

    it('keeps the aggregation ISM and its modules when a config with two pausable modules and a rate limited module is applied in either order', async () => {
      const modules: IsmConfig[] = [
        { type: IsmType.MAILBOX_DEFAULT },
        pausableModule(randomAddress()),
        pausableModule(deployer),
        rateLimitedModule(deployer),
      ];
      await deployWithIsm(aggregationOf(...modules));
      const before = await readRouterAggregationIsm();

      for (const ism of [
        aggregationOf(...modules),
        aggregationOf(...[...modules].reverse()),
      ]) {
        const output = await applyWithIsm(ism);
        expect(output.text()).to.include(WARP_APPLY_NO_UPDATES_MESSAGE);
      }

      const after = await readRouterAggregationIsm();
      expect(after.address).to.equal(before.address);
      expect(after.modules).to.deep.equal(before.modules);
    });

    it('transfers the ownership of one of two pausable modules of an aggregation ISM in place', async () => {
      const ownerA = randomAddress();
      const ownerC = randomAddress();
      const aggregationWith = (ownerOfB: Address) =>
        aggregationOf(
          { type: IsmType.MAILBOX_DEFAULT },
          pausableModule(ownerA),
          pausableModule(ownerOfB),
          rateLimitedModule(deployer),
        );
      await deployWithIsm(aggregationWith(deployer));
      const before = await readRouterAggregationIsm();
      const moduleA = pausableModuleOwnedBy(before, ownerA);
      const moduleB = pausableModuleOwnedBy(before, deployer);

      await applyWithIsm(aggregationWith(ownerC));

      const after = await readRouterAggregationIsm();
      expect(after.address).to.equal(before.address);
      expect(after.modules).to.deep.equal(before.modules);
      expect(pausableModuleOwnedBy(after, ownerC)).to.equal(moduleB);
      expect(pausableModuleOwnedBy(after, ownerA)).to.equal(moduleA);

      const rerun = await applyWithIsm(aggregationWith(ownerC));
      expect(rerun.text()).to.include(WARP_APPLY_NO_UPDATES_MESSAGE);
    });

    it('keeps an aggregation ISM with two rate limited modules, one without an owner, in either order', async () => {
      const modules: IsmConfig[] = [
        { type: IsmType.MAILBOX_DEFAULT },
        rateLimitedModule(randomAddress()),
        rateLimitedModuleWithoutOwner(),
      ];
      await deployWithIsm(aggregationOf(...modules));
      const before = await readRouterAggregationIsm();

      for (const ism of [
        aggregationOf(...modules),
        aggregationOf(...[...modules].reverse()),
      ]) {
        const output = await applyWithIsm(ism);
        expect(output.text()).to.include(WARP_APPLY_NO_UPDATES_MESSAGE);
      }

      const after = await readRouterAggregationIsm();
      expect(after.address).to.equal(before.address);
      expect(after.modules).to.deep.equal(before.modules);
    });

    it('transfers the ownership of the rate limited module without an owner in place', async () => {
      const ownerA = randomAddress();
      const ownerC = randomAddress();
      const aggregationWith = (second: RateLimitedIsmConfig) =>
        aggregationOf(
          { type: IsmType.MAILBOX_DEFAULT },
          rateLimitedModule(ownerA),
          second,
        );
      await deployWithIsm(aggregationWith(rateLimitedModuleWithoutOwner()));
      const before = await readRouterAggregationIsm();
      const moduleA = moduleOwnedBy(before, IsmType.RATE_LIMITED, ownerA);
      const moduleB = moduleOwnedBy(before, IsmType.RATE_LIMITED, deployer);

      await applyWithIsm(aggregationWith(rateLimitedModule(ownerC)));

      const after = await readRouterAggregationIsm();
      expect(after.address).to.equal(before.address);
      expect(after.modules).to.deep.equal(before.modules);
      expect(moduleOwnedBy(after, IsmType.RATE_LIMITED, ownerC)).to.equal(
        moduleB,
      );
      expect(moduleOwnedBy(after, IsmType.RATE_LIMITED, ownerA)).to.equal(
        moduleA,
      );

      const rerun = await applyWithIsm(
        aggregationWith(rateLimitedModule(ownerC)),
      );
      expect(rerun.text()).to.include(WARP_APPLY_NO_UPDATES_MESSAGE);
    });
  });
});
