import {
  type AccountMeta,
  AccountRole,
  type Instruction,
  address as parseAddress,
} from '@solana/kit';
import { expect } from 'chai';
import { describe, it } from 'mocha';

import { SYSTEM_PROGRAM_ADDRESS } from '../constants.js';

import {
  getPauseCompositeIsmInstruction,
  getRemoveCompositeIsmDomainInstruction,
  getSetCompositeIsmDomainInstruction,
  getTransferCompositeIsmOwnershipInstruction,
  getUnpauseCompositeIsmInstruction,
  getUpdateCompositeIsmConfigInstruction,
} from './composite-ism.js';

const PROGRAM_ID = parseAddress('W8HjXMH7Vxog7zrXuoFxHmzj3X5YWZuhsbW3n66fSiY');
const OWNER = parseAddress('Fkf5uWVPjj8Dvg716mUYQ2tRpeZpGhib8qme4k34uZy3');
const NEW_OWNER = parseAddress('2WGCyJhWKLrfKyoLVKiuWTJq9MgbdBcNvoYRLMa2ca1P');
const DOMAIN = 1234;
const STORAGE_PDA = parseAddress(
  'J4LvL7cYSXmYiAmAqYexYCUQmHNTNv5xZVHzNvXBRuL9',
);
const DOMAIN_PDA = parseAddress('8wbBwCYpJUhFdVGK3Esxd3BuhczzgqfNoSgnBUSiRaRk');

interface Case {
  name: string;
  build: () => Promise<Instruction>;
  expectedAccounts: AccountMeta[];
}

// Layouts from rust/sealevel/programs/ism/composite-ism/src/instruction.rs.
// The owner is passed as an address with no embedded keypair, so a non-local
// owner (e.g. a multisig) can sign the returned transaction.
const cases: Case[] = [
  {
    name: 'UpdateConfig',
    build: () =>
      getUpdateCompositeIsmConfigInstruction(PROGRAM_ID, OWNER, {
        kind: 'test',
        accept: true,
      }),
    expectedAccounts: [
      { address: OWNER, role: AccountRole.WRITABLE_SIGNER },
      { address: STORAGE_PDA, role: AccountRole.WRITABLE },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
    ],
  },
  {
    name: 'TransferOwnership',
    build: () =>
      getTransferCompositeIsmOwnershipInstruction(PROGRAM_ID, OWNER, NEW_OWNER),
    expectedAccounts: [
      { address: OWNER, role: AccountRole.WRITABLE_SIGNER },
      { address: STORAGE_PDA, role: AccountRole.WRITABLE },
    ],
  },
  {
    name: 'SetDomainIsm',
    build: () =>
      getSetCompositeIsmDomainInstruction(PROGRAM_ID, OWNER, DOMAIN, {
        kind: 'test',
        accept: true,
      }),
    expectedAccounts: [
      { address: OWNER, role: AccountRole.WRITABLE_SIGNER },
      { address: STORAGE_PDA, role: AccountRole.READONLY },
      { address: DOMAIN_PDA, role: AccountRole.WRITABLE },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
    ],
  },
  {
    name: 'RemoveDomainIsm',
    build: () =>
      getRemoveCompositeIsmDomainInstruction(PROGRAM_ID, OWNER, DOMAIN),
    expectedAccounts: [
      { address: OWNER, role: AccountRole.WRITABLE_SIGNER },
      { address: STORAGE_PDA, role: AccountRole.READONLY },
      { address: DOMAIN_PDA, role: AccountRole.WRITABLE },
    ],
  },
  {
    name: 'Pause',
    build: () => getPauseCompositeIsmInstruction(PROGRAM_ID, OWNER),
    expectedAccounts: [
      { address: OWNER, role: AccountRole.WRITABLE_SIGNER },
      { address: STORAGE_PDA, role: AccountRole.WRITABLE },
    ],
  },
  {
    name: 'Unpause',
    build: () => getUnpauseCompositeIsmInstruction(PROGRAM_ID, OWNER),
    expectedAccounts: [
      { address: OWNER, role: AccountRole.WRITABLE_SIGNER },
      { address: STORAGE_PDA, role: AccountRole.WRITABLE },
    ],
  },
];

describe('composite ISM owner instructions', () => {
  for (const c of cases) {
    it(`${c.name} lists the owner address as an unbound writable signer`, async () => {
      const ix = await c.build();

      expect(ix.programAddress).to.equal(PROGRAM_ID);
      expect(ix.accounts).to.deep.equal(c.expectedAccounts);
    });
  }
});
