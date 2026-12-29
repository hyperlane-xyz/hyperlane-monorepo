import {
  AccountRole,
  type Address,
  type Instruction as SealevelInstruction,
  address,
  createKeyPairSignerFromPrivateKeyBytes,
  getBase58Encoder,
} from '@solana/kit';
import { Connection, PublicKey } from '@solana/web3.js';
import { expect } from 'chai';
import { existsSync, rmSync } from 'fs';

import { type HttpServer } from '@hyperlane-xyz/http-registry-server';
import {
  type ChainAddresses,
  createWarpRouteConfigId,
} from '@hyperlane-xyz/registry';
import { ArtifactState } from '@hyperlane-xyz/provider-sdk/artifact';
import {
  SealevelAddressLookupTableWriter,
  SealevelSigner,
  createRpc,
} from '@hyperlane-xyz/sealevel-sdk';
import { airdropSol } from '@hyperlane-xyz/sealevel-sdk/testing';
import {
  TokenFeeType,
  TokenType,
  TxSubmitterType,
  type WarpRouteDeployConfig,
} from '@hyperlane-xyz/sdk';
import {
  ProtocolType,
  assert,
  fromHexString,
  pollAsync,
} from '@hyperlane-xyz/utils';

import {
  CustomTxSubmitterType,
  type ExtendedChainSubmissionStrategy,
  type ExtendedNestedSubmitterMetadata,
} from '../../../submitters/types.js';
import { readYamlOrJson, writeYamlOrJson } from '../../../utils/files.js';
import { HyperlaneE2ECoreTestCommands } from '../../commands/core.js';
import { hyperlaneSubmit } from '../../commands/submit.js';
import { syncWarpDeployConfigToRegistry } from '../../commands/warp-config-sync.js';
import { HyperlaneE2EWarpTestCommands } from '../../commands/warp.js';
import {
  BURN_ADDRESS_BY_PROTOCOL,
  CORE_ADDRESSES_PATH_BY_PROTOCOL,
  CORE_CONFIG_PATH_BY_PROTOCOL,
  CORE_READ_CONFIG_PATH_BY_PROTOCOL,
  HYP_DEPLOYER_ADDRESS_BY_PROTOCOL,
  HYP_KEY_BY_PROTOCOL,
  REGISTRY_PATH,
  TEMP_PATH,
  TEST_CHAIN_METADATA_BY_PROTOCOL,
  getWarpCoreConfigPath,
  getWarpDeployConfigPath,
  getWarpId,
} from '../../constants.js';
import {
  LocalKitSignerBackend,
  startSignerServer,
} from '../../helpers/http-signer-backends.js';
import {
  createAltVmSubmitTests,
  expectNoSecrets,
  latestSignatures,
  paidTransactions,
} from '../../helpers/altvm-submit-test-factory.js';

const CHAIN_METADATA = TEST_CHAIN_METADATA_BY_PROTOCOL.sealevel.CHAIN_NAME_1;
const CHAIN_NAME = CHAIN_METADATA.name;
const SVM_KEY = HYP_KEY_BY_PROTOCOL.sealevel;
const DEPLOYER = HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.sealevel;
// Deterministic test-only seeds, neither of them the deployer's.
const TOKEN_OWNER_KEY =
  '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba';
const FEE_OWNER_KEY =
  '0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e';
const SIGNER_TOKEN = 'cd'.repeat(32);
const REMOTE_CHAIN_NAME = 'anvil1';
const REMOTE_ROUTER =
  '0x1111111111111111111111111111111111111111111111111111111111111111';
const NEW_BENEFICIARY = BURN_ADDRESS_BY_PROTOCOL[ProtocolType.Sealevel];

const WARP_DEPLOY_PATH = `${TEMP_PATH}/svm-submit-deploy.yaml`;
const FILE_STRATEGY_PATH = `${TEMP_PATH}/svm-submit-file-strategy.yaml`;
const SUBMIT_STRATEGY_PATH = `${TEMP_PATH}/svm-submit-strategy.yaml`;
const TRANSACTIONS_PATH = `${TEMP_PATH}/svm-submit-transactions.json`;
const FALLBACK_OUTPUT_PATH = `${TEMP_PATH}/svm-submit-fallback.json`;
const RECEIPTS_DIR = `${TEMP_PATH}/svm-submit-receipts`;

