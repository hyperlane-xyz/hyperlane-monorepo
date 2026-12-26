import type { Interface } from '@ethersproject/abi';
import { expect } from 'chai';
import Fastify from 'fastify';
import { pino } from 'pino';
import sinon from 'sinon';

import {
  CctpService__factory,
  Mailbox__factory,
  OpL2toL1Service__factory,
} from '@hyperlane-xyz/core';

import { type CcipApp, MAX_CCIP_PARAMETER_LENGTH } from '../../src/http.js';
import { OPStackService } from '../../src/services/OPStackService.js';
import { VaaPendingError } from '../../src/services/WormholeVaaFetcher.js';
import {
  ABI_ROUTE_OPTIONS,
  type AbiRoute,
  createAbiHandler,
} from '../../src/utils/abiHandler.js';
import {
  AttestationPendingError,
  CommitmentAccessDeniedError,
  RevealPending,
  RevealPendingError,
} from '../../src/utils/errors.js';
import { RpcUnavailableError } from '../../src/utils/rpcErrors.js';
import {
  captureLogger,
  nonCanonicalCallData,
  respondWithAbiError,
} from '../utils/abiHandler.js';

const SECRET_HOST = 'secret-host.invalid';
const SECRET_PATH = 'apikey-SECRET123';
const ETHERS_SERVER_ERROR =
  'missing response (requestBody="{\\"method\\":\\"eth_call\\"}", requestMethod="POST", ' +
  `serverError={"errno":-3008,"code":"ENOTFOUND","syscall":"getaddrinfo","hostname":"${SECRET_HOST}"}, ` +
  `url="https://${SECRET_HOST}/${SECRET_PATH}", code=SERVER_ERROR, version=web/5.8.0)`;
const VAA_ID = `2/${'00'.repeat(32)}/7`;
const ERROR_LOG = 'Error in ABI handler';
const PENDING_LOG = 'Lookup pending';
const CCTP_PENDING_LOG = 'CCTP attestation pending';
const DEBUG_LEVEL = 20;
const WARN_LEVEL = 40;
const IGNORED_BODY_FIELD = 'ignored-body-field-marker';
const sender = '0x' + '03'.repeat(20);
const canonical = CctpService__factory.createInterface().encodeFunctionData(
  'getCCTPAttestation',
  ['0x1234'],
);

async function cctpApp(logger = pino({ level: 'silent' })) {
  const service = sinon.stub().resolves(['0x12', '0x34']);
  const app: CcipApp = Fastify({
    loggerInstance: logger,
    routerOptions: { maxParamLength: MAX_CCIP_PARAMETER_LENGTH },
  });
  const handler = createAbiHandler(
    CctpService__factory,
    'getCCTPAttestation',
    service,
  );
  app.post<AbiRoute>('/', ABI_ROUTE_OPTIONS, handler);
  app.get<AbiRoute>('/:sender/:callData.json', ABI_ROUTE_OPTIONS, handler);
  await app.ready();
  return { app, service };
}

