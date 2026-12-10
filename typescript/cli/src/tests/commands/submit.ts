import { type ProcessPromise, $ } from 'zx';

import { localTestRunCmdPrefix } from './helpers.js';

export function hyperlaneSubmit({
  transactions,
  registry,
  privateKey,
  hypKey,
  strategy,
  receipts,
  keyArgs,
}: {
  transactions: string;
  registry: string;
  privateKey?: string;
  hypKey?: string;
  strategy?: string;
  receipts?: string;
  /** Protocol key flags, e.g. ['--key.sealevel', key]. */
  keyArgs?: string[];
}): ProcessPromise {
  return $`${
    hypKey ? ['HYP_KEY=' + hypKey] : []
  } ${localTestRunCmdPrefix()} hyperlane submit \
        --registry ${registry} \
        --transactions ${transactions} \
        ${privateKey ? ['--key', privateKey] : []} \
        ${keyArgs ?? []} \
        ${strategy ? ['--strategy', strategy] : []} \
        ${receipts ? ['--receipts', receipts] : []} \
        --verbosity debug \
        --yes`;
}
