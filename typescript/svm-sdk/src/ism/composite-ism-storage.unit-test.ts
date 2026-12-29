import {
  type Address,
  type ReadonlyUint8Array,
  type RpcTransport,
  AccountRole,
  address as parseAddress,
  createSolanaRpcFromTransport,
  isJsonRpcPayload,
} from '@solana/kit';
import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { describe, it } from 'mocha';

import { assert } from '@hyperlane-xyz/utils';

import {
  type CompositeIsmStorage,
  encodeCompositeIsmStorageAccount,
} from '../accounts/composite-ism.js';
import type { SvmSigner } from '../clients/signer.js';
import { SYSTEM_PROGRAM_ADDRESS } from '../constants.js';
import { decodeCompositeIsmInstructionKind } from '../instructions/composite-ism.js';
import { deriveCompositeIsmStoragePda } from '../pda.js';
import { TEST_SVM_CHAIN_METADATA } from '../testing/constants.js';
import type { AnnotatedSvmTransaction, SvmRpc } from '../types.js';

import { SvmCompositeIsmWriter } from './composite-ism.js';

chai.use(chaiAsPromised);

const PROGRAM_ID = parseAddress('W8HjXMH7Vxog7zrXuoFxHmzj3X5YWZuhsbW3n66fSiY');
const OWNER = parseAddress('Fkf5uWVPjj8Dvg716mUYQ2tRpeZpGhib8qme4k34uZy3');
const STORAGE_PDA = parseAddress(
  'J4LvL7cYSXmYiAmAqYexYCUQmHNTNv5xZVHzNvXBRuL9',
);
// AccountData initialized flag, bump seed, then an invalid Option tag for owner.
const CORRUPT_STORAGE = new Uint8Array([1, 254, 7]);
const OWNED_STORAGE: CompositeIsmStorage = {
  bumpSeed: 254,
  owner: OWNER,
  root: { kind: 'pausable', paused: false },
};

// Serves only getAccountInfo, so any other RPC call (e.g. the domain ISM
// getProgramAccounts scan done by read()) fails the test.
function createAccountRpc(
  accounts: ReadonlyMap<Address, ReadonlyUint8Array>,
): SvmRpc {
  return createSolanaRpcFromTransport(
    async <TResponse>({ payload }: Parameters<RpcTransport>[0]) => {
      assert(isJsonRpcPayload(payload), 'Expected a JSON-RPC payload');
      assert(payload.method === 'getAccountInfo', 'Expected getAccountInfo');
      assert(
        Array.isArray(payload.params),
        'Expected positional RPC parameters',
      );
      const [requestedAddress] = payload.params;
      assert(typeof requestedAddress === 'string', 'Expected account address');
      const data = accounts.get(parseAddress(requestedAddress));

      // CAST: RpcTransport is generic over every RPC method response, but this
      // test transport rejects every method except getAccountInfo above and
      // returns that method's exact response shape.
      return {
        id: 'test',
        jsonrpc: '2.0',
        result: {
          context: { slot: 0 },
          value: data
            ? {
                data: [Buffer.from(data).toString('base64'), 'base64'],
                executable: false,
                lamports: 0,
                owner: SYSTEM_PROGRAM_ADDRESS,
                rentEpoch: 0,
                space: data.length,
              }
            : null,
        },
      } as TResponse;
    },
  );
}

describe('SvmCompositeIsmWriter pause/unpause', () => {
  // CAST: test double; pause/unpause only return transactions and never
  // touch the signer.
  const signer = {} as unknown as SvmSigner;

  interface Case {
    name: string;
    build: (writer: SvmCompositeIsmWriter) => Promise<AnnotatedSvmTransaction>;
    kind: number;
  }

  // Pause = 6, Unpause = 7 in rust/sealevel/programs/ism/composite-ism/src/instruction.rs.
  const cases: Case[] = [
    { name: 'pause', build: (w) => w.pause(PROGRAM_ID), kind: 6 },
    { name: 'unpause', build: (w) => w.unpause(PROGRAM_ID), kind: 7 },
  ];

  function writerFor(
    accounts: ReadonlyMap<Address, ReadonlyUint8Array>,
  ): SvmCompositeIsmWriter {
    return new SvmCompositeIsmWriter(
      {
        chainName: TEST_SVM_CHAIN_METADATA.name,
        program: { programId: PROGRAM_ID },
        knownDomainIds: [],
      },
      createAccountRpc(accounts),
      signer,
    );
  }

  it('uses the storage PDA derived from the program id as its fixture', async () => {
    const storagePda = await deriveCompositeIsmStoragePda(PROGRAM_ID);
    expect(storagePda.address).to.equal(STORAGE_PDA);
  });

  for (const c of cases) {
    it(`${c.name} is built for the on-chain owner from the storage account alone`, async () => {
      const writer = writerFor(
        new Map([
          [STORAGE_PDA, encodeCompositeIsmStorageAccount(OWNED_STORAGE)],
        ]),
      );

      const tx = await c.build(writer);

      expect(tx.feePayer).to.equal(OWNER);
      expect(tx.instructions).to.have.lengthOf(1);
      const [ix] = tx.instructions;
      assert(ix, 'Expected one instruction');
      expect(ix.programAddress).to.equal(PROGRAM_ID);
      expect(ix.accounts).to.deep.equal([
        { address: OWNER, role: AccountRole.WRITABLE_SIGNER },
        { address: STORAGE_PDA, role: AccountRole.WRITABLE },
      ]);
      expect(decodeCompositeIsmInstructionKind(ix.data)).to.equal(c.kind);
    });

    const notInitializedCases: {
      name: string;
      accounts: ReadonlyMap<Address, ReadonlyUint8Array>;
    }[] = [
      { name: 'missing', accounts: new Map() },
      {
        name: 'undecodable',
        accounts: new Map([[STORAGE_PDA, CORRUPT_STORAGE]]),
      },
    ];

    for (const n of notInitializedCases) {
      it(`${c.name} rejects when the storage account is ${n.name}`, async () => {
        const writer = writerFor(n.accounts);
        await expect(c.build(writer)).to.be.rejectedWith(
          `Composite ISM not initialized at program: ${PROGRAM_ID}`,
        );
      });
    }

    it(`${c.name} rejects when ownership is renounced`, async () => {
      const writer = writerFor(
        new Map([
          [
            STORAGE_PDA,
            encodeCompositeIsmStorageAccount({
              bumpSeed: 254,
              owner: null,
              root: { kind: 'pausable', paused: false },
            }),
          ],
        ]),
      );
      await expect(c.build(writer)).to.be.rejectedWith(
        `Composite ISM at ${PROGRAM_ID} has no owner (ownership renounced) — not supported`,
      );
    });
  }
});
