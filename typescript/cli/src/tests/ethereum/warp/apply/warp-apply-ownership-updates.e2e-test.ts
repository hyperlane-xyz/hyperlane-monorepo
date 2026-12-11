import { expect } from 'chai';
import { Wallet, ethers } from 'ethers';

import {
  Ownable__factory,
  PausableIsm__factory,
  ProxyAdmin__factory,
  TimelockController__factory,
  TokenRouter__factory,
} from '@hyperlane-xyz/core';
import {
  CANCELLER_ROLE,
  EXECUTOR_ROLE,
  HookType,
  type HypTokenRouterConfig,
  type IsmConfig,
  IsmType,
  PROPOSER_ROLE,
  TokenFeeType,
  TokenType,
  proxyAdmin,
  randomAddress,
} from '@hyperlane-xyz/sdk';
import {
  type Address,
  ProtocolType,
  assert,
  eqAddress,
  normalizeAddress,
} from '@hyperlane-xyz/utils';

import { writeYamlOrJson } from '../../../../utils/files.js';
import { HyperlaneE2ECoreTestCommands } from '../../../commands/core.js';
import { HyperlaneE2EWarpTestCommands } from '../../../commands/warp.js';
import {
  BURN_ADDRESS_BY_PROTOCOL,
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
} from '../../../constants.js';
import { WarpTestFixture } from '../../fixtures/warp-test-fixture.js';

