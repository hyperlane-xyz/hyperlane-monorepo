import { type Address, fetchEncodedAccount } from '@solana/kit';

import {
  assert,
  fromHexString,
  isNullish,
  toHexString,
} from '@hyperlane-xyz/utils';

import {
  COLLATERAL_PLUGIN_SIZE,
  decodeHyperlaneTokenAccount,
  type HyperlaneTokenAccountData,
  NATIVE_PLUGIN_SIZE,
  SYNTHETIC_PLUGIN_SIZE,
} from '../accounts/token.js';
import {
  deriveCrossCollateralStatePda,
  deriveHyperlaneTokenPda,
  deriveNativeCollateralPda,
  deriveSyntheticMintPda,
  deriveEscrowPda,
} from '../pda.js';
import { fetchAccountDataRawBatch } from '../rpc.js';
import type { SvmRpc } from '../types.js';
import { queryProgramVersionWithOwnerFallback } from '../version/version-query.js';

export enum SvmWarpTokenType {
  Native = 'native',
  Synthetic = 'synthetic',
  Collateral = 'collateral',
  CrossCollateral = 'crossCollateral',
}

/**
 * Fetches and decodes the HyperlaneToken PDA for a given warp program.
 * Returns null if the account does not exist or is not initialized.
 */
export async function fetchTokenAccount(
  rpc: SvmRpc,
  programId: Address,
  pluginSize: number,
): Promise<HyperlaneTokenAccountData | null> {
  const { address: tokenPda } = await deriveHyperlaneTokenPda(programId);
  const account = await fetchEncodedAccount(rpc, tokenPda);
  if (!account.exists) return null;
  return decodeHyperlaneTokenAccount(Uint8Array.from(account.data), pluginSize);
}

export function fetchNativeTokenAccount(
  rpc: SvmRpc,
  programId: Address,
): Promise<HyperlaneTokenAccountData | null> {
  return fetchTokenAccount(rpc, programId, NATIVE_PLUGIN_SIZE);
}

export function fetchSyntheticTokenAccount(
  rpc: SvmRpc,
  programId: Address,
): Promise<HyperlaneTokenAccountData | null> {
  return fetchTokenAccount(rpc, programId, SYNTHETIC_PLUGIN_SIZE);
}

export function fetchCollateralTokenAccount(
  rpc: SvmRpc,
  programId: Address,
): Promise<HyperlaneTokenAccountData | null> {
  return fetchTokenAccount(rpc, programId, COLLATERAL_PLUGIN_SIZE);
}

export function fetchCrossCollateralTokenAccount(
  rpc: SvmRpc,
  programId: Address,
): Promise<HyperlaneTokenAccountData | null> {
  return fetchTokenAccount(rpc, programId, COLLATERAL_PLUGIN_SIZE);
}

/**
 * Detects the warp token type by checking which type-specific PDA exists on-chain.
 *
 * Each token type creates exactly one unique PDA during init:
 *   Native:     nativeCollateralPda  ["hyperlane_token", "-", "native_collateral"]
 *   Synthetic:  syntheticMintPda     ["hyperlane_token", "-", "mint"]
 *   Collateral: escrowPda            ["hyperlane_token", "-", "escrow"]
 */
export async function detectWarpTokenType(
  rpc: SvmRpc,
  programId: Address,
): Promise<SvmWarpTokenType> {
  const [
    { address: nativeCollateralPda },
    { address: syntheticMintPda },
    { address: escrowPda },
    { address: ccStatePda },
  ] = await Promise.all([
    deriveNativeCollateralPda(programId),
    deriveSyntheticMintPda(programId),
    deriveEscrowPda(programId),
    deriveCrossCollateralStatePda(programId),
  ]);

  // Existence is non-null data, not non-empty data: the native collateral
  // PDA is a 0-byte system account.
  const typePdas = [
    nativeCollateralPda,
    syntheticMintPda,
    escrowPda,
    ccStatePda,
  ];
  const accountData = await fetchAccountDataRawBatch(rpc, typePdas);
  assert(
    accountData.length === typePdas.length,
    `Expected ${typePdas.length} account results for program ${programId}, got ${accountData.length}`,
  );
  const [nativeData, syntheticData, collateralData, ccStateData] = accountData;
  const nativeExists = !isNullish(nativeData);
  const syntheticExists = !isNullish(syntheticData);
  const collateralExists = !isNullish(collateralData);
  const ccStateExists = !isNullish(ccStateData);

  // CC has both escrow + CC state; check CC first to disambiguate from collateral
  if (collateralExists && ccStateExists) {
    return SvmWarpTokenType.CrossCollateral;
  }

  const matches: SvmWarpTokenType[] = [];
  if (nativeExists) matches.push(SvmWarpTokenType.Native);
  if (syntheticExists) matches.push(SvmWarpTokenType.Synthetic);
  if (collateralExists) matches.push(SvmWarpTokenType.Collateral);

  assert(
    matches.length === 1,
    matches.length === 0
      ? `Unable to detect warp token type for program ${programId}: no type-specific PDA found`
      : `Ambiguous warp token type for program ${programId}: multiple type-specific PDAs exist (${matches.join(', ')})`,
  );

  const result = matches[0];
  assert(result !== undefined, 'Unexpected empty matches after validation');
  return result;
}

/** Queries the on-chain program version for a warp token program. */
export async function fetchWarpProgramVersion(
  rpc: SvmRpc,
  programId: Address,
  owner: Address | null,
): Promise<string | null> {
  return queryProgramVersionWithOwnerFallback(rpc, programId, owner);
}

/** Converts a 32-byte router H256 to a 0x-prefixed hex string. */
export function routerBytesToHex(bytes: Uint8Array): string {
  return toHexString(Buffer.from(bytes));
}

/**
 * Converts a 0x-prefixed hex string to a 32-byte Uint8Array.
 * Asserts the result is exactly 32 bytes.
 */
export function routerHexToBytes(hex: string): Uint8Array {
  const bytes = fromHexString(hex);
  assert(
    bytes.length === 32,
    `Router address must be 32 bytes (64 hex chars), got ${bytes.length}`,
  );
  return bytes;
}
