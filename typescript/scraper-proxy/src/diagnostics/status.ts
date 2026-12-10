import { z } from 'zod';

import { Phase, VerificationOutcome, type RelayerProgress } from './types.js';

export const activityRow = z.object({
  id: z.string().regex(/^\d+$/),
  message_id: z.string(),
  relayer: z.string(),
  origin: z.coerce.number(),
  destination: z.coerce.number(),
  observed_at: z.string(),
  received_at: z.string(),
  version: z.number(),
  activity: z.record(z.string(), z.unknown()),
});
export type ActivityRow = z.infer<typeof activityRow>;

const ism = z.string();
const count = z.number().int().nonnegative();
const verificationOutcome = z.enum(VerificationOutcome);
const snapshotModule = z.looseObject({
  node_id: z.string(),
  ism,
  module_type: z.string().nullish(),
  validators: z.array(z.string()).nullish(),
  threshold: count.nullish(),
  children: z.array(z.object({ node_id: z.string(), ism })).optional(),
  selected_children: z.array(z.string()).optional(),
  verified: count.nullish(),
  verification: z
    .string()
    .nullish()
    .transform((value) =>
      value == null
        ? value
        : (verificationOutcome.safeParse(value).data ??
          VerificationOutcome.Unknown),
    ),
  metadata_error: z.string().nullish(),
  signatures: z
    .object({
      collection_id: z.string().nullish(),
      index: count.nullish(),
      root: z.string().nullish(),
      collected: count.nullish(),
      signers: z
        .array(
          z.object({
            validator: z.string(),
            location: z.string().nullish(),
          }),
        )
        .optional(),
      threshold: count,
      unavailable: z.array(
        z.object({ validator: z.string(), reason: z.string() }),
      ),
    })
    .nullish(),
  reorg_checks: z
    .array(
      z.object({
        validator: z.string(),
        states: z.array(z.string()),
      }),
    )
    .optional(),
  offchain_read: z
    .object({
      state: z.string(),
      observed_at_millis: count.nullish(),
      attempt: count.nullish(),
      endpoint: count.nullable(),
      http_status: count.nullable(),
      hostname: z.string().nullish(),
      url_template: z.string().nullish(),
      result: z.object({ bytes: count, keccak256: z.string() }).nullish(),
    })
    .nullish(),
});
const snapshotState = z.looseObject({
  phase: z.enum(Phase),
  tree_root: z.string().nullable(),
  modules: z.array(snapshotModule),
  failure: z.object({ stage: z.string(), reason: z.string() }).nullish(),
  retry: z
    .object({
      reason: z.string(),
      count,
      next_attempt_at_millis: count.nullable(),
    })
    .nullish(),
});
const event = z.discriminatedUnion('type', [
  z.object({ type: z.literal('snapshot'), state: snapshotState }),
  z.object({
    type: z.literal('snapshot_update'),
    state: snapshotState.extend({ removed_modules: z.array(z.string()) }),
  }),
]);

/** Last observed diagnostics, never authoritative on-chain delivery state.
 * Rows are ordered by insertion ID; each relayer is isolated.
 */
export function reduceStatus(rows: ActivityRow[]): RelayerProgress[] {
  const relayers = new Map<string, RelayerProgress>();
  const anchors = new Map<string, z.infer<typeof snapshotState>>();
  for (const row of rows) {
    const state = relayers.get(row.relayer) ?? {
      relayer: row.relayer,
      phase: Phase.Unknown,
      observed_at: row.observed_at,
      modules: [],
    };
    relayers.set(row.relayer, state);
    const parsed =
      row.version === 1 ? event.safeParse(row.activity) : undefined;
    // Legacy per-event rows (#9969) and unknown versions are not reduced, and
    // don't move the observation time of snapshot-derived progress.
    if (!parsed?.success) {
      if (!anchors.has(row.relayer)) state.observed_at = row.observed_at;
      continue;
    }
    state.observed_at = row.observed_at;
    const value = parsed.data;
    if (value.type === 'snapshot') anchors.set(row.relayer, value.state);
    const anchor = anchors.get(row.relayer);
    // A cumulative update cannot describe nodes omitted from a missing anchor.
    if (!anchor) continue;
    const modules = new Map(
      anchor.modules.map((module) => [module.node_id, module]),
    );
    if (value.type === 'snapshot_update') {
      for (const id of value.state.removed_modules) modules.delete(id);
      for (const module of value.state.modules)
        modules.set(module.node_id, module);
    }
    relayers.set(row.relayer, {
      ...value.state,
      relayer: row.relayer,
      observed_at: row.observed_at,
      modules: [...modules.values()].map((module) => ({
        ...module,
        observed_at: row.observed_at,
        modules: module.children?.map((child) => child.ism),
        signatures: module.signatures && {
          ...module.signatures,
          collection_id: module.signatures.collection_id ?? null,
        },
        offchain_read: module.offchain_read && {
          ...module.offchain_read,
          attempt: module.offchain_read.attempt ?? null,
        },
      })),
    });
  }
  return [...relayers.values()];
}
