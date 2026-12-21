import { expect } from 'chai';
import { describe, it } from 'mocha';

import {
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_NOT_FOUND,
  SolanaError,
  isSolanaError,
} from '@solana/errors';
import {
  type Address,
  type RpcResponse,
  type RpcTransport,
  address,
  createSolanaRpcFromTransport,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  isJsonRpcPayload,
} from '@solana/kit';

import { assert } from '@hyperlane-xyz/utils';

import {
  queryProgramVersion,
  queryProgramVersionWithOwnerFallback,
} from './version-query.js';

const PROGRAM = address('2gqSMt66ZABt82TTQgrdxf7tJ4eQpLuYj6N29ieBQrH2');
const OWNER = address('4U8MZmUnwVb3rEsuX7xZcHjm3Jb4oCv1N8rwh6R1TKFV');
const FALLBACK_PAYER = '9bRSUPjfS3xS6n5EfkJzHFTRDa4AHLda8BU2pP4HoWnf';

const VERSION = '1.2.3';

interface SimulatedResult {
  err: unknown;
  returnData: { programId: string; data: [string, 'base64'] } | null;
}

interface ThrowStep {
  throws: unknown;
}

type SimStep = SimulatedResult | ThrowStep;

function encodeVersionReturnData(version: string): string {
  const str = Buffer.from(version, 'utf8');
  const out = Buffer.alloc(4 + str.length + 1);
  out.writeUInt32LE(str.length, 0);
  str.copy(out, 4);
  out[4 + str.length] = 0xff;
  return out.toString('base64');
}

function versionResult(): SimulatedResult {
  return {
    err: null,
    returnData: {
      programId: PROGRAM,
      data: [encodeVersionReturnData(VERSION), 'base64'],
    },
  };
}

function accountNotFound(): SimulatedResult {
  return { err: 'AccountNotFound', returnData: null };
}

function insufficientFunds(): SimulatedResult {
  return { err: 'InsufficientFundsForFee', returnData: null };
}

function preVersioned(): SimulatedResult {
  return {
    err: { InstructionError: [0, 'InvalidInstructionData'] },
    returnData: null,
  };
}

function rateLimited(): SolanaError<
  typeof SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR
> {
  return new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
    headers: new Headers(),
    message: '',
    statusCode: 429,
  });
}

function decodeFeePayer(base64Tx: string): Address {
  const { messageBytes } = getTransactionDecoder().decode(
    Buffer.from(base64Tx, 'base64'),
  );
  const [feePayer] =
    getCompiledTransactionMessageDecoder().decode(messageBytes).staticAccounts;
  assert(feePayer, 'Simulated transaction has no fee payer');
  return feePayer;
}

function createSimulationRpc(steps: SimStep[], payers: Address[]) {
  return createSolanaRpcFromTransport(
    async <TResponse>({
      payload,
    }: Parameters<RpcTransport>[0]): Promise<RpcResponse<TResponse>> => {
      assert(isJsonRpcPayload(payload), 'Expected a JSON-RPC payload');
      assert(
        payload.method === 'simulateTransaction',
        'Expected simulateTransaction',
      );
      assert(Array.isArray(payload.params), 'Expected positional params');
      const [base64Tx] = payload.params;
      assert(typeof base64Tx === 'string', 'Expected base64 transaction');
      payers.push(decodeFeePayer(base64Tx));

      const step = steps.shift();
      assert(step, 'Unexpected extra simulateTransaction call');
      if ('throws' in step) throw step.throws;

      // CAST: RpcTransport is generic over every RPC method response, but this
      // test transport rejects every method except simulateTransaction above
      // and returns that method's response shape.
      return {
        id: '0',
        jsonrpc: '2.0',
        result: {
          context: { slot: 1 },
          value: {
            accounts: null,
            err: step.err,
            logs: [],
            returnData: step.returnData,
            unitsConsumed: 0,
          },
        },
      } as TResponse;
    },
  );
}

