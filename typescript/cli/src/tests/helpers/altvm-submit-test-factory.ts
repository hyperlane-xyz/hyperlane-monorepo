import { type Connection, PublicKey } from '@solana/web3.js';
import { expect } from 'chai';
import { existsSync, readdirSync, rmSync } from 'fs';

import {
  type DerivedWarpRouteDeployConfig,
  type WarpRouteDeployConfig,
  eqSenderAddress,
} from '@hyperlane-xyz/sdk';
import { type ProtocolType, assert } from '@hyperlane-xyz/utils';

import {
  CustomTxSubmitterType,
  type ExtendedChainSubmissionStrategy,
} from '../../submitters/types.js';
import { readYamlOrJson, writeYamlOrJson } from '../../utils/files.js';
import { hyperlaneSubmit } from '../commands/submit.js';
import { type HyperlaneE2EWarpTestCommands } from '../commands/warp.js';
import {
  REGISTRY_PATH,
  TEMP_PATH,
  WARP_READ_OUTPUT_PATH,
} from '../constants.js';

interface AltVmSubmitTestConfig {
  protocol: ProtocolType;
  chainName: string;
  privateKey: string;
  /** The owner of the route, who sends its updates. */
  deployer: string;
  /** The owner the exported update transfers the route to. */
  newOwner: string;
  warpRouteId: string;
  warpDeployPath: string;
  /** The route, owned by `deployer`; built after the core is deployed. */
  warpConfig: () => WarpRouteDeployConfig;
  /** Called before each deployment, e.g. to pick fresh program names. */
  beforeDeploy?: () => void;
  registryPath?: string;
}

/**
 * Tests that `hyperlane submit` sends, with the chain key, the transactions
 * `warp apply` exported to a file with a `file` submitter.
 */
export function createAltVmSubmitTests(
  config: AltVmSubmitTestConfig,
  warpCommands: HyperlaneE2EWarpTestCommands,
): void {
  const { protocol, chainName } = config;
  const transactionsPath = `${TEMP_PATH}/${protocol}-submit-transactions.json`;
  const strategyPath = `${TEMP_PATH}/${protocol}-submit-file-strategy.yaml`;
  const receiptsDir = `${TEMP_PATH}/${protocol}-submit-receipts`;

  async function readOwner(): Promise<string> {
    const res = await warpCommands
      .readRaw({
        warpRouteId: config.warpRouteId,
        outputPath: WARP_READ_OUTPUT_PATH,
      })
      .nothrow();
    expect(res.exitCode).to.equal(0);
    const read: DerivedWarpRouteDeployConfig = readYamlOrJson(
      WARP_READ_OUTPUT_PATH,
    );
    return read[chainName].owner;
  }

  it('sends the transactions warp apply exported to a file with the chain key', async () => {
    for (const path of [transactionsPath, strategyPath, receiptsDir]) {
      rmSync(path, { recursive: true, force: true });
    }
    const warpConfig = config.warpConfig();
    writeYamlOrJson(config.warpDeployPath, warpConfig);
    config.beforeDeploy?.();
    const deployed = await warpCommands
      .deployRaw({
        warpRouteId: config.warpRouteId,
        privateKey: config.privateKey,
        skipConfirmationPrompts: true,
      })
      .nothrow();
    expect(deployed.exitCode).to.equal(0);

    warpConfig[chainName].owner = config.newOwner;
    writeYamlOrJson(config.warpDeployPath, warpConfig);
    const strategy: ExtendedChainSubmissionStrategy = {
      [chainName]: {
        submitter: {
          type: CustomTxSubmitterType.FILE,
          chain: chainName,
          filepath: transactionsPath,
        },
      },
    };
    writeYamlOrJson(strategyPath, strategy);
    const exported = await warpCommands
      .applyRaw({
        warpRouteId: config.warpRouteId,
        privateKey: config.privateKey,
        strategyUrl: strategyPath,
        skipConfirmationPrompts: true,
      })
      .nothrow();
    expect(exported.exitCode).to.equal(0);
    expect(existsSync(transactionsPath)).to.equal(true);
    const senders = readYamlOrJson<Array<{ sender?: string }>>(
      transactionsPath,
    ).map(({ sender }) => sender);
    expect(senders).to.not.be.empty;
    for (const sender of senders) {
      expect(
        sender !== undefined &&
          eqSenderAddress(protocol, sender, config.deployer),
      ).to.equal(true);
    }
    expect(
      eqSenderAddress(protocol, await readOwner(), config.deployer),
    ).to.equal(true);

    const res = await hyperlaneSubmit({
      registry: config.registryPath ?? REGISTRY_PATH,
      transactions: transactionsPath,
      receipts: receiptsDir,
      keyArgs: [`--key.${protocol}`, config.privateKey],
    }).nothrow();

    expect(res.exitCode).to.equal(0);
    expect(
      eqSenderAddress(protocol, await readOwner(), config.newOwner),
    ).to.equal(true);
    expect(
      readdirSync(receiptsDir).map((file) =>
        file.replace(/-\d+-receipts\.json$/, ''),
      ),
    ).to.deep.equal([`${chainName}-jsonRPC`]);
  });
}

