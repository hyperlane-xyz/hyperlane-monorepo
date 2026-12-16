import { expect } from 'chai';

import { bytesToAddressCosmos } from '@hyperlane-xyz/utils';

import { getClaimIgpTx } from '../hook/hook-tx.js';
import { COSMOS_MODULE_MESSAGE_REGISTRY } from '../registry.js';

describe('Cosmos hook-tx builders', () => {
  it('builds a MsgClaim transaction with sender and igp_id', () => {
    const sender = bytesToAddressCosmos(
      new Uint8Array(20).fill(0x11),
      'celestia',
    );
    const igpId = `0x${'ab'.repeat(32)}`;

    const tx = getClaimIgpTx(sender, igpId);

    expect(tx.typeUrl).to.equal(
      COSMOS_MODULE_MESSAGE_REGISTRY.MsgClaim.proto.type,
    );
    expect(tx.value.sender).to.equal(sender);
    expect(tx.value.igp_id).to.equal(igpId);
  });
});
