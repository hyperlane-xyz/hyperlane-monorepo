import { z } from 'zod';
import { PublicKey } from '@solana/web3.js';

import { Address } from '@hyperlane-xyz/utils';

import {
  ZBigNumberish,
  ZBytes32String,
  ZChainName,
  ZHash,
} from '../../../../metadata/customZodTypes.js';
import { ChainName } from '../../../../types.js';
import { isCompliant } from '../../../../utils/schemas.js';
import { TxSubmitterType } from '../TxSubmitterTypes.js';

const ZSealevelPublicKey = z
  .string()
  .regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/)
  .refine((value) => {
    try {
      new PublicKey(value);
      return true;
    } catch {
      return false;
    }
  }, 'Invalid Sealevel public key');

export const EV5GnosisSafeTxSubmitterPropsSchema = z.object({
  chain: ZChainName,
  safeAddress: ZHash,
});

export type EV5GnosisSafeTxSubmitterProps = z.infer<
  typeof EV5GnosisSafeTxSubmitterPropsSchema
>;

export const EV5GnosisSafeTxBuilderPropsSchema = z.object({
  version: z.string().default('1.0'),
  chain: ZChainName,
  safeAddress: ZHash,
});

export type EV5GnosisSafeTxBuilderProps = z.infer<
  typeof EV5GnosisSafeTxBuilderPropsSchema
>;

export const EV5JsonRpcTxSubmitterPropsSchema = z.object({
  chain: ZChainName,
  userAddress: ZHash.optional(),
  accountAddress: ZHash.optional(),
  privateKey: ZHash.optional(),
  extraParams: z.record(z.string(), z.string()).optional(),
});

export type EV5JsonRpcTxSubmitterProps = z.infer<
  typeof EV5JsonRpcTxSubmitterPropsSchema
>;

export const isJsonRpcSubmitterConfig = isCompliant(
  EV5JsonRpcTxSubmitterPropsSchema,
);

export const EV5ImpersonatedAccountTxSubmitterPropsSchema =
  EV5JsonRpcTxSubmitterPropsSchema.extend({
    userAddress: ZHash,
  });

export type EV5ImpersonatedAccountTxSubmitterProps = z.infer<
  typeof EV5ImpersonatedAccountTxSubmitterPropsSchema
>;

export type EvmIcaTxSubmitterProps = {
  type: TxSubmitterType.INTERCHAIN_ACCOUNT;
  chain: ChainName;
  owner: Address;
  destinationChain: ChainName;
  originInterchainAccountRouter?: Address;
  destinationInterchainAccountRouter?: Address;
  interchainSecurityModule?: Address;
  gasLimit?: string;
  refundAddress?: Address;
  internalSubmitter: EvmSubmitterMetadata;
};

// Builds the ICA submitter schema with a caller-supplied nested submitter schema,
// so the wrapper's field list lives here and is not re-declared by consumers that
// only need to widen the nested submitter (e.g. the CLI allowing its `file`
// submitter as `internalSubmitter`; see cli/src/submitters/types.ts). The nested
// schema is read through a thunk so a union declared later in module load order
// (e.g. EvmSubmitterMetadataSchema) can be referenced without a TDZ error.
export const buildEvmIcaTxSubmitterPropsSchema = <TInternalSubmitter>(
  getInternalSubmitterSchema: () => z.ZodType<TInternalSubmitter, unknown>,
) =>
  z.lazy(() =>
    z.object({
      type: z.literal(TxSubmitterType.INTERCHAIN_ACCOUNT),
      chain: ZChainName,
      owner: ZHash,
      destinationChain: ZChainName,
      originInterchainAccountRouter: ZHash.optional(),
      destinationInterchainAccountRouter: z
        .union([
          ZHash.refine((value) => value.startsWith('0x')),
          ZSealevelPublicKey,
        ])
        .optional(),
      interchainSecurityModule: ZHash.optional(),
      gasLimit: z.string().regex(/^\d+$/).optional(),
      refundAddress: ZHash.optional(),
      internalSubmitter: getInternalSubmitterSchema(),
    }),
  );

