import { expect } from 'chai';
import { existsSync, rmSync } from 'fs';
import { Connection, PublicKey } from '@solana/web3.js';
import { createKeyPairSignerFromPrivateKeyBytes } from '@solana/kit';

import { type HttpServer } from '@hyperlane-xyz/http-registry-server';
import {
  type ChainAddresses,
  createWarpRouteConfigId,
} from '@hyperlane-xyz/registry';
import {
  SealevelSigner,
  SvmWarpArtifactManager,
  createRpc,
} from '@hyperlane-xyz/sealevel-sdk';
import { airdropSol } from '@hyperlane-xyz/sealevel-sdk/testing';
import {
  TokenFeeType,
  TokenType,
  TxSubmitterType,
  type WarpRouteDeployConfig,
} from '@hyperlane-xyz/sdk';
import { ProtocolType, assert, fromHexString } from '@hyperlane-xyz/utils';

import {
  CustomTxSubmitterType,
  type ExtendedChainSubmissionStrategy,
  type ExtendedNestedSubmitterMetadata,
} from '../../../submitters/types.js';
import { readYamlOrJson, writeYamlOrJson } from '../../../utils/files.js';
import { HyperlaneE2ECoreTestCommands } from '../../commands/core.js';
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
} from '../../constants.js';
import {
  LocalKitSignerBackend,
  startSignerServer,
} from '../../helpers/http-signer-backends.js';

const CHAIN_METADATA = TEST_CHAIN_METADATA_BY_PROTOCOL.sealevel.CHAIN_NAME_1;
const CHAIN_NAME = CHAIN_METADATA.name;
const SVM_KEY = HYP_KEY_BY_PROTOCOL.sealevel;
const DEPLOYER = HYP_DEPLOYER_ADDRESS_BY_PROTOCOL.sealevel;
// Deterministic test-only seeds, neither of them the deployer's.
const TOKEN_OWNER_KEY =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const FEE_OWNER_KEY =
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const SIGNER_TOKEN = 'ef'.repeat(32);
const REMOTE_CHAIN_NAME = 'anvil1';
const REMOTE_ROUTER =
  '0x1111111111111111111111111111111111111111111111111111111111111111';
const NEW_BENEFICIARY = BURN_ADDRESS_BY_PROTOCOL[ProtocolType.Sealevel];

const WARP_DEPLOY_PATH = `${TEMP_PATH}/svm-routing-sender-deploy.yaml`;
const STRATEGY_PATH = `${TEMP_PATH}/svm-routing-sender-strategy.yaml`;
const FALLBACK_OUTPUT_PATH = `${TEMP_PATH}/svm-routing-sender-fallback.json`;

