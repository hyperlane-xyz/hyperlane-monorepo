import {
  type Address,
  type KeyPairSigner,
  type RpcResponse,
  type RpcTransport,
  address as parseAddress,
  createSolanaRpcFromTransport,
  generateKeyPairSigner,
  isJsonRpcPayload,
} from '@solana/kit';
import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { before, describe, it } from 'mocha';

chai.use(chaiAsPromised);

import {
  type ChainMetadataForAltVM,
  ProtocolType,
} from '@hyperlane-xyz/provider-sdk';
import {
  type ArtifactDeployed,
  ArtifactState,
} from '@hyperlane-xyz/provider-sdk/artifact';
import {
  type CompositeIsmArtifactConfig,
  type CompositeIsmNodeArtifactConfig,
  CompositeIsmNodeType,
  IsmType,
} from '@hyperlane-xyz/provider-sdk/ism';
import { assert } from '@hyperlane-xyz/utils';

import {
  type IsmNode,
  encodeCompositeIsmStorageAccount,
  encodeDomainIsmStorageAccount,
} from '../accounts/composite-ism.js';
import { SvmSigner } from '../clients/signer.js';
import { encodeH160 } from '../codecs/shared.js';
import {
  CompositeIsmInstructionKind,
  decodeCompositeIsmInstructionKind,
} from '../instructions/composite-ism.js';
import { deriveCompositeIsmStoragePda } from '../pda.js';
import { estimateTransactionWireSize } from '../tx.js';
import type {
  AnnotatedSvmTransaction,
  SvmDeployedIsm,
  SvmRpc,
} from '../types.js';

import { SvmCompositeIsmWriter } from './composite-ism.js';

const PROGRAM_ID: Address = parseAddress(
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
);
const DOMAIN_PDA: Address = parseAddress('11111111111111111111111111111111');
const NEW_OWNER = '9bRSUPjfS3xS6n5EfkJzHFTRDa4AHLda8BU2pP4HoWnf';
const RELAYER = 'Vote111111111111111111111111111111111111111';
const DOMAIN = 1;
const OTHER_DOMAIN = 2;

const METADATA: ChainMetadataForAltVM = {
  name: 'solanamainnet',
  protocol: ProtocolType.Sealevel,
  domainId: 1399811149,
  chainId: '1399811149',
  rpcUrls: [{ http: 'http://localhost:8899' }],
};

function manyValidators(count: number, offset = 0): string[] {
  return Array.from(
    { length: count },
    (_, i) => '0x' + (offset + i + 1).toString(16).padStart(40, '0'),
  );
}

function multisig(
  validatorCount: number,
  offset = 0,
  threshold = 1,
): CompositeIsmNodeArtifactConfig {
  return {
    type: CompositeIsmNodeType.MULTISIG_MESSAGE_ID,
    validators: manyValidators(validatorCount, offset),
    threshold,
  };
}

function multisigIsmNode(validatorCount: number, offset = 0): IsmNode {
  return {
    kind: CompositeIsmNodeType.MULTISIG_MESSAGE_ID,
    validators: manyValidators(validatorCount, offset).map((v) =>
      Uint8Array.from(encodeH160(v)),
    ),
    threshold: 1,
  };
}

interface OnChainState {
  root: IsmNode;
  domains: Record<number, IsmNode>;
}

const PAUSABLE_ROOT: OnChainState = {
  root: { kind: CompositeIsmNodeType.PAUSABLE, paused: false },
  domains: {},
};

function createRpc(
  storagePda: Address,
  owner: Address,
  { root, domains }: OnChainState,
): SvmRpc {
  const storage = encodeCompositeIsmStorageAccount({
    bumpSeed: 255,
    owner,
    root,
  });
  const domainAccounts = Object.entries(domains).map(([domain, ism]) => {
    const data = encodeDomainIsmStorageAccount({
      bumpSeed: 255,
      domain: Number(domain),
      ism,
    });
    return {
      pubkey: DOMAIN_PDA,
      account: {
        data: [Buffer.from(data).toString('base64'), 'base64'],
        executable: false,
        lamports: 0,
        owner: PROGRAM_ID,
        rentEpoch: 0,
        space: data.length,
      },
    };
  });
  return createSolanaRpcFromTransport(
    async <TResponse>({
      payload,
    }: Parameters<RpcTransport>[0]): Promise<RpcResponse<TResponse>> => {
      assert(isJsonRpcPayload(payload), 'Expected a JSON-RPC payload');
      assert(
        Array.isArray(payload.params),
        'Expected positional RPC parameters',
      );
      const [target] = payload.params;
      switch (payload.method) {
        case 'getAccountInfo':
          assert(target === storagePda, `Unexpected account ${target}`);
          // CAST: RpcTransport is generic over every RPC method response; this
          // branch returns getAccountInfo's exact response shape.
          return {
            id: 'test',
            jsonrpc: '2.0',
            result: {
              context: { slot: 0 },
              value: {
                data: [Buffer.from(storage).toString('base64'), 'base64'],
                executable: false,
                lamports: 0,
                owner: PROGRAM_ID,
                rentEpoch: 0,
                space: storage.length,
              },
            },
          } as TResponse;
        case 'getProgramAccounts':
          assert(target === PROGRAM_ID, `Unexpected program ${target}`);
          // CAST: see getAccountInfo above; returns the domain PDA accounts.
          return {
            id: 'test',
            jsonrpc: '2.0',
            result: domainAccounts,
          } as TResponse;
        default:
          throw new Error(`Unexpected RPC method ${payload.method}`);
      }
    },
  );
}

