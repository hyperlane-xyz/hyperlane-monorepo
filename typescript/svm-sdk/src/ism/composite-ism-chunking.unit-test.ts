import {
  address as parseAddress,
  generateKeyPairSigner,
  type Address,
  type Instruction,
  type TransactionSigner,
} from '@solana/kit';
import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';

chai.use(chaiAsPromised);

import { assert } from '@hyperlane-xyz/utils';
import {
  type CompositeIsmArtifactConfig,
  CompositeIsmNodeType,
} from '@hyperlane-xyz/provider-sdk/ism';

import { SYSTEM_PROGRAM_ADDRESS } from '../constants.js';
import {
  CompositeIsmInstructionKind,
  getSetCompositeIsmDomainInstruction,
  getUpdateCompositeIsmConfigInstruction,
} from '../instructions/composite-ism.js';

import {
  SOLANA_MAX_TRANSACTION_SIZE,
  chunkInstructionsBySize,
  estimateTransactionWireSize,
} from '../tx.js';

import {
  assertCompositeIsmFitsSizeLimit,
  decodeCompositeIsmInstruction,
} from './composite-ism.js';

const PROGRAM_ADDRESS: Address = parseAddress(
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
);

function manyValidators(count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'),
  );
}

describe('chunkInstructionsBySize', () => {
  let owner: TransactionSigner;

  before(async () => {
    owner = await generateKeyPairSigner();
  });

  it('keeps every produced chunk within the Solana transaction size limit', async () => {
    // 8 domains, each with a moderately large multisig — enough that a
    // fixed instructions-per-tx count would exceed the limit, but small
    // enough that several fit in each real chunk.
    const items = await Promise.all(
      Array.from({ length: 8 }, (_, domain) =>
        getSetCompositeIsmDomainInstruction(
          PROGRAM_ADDRESS,
          owner.address,
          domain,
          {
            kind: 'multisigMessageId',
            validators: manyValidators(10).map((v) =>
              Uint8Array.from(Buffer.from(v.slice(2), 'hex')),
            ),
            threshold: 5,
          },
        ),
      ),
    );

    const chunks = chunkInstructionsBySize(items, (ix) => ix, owner.address);

    expect(chunks.length).to.be.greaterThan(1);
    for (const chunk of chunks) {
      const size = estimateTransactionWireSize(owner.address, chunk);
      expect(size).to.be.at.most(SOLANA_MAX_TRANSACTION_SIZE);
    }
    // Every input item must appear in exactly one output chunk.
    expect(chunks.flat().length).to.equal(items.length);
  });

  it('throws a clear error when a single item alone exceeds the size limit', async () => {
    const hugeInstruction = await getSetCompositeIsmDomainInstruction(
      PROGRAM_ADDRESS,
      owner.address,
      0,
      {
        kind: 'multisigMessageId',
        // 60 validators alone is already far past the 1232-byte limit for
        // one instruction.
        validators: manyValidators(60).map((v) =>
          Uint8Array.from(Buffer.from(v.slice(2), 'hex')),
        ),
        threshold: 30,
      },
    );

    expect(() =>
      chunkInstructionsBySize(
        [hugeInstruction],
        (ix: Instruction) => ix,
        owner.address,
      ),
    ).to.throw(/exceeds Solana's/);

    expect(() =>
      chunkInstructionsBySize(
        [hugeInstruction],
        (ix: Instruction) => ix,
        owner.address,
        0,
        ' The nested ISM tree for this domain is too large.',
      ),
    ).to.throw(/The nested ISM tree for this domain is too large\.$/);
  });

  it('applies reservedBytes to every chunk and to the alone-exceeds check', async () => {
    const items = await Promise.all(
      Array.from({ length: 8 }, (_, domain) =>
        getSetCompositeIsmDomainInstruction(
          PROGRAM_ADDRESS,
          owner.address,
          domain,
          {
            kind: 'multisigMessageId',
            validators: manyValidators(10).map((v) =>
              Uint8Array.from(Buffer.from(v.slice(2), 'hex')),
            ),
            threshold: 5,
          },
        ),
      ),
    );
    const reservedBytes = 300;
    const [first] = items;
    assert(first, 'items must not be empty');

    const unreserved = chunkInstructionsBySize(
      items,
      (ix) => ix,
      owner.address,
    );
    const reserved = chunkInstructionsBySize(
      items,
      (ix) => ix,
      owner.address,
      reservedBytes,
    );

    expect(reserved.length).to.be.greaterThan(unreserved.length);
    expect(reserved.flat()).to.have.length(items.length);
    for (const chunk of reserved) {
      expect(estimateTransactionWireSize(owner.address, chunk)).to.be.at.most(
        SOLANA_MAX_TRANSACTION_SIZE - reservedBytes,
      );
    }
    expect(() =>
      chunkInstructionsBySize(
        [first],
        (ix: Instruction) => ix,
        owner.address,
        SOLANA_MAX_TRANSACTION_SIZE - 100,
      ),
    ).to.throw(/less 1132 reserved bytes/);
  });

  it('undercounts size when the placeholder program ID collides with an explicit instruction account', async () => {
    // Both composite ISM instruction builders list SYSTEM_PROGRAM_ADDRESS as
    // an explicit readonly account. If that same address is used as the
    // placeholder *program* ID, compileTransactionMessage deduplicates the
    // repeated key, undercounting the real (distinct-program) transaction by
    // one account. This regression pins down that exact mechanism — a
    // sanity-check helper measured against a colliding placeholder must
    // never be trusted over one measured against a genuinely distinct ID.
    const ismNode = {
      kind: 'multisigMessageId' as const,
      validators: manyValidators(10).map((v) =>
        Uint8Array.from(Buffer.from(v.slice(2), 'hex')),
      ),
      threshold: 5,
    };

    const collidingIx = await getSetCompositeIsmDomainInstruction(
      SYSTEM_PROGRAM_ADDRESS,
      owner.address,
      0,
      ismNode,
    );
    const { address: distinctProgramId } = await generateKeyPairSigner();
    const distinctIx = await getSetCompositeIsmDomainInstruction(
      distinctProgramId,
      owner.address,
      0,
      ismNode,
    );

    const collidingSize = estimateTransactionWireSize(owner.address, [
      collidingIx,
    ]);
    const distinctSize = estimateTransactionWireSize(owner.address, [
      distinctIx,
    ]);

    expect(distinctSize).to.be.greaterThan(collidingSize);
  });
});

describe('assertCompositeIsmFitsSizeLimit', () => {
  let owner: TransactionSigner;

  before(async () => {
    owner = await generateKeyPairSigner();
  });

  it('accepts a small root and domain tree', async () => {
    const config: CompositeIsmArtifactConfig = {
      type: 'compositeIsm',
      owner: owner.address,
      root: {
        type: 'routing',
        domains: {
          1: {
            type: 'multisigMessageId',
            validators: manyValidators(3),
            threshold: 2,
          },
        },
      },
    };
    await expect(
      assertCompositeIsmFitsSizeLimit(config, PROGRAM_ADDRESS, owner),
    ).to.not.be.rejected;
  });

  it('rejects an oversized root instruction before any program is deployed', async () => {
    const config: CompositeIsmArtifactConfig = {
      type: 'compositeIsm',
      owner: owner.address,
      root: {
        type: 'multisigMessageId',
        // Far past the 1232-byte limit for a single instruction.
        validators: manyValidators(60),
        threshold: 30,
      },
    };
    await expect(
      assertCompositeIsmFitsSizeLimit(config, PROGRAM_ADDRESS, owner),
    ).to.be.rejectedWith(/root config instruction/);
  });

  it('rejects an oversized domain instruction before any program is deployed', async () => {
    const config: CompositeIsmArtifactConfig = {
      type: 'compositeIsm',
      owner: owner.address,
      root: {
        type: 'routing',
        domains: {
          1: {
            type: 'multisigMessageId',
            validators: manyValidators(60),
            threshold: 30,
          },
        },
      },
    };
    await expect(
      assertCompositeIsmFitsSizeLimit(config, PROGRAM_ADDRESS, owner),
    ).to.be.rejectedWith(/domain 1 instruction/);
  });
});

describe('decodeCompositeIsmInstruction', () => {
  it('distinguishes an update to the pause state from a domain change', async () => {
    const ix = await getUpdateCompositeIsmConfigInstruction(
      PROGRAM_ADDRESS,
      await generateKeyPairSigner(),
      { kind: CompositeIsmNodeType.PAUSABLE, paused: false },
    );
    assert(ix.data, 'Expected instruction data');
    expect(
      decodeCompositeIsmInstruction(Uint8Array.from(ix.data)),
    ).to.deep.equal({
      kind: CompositeIsmInstructionKind.UpdateConfig,
      args: { root: { type: CompositeIsmNodeType.PAUSABLE, paused: false } },
    });
  });

  it('decodes an administrative domain change including the validator addresses', async () => {
    const validators = manyValidators(3);
    const ix = await getSetCompositeIsmDomainInstruction(
      PROGRAM_ADDRESS,
      await generateKeyPairSigner(),
      1,
      {
        kind: CompositeIsmNodeType.MULTISIG_MESSAGE_ID,
        validators: validators.map((v) =>
          Uint8Array.from(Buffer.from(v.slice(2), 'hex')),
        ),
        threshold: 2,
      },
    );
    assert(ix.data, 'Expected instruction data');
    const data = Uint8Array.from(ix.data);
    expect(decodeCompositeIsmInstruction(data)).to.deep.equal({
      kind: CompositeIsmInstructionKind.SetDomainIsm,
      args: {
        domain: 1,
        ism: {
          type: CompositeIsmNodeType.MULTISIG_MESSAGE_ID,
          threshold: 2,
          validators,
        },
      },
    });
    expect(() => decodeCompositeIsmInstruction(data.slice(1))).to.throw();
    expect(() => decodeCompositeIsmInstruction(data.slice(0, -1))).to.throw();
    expect(() =>
      decodeCompositeIsmInstruction(Buffer.concat([data, Buffer.of(0)])),
    ).to.throw('Trailing');
  });
});
