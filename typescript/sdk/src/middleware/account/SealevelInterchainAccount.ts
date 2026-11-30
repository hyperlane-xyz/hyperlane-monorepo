import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from '@solana/web3.js';
import { ethers } from 'ethers';
import type { InterchainAccountRouter } from '@hyperlane-xyz/core';
import { addressToBytes32, assert } from '@hyperlane-xyz/utils';

import { SEALEVEL_SPL_NOOP_ADDRESS } from '../../consts/sealevel.js';

const ZERO_BYTES32 = ethers.constants.HashZero;
const evmRouterInterface = new ethers.utils.Interface([
  'function callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32 to,uint256 value,bytes data)[]) payable',
  'function callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32 to,uint256 value,bytes data)[],bytes32) payable',
  'function callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32 to,uint256 value,bytes data)[],bytes) payable',
  'function callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32 to,uint256 value,bytes data)[],bytes,bytes32) payable',
]);

export interface SealevelIcaIdentity {
  /** Destination SVM ICA router program. */
  programId: PublicKey;
  originDomain: number;
  owner: string;
  originRouter: string;
  /** Incoming SVM ICA messages require the zero ISM. */
  ism?: string;
  salt?: string;
}

function u32(value: number, endian: 'BE' | 'LE'): Buffer {
  assert(
    Number.isInteger(value) && value >= 0 && value <= 0xffffffff,
    'Domain must be a u32',
  );
  const bytes = Buffer.alloc(4);
  if (endian === 'BE') bytes.writeUInt32BE(value);
  else bytes.writeUInt32LE(value);
  return bytes;
}

function bytes32(address: string): Buffer {
  return Buffer.from(ethers.utils.arrayify(addressToBytes32(address)));
}

/** Mirrors `interchain_account_address` in the Sealevel ICA router. */
export function deriveSealevelInterchainAccount({
  programId,
  originDomain,
  owner,
  originRouter,
  ism = ZERO_BYTES32,
  salt = ZERO_BYTES32,
}: SealevelIcaIdentity): PublicKey {
  return PublicKey.findProgramAddressSync(
    [
      Buffer.from('ica'),
      u32(originDomain, 'BE'),
      bytes32(owner),
      bytes32(originRouter),
      bytes32(ism),
      bytes32(salt),
    ],
    programId,
  )[0];
}

/** Reads the destination EVM ICA address controlled by an SVM owner. */
export async function getEvmInterchainAccountForSealevelOwner({
  destinationRouter,
  originDomain,
  owner,
  originRouter,
  ism = ethers.constants.AddressZero,
  salt = ZERO_BYTES32,
}: {
  destinationRouter: InterchainAccountRouter;
  originDomain: number;
  owner: PublicKey;
  originRouter: PublicKey;
  ism?: string;
  salt?: string;
}): Promise<string> {
  u32(originDomain, 'BE');
  return destinationRouter[
    'getLocalInterchainAccount(uint32,bytes32,bytes32,address,bytes32)'
  ](
    originDomain,
    ethers.utils.hexlify(owner.toBuffer()),
    ethers.utils.hexlify(originRouter.toBuffer()),
    ethers.utils.getAddress(ism),
    addressToBytes32(salt),
  );
}

/** A Solidity `CallLib.Call` targeting an SVM program. */
export interface SealevelIcaCall {
  to: string;
  value: number;
  data: string;
}

/**
 * Borsh-encodes `SealevelCallData` inside a Solidity ICA call.
 * Only the derived ICA may sign an inner instruction.
 */
export function buildSealevelIcaCall(
  ica: PublicKey,
  instruction: TransactionInstruction,
): SealevelIcaCall {
  const metas = instruction.keys.map(({ pubkey, isSigner, isWritable }) => {
    assert(
      !isSigner || pubkey.equals(ica),
      'Only the ICA may sign an SVM ICA call',
    );
    return Buffer.concat([
      pubkey.toBuffer(),
      Buffer.from([Number(isSigner), Number(isWritable)]),
    ]);
  });
  return {
    to: ethers.utils.hexlify(instruction.programId.toBuffer()),
    value: 0,
    data: ethers.utils.hexlify(
      Buffer.concat([
        u32(metas.length, 'LE'),
        ...metas,
        u32(instruction.data.length, 'LE'),
        instruction.data,
      ]),
    ),
  };
}

/**
 * Encodes EVM router calldata for one or more SVM instructions.
 * The transaction's `to` is the EVM ICA router; the caller must quote and supply gas `value`.
 * A nonzero salt requires the five-argument router overload.
 */
