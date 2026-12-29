import type { ArtifactDeployed } from '@hyperlane-xyz/provider-sdk/artifact';
import {
  computeRemoteRoutersUpdates,
  type DeployedWarpAddress,
  type RawWarpArtifactConfig,
} from '@hyperlane-xyz/provider-sdk/warp';
import {
  assert,
  eqAddressAleo,
  eqOptionalAddress,
  isNullish,
  isZeroishAddress,
  strip0x,
} from '@hyperlane-xyz/utils';

import type { AnyAleoNetworkClient } from '../clients/base.js';
import {
  ALEO_NULL_ADDRESS,
  arrayToPlaintext,
  fillArray,
  fromAleoAddress,
  programIdToPlaintext,
  stringToU128,
} from '../utils/helper.js';
import type {
  AleoTransaction,
  AleoTransactionWithMetadata,
} from '../utils/types.js';

import { getTokenMetadata } from './warp-query.js';

function withErrorContext(context: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${context}: ${message}`);
}

/**
 * Create transaction for initializing a native token
 */
export function getCreateNativeTokenTx(
  tokenProgramId: string,
): AleoTransaction {
  return {
    programName: tokenProgramId,
    functionName: 'init',
    priorityFee: 0,
    privateFee: false,
    inputs: [programIdToPlaintext(tokenProgramId), `0u8`],
  };
}

/**
 * Create transaction for initializing a collateral token
 */
export async function getCreateCollateralTokenTx(
  aleoClient: AnyAleoNetworkClient,
  tokenProgramId: string,
  collateralDenom: string,
): Promise<AleoTransaction> {
  const metadata = await getTokenMetadata(aleoClient, collateralDenom).catch(
    (error: unknown) => {
      throw withErrorContext(
        `Failed to query collateral token metadata (tokenProgramId=${tokenProgramId}, collateralDenom=${collateralDenom})`,
        error,
      );
    },
  );

  return {
    programName: tokenProgramId,
    functionName: 'init',
    priorityFee: 0,
    privateFee: false,
    inputs: [
      programIdToPlaintext(tokenProgramId),
      collateralDenom,
      `${metadata.decimals}u8`,
    ],
  };
}

/**
 * Create transaction for initializing a synthetic token
 */
export function getCreateSyntheticTokenTx(
  tokenProgramId: string,
  name: string,
  denom: string,
  decimals: number,
  remoteDecimals = decimals,
): AleoTransaction {
  return {
    programName: tokenProgramId,
    functionName: 'init',
    priorityFee: 0,
    privateFee: false,
    inputs: [
      programIdToPlaintext(tokenProgramId),
      `${stringToU128(name).toString()}u128`,
      `${stringToU128(denom).toString()}u128`,
      `${decimals}u8`,
      `${remoteDecimals}u8`,
    ],
  };
}

/** Derives Aleo's remote decimals from the configured power-of-ten scale. */
export function scaleToRemoteDecimals(
  localDecimals: number,
  scale = 1,
): number {
  const exponent = Math.round(Math.log10(scale));
  assert(
    Number.isFinite(scale) && scale > 0 && Number(`1e${exponent}`) === scale,
    `scale must be a positive power of 10, got ${scale}`,
  );
  assert(
    Math.abs(exponent) <= 18,
    'Aleo local and remote decimals must differ by at most 18',
  );
  const remoteDecimals = localDecimals + exponent;
  assert(
    Number.isInteger(localDecimals) &&
      localDecimals >= 0 &&
      localDecimals <= 255 &&
      remoteDecimals >= 0 &&
      remoteDecimals <= 255,
    `Aleo local and remote decimals must be integers in [0, 255], got ${localDecimals} and ${remoteDecimals}`,
  );
  return remoteDecimals;
}

/**
 * Create transaction for setting token owner
 */
export function getSetTokenOwnerTx(
  tokenAddress: string,
  newOwner: string,
): AleoTransaction {
  return {
    programName: fromAleoAddress(tokenAddress).programId,
    functionName: 'set_owner',
    priorityFee: 0,
    privateFee: false,
    inputs: [newOwner],
  };
}

/**
 * Create transaction for setting token ISM
 */
export function getSetTokenIsmTx(
  tokenAddress: string,
  ismAddress?: string,
): AleoTransaction {
  // Handle zero address - use Aleo null address to unset ISM
  const ism =
    !isNullish(ismAddress) && !isZeroishAddress(ismAddress)
      ? fromAleoAddress(ismAddress).address
      : ALEO_NULL_ADDRESS;

  return {
    programName: fromAleoAddress(tokenAddress).programId,
    functionName: 'set_custom_ism',
    priorityFee: 0,
    privateFee: false,
    inputs: [ism],
  };
}

/**
 * Create transaction for setting token hook
 */
export function getSetTokenHookTx(
  tokenAddress: string,
  hookAddress?: string,
): AleoTransaction {
  const hook =
    !isNullish(hookAddress) && !isZeroishAddress(hookAddress)
      ? fromAleoAddress(hookAddress).address
      : ALEO_NULL_ADDRESS;

  return {
    programName: fromAleoAddress(tokenAddress).programId,
    functionName: 'set_custom_hook',
    priorityFee: 0,
    privateFee: false,
    inputs: [hook],
  };
}

/**
 * Create transaction for enrolling a remote router
 */
export function getEnrollRemoteRouterTx(
  tokenAddress: string,
  domainId: number,
  routerAddress: string,
  gas: string,
): AleoTransaction {
  const bytes = fillArray(
    [...Buffer.from(strip0x(routerAddress), 'hex')].map((b) => `${b}u8`),
    32,
    `0u8`,
  );

  return {
    programName: fromAleoAddress(tokenAddress).programId,
    functionName: 'enroll_remote_router',
    priorityFee: 0,
    privateFee: false,
    inputs: [`${domainId}u32`, arrayToPlaintext(bytes), `${gas}u128`],
  };
}

/**
 * Create transaction for unenrolling a remote router
 */
export function getUnenrollRemoteRouterTx(
  tokenAddress: string,
  domainId: number,
): AleoTransaction {
  return {
    programName: fromAleoAddress(tokenAddress).programId,
    functionName: 'unroll_remote_router',
    priorityFee: 0,
    privateFee: false,
    inputs: [`${domainId}u32`],
  };
}

/**
 * Generate post-deployment transactions for ISM setup and router enrollment.
 * Used after token deployment to configure ISM and enroll remote routers.
 *
 * @param tokenAddress The deployed token address
 * @param config The warp token configuration
 * @returns Array of transactions to execute in order
 */
export function getPostDeploymentUpdateTxs<
  TConfig extends RawWarpArtifactConfig,
>(tokenAddress: string, config: TConfig): AleoTransaction[] {
  const txs: AleoTransaction[] = [];

  // Set ISM if configured
  if (config.interchainSecurityModule) {
    const setIsmTx = getSetTokenIsmTx(
      tokenAddress,
      config.interchainSecurityModule.deployed.address,
    );

    txs.push(setIsmTx);
  }

  // Set Hook if configured
  if (config.hook) {
    const setHookTx = getSetTokenHookTx(
      tokenAddress,
      config.hook.deployed.address,
    );

    txs.push(setHookTx);
  }

  const routerDiff = computeRemoteRoutersUpdates(
    { destinationGas: {}, remoteRouters: {} },
    config,
    eqAddressAleo,
  );

  // Enroll remote routers
  for (const { domainId, routerAddress, gas } of routerDiff.toEnroll) {
    const enrollTx = getEnrollRemoteRouterTx(
      tokenAddress,
      domainId,
      routerAddress,
      gas,
    );
    txs.push(enrollTx);
  }

  // We don't transfer ownership here because after deployment the token needs to be
  // enrolled with the other tokens deployed and only the owner can do that

  return txs;
}

/**
 * Generates update transactions for a warp token by comparing current on-chain state
 * with desired configuration. Returns transactions for ISM updates, router enrollment/unenrollment,
 * and ownership transfer (always last).
 *
 * @param chain Name of the chain the transactions are sent on
 * @param expectedArtifactState The desired warp token configuration with deployment address
 * @param currentArtifactState The current on-chain warp token state
 * @returns Array of transactions to execute in order
 */
export function getWarpTokenUpdateTxs<TConfig extends RawWarpArtifactConfig>(
  chain: string,
  expectedArtifactState: ArtifactDeployed<TConfig, DeployedWarpAddress>,
  currentArtifactState: ArtifactDeployed<TConfig, DeployedWarpAddress>,
): AleoTransactionWithMetadata[] {
  const { config: expectedConfig, deployed } = expectedArtifactState;
  const { config: currentConfig } = currentArtifactState;
  const updateTxs: AleoTransactionWithMetadata[] = [];

  // Update ISM if changed
  const currentIsm = currentConfig.interchainSecurityModule?.deployed.address;
  const newIsm = expectedConfig.interchainSecurityModule?.deployed.address;

  if (!eqOptionalAddress(currentIsm, newIsm, eqAddressAleo)) {
    const setIsmTx = getSetTokenIsmTx(deployed.address, newIsm);
    updateTxs.push({
      chain,
      sender: currentConfig.owner,
      annotation: 'Updating token ISM',
      transaction: setIsmTx,
    });
  }

  // Update hook if changed
  const currentHook = currentConfig.hook?.deployed.address;
  const newHook = expectedConfig.hook?.deployed.address;

  if (!eqOptionalAddress(currentHook, newHook, eqAddressAleo)) {
    const setHookTx = getSetTokenHookTx(deployed.address, newHook);
    updateTxs.push({
      chain,
      sender: currentConfig.owner,
      annotation: 'Updating token Hook',
      transaction: setHookTx,
    });
  }

  const routerDiff = computeRemoteRoutersUpdates(
    currentConfig,
    expectedConfig,
    eqAddressAleo,
  );

  // Unenroll removed routers
  for (const domainId of routerDiff.toUnenroll) {
    const unenrollTx = getUnenrollRemoteRouterTx(deployed.address, domainId);
    updateTxs.push({
      chain,
      sender: currentConfig.owner,
      annotation: `Unenrolling router for domain ${domainId}`,
      transaction: unenrollTx,
    });
  }

  // Enroll or update routers
  for (const { domainId, routerAddress, gas } of routerDiff.toEnroll) {
    const enrollTx = getEnrollRemoteRouterTx(
      deployed.address,
      domainId,
      routerAddress,
      gas,
    );
    updateTxs.push({
      chain,
      sender: currentConfig.owner,
      annotation: `Enrolling/updating router for domain ${domainId}`,
      transaction: enrollTx,
    });
  }

  // Owner transfer must be last transaction as the current owner executes all updates
  if (!eqAddressAleo(currentConfig.owner, expectedConfig.owner)) {
    const setOwnerTx = getSetTokenOwnerTx(
      deployed.address,
      expectedConfig.owner,
    );
    updateTxs.push({
      chain,
      sender: currentConfig.owner,
      annotation: 'Setting new token owner',
      transaction: setOwnerTx,
    });
  }

  return updateTxs;
}
