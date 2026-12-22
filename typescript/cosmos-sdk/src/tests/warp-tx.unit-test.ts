import { expect } from 'chai';
import { describe, it } from 'mocha';

import { assertTransactionMetadata } from '@hyperlane-xyz/provider-sdk';
import {
  type ArtifactDeployed,
  ArtifactState,
} from '@hyperlane-xyz/provider-sdk/artifact';
import {
  type DeployedWarpAddress,
  type RawCollateralWarpArtifactConfig,
  TokenType,
} from '@hyperlane-xyz/provider-sdk/warp';

import { getWarpTokenUpdateTxs } from '../warp/warp-tx.js';

const CHAIN = 'hyp1';
const CURRENT_OWNER = 'hyp1jq304cthpx0lwhpqzrdjrcza559ukyy3sc4dw5';
const NEW_OWNER = 'hyp1x2ehm4jpvqvdvxzn9zwqcqzl8xwfwd5gwm8y6k';
const TOKEN_ID =
  '0x726f757465725f61707000000000000000000000000000010000000000000000';
const MAILBOX =
  '0x68797065726c616e650000000000000000000000000000000000000000000000';
const ISM_A =
  '0x726f757465725f69736d00000000000000000000000000040000000000000000';
const ISM_B =
  '0x726f757465725f69736d00000000000000000000000000040000000000000001';
const ROUTER_1 =
  '0x0000000000000000000000000000000000000000000000000000000000000001';
const ROUTER_2 =
  '0x0000000000000000000000000000000000000000000000000000000000000002';

function makeArtifact(
  owner: string,
  ismAddress: string,
  remoteRouters: RawCollateralWarpArtifactConfig['remoteRouters'],
  destinationGas: RawCollateralWarpArtifactConfig['destinationGas'],
): ArtifactDeployed<RawCollateralWarpArtifactConfig, DeployedWarpAddress> {
  return {
    artifactState: ArtifactState.DEPLOYED,
    config: {
      type: TokenType.collateral,
      owner,
      mailbox: MAILBOX,
      token: 'uhyp',
      interchainSecurityModule: {
        artifactState: ArtifactState.UNDERIVED,
        deployed: { address: ismAddress },
      },
      remoteRouters,
      destinationGas,
    },
    deployed: { address: TOKEN_ID },
  };
}

describe('getWarpTokenUpdateTxs', () => {
  it('builds every update tx for the chain and the current owner that signs it', () => {
    const current = makeArtifact(
      CURRENT_OWNER,
      ISM_A,
      { 2: { address: ROUTER_2 } },
      { 2: '50000' },
    );
    const expected = makeArtifact(
      NEW_OWNER,
      ISM_B,
      { 1: { address: ROUTER_1 } },
      { 1: '100000' },
    );

    const txs = getWarpTokenUpdateTxs(CHAIN, expected, current, CURRENT_OWNER);

    expect(txs.map(({ transaction }) => transaction.typeUrl)).to.deep.equal([
      '/hyperlane.warp.v1.MsgSetToken',
      '/hyperlane.warp.v1.MsgUnrollRemoteRouter',
      '/hyperlane.warp.v1.MsgEnrollRemoteRouter',
      '/hyperlane.warp.v1.MsgSetToken',
    ]);
    for (const { chain, sender, annotation, transaction } of txs) {
      assertTransactionMetadata(
        { chain, sender, transaction },
        { chain: CHAIN, sender: CURRENT_OWNER },
      );
      expect(annotation).to.be.a('string');
      expect(transaction.value.owner).to.equal(CURRENT_OWNER);
    }
  });

  it('returns no txs when the current state already matches', () => {
    const artifact = makeArtifact(
      CURRENT_OWNER,
      ISM_A,
      { 1: { address: ROUTER_1 } },
      { 1: '100000' },
    );

    expect(
      getWarpTokenUpdateTxs(CHAIN, artifact, artifact, CURRENT_OWNER),
    ).to.deep.equal([]);
  });
});
