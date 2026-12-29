import { BigNumber } from 'bignumber.js';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import prompts from 'prompts';

import {
  AltVMJsonRpcSubmitter,
  createHookReader,
  createHookWriter,
  loadProtocolProviders,
} from '@hyperlane-xyz/deploy-sdk';
import { getProtocolProvider, hasProtocol } from '@hyperlane-xyz/provider-sdk';
import { HookConfig as ProviderHookConfig } from '@hyperlane-xyz/provider-sdk/hook';
import {
  IgpConfig,
  MultiProvider,
  altVmChainLookup,
  getProtocolExchangeRateScale,
} from '@hyperlane-xyz/sdk';
import { ProtocolType, rootLogger } from '@hyperlane-xyz/utils';

import { Contexts } from '../../config/contexts.js';
import { getChainAddresses } from '../../config/registry.js';
import { chainsToSkip } from '../../src/config/chain.js';
import { Role } from '../../src/roles.js';
import { getArgs, withChains, withContext } from '../agent-utils.js';
import { getEnvironmentConfig } from '../core-utils.js';

const logger = rootLogger.child({ module: 'altvm-igp' });

async function main() {
  const {
    context = Contexts.Hyperlane,
    environment,
    chains,
    key,
    filesubmitter,
    destination,
  } = await withContext(withChains(getArgs()))
    .option('key', {
      type: 'string',
      describe: 'Private key for signing transactions',
      demandOption: true,
    })
    .option('filesubmitter', {
      type: 'string',
      describe: 'In what folder the file submitter stores the transactions',
    })
    .option('destination', {
      type: 'string',
      describe: 'Only update IGP config for this specific destination chain',
    }).argv;

  const envConfig = getEnvironmentConfig(environment);

  const providerChains = chains?.length
    ? chains.filter((chain) => !chainsToSkip.includes(chain))
    : envConfig.supportedChainNames.filter(
        (chain) => !chainsToSkip.includes(chain),
      );

  await loadProtocolProviders(
    new Set([ProtocolType.CosmosNative, ProtocolType.Radix, ProtocolType.Aleo]),
  );

  // Get a MultiProvider to access chain metadata
  const multiProvider = await envConfig.getMultiProvider(
    context,
    Role.Deployer,
    false,
    providerChains,
  );

  // Filter to only AltVM chains (non-Ethereum protocol types that have provider support)
  const altVmChains = providerChains.filter((chain) => {
    const metadata = multiProvider.tryGetChainMetadata(chain);
    return (
      metadata?.protocol !== undefined &&
      metadata.protocol !== ProtocolType.Ethereum &&
      metadata.protocol !== ProtocolType.Tron &&
      metadata.protocol !== ProtocolType.Starknet &&
      metadata.protocol !== ProtocolType.Sealevel &&
      hasProtocol(metadata.protocol)
    );
  });

  if (altVmChains.length === 0) {
    logger.warn('No AltVM chains found in the specified chains list');
    return;
  }

  logger.info(`Processing AltVM chains: ${altVmChains.join(', ')}`);
  if (destination) {
    logger.info(`Filtering to destination chain: ${destination}`);
  }

  const allChainAddresses = getChainAddresses();

  for (const chain of altVmChains) {
    const desiredIgpConfig = envConfig.igp[chain];
    if (!desiredIgpConfig) {
      logger.info(`No IGP config found for chain: ${chain}, skipping`);
      continue;
    }

    // Adjust Radix IGP config
    const metadata = multiProvider.getChainMetadata(chain);
    if (metadata.protocol === ProtocolType.Radix) {
      adjustRadixIGP(desiredIgpConfig);
    }

    const chainAddresses = allChainAddresses[chain];
    if (!chainAddresses?.mailbox) {
      logger.warn(
        `No mailbox address found in registry for chain: ${chain}, skipping`,
      );
      continue;
    }

    if (!chainAddresses?.interchainGasPaymaster) {
      logger.warn(
        `No interchainGasPaymaster address found in registry for chain: ${chain}, skipping`,
      );
      continue;
    }

    logger.info(`Processing IGP update for chain: ${chain}`);

    try {
      // Create signer for this chain
      let signer = await createAltVMSigner(multiProvider, chain, key);

      // Create the core module connected to the existing deployment
      const reader = createHookReader(
        metadata,
        altVmChainLookup(multiProvider),
        {
          mailbox: chainAddresses.mailbox,
        },
      );

      // Read current on-chain config
      logger.info(`Read current IGP config for chain: ${chain}`);
      const actualConfig = (await reader.deriveHookConfig(
        chainAddresses.interchainGasPaymaster,
      )) as IgpConfig;

      // Build expected config: start with actual, then selectively update
      let expectedConfig: IgpConfig;
      if (destination) {
        // Only update the specific destination's oracle config and overhead
        if (
          !desiredIgpConfig.oracleConfig[destination] &&
          !desiredIgpConfig.overhead[destination]
        ) {
          logger.info(
            `No IGP config for destination ${destination} on chain ${chain}, skipping`,
          );
          continue;
        }
        expectedConfig = {
          ...actualConfig,
          oracleConfig: {
            ...actualConfig.oracleConfig,
            ...(desiredIgpConfig.oracleConfig[destination]
              ? {
                  [destination]: desiredIgpConfig.oracleConfig[destination],
                }
              : {}),
          },
          overhead: {
            ...actualConfig.overhead,
            ...(desiredIgpConfig.overhead[destination]
              ? {
                  [destination]: desiredIgpConfig.overhead[destination],
                }
              : {}),
          },
        };
      } else {
        // Update all oracle configs and overheads
        expectedConfig = {
          ...actualConfig,
          oracleConfig: desiredIgpConfig.oracleConfig,
          overhead: desiredIgpConfig.overhead,
        };
      }

      let differences = printDifference(
        chain,
        multiProvider,
        actualConfig,
        expectedConfig,
      );
      if (differences === 0) {
        logger.info(`No IGP config differences found for chain: ${chain}`);
        continue;
      }

      const writer = createHookWriter(
        metadata,
        altVmChainLookup(multiProvider),
        signer,
        {
          mailbox: chainAddresses.mailbox,
        },
      );

      const { transactions } = await writer.deployOrUpdate({
        actualAddress: chainAddresses.interchainGasPaymaster,
        expectedConfig: expectedConfig as ProviderHookConfig,
      });

      if (transactions.length === 0) {
        logger.info(`No IGP updates needed for chain: ${chain}`);
        continue;
      }

      logger.info(
        `Found ${transactions.length} transactions to update IGP on ${chain}`,
      );

      const { value } = await prompts({
        type: 'confirm',
        name: 'value',
        message: `Confirm you want to update the IGP on ${chain}?\n`,
        initial: false,
      });

      if (!value) {
        logger.info(`Skipping IGP update for chain: ${chain}`);
        continue;
      }

      // Submit transactions
      if (filesubmitter) {
        logger.info(
          `Using file submitter. Transactions will be written to ${filesubmitter}`,
        );
        let json = await Promise.all(
          transactions.map((x) =>
            signer.transactionToPrintableJson(x.transaction),
          ),
        );
        const file = `${filesubmitter}/igp-update-${chain}.json`;
        const dir = filesubmitter;
        if (!existsSync(dir)) {
          mkdirSync(dir, { recursive: true });
        }
        writeFileSync(file, JSON.stringify(json, null, 2));
        logger.info(
          `Transactions written to ${file}. Please sign and submit them manually.`,
        );
      } else {
        const submitter = new AltVMJsonRpcSubmitter(signer, { chain });
        const receipts = await submitter.submit(...transactions);
        logger.info(
          `Successfully updated IGP on ${chain}. ${receipts.length} transaction(s) confirmed.`,
        );
      }
    } catch (error) {
      logger.error(`Failed to update IGP on ${chain}:`, error);
      throw error;
    }
  }

  logger.info('IGP update complete for all AltVM chains');
}

