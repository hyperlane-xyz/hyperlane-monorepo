import { expect } from 'chai';
import { ethers } from 'ethers';
import sinon from 'sinon';

import { ValidatorAnnounce__factory } from '@hyperlane-xyz/core';
import { MultiProvider, S3Validator } from '@hyperlane-xyz/sdk';
import { BaseValidator, addressToBytes32 } from '@hyperlane-xyz/utils';
import type { Checkpoint } from '@hyperlane-xyz/utils';

import { ValidatorSetName } from '../src/validators/monitorConfig.js';
import {
  type ValidatorRow,
  assertFullSnapshotPush,
  buildValidatorMetricsRegistry,
  checkpointMatchesExpected,
  readChainCheckpoints,
} from '../scripts/validators/monitor-checkpoints.js';

const VALIDATOR = '0x1111111111111111111111111111111111111111';
const OTHER_VALIDATOR = '0x2222222222222222222222222222222222222222';
const MERKLE_TREE_HOOK = '0x3333333333333333333333333333333333333333';
const OTHER_MERKLE_TREE_HOOK = '0x4444444444444444444444444444444444444444';
const DOMAIN = 1234;
const INDEX = 42;

const CHECKPOINT: Checkpoint = {
  root: `0x${'ab'.repeat(32)}`,
  index: INDEX,
  mailbox_domain: DOMAIN,
  merkle_tree_hook_address: addressToBytes32(MERKLE_TREE_HOOK),
};

