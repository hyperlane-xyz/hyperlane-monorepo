import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { before, describe, it } from 'mocha';

chai.use(chaiAsPromised);

import { assertTransactionMetadata } from '@hyperlane-xyz/provider-sdk';
import { HookType } from '@hyperlane-xyz/provider-sdk/altvm';
import {
  type ArtifactDeployed,
  ArtifactState,
} from '@hyperlane-xyz/provider-sdk/artifact';
import type {
  MerkleTreeHookConfig,
  IgpHookConfig,
} from '@hyperlane-xyz/provider-sdk/hook';
import { assert, sleep } from '@hyperlane-xyz/utils';

import { SvmSigner } from '../clients/signer.js';
import { SvmHookArtifactManager } from '../hook/hook-artifact-manager.js';

import {
  SvmIgpHookReader,
  SvmIgpHookWriter,
  deriveIgpSalt,
} from '../hook/igp-hook.js';
import {
  SvmMerkleTreeHookReader,
  SvmMerkleTreeHookWriter,
} from '../hook/merkle-tree-hook.js';
import type { SvmDeployedHook, SvmTransactionWithMetadata } from '../types.js';
import { createRpc } from '../rpc.js';
import { TEST_SVM_CHAIN_METADATA } from '../testing/constants.js';
import { TEST_PROGRAM_IDS, airdropSol } from '../testing/setup.js';
import { address } from '@solana/kit';

const TEST_PRIVATE_KEY =
  '0x0000000000000000000000000000000000000000000000000000000000000001';

