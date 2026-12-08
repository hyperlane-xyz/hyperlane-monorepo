import { expect } from 'chai';
import { Wallet } from 'ethers';
import { createServer, type Server } from 'node:http';
import { Wallet as ZKSyncWallet } from 'zksync-ethers';

import { AltVMJsonRpcSubmitter } from '@hyperlane-xyz/deploy-sdk';
import { type AltVM, ProtocolType } from '@hyperlane-xyz/provider-sdk';
import {
  type AnnotatedTx,
  type TxReceipt,
} from '@hyperlane-xyz/provider-sdk/module';
import {
  type ChainMetadata,
  ChainTechnicalStack,
  EV5JsonRpcTxSubmitter,
  MultiProtocolProvider,
  MultiProvider,
  type SubmitterMetadata,
  TxSubmitterType,
  getSubmitter,
  test1,
  testSealevelChain,
} from '@hyperlane-xyz/sdk';
import { SealevelSigner } from '@hyperlane-xyz/sealevel-sdk';
import { TronWallet } from '@hyperlane-xyz/tron-sdk';
import { type Address, assert } from '@hyperlane-xyz/utils';

import {
  type ExtendedNestedSubmitterMetadata,
  type ExtendedSubmissionStrategy,
} from '../../../submitters/types.js';
import { type AltVmProtocolRegistry } from '../../altvm.js';

import {
  type JsonRpcSignerSetting,
  type KeyedJsonRpcSubmitter,
  SignerSettingField,
  SubmitterSignerResolver,
  assertRoutingChildSigners,
  assertStrategySigners,
  buildAltVmJsonRpcSubmitterFactory,
  buildEvmJsonRpcSubmitterFactory,
} from './submitterSigners.js';
import { HttpRemoteEvmSigner } from './HttpRemoteEvmSigner.js';

// Deterministic hardhat/anvil accounts 1 and 2.
const KEY_A =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ADDRESS_A = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const KEY_B =
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const ADDRESS_B = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
// ADDRESS_A in base58.
const TRON_ADDRESS_A = 'TLEaY8XoqpBmndLsjcfThgdKLN1ssNuUcF';

const EVM_CHAIN = test1.name;
const TRON_CHAIN = 'trontest';
const ZKSYNC_CHAIN = 'zksynctest';
const SEALEVEL_CHAIN = testSealevelChain.name;
const STARKNET_CHAIN = 'starknettest';
const SEALEVEL_KEY = 'sealevel-test-key';
const STARKNET_KEY = '0x01';
const STARKNET_ACCOUNT =
  '0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7';
const STARKNET_OTHER_ACCOUNT =
  '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const SEALEVEL_SIGNER = 'DDeK1sBSsLLsuDiknEtMuUuXLmMKovVUhvXfCTxkWTVB';
const SEALEVEL_OTHER = 'DDEK1sBSsLLsuDiknEtMuUuXLmMKovVUhvXfCTxkWTVB';

const chainMetadata: Record<string, ChainMetadata> = {
  [EVM_CHAIN]: test1,
  [TRON_CHAIN]: {
    chainId: 3448148188,
    domainId: 3448148188,
    name: TRON_CHAIN,
    protocol: ProtocolType.Tron,
    rpcUrls: [{ http: 'http://127.0.0.1:9090' }],
  },
  [ZKSYNC_CHAIN]: {
    chainId: 300,
    domainId: 300,
    name: ZKSYNC_CHAIN,
    protocol: ProtocolType.Ethereum,
    technicalStack: ChainTechnicalStack.ZkSync,
    rpcUrls: [{ http: 'http://127.0.0.1:8546' }],
  },
  [SEALEVEL_CHAIN]: testSealevelChain,
  [STARKNET_CHAIN]: {
    chainId: '0x534e5f5345504f4c4941',
    domainId: 5854809,
    name: STARKNET_CHAIN,
    protocol: ProtocolType.Starknet,
    rpcUrls: [{ http: 'http://127.0.0.1:5050' }],
  },
};

type AltVmSigner = AltVM.ISigner<AnnotatedTx, TxReceipt>;

function keySetting(value: string): JsonRpcSignerSetting {
  return { field: SignerSettingField.PrivateKey, value };
}

function stubAltVmSigner(address: Address): AltVmSigner {
  const signer = { getSignerAddress: () => address };
  // CAST: test double implementing only the signer method under test.
  return signer as unknown as AltVmSigner;
}

interface CreatedSigner {
  protocol: ProtocolType;
  privateKey: string;
  accountAddress?: string;
}