describe('ABI handler error responses', () => {
  it('rejects incompatible ABI inputs at registration', () => {
    expect(() =>
      createAbiHandler(Mailbox__factory, 'owner', async () => '0x'),
    ).to.throw('Expected a single bytes argument for owner');
  });

  it('passes the entire decoded message to both OP Stack withdrawal lookups', async () => {
    // Restore the methods without constructing live RPC providers.
    const sandbox = sinon.createSandbox();
    const service = sandbox.createStubInstance(OPStackService);
    sandbox.restore();
    const lookup = sandbox
      .stub(service, 'getWithdrawalAndProofFromMessage')
      .rejects(new Error('no proof'));
    const { logger } = captureLogger();
    const app: CcipApp = Fastify({ loggerInstance: logger });
    try {
      service.registerRoutes(app, '');
      const abi: Interface = OpL2toL1Service__factory.createInterface();
      for (const name of ['getWithdrawalProof', 'getFinalizeWithdrawalTx']) {
        const data = abi.encodeFunctionData(name, ['0x1234']);
        const response = await app.inject({
          method: 'POST',
          url: `/${name}`,
          payload: { data },
        });
        expect(response.statusCode).to.equal(500);
      }
      expect(lookup.getCalls().map(({ args }) => args[0])).to.deep.equal([
        '0x1234',
        '0x1234',
      ]);
    } finally {
      sandbox.restore();
      await app.close();
    }
  });

  interface Case {
    name: string;
    error: Error;
    statusCode: number;
    body: { error: string };
    /** The handler's one log line for the error, if any. */
    handlerLog?:
      | typeof ERROR_LOG
      | typeof PENDING_LOG
      | typeof CCTP_PENDING_LOG;
  }
  const cases: Case[] = [
    {
      name: 'returns a fixed body for an unavailable RPC',
      error: new RpcUnavailableError(new Error(ETHERS_SERVER_ERROR)),
      statusCode: 500,
      body: { error: 'Internal server error' },
      handlerLog: ERROR_LOG,
    },
    {
      name: 'returns a fixed body for an ordinary error',
      error: new Error(`call to https://${SECRET_HOST}/${SECRET_PATH} failed`),
      statusCode: 500,
      body: { error: 'Internal server error' },
      handlerLog: ERROR_LOG,
    },
    {
      name: 'returns the message of a pending CCTP attestation',
      error: new AttestationPendingError(),
      statusCode: 500,
      body: { error: 'CCTP attestation is pending' },
      handlerLog: CCTP_PENDING_LOG,
    },
    {
      name: 'returns the message of a pending Wormhole VAA',
      error: new VaaPendingError(VAA_ID),
      statusCode: 500,
      body: { error: `VAA ${VAA_ID} is pending Guardian signatures` },
      handlerLog: PENDING_LOG,
    },
    {
      name: 'returns the message of a reveal awaiting its commitment upload',
      error: new RevealPendingError(RevealPending.Commitment),
      statusCode: 500,
      body: { error: 'Commitment upload is pending' },
      handlerLog: PENDING_LOG,
    },
    {
      name: 'returns the message of a reveal awaiting its origin receipt',
      error: new RevealPendingError(RevealPending.OriginReceipt),
      statusCode: 500,
      body: { error: 'Origin transaction receipt is pending' },
      handlerLog: PENDING_LOG,
    },
    {
      name: 'returns the message of a reveal awaiting a chain read',
      error: new RevealPendingError(RevealPending.ChainRead),
      statusCode: 500,
      body: { error: 'Chain read is pending' },
      handlerLog: PENDING_LOG,
    },
    {
      name: 'returns the message of a denied commitment read',
      error: new CommitmentAccessDeniedError(),
      statusCode: 403,
      body: { error: 'Signer not authorized for this commitment' },
    },
  ];
  for (const c of cases) {
    it(c.name, async () => {
      const { response, lines } = await respondWithAbiError(c.error, 'debug');
      expect(response.statusCode).to.equal(c.statusCode);
      expect(response.json()).to.deep.equal(c.body);
      for (const text of [response.body, ...lines]) {
        expect(text).to.not.include(SECRET_HOST);
        expect(text).to.not.include(SECRET_PATH);
      }
      const errorLines = lines.filter((line) => line.includes(ERROR_LOG));
      const pendingLines = lines
        .filter(
          (line) =>
            line.includes(PENDING_LOG) || line.includes(CCTP_PENDING_LOG),
        )
        .map((line): unknown => JSON.parse(line));
      expect(errorLines).to.have.length(c.handlerLog === ERROR_LOG ? 1 : 0);
      expect(pendingLines).to.have.length(
        c.handlerLog === PENDING_LOG || c.handlerLog === CCTP_PENDING_LOG
          ? 1
          : 0,
      );
      for (const entry of pendingLines) {
        expect(entry).to.have.property('msg', c.handlerLog);
        expect(entry).to.have.property('level', DEBUG_LEVEL);
        expect(entry).to.have.property('error', c.body.error);
      }
    });
  }

  it('logs the redacted RPC error with its stack frames', async () => {
    const { lines } = await respondWithAbiError(
      new RpcUnavailableError(new Error(ETHERS_SERVER_ERROR)),
    );
    const handlerErrors = lines
      .filter((line) => line.includes('Error in ABI handler'))
      .map((line): unknown => JSON.parse(line));
    expect(handlerErrors).to.have.length(1);
    const [entry] = handlerErrors;
    expect(entry).to.be.an('object');
    expect(entry).to.have.property('error').that.includes('<redacted-url>');
    expect(entry).to.have.property('error').that.includes('code=SERVER_ERROR');
    expect(entry)
      .to.have.property('error')
      .that.includes('"hostname":"<redacted-host>"');
    expect(entry).to.have.property('stack').that.includes('AbiHandler.test.ts');
  });
});

