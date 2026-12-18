import {
  ChainMetadataManager,
  type CompositeIsmConfig,
  CompositeIsmConfigSchema,
  IsmType,
} from '@hyperlane-xyz/sdk';
import { readJson } from '@hyperlane-xyz/utils/fs';

import { Contexts } from '../../config/contexts.js';
import { multisigIsms } from '../../config/multisigIsm.js';
import { getChainMetadata, getChains } from '../../config/registry.js';
import {
  getDefaultIsmType,
  LEGACY_MULTISIG_MAX_THRESHOLD,
  getMultisigRoutingNode,
  ismConfigPath,
  SvmIsmType,
} from '../../src/utils/svm-ism.js';
import { loadCoreProgramIds } from '../../src/utils/sealevel.js';
import { writeAndFormatJsonAtPath } from '../../src/utils/utils.js';
import { getArgs, withWrite } from '../agent-utils.js';

// This script exists to print the default multisig ISM validator sets for a given environment
// so they can easily be copied into the Sealevel tooling. :'(

async function main() {
  const {
    environment,
    local,
    context = Contexts.Hyperlane,
    write,
    type: requestedType,
  } = await withWrite(getArgs())
    .option('type', {
      choices: Object.values(SvmIsmType),
      describe:
        'Override the ISM type detected from the configured default_ism',
    })
    .describe('context', 'write multisig ISM config to context')
    .choices('context', [Contexts.Hyperlane, Contexts.ReleaseCandidate])
    .alias('x', 'context')
    .describe('local', 'local chain')
    .choices('local', getChains())
    .demandOption('local').argv;

  const type =
    requestedType ??
    (await getDefaultIsmType(
      new ChainMetadataManager(getChainMetadata()),
      local,
      loadCoreProgramIds(environment, local).default_ism,
    ));

  const config = multisigIsms(
    environment,
    local,
    IsmType.MESSAGE_ID_MULTISIG,
    // generate for hyperlane context by default
    Contexts.Hyperlane,
  );

  // Cap legacy multisig thresholds to 4 due to the Sealevel transaction size limit.
  // Any higher than 4 at the moment will cause warp route synthetic deliveries to fail.
  // Example message Solana -> Eclipse that mints a synthetic:
  // https://explorer.eclipse.xyz/tx/3wcMvqZZjQon9o8nD49e3ci16AUJopZRLAfsAfs16ZrxgoNLoboNvrbV1hQHbnN3KXrWSqHmKnmM28mUvh5Un5Hd/inspect.
  // At the time, the Solana threshold was 3. Taking the max tx size of 1232 and the tx's size 1121,
  // we can find the number of additional signatures to be: floor((1232 - 1121)/65) = floor(1.707) = 1.
  // So the total number of signatures is 3 + 1 = 4.

  for (const chain of Object.keys(config)) {
    // `multisigIsms` already restricts origins to the environment's supported
    // chain list. Registry availability must not remove a still-supported,
    // potentially still-enrolled origin from the generated on-chain config.
    // exclude eden because that's eden<>celestia only
    if (chain === 'eden') {
      delete config[chain];
      continue;
    }

    if (
      type === SvmIsmType.Multisig &&
      config[chain].threshold > LEGACY_MULTISIG_MAX_THRESHOLD
    ) {
      console.warn(
        `Threshold for ${chain} is ${config[chain].threshold}. Capping to ${LEGACY_MULTISIG_MAX_THRESHOLD}.`,
      );
      config[chain].threshold = LEGACY_MULTISIG_MAX_THRESHOLD;
    }
  }

  const filepath = ismConfigPath(environment, local, type, context);
  let output: typeof config | CompositeIsmConfig = config;
  if (type === SvmIsmType.Composite) {
    const composite = CompositeIsmConfigSchema.parse(readJson(filepath));
    // Adding or removing origins requires an explicit policy change.
    const { domains } = getMultisigRoutingNode(composite.root);
    for (const [origin, node] of Object.entries(domains)) {
      const update = config[origin];
      if (!update) continue;
      node.threshold = update.threshold;
      node.validators = update.validators;
    }
    output = CompositeIsmConfigSchema.parse(composite);
  }

  if (write) {
    console.log(`Writing config to ${filepath}`);
    await writeAndFormatJsonAtPath(filepath, output);
  } else {
    console.log(JSON.stringify(output, null, 2));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
