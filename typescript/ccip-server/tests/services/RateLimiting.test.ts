import { expect } from 'chai';
import { utils } from 'ethers';
import Fastify, { type FastifyReply } from 'fastify';
import { pino } from 'pino';
import { Registry } from 'prom-client';
import sinon from 'sinon';

import { InterchainAccount, MultiProvider } from '@hyperlane-xyz/sdk';
import { assert, isNullish } from '@hyperlane-xyz/utils';

import { prisma } from '../../src/db.js';
import {
  CCIP_BODY_LIMIT_BYTES,
  type CcipApp,
  type CcipRequest,
} from '../../src/http.js';
import { CallCommitmentsService } from '../../src/services/CallCommitmentsService.js';
import { trustGceIngressProxy } from '../../src/utils/http.js';
import { initializeMetrics } from '../../src/utils/prometheus.js';
import { registerRateLimiting } from '../../src/utils/rateLimit.js';

const loadBalancerIp = '35.191.0.1';
const clientOneIp = '192.0.2.1';
const clientTwoIp = '192.0.2.2';
const spoofedIp = '203.0.113.1';

function registerServiceWithNoopHandlers(app: CcipApp): void {
  const handler = async (req: CcipRequest, reply: FastifyReply) => {
    return reply.code(200).send({ ip: req.ip });
  };
  const stubs = [
    sinon
      .stub(CallCommitmentsService.prototype, 'handleCommitment')
      .callsFake(handler),
    sinon
      .stub(CallCommitmentsService.prototype, 'handleCheckCommitment')
      .callsFake(handler),
    sinon
      .stub(CallCommitmentsService.prototype, 'handleCalldataPost')
      .callsFake(handler),
    sinon
      .stub(CallCommitmentsService.prototype, 'handleCalldataGet')
      .callsFake(handler),
  ];

  try {
    registerService(app);
  } finally {
    stubs.forEach((stub) => stub.restore());
  }
}

function registerService(app: CcipApp): void {
  const service = new CallCommitmentsService(
    {
      serviceName: 'callCommitments',
      multiProvider: sinon.createStubInstance(MultiProvider),
      baseUrl: 'https://example.com/callCommitments',
    },
    sinon.createStubInstance(InterchainAccount),
    [],
    new Map([[1, { interchainAccountRouter: '0x' + '01'.repeat(20) }]]),
    true,
    new Map([[1, '0x' + '02'.repeat(20)]]),
    false,
    30,
  );
  service.registerRoutes(app, '');
}

async function buildServiceApp(
  registerRoutes: (app: CcipApp) => void = registerServiceWithNoopHandlers,
): Promise<CcipApp> {
  const app = Fastify({
    bodyLimit: CCIP_BODY_LIMIT_BYTES,
    loggerInstance: pino({ level: 'silent' }),
    requestTimeout: 300_000,
    trustProxy: trustGceIngressProxy,
  });
  await registerRateLimiting(app);
  registerRoutes(app);
  return app;
}

async function startTestServer() {
  const app = await buildServiceApp();

  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  assert(
    !isNullish(address) && typeof address !== 'string',
    'Expected TCP server address',
  );
  const { port } = address;

  return {
    app,
    request: (
      method: 'GET' | 'POST',
      path: string,
      clientIp: string,
      suppliedXff?: string,
    ) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
          'X-Forwarded-For': [suppliedXff, clientIp, loadBalancerIp]
            .filter(Boolean)
            .join(', '),
        },
      }),
  };
}

