// Schemas must be compiled as in src/server.ts, which imports this first.
import 'zod/compile';

import http from 'node:http';

import { expect } from 'chai';
import { Wallet, providers, utils } from 'ethers';
import { pino } from 'pino';
import { Registry } from 'prom-client';
import { z } from 'zod';

import { InterchainAccount, MultiProvider } from '@hyperlane-xyz/sdk';
import { offchainLookupRequestMessageHash } from '@hyperlane-xyz/sdk/ism/utils';
import {
  commitmentFromIcaCalls,
  normalizeCalls,
} from '@hyperlane-xyz/sdk/middleware/account/icaCalls';
import { ProtocolType, assert, eqAddress } from '@hyperlane-xyz/utils';

import { createCcipApp, registerNotFoundHandler } from '../../src/app.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { CCTPService } from '../../src/services/CCTPService.js';
import { LayerZeroPacketService } from '../../src/services/LayerZeroPacketService.js';
import { WormholeVaaService } from '../../src/services/WormholeVaaService.js';
import {
  initializeMetrics,
  registerLookupMetrics,
} from '../../src/utils/prometheus.js';
import {
  applyMigrations,
  startPostgresContainer,
} from '../utils/postgresContainer.js';
import {
  CLOSED_RPC_URL,
  type JsonRpcRequest,
  createRpcServers,
  replyJson,
} from '../utils/rpcServer.js';

const Module = {
  CallCommitments: 'callCommitments',
  Cctp: 'cctp',
  LayerZero: 'layerzero',
  Wormhole: 'wormhole',
} as const;

const CALLS_PATH = `/${Module.CallCommitments}/calls`;
const CALLDATA_PATH = `/${Module.CallCommitments}/calldata`;
const REVEAL_PATH = `/${Module.CallCommitments}/getCallsFromRevealMessage`;
const CCTP_PATH = `/${Module.Cctp}/getCctpAttestation`;
const LAYERZERO_PATH = `/${Module.LayerZero}/getLayerZeroPacket`;
const WORMHOLE_PATH = `/${Module.Wormhole}/getWormholeVaa`;

const SERVICE_BASE_URL = `https://ccip.example/${Module.CallCommitments}`;
const PAYLOAD_TOO_LARGE = { error: 'Payload too large' };
const MISSING_CALLDATA = { error: 'Missing callData' };
const MISSING_CCS_AUTH = { error: 'Invalid or missing CCS authentication' };

const ORIGIN_CHAIN = 'ccsorigin';
const ORIGIN_DOMAIN = 10;
const ORIGIN_ROUTER = '0x' + '0a'.repeat(20);
const ORIGIN_MAILBOX = '0x' + '0c'.repeat(20);
const DESTINATION_CHAIN = 'ccsdestination';
const DESTINATION_DOMAIN = 42161;
const DESTINATION_ROUTER = '0x' + '0b'.repeat(20);
const DESTINATION_MAILBOX = '0x' + '0e'.repeat(20);
const ACCOUNT_BYTECODE_HASH = utils.id('ccip-e2e-account');
const DESTINATION_ACCOUNT = '0x' + '22'.repeat(32);
const NON_CALL_DATA = '0xdeadbeef';

const signer = new Wallet('0x' + '01'.repeat(32));
const routerInterface = new utils.Interface([
  'function bytecodeHash() view returns (bytes32)',
]);
const BYTECODE_HASH_CALLDATA = routerInterface.encodeFunctionData(
  'bytecodeHash',
  [],
);
const EthCallParamsSchema = z
  .tuple([z.object({ to: z.string(), data: z.string() })])
  .rest(z.unknown());

const Upload = { Calls: 'calls', Calldata: 'calldata' } as const;
type Upload = (typeof Upload)[keyof typeof Upload];

interface HttpResponse {
  status: number;
  body: unknown;
}

interface HttpRequest {
  method: 'GET' | 'POST';
  path: string;
  body?: string;
  headers?: Record<string, string>;
}

interface UploadRequest {
  path: string;
  payload: unknown;
  commitment: string;
}

