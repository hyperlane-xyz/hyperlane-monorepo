import { z } from 'zod';

import { Address, isAddress, isNullish } from '@hyperlane-xyz/utils';

import {
  ZBigNumberish,
  ZBytes32String,
  ZChainName,
  ZHash,
} from '../../../../metadata/customZodTypes.js';
import { ChainName } from '../../../../types.js';
import { isCompliant } from '../../../../utils/schemas.js';
import { TxSubmitterType } from '../TxSubmitterTypes.js';
import {
  ZHttpSignerUrl,
  ZJsonRpcPrivateKey,
  bothSignerSettingsMessage,
} from '../httpSignerUrl.js';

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
  privateKey: ZJsonRpcPrivateKey.optional(),
  /** An HTTP signer URL to sign with instead of a privateKey. */
  signerUrl: ZHttpSignerUrl.optional(),
  extraParams: z.record(z.string(), z.string()).optional(),
});

export type EV5JsonRpcTxSubmitterProps = z.infer<
  typeof EV5JsonRpcTxSubmitterPropsSchema
>;

export const isJsonRpcSubmitterConfig = isCompliant(
  EV5JsonRpcTxSubmitterPropsSchema,
);

export const EV5ImpersonatedAccountTxSubmitterPropsSchema =
  EV5JsonRpcTxSubmitterPropsSchema.omit({ signerUrl: true }).extend({
    userAddress: ZHash,
  });

export type EV5ImpersonatedAccountTxSubmitterProps = z.infer<
  typeof EV5ImpersonatedAccountTxSubmitterPropsSchema
>;

const EvmJsonRpcSubmitterMetadataSchema = z
  .object({
    type: z.literal(TxSubmitterType.JSON_RPC),
    ...EV5JsonRpcTxSubmitterPropsSchema.shape,
  })
  .superRefine(({ chain, privateKey, signerUrl }, ctx) => {
    if (!isNullish(privateKey) && !isNullish(signerUrl)) {
      ctx.addIssue({
        code: 'custom',
        message: bothSignerSettingsMessage(chain),
        path: ['signerUrl'],
      });
    }
  });

const EvmImpersonatedAccountSubmitterMetadataSchema = z.object({
  type: z.literal(TxSubmitterType.IMPERSONATED_ACCOUNT),
  ...EV5ImpersonatedAccountTxSubmitterPropsSchema.shape,
});

const EvmGnosisSafeSubmitterMetadataSchema = z.object({
  type: z.literal(TxSubmitterType.GNOSIS_SAFE),
  ...EV5GnosisSafeTxSubmitterPropsSchema.shape,
});

const EvmGnosisSafeTxBuilderSubmitterMetadataSchema = z.object({
  type: z.literal(TxSubmitterType.GNOSIS_TX_BUILDER),
  ...EV5GnosisSafeTxBuilderPropsSchema.shape,
});

type EvmLeafSubmitterMetadata =
  | z.infer<typeof EvmJsonRpcSubmitterMetadataSchema>
  | z.infer<typeof EvmImpersonatedAccountSubmitterMetadataSchema>
  | z.infer<typeof EvmGnosisSafeSubmitterMetadataSchema>
  | z.infer<typeof EvmGnosisSafeTxBuilderSubmitterMetadataSchema>;

export interface EvmIcaTxSubmitterProps<TChild = EvmNestedSubmitterMetadata> {
  type: TxSubmitterType.INTERCHAIN_ACCOUNT;
  chain: ChainName;
  owner: Address;
  destinationChain: ChainName;
  originInterchainAccountRouter?: Address;
  destinationInterchainAccountRouter?: Address;
  interchainSecurityModule?: Address;
  refundAddress?: Address;
  internalSubmitter: TChild;
}

export interface EvmTimelockControllerSubmitterProps<
  TChild = EvmNestedSubmitterMetadata,
> {
  type: TxSubmitterType.TIMELOCK_CONTROLLER;
  chain: ChainName;
  timelockAddress: Address;
  salt?: string;
  delay?: bigint;
  predecessor?: string;
  proposerSubmitter: TChild;
}

export interface EvmAccessManagerSubmitterProps<
  TChild = EvmNestedSubmitterMetadata,
> {
  type: TxSubmitterType.ACCESS_MANAGER;
  chain: ChainName;
  accessManagerAddress: Address;
  caller?: Address;
  proposerSubmitter: TChild;
}

export interface RoutingSenderSubmitterProps<
  TChild = EvmNestedSubmitterMetadata,
> {
  type: TxSubmitterType.ROUTING_SENDER;
  chain: ChainName;
  submitters: Record<Address, TChild>;
  fallbackSubmitter: TChild;
}

/**
 * The submitters that can be the child of another submitter: every submitter
 * but routingSender, plus the extra leaf submitters `TExtra`.
 */
export type EvmNestedSubmitterMetadata<TExtra = never> =
  | EvmLeafSubmitterMetadata
  | TExtra
  | EvmIcaTxSubmitterProps<EvmNestedSubmitterMetadata<TExtra>>
  | EvmTimelockControllerSubmitterProps<EvmNestedSubmitterMetadata<TExtra>>
  | EvmAccessManagerSubmitterProps<EvmNestedSubmitterMetadata<TExtra>>;

/** Every submitter, including the routingSender that can only be top-level. */
export type EvmSubmitterMetadata<TExtra = never> =
  | EvmNestedSubmitterMetadata<TExtra>
  | RoutingSenderSubmitterProps<EvmNestedSubmitterMetadata<TExtra>>;

