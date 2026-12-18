// Validates that the Sealevel composite ISM `rateLimited` node meters U256
// TokenMessage amounts in message units
// (rust/sealevel/programs/ism/composite-ism/src/verify.rs): an 18-decimal EVM
// collateral <-> 9-decimal SVM synthetic route (scale 1e9) delivers amounts
// above u64::MAX message units, and the capacity is still enforced.
// Intentionally NOT in the CI matrix.
import fs from 'fs';
import path from 'path';

import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { address } from '@solana/kit';
import { expect } from 'chai';
import { Wallet, providers } from 'ethers';
import { type StartedTestContainer } from 'testcontainers';

import { Mailbox__factory } from '@hyperlane-xyz/core';
import { type ChainAddresses } from '@hyperlane-xyz/registry';
import {
  SealevelSigner,
  createRpc,
  deriveSyntheticMintPda,
} from '@hyperlane-xyz/sealevel-sdk';
import {
  type SolanaTestValidator,
  airdropSol,
  buildMailboxProcessInstruction,
  getPreloadedPrograms,
  runSolanaNode,
  simulateInstructionsWithLogs,
} from '@hyperlane-xyz/sealevel-sdk/testing';
import {
  CompositeIsmNodeType,
  IsmType,
  TokenType,
  type WarpRouteDeployConfig,
} from '@hyperlane-xyz/sdk';
import {
  ProtocolType,
  addressToBytes32,
  assert,
  eqAddressSol,
  fromHexString,
  messageId,
  parseMessage,
  parseWarpRouteMessage,
  rootLogger,
  toHexString,
} from '@hyperlane-xyz/utils';

import { readYamlOrJson, writeYamlOrJson } from '../../../utils/files.js';
import { HyperlaneE2ECoreTestCommands } from '../../commands/core.js';
import { HyperlaneE2EWarpTestCommands } from '../../commands/warp.js';
import {
  CORE_ADDRESSES_PATH_BY_PROTOCOL,
  CORE_CONFIG_PATH_BY_PROTOCOL,
  CORE_READ_CONFIG_PATH_BY_PROTOCOL,
  CROSS_CHAIN_CORE_CONFIG_PATH_BY_PROTOCOL,
  HYP_KEY_BY_PROTOCOL,
  REGISTRY_PATH,
  TEMP_PATH,
  TEST_CHAIN_METADATA_BY_PROTOCOL,
  TEST_CHAIN_NAMES_BY_PROTOCOL,
  getWarpCoreConfigPath,
  getWarpId,
} from '../../constants.js';
import { deployToken } from '../../ethereum/commands/helpers.js';
import { runEvmNode } from '../../nodes.js';

const EVM_CHAIN = TEST_CHAIN_NAMES_BY_PROTOCOL.ethereum.CHAIN_NAME_2;
const SVM_CHAIN = TEST_CHAIN_NAMES_BY_PROTOCOL.sealevel.CHAIN_NAME_1;
const EVM_KEY = HYP_KEY_BY_PROTOCOL.ethereum;
const SVM_KEY = HYP_KEY_BY_PROTOCOL.sealevel;
const EVM_METADATA = TEST_CHAIN_METADATA_BY_PROTOCOL.ethereum.CHAIN_NAME_2;
const SVM_METADATA = TEST_CHAIN_METADATA_BY_PROTOCOL.sealevel.CHAIN_NAME_1;
const TOKEN_SYMBOL = 'RLEVMSVM';
const TOKEN_NAME = 'Rate Limited EVM SVM';
const WARP_ROUTE_ID = getWarpId(TOKEN_SYMBOL, [EVM_CHAIN, SVM_CHAIN]);
const WARP_CORE_PATH = getWarpCoreConfigPath(TOKEN_SYMBOL, [
  EVM_CHAIN,
  SVM_CHAIN,
]);
const WARP_DEPLOY_PATH = `${TEMP_PATH}/rate-limited-evm-svm-warp-deploy.yaml`;
const WARP_ROUTE_REGISTRY_DIR = path.dirname(WARP_CORE_PATH);
const WARP_ROUTE_SNAPSHOT_DIR = `${TEMP_PATH}/rate-limited-evm-svm-warp-route`;

// Composite ISM and warp program deploys on top of both cores.
const TEST_TIMEOUT_MS = 600_000;

