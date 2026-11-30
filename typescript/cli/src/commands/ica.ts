import { readFile } from 'node:fs/promises';

import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import { z } from 'zod';
import {
  deriveSealevelInterchainAccount,
  encodeEvmToSealevelIcaCallRemote,
} from '@hyperlane-xyz/sdk';
import { assert, isAddressEvm } from '@hyperlane-xyz/utils';
import { type CommandModule } from 'yargs';

import { type CommandModuleWithWriteContext } from '../context/types.js';
import { runIcaDeploy } from '../deploy/ica.js';
import { log, logCommandHeader } from '../logger.js';

import {
  addressCommandOption,
  chainCommandOption,
  stringArrayOptionConfig,
} from './options.js';

/**
 * Parent command
 */
export const icaCommand: CommandModule = {
  command: 'ica',
  describe: 'Manage Interchain Accounts (ICAs)',
  builder: (yargs) =>
    yargs
      .command(deploy)
      .command(svmAddress)
      .command(svmCall)
      .version(false)
      .demandCommand(),
  handler: () => log('Command required'),
};

const svmIdentityOptions = {
  program: {
    type: 'string',
    demandOption: true,
    describe: 'Destination SVM ICA router program ID',
  },
  'origin-domain': {
    type: 'number',
    demandOption: true,
    describe: 'EVM origin Hyperlane domain',
  },
  owner: {
    type: 'string',
    demandOption: true,
    describe: 'EVM owner address that will send the call',
  },
  'origin-router': {
    type: 'string',
    demandOption: true,
    describe: 'EVM ICA router address',
  },
  salt: {
    type: 'string',
    describe: 'Optional bytes32 ICA salt',
  },
} satisfies Record<
  string,
  { type: 'string' | 'number'; demandOption?: boolean; describe: string }
>;

interface SvmIdentityArgs {
  program: string;
  'origin-domain': number;
  owner: string;
  'origin-router': string;
  salt?: string;
}

interface SvmCallArgs extends SvmIdentityArgs {
  'destination-domain': number;
  instructions: string;
}

function checkEvmIdentity(owner: string, originRouter: string): void {
  assert(isAddressEvm(owner), 'ICA owner must be an EVM address');
  assert(isAddressEvm(originRouter), 'Origin router must be an EVM address');
}

export const svmAddress: CommandModule<{}, SvmIdentityArgs> = {
  command: 'svm-address',
  describe: 'Derive an SVM ICA PDA for an EVM owner',
  builder: svmIdentityOptions,
  handler: (argv) => {
    checkEvmIdentity(argv.owner, argv['origin-router']);
    const ica = deriveSealevelInterchainAccount({
      programId: new PublicKey(argv.program),
      originDomain: argv['origin-domain'],
      owner: argv.owner,
      originRouter: argv['origin-router'],
      salt: argv.salt,
    });
    log(ica.toBase58());
  },
};

const instructionSchema = z.object({
  programId: z.string(),
  keys: z.array(
    z.object({
      pubkey: z.string(),
      isSigner: z.boolean(),
      isWritable: z.boolean(),
    }),
  ),
  data: z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/),
});

export const svmCall: CommandModule<{}, SvmCallArgs> = {
  command: 'svm-call',
  describe: 'Generate EVM ICA router calldata for SVM instructions',
  builder: {
    ...svmIdentityOptions,
    'destination-domain': {
      type: 'number',
      demandOption: true,
      describe: 'SVM destination Hyperlane domain',
    },
    instructions: {
      type: 'string',
      demandOption: true,
      describe: 'JSON file with SVM instructions (programId, keys, hex data)',
    },
  },
  handler: async (argv) => {
    const programId = new PublicKey(argv.program);
    const { salt, owner } = argv;
    const originRouter = argv['origin-router'];
    checkEvmIdentity(owner, originRouter);
    const ica = deriveSealevelInterchainAccount({
      programId,
      originDomain: argv['origin-domain'],
      owner,
      originRouter,
      salt,
    });
    const raw: unknown = JSON.parse(await readFile(argv.instructions, 'utf8'));
    const instructions = z
      .array(instructionSchema)
      .min(1)
      .parse(raw)
      .map(
        ({ programId, keys, data }) =>
          new TransactionInstruction({
            programId: new PublicKey(programId),
            keys: keys.map(({ pubkey, isSigner, isWritable }) => ({
              pubkey: new PublicKey(pubkey),
              isSigner,
              isWritable,
            })),
            data: Buffer.from(data.slice(2), 'hex'),
          }),
      );
    const calldata = encodeEvmToSealevelIcaCallRemote({
      destinationDomain: argv['destination-domain'],
      destinationRouter: programId,
      ica,
      instructions,
      salt,
    });
    log(
      JSON.stringify({ ica: ica.toBase58(), to: originRouter, data: calldata }),
    );
  },
};

/**
 * Deploys Interchain Accounts (ICAs) for a specified owner on destination chains.
 */
export const deploy: CommandModuleWithWriteContext<{
  origin: string;
  chains: string[];
  owner: string;
}> = {
  command: 'deploy',
  describe:
    'Deploy Interchain Accounts (ICAs) on destination chains for a specified owner on the origin chain',
  builder: {
    origin: {
      ...chainCommandOption,
      description:
        'The origin chain where the owner address lives. Ethereum is used by default',
      default: 'ethereum',
    },
    chains: {
      ...stringArrayOptionConfig({
        description: 'List of chains for ICA deployment',
        demandOption: true,
      }),
    },
    owner: {
      ...addressCommandOption(
        'The address of the ICA owner on the origin chain',
      ),
      demandOption: true,
    },
  },
  handler: async ({ context, origin, chains, owner }) => {
    logCommandHeader('Hyperlane ICA Deploy');

    await runIcaDeploy({
      context,
      origin,
      chains,
      owner,
    });

    process.exit(0);
  },
};