describe('queryProgramVersionWithOwnerFallback', () => {
  interface Case {
    name: string;
    owner: Address | null;
    allowFailure: boolean;
    /** `transportError` is built per test so its identity can be asserted. */
    steps: (transportError: unknown) => SimStep[];
    expected: { version: string | null } | { rethrowsTransportError: true };
    expectedPayers: readonly string[];
  }

  const cases: Case[] = [
    {
      name: 'returns the owner-paid version without a fallback simulation',
      owner: OWNER,
      allowFailure: false,
      steps: () => [versionResult()],
      expected: { version: VERSION },
      expectedPayers: [OWNER],
    },
    {
      name: 'falls back when the owner account does not exist',
      owner: OWNER,
      allowFailure: false,
      steps: () => [accountNotFound(), versionResult()],
      expected: { version: VERSION },
      expectedPayers: [OWNER, FALLBACK_PAYER],
    },
    {
      name: 'falls back when the owner cannot pay the fee',
      owner: OWNER,
      allowFailure: false,
      steps: () => [insufficientFunds(), versionResult()],
      expected: { version: VERSION },
      expectedPayers: [OWNER, FALLBACK_PAYER],
    },
    {
      name: 'returns null for a pre-versioned program without a fallback simulation',
      owner: OWNER,
      allowFailure: false,
      steps: () => [preVersioned()],
      expected: { version: null },
      expectedPayers: [OWNER],
    },
    {
      name: 'uses only the fallback payer when the owner is null',
      owner: null,
      allowFailure: false,
      steps: () => [versionResult()],
      expected: { version: VERSION },
      expectedPayers: [FALLBACK_PAYER],
    },
    {
      name: 'uses only the fallback payer when the program owns itself',
      owner: PROGRAM,
      allowFailure: false,
      steps: () => [versionResult()],
      expected: { version: VERSION },
      expectedPayers: [FALLBACK_PAYER],
    },
    {
      name: 'propagates an owner-path transport error without a fallback simulation',
      owner: OWNER,
      allowFailure: false,
      steps: (transportError) => [{ throws: transportError }],
      expected: { rethrowsTransportError: true },
      expectedPayers: [OWNER],
    },
    {
      name: 'returns null on an owner-path transport error when allowFailure is set',
      owner: OWNER,
      allowFailure: true,
      steps: (transportError) => [{ throws: transportError }],
      expected: { version: null },
      expectedPayers: [OWNER],
    },
    {
      name: 'propagates a fallback-path transport error',
      owner: OWNER,
      allowFailure: false,
      steps: (transportError) => [
        accountNotFound(),
        { throws: transportError },
      ],
      expected: { rethrowsTransportError: true },
      expectedPayers: [OWNER, FALLBACK_PAYER],
    },
    {
      name: 'returns null on a fallback-path transport error when allowFailure is set',
      owner: OWNER,
      allowFailure: true,
      steps: (transportError) => [
        accountNotFound(),
        { throws: transportError },
      ],
      expected: { version: null },
      expectedPayers: [OWNER, FALLBACK_PAYER],
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const payers: Address[] = [];
      const transportError = rateLimited();
      const rpc = createSimulationRpc(c.steps(transportError), payers);

      const query = queryProgramVersionWithOwnerFallback(
        rpc,
        PROGRAM,
        c.owner,
        {
          allowFailure: c.allowFailure,
        },
      );

      if ('rethrowsTransportError' in c.expected) {
        let caught: unknown;
        try {
          await query;
        } catch (error) {
          caught = error;
        }
        expect(caught).to.equal(transportError);
      } else {
        expect(await query).to.equal(c.expected.version);
      }
      expect(payers).to.deep.equal(c.expectedPayers);
    });
  }
});

describe('queryProgramVersion', () => {
  it('throws the simulation error for a non-pre-versioned failure', async () => {
    const payers: Address[] = [];
    const rpc = createSimulationRpc([accountNotFound()], payers);

    let caught: unknown;
    try {
      await queryProgramVersion(rpc, PROGRAM, OWNER);
    } catch (error) {
      caught = error;
    }

    expect(
      isSolanaError(caught, SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_NOT_FOUND),
    ).to.equal(true);
    expect(payers).to.deep.equal([OWNER]);
  });

  it('returns null for a pre-versioned program', async () => {
    const rpc = createSimulationRpc([preVersioned()], []);

    expect(await queryProgramVersion(rpc, PROGRAM, OWNER)).to.equal(null);
  });
});
