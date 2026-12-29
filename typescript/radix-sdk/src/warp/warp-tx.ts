import { GatewayApiClient } from '@radixdlt/babylon-gateway-api-sdk';
import {
  TransactionManifest,
  address,
  decimal,
  enumeration,
  str,
  u8,
  u32,
} from '@radixdlt/radix-engine-toolkit';

import { ArtifactDeployed } from '@hyperlane-xyz/provider-sdk/artifact';
import {
  DeployedWarpAddress,
  RawWarpArtifactConfig,
  computeRemoteRoutersUpdates,
} from '@hyperlane-xyz/provider-sdk/warp';
import {
  assert,
  eqAddressRadix,
  eqOptionalAddress,
  isZeroishAddress,
  strip0x,
} from '@hyperlane-xyz/utils';

import {
  getComponentOwnershipInfo,
  getRadixComponentDetails,
} from '../utils/base-query.js';
import { RadixBase } from '../utils/base.js';
import {
  RadixTransactionWithMetadata,
  INSTRUCTIONS,
  RADIX_COMPONENT_NAMES,
} from '../utils/types.js';
import { bytes } from '../utils/utils.js';

function withErrorContext(context: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${context}: ${message}`);
}

export async function getCreateCollateralTokenTx(
  base: Readonly<RadixBase>,
  fromAddress: string,
  {
    mailbox,
    originDenom,
  }: {
    mailbox: string;
    originDenom: string;
  },
): Promise<TransactionManifest> {
  return base.createCallFunctionManifest(
    fromAddress,
    base.getHyperlanePackageDefAddress(),
    RADIX_COMPONENT_NAMES.HYP_TOKEN,
    INSTRUCTIONS.INSTANTIATE,
    [enumeration(0, address(originDenom)), address(mailbox)],
  );
}

export async function getCreateSyntheticTokenTx(
  base: Readonly<RadixBase>,
  fromAddress: string,
  {
    mailbox,
    name,
    symbol,
    divisibility,
  }: {
    mailbox: string;
    name: string;
    symbol: string;
    divisibility: number;
  },
): Promise<TransactionManifest> {
  return base.createCallFunctionManifest(
    fromAddress,
    base.getHyperlanePackageDefAddress(),
    RADIX_COMPONENT_NAMES.HYP_TOKEN,
    INSTRUCTIONS.INSTANTIATE,
    [
      enumeration(1, str(name), str(symbol), str(''), u8(divisibility)),
      address(mailbox),
    ],
  );
}

export async function getSetTokenOwnerTx(
  base: Readonly<RadixBase>,
  gateway: Readonly<GatewayApiClient>,
  fromAddress: string,
  {
    tokenAddress,
    newOwner,
  }: {
    tokenAddress: string;
    newOwner: string;
  },
): Promise<TransactionManifest> {
  const tokenDetails = await getRadixComponentDetails(
    gateway,
    tokenAddress,
    RADIX_COMPONENT_NAMES.HYP_TOKEN,
  ).catch((error: unknown) => {
    throw withErrorContext(
      `Failed to fetch Radix token details for ownership transfer (token=${tokenAddress})`,
      error,
    );
  });

  const ownershipInfo = getComponentOwnershipInfo(tokenAddress, tokenDetails);
  const resourceAddress =
    ownershipInfo.rule?.access_rule?.proof_rule?.requirement?.resource;
  assert(
    resourceAddress,
    `Expected ownershipInfo.rule.access_rule.proof_rule.requirement.resource for token ${tokenAddress}`,
  );

  return base.transfer({
    from_address: fromAddress,
    to_address: newOwner,
    resource_address: resourceAddress,
    amount: '1',
  });
}

export async function getSetTokenIsmTx(
  base: Readonly<RadixBase>,
  fromAddress: string,
  {
    tokenAddress,
    ismAddress,
  }: {
    tokenAddress: string;
    ismAddress?: string;
  },
): Promise<TransactionManifest> {
  return base.createCallMethodManifestWithOwner(
    fromAddress,
    tokenAddress,
    'set_ism',
    [
      // Set or unset the ism based on the input value
      // undefined or zero address → unset (use default ISM)
      ismAddress && !isZeroishAddress(ismAddress)
        ? enumeration(1, address(ismAddress))
        : enumeration(0),
    ],
  );
}

export async function getEnrollRemoteRouterTx(
  base: Readonly<RadixBase>,
  fromAddress: string,
  {
    tokenAddress,
    remoteDomainId,
    remoteRouterAddress,
    destinationGas,
  }: {
    tokenAddress: string;
    remoteDomainId: number;
    remoteRouterAddress: string;
    destinationGas: string;
  },
): Promise<TransactionManifest> {
  return base.createCallMethodManifestWithOwner(
    fromAddress,
    tokenAddress,
    'enroll_remote_router',
    [
      u32(remoteDomainId),
      bytes(strip0x(remoteRouterAddress)),
      decimal(destinationGas),
    ],
  );
}

export async function getUnenrollRemoteRouterTx(
  base: Readonly<RadixBase>,
  fromAddress: string,
  {
    tokenAddress,
    remoteDomainId,
  }: {
    tokenAddress: string;
    remoteDomainId: number;
  },
): Promise<TransactionManifest> {
  return base.createCallMethodManifestWithOwner(
    fromAddress,
    tokenAddress,
    'unroll_remote_router',
    [u32(remoteDomainId)],
  );
}

/**
 * Generates update transactions for a warp token by comparing current on-chain state
 * with desired configuration. Returns transactions for ISM updates, router enrollment/unenrollment,
 * and ownership transfer (always last).
 *
 * @param chain Name of the chain the transactions are sent on
 * @param expectedArtifactState The desired warp token configuration with deployment address
 * @param reader Reader instance to fetch current on-chain state
 * @param base RadixBase instance for transaction building
 * @param gateway GatewayApiClient for owner queries
 * @param signerAddress Address of the transaction signer
 * @returns Array of transactions to execute in order
 */
export async function getWarpTokenUpdateTxs<
  TConfig extends RawWarpArtifactConfig,
>(
  chain: string,
  expectedArtifactState: ArtifactDeployed<TConfig, DeployedWarpAddress>,
  currentArtifactState: ArtifactDeployed<TConfig, DeployedWarpAddress>,
  base: Readonly<RadixBase>,
  gateway: Readonly<GatewayApiClient>,
  signerAddress: string,
): Promise<RadixTransactionWithMetadata[]> {
  const { config: expectedConfig, deployed } = expectedArtifactState;
  const { config: currentConfig } = currentArtifactState;
  const updateTxs: RadixTransactionWithMetadata[] = [];

  // Update ISM if changed
  const currentIsm = currentConfig.interchainSecurityModule?.deployed.address;
  const newIsm = expectedConfig.interchainSecurityModule?.deployed.address;

  if (!eqOptionalAddress(currentIsm, newIsm, eqAddressRadix)) {
    const setIsmTx = await getSetTokenIsmTx(base, signerAddress, {
      tokenAddress: deployed.address,
      ismAddress: newIsm,
    });
    updateTxs.push({
      chain,
      sender: signerAddress,
      annotation: 'Updating token ISM',
      transaction: {
        networkId: base.getNetworkId(),
        manifest: setIsmTx,
      },
    });
  }

  // Compute router updates
  const routerDiff = computeRemoteRoutersUpdates(
    currentConfig,
    expectedConfig,
    eqAddressRadix,
  );

  // Unenroll removed routers
  for (const domainId of routerDiff.toUnenroll) {
    const unenrollTx = await getUnenrollRemoteRouterTx(base, signerAddress, {
      tokenAddress: deployed.address,
      remoteDomainId: domainId,
    });
    updateTxs.push({
      chain,
      sender: signerAddress,
      annotation: `Unenrolling router for domain ${domainId}`,
      transaction: {
        networkId: base.getNetworkId(),
        manifest: unenrollTx,
      },
    });
  }

  // Enroll or update routers
  for (const { domainId, routerAddress, gas } of routerDiff.toEnroll) {
    const enrollTx = await getEnrollRemoteRouterTx(base, signerAddress, {
      tokenAddress: deployed.address,
      remoteDomainId: domainId,
      remoteRouterAddress: routerAddress,
      destinationGas: gas,
    });
    updateTxs.push({
      chain,
      sender: signerAddress,
      annotation: `Enrolling/updating router for domain ${domainId}`,
      transaction: {
        networkId: base.getNetworkId(),
        manifest: enrollTx,
      },
    });
  }

  // Owner transfer must be last transaction as the current owner executes all updates
  if (!eqAddressRadix(currentConfig.owner, expectedConfig.owner)) {
    const setOwnerTx = await getSetTokenOwnerTx(base, gateway, signerAddress, {
      tokenAddress: deployed.address,
      newOwner: expectedConfig.owner,
    });
    updateTxs.push({
      chain,
      sender: signerAddress,
      annotation: 'Setting new token owner',
      transaction: {
        networkId: base.getNetworkId(),
        manifest: setOwnerTx,
      },
    });
  }

  return updateTxs;
}
