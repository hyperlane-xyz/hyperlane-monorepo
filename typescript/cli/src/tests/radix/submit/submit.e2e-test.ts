import { type ChainAddresses } from '@hyperlane-xyz/registry';
import { TokenType } from '@hyperlane-xyz/sdk';
import { ProtocolType, assert } from '@hyperlane-xyz/utils';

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
  getWarpCoreConfigPath,
  getWarpDeployConfigPath,
  getWarpId,
} from '../../constants.js';
import {
  createAltVmSubmitRejectionTests,
  createAltVmSubmitTests,
} from '../../helpers/altvm-submit-test-factory.js';

describe('hyperlane submit (Radix E2E tests)', function () {
  this.timeout(DEFAULT_E2E_TEST_TIMEOUT);

  const chainName = TEST_CHAIN_NAMES_BY_PROTOCOL.radix.CHAIN_NAME_1;
  const nativeTokenData =
    TEST_CHAIN_METADATA_BY_PROTOCOL.radix.CHAIN_NAME_1.nativeToken;
  assert(
    nativeTokenData?.denom,
    `Expected the native token of ${chainName} to have a denom`,
  );
  const token = nativeTokenData.denom;
  const networkId = parseInt(
    TEST_CHAIN_METADATA_BY_PROTOCOL.radix.CHAIN_NAME_1.chainId.toString(),
  );
  const OTHER_NETWORK_ID = networkId + 1;

  const hyperlaneCore = new HyperlaneE2ECoreTestCommands(
    ProtocolType.Radix,
    chainName,
    REGISTRY_PATH,
    CORE_CONFIG_PATH_BY_PROTOCOL.radix,
    CORE_READ_CONFIG_PATH_BY_PROTOCOL.radix.CHAIN_NAME_1,
  );
  const hyperlaneWarp = new HyperlaneE2EWarpTestCommands(
    ProtocolType.Radix,
    REGISTRY_PATH,
    getWarpCoreConfigPath(nativeTokenData.symbol, [chainName]),
  );

  let coreAddresses: ChainAddresses;
  before(async function () {
    coreAddresses = await hyperlaneCore.deployOrUseExistingCore(
      HYP_KEY_BY_PROTOCOL.radix,
    );
  });

  createAltVmSubmitTests(
    {
      protocol: ProtocolType.Radix,
      chainName,
      privateKey: HYP_KEY_BY_PROTOCOL.radix,
      deployer: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.radix,
      newOwner: BURN_ADDRESS_BY_PROTOCOL.radix,
      warpRouteId: getWarpId(nativeTokenData.symbol, [chainName]),
      warpDeployPath: getWarpDeployConfigPath(nativeTokenData.symbol, [
        chainName,
      ]),
      warpConfig: () => ({
        [chainName]: {
          type: TokenType.collateral,
          token,
          mailbox: coreAddresses.mailbox,
          owner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.radix,
          name: nativeTokenData.name,
          symbol: nativeTokenData.symbol,
          decimals: nativeTokenData.decimals,
        },
      }),
    },
    hyperlaneWarp,
  );

  createAltVmSubmitRejectionTests(
    {
      protocol: ProtocolType.Radix,
      chainName,
      privateKey: HYP_KEY_BY_PROTOCOL.radix,
      sender: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.radix,
    },
    [
      {
        name: 'a transaction for another Radix network',
        transaction: { networkId: OTHER_NETWORK_ID, manifest: 'CALL;' },
        error: `Transaction networkId (${OTHER_NETWORK_ID}) does not match signer networkId (${networkId})`,
      },
    ],
  );
});