describe('hyperlane warp apply E2E (ownership updates)', async function () {
  this.timeout(2 * DEFAULT_E2E_TEST_TIMEOUT);

  const fixture = new WarpTestFixture({
    initialDeployConfig: {
      [TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2]: {
        type: TokenType.native,
        owner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum,
      },
    },
    deployConfigPath: DEFAULT_EVM_WARP_DEPLOY_PATH,
    coreConfigPath: DEFAULT_EVM_WARP_CORE_PATH,
  });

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

    fixture.writeConfigs();
    await evmWarpCommands.deploy(
      HYP_KEY_BY_PROTOCOL.ethereum,
      DEFAULT_EVM_WARP_ID,
    );

    fixture.loadCoreConfig();
    await fixture.createSnapshot({
      rpcUrl: TEST_CHAIN_METADATA_BY_PROTOCOL.ethereum.CHAIN_NAME_2.rpcUrl,
      chainName: TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2,
    });
  });

  beforeEach(async function () {
    fixture.restoreConfigs();
    await fixture.restoreSnapshot({
      rpcUrl: TEST_CHAIN_METADATA_BY_PROTOCOL.ethereum.CHAIN_NAME_2.rpcUrl,
      chainName: TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2,
    });
  });

  it('should not update the same owner', async () => {
    const output = await evmWarpCommands.applyRaw({
      warpRouteId: DEFAULT_EVM_WARP_ID,
      hypKey: HYP_KEY_BY_PROTOCOL.ethereum,
    });

    expect(output.text()).to.include(
      'Warp config is the same as target. No updates needed.',
    );
  });

  const testCases: {
    description: string;
    tokenOwner: string;
    proxyAdminOwner?: string;
    ownerOverridesProxyAdmin?: string;
  }[] = [
    {
      description: 'should burn owner address',
      tokenOwner: BURN_ADDRESS_BY_PROTOCOL.ethereum,
    },
    {
      description:
        'should update the owner of both the warp token and the proxy admin',
      tokenOwner: randomAddress(),
    },
    {
      description:
        'should update only the owner of the warp token if the proxy admin config is specified',
      proxyAdminOwner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum,
      tokenOwner: randomAddress(),
    },
    {
      description:
        'should update only the owner of the proxy admin if the proxy admin config is specified',
      tokenOwner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum,
      proxyAdminOwner: randomAddress(),
    },
    {
      description:
        'should update proxyAdmin owner using ownerOverrides.proxyAdmin',
      tokenOwner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum,
      ownerOverridesProxyAdmin: randomAddress(),
    },
  ];

  for (const {
    description,
    proxyAdminOwner,
    tokenOwner,
    ownerOverridesProxyAdmin,
  } of testCases) {
    it(description, async function () {
      const expectedTokenOwner: Address = tokenOwner;
      const expectedProxyAdminOwner: Address =
        ownerOverridesProxyAdmin ?? proxyAdminOwner ?? expectedTokenOwner;

      const warpDeployConfig = fixture.getDeployConfig();
      warpDeployConfig[
        TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2
      ].owner = tokenOwner;

      if (proxyAdminOwner) {
        warpDeployConfig[
          TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2
        ].proxyAdmin = { owner: proxyAdminOwner };
      }

      if (ownerOverridesProxyAdmin) {
        warpDeployConfig[
          TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2
        ].ownerOverrides = { proxyAdmin: ownerOverridesProxyAdmin };
      }
      writeYamlOrJson(DEFAULT_EVM_WARP_DEPLOY_PATH, warpDeployConfig);

      await evmWarpCommands.applyRaw({
        warpRouteId: DEFAULT_EVM_WARP_ID,
        hypKey: HYP_KEY_BY_PROTOCOL.ethereum,
      });

      const updatedWarpDeployConfig = await evmWarpCommands.readConfig(
        TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2,
        DEFAULT_EVM_WARP_CORE_PATH,
      );

      expect(
        normalizeAddress(
          updatedWarpDeployConfig[
            TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2
          ].owner,
        ),
      ).to.eq(normalizeAddress(expectedTokenOwner));
      expect(
        normalizeAddress(
          updatedWarpDeployConfig[
            TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2
          ].proxyAdmin!.owner,
        ),
      ).to.eq(normalizeAddress(expectedProxyAdminOwner));
    });
  }

  it('should succeed on re-run after ownership transfer with tokenFee configured (idempotency)', async function () {
    const newOwner = randomAddress();
    const feeOwner = HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum;
    const tokenFeeConfig = {
      type: TokenFeeType.LinearFee,
      owner: feeOwner,
      bps: 100,
    };

    const warpDeployConfig = fixture.getDeployConfig();
    warpDeployConfig[
      TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2
    ].tokenFee = tokenFeeConfig;
    writeYamlOrJson(DEFAULT_EVM_WARP_DEPLOY_PATH, warpDeployConfig);

    await evmWarpCommands.applyRaw({
      warpRouteId: DEFAULT_EVM_WARP_ID,
      hypKey: HYP_KEY_BY_PROTOCOL.ethereum,
    });

    const configWithNewOwner = fixture.getDeployConfig();
    configWithNewOwner[
      TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2
    ].owner = newOwner;
    configWithNewOwner[
      TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2
    ].tokenFee = tokenFeeConfig;
    writeYamlOrJson(DEFAULT_EVM_WARP_DEPLOY_PATH, configWithNewOwner);

    await evmWarpCommands.applyRaw({
      warpRouteId: DEFAULT_EVM_WARP_ID,
      hypKey: HYP_KEY_BY_PROTOCOL.ethereum,
    });

    const secondApply = await evmWarpCommands.applyRaw({
      warpRouteId: DEFAULT_EVM_WARP_ID,
      hypKey: HYP_KEY_BY_PROTOCOL.ethereum,
    });

    expect(secondApply.exitCode).to.equal(0);
  });

  it('should apply timelock config to the ProxyAdmin only and reuse it', async function () {
    const chain = TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2;
    const expectedOwner = HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum;
    const delay = 259200;

    const warpDeployConfig = fixture.getDeployConfig();
    // CAST: fixture returns a route map; this test narrows the known EVM chain
    // entry to mutate timelock config.
    const chainConfig = warpDeployConfig[chain] as HypTokenRouterConfig;
    chainConfig.timelock = {
      delay,
      roles: {
        executor: expectedOwner,
        proposer: expectedOwner,
      },
    };
    writeYamlOrJson(DEFAULT_EVM_WARP_DEPLOY_PATH, warpDeployConfig);

    const firstApply = await evmWarpCommands.applyRaw({
      warpRouteId: DEFAULT_EVM_WARP_ID,
      hypKey: HYP_KEY_BY_PROTOCOL.ethereum,
    });
    expect(firstApply.exitCode).to.equal(0);

    const provider = new ethers.providers.JsonRpcProvider(
      TEST_CHAIN_METADATA_BY_PROTOCOL.ethereum.CHAIN_NAME_2.rpcUrl,
    );
    const routerAddress = evmWarpCommands.getDeployedWarpAddress(
      chain,
      DEFAULT_EVM_WARP_CORE_PATH,
    );
    const proxyAdminAddress = await proxyAdmin(provider, routerAddress);
    const proxyAdminOwner = await ProxyAdmin__factory.connect(
      proxyAdminAddress,
      provider,
    ).owner();
    const routerOwner = await TokenRouter__factory.connect(
      routerAddress,
      provider,
    ).owner();

    expect(normalizeAddress(routerOwner)).to.equal(
      normalizeAddress(expectedOwner),
    );
    expect(normalizeAddress(proxyAdminOwner)).to.not.equal(
      normalizeAddress(expectedOwner),
    );

    const timelock = TimelockController__factory.connect(
      proxyAdminOwner,
      provider,
    );
    expect((await timelock.getMinDelay()).toNumber()).to.equal(delay);
    expect(await timelock.hasRole(PROPOSER_ROLE, expectedOwner)).to.be.true;
    expect(await timelock.hasRole(EXECUTOR_ROLE, expectedOwner)).to.be.true;
    expect(await timelock.hasRole(CANCELLER_ROLE, expectedOwner)).to.be.true;
    expect(
      await timelock.hasRole(
        await timelock.TIMELOCK_ADMIN_ROLE(),
        timelock.address,
      ),
    ).to.be.true;

    await evmWarpCommands.checkRaw({ warpRouteId: DEFAULT_EVM_WARP_ID });
    await evmWarpCommands.checkRaw({});

    const secondApply = await evmWarpCommands.applyRaw({
      warpRouteId: DEFAULT_EVM_WARP_ID,
      hypKey: HYP_KEY_BY_PROTOCOL.ethereum,
    });
    expect(secondApply.text()).to.include(
      'Warp config is the same as target. No updates needed.',
    );

    const secondProxyAdminOwner = await ProxyAdmin__factory.connect(
      proxyAdminAddress,
      provider,
    ).owner();
    expect(normalizeAddress(secondProxyAdminOwner)).to.equal(
      normalizeAddress(proxyAdminOwner),
    );
  });

  describe('submit-once after a failed batch', () => {
    const chain = TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2;
    const deployerAddress = HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.ethereum;

    interface FailedBatchCase {
      description: string;
      // Installed by a successful apply before the baseline is taken.
      setupIsm?: IsmConfig;
      // Ownable contract whose ownership is moved away from the deployer
      // out-of-band, so the deployer-signed tx targeting it reverts.
      hijackedContract: (
        provider: ethers.providers.Provider,
        routerAddress: Address,
      ) => Promise<Address>;
      failingIsm?: (hijacker: Address) => IsmConfig;
    }

    const cases: FailedBatchCase[] = [
      {
        description:
          'does not resend the landed main batch when the ownership batch fails',
        hijackedContract: (provider, routerAddress) =>
          proxyAdmin(provider, routerAddress),
      },
      {
        description:
          'does not resend the landed tx of a batch whose later tx fails',
        setupIsm: {
          type: IsmType.PAUSABLE,
          owner: deployerAddress,
          paused: false,
        },
        hijackedContract: (provider, routerAddress) =>
          TokenRouter__factory.connect(
            routerAddress,
            provider,
          ).interchainSecurityModule(),
        failingIsm: (hijacker) => ({
          type: IsmType.PAUSABLE,
          owner: hijacker,
          paused: true,
        }),
      },
    ];

    for (const c of cases) {
      it(`submit-once: ${c.description}`, async function () {
        // Fresh per test: an ethers v5 provider never reports a lower block
        // number than it has seen, which would skew the block scan below
        // after the snapshot revert.
        const provider = new ethers.providers.JsonRpcProvider(
          TEST_CHAIN_METADATA_BY_PROTOCOL.ethereum.CHAIN_NAME_2.rpcUrl,
        );
        const deployer = new Wallet(HYP_KEY_BY_PROTOCOL.ethereum, provider);
        const routerAddress = evmWarpCommands.getDeployedWarpAddress(
          chain,
          DEFAULT_EVM_WARP_CORE_PATH,
        );
        const router = TokenRouter__factory.connect(routerAddress, provider);

        if (c.setupIsm) {
          const setupConfig = fixture.getDeployConfig();
          setupConfig[chain].interchainSecurityModule = c.setupIsm;
          writeYamlOrJson(DEFAULT_EVM_WARP_DEPLOY_PATH, setupConfig);
          const setupApply = await evmWarpCommands
            .applyRaw({
              warpRouteId: DEFAULT_EVM_WARP_ID,
              hypKey: HYP_KEY_BY_PROTOCOL.ethereum,
            })
            .nothrow();
          expect(setupApply.exitCode).to.equal(0);
        }

        const hijacked = await c.hijackedContract(provider, routerAddress);
        const hijacker = randomAddress();
        await (
          await Ownable__factory.connect(hijacked, deployer).transferOwnership(
            hijacker,
          )
        ).wait();

        const ismBefore = await router.interchainSecurityModule();

        const applyConfig = fixture.getDeployConfig();
        applyConfig[chain].hook = { type: HookType.MERKLE_TREE };
        if (c.failingIsm) {
          applyConfig[chain].interchainSecurityModule = c.failingIsm(hijacker);
        }
        writeYamlOrJson(DEFAULT_EVM_WARP_DEPLOY_PATH, applyConfig);

        const nonceBefore = await provider.getTransactionCount(deployerAddress);
        const blockBefore = await provider.getBlockNumber();

        const apply = await evmWarpCommands
          .applyRaw({
            warpRouteId: DEFAULT_EVM_WARP_ID,
            hypKey: HYP_KEY_BY_PROTOCOL.ethereum,
          })
          .nothrow();
        expect(apply.exitCode).to.not.equal(0);

        const blockAfter = await provider.getBlockNumber();
        const deployerTxs: ethers.providers.TransactionReceipt[] = [];
        for (let n = blockBefore + 1; n <= blockAfter; n++) {
          const block = await provider.getBlockWithTransactions(n);
          for (const tx of block.transactions) {
            if (!eqAddress(tx.from, deployerAddress)) continue;
            deployerTxs.push(await provider.getTransactionReceipt(tx.hash));
          }
        }

        // Planning deploys the new hook once; the main batch then lands a
        // single setHook. setHook is idempotent, so a resent batch would land
        // it again and show up here.
        expect(deployerTxs).to.have.lengthOf(2);
        const [hookDeployment, setHook] = deployerTxs;
        expect(hookDeployment.status).to.equal(1);
        const newHook = hookDeployment.contractAddress;
        assert(newHook, 'Expected the first deployer tx to deploy the hook');
        expect(setHook.status).to.equal(1);
        expect(eqAddress(setHook.to, routerAddress)).to.be.true;
        const setHookTx = await provider.getTransaction(
          setHook.transactionHash,
        );
        expect(setHookTx.data).to.equal(
          router.interface.encodeFunctionData('setHook', [newHook]),
        );
        expect(await provider.getTransactionCount(deployerAddress)).to.equal(
          nonceBefore + 2,
        );

        expect(eqAddress(await router.hook(), newHook)).to.be.true;
        expect(eqAddress(await router.interchainSecurityModule(), ismBefore)).to
          .be.true;
        if (c.failingIsm) {
          // The later tx of the batch (pause) must not have landed.
          expect(
            await PausableIsm__factory.connect(hijacked, provider).paused(),
          ).to.be.false;
        }
        expect(
          eqAddress(
            await Ownable__factory.connect(hijacked, provider).owner(),
            hijacker,
          ),
        ).to.be.true;
      });
    }
  });
});