describe('validator checkpoint monitor', () => {
  describe('assertFullSnapshotPush', () => {
    it('allows unfiltered pushes and filtered local reads', () => {
      expect(() => assertFullSnapshotPush(true)).not.to.throw();
      expect(() =>
        assertFullSnapshotPush(false, ValidatorSetName.Renzo, ['ethereum']),
      ).not.to.throw();
    });

    it('rejects filtered pushes that would overwrite the full snapshot', () => {
      expect(() =>
        assertFullSnapshotPush(true, ValidatorSetName.Renzo),
      ).to.throw('--pushMetrics cannot be combined with --set or --chains');
      expect(() =>
        assertFullSnapshotPush(true, undefined, ['ethereum']),
      ).to.throw('--pushMetrics cannot be combined with --set or --chains');
    });
  });

  describe('readChainCheckpoints', () => {
    afterEach(() => sinon.restore());

    const iface = ValidatorAnnounce__factory.createInterface();
    const method = 'getAnnouncedStorageLocations';
    const location = 's3://latest/us-east-1';

    function fixture(address: string) {
      const provider = new ethers.providers.StaticJsonRpcProvider(undefined, 1);
      const multiProvider = MultiProvider.createTestMultiProvider({ provider });
      const call = sinon.stub(provider, 'call');
      const validator = sinon.createStubInstance(S3Validator);
      const syncer = sinon
        .stub(S3Validator, 'fromStorageLocation')
        .resolves(validator);
      const read = () =>
        readChainCheckpoints(
          'test1',
          [
            {
              name: ValidatorSetName.DefaultIsm,
              validators: {
                test1: [
                  { address: OTHER_VALIDATOR, alias: 'peer' },
                  { address, alias: 'default' },
                ],
              },
            },
            {
              name: ValidatorSetName.Renzo,
              validators: {
                test1: [{ address: address.toLowerCase(), alias: 'renzo' }],
              },
            },
          ],
          multiProvider,
          { validatorAnnounce: VALIDATOR, merkleTreeHook: MERKLE_TREE_HOOK },
        );
      return { call, syncer, validator, multiProvider, read };
    }

    it('batches distinct addresses and verifies the newest location once across sets', async () => {
      const wallet = ethers.Wallet.createRandom();
      const { call, syncer, validator, multiProvider, read } = fixture(
        wallet.address,
      );
      call.resolves(
        iface.encodeFunctionResult(method, [
          [[], ['s3://old/us-east-1', location]],
        ]),
      );
      const checkpoint = {
        ...CHECKPOINT,
        mailbox_domain: multiProvider.getDomainId('test1'),
      };
      const messageId = ethers.constants.HashZero;
      validator.getLatestCheckpointIndex.resolves(INDEX);
      validator.getCheckpoint.resolves({
        value: { checkpoint, message_id: messageId },
        signature: await wallet.signMessage(
          BaseValidator.messageHash(checkpoint, messageId),
        ),
      });

      const rows = await read();
      sinon.assert.calledOnce(call);
      expect(call.firstCall.args[0].data).to.equal(
        iface.encodeFunctionData(method, [[OTHER_VALIDATOR, wallet.address]]),
      );
      sinon.assert.calledOnceWithExactly(syncer, location);
      sinon.assert.calledOnceWithExactly(validator.getCheckpoint, INDEX);
      expect(
        rows.map(({ alias, set, status, index }) => [
          alias,
          set,
          status,
          index,
        ]),
      ).to.deep.equal([
        ['peer', ValidatorSetName.DefaultIsm, 'unreachable', -1],
        ['default', ValidatorSetName.DefaultIsm, 'ok', INDEX],
        ['renzo', ValidatorSetName.Renzo, 'ok', INDEX],
      ]);
    });

    it('isolates a failing announcement after a rejected batch', async () => {
      const { call, validator, read } = fixture(VALIDATOR);
      call.onFirstCall().rejects(new Error('batch rejected'));
      call.onSecondCall().rejects(new Error('unavailable'));
      call
        .onThirdCall()
        .resolves(iface.encodeFunctionResult(method, [[[location]]]));
      validator.getLatestCheckpointIndex.resolves(-1);

      expect((await read()).map(({ status }) => status)).to.deep.equal([
        'unreachable',
        'none',
        'none',
      ]);
      sinon.assert.callCount(call, 3);
      sinon.assert.calledOnce(validator.getLatestCheckpointIndex);
    });
  });

  describe('checkpointMatchesExpected', () => {
    it('accepts a valid signed checkpoint without consulting a stale on-chain snapshot', () => {
      expect(
        checkpointMatchesExpected(
          CHECKPOINT,
          VALIDATOR,
          VALIDATOR,
          DOMAIN,
          MERKLE_TREE_HOOK,
          INDEX,
        ),
      ).to.be.true;
    });

    it('rejects a wrong signer', () => {
      expect(
        checkpointMatchesExpected(
          CHECKPOINT,
          OTHER_VALIDATOR,
          VALIDATOR,
          DOMAIN,
          MERKLE_TREE_HOOK,
          INDEX,
        ),
      ).to.be.false;
    });

    it('rejects a wrong domain', () => {
      expect(
        checkpointMatchesExpected(
          CHECKPOINT,
          VALIDATOR,
          VALIDATOR,
          DOMAIN + 1,
          MERKLE_TREE_HOOK,
          INDEX,
        ),
      ).to.be.false;
    });

    it('rejects a wrong merkle tree hook', () => {
      expect(
        checkpointMatchesExpected(
          CHECKPOINT,
          VALIDATOR,
          VALIDATOR,
          DOMAIN,
          OTHER_MERKLE_TREE_HOOK,
          INDEX,
        ),
      ).to.be.false;
    });

    it('rejects a checkpoint whose signed index differs from latest', () => {
      expect(
        checkpointMatchesExpected(
          CHECKPOINT,
          VALIDATOR,
          VALIDATOR,
          DOMAIN,
          MERKLE_TREE_HOOK,
          INDEX + 1,
        ),
      ).to.be.false;
    });
  });

  it('publishes reachable=0 when no checkpoint exists', async () => {
    const row: ValidatorRow = {
      set: ValidatorSetName.Renzo,
      chain: 'ethereum',
      address: VALIDATOR,
      alias: 'test-validator',
      status: 'none',
      index: -1,
      onchainCount: 100,
      lagOnchain: undefined,
      lagPeer: undefined,
    };

    const metrics = await buildValidatorMetricsRegistry([row], {
      ethereum: 100,
    }).metrics();

    expect(metrics).to.include(
      `hyperlane_validator_reachable{chain="ethereum",validator="${VALIDATOR}",alias="test-validator",validator_set="renzo"} 0`,
    );
    expect(metrics).to.include(
      `hyperlane_validator_syncer_reachable{chain="ethereum",validator="${VALIDATOR}",alias="test-validator",validator_set="renzo"} 1`,
    );
    expect(metrics).not.to.include(
      'hyperlane_validator_checkpoint_index{chain="ethereum"',
    );
  });

  it('distinguishes an unreachable syncer from a rejected checkpoint', async () => {
    const rows: ValidatorRow[] = [
      {
        set: ValidatorSetName.Renzo,
        chain: 'ethereum',
        address: VALIDATOR,
        alias: 'unreachable-validator',
        status: 'unreachable',
        index: -1,
        onchainCount: 100,
        lagOnchain: undefined,
        lagPeer: undefined,
      },
      {
        set: ValidatorSetName.Renzo,
        chain: 'ethereum',
        address: OTHER_VALIDATOR,
        alias: 'unverified-validator',
        status: 'unverified',
        index: -1,
        onchainCount: 100,
        lagOnchain: undefined,
        lagPeer: undefined,
      },
    ];

    const metrics = await buildValidatorMetricsRegistry(rows, {
      ethereum: 100,
    }).metrics();

    expect(metrics).to.include(
      `hyperlane_validator_syncer_reachable{chain="ethereum",validator="${VALIDATOR}",alias="unreachable-validator",validator_set="renzo"} 0`,
    );
    expect(metrics).to.include(
      `hyperlane_validator_syncer_reachable{chain="ethereum",validator="${OTHER_VALIDATOR}",alias="unverified-validator",validator_set="renzo"} 1`,
    );
  });
});