interface SuiteContext {
  port: number;
  prisma: PrismaClient;
}

function destinationRpcResult(request: JsonRpcRequest): string | undefined {
  if (request.method !== 'eth_call') return undefined;
  const parsed = EthCallParamsSchema.safeParse(request.params);
  if (!parsed.success) return undefined;
  const [call] = parsed.data;
  if (!eqAddress(call.to, DESTINATION_ROUTER)) return undefined;
  if (call.data.toLowerCase() !== BYTECODE_HASH_CALLDATA) return undefined;
  return routerInterface.encodeFunctionResult('bytecodeHash', [
    ACCOUNT_BYTECODE_HASH,
  ]);
}

function answerDestinationRpc(
  request: JsonRpcRequest,
  res: http.ServerResponse,
): void {
  const result = destinationRpcResult(request);
  if (result === undefined) {
    replyJson(res, {
      jsonrpc: '2.0',
      id: request.id,
      error: { code: -32601, message: `Unsupported request ${request.method}` },
    });
    return;
  }
  replyJson(res, { jsonrpc: '2.0', id: request.id, result });
}

function chainMetadata(name: string, domainId: number, rpcUrl: string) {
  return {
    name,
    chainId: domainId,
    domainId,
    protocol: ProtocolType.Ethereum,
    rpcUrls: [{ http: rpcUrl }],
    nativeToken: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  };
}

function overrideEnv(name: string, value: string): () => Promise<void> {
  const previous = process.env[name];
  process.env[name] = value;
  return async () => {
    if (previous === undefined) {
      delete process.env[name];
      return;
    }
    process.env[name] = previous;
  };
}

/** Serializes `value` and pads it with trailing whitespace to `bytes` bytes. */
function padJson(value: unknown, bytes: number): string {
  const json = JSON.stringify(value);
  const padding = bytes - Buffer.byteLength(json);
  assert(padding >= 0, `JSON body is longer than ${bytes} bytes`);
  return json + ' '.repeat(padding);
}

function requestHeaders(
  input: HttpRequest,
  body: Buffer,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    headers[name] = value;
  }
  if (input.body === undefined) return headers;
  headers['content-type'] = 'application/json';
  headers['content-length'] = body.length;
  return headers;
}

function sendRequest(port: number, input: HttpRequest): Promise<HttpResponse> {
  const body = Buffer.from(input.body ?? '');
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        agent: false,
        headers: requestHeaders(input, body),
        host: '127.0.0.1',
        method: input.method,
        path: input.path,
        port,
      },
      (response) => {
        const parts: Buffer[] = [];
        response.on('data', (part: Buffer) => parts.push(part));
        response.on('error', reject);
        response.on('end', () => {
          const { statusCode } = response;
          assert(statusCode, `Missing status for ${input.path}`);
          resolve({
            status: statusCode,
            body: JSON.parse(Buffer.concat(parts).toString()),
          });
        });
      },
    );
    request.on('error', reject);
    if (input.body === undefined) {
      request.end();
      return;
    }
    request.end(body);
  });
}

function callsUpload(salt: string): UploadRequest {
  const calls = [
    { to: '0x' + '05'.repeat(20), data: '0x12345678', value: '0' },
  ];
  return {
    path: CALLS_PATH,
    payload: {
      calls,
      relayers: [],
      salt,
      originDomain: ORIGIN_DOMAIN,
      destinationDomain: DESTINATION_DOMAIN,
      owner: '0x' + '06'.repeat(20),
      localRouter: ORIGIN_ROUTER,
      ismOverride: '0x' + '0d'.repeat(20),
    },
    commitment: commitmentFromIcaCalls(normalizeCalls(calls), salt),
  };
}

function calldataUpload(salt: string, data: string): UploadRequest {
  const commitment = utils.keccak256(utils.concat([salt, data]));
  return {
    path: CALLDATA_PATH,
    payload: {
      commitment,
      originDomain: ORIGIN_DOMAIN,
      data,
      salt,
      destinationAccount: DESTINATION_ACCOUNT,
    },
    commitment,
  };
}

