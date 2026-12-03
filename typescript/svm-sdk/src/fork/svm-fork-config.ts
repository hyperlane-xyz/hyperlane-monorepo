import { z } from 'zod';

export const PrintableSvmTransactionSchema = z.object({
  annotation: z.string().optional(),
  instructions: z.array(z.unknown()).optional(),
  computeUnits: z.number().optional(),
  transaction_base58: z.string(),
  message_base58: z.string().optional(),
  waitForSlotAdvance: z.boolean().optional(),
});
export type SvmForkTransaction = z.infer<typeof PrintableSvmTransactionSchema>;

const SvmTransactionWithMetadataSchema = z
  .object({
    chain: z.string(),
    sender: z.string().optional(),
    annotation: z.string().optional(),
    transaction: PrintableSvmTransactionSchema,
  })
  .transform(({ annotation, transaction }): SvmForkTransaction => ({
    annotation,
    instructions: transaction.instructions,
    computeUnits: transaction.computeUnits,
    transaction_base58: transaction.transaction_base58,
    message_base58: transaction.message_base58,
    waitForSlotAdvance: transaction.waitForSlotAdvance,
  }));

/**
 * A fork-config transaction entry: either a bare printable transaction or a
 * transaction with its metadata, whose annotation is carried over.
 */
const SvmForkTransactionSchema = z.union([
  SvmTransactionWithMetadataSchema,
  PrintableSvmTransactionSchema,
]);

export const SvmRawForkConfigSchema = z.union([
  z.object({ transactions: z.array(SvmForkTransactionSchema) }),
  z.object({ path: z.string() }),
]);
export type SvmRawForkConfig = z.infer<typeof SvmRawForkConfigSchema>;

export interface SvmForkConfig {
  transactions: SvmForkTransaction[];
}

/**
 * Parses a per-chain SVM fork-config slice. A `path` reference loads the
 * `warp apply --submitter file` output via the injected file reader; inline
 * `transactions` are used directly. Each entry is either a printable
 * transaction or a printable transaction with its metadata.
 */
export function parseSvmForkConfig(
  raw: unknown,
  fileReader: <T>(path: string) => T,
): SvmForkConfig {
  const parsed = SvmRawForkConfigSchema.parse(raw);

  if ('path' in parsed) {
    const transactions = z
      .array(SvmForkTransactionSchema)
      .parse(fileReader(parsed.path));
    return { transactions };
  }

  return { transactions: parsed.transactions };
}
