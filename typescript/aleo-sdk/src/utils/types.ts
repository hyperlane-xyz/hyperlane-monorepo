import {
  type ConfirmedTransactionJSON,
  type ExecuteOptions,
} from '@provablehq/sdk';

import { ArtifactState } from '@hyperlane-xyz/provider-sdk/artifact';
import type { TransactionWithMetadata } from '@hyperlane-xyz/provider-sdk/module';
import { type RawWarpArtifactConfig } from '@hyperlane-xyz/provider-sdk/warp';
import { type Annotated, assert } from '@hyperlane-xyz/utils';

import { AleoNetworkId } from '../constants.js';

export { AleoNetworkId };

export interface AleoTransaction extends ExecuteOptions {}
export type AnnotatedAleoTransaction = Annotated<AleoTransaction>;
export type AleoTransactionWithMetadata =
  TransactionWithMetadata<AleoTransaction>;
export interface AleoReceipt extends ConfirmedTransactionJSON {
  transactionHash: string;
}

export enum AleoTokenType {
  NATIVE = 0,
  SYNTHETIC = 1,
  COLLATERAL = 2,
}

export enum AleoHookType {
  CUSTOM = 0,
  MERKLE_TREE = 3,
  INTERCHAIN_GAS_PAYMASTER = 4,
  PAUSABLE = 7,
}

// This must be kept in sync with the enum at
// https://github.com/hyperlane-xyz/hyperlane-aleo/blob/50b9d0ba107939bf3d8f634d302fbd7db922165a/ism_manager/src/main.leo#L71-L74
export enum AleoIsmType {
  TEST_ISM = 6,
  ROUTING = 1,
  MERKLE_ROOT_MULTISIG = 4,
  MESSAGE_ID_MULTISIG = 5,
}

export function toAleoNetworkId(chainId: number): AleoNetworkId {
  assert(
    chainId === AleoNetworkId.MAINNET || chainId === AleoNetworkId.TESTNET,
    `Unknown chain id ${chainId} for Aleo, only ${AleoNetworkId.MAINNET} or ${AleoNetworkId.TESTNET} allowed`,
  );
  return chainId;
}

/**
 * Internal Aleo-specific warp token configuration types.
 * These are used by query and transaction functions, and converted to/from
 * provider-sdk artifact types by reader/writer implementations.
 */

interface BaseAleoWarpTokenConfig {
  owner: string;
  mailbox: string;
  ism?: string;
  hook?: string;
  remoteRouters: Record<
    number,
    {
      address: string;
      gas: string;
    }
  >;
}

export interface AleoNativeWarpTokenConfig extends BaseAleoWarpTokenConfig {
  type: AleoTokenType.NATIVE;
  scale?: number;
}

export interface AleoCollateralWarpTokenConfig extends BaseAleoWarpTokenConfig {
  type: AleoTokenType.COLLATERAL;
  token: string;
  name: string;
  symbol: string;
  decimals: number;
  scale?: number;
}

export interface AleoSyntheticWarpTokenConfig extends BaseAleoWarpTokenConfig {
  type: AleoTokenType.SYNTHETIC;
  name: string;
  symbol: string;
  decimals: number;
  scale?: number;
}

export type AleoWarpTokenConfig =
  | AleoNativeWarpTokenConfig
  | AleoCollateralWarpTokenConfig
  | AleoSyntheticWarpTokenConfig;

export interface OnChainArtifactManagers {
  ismManagerAddress: string;
  hookManagerAddress: string;
}

/**
 * Chain-scoped data passed as the first constructor parameter of artifact
 * managers and writers.
 */
export type AleoChainConfig = Readonly<{
  chainName: string;
}>;

export type AleoWarpChainConfig = AleoChainConfig &
  Readonly<{
    onChainArtifactManagers: OnChainArtifactManagers;
  }>;

/**
 * Transform Aleo warp token's common fields to provider-sdk artifact format.
 * Handles ISM, remote routers, and destination gas transformations that are
 * identical across all token types.
 */
export function aleoWarpFieldsToArtifactApi(
  token: Pick<AleoWarpTokenConfig, 'ism' | 'remoteRouters' | 'hook'>,
): Pick<
  RawWarpArtifactConfig,
  'interchainSecurityModule' | 'hook' | 'remoteRouters' | 'destinationGas'
> {
  return {
    interchainSecurityModule: token.ism
      ? {
          artifactState: ArtifactState.UNDERIVED,
          deployed: {
            address: token.ism,
          },
        }
      : undefined,
    hook: token.hook
      ? {
          artifactState: ArtifactState.UNDERIVED,
          deployed: {
            address: token.hook,
          },
        }
      : undefined,
    remoteRouters: Object.fromEntries(
      Object.entries(token.remoteRouters).map(([domainId, router]) => [
        domainId,
        { address: router.address },
      ]),
    ),
    destinationGas: Object.fromEntries(
      Object.entries(token.remoteRouters).map(([domainId, router]) => [
        domainId,
        router.gas,
      ]),
    ),
  };
}

/**
 * Aleo mailbox config structure matching on-chain data
 */
export interface AleoMailboxData {
  local_domain: number;
  nonce: number;
  process_count: number;
  default_ism: string;
  default_hook: string;
  required_hook: string;
  dispatch_proxy: string;
  mailbox_owner: string;
}

/**
 * Parsed mailbox configuration
 */
export interface AleoMailboxConfig {
  address: string;
  owner: string;
  localDomain: number;
  nonce: number;
  defaultIsm: string;
  defaultHook: string;
  requiredHook: string;
}

export type AleoArtifactNetworkConfig = Readonly<{
  domainId: number;
  aleoNetworkId: AleoNetworkId;
}>;

export type AleoMailboxChainConfig = AleoChainConfig &
  AleoArtifactNetworkConfig;