interface AltVmSubmitRejectionCase {
  name: string;
  /** A transaction the chain's signer refuses before broadcasting it. */
  transaction: unknown;
  /** The reason the signer refuses it. */
  error: string;
}

/**
 * Tests that `hyperlane submit` fails on a file entry whose transaction the
 * chain's signer refuses before broadcasting it, and, when `senderState` is
 * given, that the sender sent nothing.
 */
export function createAltVmSubmitRejectionTests(
  config: {
    protocol: ProtocolType;
    chainName: string;
    privateKey: string;
    sender: string;
    registryPath?: string;
    /**
     * A value that changes when the sender sends a transaction, such as its
     * account sequence or nonce. When given, each test checks it is unchanged.
     */
    senderState?: () => Promise<unknown>;
  },
  cases: AltVmSubmitRejectionCase[],
): void {
  const { protocol, chainName, senderState } = config;
  const transactionsPath = `${TEMP_PATH}/${protocol}-submit-rejected.json`;

  for (const c of cases) {
    const title = senderState
      ? `fails on ${c.name} without sending it`
      : `fails on ${c.name}`;
    it(title, async () => {
      writeYamlOrJson(
        transactionsPath,
        [
          {
            chain: chainName,
            sender: config.sender,
            transaction: c.transaction,
          },
        ],
        'json',
      );

      const stateBefore = await senderState?.();

      const res = await hyperlaneSubmit({
        registry: config.registryPath ?? REGISTRY_PATH,
        transactions: transactionsPath,
        keyArgs: [`--key.${protocol}`, config.privateKey],
      }).nothrow();

      expect(res.exitCode).to.not.equal(0);
      expect(res.text()).to.include(
        `Failed to submit 1 transaction(s) on ${chainName}`,
      );
      expect(res.text()).to.include(c.error);
      if (senderState) {
        expect(await senderState()).to.deep.equal(stateBefore);
      }
    });
  }
}

/** The latest transaction signature of each account, if any. */
export async function latestSignatures(
  connection: Connection,
  accounts: readonly string[],
): Promise<Array<string | undefined>> {
  return Promise.all(
    accounts.map(async (account) => {
      const [latest] = await connection.getSignaturesForAddress(
        new PublicKey(account),
        { limit: 1 },
      );
      return latest?.signature;
    }),
  );
}

/**
 * The programs of the transactions `account` took part in since the
 * signature `until`, asserting it paid for each of them.
 */
export async function paidTransactions(
  connection: Connection,
  account: string,
  until: string | undefined,
): Promise<Array<{ programs: string[] }>> {
  const signatures = await connection.getSignaturesForAddress(
    new PublicKey(account),
    { until },
  );
  const transactions: Array<{ feePayer: string; programs: string[] }> = [];
  for (const { signature } of signatures) {
    const response = await connection.getTransaction(signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0,
    });
    assert(response, `Expected transaction ${signature} to be confirmed`);
    const accountKeys = response.transaction.message.getAccountKeys({
      accountKeysFromLookups: response.meta?.loadedAddresses,
    });
    const feePayer = accountKeys.get(0);
    assert(feePayer, `Expected transaction ${signature} to have a fee payer`);
    transactions.push({
      feePayer: feePayer.toBase58(),
      programs: response.transaction.message.compiledInstructions.map(
        ({ programIdIndex }) => {
          const program = accountKeys.get(programIdIndex);
          assert(program, `Expected the programs of ${signature}`);
          return program.toBase58();
        },
      ),
    });
  }
  for (const { feePayer } of transactions) {
    expect(feePayer).to.equal(account);
  }
  return transactions.map(({ programs }) => ({ programs }));
}

/** Asserts that none of `secrets` appears in a command's output. */
export function expectNoSecrets(
  output: string,
  secrets: readonly string[],
): void {
  for (const secret of secrets) {
    expect(output.includes(secret)).to.equal(false);
  }
}