describe('hyperlane warp apply with a routingSender submitter (Sealevel E2E tests)', function () {
  this.timeout(600_000);

  const warpCommands = new HyperlaneE2EWarpTestCommands(
    ProtocolType.Sealevel,
    REGISTRY_PATH,
    `${TEMP_PATH}/svm-routing-sender-read.yaml`,
  );
  const connection = new Connection(CHAIN_METADATA.rpcUrl, 'confirmed');
  const rpc = createRpc(CHAIN_METADATA.rpcUrl);
  const previousToken = process.env.HYP_HTTP_SIGNER_TOKEN;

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
    for (const path of [STRATEGY_PATH, FALLBACK_OUTPUT_PATH]) {
      if (existsSync(path)) rmSync(path);
    }
    feeOwnerBackend.signCount = 0;
  });

  function routeConfig(
    symbol: string,
    destinationGas: string,
    beneficiary: string,
  ): WarpRouteDeployConfig {
    return {
      [CHAIN_NAME]: {
        type: TokenType.native,
        name: 'Routing Sender Token',
        symbol,
        decimals: 9,
        mailbox: mailboxAddress,
        owner: tokenOwner,
        remoteRouters: { [REMOTE_CHAIN_NAME]: { address: REMOTE_ROUTER } },
        destinationGas: { [REMOTE_CHAIN_NAME]: destinationGas },
        tokenFee: {
          type: TokenFeeType.LinearFee,
          owner: feeOwner,
          beneficiary,
          bps: 50,
        },
      },
    };
  }

  /**
   * Deploys a route whose token is owned by the token owner and whose fee is
   * owned by the fee owner, then stages a destination gas change, sent by the
   * token owner, and a fee beneficiary change, sent by the fee owner.
   */
  async function deployRouteAndStageChange(symbol: string): Promise<{
    warpRouteId: string;
    warpCorePath: string;
    tokenProgram: string;
    feeProgram: string;
  }> {
    const warpRouteId = createWarpRouteConfigId(symbol, CHAIN_NAME);
    writeYamlOrJson(WARP_DEPLOY_PATH, routeConfig(symbol, '200000', feeOwner));
    await warpCommands.deploy(SVM_KEY, warpRouteId, WARP_DEPLOY_PATH);

    const warpCorePath = getWarpCoreConfigPath(symbol, [CHAIN_NAME]);
    const tokenProgram = warpCommands.getDeployedWarpAddress(
      CHAIN_NAME,
      warpCorePath,
    );
    const onChain = await new SvmWarpArtifactManager(
      { chainName: CHAIN_NAME },
      rpc,
    ).readWarpToken(tokenProgram);
    const feeProgram = onChain.config.fee?.deployed?.address;
    assert(feeProgram, 'Expected the deployed route to have a fee program');

    writeYamlOrJson(
      WARP_DEPLOY_PATH,
      routeConfig(symbol, '300000', NEW_BENEFICIARY),
    );
    syncWarpDeployConfigToRegistry({
      warpDeployPath: WARP_DEPLOY_PATH,
      warpRouteId,
      registryPath: REGISTRY_PATH,
    });
    return { warpRouteId, warpCorePath, tokenProgram, feeProgram };
  }

  function routingStrategy(
    tokenOwnerChild: ExtendedNestedSubmitterMetadata,
    feeOwnerChild: ExtendedNestedSubmitterMetadata,
  ): ExtendedChainSubmissionStrategy {
    return {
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
  }

  function apply(
    warpRouteId: string,
    strategy: ExtendedChainSubmissionStrategy,
  ) {
    writeYamlOrJson(STRATEGY_PATH, strategy);
    return warpCommands
      .applyRaw({
        warpRouteId,
        privateKey: SVM_KEY,
        strategyUrl: STRATEGY_PATH,
        skipConfirmationPrompts: true,
      })
      .nothrow();
  }

  async function latestSignatures(): Promise<Array<string | undefined>> {
    return Promise.all(
      [tokenOwner, feeOwner, DEPLOYER].map(async (account) => {
        const [latest] = await connection.getSignaturesForAddress(
          new PublicKey(account),
          { limit: 1 },
        );
        return latest?.signature;
      }),
    );
  }

  /** The transactions `account` paid for since the signature `until`. */
  async function paidTransactions(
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

  function expectNoSecrets(output: string): void {
    for (const secret of [
      TOKEN_OWNER_KEY.slice(2),
      FEE_OWNER_KEY.slice(2),
      SIGNER_TOKEN,
    ]) {
      expect(output.includes(secret)).to.equal(false);
    }
  }

  it('sends the txs of each owner with the privateKey or HTTP signer of its child', async () => {
    const { warpRouteId, warpCorePath, tokenProgram, feeProgram } =
      await deployRouteAndStageChange('RSOK');
    const [tokenOwnerSignature, feeOwnerSignature, deployerSignature] =
      await latestSignatures();

    const res = await apply(
      warpRouteId,
      routingStrategy(
        {
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN_NAME,
          privateKey: TOKEN_OWNER_KEY,
        },
        {
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN_NAME,
          signerUrl: `${signerServerUrl}/#${feeOwner}`,
          userAddress: feeOwner,
        },
      ),
    );

    expect(res.exitCode).to.equal(0);
    expectNoSecrets(res.text());
    const config = (await warpCommands.readConfig(CHAIN_NAME, warpCorePath))[
      CHAIN_NAME
    ];
    expect(config.owner).to.equal(tokenOwner);
    expect(config.remoteRouters?.[REMOTE_CHAIN_NAME]).to.deep.equal({
      address: REMOTE_ROUTER,
    });
    expect(config.destinationGas?.[REMOTE_CHAIN_NAME]).to.equal('300000');
    const fee = config.tokenFee;
    assert(
      fee?.type === TokenFeeType.LinearFee,
      'Expected a LinearFee token fee',
    );
    expect(fee.owner).to.equal(feeOwner);
    expect(fee.beneficiary).to.equal(NEW_BENEFICIARY);
    expect(fee.bps).to.equal(50);
    const onChain = await new SvmWarpArtifactManager(
      { chainName: CHAIN_NAME },
      rpc,
    ).readWarpToken(tokenProgram);
    expect(onChain.config.fee?.deployed?.address).to.equal(feeProgram);

    const tokenOwnerTxs = await paidTransactions(
      tokenOwner,
      tokenOwnerSignature,
    );
    expect(tokenOwnerTxs).to.have.lengthOf(2);
    for (const { programs } of tokenOwnerTxs) {
      expect(programs).to.include(tokenProgram);
    }
    const feeOwnerTxs = await paidTransactions(feeOwner, feeOwnerSignature);
    expect(feeOwnerTxs).to.have.lengthOf(1);
    for (const { programs } of feeOwnerTxs) {
      expect(programs).to.include(feeProgram);
    }
    expect(feeOwnerBackend.signCount).to.equal(1);
    expect(await paidTransactions(DEPLOYER, deployerSignature)).to.deep.equal(
      [],
    );
    expect(existsSync(FALLBACK_OUTPUT_PATH)).to.equal(false);
  });

  it('rejects a child that does not sign as its sender before sending or signing anything', async () => {
    const { warpRouteId, warpCorePath } =
      await deployRouteAndStageChange('RSBAD');
    const signaturesBefore = await latestSignatures();

    interface Case {
      tokenOwnerChild: ExtendedNestedSubmitterMetadata;
      feeOwnerChild: ExtendedNestedSubmitterMetadata;
      expectedError: string;
    }

    const cases: Case[] = [
      {
        tokenOwnerChild: {
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN_NAME,
          privateKey: FEE_OWNER_KEY,
        },
        feeOwnerChild: {
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN_NAME,
          signerUrl: `${signerServerUrl}/#${feeOwner}`,
        },
        expectedError: `routingSender submitter on ${CHAIN_NAME} has a ${TxSubmitterType.JSON_RPC} submitter for ${tokenOwner} whose privateKey is for ${feeOwner}`,
      },
      {
        tokenOwnerChild: {
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN_NAME,
          privateKey: TOKEN_OWNER_KEY,
        },
        feeOwnerChild: {
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN_NAME,
          signerUrl: `${signerServerUrl}/#${tokenOwner}`,
        },
        expectedError: `routingSender submitter on ${CHAIN_NAME} has a ${TxSubmitterType.JSON_RPC} submitter for ${feeOwner} whose signerUrl is for ${tokenOwner}`,
      },
    ];

    for (const { tokenOwnerChild, feeOwnerChild, expectedError } of cases) {
      const res = await apply(
        warpRouteId,
        routingStrategy(tokenOwnerChild, feeOwnerChild),
      );

      expect(res.exitCode).to.not.equal(0);
      expect(res.text()).to.include(expectedError);
      expectNoSecrets(res.text());
    }

    expect(await latestSignatures()).to.deep.equal(signaturesBefore);
    expect(feeOwnerBackend.signCount).to.equal(0);
    const config = (await warpCommands.readConfig(CHAIN_NAME, warpCorePath))[
      CHAIN_NAME
    ];
    expect(config.destinationGas?.[REMOTE_CHAIN_NAME]).to.equal('200000');
    const fee = config.tokenFee;
    assert(
      fee?.type === TokenFeeType.LinearFee,
      'Expected a LinearFee token fee',
    );
    expect(fee.beneficiary).to.equal(feeOwner);
    expect(existsSync(FALLBACK_OUTPUT_PATH)).to.equal(false);
  });
});
