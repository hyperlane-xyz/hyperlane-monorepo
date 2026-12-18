import { rejects } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { address, createNoopSigner } from '@solana/kit';
import { Connection, PublicKey } from '@solana/web3.js';
import { expect } from 'chai';
import sinon from 'sinon';

import { ArtifactState } from '@hyperlane-xyz/provider-sdk/artifact';
import {
  ChainMetadataManager,
  CompositeIsmConfigSchema,
  CompositeIsmNodeType,
  IsmType,
} from '@hyperlane-xyz/sdk';
import {
  SealevelCompositeIsmWriter,
  SealevelSigner,
} from '@hyperlane-xyz/sealevel-sdk';
import { assert } from '@hyperlane-xyz/utils';
import { readJson, writeJson } from '@hyperlane-xyz/utils/fs';

import { getChainMetadata } from '../config/registry.js';
import {
  deployOrResumeIsm,
  recordIsmDeployment,
} from '../scripts/sealevel-helpers/deploy-svm-ism.js';
import {
  SvmIsmType,
  buildCompositeConfig,
  compositeDomainInstructions,
  getMultisigRoutingNode,
  ismConfigPath,
} from '../src/utils/svm-ism.js';
import {
  CoreProgramIdsSchema,
  fetchMultisigIsmStates,
  loadCoreProgramIds,
} from '../src/utils/sealevel.js';
import { squadsConfigs } from '../src/config/squads.js';