/**
 * Radix IGP fee calculation differs from other protocols. Instead of the default (gas * gasPrice * exchangeRate) / (1e10 * 1e{decimals}),
 * Radix uses (gas * gasPrice * exchangeRate) / (1e10) and uses the resulting floating point value as the decimal amount of XRD to charge.
 * This function adjusts the IGP config to account for this difference.
 *
 * @param config the proposed IGP config that has yet to be adjusted for radix
 */
function adjustRadixIGP(config: IgpConfig) {
  for (const key of Object.keys(config.oracleConfig)) {
    const value = config.oracleConfig[key];

    const product = new BigNumber(value.gasPrice).times(
      value.tokenExchangeRate,
    );
    // Set gasPrice to 1 and tokenExchangeRate to the product of the two values, adjusted for the decimal
    value.gasPrice = '1';
    value.tokenExchangeRate = product.div(new BigNumber(10).pow(18)).toFixed(0);

    // Ensure neither value is zero
    if (value.gasPrice === '0') {
      value.gasPrice = '1';
    }
    if (value.tokenExchangeRate === '0') {
      value.tokenExchangeRate = '1';
    }
  }
}

function exampleCost(
  local: string,
  remote: string,
  provider: MultiProvider,
  config: IgpConfig,
) {
  const overhead = config.overhead[remote];
  const exampleRemoteGas = (overhead ?? 200_000) + 50_000;
  const oracleData = config.oracleConfig[remote] || {
    gasPrice: 0,
    tokenExchangeRate: 1,
  };
  const protocol = provider.getProtocol(local);
  let exampleRemoteGasCost = new BigNumber(oracleData.tokenExchangeRate)
    .times(oracleData.gasPrice)
    .times(exampleRemoteGas)
    .div(getProtocolExchangeRateScale(protocol).toBigInt());

  return {
    remote,
    exampleRemoteGas,
    exampleRemoteGasCost,
  };
}