export const EvmIcaTxSubmitterPropsSchema: z.ZodType<EvmIcaTxSubmitterProps> =
  buildEvmIcaTxSubmitterPropsSchema<
    EvmIcaTxSubmitterProps['internalSubmitter']
  >(() => EvmSubmitterMetadataSchema);

export type EvmTimelockControllerSubmitterProps = {
  type: TxSubmitterType.TIMELOCK_CONTROLLER;
  chain: ChainName;
  timelockAddress: Address;
  salt?: string;
  delay?: bigint;
  predecessor?: string;
  proposerSubmitter: EvmSubmitterMetadata;
};

export const buildEvmTimelockControllerSubmitterPropsSchema = <
  TProposerSubmitter,
>(
  getProposerSubmitterSchema: () => z.ZodType<TProposerSubmitter, unknown>,
) =>
  z.lazy(() =>
    z.object({
      type: z.literal(TxSubmitterType.TIMELOCK_CONTROLLER),
      chain: ZChainName,
      timelockAddress: ZHash,
      salt: ZBytes32String.optional(),
      delay: ZBigNumberish.optional(),
      predecessor: ZBytes32String.optional(),
      proposerSubmitter: getProposerSubmitterSchema(),
    }),
  );

export const EvmTimelockControllerSubmitterPropsSchema: z.ZodType<EvmTimelockControllerSubmitterProps> =
  buildEvmTimelockControllerSubmitterPropsSchema<
    EvmTimelockControllerSubmitterProps['proposerSubmitter']
  >(() => EvmSubmitterMetadataSchema);

export type EvmAccessManagerSubmitterProps = {
  type: TxSubmitterType.ACCESS_MANAGER;
  chain: ChainName;
  accessManagerAddress: Address;
  caller?: Address;
  proposerSubmitter: EvmSubmitterMetadata;
};

export const buildEvmAccessManagerSubmitterPropsSchema = <TProposerSubmitter>(
  getProposerSubmitterSchema: () => z.ZodType<TProposerSubmitter, unknown>,
) =>
  z.lazy(() =>
    z.object({
      type: z.literal(TxSubmitterType.ACCESS_MANAGER),
      chain: ZChainName,
      accessManagerAddress: ZHash,
      caller: ZHash.optional(),
      proposerSubmitter: getProposerSubmitterSchema(),
    }),
  );

export const EvmAccessManagerSubmitterPropsSchema: z.ZodType<EvmAccessManagerSubmitterProps> =
  buildEvmAccessManagerSubmitterPropsSchema<
    EvmAccessManagerSubmitterProps['proposerSubmitter']
  >(() => EvmSubmitterMetadataSchema);

export const EvmSubmitterMetadataSchema = z.union([
  z.object({
    type: z.literal(TxSubmitterType.JSON_RPC),
    ...EV5JsonRpcTxSubmitterPropsSchema.shape,
  }),
  z.object({
    type: z.literal(TxSubmitterType.IMPERSONATED_ACCOUNT),
    ...EV5ImpersonatedAccountTxSubmitterPropsSchema.shape,
  }),
  z.object({
    type: z.literal(TxSubmitterType.GNOSIS_SAFE),
    ...EV5GnosisSafeTxSubmitterPropsSchema.shape,
  }),
  z.object({
    type: z.literal(TxSubmitterType.GNOSIS_TX_BUILDER),
    ...EV5GnosisSafeTxBuilderPropsSchema.shape,
  }),
  EvmIcaTxSubmitterPropsSchema,
  EvmTimelockControllerSubmitterPropsSchema,
  EvmAccessManagerSubmitterPropsSchema,
]);

export type EvmSubmitterMetadata = z.infer<typeof EvmSubmitterMetadataSchema>;
