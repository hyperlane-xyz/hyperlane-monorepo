import { expect } from 'chai';
import sinon from 'sinon';

import {
  ChainMetadataForAltVM,
  MockSigner,
  ProtocolType,
  hasProtocol,
  registerProtocol,
} from '@hyperlane-xyz/provider-sdk';
import { IProvider } from '@hyperlane-xyz/provider-sdk/altvm';
import { ArtifactState } from '@hyperlane-xyz/provider-sdk/artifact';
import { ChainLookup } from '@hyperlane-xyz/provider-sdk/chain';
import {
  DeployedFeeArtifact,
  FeeParamsType,
  FeeReadContext,
  FeeType,
  IRawFeeArtifactManager,
} from '@hyperlane-xyz/provider-sdk/fee';
import {
  DeployedHookArtifact,
  IRawHookArtifactManager,
} from '@hyperlane-xyz/provider-sdk/hook';
import {
  DeployedRawIsmArtifact,
  IRawIsmArtifactManager,
} from '@hyperlane-xyz/provider-sdk/ism';
import {
  DeployedRawMailboxArtifact,
  IRawMailboxArtifactManager,
} from '@hyperlane-xyz/provider-sdk/mailbox';
import { ProtocolProvider } from '@hyperlane-xyz/provider-sdk/protocol';
import { IRawValidatorAnnounceArtifactManager } from '@hyperlane-xyz/provider-sdk/validator-announce';
import {
  DeployedRawWarpArtifact,
  IRawWarpArtifactManager,
  TokenType,
} from '@hyperlane-xyz/provider-sdk/warp';
import { assert } from '@hyperlane-xyz/utils';

import { createCoreReader } from './core/core-artifact-reader.js';
import { createCoreWriter } from './core/core-writer.js';
import { createFeeWriter } from './fee/fee-writer.js';
import { createHookWriter } from './hook/hook-writer.js';
import { createWarpTokenReader } from './warp/warp-reader.js';
import { createWarpTokenWriter } from './warp/warp-writer.js';

// CAST: registers a synthetic protocol so the test cannot collide with a real
// protocol provider registered by another suite in the same process.
const TestProtocol = 'test-read-provider' as ProtocolType;

const TOKEN_ADDRESS = '0x1111111111111111111111111111111111111111';
const MAILBOX_ADDRESS = '0x2222222222222222222222222222222222222222';
const ISM_ADDRESS = '0x3333333333333333333333333333333333333333';
const HOOK_ADDRESS = '0x4444444444444444444444444444444444444444';
const REQUIRED_HOOK_ADDRESS = '0x5555555555555555555555555555555555555555';
const FEE_ADDRESS = '0x6666666666666666666666666666666666666666';
const OWNER_ADDRESS = '0x7777777777777777777777777777777777777777';
const REMOTE_ROUTER = '0x8888888888888888888888888888888888888888';
const DOMAIN_ID = 1399811149;
const REMOTE_DOMAIN_ID = 1;

const createIsmArtifactManager = sinon.stub<
  Parameters<ProtocolProvider['createIsmArtifactManager']>,
  IRawIsmArtifactManager
>();
const createHookArtifactManager = sinon.stub<
  Parameters<ProtocolProvider['createHookArtifactManager']>,
  IRawHookArtifactManager
>();
const createWarpArtifactManager = sinon.stub<
  Parameters<ProtocolProvider['createWarpArtifactManager']>,
  IRawWarpArtifactManager
>();
const createMailboxArtifactManager = sinon.stub<
  Parameters<ProtocolProvider['createMailboxArtifactManager']>,
  IRawMailboxArtifactManager
>();
const createValidatorAnnounceArtifactManager = sinon.stub<
  Parameters<ProtocolProvider['createValidatorAnnounceArtifactManager']>,
  IRawValidatorAnnounceArtifactManager | null
>();
const createFeeArtifactManager = sinon.stub<
  Parameters<ProtocolProvider['createFeeArtifactManager']>,
  IRawFeeArtifactManager | null
