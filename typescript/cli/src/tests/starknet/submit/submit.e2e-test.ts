import { type ChainAddresses } from '@hyperlane-xyz/registry';
import { TokenType } from '@hyperlane-xyz/sdk';
import { StarknetProvider } from '@hyperlane-xyz/starknet-sdk';
import { ProtocolType, assert } from '@hyperlane-xyz/utils';

import { HyperlaneE2ECoreTestCommands } from '../../commands/core.js';
import { HyperlaneE2EWarpTestCommands } from '../../commands/warp.js';
import {
  BURN_ADDRESS_BY_PROTOCOL,
  CORE_CONFIG_PATH_BY_PROTOCOL,
  CORE_READ_CONFIG_PATH_BY_PROTOCOL,
  HYP_DEPLOYER_ADDRESS_BY_PROTOCOL,
  HYP_KEY_BY_PROTOCOL,
  REGISTRY_PATH,
  STARKNET_E2E_TEST_TIMEOUT,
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

describe('hyperlane submit (Starknet E2E tests)', function () {
  this.timeout(STARKNET_E2E_TEST_TIMEOUT);

  const chainName = TEST_CHAIN_NAMES_BY_PROTOCOL.starknet.CHAIN_NAME_1;
  const nativeTokenData =
    TEST_CHAIN_METADATA_BY_PROTOCOL.starknet.CHAIN_NAME_1.nativeToken;
  assert(nativeTokenData?.denom, 'Expected Starknet native token denom');

  const hyperlaneCore = new HyperlaneE2ECoreTestCommands(
    ProtocolType.Starknet,
    chainName,
    REGISTRY_PATH,
    CORE_CONFIG_PATH_BY_PROTOCOL.starknet,
    CORE_READ_CONFIG_PATH_BY_PROTOCOL.starknet.CHAIN_NAME_1,
  );
  const hyperlaneWarp = new HyperlaneE2EWarpTestCommands(
    ProtocolType.Starknet,
    REGISTRY_PATH,
    getWarpCoreConfigPath(nativeTokenData.symbol, [chainName]),
  );

  let coreAddresses: ChainAddresses;
  before(async function () {
    coreAddresses = await hyperlaneCore.deployOrUseExistingCore(
      HYP_KEY_BY_PROTOCOL.starknet,
    );
  });

  createAltVmSubmitTests(
    {
      protocol: ProtocolType.Starknet,
      chainName,
      privateKey: HYP_KEY_BY_PROTOCOL.starknet,
      deployer: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.starknet,
      newOwner: BURN_ADDRESS_BY_PROTOCOL.starknet,
      warpRouteId: getWarpId(nativeTokenData.symbol, [chainName]),
      warpDeployPath: getWarpDeployConfigPath(nativeTokenData.symbol, [
        chainName,
      ]),
      warpConfig: () => ({
        [chainName]: {
          type: TokenType.native,
          mailbox: coreAddresses.mailbox,
          owner: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.starknet,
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
      protocol: ProtocolType.Starknet,
      chainName,
      privateKey: HYP_KEY_BY_PROTOCOL.starknet,
      sender: HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.starknet,
      senderState: () =>
        StarknetProvider.connect(
          TEST_CHAIN_METADATA_BY_PROTOCOL.starknet.CHAIN_NAME_1,
        )
          .getRawProvider()
          .getNonceForAddress(HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.starknet),
    },
    [
      {
        name: 'a transaction that is neither an invoke nor a deploy',
        transaction: { kind: 'declare', contractName: 'mailbox' },
        error: 'Unsupported Starknet transaction kind "declare"',
      },
    ],
  );
});