describe('hyperlane submit (Sealevel E2E tests)', function () {
  this.timeout(600_000);

  const warpCommands = new HyperlaneE2EWarpTestCommands(
    ProtocolType.Sealevel,
    REGISTRY_PATH,
    `${TEMP_PATH}/svm-submit-read.yaml`,
  );
  const connection = new Connection(CHAIN_METADATA.rpcUrl, 'confirmed');
  const rpc = createRpc(CHAIN_METADATA.rpcUrl);
  const previousToken = process.env.HYP_HTTP_SIGNER_TOKEN;
  // The secrets of the strategy file. The --key.sealevel key is passed on
  // argv, which pnpm echoes.
  const strategySecrets = [
    TOKEN_OWNER_KEY.slice(2),
    FEE_OWNER_KEY.slice(2),
    SIGNER_TOKEN,
  ];

  let mailboxAddress: string;
  let tokenOwner: string;
  let feeOwner: string;
  let feeOwnerBackend: LocalKitSignerBackend;
  let signerServer: HttpServer;
  let signerServerUrl: string;

  before(async function () {
    tokenOwner = (
      await SealevelSigner.connectWithSigner(CHAIN_METADATA, TOKEN_OWNER_KEY)
    ).getSignerAddress();
    const feeOwnerSigner = await createKeyPairSignerFromPrivateKeyBytes(
      fromHexString(FEE_OWNER_KEY),
    );
    feeOwner = feeOwnerSigner.address;
    for (const owner of [tokenOwner, feeOwner]) {
      await airdropSol(rpc, owner, 10_000_000_000n);
    }

    process.env.HYP_HTTP_SIGNER_TOKEN = SIGNER_TOKEN;
    feeOwnerBackend = new LocalKitSignerBackend(feeOwnerSigner);
    const started = await startSignerServer({
      registryPath: REGISTRY_PATH,
      token: SIGNER_TOKEN,
      protocol: ProtocolType.Sealevel,
      backend: feeOwnerBackend,
    });
    signerServer = started.server;
    signerServerUrl = started.url;

    const hyperlaneCore = new HyperlaneE2ECoreTestCommands(
      ProtocolType.Sealevel,
      CHAIN_NAME,
      REGISTRY_PATH,
      CORE_CONFIG_PATH_BY_PROTOCOL.sealevel,
      CORE_READ_CONFIG_PATH_BY_PROTOCOL.sealevel.CHAIN_NAME_1,
    );
    writeYamlOrJson(
      CORE_READ_CONFIG_PATH_BY_PROTOCOL.sealevel.CHAIN_NAME_1,
      readYamlOrJson(CORE_CONFIG_PATH_BY_PROTOCOL.sealevel),
    );
    hyperlaneCore.setCoreInputPath(
      CORE_READ_CONFIG_PATH_BY_PROTOCOL.sealevel.CHAIN_NAME_1,
    );
    await hyperlaneCore.deploy(SVM_KEY);
    const coreAddresses: ChainAddresses = readYamlOrJson(
      CORE_ADDRESSES_PATH_BY_PROTOCOL.sealevel.CHAIN_NAME_1,
    );
    mailboxAddress = coreAddresses.mailbox;
  });

  after(async function () {
    await signerServer?.stop();
    if (previousToken === undefined) delete process.env.HYP_HTTP_SIGNER_TOKEN;
    else process.env.HYP_HTTP_SIGNER_TOKEN = previousToken;
  });

  beforeEach(() => {
    for (const path of [
      FILE_STRATEGY_PATH,
      SUBMIT_STRATEGY_PATH,
      TRANSACTIONS_PATH,
      FALLBACK_OUTPUT_PATH,
      RECEIPTS_DIR,
    ]) {
      rmSync(path, { recursive: true, force: true });
    }
    feeOwnerBackend.signCount = 0;
  });

  function routeConfig({
    symbol,
    owner,
    destinationGas,
    fee,
  }: {
    symbol: string;
    owner: string;
    destinationGas: string;
    fee?: { owner: string; beneficiary: string };
  }): WarpRouteDeployConfig {
    return {
      [CHAIN_NAME]: {
        type: TokenType.native,
        name: 'Submit Token',
        symbol,
        decimals: 9,
        mailbox: mailboxAddress,
        owner,
        remoteRouters: { [REMOTE_CHAIN_NAME]: { address: REMOTE_ROUTER } },
        destinationGas: { [REMOTE_CHAIN_NAME]: destinationGas },
        tokenFee: fee
          ? {
              type: TokenFeeType.LinearFee,
              owner: fee.owner,
              beneficiary: fee.beneficiary,
              bps: 50,
            }
          : undefined,
      },
    };
  }

  /**
   * Deploys a route, then writes the transactions of a staged change to
   * TRANSACTIONS_PATH with `warp apply` and a `file` submitter, signing
   * nothing but the deployment with the deployer key.
   */
  async function deployAndExportChange(
    symbol: string,
    owners: { owner: string; fee?: { owner: string } },
  ): Promise<{ warpCorePath: string; tokenProgram: string }> {
    const warpRouteId = createWarpRouteConfigId(symbol, CHAIN_NAME);
    const fee = owners.fee
      ? { owner: owners.fee.owner, beneficiary: owners.fee.owner }
      : undefined;
    writeYamlOrJson(
      WARP_DEPLOY_PATH,
      routeConfig({
        symbol,
        owner: owners.owner,
        destinationGas: '200000',
        fee,
      }),
    );
    const deployed = await warpCommands.deploy(
      SVM_KEY,
      warpRouteId,
      WARP_DEPLOY_PATH,
    );
    expect(deployed.exitCode).to.equal(0);

    const warpCorePath = getWarpCoreConfigPath(symbol, [CHAIN_NAME]);
    const tokenProgram = warpCommands.getDeployedWarpAddress(
      CHAIN_NAME,
      warpCorePath,
    );

    writeYamlOrJson(
      WARP_DEPLOY_PATH,
      routeConfig({
        symbol,
        owner: owners.owner,
        destinationGas: '300000',
        fee: owners.fee
          ? { owner: owners.fee.owner, beneficiary: NEW_BENEFICIARY }
          : undefined,
      }),
    );
    syncWarpDeployConfigToRegistry({
      warpDeployPath: WARP_DEPLOY_PATH,
      warpRouteId,
      registryPath: REGISTRY_PATH,
    });
    const fileStrategy: ExtendedChainSubmissionStrategy = {
      [CHAIN_NAME]: {
        submitter: {
          type: CustomTxSubmitterType.FILE,
          chain: CHAIN_NAME,
          filepath: TRANSACTIONS_PATH,
        },
      },
    };
    writeYamlOrJson(FILE_STRATEGY_PATH, fileStrategy);
    const exported = await warpCommands
      .applyRaw({
        warpRouteId,
        privateKey: SVM_KEY,
        strategyUrl: FILE_STRATEGY_PATH,
        skipConfirmationPrompts: true,
      })
      .nothrow();
    expect(exported.exitCode).to.equal(0);
    expect(existsSync(TRANSACTIONS_PATH)).to.equal(true);
    expect(await destinationGas(warpCorePath)).to.equal('200000');

    return { warpCorePath, tokenProgram };
  }

  async function destinationGas(warpCorePath: string): Promise<string> {
    const config = (await warpCommands.readConfig(CHAIN_NAME, warpCorePath))[
      CHAIN_NAME
    ];
    const gas = config.destinationGas?.[REMOTE_CHAIN_NAME];
    assert(gas, `Expected a destination gas for ${REMOTE_CHAIN_NAME}`);
    return gas;
  }

  function exportedSenders(): Array<string | undefined> {
    return readYamlOrJson<Array<{ sender?: string }>>(TRANSACTIONS_PATH).map(
      ({ sender }) => sender,
    );
  }

  createAltVmSubmitTests(
    {
      protocol: ProtocolType.Sealevel,
      chainName: CHAIN_NAME,
      privateKey: SVM_KEY,
      deployer: DEPLOYER,
      newOwner: NEW_BENEFICIARY,
      warpRouteId: getWarpId('SUBOK', [CHAIN_NAME]),
      warpDeployPath: getWarpDeployConfigPath('SUBOK', [CHAIN_NAME]),
      warpConfig: () =>
        routeConfig({
          symbol: 'SUBOK',
          owner: DEPLOYER,
          destinationGas: '200000',
        }),
    },
    warpCommands,
  );

  it('fails on exported transactions the submitting key cannot sign without sending them', async () => {
    const { warpCorePath } = await deployAndExportChange('SUBBAD', {
      owner: DEPLOYER,
    });
    const signaturesBefore = await latestSignatures(connection, [
      tokenOwner,
      DEPLOYER,
    ]);

    const res = await hyperlaneSubmit({
      registry: REGISTRY_PATH,
      transactions: TRANSACTIONS_PATH,
      keyArgs: ['--key.sealevel', TOKEN_OWNER_KEY],
    }).nothrow();

    expect(res.exitCode).to.not.equal(0);
    expect(res.text()).to.include(
      `Cannot send the transaction on ${CHAIN_NAME}: it requires the signature of ${DEPLOYER}, but the signer is ${tokenOwner}`,
    );
    expect(
      await latestSignatures(connection, [tokenOwner, DEPLOYER]),
    ).to.deep.equal(signaturesBefore);
    expect(await destinationGas(warpCorePath)).to.equal('200000');
  });

  it('sends the exported transactions of each owner with the privateKey or HTTP signer of its routingSender child', async () => {
    const { warpCorePath, tokenProgram } = await deployAndExportChange(
      'SUBRS',
      { owner: tokenOwner, fee: { owner: feeOwner } },
    );
    const senders = exportedSenders();
    expect(new Set(senders)).to.deep.equal(new Set([tokenOwner, feeOwner]));
    const [tokenOwnerSignature, feeOwnerSignature, deployerSignature] =
      await latestSignatures(connection, [tokenOwner, feeOwner, DEPLOYER]);

    const tokenOwnerChild: ExtendedNestedSubmitterMetadata = {
      type: TxSubmitterType.JSON_RPC,
      chain: CHAIN_NAME,
      privateKey: TOKEN_OWNER_KEY,
    };
    const feeOwnerChild: ExtendedNestedSubmitterMetadata = {
      type: TxSubmitterType.JSON_RPC,
      chain: CHAIN_NAME,
      signerUrl: `${signerServerUrl}/#${feeOwner}`,
      userAddress: feeOwner,
    };
    const strategy: ExtendedChainSubmissionStrategy = {
      [CHAIN_NAME]: {
        submitter: {
          type: TxSubmitterType.ROUTING_SENDER,
          chain: CHAIN_NAME,
          submitters: {
            [tokenOwner]: tokenOwnerChild,
            [feeOwner]: feeOwnerChild,
          },
          fallbackSubmitter: {
            type: CustomTxSubmitterType.FILE,
            chain: CHAIN_NAME,
            filepath: FALLBACK_OUTPUT_PATH,
          },
        },
      },
    };
    writeYamlOrJson(SUBMIT_STRATEGY_PATH, strategy);

    const res = await hyperlaneSubmit({
      registry: REGISTRY_PATH,
      transactions: TRANSACTIONS_PATH,
      strategy: SUBMIT_STRATEGY_PATH,
      receipts: RECEIPTS_DIR,
      keyArgs: ['--key.sealevel', SVM_KEY],
    }).nothrow();

    expect(res.exitCode).to.equal(0);
    expectNoSecrets(res.text(), strategySecrets);
    const config = (await warpCommands.readConfig(CHAIN_NAME, warpCorePath))[
      CHAIN_NAME
    ];
    expect(config.owner).to.equal(tokenOwner);
    expect(config.destinationGas?.[REMOTE_CHAIN_NAME]).to.equal('300000');
    const fee = config.tokenFee;
    assert(
      fee?.type === TokenFeeType.LinearFee,
      'Expected a LinearFee token fee',
    );
    expect(fee.owner).to.equal(feeOwner);
    expect(fee.beneficiary).to.equal(NEW_BENEFICIARY);

    const tokenOwnerTxs = await paidTransactions(
      connection,
      tokenOwner,
      tokenOwnerSignature,
    );
    expect(tokenOwnerTxs).to.have.lengthOf(
      senders.filter((sender) => sender === tokenOwner).length,
    );
    for (const { programs } of tokenOwnerTxs) {
      expect(programs).to.include(tokenProgram);
    }
    const feeOwnerTxs = await paidTransactions(
      connection,
      feeOwner,
      feeOwnerSignature,
    );
    expect(feeOwnerTxs).to.have.lengthOf(
      senders.filter((sender) => sender === feeOwner).length,
    );
    expect(feeOwnerBackend.signCount).to.equal(feeOwnerTxs.length);
    expect(
      await paidTransactions(connection, DEPLOYER, deployerSignature),
    ).to.deep.equal([]);
    expect(existsSync(FALLBACK_OUTPUT_PATH)).to.equal(false);
  });

  describe('a hand-made transaction', () => {
    const SYSTEM_PROGRAM = address('11111111111111111111111111111111');
    const MEMO_PROGRAM = address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
    const COMPUTE_BUDGET_PROGRAM =
      'ComputeBudget111111111111111111111111111111';
    const LAMPORTS = 1_000_000n;

    let signer: SealevelSigner;
    let recipient: Address;
    let lookupTable: Address;

    before(async function () {
      signer = await SealevelSigner.connectWithSigner(CHAIN_METADATA, SVM_KEY);
      recipient = (
        await createKeyPairSignerFromPrivateKeyBytes(
          fromHexString('07'.repeat(32)),
        )
      ).address;
      const [table] = await new SealevelAddressLookupTableWriter(
        { chainName: CHAIN_NAME },
        rpc,
        signer,
      ).create({
        artifactState: ArtifactState.NEW,
        config: { frozen: false, addresses: [recipient] },
      });
      lookupTable = address(table.deployed.address);
      // A table's addresses can be loaded from the slot after they are added.
      const extendedSlot = table.deployed.lastExtendedSlot;
      await pollAsync(
        async () => {
          const slot = await rpc.getSlot({ commitment: 'confirmed' }).send();
          assert(slot > extendedSlot, 'Waiting for the next slot');
        },
        500,
        60,
      );
    });

    /** A transfer from the deployer to the recipient, a table account. */
    function transfer(): SealevelInstruction {
      const data = new Uint8Array(12);
      const view = new DataView(data.buffer);
      view.setUint32(0, 2, true);
      view.setBigUint64(4, LAMPORTS, true);
      return {
        programAddress: SYSTEM_PROGRAM,
        accounts: [
          { address: address(DEPLOYER), role: AccountRole.WRITABLE_SIGNER },
          { address: recipient, role: AccountRole.WRITABLE },
        ],
        data,
      };
    }

    function writeTransactions(transaction: unknown, sender?: string): void {
      writeYamlOrJson(
        TRANSACTIONS_PATH,
        [{ chain: CHAIN_NAME, sender, transaction }],
        'json',
      );
    }

    function submit() {
      return hyperlaneSubmit({
        registry: REGISTRY_PATH,
        transactions: TRANSACTIONS_PATH,
        receipts: RECEIPTS_DIR,
        keyArgs: ['--key.sealevel', SVM_KEY],
      }).nothrow();
    }

    it('sends a transaction loading accounts from a lookup table with its compute unit limit', async () => {
      const printable = await signer.transactionToPrintableJson({
        instructions: [transfer()],
        addressLookupTables: [lookupTable],
        computeUnits: 250_000,
      });
      writeTransactions(printable, DEPLOYER);
      const balanceBefore = await connection.getBalance(
        new PublicKey(recipient),
      );
      const [deployerSignature] = await latestSignatures(connection, [
        DEPLOYER,
      ]);

      const res = await submit();

      expect(res.exitCode).to.equal(0);
      expect(
        (await connection.getBalance(new PublicKey(recipient))) - balanceBefore,
      ).to.equal(Number(LAMPORTS));
      const [sent] = await connection.getSignaturesForAddress(
        new PublicKey(DEPLOYER),
        { until: deployerSignature },
      );
      assert(sent, 'Expected the deployer to have sent the transaction');
      const confirmed = await connection.getTransaction(sent.signature, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0,
      });
      assert(confirmed, 'Expected the transaction to be confirmed');
      const { message } = confirmed.transaction;
      expect(
        message.addressTableLookups.map(({ accountKey }) =>
          accountKey.toBase58(),
        ),
      ).to.deep.equal([lookupTable]);
      const accountKeys = message.getAccountKeys({
        accountKeysFromLookups: confirmed.meta?.loadedAddresses,
      });
      expect(
        message.compiledInstructions.map(({ programIdIndex }) =>
          accountKeys.get(programIdIndex)?.toBase58(),
        ),
      ).to.deep.equal([COMPUTE_BUDGET_PROGRAM, SYSTEM_PROGRAM]);
    });

    it('rejects transactions that cannot be sent before sending anything', async () => {
      const printable = await signer.transactionToPrintableJson({
        instructions: [transfer()],
        addressLookupTables: [lookupTable],
      });
      const [deployerSignature] = await latestSignatures(connection, [
        DEPLOYER,
      ]);
      const oversized = await signer.transactionToPrintableJson({
        instructions: [
          {
            programAddress: MEMO_PROGRAM,
            accounts: [
              { address: address(DEPLOYER), role: AccountRole.READONLY_SIGNER },
            ],
            data: new Uint8Array(1300),
          },
        ],
      });
      const oversizedBytes = getBase58Encoder().encode(
        oversized.transaction_base58,
      ).length;

      // Signed by the token owner, whom the envelope does not name, so only
      // the signer can tell it cannot sign it.
      const tokenOwnerSigned = await signer.transactionToPrintableJson({
        feePayer: address(tokenOwner),
        instructions: [
          {
            programAddress: MEMO_PROGRAM,
            accounts: [
              {
                address: address(tokenOwner),
                role: AccountRole.READONLY_SIGNER,
              },
            ],
            data: new Uint8Array([1]),
          },
        ],
      });

      interface Case {
        transaction: object;
        sender?: string;
        error: string;
      }
      const cases: Case[] = [
        {
          transaction: tokenOwnerSigned,
          error: `Cannot send the transaction on ${CHAIN_NAME}: it requires the signature of ${tokenOwner}, but the signer is ${DEPLOYER}`,
        },
        {
          // The readable message is not the one that would be signed.
          transaction: {
            transaction_base58: printable.transaction_base58,
            message_base58: oversized.message_base58,
            instructions: printable.instructions,
          },
          error: `Cannot send the transaction on ${CHAIN_NAME}: message_base58 is not the message of transaction_base58`,
        },
        {
          // The readable instruction names another account than the one
          // the message loads from the lookup table.
          transaction: {
            transaction_base58: printable.transaction_base58,
            message_base58: printable.message_base58,
            instructions: [
              {
                programAddress: SYSTEM_PROGRAM,
                accounts: [
                  { address: DEPLOYER, role: AccountRole.WRITABLE_SIGNER },
                  { address: DEPLOYER, role: AccountRole.WRITABLE },
                ],
                data: Buffer.from(transfer().data ?? []).toString('hex'),
              },
            ],
          },
          error: `Cannot send the transaction on ${CHAIN_NAME}: Account 1 of instruction 0 is ${DEPLOYER}, transaction_base58 has ${recipient}`,
        },
        {
          transaction: oversized,
          error: `Cannot send the transaction on ${CHAIN_NAME}: The transaction is ${oversizedBytes} bytes, over the 1232-byte limit`,
        },
      ];

      for (const c of cases) {
        writeTransactions(c.transaction, c.sender);

        const res = await submit();

        expect(res.exitCode).to.not.equal(0);
        expect(res.text()).to.include(c.error);
      }
      expect(await latestSignatures(connection, [DEPLOYER])).to.deep.equal([
        deployerSignature,
      ]);
    });
  });
});