>();

const mockProtocolProvider: ProtocolProvider = {
  createProvider: sinon.stub(),
  createSigner: sinon.stub(),
  createSubmitter: sinon.stub(),
  createIsmArtifactManager,
  createHookArtifactManager,
  createWarpArtifactManager,
  createMailboxArtifactManager,
  createValidatorAnnounceArtifactManager,
  createFeeArtifactManager,
  getMinGas: sinon.stub(),
};

if (!hasProtocol(TestProtocol)) {
  registerProtocol(TestProtocol, () => mockProtocolProvider);
}

const chainMetadata: ChainMetadataForAltVM = {
  name: 'readprovidertest',
  chainId: DOMAIN_ID,
  domainId: DOMAIN_ID,
  protocol: TestProtocol,
};

const chainLookup: ChainLookup = {
  getChainMetadata: () => chainMetadata,
  getChainName: () => null,
  getDomainId: () => null,
  getKnownChainNames: () => [chainMetadata.name],
  getKnownDomainIds: () => new Set([DOMAIN_ID]),
};

const rawWarp: DeployedRawWarpArtifact = {
  artifactState: ArtifactState.DEPLOYED,
  config: {
    type: TokenType.collateral,
    owner: OWNER_ADDRESS,
    mailbox: MAILBOX_ADDRESS,
    token: OWNER_ADDRESS,
    remoteRouters: { [REMOTE_DOMAIN_ID]: { address: REMOTE_ROUTER } },
    destinationGas: { [REMOTE_DOMAIN_ID]: '200000' },
    interchainSecurityModule: {
      artifactState: ArtifactState.UNDERIVED,
      deployed: { address: ISM_ADDRESS },
    },
    hook: {
      artifactState: ArtifactState.UNDERIVED,
      deployed: { address: HOOK_ADDRESS },
    },
    fee: {
      artifactState: ArtifactState.UNDERIVED,
      deployed: { address: FEE_ADDRESS },
    },
  },
  deployed: { address: TOKEN_ADDRESS },
};

const rawMailbox: DeployedRawMailboxArtifact = {
  artifactState: ArtifactState.DEPLOYED,
  config: {
    owner: OWNER_ADDRESS,
    defaultIsm: {
      artifactState: ArtifactState.UNDERIVED,
      deployed: { address: ISM_ADDRESS },
    },
    defaultHook: {
      artifactState: ArtifactState.UNDERIVED,
      deployed: { address: HOOK_ADDRESS },
    },
    requiredHook: {
      artifactState: ArtifactState.UNDERIVED,
      deployed: { address: REQUIRED_HOOK_ADDRESS },
    },
  },
  deployed: { address: MAILBOX_ADDRESS, domainId: DOMAIN_ID },
};

const deployedIsm: DeployedRawIsmArtifact = {
  artifactState: ArtifactState.DEPLOYED,
  config: {
    type: 'merkleRootMultisigIsm',
    validators: [OWNER_ADDRESS],
    threshold: 1,
  },
  deployed: { address: ISM_ADDRESS },
};

const deployedHook: DeployedHookArtifact = {
  artifactState: ArtifactState.DEPLOYED,
  config: { type: 'merkleTreeHook' },
  deployed: { address: HOOK_ADDRESS },
};

const deployedFee: DeployedFeeArtifact = {
  artifactState: ArtifactState.DEPLOYED,
  config: {
    type: FeeType.linear,
    owner: OWNER_ADDRESS,
    beneficiary: OWNER_ADDRESS,
    params: { type: FeeParamsType.raw, maxFee: '1000', halfAmount: '500' },
  },
  deployed: { address: FEE_ADDRESS },
};

let readFee: sinon.SinonStub<
  [string, FeeReadContext],
  Promise<DeployedFeeArtifact>
>;