// 1,000,000 tokens in 18-decimal message units.
const MAX_CAPACITY = '1000000000000000000000000';
// Covers 19 + 238,464 + 800,000 tokens on top of deployToken's initial supply.
const EXTRA_COLLATERAL = '1100000000000000000000000';
const SVM_SCALE = 1_000_000_000;
const PROCESS_COMPUTE_UNITS = 1_400_000;
const EMPTY_METADATA = new Uint8Array();

// Error::RateLimitExceeded in rust/sealevel/programs/ism/composite-ism/src/error.rs.
const RATE_LIMIT_EXCEEDED = 14;
// The process instruction follows the compute-budget instruction.
const PROCESS_IX_INDEX = 1;

// The RPC client decodes integers inside transaction errors as bigints.
function stringifyRpcValue(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'bigint' ? v.toString() : v,
  );
}

describe('hyperlane warp composite ISM rateLimited U256 amounts (EVM -> SVM)', function () {
  this.timeout(TEST_TIMEOUT_MS);

  let evmNode: StartedTestContainer | undefined;
  let svmNode: SolanaTestValidator | undefined;
  let svmProgramCleanup: (() => void) | undefined;

  let evmCoreAddresses: ChainAddresses;
  let svmCoreAddresses: ChainAddresses;
  let svmSigner: Awaited<ReturnType<typeof SealevelSigner.connectWithSigner>>;
  let svmRouter: string;
  let svmMintPda: Awaited<ReturnType<typeof deriveSyntheticMintPda>>;
  let compositeIsmAddress: string;
  // Must differ from the process-tx payer: dynamic handle account metas may
  // not alias the payer (mirrors the relayer's sanitize_dynamic_accounts).
  const svmRecipient = Keypair.generate().publicKey;

  const svmRpc = createRpc(SVM_METADATA.rpcUrl);
  const svmConnection = new Connection(SVM_METADATA.rpcUrl, 'confirmed');
  const evmProvider = new providers.JsonRpcProvider(EVM_METADATA.rpcUrl);

  const evmCore = new HyperlaneE2ECoreTestCommands(
    ProtocolType.Ethereum,
    EVM_CHAIN,
    REGISTRY_PATH,
    CROSS_CHAIN_CORE_CONFIG_PATH_BY_PROTOCOL.ethereum,
    CORE_READ_CONFIG_PATH_BY_PROTOCOL.ethereum.CHAIN_NAME_2,
  );
  const svmCore = new HyperlaneE2ECoreTestCommands(
    ProtocolType.Sealevel,
    SVM_CHAIN,
    REGISTRY_PATH,
    CORE_CONFIG_PATH_BY_PROTOCOL.sealevel,
    CORE_READ_CONFIG_PATH_BY_PROTOCOL.sealevel.CHAIN_NAME_1,
  );
  const warpCommands = new HyperlaneE2EWarpTestCommands(
    ProtocolType.Sealevel,
    REGISTRY_PATH,
    `${TEMP_PATH}/rate-limited-evm-svm-warp-read.yaml`,
  );
  const bothKeys = [
    `--key.${ProtocolType.Ethereum}`,
    EVM_KEY,
    `--key.${ProtocolType.Sealevel}`,
    SVM_KEY,
  ];

  /** Sends via `hyperlane warp send` and returns the dispatched message bytes. */
  async function sendEvmToSvm(amount: string): Promise<Uint8Array> {
    const output = await warpCommands
      .sendRaw({
        origin: EVM_CHAIN,
        destination: SVM_CHAIN,
        warpRouteId: WARP_ROUTE_ID,
        amount,
        recipient: svmRecipient.toBase58(),
        quick: true,
        skipValidation: true,
        extraArgs: bothKeys,
      })
      .stdio('pipe')
      .nothrow();
    expect(output.exitCode, output.text()).to.equal(0);

    const idMatch = output.text().match(/Message ID: (0x[0-9a-fA-F]{64})/);
    assert(idMatch, `No message id in warp send output for ${amount}`);
    const id = idMatch[1].toLowerCase();

    const mailbox = Mailbox__factory.connect(
      evmCoreAddresses.mailbox,
      evmProvider,
    );
    const events = await mailbox.queryFilter(mailbox.filters.Dispatch());
    const dispatched = events
      .map((event) => event.args.message)
      .filter((message) => messageId(message).toLowerCase() === id);
    assert(
      dispatched.length === 1,
      `Expected one Dispatch event for message ${id}, got ${dispatched.length}`,
    );
    const [message] = dispatched;
    const bytes = Uint8Array.from(fromHexString(message));
    const parsed = parseMessage(toHexString(Buffer.from(bytes)));
    expect(parsed.destination).to.equal(SVM_METADATA.domainId);
    expect(parseWarpRouteMessage(parsed.body).amount).to.equal(BigInt(amount));
    return bytes;
  }

  async function buildProcess(message: Uint8Array) {
    const built = await buildMailboxProcessInstruction({
      rpc: svmRpc,
      mailbox: svmCoreAddresses.mailbox,
      payer: svmSigner.getSignerAddress(),
      message,
      metadata: EMPTY_METADATA,
    });
    expect(eqAddressSol(built.ism, compositeIsmAddress)).to.equal(true);
    return built;
  }

  async function deliver(message: Uint8Array): Promise<void> {
    const { instruction, processedMessagePda } = await buildProcess(message);
    await svmSigner.send({
      instructions: [instruction],
      computeUnits: PROCESS_COMPUTE_UNITS,
    });
    expect(
      await svmConnection.getAccountInfo(new PublicKey(processedMessagePda)),
    ).to.not.equal(null);
  }

  async function recipientBalance(): Promise<string> {
    const { value: accounts } = await svmConnection.getTokenAccountsByOwner(
      svmRecipient,
      { mint: new PublicKey(svmMintPda.address) },
    );
    expect(accounts).to.have.lengthOf(1);
    const [account] = accounts;
    const { value } = await svmConnection.getTokenAccountBalance(
      account.pubkey,
    );
    return value.amount;
  }

  before(async function () {
    const { programs, cleanup } = getPreloadedPrograms([]);
    svmProgramCleanup = cleanup;

    [evmNode, svmNode] = await Promise.all([
      runEvmNode(EVM_METADATA),
      runSolanaNode(SVM_METADATA, programs),
    ]);

    svmSigner = await SealevelSigner.connectWithSigner(SVM_METADATA, SVM_KEY);
    await airdropSol(svmRpc, svmSigner.getSignerAddress(), 50_000_000_000n);

    writeYamlOrJson(
      CORE_READ_CONFIG_PATH_BY_PROTOCOL.sealevel.CHAIN_NAME_1,
      readYamlOrJson(CORE_CONFIG_PATH_BY_PROTOCOL.sealevel),
    );
    svmCore.setCoreInputPath(
      CORE_READ_CONFIG_PATH_BY_PROTOCOL.sealevel.CHAIN_NAME_1,
    );
    [evmCoreAddresses] = await Promise.all([
      evmCore.deployOrUseExistingCore(EVM_KEY),
      svmCore.deploy(SVM_KEY),
    ]);
    svmCoreAddresses = readYamlOrJson<ChainAddresses>(
      CORE_ADDRESSES_PATH_BY_PROTOCOL.sealevel.CHAIN_NAME_1,
    );

    const evmToken = await deployToken(
      EVM_KEY,
      EVM_CHAIN,
      18,
      TOKEN_SYMBOL,
      TOKEN_NAME,
      REGISTRY_PATH,
    );
    await (await evmToken.mint(EXTRA_COLLATERAL)).wait();

    const svmOwner = svmSigner.getSignerAddress();
    const warpDeployConfig: WarpRouteDeployConfig = {
      [EVM_CHAIN]: {
        type: TokenType.collateral,
        token: evmToken.address,
        mailbox: evmCoreAddresses.mailbox,
        owner: new Wallet(EVM_KEY).address,
        name: TOKEN_NAME,
        symbol: TOKEN_SYMBOL,
        decimals: 18,
      },
      [SVM_CHAIN]: {
        type: TokenType.synthetic,
        mailbox: svmCoreAddresses.mailbox,
        owner: svmOwner,
        name: TOKEN_NAME,
        symbol: TOKEN_SYMBOL,
        decimals: 9,
        scale: SVM_SCALE,
        metadataUri: 'https://test.example.com/rlevmsvm-metadata.json',
        interchainSecurityModule: {
          type: IsmType.COMPOSITE,
          owner: svmOwner,
          root: {
            type: CompositeIsmNodeType.RATE_LIMITED,
            maxCapacity: MAX_CAPACITY,
            mailbox: svmCoreAddresses.mailbox,
          },
        },
      },
    };
    writeYamlOrJson(WARP_DEPLOY_PATH, warpDeployConfig);

    const deployOutput = await warpCommands
      .deployRaw({
        warpRouteId: WARP_ROUTE_ID,
        warpDeployPath: WARP_DEPLOY_PATH,
        skipConfirmationPrompts: true,
        extraArgs: bothKeys,
      })
      .stdio('pipe')
      .nothrow();
    expect(deployOutput.exitCode, deployOutput.text()).to.equal(0);

    // The cross-chain root beforeEach wipes deployments/warp_routes before
    // every test; snapshot the route so each test can restore it.
    fs.rmSync(WARP_ROUTE_SNAPSHOT_DIR, { recursive: true, force: true });
    fs.cpSync(WARP_ROUTE_REGISTRY_DIR, WARP_ROUTE_SNAPSHOT_DIR, {
      recursive: true,
    });

    svmRouter = warpCommands.getDeployedWarpAddress(SVM_CHAIN, WARP_CORE_PATH);
    svmMintPda = await deriveSyntheticMintPda(address(svmRouter));

    const readConfig = await warpCommands.readConfig(SVM_CHAIN, WARP_CORE_PATH);
    const ism = readConfig[SVM_CHAIN]?.interchainSecurityModule;
    assert(
      ism && typeof ism !== 'string' && ism.type === IsmType.COMPOSITE,
      `Expected a composite ISM on ${SVM_CHAIN}`,
    );
    assert(
      ism.root.type === CompositeIsmNodeType.RATE_LIMITED,
      `Expected a rateLimited root on ${SVM_CHAIN}, got ${ism.root.type}`,
    );
    assert(
      'address' in ism && typeof ism.address === 'string',
      `Expected warp read to report the composite ISM address on ${SVM_CHAIN}`,
    );
    compositeIsmAddress = ism.address;
    expect(ism.root.maxCapacity).to.equal(MAX_CAPACITY);
    expect(ism.root.mailbox).to.equal(svmCoreAddresses.mailbox);
    expect(ism.root.recipient).to.equal(
      addressToBytes32(svmRouter, ProtocolType.Sealevel).toLowerCase(),
    );
  });

  beforeEach(function () {
    fs.cpSync(WARP_ROUTE_SNAPSHOT_DIR, WARP_ROUTE_REGISTRY_DIR, {
      recursive: true,
    });
  });

  after(async function () {
    await Promise.all([evmNode?.stop(), svmNode?.stop()]);
    svmProgramCleanup?.();
    fs.rmSync(WARP_ROUTE_SNAPSHOT_DIR, { recursive: true, force: true });
  });

  it('delivers 19 tokens (19000000000000000000 message units, above u64::MAX)', async function () {
    await deliver(await sendEvmToSvm('19000000000000000000'));
    expect(await recipientBalance()).to.equal('19000000000');
  });

  it('delivers 238,464 tokens (238464000000000000000000 message units)', async function () {
    await deliver(await sendEvmToSvm('238464000000000000000000'));
    expect(await recipientBalance()).to.equal('238483000000000');
  });

  it('rejects 800,000 tokens over the remaining capacity with RateLimitExceeded', async function () {
    const message = await sendEvmToSvm('800000000000000000000000');
    const { instruction, ism, processedMessagePda } =
      await buildProcess(message);

    const { err, logs } = await simulateInstructionsWithLogs({
      rpc: svmRpc,
      instructions: [instruction],
      payer: svmSigner.getSignerAddress(),
      computeUnits: PROCESS_COMPUTE_UNITS,
    });
    rootLogger.info(
      `Mailbox process simulation for 800,000 tokens: err=${stringifyRpcValue(err)} logs=${stringifyRpcValue(logs)}`,
    );
    assert(
      err !== null && typeof err === 'object' && 'InstructionError' in err,
      `Expected an InstructionError, got ${stringifyRpcValue(err)}`,
    );
    const [ixIndex, ixError] = err.InstructionError;
    expect(BigInt(ixIndex)).to.equal(BigInt(PROCESS_IX_INDEX));
    assert(
      typeof ixError === 'object' && 'Custom' in ixError,
      `Expected a custom program error, got ${stringifyRpcValue(ixError)}`,
    );
    expect(BigInt(ixError.Custom)).to.equal(BigInt(RATE_LIMIT_EXCEEDED));
    expect(logs).to.include(
      `Program ${ism} failed: custom program error: 0x${RATE_LIMIT_EXCEEDED.toString(16)}`,
    );

    expect(
      await svmConnection.getAccountInfo(new PublicKey(processedMessagePda)),
    ).to.equal(null);
    expect(await recipientBalance()).to.equal('238483000000000');
  });
});