function buildUpload(upload: Upload, salt: string): UploadRequest {
  if (upload === Upload.Calls) return callsUpload(salt);
  return calldataUpload(salt, NON_CALL_DATA);
}

async function isStored(
  prisma: PrismaClient,
  upload: Upload,
  commitment: string,
): Promise<boolean> {
  if (upload === Upload.Calls) {
    const record = await prisma.commitment.findUnique({
      where: { commitment },
      select: { commitment: true },
    });
    return record !== null;
  }
  const record = await prisma.calldata.findUnique({
    where: { commitment },
    select: { commitment: true },
  });
  return record !== null;
}

async function signedCalldataHeaders(
  commitment: string,
): Promise<Record<string, string>> {
  const hash = offchainLookupRequestMessageHash(
    signer.address,
    commitment,
    `${SERVICE_BASE_URL}/calldata`,
  );
  const signature = await signer.signMessage(utils.arrayify(hash));
  return {
    authorization: `Hyperlane-Signature ${signature}`,
    'x-hyperlane-sender': signer.address,
  };
}

describe('Request body limits over HTTP', () => {
  const cleanups: Array<() => Promise<void>> = [];
  let context: SuiteContext | undefined;

  function suite(): SuiteContext {
    assert(context, 'E2E server not started');
    return context;
  }

  before(async () => {
    initializeMetrics(new Registry());

    const postgres = await startPostgresContainer();
    cleanups.push(async () => {
      await postgres.container.stop();
    });
    cleanups.push(overrideEnv('DATABASE_URL', postgres.databaseUrl));
    cleanups.push(overrideEnv('HYPERLANE_EXPLORER_URL', CLOSED_RPC_URL));
    cleanups.push(overrideEnv('CCTP_ATTESTATION_URL', CLOSED_RPC_URL));
    await applyMigrations(postgres.databaseUrl);

    const [{ prisma }, callCommitments] = await Promise.all([
      import('../../src/db.js'),
      import('../../src/services/CallCommitmentsService.js'),
    ]);

    const rpcServers = createRpcServers();
    cleanups.push(() => rpcServers.close());
    const destinationRpcUrl = await rpcServers.start(answerDestinationRpc);

    const multiProvider = new MultiProvider(
      {
        [ORIGIN_CHAIN]: chainMetadata(
          ORIGIN_CHAIN,
          ORIGIN_DOMAIN,
          CLOSED_RPC_URL,
        ),
        [DESTINATION_CHAIN]: chainMetadata(
          DESTINATION_CHAIN,
          DESTINATION_DOMAIN,
          destinationRpcUrl,
        ),
      },
      {
        providerBuilder: (metadata) => {
          const [rpcUrl] = metadata.rpcUrls;
          assert(rpcUrl, `Missing RPC URL for ${metadata.name}`);
          return new providers.StaticJsonRpcProvider(
            rpcUrl.http,
            Number(metadata.chainId),
          );
        },
      },
    );
    const registryAddresses = {
      [ORIGIN_CHAIN]: {
        mailbox: ORIGIN_MAILBOX,
        interchainAccountRouter: ORIGIN_ROUTER,
      },
      [DESTINATION_CHAIN]: {
        mailbox: DESTINATION_MAILBOX,
        interchainAccountRouter: DESTINATION_ROUTER,
      },
    };
    const unexpectedLookup = () =>
      Promise.reject(new Error('Lookup not expected in body limit tests'));

    const app = await createCcipApp(pino({ level: 'silent' }));
    cleanups.push(() => app.close());
    registerLookupMetrics(app, Object.values(Module));
    new callCommitments.CallCommitmentsService(
      {
        serviceName: Module.CallCommitments,
        multiProvider,
        baseUrl: SERVICE_BASE_URL,
      },
      InterchainAccount.fromAddressesMap(registryAddresses, multiProvider),
      [signer.address],
      callCommitments.icaRoutersByDomain(registryAddresses, multiProvider),
      true,
      callCommitments.mailboxesByDomain(registryAddresses, multiProvider),
      false,
      30,
    ).registerRoutes(app, `/${Module.CallCommitments}`);
    new CCTPService({
      serviceName: Module.Cctp,
      multiProvider: new MultiProvider({}),
    }).registerRoutes(app, `/${Module.Cctp}`);
    new LayerZeroPacketService({
      serviceName: Module.LayerZero,
      multiProvider: new MultiProvider({}),
      hyperlaneService: {
        getOriginTransactionHashByMessageId: unexpectedLookup,
      },
    }).registerRoutes(app, `/${Module.LayerZero}`);
    new WormholeVaaService({
      serviceName: Module.Wormhole,
      multiProvider: new MultiProvider({}),
      vaaUrls: [CLOSED_RPC_URL],
      maxAttempts: 1,
      baseRetryDelayMs: 1,
      vaaFetcher: { fetchVaa: unexpectedLookup },
      hyperlaneService: {
        getOriginTransactionHashByMessageId: unexpectedLookup,
      },
    }).registerRoutes(app, `/${Module.Wormhole}`);
    registerNotFoundHandler(app);

    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    assert(
      address !== null && typeof address === 'object',
      'Expected a TCP server address',
    );
    context = { port: address.port, prisma };
  });

  after(async () => {
    context = undefined;
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  describe('call upload routes', () => {
    interface Case {
      name: string;
      upload: Upload;
      bodyBytes: number;
      salt: string;
    }

    const acceptedCases: Case[] = [
      {
        name: 'stores a 20,480-byte call upload',
        upload: Upload.Calls,
        bodyBytes: 20_480,
        salt: '0x' + 'a1'.repeat(32),
      },
      {
        name: 'stores a 20,480-byte calldata upload',
        upload: Upload.Calldata,
        bodyBytes: 20_480,
        salt: '0x' + 'a3'.repeat(32),
      },
    ];

    const rejectedCases: Case[] = [
      {
        name: 'rejects a 20,481-byte call upload without storing it',
        upload: Upload.Calls,
        bodyBytes: 20_481,
        salt: '0x' + 'a2'.repeat(32),
      },
      {
        name: 'rejects a 20,481-byte calldata upload without storing it',
        upload: Upload.Calldata,
        bodyBytes: 20_481,
        salt: '0x' + 'a4'.repeat(32),
      },
    ];

    for (const c of acceptedCases) {
      it(c.name, async () => {
        const { port, prisma } = suite();
        const upload = buildUpload(c.upload, c.salt);
        const body = padJson(upload.payload, c.bodyBytes);
        expect(Buffer.byteLength(body)).to.equal(c.bodyBytes);

        const response = await sendRequest(port, {
          method: 'POST',
          path: upload.path,
          body,
        });
        const stored = await isStored(prisma, c.upload, upload.commitment);

        expect(response.status).to.equal(200);
        expect(response.body).to.deep.include({
          commitment: upload.commitment,
        });
        expect(stored).to.equal(true);
      });
    }

    for (const c of rejectedCases) {
      it(c.name, async () => {
        const { port, prisma } = suite();
        const upload = buildUpload(c.upload, c.salt);
        const body = padJson(upload.payload, c.bodyBytes);
        expect(Buffer.byteLength(body)).to.equal(c.bodyBytes);

        const response = await sendRequest(port, {
          method: 'POST',
          path: upload.path,
          body,
        });
        const stored = await isStored(prisma, c.upload, upload.commitment);

        expect(response.status).to.equal(413);
        expect(response.body).to.deep.equal(PAYLOAD_TOO_LARGE);
        expect(stored).to.equal(false);
      });
    }
  });

  describe('other routes', () => {
    interface Case {
      name: string;
      path: string;
      bodyBytes: number;
      status: number;
      body: Record<string, string>;
    }

    const cases: Case[] = [
      {
        name: 'parses a 10,240-byte reveal lookup body',
        path: REVEAL_PATH,
        bodyBytes: 10_240,
        status: 401,
        body: MISSING_CCS_AUTH,
      },
      {
        name: 'rejects a 10,241-byte reveal lookup body',
        path: REVEAL_PATH,
        bodyBytes: 10_241,
        status: 413,
        body: PAYLOAD_TOO_LARGE,
      },
      {
        name: 'parses a 10,240-byte CCTP lookup body',
        path: CCTP_PATH,
        bodyBytes: 10_240,
        status: 400,
        body: MISSING_CALLDATA,
      },
      {
        name: 'rejects a 10,241-byte CCTP lookup body',
        path: CCTP_PATH,
        bodyBytes: 10_241,
        status: 413,
        body: PAYLOAD_TOO_LARGE,
      },
      {
        name: 'parses a 10,240-byte LayerZero lookup body',
        path: LAYERZERO_PATH,
        bodyBytes: 10_240,
        status: 400,
        body: MISSING_CALLDATA,
      },
      {
        name: 'rejects a 10,241-byte LayerZero lookup body',
        path: LAYERZERO_PATH,
        bodyBytes: 10_241,
        status: 413,
        body: PAYLOAD_TOO_LARGE,
      },
      {
        name: 'parses a 10,240-byte Wormhole lookup body',
        path: WORMHOLE_PATH,
        bodyBytes: 10_240,
        status: 400,
        body: MISSING_CALLDATA,
      },
      {
        name: 'rejects a 10,241-byte Wormhole lookup body',
        path: WORMHOLE_PATH,
        bodyBytes: 10_241,
        status: 413,
        body: PAYLOAD_TOO_LARGE,
      },
    ];

    for (const c of cases) {
      it(c.name, async () => {
        const { port } = suite();
        const body = padJson({}, c.bodyBytes);
        expect(Buffer.byteLength(body)).to.equal(c.bodyBytes);

        const response = await sendRequest(port, {
          method: 'POST',
          path: c.path,
          body,
        });

        expect(response.status).to.equal(c.status);
        expect(response.body).to.deep.equal(c.body);
      });
    }
  });

  it('stores and serves a four-call calldata upload over 10 KiB', async () => {
    const { port, prisma } = suite();
    const calls = [
      {
        to: '0x' + '11'.repeat(32),
        value: '1',
        data: '0x' + 'ab'.repeat(1_200),
      },
      {
        to: '0x' + '12'.repeat(32),
        value: '2',
        data: '0x' + 'cd'.repeat(1_200),
      },
      {
        to: '0x' + '13'.repeat(32),
        value: '3',
        data: '0x' + 'ef'.repeat(1_200),
      },
      {
        to: '0x' + '14'.repeat(32),
        value: '4',
        data: '0x' + '01'.repeat(1_200),
      },
    ];
    const salt = '0x' + 'b1'.repeat(32);
    const data = utils.defaultAbiCoder.encode(
      ['tuple(bytes32 to, uint256 value, bytes data)[]'],
      [calls],
    );
    const upload = calldataUpload(salt, data);
    const body = JSON.stringify(upload.payload);
    const bodyBytes = Buffer.byteLength(body);
    expect(bodyBytes).to.equal(11_415);
    expect(bodyBytes).to.be.greaterThan(10_240);

    const response = await sendRequest(port, {
      method: 'POST',
      path: upload.path,
      body,
    });
    expect(response.status).to.equal(200);
    expect(response.body).to.deep.equal({ commitment: upload.commitment });

    const [served, calldataRecord, commitmentRecord] = await Promise.all([
      signedCalldataHeaders(upload.commitment).then((headers) =>
        sendRequest(port, {
          method: 'GET',
          path: `${CALLDATA_PATH}/${upload.commitment}`,
          headers,
        }),
      ),
      prisma.calldata.findUnique({
        where: { commitment: upload.commitment },
        select: { data: true, salt: true },
      }),
      prisma.commitment.findUnique({
        where: { commitment: upload.commitment },
        select: { calls: true },
      }),
    ]);

    expect(served.status).to.equal(200);
    expect(served.body).to.include({ data, salt });
    expect(calldataRecord).to.deep.equal({ data, salt });
    assert(commitmentRecord, `Missing commitment ${upload.commitment}`);
    expect(commitmentRecord.calls).to.have.deep.members(calls);
  });
});