describe('submitter signers', () => {
  let multiProvider: MultiProvider;
  let multiProtocolProvider: MultiProtocolProvider;
  let createdSigners: CreatedSigner[];
  let altVmSignerAddress: Address;
  let nextSignerCreationError: string | undefined;
  let resolver: SubmitterSignerResolver;

  beforeEach(() => {
    multiProvider = new MultiProvider(chainMetadata);
    multiProtocolProvider = new MultiProtocolProvider(chainMetadata);
    createdSigners = [];
    altVmSignerAddress = SEALEVEL_SIGNER;
    nextSignerCreationError = undefined;
    const protocolRegistry: AltVmProtocolRegistry = {
      hasProtocol: () => true,
      getProtocolProvider: () => ({
        createSigner: async (metadata, config) => {
          createdSigners.push({
            protocol: metadata.protocol,
            privateKey: config.privateKey,
            accountAddress: config.accountAddress,
          });
          const error = nextSignerCreationError;
          if (error) {
            nextSignerCreationError = undefined;
            throw new Error(error);
          }
          return stubAltVmSigner(altVmSignerAddress);
        },
      }),
    };
    resolver = new SubmitterSignerResolver(
      multiProvider,
      multiProtocolProvider,
      protocolRegistry,
    );
  });

  async function getError(promise: Promise<unknown>): Promise<Error> {
    const error = await promise.then(
      () => undefined,
      (err: unknown) => err,
    );
    assert(error instanceof Error, 'Expected the promise to reject');
    return error;
  }

  describe('the EVM jsonRpc submitter factory', () => {
    interface Case {
      name: string;
      metadata: SubmitterMetadata;
      expectedSigner?: {
        address: Address;
        type: typeof Wallet | typeof TronWallet | typeof ZKSyncWallet;
      };
    }

    const cases: Case[] = [
      {
        name: 'uses the chain signer for a submitter without a privateKey',
        metadata: { type: TxSubmitterType.JSON_RPC, chain: EVM_CHAIN },
      },
      {
        name: 'signs with the privateKey of the submitter',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: EVM_CHAIN,
          privateKey: KEY_A,
        },
        expectedSigner: { address: ADDRESS_A, type: Wallet },
      },
      {
        name: 'signs with the privateKey of a submitter whose userAddress is its address in another casing',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: EVM_CHAIN,
          privateKey: KEY_A,
          userAddress: ADDRESS_A.toLowerCase(),
        },
        expectedSigner: { address: ADDRESS_A, type: Wallet },
      },
      {
        name: 'signs with a Tron wallet on a Tron chain',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: TRON_CHAIN,
          privateKey: KEY_A,
          userAddress: TRON_ADDRESS_A,
        },
        expectedSigner: { address: ADDRESS_A, type: TronWallet },
      },
      {
        name: 'signs with a zkSync wallet on a zkSync chain',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: ZKSYNC_CHAIN,
          privateKey: KEY_A,
        },
        expectedSigner: { address: ADDRESS_A, type: ZKSyncWallet },
      },
    ];

    for (const { name, metadata, expectedSigner } of cases) {
      it(name, async () => {
        const submitter = await buildEvmJsonRpcSubmitterFactory(resolver)(
          multiProvider,
          metadata,
          {},
          getSubmitter,
        );

        assert(
          submitter instanceof EV5JsonRpcTxSubmitter,
          `Expected a ${TxSubmitterType.JSON_RPC} submitter`,
        );
        if (!expectedSigner) {
          expect(submitter.signer).to.equal(undefined);
          return;
        }
        assert(submitter.signer, 'Expected the submitter to have a signer');
        expect(submitter.signer).to.be.instanceOf(expectedSigner.type);
        expect(await submitter.signer.getAddress()).to.equal(
          expectedSigner.address,
        );
        // The submitter connects its signer to the chain provider, as the
        // MultiProvider does its own, keeping the wallet type.
        const connected = submitter.signer.connect(
          multiProvider.getProvider(metadata.chain),
        );
        expect(connected).to.be.instanceOf(expectedSigner.type);
        expect(await connected.getAddress()).to.equal(expectedSigner.address);
      });
    }

    it('rejects a privateKey of another account than the userAddress, without the key in the error', async () => {
      const error = await getError(
        Promise.resolve(
          buildEvmJsonRpcSubmitterFactory(resolver)(
            multiProvider,
            {
              type: TxSubmitterType.JSON_RPC,
              chain: EVM_CHAIN,
              privateKey: KEY_A,
              userAddress: ADDRESS_B,
            },
            {},
            getSubmitter,
          ),
        ),
      );

      expect(error.message).to.equal(
        `${TxSubmitterType.JSON_RPC} submitter on ${EVM_CHAIN} has a privateKey for ${ADDRESS_A}, but its userAddress is ${ADDRESS_B}`,
      );
      expect(error.message.includes(KEY_A.slice(2))).to.equal(false);
    });

    it('rejects a malformed privateKey without the key in the error', async () => {
      const malformedKey = `${KEY_A}1`;

      const error = await getError(
        Promise.resolve(
          buildEvmJsonRpcSubmitterFactory(resolver)(
            multiProvider,
            {
              type: TxSubmitterType.JSON_RPC,
              chain: EVM_CHAIN,
              privateKey: malformedKey,
            },
            {},
            getSubmitter,
          ),
        ),
      );

      expect(error.message).to.equal(
        `Failed to create the signer of chain ${EVM_CHAIN} from its private key`,
      );
    });

    it('reports a Tron wallet failure other than the key with its own cause', async () => {
      const badRpcChain = 'tronbadrpc';
      const metadata: ChainMetadata = {
        chainId: 3448148189,
        domainId: 3448148189,
        name: badRpcChain,
        protocol: ProtocolType.Tron,
        rpcUrls: [{ http: 'ftp://127.0.0.1' }],
      };
      const badRpcResolver = new SubmitterSignerResolver(
        new MultiProvider({ [badRpcChain]: metadata }),
        new MultiProtocolProvider({ [badRpcChain]: metadata }),
      );

      const error = await getError(
        badRpcResolver.getEvmSigner(badRpcChain, keySetting(KEY_A)),
      );

      expect(error.message).to.equal('Invalid URL provided to HttpProvider');
      expect(error.message.includes(KEY_A.slice(2))).to.equal(false);
    });

    it('reuses the signer of a key on the same chain', async () => {
      const first = await resolver.getEvmSigner(EVM_CHAIN, keySetting(KEY_A));
      const second = await resolver.getEvmSigner(EVM_CHAIN, keySetting(KEY_A));
      const other = await resolver.getEvmSigner(EVM_CHAIN, keySetting(KEY_B));

      expect(second).to.equal(first);
      expect(await other.getAddress()).to.equal(ADDRESS_B);
    });
  });

  describe('the AltVM jsonRpc submitter factory', () => {
    const chainSigner = stubAltVmSigner(SEALEVEL_OTHER);

    interface Case {
      name: string;
      metadata: SubmitterMetadata;
      /** The address of the signers the protocol provider creates. */
      createdSignerAddress: Address;
      expectedCreatedSigners: CreatedSigner[];
      expectedSignerAddress: Address;
    }

    const cases: Case[] = [
      {
        name: 'uses the chain signer for a submitter without a privateKey',
        metadata: { type: TxSubmitterType.JSON_RPC, chain: SEALEVEL_CHAIN },
        createdSignerAddress: SEALEVEL_SIGNER,
        expectedCreatedSigners: [],
        expectedSignerAddress: SEALEVEL_OTHER,
      },
      {
        name: 'signs with the privateKey of the submitter',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: SEALEVEL_CHAIN,
          privateKey: SEALEVEL_KEY,
          userAddress: SEALEVEL_SIGNER,
        },
        createdSignerAddress: SEALEVEL_SIGNER,
        expectedCreatedSigners: [
          {
            protocol: ProtocolType.Sealevel,
            privateKey: SEALEVEL_KEY,
            accountAddress: undefined,
          },
        ],
        expectedSignerAddress: SEALEVEL_SIGNER,
      },
      {
        name: 'signs from the accountAddress account on Starknet',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: STARKNET_CHAIN,
          privateKey: STARKNET_KEY,
          accountAddress: STARKNET_ACCOUNT,
        },
        createdSignerAddress: STARKNET_ACCOUNT,
        expectedCreatedSigners: [
          {
            protocol: ProtocolType.Starknet,
            privateKey: STARKNET_KEY,
            accountAddress: STARKNET_ACCOUNT,
          },
        ],
        expectedSignerAddress: STARKNET_ACCOUNT,
      },
      {
        name: 'signs from the userAddress account on Starknet without an accountAddress',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: STARKNET_CHAIN,
          privateKey: STARKNET_KEY,
          userAddress: STARKNET_ACCOUNT,
        },
        createdSignerAddress: STARKNET_ACCOUNT,
        expectedCreatedSigners: [
          {
            protocol: ProtocolType.Starknet,
            privateKey: STARKNET_KEY,
            accountAddress: STARKNET_ACCOUNT,
          },
        ],
        expectedSignerAddress: STARKNET_ACCOUNT,
      },
      {
        name: 'signs from the accountAddress account on Starknet when the userAddress is that account',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: STARKNET_CHAIN,
          privateKey: STARKNET_KEY,
          userAddress: STARKNET_ACCOUNT,
          accountAddress: STARKNET_ACCOUNT,
        },
        createdSignerAddress: STARKNET_ACCOUNT,
        expectedCreatedSigners: [
          {
            protocol: ProtocolType.Starknet,
            privateKey: STARKNET_KEY,
            accountAddress: STARKNET_ACCOUNT,
          },
        ],
        expectedSignerAddress: STARKNET_ACCOUNT,
      },
    ];

    for (const {
      name,
      metadata,
      createdSignerAddress,
      expectedCreatedSigners,
      expectedSignerAddress,
    } of cases) {
      it(name, async () => {
        altVmSignerAddress = createdSignerAddress;
        const submitter = await buildAltVmJsonRpcSubmitterFactory(
          resolver,
          chainSigner,
        )(multiProvider, metadata);

        expect(submitter).to.be.instanceOf(AltVMJsonRpcSubmitter);
        expect(submitter.config).to.deep.equal({ chain: metadata.chain });
        expect(submitter.signer.getSignerAddress()).to.equal(
          expectedSignerAddress,
        );
        expect(createdSigners).to.deep.equal(expectedCreatedSigners);
      });
    }

    interface ErrorCase {
      name: string;
      metadata: SubmitterMetadata;
      expectedError: string;
    }

    const errorCases: ErrorCase[] = [
      {
        name: 'rejects a Starknet submitter with a privateKey but no accountAddress or userAddress',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: STARKNET_CHAIN,
          privateKey: STARKNET_KEY,
        },
        expectedError: `${TxSubmitterType.JSON_RPC} submitter on Starknet chain ${STARKNET_CHAIN} has a privateKey but no accountAddress or userAddress for its account`,
      },
      {
        name: 'rejects a privateKey of another account than the userAddress',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: SEALEVEL_CHAIN,
          privateKey: SEALEVEL_KEY,
          userAddress: SEALEVEL_OTHER,
        },
        expectedError: `${TxSubmitterType.JSON_RPC} submitter on ${SEALEVEL_CHAIN} has a privateKey for ${SEALEVEL_SIGNER}, but its userAddress is ${SEALEVEL_OTHER}`,
      },
    ];

    for (const { name, metadata, expectedError } of errorCases) {
      it(name, async () => {
        const error = await getError(
          buildAltVmJsonRpcSubmitterFactory(resolver, chainSigner)(
            multiProvider,
            metadata,
          ),
        );

        expect(error.message).to.equal(expectedError);
      });
    }

    it('rejects a Starknet submitter whose accountAddress is not its userAddress', async () => {
      altVmSignerAddress = STARKNET_OTHER_ACCOUNT;

      const error = await getError(
        buildAltVmJsonRpcSubmitterFactory(resolver, chainSigner)(
          multiProvider,
          {
            type: TxSubmitterType.JSON_RPC,
            chain: STARKNET_CHAIN,
            privateKey: STARKNET_KEY,
            userAddress: STARKNET_ACCOUNT,
            accountAddress: STARKNET_OTHER_ACCOUNT,
          },
        ),
      );

      expect(error.message).to.equal(
        `${TxSubmitterType.JSON_RPC} submitter on ${STARKNET_CHAIN} has a privateKey for ${STARKNET_OTHER_ACCOUNT}, but its userAddress is ${STARKNET_ACCOUNT}`,
      );
      expect(createdSigners).to.deep.equal([
        {
          protocol: ProtocolType.Starknet,
          privateKey: STARKNET_KEY,
          accountAddress: STARKNET_OTHER_ACCOUNT,
        },
      ]);
    });

    it('creates the signer again after its creation failed', async () => {
      nextSignerCreationError = 'connection refused';
      const submitter = {
        chain: SEALEVEL_CHAIN,
        signer: keySetting(SEALEVEL_KEY),
      };

      const error = await getError(resolver.getAltVmSigner(submitter));
      const signer = await resolver.getAltVmSigner(submitter);

      expect(error.message).to.equal(
        `Failed to create the ${ProtocolType.Sealevel} signer of chain ${SEALEVEL_CHAIN} from its private key: connection refused`,
      );
      expect(signer.getSignerAddress()).to.equal(SEALEVEL_SIGNER);
      expect(createdSigners).to.have.lengthOf(2);
    });

    it('redacts the privateKey from the error of a failed signer creation', async () => {
      nextSignerCreationError = `invalid key 0x${SEALEVEL_KEY} (${SEALEVEL_KEY.toUpperCase()})`;

      const error = await getError(
        resolver.getAltVmSigner({
          chain: SEALEVEL_CHAIN,
          signer: keySetting(SEALEVEL_KEY),
        }),
      );

      expect(error.message).to.equal(
        `Failed to create the ${ProtocolType.Sealevel} signer of chain ${SEALEVEL_CHAIN} from its private key: invalid key 0x[REDACTED] ([REDACTED])`,
      );
    });

    interface ChainSignerCase {
      name: string;
      registered: KeyedJsonRpcSubmitter;
      submitter: KeyedJsonRpcSubmitter;
      expectedChainSigner: boolean;
    }

    const chainSignerCases: ChainSignerCase[] = [
      {
        name: 'reuses the chain signer for its key',
        registered: { chain: SEALEVEL_CHAIN, signer: keySetting(SEALEVEL_KEY) },
        submitter: {
          chain: SEALEVEL_CHAIN,
          signer: keySetting(SEALEVEL_KEY),
          userAddress: SEALEVEL_SIGNER,
        },
        expectedChainSigner: true,
      },
      {
        name: 'reuses the chain signer for its signerUrl',
        registered: {
          chain: SEALEVEL_CHAIN,
          signer: {
            field: SignerSettingField.SignerUrl,
            value: `http://127.0.0.1:3333/#${SEALEVEL_SIGNER}`,
          },
        },
        submitter: {
          chain: SEALEVEL_CHAIN,
          signer: {
            field: SignerSettingField.SignerUrl,
            value: `http://127.0.0.1:3333/#${SEALEVEL_SIGNER}`,
          },
          userAddress: SEALEVEL_SIGNER,
        },
        expectedChainSigner: true,
      },
      {
        name: 'reuses the Starknet chain signer for a submitter with its account settings',
        registered: {
          chain: STARKNET_CHAIN,
          signer: keySetting(STARKNET_KEY),
          accountAddress: STARKNET_ACCOUNT,
        },
        submitter: {
          chain: STARKNET_CHAIN,
          signer: keySetting(STARKNET_KEY),
          accountAddress: STARKNET_ACCOUNT,
        },
        expectedChainSigner: true,
      },
      {
        name: 'reuses the Starknet chain signer for a submitter whose userAddress is its accountAddress',
        registered: {
          chain: STARKNET_CHAIN,
          signer: keySetting(STARKNET_KEY),
          accountAddress: STARKNET_ACCOUNT,
        },
        submitter: {
          chain: STARKNET_CHAIN,
          signer: keySetting(STARKNET_KEY),
          userAddress: STARKNET_ACCOUNT,
        },
        expectedChainSigner: true,
      },
      {
        name: 'creates a Starknet signer for another account of the chain signer key',
        registered: {
          chain: STARKNET_CHAIN,
          signer: keySetting(STARKNET_KEY),
          userAddress: STARKNET_ACCOUNT,
        },
        submitter: {
          chain: STARKNET_CHAIN,
          signer: keySetting(STARKNET_KEY),
          userAddress: STARKNET_OTHER_ACCOUNT,
        },
        expectedChainSigner: false,
      },
    ];

    for (const {
      name,
      registered,
      submitter,
      expectedChainSigner,
    } of chainSignerCases) {
      it(name, async () => {
        resolver.registerAltVmChainSigner(registered, chainSigner);

        const signer = await resolver.getAltVmSigner(submitter);

        expect(signer === chainSigner).to.equal(expectedChainSigner);
        expect(createdSigners).to.have.lengthOf(expectedChainSigner ? 0 : 1);
      });
    }

    it('rejects a Starknet submitter without an account whose key another submitter used', async () => {
      await resolver.getAltVmSigner({
        chain: STARKNET_CHAIN,
        signer: keySetting(STARKNET_KEY),
        userAddress: STARKNET_ACCOUNT,
      });

      const error = await getError(
        resolver.getAltVmSigner({
          chain: STARKNET_CHAIN,
          signer: keySetting(STARKNET_KEY),
        }),
      );

      expect(error.message).to.equal(
        `${TxSubmitterType.JSON_RPC} submitter on Starknet chain ${STARKNET_CHAIN} has a privateKey but no accountAddress or userAddress for its account`,
      );
    });

    it('creates one Starknet signer per account of a shared key', async () => {
      for (const userAddress of [
        STARKNET_ACCOUNT,
        STARKNET_OTHER_ACCOUNT,
        STARKNET_ACCOUNT,
      ]) {
        await resolver.getAltVmSigner({
          chain: STARKNET_CHAIN,
          signer: keySetting(STARKNET_KEY),
          userAddress,
        });
      }

      expect(createdSigners).to.deep.equal([
        {
          protocol: ProtocolType.Starknet,
          privateKey: STARKNET_KEY,
          accountAddress: STARKNET_ACCOUNT,
        },
        {
          protocol: ProtocolType.Starknet,
          privateKey: STARKNET_KEY,
          accountAddress: STARKNET_OTHER_ACCOUNT,
        },
      ]);
    });
  });

  describe('assertRoutingChildSigners', () => {
    function routing(
      chain: string,
      submitters: Record<Address, { privateKey?: string }>,
    ): ExtendedSubmissionStrategy['submitter'] {
      return {
        type: TxSubmitterType.ROUTING_SENDER,
        chain,
        submitters: Object.fromEntries(
          Object.entries(submitters).map(([sender, { privateKey }]) => [
            sender,
            { type: TxSubmitterType.JSON_RPC, chain, privateKey },
          ]),
        ),
        fallbackSubmitter: {
          type: TxSubmitterType.JSON_RPC,
          chain,
          privateKey: KEY_B,
        },
      };
    }

    interface Case {
      name: string;
      submitter: ExtendedSubmissionStrategy['submitter'];
      expectedError?: string;
    }

    const cases: Case[] = [
      {
        name: 'accepts children whose privateKey is their sender key',
        submitter: routing(EVM_CHAIN, {
          [ADDRESS_A]: { privateKey: KEY_A },
          [ADDRESS_B]: { privateKey: KEY_B },
        }),
      },
      {
        name: 'accepts a child without a privateKey',
        submitter: routing(EVM_CHAIN, { [ADDRESS_B]: {} }),
      },
      {
        name: 'accepts a Tron child keyed by the base58 address of its privateKey',
        submitter: routing(TRON_CHAIN, {
          [TRON_ADDRESS_A]: { privateKey: KEY_A },
        }),
      },
      {
        name: 'ignores a submitter that is not a routingSender',
        submitter: {
          type: TxSubmitterType.JSON_RPC,
          chain: EVM_CHAIN,
          privateKey: KEY_A,
          userAddress: ADDRESS_B,
        },
      },
      {
        name: 'rejects a child whose privateKey is not its sender key',
        submitter: routing(EVM_CHAIN, {
          [ADDRESS_A]: { privateKey: KEY_A },
          [ADDRESS_B]: { privateKey: KEY_A },
        }),
        expectedError: `routingSender submitter on ${EVM_CHAIN} has a ${TxSubmitterType.JSON_RPC} submitter for ${ADDRESS_B} whose privateKey is for ${ADDRESS_A}`,
      },
    ];

    for (const { name, submitter, expectedError } of cases) {
      it(name, async () => {
        const check = assertRoutingChildSigners(
          multiProvider,
          submitter,
          resolver,
        );

        if (!expectedError) {
          await check;
          return;
        }
        const error = await getError(check);
        expect(error.message).to.equal(expectedError);
        expect(error.message.includes(KEY_A.slice(2))).to.equal(false);
      });
    }

    it('checks the AltVM children with the signer of their privateKey', async () => {
      const error = await getError(
        assertRoutingChildSigners(
          multiProvider,
          {
            type: TxSubmitterType.ROUTING_SENDER,
            chain: SEALEVEL_CHAIN,
            submitters: {
              [SEALEVEL_OTHER]: {
                type: TxSubmitterType.JSON_RPC,
                chain: SEALEVEL_CHAIN,
                privateKey: SEALEVEL_KEY,
              },
            },
            fallbackSubmitter: {
              type: TxSubmitterType.JSON_RPC,
              chain: SEALEVEL_CHAIN,
            },
          },
          resolver,
        ),
      );

      expect(error.message).to.equal(
        `routingSender submitter on ${SEALEVEL_CHAIN} has a ${TxSubmitterType.JSON_RPC} submitter for ${SEALEVEL_OTHER} whose privateKey is for ${SEALEVEL_SIGNER}`,
      );
      expect(createdSigners).to.deep.equal([
        {
          protocol: ProtocolType.Sealevel,
          privateKey: SEALEVEL_KEY,
          accountAddress: undefined,
        },
      ]);
    });
  });

  describe('signerUrl', () => {
    const TOKEN = 'cd'.repeat(32);
    const previousToken = process.env.HYP_HTTP_SIGNER_TOKEN;
    let server: Server | undefined;
    let serverUrl: string;
    let accountAddresses: Record<string, Address>;
    let accountRequests: string[];

    function signerUrl(address: Address): string {
      return `${serverUrl}/#${address}`;
    }

    function urlSetting(address: Address): JsonRpcSignerSetting {
      return { field: SignerSettingField.SignerUrl, value: signerUrl(address) };
    }

    beforeEach(async () => {
      process.env.HYP_HTTP_SIGNER_TOKEN = TOKEN;
      accountAddresses = {
        [EVM_CHAIN]: ADDRESS_A,
        [SEALEVEL_CHAIN]: SEALEVEL_SIGNER,
      };
      accountRequests = [];
      const testServer = createServer((request, response) => {
        response.setHeader('Content-Type', 'application/json');
        const chain = decodeURIComponent(
          (request.url ?? '').replace('/signer/account/', ''),
        );
        accountRequests.push(chain);
        response.end(
          JSON.stringify({
            chain,
            protocol: multiProvider.getProtocol(chain),
            address: accountAddresses[chain],
            curve: chain === SEALEVEL_CHAIN ? 'ed25519' : 'secp256k1',
          }),
        );
      });
      server = testServer;
      await new Promise<void>((resolve) =>
        testServer.listen(0, '127.0.0.1', resolve),
      );
      const address = testServer.address();
      assert(
        typeof address === 'object' && address !== null,
        'Expected HTTP test server address',
      );
      serverUrl = `http://127.0.0.1:${address.port}`;
    });

    afterEach(async () => {
      if (previousToken === undefined) delete process.env.HYP_HTTP_SIGNER_TOKEN;
      else process.env.HYP_HTTP_SIGNER_TOKEN = previousToken;
      const activeServer = server;
      server = undefined;
      if (!activeServer) return;
      activeServer.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        activeServer.close((error) => (error ? reject(error) : resolve())),
      );
    });

    it('signs an EVM submitter with the HTTP signer of its signerUrl', async () => {
      const submitter = await buildEvmJsonRpcSubmitterFactory(resolver)(
        multiProvider,
        {
          type: TxSubmitterType.JSON_RPC,
          chain: EVM_CHAIN,
          signerUrl: signerUrl(ADDRESS_A.toLowerCase()),
          userAddress: ADDRESS_A,
        },
        {},
        getSubmitter,
      );

      assert(
        submitter instanceof EV5JsonRpcTxSubmitter,
        `Expected a ${TxSubmitterType.JSON_RPC} submitter`,
      );
      expect(submitter.signer).to.be.instanceOf(HttpRemoteEvmSigner);
      expect(await submitter.signer?.getAddress()).to.equal(ADDRESS_A);
      expect(accountRequests).to.deep.equal([]);
    });

    it('signs a Sealevel submitter with the HTTP signer of its signerUrl', async () => {
      const submitter = await buildAltVmJsonRpcSubmitterFactory(
        resolver,
        stubAltVmSigner(SEALEVEL_OTHER),
      )(multiProvider, {
        type: TxSubmitterType.JSON_RPC,
        chain: SEALEVEL_CHAIN,
        signerUrl: signerUrl(SEALEVEL_SIGNER),
      });

      expect(submitter.signer).to.be.instanceOf(SealevelSigner);
      expect(submitter.signer.getSignerAddress()).to.equal(SEALEVEL_SIGNER);
      expect(createdSigners).to.deep.equal([]);
    });

    it('reuses the signer of a signerUrl on the same chain', async () => {
      const first = await resolver.getEvmSigner(
        EVM_CHAIN,
        urlSetting(ADDRESS_A),
      );
      const second = await resolver.getEvmSigner(
        EVM_CHAIN,
        urlSetting(ADDRESS_A),
      );

      expect(second).to.equal(first);
    });

    interface ErrorCase {
      name: string;
      metadata: SubmitterMetadata;
      expectedError: string;
    }

    const errorCases: ErrorCase[] = [
      {
        name: 'rejects a signerUrl for another account than the userAddress',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: EVM_CHAIN,
          signerUrl: `http://127.0.0.1:3333/#${ADDRESS_A}`,
          userAddress: ADDRESS_B,
        },
        expectedError: `${TxSubmitterType.JSON_RPC} submitter on ${EVM_CHAIN} has a signerUrl for ${ADDRESS_A}, but its userAddress is ${ADDRESS_B}`,
      },
      {
        name: 'rejects a signerUrl on a Tron chain',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: TRON_CHAIN,
          signerUrl: `http://127.0.0.1:3333/#${ADDRESS_A}`,
        },
        expectedError: `HTTP signer does not support Tron chain ${TRON_CHAIN}`,
      },
      {
        name: 'rejects a signerUrl on a zkSync chain',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: ZKSYNC_CHAIN,
          signerUrl: `http://127.0.0.1:3333/#${ADDRESS_A}`,
        },
        expectedError: `HTTP signer does not support zkSync chain ${ZKSYNC_CHAIN}`,
      },
      {
        name: 'rejects an HTTP signer URL as the privateKey',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: EVM_CHAIN,
          privateKey: `http://127.0.0.1:3333/#${ADDRESS_A}`,
        },
        expectedError: `${TxSubmitterType.JSON_RPC} submitter on ${EVM_CHAIN}: privateKey must not be an HTTP signer URL, set it as the signerUrl instead`,
      },
      {
        name: 'rejects both a privateKey and a signerUrl',
        metadata: {
          type: TxSubmitterType.JSON_RPC,
          chain: EVM_CHAIN,
          privateKey: KEY_A,
          signerUrl: `http://127.0.0.1:3333/#${ADDRESS_A}`,
        },
        expectedError: `${TxSubmitterType.JSON_RPC} submitter on ${EVM_CHAIN} has both a privateKey and a signerUrl`,
      },
    ];

    for (const { name, metadata, expectedError } of errorCases) {
      it(`${name} in the EVM factory`, async () => {
        const error = await getError(
          Promise.resolve(
            buildEvmJsonRpcSubmitterFactory(resolver)(
              multiProvider,
              metadata,
              {},
              getSubmitter,
            ),
          ),
        );

        expect(error.message).to.equal(expectedError);
        expect(error.message.includes(KEY_A.slice(2))).to.equal(false);
      });
    }

    it('rejects a signerUrl on an AltVM chain without HTTP signing', async () => {
      const error = await getError(
        buildAltVmJsonRpcSubmitterFactory(
          resolver,
          stubAltVmSigner(STARKNET_OTHER_ACCOUNT),
        )(multiProvider, {
          type: TxSubmitterType.JSON_RPC,
          chain: STARKNET_CHAIN,
          signerUrl: `http://127.0.0.1:3333/#${STARKNET_ACCOUNT}`,
          userAddress: STARKNET_ACCOUNT,
        }),
      );

      expect(error.message).to.equal(
        `HTTP signing is not supported for ${ProtocolType.Starknet} chains`,
      );
    });

    describe('assertStrategySigners', () => {
      it('asks the HTTP signer of each signerUrl for its account once', async () => {
        await assertStrategySigners(
          multiProvider,
          {
            type: TxSubmitterType.ROUTING_SENDER,
            chain: EVM_CHAIN,
            submitters: {
              [ADDRESS_A]: {
                type: TxSubmitterType.JSON_RPC,
                chain: EVM_CHAIN,
                signerUrl: signerUrl(ADDRESS_A),
              },
              [ADDRESS_B]: {
                type: TxSubmitterType.JSON_RPC,
                chain: EVM_CHAIN,
                privateKey: KEY_B,
              },
            },
            fallbackSubmitter: {
              type: TxSubmitterType.JSON_RPC,
              chain: EVM_CHAIN,
              signerUrl: signerUrl(ADDRESS_A),
            },
          },
          resolver,
        );

        expect(accountRequests).to.deep.equal([EVM_CHAIN]);
      });

      it('rejects an HTTP signer that signs as another account than its signerUrl, without the token in the error', async () => {
        accountAddresses[EVM_CHAIN] = ADDRESS_B;

        const error = await getError(
          assertStrategySigners(
            multiProvider,
            {
              type: TxSubmitterType.JSON_RPC,
              chain: EVM_CHAIN,
              signerUrl: signerUrl(ADDRESS_A),
            },
            resolver,
          ),
        );

        expect(error.message).to.equal(
          `HTTP signer at ${serverUrl} signs on ${EVM_CHAIN} as ${ADDRESS_B}, but the signerUrl of a ${TxSubmitterType.JSON_RPC} submitter on ${EVM_CHAIN} is for ${ADDRESS_A}`,
        );
        expect(error.message.includes(TOKEN)).to.equal(false);
      });

      it('rejects a routingSender child whose signerUrl is for another account than its sender before asking its HTTP signer', async () => {
        const error = await getError(
          assertStrategySigners(
            multiProvider,
            {
              type: TxSubmitterType.ROUTING_SENDER,
              chain: SEALEVEL_CHAIN,
              submitters: {
                [SEALEVEL_OTHER]: {
                  type: TxSubmitterType.JSON_RPC,
                  chain: SEALEVEL_CHAIN,
                  signerUrl: signerUrl(SEALEVEL_SIGNER),
                },
              },
              fallbackSubmitter: {
                type: TxSubmitterType.JSON_RPC,
                chain: SEALEVEL_CHAIN,
              },
            },
            resolver,
          ),
        );

        expect(error.message).to.equal(
          `routingSender submitter on ${SEALEVEL_CHAIN} has a ${TxSubmitterType.JSON_RPC} submitter for ${SEALEVEL_OTHER} whose signerUrl is for ${SEALEVEL_SIGNER}`,
        );
        expect(accountRequests).to.deep.equal([]);
      });

      interface NestedCase {
        name: string;
        submitter: ExtendedSubmissionStrategy['submitter'];
      }

      const tronChild: ExtendedNestedSubmitterMetadata = {
        type: TxSubmitterType.JSON_RPC,
        chain: TRON_CHAIN,
        signerUrl: `http://127.0.0.1:3333/#${ADDRESS_A}`,
      };

      const nestedCases: NestedCase[] = [
        {
          name: 'the internal submitter of an interchainAccount',
          submitter: {
            type: TxSubmitterType.INTERCHAIN_ACCOUNT,
            chain: EVM_CHAIN,
            owner: ADDRESS_A,
            destinationChain: TRON_CHAIN,
            internalSubmitter: tronChild,
          },
        },
        {
          name: 'the proposer of a timelock',
          submitter: {
            type: TxSubmitterType.TIMELOCK_CONTROLLER,
            chain: TRON_CHAIN,
            timelockAddress: ADDRESS_B,
            proposerSubmitter: tronChild,
          },
        },
        {
          name: 'the fallback of a routingSender',
          submitter: {
            type: TxSubmitterType.ROUTING_SENDER,
            chain: TRON_CHAIN,
            submitters: {},
            fallbackSubmitter: tronChild,
          },
        },
      ];

      for (const { name, submitter } of nestedCases) {
        it(`checks the signer of ${name}`, async () => {
          const error = await getError(
            assertStrategySigners(multiProvider, submitter, resolver),
          );

          expect(error.message).to.equal(
            `HTTP signer does not support Tron chain ${TRON_CHAIN}`,
          );
        });
      }
    });
  });
});
