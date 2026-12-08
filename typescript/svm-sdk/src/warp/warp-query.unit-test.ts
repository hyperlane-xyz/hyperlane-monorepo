import { expect } from 'chai';
import { describe, it } from 'mocha';

import {
  type RpcResponse,
  type RpcTransport,
  address,
  createSolanaRpcFromTransport,
  isJsonRpcPayload,
} from '@solana/kit';
import { SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';

import { assert } from '@hyperlane-xyz/utils';

import { SvmWarpTokenType, detectWarpTokenType } from './warp-query.js';

const PROGRAM = address('4QwSwNriKPrz8DLW4ju5uxC2TN5cksJx6tPUPj7DGLAW');

// Type-specific PDAs of PROGRAM, in the order detectWarpTokenType requests them.
const NATIVE_COLLATERAL_PDA = 'mQ2Z9uZ2vYyB7Fact6k73jYhDBMLcAP3L8SUcMHSjEa';
const SYNTHETIC_MINT_PDA = 'Hkzv4fmoZXkNRadasFXkr8e29nJKVRaXMut61QBXd6Mr';
const ESCROW_PDA = '8onzmr8xEgk5LYG1221bLNTDDcSwAgbN74HSUJeWTUsT';
const CC_STATE_PDA = 'Bc8fccJmPykq5P3LERFT1iZ6n7zzYwH48VRnChZ9VNs4';

interface RpcCall {
  method: string;
  addresses: unknown;
}

function createAccountsRpc(
  accounts: ReadonlyMap<string, Uint8Array>,
  calls: RpcCall[],
) {
  return createSolanaRpcFromTransport(
    async <TResponse>({
      payload,
    }: Parameters<RpcTransport>[0]): Promise<RpcResponse<TResponse>> => {
      assert(isJsonRpcPayload(payload), 'Expected a JSON-RPC payload');
      assert(Array.isArray(payload.params), 'Expected positional params');
      const [requested] = payload.params;
      calls.push({ method: payload.method, addresses: requested });
      assert(
        payload.method === 'getMultipleAccounts',
        'Expected getMultipleAccounts',
      );
      assert(Array.isArray(requested), 'Expected an address list');

      // CAST: RpcTransport is generic over every RPC method response, but this
      // test transport rejects every method except getMultipleAccounts above
      // and returns that method's response shape.
      return {
        id: '0',
        jsonrpc: '2.0',
        result: {
          context: { slot: 1 },
          value: requested.map((requestedAddress) => {
            assert(typeof requestedAddress === 'string', 'Expected address');
            const data = accounts.get(requestedAddress);
            return data
              ? {
                  data: [Buffer.from(data).toString('base64'), 'base64'],
                  executable: false,
                  lamports: 1_000_000,
                  owner: SYSTEM_PROGRAM_ADDRESS,
                  rentEpoch: 0,
                  space: data.length,
                }
              : null;
          }),
        },
      } as TResponse;
    },
  );
}

describe('detectWarpTokenType', () => {
  const someData = () => new Uint8Array([1, 2, 3]);

  interface Case {
    name: string;
    accounts: () => ReadonlyMap<string, Uint8Array>;
    expected: { type: SvmWarpTokenType } | { error: string };
  }

  const cases: Case[] = [
    {
      name: 'detects native from a 0-byte native collateral PDA',
      accounts: () => new Map([[NATIVE_COLLATERAL_PDA, new Uint8Array(0)]]),
      expected: { type: SvmWarpTokenType.Native },
    },
    {
      name: 'detects synthetic from the mint PDA',
      accounts: () => new Map([[SYNTHETIC_MINT_PDA, someData()]]),
      expected: { type: SvmWarpTokenType.Synthetic },
    },
    {
      name: 'detects collateral from the escrow PDA',
      accounts: () => new Map([[ESCROW_PDA, someData()]]),
      expected: { type: SvmWarpTokenType.Collateral },
    },
    {
      name: 'detects cross-collateral from escrow plus CC state PDAs',
      accounts: () =>
        new Map([
          [ESCROW_PDA, someData()],
          [CC_STATE_PDA, someData()],
        ]),
      expected: { type: SvmWarpTokenType.CrossCollateral },
    },
    {
      name: 'throws when no type-specific PDA exists',
      accounts: () => new Map(),
      expected: { error: 'no type-specific PDA found' },
    },
    {
      name: 'throws when multiple type-specific PDAs exist',
      accounts: () =>
        new Map([
          [NATIVE_COLLATERAL_PDA, new Uint8Array(0)],
          [SYNTHETIC_MINT_PDA, someData()],
        ]),
      expected: { error: 'Ambiguous warp token type' },
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const calls: RpcCall[] = [];
      const rpc = createAccountsRpc(c.accounts(), calls);

      if ('error' in c.expected) {
        let caught: unknown;
        try {
          await detectWarpTokenType(rpc, PROGRAM);
        } catch (error) {
          caught = error;
        }
        assert(caught instanceof Error, 'Expected detection to throw');
        expect(caught.message).to.include(c.expected.error);
      } else {
        expect(await detectWarpTokenType(rpc, PROGRAM)).to.equal(
          c.expected.type,
        );
      }

      expect(calls).to.deep.equal([
        {
          method: 'getMultipleAccounts',
          addresses: [
            NATIVE_COLLATERAL_PDA,
            SYNTHETIC_MINT_PDA,
            ESCROW_PDA,
            CC_STATE_PDA,
          ],
        },
      ]);
    });
  }
});