describe('SVM Hook E2E Tests', function () {
  this.timeout(180_000);

  let rpc: ReturnType<typeof createRpc>;
  let signer: SvmSigner;

  before(async () => {
    rpc = createRpc(TEST_SVM_CHAIN_METADATA.rpcUrl);
    signer = await SvmSigner.connectWithSigner(
      TEST_SVM_CHAIN_METADATA,
      TEST_PRIVATE_KEY,
    );

    await airdropSol(rpc, address(signer.getSignerAddress()));
  });

  describe('Merkle Tree Hook', () => {
    it('should create and read Merkle Tree Hook (returns mailbox address)', async () => {
      const writer = new SvmMerkleTreeHookWriter(
        { mailboxAddress: TEST_PROGRAM_IDS.mailbox },
        rpc,
        signer,
      );

      const [deployed, receipts] = await writer.create({
        artifactState: ArtifactState.NEW,
        config: { type: HookType.MERKLE_TREE },
      });

      expect(receipts).to.have.length(0);
      expect(deployed.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(deployed.config.type).to.equal(HookType.MERKLE_TREE);
      expect(deployed.deployed.address).to.equal(TEST_PROGRAM_IDS.mailbox);
      expect(deployed.deployed.programId).to.equal(TEST_PROGRAM_IDS.mailbox);

      const reader = new SvmMerkleTreeHookReader(rpc);
      const readResult = await reader.read(TEST_PROGRAM_IDS.mailbox);

      expect(readResult.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(readResult.config.type).to.equal(HookType.MERKLE_TREE);
    });

    it('should return empty transactions for update', async () => {
      const writer = new SvmMerkleTreeHookWriter(
        { mailboxAddress: TEST_PROGRAM_IDS.mailbox },
        rpc,
        signer,
      );

      const artifact: ArtifactDeployed<MerkleTreeHookConfig, SvmDeployedHook> =
        {
          artifactState: ArtifactState.DEPLOYED,
          config: { type: HookType.MERKLE_TREE },
          deployed: {
            address: TEST_PROGRAM_IDS.mailbox,
            programId: TEST_PROGRAM_IDS.mailbox,
          },
        };

      const updateTxs = await writer.update(artifact);
      expect(updateTxs).to.have.length(0);
    });
  });

  describe('IGP Hook', () => {
    it('should create and read IGP Hook with gas oracle configs', async function () {
      const salt = deriveIgpSalt('hyperlane-test');
      const writer = new SvmIgpHookWriter(
        {
          chainName: TEST_SVM_CHAIN_METADATA.name,
          program: { programId: TEST_PROGRAM_IDS.igp },
          domainId: 1,
          salt,
        },
        rpc,
        signer,
      );

      const igpConfig: IgpHookConfig = {
        type: HookType.INTERCHAIN_GAS_PAYMASTER,
        owner: signer.getSignerAddress(),
        beneficiary: signer.getSignerAddress(),
        oracleKey: signer.getSignerAddress(),
        oracleConfig: {
          1: {
            gasPrice: '50000000000',
            tokenExchangeRate: '1000000000000000000',
          },
          137: {
            gasPrice: '100000000000',
            tokenExchangeRate: '500000000000000000',
          },
        },
        overhead: {
          1: 100000,
          137: 80000,
        },
      };
      const [deployed, receipts] = await writer.create({
        artifactState: ArtifactState.NEW,
        config: igpConfig,
      });

      expect(receipts).to.have.length.greaterThan(0);
      expect(deployed.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(deployed.config.type).to.equal(HookType.INTERCHAIN_GAS_PAYMASTER);
      expect(deployed.deployed.programId).to.equal(TEST_PROGRAM_IDS.igp);

      const reader = new SvmIgpHookReader(rpc, salt);
      const readResult = await reader.read(TEST_PROGRAM_IDS.igp);

      expect(readResult.artifactState).to.equal(ArtifactState.DEPLOYED);
      expect(readResult.config.type).to.equal(
        HookType.INTERCHAIN_GAS_PAYMASTER,
      );
    });

    it('should generate update transactions for config changes', async function () {
      const salt = deriveIgpSalt('hyperlane-update-test');
      const writer = new SvmIgpHookWriter(
        {
          chainName: TEST_SVM_CHAIN_METADATA.name,
          program: { programId: TEST_PROGRAM_IDS.igp },
          domainId: 1,
          salt,
        },
        rpc,
        signer,
      );

      const updateConfig: IgpHookConfig = {
        type: HookType.INTERCHAIN_GAS_PAYMASTER,
        owner: signer.getSignerAddress(),
        beneficiary: signer.getSignerAddress(),
        oracleKey: signer.getSignerAddress(),
        oracleConfig: {
          1: {
            gasPrice: '50000000000',
            tokenExchangeRate: '1000000000000000000',
          },
        },
        overhead: {
          1: 100000,
        },
      };
      const [deployed] = await writer.create({
        artifactState: ArtifactState.NEW,
        config: updateConfig,
      });

      const updateTxs = await writer.update({
        ...deployed,
        config: {
          ...deployed.config,
          oracleConfig: {
            ...deployed.config.oracleConfig,
            42161: {
              gasPrice: '100000000',
              tokenExchangeRate: '1000000000000000000',
            },
          },
          overhead: {
            ...deployed.config.overhead,
            42161: 50000,
          },
        },
      });

      expect(updateTxs).to.have.length(2);
      const [updateTx] = updateTxs;
      assert(updateTx, 'expected at least one update tx');
      expect(updateTx.annotation).to.include('oracle');
      for (const tx of updateTxs) {
        assertTransactionMetadata(tx, {
          chain: TEST_SVM_CHAIN_METADATA.name,
          sender: signer.getSignerAddress(),
        });
        expect(tx.transaction.feePayer).to.equal(signer.getSignerAddress());
      }
    });
  });

  describe('Hook Artifact Manager', () => {
    it('should detect hook type from address', async () => {
      const manager = new SvmHookArtifactManager(
        {
          chainName: TEST_SVM_CHAIN_METADATA.name,
          domainId: 1,
          addresses: { mailbox: TEST_PROGRAM_IDS.mailbox },
        },
        rpc,
      );

      const merkleHookArtifact = await manager.readHook(
        TEST_PROGRAM_IDS.mailbox,
      );
      expect(merkleHookArtifact.config.type).to.equal(HookType.MERKLE_TREE);
    });

    it('should create readers for different hook types', () => {
      const manager = new SvmHookArtifactManager(
        {
          chainName: TEST_SVM_CHAIN_METADATA.name,
          domainId: 1,
          addresses: { mailbox: TEST_PROGRAM_IDS.mailbox },
        },
        rpc,
      );

      const merkleReader = manager.createReader(HookType.MERKLE_TREE);
      expect(merkleReader).to.be.instanceOf(SvmMerkleTreeHookReader);

      const igpReader = manager.createReader(HookType.INTERCHAIN_GAS_PAYMASTER);
      expect(igpReader).to.be.instanceOf(SvmIgpHookReader);
    });

    it('should create writers for different hook types', () => {
      const manager = new SvmHookArtifactManager(
        {
          chainName: TEST_SVM_CHAIN_METADATA.name,
          domainId: 1,
          addresses: { mailbox: TEST_PROGRAM_IDS.mailbox },
        },
        rpc,
      );

      const merkleWriter = manager.createWriter(HookType.MERKLE_TREE, signer);
      expect(merkleWriter).to.be.instanceOf(SvmMerkleTreeHookWriter);

      const igpWriter = manager.createWriter(
        HookType.INTERCHAIN_GAS_PAYMASTER,
        signer,
      );
      expect(igpWriter).to.be.instanceOf(SvmIgpHookWriter);
    });
  });

  describe('IGP fee config lifecycle', () => {
    const SIGNER_A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const SIGNER_B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const SIGNER_C = '0xcccccccccccccccccccccccccccccccccccccccc';

    function makeBaseConfig(): IgpHookConfig {
      return {
        type: HookType.INTERCHAIN_GAS_PAYMASTER,
        owner: signer.getSignerAddress(),
        beneficiary: signer.getSignerAddress(),
        oracleKey: signer.getSignerAddress(),
        overhead: { 1: 50000 },
        oracleConfig: {
          1: { gasPrice: '1', tokenExchangeRate: '1000000000000000000' },
        },
      };
    }

    async function setupIgpWith(
      saltContext: string,
      domainId: number,
    ): Promise<SvmIgpHookWriter> {
      const writer = new SvmIgpHookWriter(
        {
          chainName: TEST_SVM_CHAIN_METADATA.name,
          program: { programId: TEST_PROGRAM_IDS.igp },
          domainId,
          salt: deriveIgpSalt(saltContext),
        },
        rpc,
        signer,
      );
      await writer.create({
        artifactState: ArtifactState.NEW,
        config: makeBaseConfig(),
      });
      return writer;
    }

    async function applyTxs(txs: SvmTransactionWithMetadata[]): Promise<void> {
      for (const tx of txs) {
        assertTransactionMetadata(tx, {
          chain: TEST_SVM_CHAIN_METADATA.name,
          sender: signer.getSignerAddress(),
        });
        await signer.send({
          instructions: tx.transaction.instructions,
          additionalSigners: tx.transaction.additionalSigners,
          skipPreflight: true,
        });
      }
      await sleep(500);
    }

    it('enables fee config from None', async () => {
      const writer = await setupIgpWith('fee-enable', 1);
      const current = await writer.read(TEST_PROGRAM_IDS.igp);
      const txs = await writer.update({
        ...current,
        config: { ...current.config, quoteSigners: [SIGNER_A, SIGNER_B] },
      });
      await applyTxs(txs);

      const after = await writer.read(TEST_PROGRAM_IDS.igp);
      expect(new Set(after.config.quoteSigners ?? [])).to.eql(
        new Set([SIGNER_A, SIGNER_B]),
      );
      expect(after.deployed.feeConfig?.domainId).to.equal(1);
      expect(after.deployed.feeConfig?.minIssuedAt).to.equal(0n);
    });

    it('updates signer set (Add + Remove diff)', async () => {
      const writer = await setupIgpWith('fee-churn', 1);
      const initial = await writer.read(TEST_PROGRAM_IDS.igp);
      await applyTxs(
        await writer.update({
          ...initial,
          config: { ...initial.config, quoteSigners: [SIGNER_A, SIGNER_B] },
        }),
      );

      const after1 = await writer.read(TEST_PROGRAM_IDS.igp);
      await applyTxs(
        await writer.update({
          ...after1,
          config: { ...after1.config, quoteSigners: [SIGNER_A, SIGNER_C] },
        }),
      );

      const after2 = await writer.read(TEST_PROGRAM_IDS.igp);
      expect(new Set(after2.config.quoteSigners ?? [])).to.eql(
        new Set([SIGNER_A, SIGNER_C]),
      );
    });

    it('emits no txs when expected matches current', async () => {
      const writer = await setupIgpWith('fee-noop', 1);
      const initial = await writer.read(TEST_PROGRAM_IDS.igp);
      await applyTxs(
        await writer.update({
          ...initial,
          config: { ...initial.config, quoteSigners: [SIGNER_A] },
        }),
      );

      const current = await writer.read(TEST_PROGRAM_IDS.igp);
      const txs = await writer.update(current);
      expect(txs).to.have.length(0);
    });

    it('leaves fee config alone when quoteSigners is undefined', async () => {
      const writer = await setupIgpWith('fee-undefined-noop', 1);
      const initial = await writer.read(TEST_PROGRAM_IDS.igp);
      await applyTxs(
        await writer.update({
          ...initial,
          config: { ...initial.config, quoteSigners: [SIGNER_A] },
        }),
      );

      const enabled = await writer.read(TEST_PROGRAM_IDS.igp);
      const txs = await writer.update({
        ...enabled,
        config: { ...enabled.config, quoteSigners: undefined },
      });
      expect(txs).to.have.length(0);

      const after = await writer.read(TEST_PROGRAM_IDS.igp);
      expect(new Set(after.config.quoteSigners ?? [])).to.eql(
        new Set([SIGNER_A]),
      );
      expect(after.deployed.feeConfig?.domainId).to.equal(1);
    });

    it('removes all signers via empty array while keeping fee_config Some', async () => {
      const writer = await setupIgpWith('fee-empty-signers', 1);
      const initial = await writer.read(TEST_PROGRAM_IDS.igp);
      await applyTxs(
        await writer.update({
          ...initial,
          config: { ...initial.config, quoteSigners: [SIGNER_A, SIGNER_B] },
        }),
      );

      const enabled = await writer.read(TEST_PROGRAM_IDS.igp);
      await applyTxs(
        await writer.update({
          ...enabled,
          config: { ...enabled.config, quoteSigners: [] },
        }),
      );

      const after = await writer.read(TEST_PROGRAM_IDS.igp);
      expect(after.deployed.feeConfig?.signers).to.eql([]);
      expect(after.deployed.feeConfig?.domainId).to.equal(1);
    });

    it('throws on domain-id drift', async () => {
      const salt = 'fee-drift';
      const writer1 = await setupIgpWith(salt, 1);
      const initial = await writer1.read(TEST_PROGRAM_IDS.igp);
      await applyTxs(
        await writer1.update({
          ...initial,
          config: { ...initial.config, quoteSigners: [SIGNER_A] },
        }),
      );

      // Same on-chain IGP, different writer-configured domain.
      const writer2 = new SvmIgpHookWriter(
        {
          chainName: TEST_SVM_CHAIN_METADATA.name,
          program: { programId: TEST_PROGRAM_IDS.igp },
          domainId: 2,
          salt: deriveIgpSalt(salt),
        },
        rpc,
        signer,
      );
      const drifted = await writer2.read(TEST_PROGRAM_IDS.igp);
      await expect(
        writer2.update({
          ...drifted,
          config: { ...drifted.config, quoteSigners: [SIGNER_B] },
        }),
      ).to.be.rejectedWith(/fee_config domain mismatch/);
    });
  });
});
