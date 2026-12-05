import { z } from 'zod';

import {
  TxSubmitterType,
  ZChainName,
  buildChainSubmissionStrategySchemas,
} from '@hyperlane-xyz/sdk';
import { isNullish } from '@hyperlane-xyz/utils';

export const CustomTxSubmitterType = {
  ...TxSubmitterType,
  FILE: 'file',
} as const;

export const FileTxSubmitterPropsSchema = z.object({
  filepath: z.string(),
  chain: ZChainName,
});

const FileSubmitterMetadataSchema = z.object({
  type: z.literal(CustomTxSubmitterType.FILE),
  ...FileTxSubmitterPropsSchema.shape,
});

// The sdk submitters plus the CLI-only `file` submitter, which the CLI
// registers a factory for at runtime (see deploy/warp.ts). It is accepted
// wherever an sdk submitter is, including as the child of another submitter.
const extendedStrategySchemas = buildChainSubmissionStrategySchemas([
  FileSubmitterMetadataSchema,
]);

/** The submitters that can be the child of another submitter. */
export type ExtendedNestedSubmitterMetadata = z.infer<
  typeof extendedStrategySchemas.nested
>;

export const ExtendedSubmissionStrategySchema =
  extendedStrategySchemas.submissionStrategy;

export type ExtendedSubmissionStrategy = z.infer<
  typeof ExtendedSubmissionStrategySchema
>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    !isNullish(value) && typeof value === 'object' && !Array.isArray(value)
  );
}

export const ExtendedChainSubmissionStrategySchema =
  extendedStrategySchemas.chainSubmissionStrategy;

export type ExtendedChainSubmissionStrategy = z.infer<
  typeof ExtendedChainSubmissionStrategySchema
>;

export type FileTxSubmitterProps = z.infer<typeof FileTxSubmitterPropsSchema>;
