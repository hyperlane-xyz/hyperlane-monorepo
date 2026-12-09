import { expect } from 'chai';
import { after, before, beforeEach, describe, it } from 'mocha';
import sinon from 'sinon';

import {
  SOLANA_ERROR__JSON_RPC__INVALID_PARAMS,
  isSolanaError,
} from '@solana/errors';
import { generateKeyPairSigner } from '@solana/kit';

import {
  AltVMImpersonatedSubmitter,
  AltVMJsonRpcSubmitter,
  type ArtifactManagerReadContext,
  type ChainMetadataForAltVM,
  type ImpersonatedAccountSubmitterConfig,
  type JsonRpcSubmitterConfig,
  MockProvider,
  ProtocolType,
  SubmitterType,
} from '@hyperlane-xyz/provider-sdk';
import {
  LogFormat,
  assert,
  createHyperlanePinoLogger,
  rootLogger,
  setRootLogger,
} from '@hyperlane-xyz/utils';

import { SvmHookArtifactManager } from '../hook/hook-artifact-manager.js';
import { SvmIsmArtifactManager } from '../ism/ism-artifact-manager.js';
import { SvmWarpArtifactManager } from '../warp/warp-artifact-manager.js';
import { SvmProtocolProvider } from '../clients/protocol.js';
import { SvmSigner } from '../clients/signer.js';

const FAKE_METADATA: ChainMetadataForAltVM = {
  name: 'solanamainnet',
  protocol: ProtocolType.Sealevel,
  domainId: 1399811149,
  chainId: '1399811149',
  rpcUrls: [{ http: 'http://localhost:8899' }],
};

const FAKE_MAILBOX = 'E588QtVUvresuXq2KoNEwAmoifCzYGpRBdHByN9KQMbi';

const TEST_PRIVATE_KEY =
  '0x0000000000000000000000000000000000000000000000000000000000000001';

