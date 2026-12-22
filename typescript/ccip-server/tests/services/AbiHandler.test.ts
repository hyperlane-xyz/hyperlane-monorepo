import type { Interface } from '@ethersproject/abi';
import { expect } from 'chai';

import Fastify from 'fastify';
import sinon from 'sinon';
import {
  Mailbox__factory,
  OpL2toL1Service__factory,
} from '@hyperlane-xyz/core';
import { createAbiHandler } from '../../src/utils/abiHandler.js';
import type { CcipApp } from '../../src/http.js';
import { OPStackService } from '../../src/services/OPStackService.js';
import { VaaPendingError } from '../../src/services/WormholeVaaFetcher.js';
import {
  AttestationPendingError,
  CommitmentAccessDeniedError,
} from '../../src/utils/errors.js';
import { RpcUnavailableError } from '../../src/utils/rpcErrors.js';
import { captureLogger, respondWithAbiError } from '../utils/abiHandler.js';

const SECRET_HOST = 'secret-host.invalid';
const SECRET_PATH = 'apikey-SECRET123';
const ETHERS_SERVER_ERROR =
  'missing response (requestBody="{\\"method\\":\\"eth_call\\"}", requestMethod="POST", ' +
  `serverError={"errno":-3008,"code":"ENOTFOUND","syscall":"getaddrinfo","hostname":"${SECRET_HOST}"}, ` +
  `url="https://${SECRET_HOST}/${SECRET_PATH}", code=SERVER_ERROR, version=web/5.8.0)`;
const VAA_ID = `2/${'00'.repeat(32)}/7`;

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
  }
  const cases: Case[] = [
    {
      name: 'returns a fixed body for an unavailable RPC',
      error: new RpcUnavailableError(new Error(ETHERS_SERVER_ERROR)),
      statusCode: 500,
      body: { error: 'Internal server error' },
    },
    {
      name: 'returns a fixed body for an ordinary error',
      error: new Error(`call to https://${SECRET_HOST}/${SECRET_PATH} failed`),
      statusCode: 500,
      body: { error: 'Internal server error' },
    },
    {
      name: 'returns the message of a pending CCTP attestation',
      error: new AttestationPendingError(),
      statusCode: 500,
      body: { error: 'CCTP attestation is pending' },
    },
    {
      name: 'returns the message of a pending Wormhole VAA',
      error: new VaaPendingError(VAA_ID),
      statusCode: 500,
      body: { error: `VAA ${VAA_ID} is pending Guardian signatures` },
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