describe('Call commitments rate limiting', () => {
  let register: Registry;

  beforeEach(() => {
    register = new Registry();
    initializeMetrics(register);
  });

  afterEach(() => sinon.restore());

  it('isolates clients behind the GCE ingress', async () => {
    const { app, request } = await startTestServer();

    try {
      const firstResponse = await request(
        'POST',
        '/calls',
        clientOneIp,
        spoofedIp,
      );
      expect(firstResponse.status).to.equal(200);
      expect(await firstResponse.json()).to.deep.equal({ ip: clientOneIp });
      expect(firstResponse.headers.get('ratelimit-policy')).to.equal('20;w=60');

      for (let i = 1; i < 20; i += 1) {
        expect((await request('POST', '/calls', clientOneIp)).status).to.equal(
          200,
        );
      }

      expect((await request('POST', '/calls', clientOneIp)).status).to.equal(
        429,
      );
      expect(
        await (await request('POST', '/calls', clientOneIp)).json(),
      ).to.deep.equal({ error: 'Too many requests' });
      expect((await request('POST', '/calls', clientTwoIp)).status).to.equal(
        200,
      );
    } finally {
      await app.close();
    }
  });

  it('groups IPv6 clients by /56', async () => {
    const { app, request } = await startTestServer();

    try {
      for (let i = 0; i < 20; i += 1) {
        expect(
          (await request('POST', '/calls', '2001:db8:1234:5600::1')).status,
        ).to.equal(200);
      }
      expect(
        (await request('POST', '/calls', '2001:db8:1234:56ff::1')).status,
      ).to.equal(429);
    } finally {
      await app.close();
    }
  });

  it('ignores forwarding headers from untrusted direct peers', async () => {
    const app = Fastify({ trustProxy: trustGceIngressProxy });
    app.get('/', async (request) => ({ ip: request.ip }));
    try {
      const response = await app.inject({
        headers: { 'x-forwarded-for': `${clientOneIp}, ${loadBalancerIp}` },
        method: 'GET',
        remoteAddress: '203.0.113.10',
        url: '/',
      });
      expect(response.json()).to.deep.equal({ ip: '203.0.113.10' });
    } finally {
      await app.close();
    }
  });

  it('uses independent read and write buckets', async () => {
    const { app, request } = await startTestServer();

    try {
      for (let i = 0; i < 20; i += 1) {
        expect((await request('POST', '/calls', clientOneIp)).status).to.equal(
          200,
        );
      }

      expect((await request('POST', '/calldata', clientOneIp)).status).to.equal(
        429,
      );
      expect(
        (await request('GET', '/calls/0xcommitment', clientOneIp)).status,
      ).to.equal(200);
    } finally {
      await app.close();
    }
  });

  it('records bounded method and route labels', async () => {
    const { app, request } = await startTestServer();

    try {
      for (let i = 0; i <= 20; i += 1) {
        await request('GET', '/calldata/0xcommitment', clientOneIp);
      }

      expect(await register.metrics()).to.include(
        'hyperlane_offchain_lookup_server_rate_limited_requests{method="GET",route="/calldata/:commitment"} 1',
      );
    } finally {
      await app.close();
    }
  });
});

class StatusError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

function jsonBodyOfBytes(bytes: number): string {
  const envelope = JSON.stringify({ data: '0x' });
  const body = JSON.stringify({
    data: '0x' + 'a'.repeat(bytes - envelope.length),
  });
  assert(Buffer.byteLength(body) === bytes, `Expected a ${bytes}-byte body`);
  return body;
}

