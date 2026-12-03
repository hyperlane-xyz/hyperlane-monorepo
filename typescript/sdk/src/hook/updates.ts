import { Logger } from 'pino';

import { Address, deepCopy, eqAddress } from '@hyperlane-xyz/utils';

import { CCIPContractCache } from '../ccip/utils.js';
import { ContractVerifier } from '../deploy/verify/ContractVerifier.js';
import { MultiProvider } from '../providers/MultiProvider.js';
import { EV5TransactionWithMetadata } from '../providers/ProviderType.js';
import { HypTokenRouterConfig } from '../token/types.js';
import { ChainName } from '../types.js';
import { extractIsmAndHookFactoryAddresses } from '../utils/ism.js';

import { EvmHookModule } from './EvmHookModule.js';
import { DerivedHookConfig } from './types.js';

type ReadOnlyDerivedHookConfig = Readonly<DerivedHookConfig>;
type ReadOnlyHookConfig = Readonly<NonNullable<HypTokenRouterConfig['hook']>>;

type UpdateHookParams = {
  evmChainName: ChainName;
  mailbox: string;
  proxyAdminAddress: string;
  expectedConfig: ReadOnlyHookConfig;
  actualConfig: ReadOnlyDerivedHookConfig | string;
  logger: Logger;
  hookAndIsmFactories: ReturnType<typeof extractIsmAndHookFactoryAddresses>;
  multiProvider: MultiProvider;
  setHookFunctionCallEncoder: (newHookAddress: Address) => string;
  clientContractOwner: Address;
  ccipContractCache?: CCIPContractCache;
  contractVerifier?: ContractVerifier;
  rateLimitedSender?: Address;
  opaqueCombinedHookIsmAddresses?: Address[];
};

export async function getEvmHookUpdateTransactions(
  clientContractAddress: string,
  updateHookParams: Readonly<UpdateHookParams>,
): Promise<{
  transactions: EV5TransactionWithMetadata[];
  newHookAddress: Address;
}> {
  const {
    actualConfig: actualHookConfig,
    evmChainName,
    mailbox,
    proxyAdminAddress,
    expectedConfig,
    logger,
    hookAndIsmFactories,
    multiProvider,
    ccipContractCache,
    contractVerifier,
    rateLimitedSender,
    opaqueCombinedHookIsmAddresses,
    clientContractOwner,
  } = updateHookParams;

  const hookModule = new EvmHookModule(
    multiProvider,
    {
      chain: evmChainName,
      config: actualHookConfig,
      addresses: {
        ...hookAndIsmFactories,
        mailbox,
        proxyAdmin: proxyAdminAddress,
        deployedHook:
          typeof actualHookConfig === 'string'
            ? actualHookConfig
            : actualHookConfig.address,
        ...(rateLimitedSender ? { rateLimitedSender } : {}),
      },
    },
    ccipContractCache,
    contractVerifier,
  );

  // Get the current hook address before applying the txs to identify if
  // a new hook was deployed during the update process
  const { deployedHook: currentHookAddress } = hookModule.serialize();

  logger.info(
    `Comparing target Hook config with current one for ${evmChainName} chain`,
  );
  const updateTransactions = await hookModule.update(
    deepCopy(expectedConfig),
    opaqueCombinedHookIsmAddresses,
  );
  const { deployedHook: newHookAddress } = hookModule.serialize();

  // If a new Hook is deployed, push the tx to set the hook on the client contract
  if (!eqAddress(currentHookAddress, newHookAddress)) {
    updateTransactions.push({
      chain: evmChainName,
      sender: clientContractOwner,
      annotation: `Setting Hook ${newHookAddress} for contract at ${clientContractAddress} on chain ${evmChainName}`,
      transaction: {
        chainId: updateHookParams.multiProvider.getEvmChainId(
          updateHookParams.evmChainName,
        ),
        to: clientContractAddress,
        data: updateHookParams.setHookFunctionCallEncoder(newHookAddress),
      },
    });
  }

  return { transactions: updateTransactions, newHookAddress };
}
