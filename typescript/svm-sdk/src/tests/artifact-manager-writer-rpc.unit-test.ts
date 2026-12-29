import { expect } from 'chai';
import { describe, it } from 'mocha';

import {
  type RpcResponse,
  type RpcTransport,
  createSolanaRpcFromTransport,
  generateKeyPairSigner,
  isJsonRpcPayload,
} from '@solana/kit';

import {
  type ChainMetadataForAltVM,
  ProtocolType,
} from '@hyperlane-xyz/provider-sdk';
import type { ArtifactReader } from '@hyperlane-xyz/provider-sdk/artifact';
import { FeeType } from '@hyperlane-xyz/provider-sdk/fee';
import { IsmType } from '@hyperlane-xyz/provider-sdk/ism';
import type { WarpType } from '@hyperlane-xyz/provider-sdk/warp';
import { assert } from '@hyperlane-xyz/utils';

import { SvmSigner } from '../clients/signer.js';
import { SvmMailboxArtifactManager } from '../core/mailbox-artifact-manager.js';
import { SvmValidatorAnnounceArtifactManager } from '../core/validator-announce-artifact-manager.js';
import { SvmFeeArtifactManager } from '../fee/fee-artifact-manager.js';
import { SvmHookArtifactManager } from '../hook/hook-artifact-manager.js';
import { SvmIsmArtifactManager } from '../ism/ism-artifact-manager.js';
import type { SvmRpc } from '../types.js';
import { SvmWarpArtifactManager } from '../warp/warp-artifact-manager.js';

const DOMAIN_ID = 1399811149;
const PROGRAM = '2gqSMt66ZABt82TTQgrdxf7tJ4eQpLuYj6N29ieBQrH2';
const METADATA: ChainMetadataForAltVM = {
  name: 'solanamainnet',
  protocol: ProtocolType.Sealevel,
  domainId: DOMAIN_ID,
  chainId: '1399811149',
  rpcUrls: [{ http: 'http://localhost:8899' }],
};

const MANAGER_RPC_USED = 'manager rpc used by a writer';

function createRecordingRpc(methods: string[], respond: boolean): SvmRpc {
  return createSolanaRpcFromTransport(
    async <TResponse>({
      payload,
    }: Parameters<RpcTransport>[0]): Promise<RpcResponse<TResponse>> => {
      assert(isJsonRpcPayload(payload), 'Expected a JSON-RPC payload');
      methods.push(payload.method);
      assert(respond, MANAGER_RPC_USED);
      // CAST: test double answering every method with an absent account,
      // which is all the writers' reads need to proceed or fail on their own.
      return {
        id: '0',
        jsonrpc: '2.0',
        result: { context: { slot: 1 }, value: null },
      } as TResponse;
    },
  );
}

interface Case {
  name: string;
  createWriter: (
    managerRpc: SvmRpc,
    signer: SvmSigner,
  ) => ArtifactReader<unknown, unknown>;
}

// Mapped over WarpType so a new warp token type fails to compile here.
const WARP_TYPES: { readonly [K in WarpType]: K } = {
  native: 'native',
  synthetic: 'synthetic',
  collateral: 'collateral',
  crossCollateral: 'crossCollateral',
};

const cases: Case[] = [
  ...Object.values(WARP_TYPES).map((warpType): Case => ({
    name: `warp ${warpType}`,
    createWriter: (rpc, signer) =>
      new SvmWarpArtifactManager(
        { chainName: METADATA.name },
        rpc,
      ).createWriter(warpType, signer),
  })),
  {
    name: 'ism',
    createWriter: (rpc, signer) =>
      new SvmIsmArtifactManager({ chainName: METADATA.name }, rpc).createWriter(
        IsmType.TEST_ISM,
        signer,
      ),
  },
  {
    name: 'composite ism',
    createWriter: (rpc, signer) =>
      new SvmIsmArtifactManager({ chainName: METADATA.name }, rpc).createWriter(
        IsmType.COMPOSITE,
        signer,
      ),
  },
  {
    name: 'routing message id multisig ism',
    createWriter: (rpc, signer) =>
      new SvmIsmArtifactManager(
        { chainName: METADATA.name, knownDomainIds: [DOMAIN_ID] },
        rpc,
      ).createWriter(IsmType.ROUTING_MESSAGE_ID_MULTISIG, signer),
  },
  {
    name: 'hook',
    createWriter: (rpc, signer) =>
      new SvmHookArtifactManager(
        { chainName: METADATA.name, domainId: DOMAIN_ID, addresses: {} },
        rpc,
      ).createWriter('interchainGasPaymaster', signer),
  },
  {
    name: 'fee',
    createWriter: (rpc, signer) =>
      new SvmFeeArtifactManager(
        {
          chainName: METADATA.name,
          domainId: DOMAIN_ID,
          salt: new Uint8Array(32),
        },
        rpc,
        { knownRoutersPerDomain: {} },
      ).createWriter(FeeType.linear, signer),
  },
  {
    name: 'mailbox',
    createWriter: (rpc, signer) =>
      new SvmMailboxArtifactManager(
        { chainName: METADATA.name, domainId: DOMAIN_ID },
        rpc,
      ).createWriter('mailbox', signer),
  },
  {
    name: 'validator announce',
    createWriter: (rpc, signer) =>
      new SvmValidatorAnnounceArtifactManager(rpc, DOMAIN_ID).createWriter(
        'validatorAnnounce',
        signer,
      ),
  },
];

describe('artifact manager writers read through the signer rpc', () => {
  for (const c of cases) {
    it(`${c.name} writer never reads through the manager rpc`, async () => {
      const managerMethods: string[] = [];
      const signerMethods: string[] = [];
      const signer = await SvmSigner.connectWithSigner(
        METADATA,
        await generateKeyPairSigner(),
      );
      signer['rpc'] = createRecordingRpc(signerMethods, true);
      const writer = c.createWriter(
        createRecordingRpc(managerMethods, false),
        signer,
      );

      let caught: unknown;
      try {
        await writer.read(PROGRAM);
      } catch (error) {
        caught = error;
      }

      if (caught instanceof Error) {
        expect(caught.message).to.not.include(MANAGER_RPC_USED);
      }
      expect(managerMethods).to.deep.equal([]);
      expect(signerMethods).to.not.deep.equal([]);
    });
  }
});
