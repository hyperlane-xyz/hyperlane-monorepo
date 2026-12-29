import { expect } from 'chai';
import { beforeEach, describe, it } from 'mocha';

import { generateKeyPairSigner } from '@solana/kit';

import { ProtocolType } from '@hyperlane-xyz/provider-sdk';
import { IsmType } from '@hyperlane-xyz/provider-sdk/ism';

import { SvmSigner } from '../clients/signer.js';
import { type SolanaRpcClient, createRpc } from '../rpc.js';
import { TEST_SVM_CHAIN_METADATA } from '../testing/constants.js';

import { SvmIsmArtifactManager } from './ism-artifact-manager.js';
import {
  SvmRoutingMessageIdMultisigIsmReader,
  SvmRoutingMessageIdMultisigIsmWriter,
} from './multisig-ism.js';
import { SvmTestIsmReader, SvmTestIsmWriter } from './test-ism.js';

const ROUTING_ERROR = 'routingMessageIdMultisigIsm requires known domain ids';

describe('SvmIsmArtifactManager', () => {
  let rpc: SolanaRpcClient;
  let signer: SvmSigner;

  beforeEach(async () => {
    rpc = createRpc('http://127.0.0.1:8899');
    signer = await SvmSigner.connectWithSigner(
      {
        name: 'solanamainnet',
        protocol: ProtocolType.Sealevel,
        domainId: 1399811149,
        chainId: '1399811149',
        rpcUrls: [{ http: 'http://127.0.0.1:8899' }],
      },
      await generateKeyPairSigner(),
    );
  });

  it('creates a test ISM reader and writer without known domain ids', () => {
    const manager = new SvmIsmArtifactManager(
      { chainName: TEST_SVM_CHAIN_METADATA.name },
      rpc,
    );
    expect(manager.createReader(IsmType.TEST_ISM)).to.be.instanceOf(
      SvmTestIsmReader,
    );
    expect(manager.createWriter(IsmType.TEST_ISM, signer)).to.be.instanceOf(
      SvmTestIsmWriter,
    );
  });

  it('creates a routing message-id multisig writer from known domain ids', () => {
    const manager = new SvmIsmArtifactManager(
      { chainName: TEST_SVM_CHAIN_METADATA.name, knownDomainIds: [1, 137] },
      rpc,
    );
    expect(
      manager.createWriter(IsmType.ROUTING_MESSAGE_ID_MULTISIG, signer),
    ).to.be.instanceOf(SvmRoutingMessageIdMultisigIsmWriter);
  });

  it('rejects a routing message-id multisig writer without known domain ids', () => {
    const manager = new SvmIsmArtifactManager(
      { chainName: TEST_SVM_CHAIN_METADATA.name },
      rpc,
    );
    expect(() =>
      manager.createWriter(IsmType.ROUTING_MESSAGE_ID_MULTISIG, signer),
    ).to.throw(ROUTING_ERROR);
  });

  it('rejects a flat message-id multisig writer', () => {
    const manager = new SvmIsmArtifactManager(
      { chainName: TEST_SVM_CHAIN_METADATA.name, knownDomainIds: [1] },
      rpc,
    );
    expect(() =>
      manager.createWriter(IsmType.MESSAGE_ID_MULTISIG, signer),
    ).to.throw('unsupported on SVM');
  });

  it('creates a routing message-id multisig reader from known domain ids', () => {
    const manager = new SvmIsmArtifactManager(
      { chainName: TEST_SVM_CHAIN_METADATA.name, knownDomainIds: [1, 137] },
      rpc,
    );
    expect(
      manager.createReader(IsmType.ROUTING_MESSAGE_ID_MULTISIG),
    ).to.be.instanceOf(SvmRoutingMessageIdMultisigIsmReader);
  });

  it('rejects the routing message-id multisig type without known domain ids', () => {
    const manager = new SvmIsmArtifactManager(
      { chainName: TEST_SVM_CHAIN_METADATA.name },
      rpc,
    );
    expect(() =>
      manager.createReader(IsmType.ROUTING_MESSAGE_ID_MULTISIG),
    ).to.throw(ROUTING_ERROR);
  });

  it('rejects the flat message-id multisig type', () => {
    const manager = new SvmIsmArtifactManager(
      { chainName: TEST_SVM_CHAIN_METADATA.name, knownDomainIds: [1] },
      rpc,
    );
    expect(() => manager.createReader(IsmType.MESSAGE_ID_MULTISIG)).to.throw(
      'unsupported on SVM',
    );
  });
});