export function encodeEvmToSealevelIcaCallRemote({
  destinationDomain,
  destinationRouter,
  ica,
  instructions,
  salt = ZERO_BYTES32,
  hookMetadata,
}: {
  destinationDomain: number;
  destinationRouter: PublicKey;
  ica: PublicKey;
  instructions: TransactionInstruction[];
  salt?: string;
  hookMetadata?: string;
}): string {
  assert(instructions.length > 0, 'At least one SVM instruction is required');
  const calls = instructions.map((instruction) =>
    buildSealevelIcaCall(ica, instruction),
  );
  const args = [
    destinationDomain,
    ethers.utils.hexlify(destinationRouter.toBuffer()),
    ZERO_BYTES32,
    calls,
  ];
  if (hookMetadata !== undefined) {
    return salt === ZERO_BYTES32
      ? evmRouterInterface.encodeFunctionData(
          'callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32,uint256,bytes)[],bytes)',
          [...args, hookMetadata],
        )
      : evmRouterInterface.encodeFunctionData(
          'callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32,uint256,bytes)[],bytes,bytes32)',
          [...args, hookMetadata, addressToBytes32(salt)],
        );
  }
  return salt === ZERO_BYTES32
    ? evmRouterInterface.encodeFunctionData(
        'callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32,uint256,bytes)[])',
        args,
      )
    : evmRouterInterface.encodeFunctionData(
        'callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32,uint256,bytes)[],bytes32)',
        [...args, addressToBytes32(salt)],
      );
}

export interface EvmIcaCall {
  to: string;
  value?: ethers.BigNumberish;
  data: string;
}

/** Mirrors `call_remote_with_overrides_instruction` in the Sealevel ICA router. */
export function buildSealevelToEvmIcaInstruction({
  programId,
  mailbox,
  owner,
  payer,
  uniqueMessage,
  destinationDomain,
  destinationRouter,
  ism = ZERO_BYTES32,
  salt = ZERO_BYTES32,
  calls,
}: {
  programId: PublicKey;
  mailbox: PublicKey;
  owner: PublicKey;
  payer: PublicKey;
  uniqueMessage: PublicKey;
  destinationDomain: number;
  destinationRouter: string;
  ism?: string;
  salt?: string;
  calls: EvmIcaCall[];
}): TransactionInstruction {
  assert(calls.length > 0, 'At least one EVM call is required');
  const encodedCalls = calls.map(({ to, value = 0, data }) => {
    const amount = ethers.BigNumber.from(value);
    assert(!amount.isNegative(), 'EVM call value must be nonnegative');
    const callData = Buffer.from(ethers.utils.arrayify(data));
    return Buffer.concat([
      bytes32(to),
      Buffer.from(
        ethers.utils.arrayify(
          ethers.utils.hexZeroPad(amount.toHexString(), 32),
        ),
      ).reverse(),
      u32(callData.length, 'LE'),
      callData,
    ]);
  });
  const pda = (seeds: Buffer[], program: PublicKey) =>
    PublicKey.findProgramAddressSync(seeds, program)[0];
  const prefix = Buffer.from('hyperlane');
  const separator = Buffer.from('-');
  const outbox = pda([prefix, separator, Buffer.from('outbox')], mailbox);
  const dispatchAuthority = pda(
    [
      Buffer.from('hyperlane_dispatcher'),
      separator,
      Buffer.from('dispatch_authority'),
    ],
    programId,
  );
  const dispatchedMessage = pda(
    [
      prefix,
      separator,
      Buffer.from('dispatched_message'),
      separator,
      uniqueMessage.toBuffer(),
    ],
    mailbox,
  );
  return new TransactionInstruction({
    programId,
    keys: [
      {
        pubkey: pda([Buffer.from('ica_router')], programId),
        isSigner: false,
        isWritable: false,
      },
      { pubkey: owner, isSigner: true, isWritable: false },
      { pubkey: mailbox, isSigner: false, isWritable: false },
      { pubkey: outbox, isSigner: false, isWritable: true },
      { pubkey: dispatchAuthority, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      {
        pubkey: new PublicKey(SEALEVEL_SPL_NOOP_ADDRESS),
        isSigner: false,
        isWritable: false,
      },
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: uniqueMessage, isSigner: true, isWritable: false },
      { pubkey: dispatchedMessage, isSigner: false, isWritable: true },
    ],
    data: Buffer.concat([
      Buffer.from([1]), // Instruction::CallRemoteWithOverrides
      u32(destinationDomain, 'LE'),
      bytes32(destinationRouter),
      bytes32(ism),
      u32(encodedCalls.length, 'LE'),
      ...encodedCalls,
      bytes32(salt),
    ]),
  });
}
