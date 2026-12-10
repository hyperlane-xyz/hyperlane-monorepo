import { type ChainAddresses } from '@hyperlane-xyz/registry';
import { TokenType } from '@hyperlane-xyz/sdk';
import { ProtocolType, assert } from '@hyperlane-xyz/utils';

import { readYamlOrJson } from '../../../utils/files.js';
import { HyperlaneE2ECoreTestCommands } from '../../commands/core.js';
import { HyperlaneE2EWarpTestCommands } from '../../commands/warp.js';
import {
  BURN_ADDRESS_BY_PROTOCOL,
  CORE_CONFIG_PATH_BY_PROTOCOL,
  CORE_READ_CONFIG_PATH_BY_PROTOCOL,
  DEFAULT_E2E_TEST_TIMEOUT,
  HYP_DEPLOYER_ADDRESS_BY_PROTOCOL,
  HYP_KEY_BY_PROTOCOL,
  REGISTRY_PATH,
  TEST_CHAIN_METADATA_BY_PROTOCOL,
  TEST_CHAIN_NAMES_BY_PROTOCOL,
  TEST_TOKEN_SYMBOL,
  getWarpCoreConfigPath,
  getWarpDeployConfigPath,
  getWarpId,
} from '../../constants.js';
import { createAltVmSubmitTests } from '../../helpers/altvm-submit-test-factory.js';

describe('hyperlane submit (Aleo E2E tests)', function () {
  this.timeout(DEFAULT_E2E_TEST_TIMEOUT);

  const chainName = TEST_CHAIN_NAMES_BY_PROTOCOL.aleo.CHAIN_NAME_1;
  const nativeTokenData =
    TEST_CHAIN_METADATA_BY_PROTOCOL.aleo.CHAIN_NAME_1.nativeToken;
  assert(
    nativeTokenData,
    `Expected native token data to be defined for chain ${chainName}`,
  );

  const hyperlaneCore = new HyperlaneE2ECoreTestCommands(
    ProtocolType.Aleo,
    chainName,
    REGISTRY_PATH,
    CORE_CONFIG_PATH_BY_PROTOCOL.aleo,
    CORE_READ_CONFIG_PATH_BY_PROTOCOL.aleo.CHAIN_NAME_1,
  );
  const hyperlaneWarp = new HyperlaneE2EWarpTestCommands(
    ProtocolType.Aleo,
    REGISTRY_PATH,
    getWarpCoreConfigPath(TEST_TOKEN_SYMBOL, [chainName]),
  );

  let coreAddresses: ChainAddresses;
  before(async function () {
    await hyperlaneCore.deploy(HYP_KEY_BY_PROTOCOL.aleo);
    coreAddresses = readYamlOrJson(
      `${REGISTRY_PATH}/chains/${chainName}/addresses.yaml`,
    );
  });

  createAltVmSubmitTests(
    {
      protocol: ProtocolType.Aleo,
      chainName,
      privateKey: HYP_KEY_BY_PROTOCOL.aleo,
      deployer: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.aleo,
      newOwner: BURN_ADDRESS_BY_PROTOCOL.aleo,
      warpRouteId: getWarpId(TEST_TOKEN_SYMBOL, [chainName]),
      warpDeployPath: getWarpDeployConfigPath(TEST_TOKEN_SYMBOL, [chainName]),
      // A synthetic token gets a fresh program each deployment; a native
      // token's program name is fixed and can only be initialized once.
      warpConfig: () => ({
        [chainName]: {
          type: TokenType.synthetic,
          mailbox: coreAddresses.mailbox,
          owner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.aleo,
          name: nativeTokenData.name,
          symbol: nativeTokenData.symbol,
          decimals: nativeTokenData.decimals,
        },
      }),
      beforeDeploy: () => {
        process.env.ALEO_WARP_SUFFIX = Math.random()
          .toString(36)
          .substring(2, 8);
      },
    },
    hyperlaneWarp,
  );
});