/** A leaf submitter schema added by a consumer, such as the CLI `file` one. */
export type ExtraLeafSubmitterSchema = z.ZodObject<{
  type: z.ZodLiteral<string>;
}>;

// Resolves to never, so the call does not compile, when an extra leaf
// submitter reuses the type of an sdk submitter.
export type ExtraLeafSubmitterTypeGuard<
  TExtras extends ExtraLeafSubmitterSchema[],
> =
  Extract<z.infer<TExtras[number]>['type'], `${TxSubmitterType}`> extends never
    ? unknown
    : never;

// Keys are the senders of the routed transactions, in the address format of
// the chain's protocol. YAML parses an unquoted 0x key as a number, so such
// keys only survive when quoted.
const RoutingSenderKeySchema = z.string().refine((key) => isAddress(key), {
  message: 'routingSender submitter keys must be addresses (quote 0x keys)',
});

const NESTED_ROUTING_SENDER_MESSAGE =
  'routingSender submitter must be the top-level submitter';

/**
 * Builds the submitter metadata schemas from the sdk submitters and extra leaf
 * submitters (e.g. the CLI `file` submitter). The child submitters of the
 * interchain account, timelock, AccessManager and routingSender submitters
 * accept every submitter but routingSender, which is only accepted top-level.
 */
export function buildSubmitterMetadataSchemas<
  const TExtras extends ExtraLeafSubmitterSchema[] = [],
>(extraLeafSchemas: TExtras & ExtraLeafSubmitterTypeGuard<TExtras>) {
  type TExtra = z.infer<TExtras[number]>;
  const extras: TExtras = extraLeafSchemas;

  const interchainAccount = z.object({
    type: z.literal(TxSubmitterType.INTERCHAIN_ACCOUNT),
    chain: ZChainName,
    owner: ZHash,
    destinationChain: ZChainName,
    originInterchainAccountRouter: ZHash.optional(),
    destinationInterchainAccountRouter: ZHash.optional(),
    interchainSecurityModule: ZHash.optional(),
    refundAddress: ZHash.optional(),
    internalSubmitter: z.lazy(() => nested),
  });
  const timelockController = z.object({
    type: z.literal(TxSubmitterType.TIMELOCK_CONTROLLER),
    chain: ZChainName,
    timelockAddress: ZHash,
    salt: ZBytes32String.optional(),
    delay: ZBigNumberish.optional(),
    predecessor: ZBytes32String.optional(),
    proposerSubmitter: z.lazy(() => nested),
  });
  const accessManager = z.object({
    type: z.literal(TxSubmitterType.ACCESS_MANAGER),
    chain: ZChainName,
    accessManagerAddress: ZHash,
    caller: ZHash.optional(),
    proposerSubmitter: z.lazy(() => nested),
  });
  const nested: z.ZodType<EvmNestedSubmitterMetadata<TExtra>> =
    z.discriminatedUnion(
      'type',
      [
        EvmJsonRpcSubmitterMetadataSchema,
        EvmImpersonatedAccountSubmitterMetadataSchema,
        EvmGnosisSafeSubmitterMetadataSchema,
        EvmGnosisSafeTxBuilderSubmitterMetadataSchema,
        ...extras,
        interchainAccount,
        timelockController,
        accessManager,
      ],
      {
        error: (issue) =>
          issue.code === 'invalid_union' &&
          typeof issue.input === 'object' &&
          issue.input !== null &&
          'type' in issue.input &&
          issue.input.type === TxSubmitterType.ROUTING_SENDER
            ? NESTED_ROUTING_SENDER_MESSAGE
            : undefined,
      },
    );
  const routingSender = z.object({
    type: z.literal(TxSubmitterType.ROUTING_SENDER),
    chain: ZChainName,
    submitters: z.record(
      RoutingSenderKeySchema,
      z.lazy(() => nested),
    ),
    fallbackSubmitter: z.lazy(() => nested),
  });
  const topLevel: z.ZodType<EvmSubmitterMetadata<TExtra>> =
    z.discriminatedUnion('type', [
      EvmJsonRpcSubmitterMetadataSchema,
      EvmImpersonatedAccountSubmitterMetadataSchema,
      EvmGnosisSafeSubmitterMetadataSchema,
      EvmGnosisSafeTxBuilderSubmitterMetadataSchema,
      ...extras,
      interchainAccount,
      timelockController,
      accessManager,
      routingSender,
    ]);

  return {
    nested,
    topLevel,
    interchainAccount,
    timelockController,
    accessManager,
    routingSender,
  };
}

const evmSubmitterMetadataSchemas = buildSubmitterMetadataSchemas([]);

export const EvmIcaTxSubmitterPropsSchema =
  evmSubmitterMetadataSchemas.interchainAccount;

export const EvmTimelockControllerSubmitterPropsSchema =
  evmSubmitterMetadataSchemas.timelockController;

export const EvmAccessManagerSubmitterPropsSchema =
  evmSubmitterMetadataSchemas.accessManager;

export const RoutingSenderSubmitterPropsSchema =
  evmSubmitterMetadataSchemas.routingSender;

export const EvmNestedSubmitterMetadataSchema =
  evmSubmitterMetadataSchemas.nested;

export const EvmSubmitterMetadataSchema = evmSubmitterMetadataSchemas.topLevel;