function expectAllSame(
  readProviders: (IProvider | undefined)[],
  expected: IProvider,
  count: number,
): void {
  expect(readProviders).to.have.length(count);
  for (const readProvider of readProviders) {
    expect(readProvider).to.equal(expected);
  }
}

describe('artifact manager read provider', () => {
  beforeEach(() => {
    readFee = sinon
      .stub<[string, FeeReadContext], Promise<DeployedFeeArtifact>>()
      .resolves(deployedFee);

    createIsmArtifactManager.reset();
    createIsmArtifactManager.returns({
      readIsm: sinon.stub().resolves(deployedIsm),
      createReader: sinon.stub(),
      createWriter: sinon.stub(),
    });
    createHookArtifactManager.reset();
    createHookArtifactManager.returns({
      readHook: sinon.stub().resolves(deployedHook),
      createReader: sinon.stub(),
      createWriter: sinon.stub(),
    });
    createWarpArtifactManager.reset();
    createWarpArtifactManager.returns({
      readWarpToken: sinon.stub().resolves(rawWarp),
      supportsHookUpdates: sinon.stub().returns(true),
      createReader: sinon.stub(),
      createWriter: sinon.stub(),
    });
    createMailboxArtifactManager.reset();
    createMailboxArtifactManager.returns({
      readMailbox: sinon.stub().resolves(rawMailbox),
      createReader: sinon.stub(),
      createWriter: sinon.stub(),
    });
    createValidatorAnnounceArtifactManager.reset();
    createValidatorAnnounceArtifactManager.returns(null);
    createFeeArtifactManager.reset();
    createFeeArtifactManager.returns({
      readFee,
      createReader: sinon.stub(),
      createWriter: sinon.stub(),
    });
  });

  describe('writer flows read through the signer provider', () => {
    it('createWarpTokenWriter and its read() pass the signer to every manager, including nested ISM/hook/fee', async () => {
      const signer = await MockSigner.connectWithSigner();

      const writer = createWarpTokenWriter(chainMetadata, chainLookup, signer);
      await writer.read(TOKEN_ADDRESS);

      expectAllSame(
        createWarpArtifactManager
          .getCalls()
          .map((c) => c.args[1]?.readProvider),
        signer,
        1,
      );
      // Inherited ISM reader + the writer's own ISM writer.
      expectAllSame(
        createIsmArtifactManager.getCalls().map((c) => c.args[1]?.readProvider),
        signer,
        2,
      );
      expect(createHookArtifactManager.firstCall.args).to.deep.equal([
        chainMetadata,
        { mailbox: MAILBOX_ADDRESS, readProvider: signer },
      ]);
      expectAllSame(
        createHookArtifactManager
          .getCalls()
          .map((c) => c.args[1]?.readProvider),
        signer,
        1,
      );
      expectAllSame(
        createFeeArtifactManager.getCalls().map((c) => c.args[1].readProvider),
        signer,
        1,
      );
    });

    it('keeps the read provider out of the fee read context', async () => {
      const signer = await MockSigner.connectWithSigner();

      const writer = createWarpTokenWriter(chainMetadata, chainLookup, signer);
      await writer.read(TOKEN_ADDRESS);

      expect(readFee.calledOnce).to.equal(true);
      const [feeAddress, readContext] = readFee.firstCall.args;
      expect(feeAddress).to.equal(FEE_ADDRESS);
      expect(Object.keys(readContext)).to.deep.equal(['knownRoutersPerDomain']);
      const remoteRouters = readContext.knownRoutersPerDomain[REMOTE_DOMAIN_ID];
      assert(remoteRouters, `Missing known routers for ${REMOTE_DOMAIN_ID}`);
      expect(remoteRouters.has(REMOTE_ROUTER)).to.equal(true);
    });

    it('createCoreWriter and its read() pass the signer to every manager, including nested ISM/hook', async () => {
      const signer = await MockSigner.connectWithSigner();

      const writer = createCoreWriter(chainMetadata, chainLookup, signer);
      await writer.read(MAILBOX_ADDRESS);

      expect(createMailboxArtifactManager.firstCall.args).to.deep.equal([
        chainMetadata,
        { readProvider: signer },
      ]);
      expectAllSame(
        createMailboxArtifactManager
          .getCalls()
          .map((c) => c.args[1]?.readProvider),
        signer,
        1,
      );
      expectAllSame(
        createValidatorAnnounceArtifactManager
          .getCalls()
          .map((c) => c.args[1]?.readProvider),
        signer,
        1,
      );
      // Inherited ISM reader + the writer's own ISM writer.
      expectAllSame(
        createIsmArtifactManager.getCalls().map((c) => c.args[1]?.readProvider),
        signer,
        2,
      );
      expectAllSame(
        createHookArtifactManager
          .getCalls()
          .map((c) => c.args[1]?.readProvider),
        signer,
        1,
      );
    });

    it('createHookWriter passes the signer and keeps the mailbox', async () => {
      const signer = await MockSigner.connectWithSigner();

      createHookWriter(chainMetadata, chainLookup, signer, {
        mailbox: MAILBOX_ADDRESS,
      });

      expect(createHookArtifactManager.firstCall.args).to.deep.equal([
        chainMetadata,
        { mailbox: MAILBOX_ADDRESS, readProvider: signer },
      ]);
      expect(
        createHookArtifactManager.firstCall.args[1]?.readProvider,
      ).to.equal(signer);
    });

    it('createFeeWriter passes the signer to the manager and a plain read context to the reader', async () => {
      const signer = await MockSigner.connectWithSigner();
      const knownRoutersPerDomain = {
        [REMOTE_DOMAIN_ID]: new Set([REMOTE_ROUTER]),
      };

      const writer = createFeeWriter(chainMetadata, signer, {
        knownRoutersPerDomain,
      });
      assert(writer, 'Expected a fee writer for the test protocol');
      await writer.read(FEE_ADDRESS);

      const [, managerContext] = createFeeArtifactManager.firstCall.args;
      expect(Object.keys(managerContext)).to.have.members([
        'knownRoutersPerDomain',
        'readProvider',
      ]);
      expect(managerContext.readProvider).to.equal(signer);
      expect(managerContext.knownRoutersPerDomain).to.equal(
        knownRoutersPerDomain,
      );
      expect(readFee.firstCall.args).to.deep.equal([
        FEE_ADDRESS,
        { knownRoutersPerDomain },
      ]);
    });
  });

  describe('read-only flows pass no read provider', () => {
    it('createWarpTokenReader and its nested readers omit readProvider', async () => {
      await createWarpTokenReader(chainMetadata, chainLookup).read(
        TOKEN_ADDRESS,
      );

      expect(createWarpArtifactManager.firstCall.args).to.deep.equal([
        chainMetadata,
      ]);
      expect(createIsmArtifactManager.firstCall.args).to.deep.equal([
        chainMetadata,
        { knownDomainIds: [DOMAIN_ID] },
      ]);
      expect(createHookArtifactManager.firstCall.args).to.deep.equal([
        chainMetadata,
        { mailbox: MAILBOX_ADDRESS },
      ]);
      const [, feeManagerContext] = createFeeArtifactManager.firstCall.args;
      expect(Object.keys(feeManagerContext)).to.deep.equal([
        'knownRoutersPerDomain',
      ]);
    });

    it('createCoreReader and its nested readers omit readProvider', async () => {
      await createCoreReader(chainMetadata, chainLookup).read(MAILBOX_ADDRESS);

      expect(createMailboxArtifactManager.firstCall.args).to.deep.equal([
        chainMetadata,
      ]);
      expect(createIsmArtifactManager.firstCall.args).to.deep.equal([
        chainMetadata,
        { knownDomainIds: [DOMAIN_ID] },
      ]);
      expect(createHookArtifactManager.firstCall.args).to.deep.equal([
        chainMetadata,
        { mailbox: MAILBOX_ADDRESS },
      ]);
    });
  });
});