describe('ABI handler call data canonicality', () => {
  const NON_CANONICAL_LOG = 'Non-canonical callData in request';
  const MISSING_CALL_DATA_LOG = 'Missing callData in request';

  it('serves canonical call data with the decoded message', async () => {
    const { app, service } = await cctpApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/',
        payload: { data: canonical },
      });
      expect(response.statusCode).to.equal(200);
      sinon.assert.calledOnce(service);
      expect(service.firstCall.args[0]).to.equal('0x1234');
    } finally {
      await app.close();
    }
  });

  for (const c of nonCanonicalCallData(canonical)) {
    it(`rejects call data with ${c.name}, logging only the request ID`, async () => {
      const { logger, lines } = captureLogger('warn');
      const { app, service } = await cctpApp(logger);
      try {
        const response = await app.inject({
          method: 'POST',
          url: '/',
          payload: { data: c.data, note: IGNORED_BODY_FIELD },
        });
        expect(response.statusCode).to.equal(400);
        expect(response.json()).to.deep.equal({
          error: 'Non-canonical callData',
        });
        sinon.assert.notCalled(service);
        const warnings = lines
          .filter((line) => line.includes(NON_CANONICAL_LOG))
          .map((line): unknown => JSON.parse(line));
        expect(warnings).to.have.length(1);
        const [entry] = warnings;
        expect(entry).to.have.property('level', WARN_LEVEL);
        expect(entry).to.have.property('requestId');
        expect(entry).to.not.have.property('reqBody');
        for (const line of lines) {
          expect(line).to.not.include(IGNORED_BODY_FIELD);
        }
      } finally {
        await app.close();
      }
    });
  }

  it('rejects a request without call data, logging only the request ID', async () => {
    const { logger, lines } = captureLogger('warn');
    const { app, service } = await cctpApp(logger);
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/',
        payload: { note: IGNORED_BODY_FIELD },
      });
      expect(response.statusCode).to.equal(400);
      expect(response.json()).to.deep.equal({ error: 'Missing callData' });
      sinon.assert.notCalled(service);
      const warnings = lines
        .filter((line) => line.includes(MISSING_CALL_DATA_LOG))
        .map((line): unknown => JSON.parse(line));
      expect(warnings).to.have.length(1);
      const [entry] = warnings;
      expect(entry).to.have.property('level', WARN_LEVEL);
      expect(entry).to.have.property('requestId');
      expect(entry).to.not.have.property('reqBody');
      for (const line of lines) {
        expect(line).to.not.include(IGNORED_BODY_FIELD);
      }
    } finally {
      await app.close();
    }
  });

  it('rejects non-canonical call data in the request path', async () => {
    const { app, service } = await cctpApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/${sender}/${canonical}00.json`,
      });
      expect(response.statusCode).to.equal(400);
      expect(response.json()).to.deep.equal({
        error: 'Non-canonical callData',
      });
      sinon.assert.notCalled(service);

      const canonicalResponse = await app.inject({
        method: 'GET',
        url: `/${sender}/${canonical}.json`,
      });
      expect(canonicalResponse.statusCode).to.equal(200);
      sinon.assert.calledOnce(service);
    } finally {
      await app.close();
    }
  });
});