describe('SvmProtocolProvider', () => {
  let provider: SvmProtocolProvider;

  beforeEach(() => {
    provider = new SvmProtocolProvider();
  });

  describe('createHookArtifactManager', () => {
    it('returns SvmHookArtifactManager with mailbox from context', () => {
      const manager = provider.createHookArtifactManager(FAKE_METADATA, {
        mailbox: FAKE_MAILBOX,
      });
      expect(manager).to.be.instanceOf(SvmHookArtifactManager);
    });

    it('returns SvmHookArtifactManager without mailbox when no context', () => {
      const manager = provider.createHookArtifactManager(FAKE_METADATA);
      expect(manager).to.be.instanceOf(SvmHookArtifactManager);
    });

    it('returns SvmHookArtifactManager when context has no mailbox', () => {
      const manager = provider.createHookArtifactManager(FAKE_METADATA, {});
      expect(manager).to.be.instanceOf(SvmHookArtifactManager);
    });
  });

  describe('createIsmArtifactManager', () => {
    it('returns SvmIsmArtifactManager', () => {
      const manager = provider.createIsmArtifactManager(FAKE_METADATA);
      expect(manager).to.be.instanceOf(SvmIsmArtifactManager);
    });
  });

  describe('createWarpArtifactManager', () => {
    it('returns SvmWarpArtifactManager', () => {
      const manager = provider.createWarpArtifactManager(FAKE_METADATA);
      expect(manager).to.be.instanceOf(SvmWarpArtifactManager);
    });
  });

  describe('getRpcUrls validation', () => {
    it('throws when no rpcUrls', () => {
      const noRpc = { ...FAKE_METADATA, rpcUrls: [] };
      expect(() => provider.createIsmArtifactManager(noRpc)).to.throw(
        'At least one RPC URL is required',
      );
    });

    it('throws when rpcUrls is undefined', () => {
      const noRpc = { ...FAKE_METADATA, rpcUrls: undefined };
      expect(() => provider.createIsmArtifactManager(noRpc)).to.throw(
        'At least one RPC URL is required',
      );
    });

    interface InvalidFirstUrlCase {
      name: string;
      rpcUrls: readonly { http: string }[];
    }

    const invalidFirstUrlCases: InvalidFirstUrlCase[] = [
      { name: 'the only RPC URL is empty', rpcUrls: [{ http: '' }] },
      {
        name: 'the first RPC URL does not parse',
        rpcUrls: [{ http: 'not-a-url' }],
      },
      {
        name: 'the first RPC URL embeds credentials',
        rpcUrls: [{ http: 'https://user:secret-a@a.example' }],
      },
      {
        name: 'the first RPC URL is not http(s)',
        rpcUrls: [{ http: 'ftp://x' }, { http: 'https://a.example' }],
      },
    ];

    for (const c of invalidFirstUrlCases) {
      it(`throws when ${c.name}`, () => {
        const metadata: ChainMetadataForAltVM = {
          name: FAKE_METADATA.name,
          protocol: FAKE_METADATA.protocol,
          domainId: FAKE_METADATA.domainId,
          chainId: FAKE_METADATA.chainId,
          rpcUrls: c.rpcUrls.map(({ http }) => ({ http })),
        };
        // Exact match: the message names the chain, never the URL.
        expect(() => provider.createIsmArtifactManager(metadata)).to.throw(
          /^The first RPC URL must be a valid http\(s\) URL for chain solanamainnet$/,
        );
      });
    }

    it('keeps one failover slot per distinct RPC URL', async () => {
      const urlA = 'https://a.example/key-a';
      const urlB = 'https://b.example/key-b';
      const freshProvider = new SvmProtocolProvider();
      // url A rejects credentials; url B answers with a non-retryable error.
      const fetchStub = sinon
        .stub(globalThis, 'fetch')
        .callsFake(async (input) =>
          input === urlA
            ? new Response('', { status: 401 })
            : new Response(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: '0',
                  error: { code: -32602, message: 'invalid params' },
                }),
                {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                },
              ),
        );
      const metadata: ChainMetadataForAltVM = {
        name: FAKE_METADATA.name,
        protocol: FAKE_METADATA.protocol,
        domainId: FAKE_METADATA.domainId,
        chainId: FAKE_METADATA.chainId,
        rpcUrls: [{ http: urlA }, { http: urlA }, { http: urlB }],
      };

      try {
        const manager = freshProvider.createWarpArtifactManager(metadata);
        let caught: unknown;
        try {
          await manager.readWarpToken(FAKE_MAILBOX);
        } catch (error) {
          caught = error;
        }
        expect(
          isSolanaError(caught, SOLANA_ERROR__JSON_RPC__INVALID_PARAMS),
        ).to.equal(true);
        expect(fetchStub.args.map(([url]) => url)).to.deep.equal([urlA, urlB]);
      } finally {
        sinon.restore();
      }
    });

    it('skips invalid backup RPC URLs with a warning and uses the valid ones', async () => {
      const urlA = 'https://a.example/key-a';
      const urlB = 'https://b.example/key-b';
      const freshProvider = new SvmProtocolProvider();
      // Installed after the provider is constructed: the warning must go to
      // the root logger current at read time.
      const capturingRoot = createHyperlanePinoLogger('silent', LogFormat.JSON);
      // sinon types the stubbed generic `child` as returning Logger<string>.
      const capturingChild = capturingRoot.child<string>({});
      const warn = sinon.stub(capturingChild, 'warn');
      const child = sinon.stub(capturingRoot, 'child').returns(capturingChild);
      // url A throttles; url B answers with a non-retryable JSON-RPC error.
      const fetchStub = sinon
        .stub(globalThis, 'fetch')
        .callsFake(async (input) =>
          input === urlA
            ? new Response('', { status: 429 })
            : new Response(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: '0',
                  error: { code: -32602, message: 'invalid params' },
                }),
                {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                },
              ),
        );
      const metadata: ChainMetadataForAltVM = {
        name: FAKE_METADATA.name,
        protocol: FAKE_METADATA.protocol,
        domainId: FAKE_METADATA.domainId,
        chainId: FAKE_METADATA.chainId,
        rpcUrls: [
          { http: urlA },
          { http: '' },
          { http: 'ftp://x.example/key-c' },
          { http: 'https://user:secret-d@d.example' },
          { http: urlB },
        ],
      };

      const previousRoot = rootLogger;
      setRootLogger(capturingRoot);
      try {
        // Warp token type detection is a single getMultipleAccounts request,
        // so the read settles only after every fetch it made.
        const manager = freshProvider.createWarpArtifactManager(metadata);
        let caught: unknown;
        try {
          await manager.readWarpToken(FAKE_MAILBOX);
        } catch (error) {
          caught = error;
        }
        expect(
          isSolanaError(caught, SOLANA_ERROR__JSON_RPC__INVALID_PARAMS),
        ).to.equal(true);

        expect(fetchStub.args.map(([url]) => url)).to.deep.equal([urlA, urlB]);
        const skipWarnings = warn.args.filter(
          ([, message]) =>
            message ===
            'Skipping backup RPC URL that is not a valid http(s) URL',
        );
        expect(skipWarnings.map(([fields]) => fields)).to.deep.equal([
          { chain: 'solanamainnet', metadataRpcUrlIndex: 1 },
          { chain: 'solanamainnet', metadataRpcUrlIndex: 2 },
          { chain: 'solanamainnet', metadataRpcUrlIndex: 3 },
        ]);
        expect(JSON.stringify(warn.args)).to.not.include('key-c');
        expect(JSON.stringify(warn.args)).to.not.include('secret-d');
        expect(child.calledWith({ module: 'SvmProtocolProvider' })).to.equal(
          true,
        );
      } finally {
        setRootLogger(previousRoot);
        sinon.restore();
      }
    });
  });

  describe('readProvider', () => {
    // Reads can leave requests in flight after they settle, and those land in
    // later tests. Each test therefore gets its own hosts and asserts only on
    // them, and fetch stays stubbed for the whole block so stragglers never
    // reach the network.
    let nextTestId = 0;
    function createEndpoints() {
      const id = nextTestId++;
      const signerUrl = `https://signer-${id}.example/rpc`;
      const failoverUrlA = `https://failover-a-${id}.example/rpc`;
      const failoverUrlB = `https://failover-b-${id}.example/rpc`;
      const metadata = (urls: string[]): ChainMetadataForAltVM => ({
        name: FAKE_METADATA.name,
        protocol: FAKE_METADATA.protocol,
        domainId: FAKE_METADATA.domainId,
        chainId: FAKE_METADATA.chainId,
        rpcUrls: urls.map((http) => ({ http })),
      });
      const ownUrls = new Set([signerUrl, failoverUrlA, failoverUrlB]);
      return {
        signerUrl,
        failoverUrlA,
        managerMetadata: metadata([failoverUrlA, failoverUrlB]),
        signerMetadata: metadata([signerUrl]),
        fetchedUrls: (): string[] =>
          fetchStub.args
            .map(([url]) => url)
            .filter((url): url is string => typeof url === 'string')
            .filter((url) => ownUrls.has(url)),
      };
    }

    interface Case {
      name: string;
      read: (
        protocolProvider: SvmProtocolProvider,
        managerMetadata: ChainMetadataForAltVM,
        context: ArtifactManagerReadContext,
      ) => Promise<unknown>;
    }

    const cases: Case[] = [
      {
        name: 'ism',
        read: async (p, managerMetadata, context) =>
          p
            .createIsmArtifactManager(managerMetadata, context)
            .readIsm(FAKE_MAILBOX),
      },
      {
        name: 'hook',
        read: async (p, managerMetadata, context) =>
          p
            .createHookArtifactManager(managerMetadata, context)
            .readHook(FAKE_MAILBOX),
      },
      {
        name: 'warp',
        read: async (p, managerMetadata, context) =>
          p
            .createWarpArtifactManager(managerMetadata, context)
            .readWarpToken(FAKE_MAILBOX),
      },
      {
        name: 'mailbox',
        read: async (p, managerMetadata, context) =>
          p
            .createMailboxArtifactManager(managerMetadata, context)
            .readMailbox(FAKE_MAILBOX),
      },
      {
        name: 'validator announce',
        read: async (p, managerMetadata, context) =>
          p
            .createValidatorAnnounceArtifactManager(managerMetadata, context)
            .readValidatorAnnounce(FAKE_MAILBOX),
      },
      {
        name: 'fee',
        read: async (p, managerMetadata, context) => {
          const manager = p.createFeeArtifactManager(managerMetadata, {
            knownRoutersPerDomain: {},
            readProvider: context.readProvider,
          });
          assert(manager, 'Expected a Sealevel fee artifact manager');
          return manager.readFee(FAKE_MAILBOX, { knownRoutersPerDomain: {} });
        },
      },
    ];

    // Every URL answers with a non-retryable JSON-RPC error, so a read only
    // ever fetches from the first endpoint it tried.
    let fetchStub: sinon.SinonStub<
      Parameters<typeof fetch>,
      ReturnType<typeof fetch>
    >;
    before(() => {
      fetchStub = sinon.stub(globalThis, 'fetch').callsFake(
        async () =>
          new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: '0',
              error: { code: -32602, message: 'invalid params' },
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          ),
      );
    });
    after(() => fetchStub.restore());

    async function settle(read: Promise<unknown>): Promise<void> {
      try {
        await read;
      } catch (error: unknown) {
        expect(
          isSolanaError(error, SOLANA_ERROR__JSON_RPC__INVALID_PARAMS),
        ).to.equal(true);
      }
    }

    for (const c of cases) {
      it(`${c.name} manager reads through the readProvider rpc`, async () => {
        const { signerUrl, managerMetadata, signerMetadata, fetchedUrls } =
          createEndpoints();
        const signer = await SvmSigner.connectWithSigner(
          signerMetadata,
          await generateKeyPairSigner(),
        );

        await settle(
          c.read(new SvmProtocolProvider(), managerMetadata, {
            readProvider: signer,
          }),
        );

        const urls = fetchedUrls();
        expect(urls).to.not.deep.equal([]);
        expect(urls.every((url) => url === signerUrl)).to.equal(true);
      });

      it(`${c.name} manager reads through the failover client without a readProvider`, async () => {
        const { failoverUrlA, managerMetadata, fetchedUrls } =
          createEndpoints();

        await settle(c.read(new SvmProtocolProvider(), managerMetadata, {}));

        const urls = fetchedUrls();
        expect(urls).to.not.deep.equal([]);
        expect(urls.every((url) => url === failoverUrlA)).to.equal(true);
      });

      it(`${c.name} manager rejects a readProvider that is not a Sealevel provider`, async () => {
        const { managerMetadata, fetchedUrls } = createEndpoints();
        const readProvider = await MockProvider.connect();

        let caught: unknown;
        try {
          await c.read(new SvmProtocolProvider(), managerMetadata, {
            readProvider,
          });
        } catch (error: unknown) {
          caught = error;
        }

        assert(caught instanceof Error, 'Expected the read to throw');
        expect(caught.message).to.equal(
          'Read provider for chain solanamainnet is not a Sealevel provider',
        );
        expect(fetchedUrls()).to.deep.equal([]);
      });
    }
  });

  describe('createSubmitter', () => {
    interface Case {
      name: string;
      config: JsonRpcSubmitterConfig | ImpersonatedAccountSubmitterConfig;
      expectedInstance:
        | typeof AltVMJsonRpcSubmitter
        | typeof AltVMImpersonatedSubmitter;
      expectedSubmitterType: string;
    }

    const cases: Case[] = [
      {
        name: 'jsonRpc',
        config: {
          type: SubmitterType.JsonRpc,
          chain: FAKE_METADATA.name,
          privateKey: TEST_PRIVATE_KEY,
        },
        expectedInstance: AltVMJsonRpcSubmitter,
        // Released label is 'jsonRPC' (capital RPC), distinct from the config
        // discriminant SubmitterType.JsonRpc; preserved for external consumers.
        expectedSubmitterType: 'jsonRPC',
      },
      {
        // Keyless: the impersonated submitter pays fees from a fixed fork
        // account, so no private key is supplied. userAddress scopes which
        // account the Sealevel signer will impersonate.
        name: 'impersonatedAccount',
        config: {
          type: SubmitterType.ImpersonatedAccount,
          chain: FAKE_METADATA.name,
          userAddress: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9nWLyBpb',
        },
        expectedInstance: AltVMImpersonatedSubmitter,
        expectedSubmitterType: SubmitterType.ImpersonatedAccount,
      },
    ];

    for (const c of cases) {
      it(`dispatches ${c.name} to the matching submitter`, async () => {
        const submitter = await provider.createSubmitter(
          FAKE_METADATA,
          c.config,
        );

        expect(submitter).to.be.instanceOf(c.expectedInstance);
        // txSubmitterType lives on the concrete submitter, not the
        // ITransactionSubmitter interface — narrow before reading it.
        assert(
          submitter instanceof AltVMJsonRpcSubmitter ||
            submitter instanceof AltVMImpersonatedSubmitter,
          'expected an AltVM submitter instance',
        );
        expect(submitter.txSubmitterType).to.equal(c.expectedSubmitterType);
      });
    }

    it('throws for the file submitter type', async () => {
      try {
        await provider.createSubmitter(FAKE_METADATA, {
          type: SubmitterType.File,
          chain: FAKE_METADATA.name,
          filepath: '/tmp/does-not-matter.yaml',
        });
        expect.fail('expected createSubmitter to throw for the file submitter');
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        expect(message).to.include(
          'File submission is a Node/CLI-layer concern',
        );
      }
    });
  });
});