describe('Request body limits', () => {
  interface Case {
    name: string;
    path: string;
    bodyBytes: number;
    statusCode: number;
    body: Record<string, string>;
  }

  const cases: Case[] = [
    {
      name: 'accepts a 20 KiB call upload body',
      path: '/calls',
      bodyBytes: 20_480,
      statusCode: 200,
      body: { ip: '127.0.0.1' },
    },
    {
      name: 'rejects a call upload body over 20 KiB',
      path: '/calls',
      bodyBytes: 20_481,
      statusCode: 413,
      body: { error: 'Payload too large' },
    },
    {
      name: 'accepts a 20 KiB calldata upload body',
      path: '/calldata',
      bodyBytes: 20_480,
      statusCode: 200,
      body: { ip: '127.0.0.1' },
    },
    {
      name: 'rejects a calldata upload body over 20 KiB',
      path: '/calldata',
      bodyBytes: 20_481,
      statusCode: 413,
      body: { error: 'Payload too large' },
    },
    {
      name: 'parses a 10 KiB body on another route',
      path: '/getCallsFromRevealMessage',
      bodyBytes: 10_240,
      statusCode: 401,
      body: { error: 'Invalid or missing CCS authentication' },
    },
    {
      name: 'rejects a body over 10 KiB on another route',
      path: '/getCallsFromRevealMessage',
      bodyBytes: 10_241,
      statusCode: 413,
      body: { error: 'Payload too large' },
    },
  ];

  afterEach(() => sinon.restore());

  for (const c of cases) {
    it(c.name, async () => {
      const app = await buildServiceApp();
      try {
        const response = await app.inject({
          headers: { 'content-type': 'application/json' },
          method: 'POST',
          payload: jsonBodyOfBytes(c.bodyBytes),
          url: c.path,
        });
        expect(response.statusCode).to.equal(c.statusCode);
        expect(response.json()).to.deep.equal(c.body);
      } finally {
        await app.close();
      }
    });
  }

  it('stores a four-call calldata upload over 10 KiB', async () => {
    const salt = '0x' + '33'.repeat(32);
    const data = utils.defaultAbiCoder.encode(
      ['tuple(bytes32 to, uint256 value, bytes data)[]'],
      [
        [1, 2, 3, 4].map((index) => ({
          to: '0x' + '11'.repeat(32),
          value: index,
          data: '0x' + 'ab'.repeat(1_800),
        })),
      ],
    );
    const commitment = utils.keccak256(utils.concat([salt, data]));
    const payload = JSON.stringify({
      commitment,
      originDomain: 1,
      data,
      salt,
      destinationAccount: '0x' + '22'.repeat(32),
    });
    const payloadBytes = Buffer.byteLength(payload);
    expect(payloadBytes).to.be.greaterThan(10_240);
    expect(payloadBytes).to.be.at.most(20_480);

    const calldataUpsert = sinon.stub().callsFake(async ({ create }) => create);
    const commitmentUpsert = sinon
      .stub()
      .callsFake(async ({ create }) => create);
    sinon.stub(prisma, '$transaction').value(
      sinon.stub().callsFake(async (write) =>
        write({
          calldata: { upsert: calldataUpsert },
          commitment: { upsert: commitmentUpsert },
        }),
      ),
    );
    const app = await buildServiceApp(registerService);
    try {
      const response = await app.inject({
        headers: { 'content-type': 'application/json' },
        method: 'POST',
        payload,
        url: '/calldata',
      });
      expect(response.statusCode).to.equal(200);
      expect(response.json()).to.deep.equal({ commitment });
      expect(calldataUpsert.firstCall.args[0].create.data).to.equal(data);
      expect(commitmentUpsert.firstCall.args[0].create.calls).to.have.length(4);
    } finally {
      await app.close();
    }
  });
});

describe('Request error responses', () => {
  interface ParseCase {
    name: string;
    contentType: string;
    payload: string;
    statusCode: number;
    error: string;
  }

  const parseCases: ParseCase[] = [
    {
      name: 'answers malformed JSON with 400',
      contentType: 'application/json',
      payload: '{"data":',
      statusCode: 400,
      error: 'Bad request',
    },
    {
      name: 'answers an empty JSON body with 400',
      contentType: 'application/json',
      payload: '',
      statusCode: 400,
      error: 'Bad request',
    },
    {
      name: 'answers an unsupported content type with 415',
      contentType: 'application/xml',
      payload: '<data/>',
      statusCode: 415,
      error: 'Unsupported media type',
    },
  ];

  afterEach(() => sinon.restore());

  for (const c of parseCases) {
    it(c.name, async () => {
      const app = await buildServiceApp();
      try {
        const response = await app.inject({
          headers: { 'content-type': c.contentType },
          method: 'POST',
          payload: c.payload,
          url: '/calldata',
        });
        expect(response.statusCode).to.equal(c.statusCode);
        expect(response.json()).to.deep.equal({ error: c.error });
      } finally {
        await app.close();
      }
    });
  }

  interface ThrownCase {
    name: string;
    thrown: Error;
    statusCode: number;
    error: string;
  }

  const thrownCases: ThrownCase[] = [
    {
      name: 'returns a generic response for unexpected errors',
      thrown: new Error('sensitive internal detail'),
      statusCode: 500,
      error: 'Internal server error',
    },
    {
      name: 'returns a generic response for server errors with a status',
      thrown: new StatusError('sensitive internal detail', 503),
      statusCode: 500,
      error: 'Internal server error',
    },
    {
      name: 'returns the status of client errors without their message',
      thrown: new StatusError('sensitive internal detail', 422),
      statusCode: 422,
      error: 'Bad request',
    },
  ];

  for (const c of thrownCases) {
    it(c.name, async () => {
      const app = Fastify({ loggerInstance: pino({ level: 'silent' }) });
      await registerRateLimiting(app);
      app.get('/failure', async () => {
        throw c.thrown;
      });
      try {
        const response = await app.inject({ method: 'GET', url: '/failure' });
        expect(response.statusCode).to.equal(c.statusCode);
        expect(response.json()).to.deep.equal({ error: c.error });
        expect(response.body).not.to.include('sensitive internal detail');
      } finally {
        await app.close();
      }
    });
  }
});