function printDifference(
  chain: string,
  provider: MultiProvider,
  original: IgpConfig,
  updated: IgpConfig,
): number {
  let differences = 0;
  for (const [remote, _] of Object.entries(updated.overhead)) {
    const currentCost = exampleCost(chain, remote, provider, original);
    const updatedCost = exampleCost(chain, remote, provider, updated);
    const metadata = provider.getChainMetadata(chain);

    if (
      !currentCost.exampleRemoteGasCost.isEqualTo(
        updatedCost.exampleRemoteGasCost,
      )
    ) {
      differences++;

      let decimals = metadata.nativeToken?.decimals || 18;
      // Radix has a special case where the exampleRemoteGasCost is the decimal value of the gas cost in XRD already
      // This means we scale the exampleRemoteGasCost here to keep the rest of the code consistent
      if (metadata.protocol === ProtocolType.Radix) {
        decimals = 0;
      }

      logger.info(
        `Updated gas: ${chain} -> ${remote}: ${updatedCost.exampleRemoteGas} remote gas cost: ${updatedCost.exampleRemoteGasCost
          .div(new BigNumber(10).pow(decimals))
          .toFixed(4)}${metadata.nativeToken?.symbol || ''}`,
      );
    }
  }
  return differences;
}

/**
 * Creates an AltVM signer for the given chain.
 * The private key is loaded from the environment based on the protocol type.
 */
async function createAltVMSigner(
  multiProvider: MultiProvider,
  chain: string,
  privateKey: string,
) {
  const metadata = multiProvider.getChainMetadata(chain);
  const protocolProvider = getProtocolProvider(metadata.protocol);
  return protocolProvider.createSigner(metadata, { privateKey });
}

main()
  .then()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