describe('SVM ISM deployment', () => {
  const chain = 'solanamainnet';
  const vault = squadsConfigs[chain].vault;
  const metadata = new ChainMetadataManager(getChainMetadata());
  const config = CompositeIsmConfigSchema.parse(
    readJson(ismConfigPath('mainnet3', chain, SvmIsmType.Composite)),
  );

  it('resolves every nested origin in the Solana config and preserves the pausable module', () => {
    const { root, owner } = buildCompositeConfig(config, vault, metadata);
    expect(owner).to.equal(vault);
    assert(
      root.type === CompositeIsmNodeType.AGGREGATION,
      'Expected aggregation',
    );
    expect(root.threshold).to.equal(2);
    expect(root.subIsms).to.have.length(2);
    const [pause, routing] = root.subIsms;
    expect(pause).to.deep.equal({
      type: CompositeIsmNodeType.PAUSABLE,
      paused: false,
    });
    assert(routing.type === CompositeIsmNodeType.ROUTING, 'Expected routing');
    const ethereum = routing.domains?.[metadata.getDomainId('ethereum')];
    assert(
      ethereum?.type === CompositeIsmNodeType.MULTISIG_MESSAGE_ID,
      'Expected Ethereum multisig',
    );
    expect(ethereum.threshold).to.equal(6);
    expect(ethereum.validators).to.have.length(9);
    assert(
      config.root.type === CompositeIsmNodeType.AGGREGATION,
      'Expected aggregation',
    );
    const original = config.root.subIsms[1];
    assert(
      original.type === CompositeIsmNodeType.ROUTING && original.domains,
      'Expected origins',
    );
    expect(routing.domains).to.deep.equal(
      Object.fromEntries(
        Object.entries(original.domains).map(([name, node]) => [
          metadata.getDomainId(name),
          node,
        ]),
      ),
    );
  });

  it('rejects custom routing policies in validator tools', () => {
    expect(
      getMultisigRoutingNode(config.root).domains.ethereum.threshold,
    ).to.equal(6);
    expect(() =>
      getMultisigRoutingNode({
        type: CompositeIsmNodeType.ROUTING,
        domains: {
          ethereum: { type: CompositeIsmNodeType.TEST, accept: true },
        },
      }),
    ).to.throw('message-ID multisigs');
  });

  it('allows domain updates but blocks a batch that would clear an emergency pause', async () => {
    const programId = address(squadsConfigs[chain].multisigPda);
    const signer = await SealevelSigner.connectWithSigner(
      metadata.getChainMetadata(chain),
      createNoopSigner(address(vault)),
    );
    const expected = buildCompositeConfig(config, vault, metadata);
    const deployed = { address: programId, programId };
    class EmptyDomainsWriter extends SealevelCompositeIsmWriter {
      protected override async fetchDomainIsms() {
        return {};
      }
    }
    const writer = new EmptyDomainsWriter(
      { program: { programId } },
      signer.getRpc(),
      signer,
    );
    writer.read = async () => ({
      artifactState: ArtifactState.DEPLOYED,
      deployed,
      config: expected,
    });
    const changes = await writer.update({
      artifactState: ArtifactState.DEPLOYED,
      deployed,
      config: expected,
    });
    const instructions = compositeDomainInstructions(changes);
    expect(instructions).to.have.length(
      Object.keys(getMultisigRoutingNode(config.root).domains).length,
    );
    expect(instructions[0].keys[0].pubkey.toBase58()).to.equal(vault);
    const unpause = await writer.unpause(programId);
    expect(() => compositeDomainInstructions([...changes, unpause])).to.throw(
      'Unpause',
    );
  });

  it('keeps the existing multisig config path', () => {
    expect(ismConfigPath('mainnet3', chain, SvmIsmType.Multisig)).to.include(
      '/multisig-ism-message-id/solanamainnet/hyperlane/multisig-config.json',
    );
  });

  it('rejects a different owner or unknown origins before deployment', () => {
    expect(() =>
      buildCompositeConfig(
        config,
        squadsConfigs.eclipsemainnet.vault,
        metadata,
      ),
    ).to.throw('Expected composite ISM owner');
    expect(() =>
      buildCompositeConfig(config, vault, new ChainMetadataManager({})),
    ).to.throw('No domain id set');
  });

  it('rejects warp-only nodes in a mailbox default', () => {
    const root = {
      type: CompositeIsmNodeType.RATE_LIMITED,
      mailbox: vault,
      maxCapacity: '1',
    };
    expect(() =>
      buildCompositeConfig({ ...config, root }, vault, metadata),
    ).to.throw('only supported on a warp route');
  });

  it('reuses the recorded candidate and rejects drift without applying changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-svm-ism-'));
    try {
      const file = join(dir, 'rc', 'program-ids.json');
      const expected = buildCompositeConfig(config, vault, metadata);
      const programId = address(squadsConfigs[chain].multisigPda);
      let deployments = 0;
      let checks = 0;
      const writer: Parameters<typeof deployOrResumeIsm>[0] = {
        async create({ config }) {
          deployments++;
          expect(config.type).to.equal(IsmType.COMPOSITE);
          return [
            {
              artifactState: ArtifactState.DEPLOYED,
              config,
              deployed: { programId, address: programId },
            },
            [],
          ];
        },
        async update({ config, deployed }) {
          checks++;
          expect(deployed.programId).to.equal(programId);
          expect(config).to.deep.equal(expected);
          return [];
        },
      };
      expect(await deployOrResumeIsm(writer, expected, file)).to.equal(
        programId,
      );
      expect(readJson(file)).to.deep.equal({ program_id: programId });
      expect(await deployOrResumeIsm(writer, expected, file)).to.equal(
        programId,
      );
      expect(checks).to.equal(2);
      writer.update = async () => [
        { annotation: 'Transfer composite ISM ownership' },
      ];
      await rejects(
        deployOrResumeIsm(writer, expected, file),
        /differs from the expected/,
      );
      expect(deployments).to.equal(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a saved multisig candidate with no composite storage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-svm-ism-'));
    const fetch = sinon.stub(globalThis, 'fetch').resolves(
      Response.json({
        jsonrpc: '2.0',
        id: '1',
        result: { context: { slot: 1 }, value: null },
      }),
    );
    try {
      const file = join(dir, 'program-ids.json');
      const programId = address(
        loadCoreProgramIds('mainnet3', chain).default_ism,
      );
      writeJson(file, { program_id: programId });
      const signer = await SealevelSigner.connectWithSigner(
        metadata.getChainMetadata(chain),
        createNoopSigner(address(vault)),
      );
      const writer = new SealevelCompositeIsmWriter(
        { program: { programId } },
        signer.getRpc(),
        signer,
      );
      await rejects(
        deployOrResumeIsm(
          writer,
          buildCompositeConfig(config, vault, metadata),
          file,
        ),
        /Composite ISM not initialized/,
      );
      expect(fetch.calledOnce).to.be.true;
    } finally {
      fetch.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('SVM multisig domain reads', () => {
  const program = new PublicKey(
    loadCoreProgramIds('mainnet3', 'solanamainnet').default_ism,
  );
  const connection = new Connection('http://localhost:8899');
  const account = { owner: program, executable: false, lamports: 1 };

  afterEach(() => sinon.restore());

  it('keeps missing accounts aligned across the 100-address RPC limit', async () => {
    const read = sinon.stub(connection, 'getMultipleAccountsInfo');
    read.onFirstCall().resolves(Array(100).fill(null));
    // Initialized, bump, one H160 validator, threshold.
    read.onSecondCall().resolves([
      { ...account, data: Buffer.from([0]) },
      {
        ...account,
        data: Buffer.from([1, 1, 1, 0, 0, 0, ...Buffer.alloc(20, 2), 1]),
      },
    ]);
    const states = await fetchMultisigIsmStates(connection, program, [
      ...Array<string>(100).fill('ethereum'),
      'base',
      'arbitrum',
    ]);
    expect(read.args.map(([keys]) => keys.length)).to.deep.equal([100, 2]);
    expect(states).to.deep.equal({
      arbitrum: {
        type: IsmType.MESSAGE_ID_MULTISIG,
        validators: ['0x' + '02'.repeat(20)],
        threshold: 1,
      },
    });
  });

  it('stops on incomplete RPC results or malformed initialized data', async () => {
    const read = sinon.stub(connection, 'getMultipleAccountsInfo');
    read.onFirstCall().resolves([]);
    read.onSecondCall().resolves([{ ...account, data: Buffer.from([1]) }]);
    const fetch = () =>
      fetchMultisigIsmStates(connection, program, ['ethereum']);
    await rejects(fetch(), /Incomplete multisig ISM/);
    await rejects(fetch(), /end of buffer/);
    expect(read.callCount).to.equal(2);
  });
});

describe('SVM core program IDs', () => {
  it('sets the latest deployment as default and preserves both per-type IDs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-svm-ism-'));
    try {
      const core = join(dir, 'core', 'program-ids.json');
      const ids = loadCoreProgramIds('mainnet3', 'solanamainnet');
      writeJson(core, ids);
      const programs = {
        [SvmIsmType.Composite]: address(
          squadsConfigs.solanamainnet.multisigPda,
        ),
        [SvmIsmType.Multisig]: address(ids.default_ism),
      };
      for (const [type, programId] of Object.entries(programs)) {
        recordIsmDeployment(join(dir, type), core, programId);
        expect(readJson(core)).to.deep.equal({
          ...ids,
          default_ism: programId,
        });
      }
      for (const [type, programId] of Object.entries(programs)) {
        expect(readJson(join(dir, type, 'program-ids.json'))).to.deep.equal({
          program_id: programId,
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires a valid default ISM and accepts either program address', () => {
    const ids = loadCoreProgramIds('mainnet3', 'solanamainnet');
    const { default_ism, ...rest } = ids;
    expect(CoreProgramIdsSchema.safeParse(rest).success).to.equal(false);
    for (const invalid of ['', null, 'invalid']) {
      expect(
        CoreProgramIdsSchema.safeParse({ ...rest, default_ism: invalid })
          .success,
      ).to.equal(false);
    }
    for (const key of [default_ism, squadsConfigs.solanamainnet.vault]) {
      expect(
        CoreProgramIdsSchema.parse({ ...rest, default_ism: key }).default_ism,
      ).to.equal(key);
    }
  });
});