function aggregationRoot(
  owner: string,
  subIsms: CompositeIsmNodeArtifactConfig[],
  domains: Record<number, CompositeIsmNodeArtifactConfig>,
): CompositeIsmArtifactConfig {
  return {
    type: IsmType.COMPOSITE,
    owner,
    root: {
      type: CompositeIsmNodeType.AGGREGATION,
      threshold: 1,
      subIsms: [...subIsms, { type: CompositeIsmNodeType.ROUTING, domains }],
    },
  };
}

const TRUSTED_RELAYER_DOMAINS: Record<number, CompositeIsmNodeArtifactConfig> =
  {
    [DOMAIN]: { type: CompositeIsmNodeType.TRUSTED_RELAYER, relayer: RELAYER },
  };

function deployed(
  config: CompositeIsmArtifactConfig,
): ArtifactDeployed<CompositeIsmArtifactConfig, SvmDeployedIsm> {
  return {
    artifactState: ArtifactState.DEPLOYED,
    config,
    deployed: { address: PROGRAM_ID, programId: PROGRAM_ID },
  };
}

function instructionKinds(tx: AnnotatedSvmTransaction) {
  return tx.instructions.map((ix) =>
    decodeCompositeIsmInstructionKind(ix.data),
  );
}

describe('SvmCompositeIsmWriter.update', () => {
  let keypair: KeyPairSigner;
  let signer: SvmSigner;
  let storagePda: Address;

  before(async () => {
    keypair = await generateKeyPairSigner();
    signer = await SvmSigner.connectWithSigner(METADATA, keypair);
    ({ address: storagePda } = await deriveCompositeIsmStoragePda(PROGRAM_ID));
  });

  function writerFor(
    state: OnChainState,
    owner: Address = keypair.address,
  ): SvmCompositeIsmWriter {
    return new SvmCompositeIsmWriter(
      { program: { programId: PROGRAM_ID } },
      createRpc(storagePda, owner, state),
      signer,
    );
  }

  describe('root size limit', () => {
    it('rejects a root UpdateConfig over 1232 bytes before returning any transaction', async () => {
      await expect(
        writerFor(PAUSABLE_ROOT).update(
          deployed(
            aggregationRoot(
              keypair.address,
              [multisig(24), multisig(23, 100)],
              TRUSTED_RELAYER_DOMAINS,
            ),
          ),
        ),
      ).to.be.rejectedWith(
        /^Composite ISM root config instruction \(1247 bytes\) exceeds Solana's 1232-byte transaction size limit — the ISM tree is too large to update in a single instruction\.$/,
      );
    });

    it('returns the domain then root transactions when the root UpdateConfig fits', async () => {
      const txs = await writerFor(PAUSABLE_ROOT).update(
        deployed(
          aggregationRoot(
            keypair.address,
            [multisig(24), multisig(22, 100)],
            TRUSTED_RELAYER_DOMAINS,
          ),
        ),
      );

      expect(txs).to.have.length(2);
      const [domainTx, rootTx] = txs;
      assert(domainTx && rootTx, 'Expected domain and root transactions');
      expect(instructionKinds(domainTx)).to.deep.equal([
        CompositeIsmInstructionKind.SetDomainIsm,
      ]);
      expect(instructionKinds(rootTx)).to.deep.equal([
        CompositeIsmInstructionKind.UpdateConfig,
      ]);
      expect(
        estimateTransactionWireSize(keypair.address, rootTx.instructions),
      ).to.equal(1227);
    });

    it('sizes the root UpdateConfig for the on-chain owner when it is not the signer', async () => {
      const owner = parseAddress(NEW_OWNER);
      const txs = await writerFor(PAUSABLE_ROOT, owner).update(
        deployed(
          aggregationRoot(
            NEW_OWNER,
            [multisig(24), multisig(22, 100)],
            TRUSTED_RELAYER_DOMAINS,
          ),
        ),
      );

      const rootTx = txs.at(-1);
      assert(rootTx, 'Expected a root transaction');
      expect(rootTx.feePayer).to.equal(owner);
      expect(instructionKinds(rootTx)).to.deep.equal([
        CompositeIsmInstructionKind.UpdateConfig,
      ]);
      expect(estimateTransactionWireSize(owner, rootTx.instructions)).to.equal(
        1227,
      );
      // The signer is not in the transaction, so sizing it with the signer as
      // fee payer would add an account and a signature and reject this tree.
      expect(
        estimateTransactionWireSize(keypair.address, rootTx.instructions),
      ).to.be.greaterThan(1232);
    });
  });

  describe('multisigMessageId caps', () => {
    interface CapCase {
      name: string;
      root: CompositeIsmNodeArtifactConfig;
      error: RegExp;
    }

    const capCases: CapCase[] = [
      {
        name: 'a 25-validator root node',
        root: {
          type: CompositeIsmNodeType.AGGREGATION,
          threshold: 1,
          subIsms: [
            multisig(25),
            { type: CompositeIsmNodeType.ROUTING, domains: {} },
          ],
        },
        error:
          /^Composite ISM multisigMessageId at root\.subIsms\[0\] has 25 validators, above the enforced cap of 24$/,
      },
      {
        name: 'a root node with threshold 9',
        root: multisig(24, 0, 9),
        error:
          /^Composite ISM multisigMessageId at root threshold \(9\) is above the enforced cap of 8$/,
      },
      {
        name: 'a 25-validator domain node',
        root: {
          type: CompositeIsmNodeType.ROUTING,
          domains: { [DOMAIN]: multisig(25) },
        },
        error:
          /^Composite ISM multisigMessageId at domains\[1\] has 25 validators, above the enforced cap of 24$/,
      },
    ];

    for (const c of capCases) {
      it(`rejects ${c.name} before returning any transaction`, async () => {
        const config: CompositeIsmArtifactConfig = {
          type: IsmType.COMPOSITE,
          owner: keypair.address,
          root: c.root,
        };
        await expect(
          writerFor(PAUSABLE_ROOT).update(deployed(config)),
        ).to.be.rejectedWith(c.error);
      });
    }

    const OVER_CAP_ON_CHAIN: OnChainState = {
      root: {
        kind: CompositeIsmNodeType.AGGREGATION,
        threshold: 1,
        subIsms: [multisigIsmNode(25), { kind: CompositeIsmNodeType.ROUTING }],
      },
      domains: { [DOMAIN]: multisigIsmNode(25, 100) },
    };

    function overCapConfig(
      owner: string,
      extraDomains: Record<number, CompositeIsmNodeArtifactConfig>,
    ): CompositeIsmArtifactConfig {
      const domains: Record<number, CompositeIsmNodeArtifactConfig> = {
        [DOMAIN]: multisig(25, 100),
      };
      for (const [domain, node] of Object.entries(extraDomains)) {
        domains[Number(domain)] = node;
      }
      return aggregationRoot(owner, [multisig(25)], domains);
    }

    it('converges to no transactions when over-cap nodes are already on chain', async () => {
      const txs = await writerFor(OVER_CAP_ON_CHAIN).update(
        deployed(overCapConfig(keypair.address, {})),
      );

      expect(txs).to.deep.equal([]);
    });

    it('leaves over-cap nodes already on chain untouched while writing other changes', async () => {
      const txs = await writerFor(OVER_CAP_ON_CHAIN).update(
        deployed(
          overCapConfig(NEW_OWNER, {
            [OTHER_DOMAIN]: {
              type: CompositeIsmNodeType.TRUSTED_RELAYER,
              relayer: RELAYER,
            },
          }),
        ),
      );

      expect(txs.map(instructionKinds)).to.deep.equal([
        [CompositeIsmInstructionKind.SetDomainIsm],
        [CompositeIsmInstructionKind.TransferOwnership],
      ]);
    });

    it('rejects rewriting an over-cap domain already on chain', async () => {
      await expect(
        writerFor(OVER_CAP_ON_CHAIN).update(
          deployed(
            overCapConfig(keypair.address, { [DOMAIN]: multisig(25, 200) }),
          ),
        ),
      ).to.be.rejectedWith(
        /^Composite ISM multisigMessageId at domains\[1\] has 25 validators, above the enforced cap of 24$/,
      );
    });
  });
});
