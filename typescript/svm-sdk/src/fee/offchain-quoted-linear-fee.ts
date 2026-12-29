import { address as parseAddress } from '@solana/kit';

import {
  computeBps,
  FeeParamsType,
  FeeType,
  type OffchainQuotedLinearFeeConfig,
} from '@hyperlane-xyz/provider-sdk/fee';
import {
  type ArtifactDeployed,
  type ArtifactNew,
  type ArtifactReader,
  ArtifactState,
  type ArtifactWriter,
} from '@hyperlane-xyz/provider-sdk/artifact';
import {
  assert,
  eqAddressSol,
  eqOptionalAddress,
  isZeroishAddress,
  ZERO_ADDRESS_HEX_32,
} from '@hyperlane-xyz/utils';

import type { SvmSigner } from '../clients/signer.js';
import { SetQuoteSignerOp } from '../codecs/fee.js';
import { resolveProgram } from '../deploy/resolve-program.js';
import {
  beneficiaryAtaExists,
  buildBeneficiaryAtaIx,
  getInitFeeInstruction,
  getSetBeneficiaryInstruction,
  getSetQuoteSignerInstruction,
  getTransferFeeOwnershipInstruction,
  getUpdateFeeParamsInstruction,
} from '../instructions/fee.js';
import { deriveFeeAccountPda } from '../pda.js';
import type {
  SvmReceipt,
  SvmRpc,
  SvmTransactionWithMetadata,
} from '../types.js';

import { fetchFeeAccount } from './fee-query.js';
import { resolveRawFeeParams } from './fee-strategy-utils.js';
import {
  FeeDataKind,
  FeeStrategyKind,
  type SvmDeployedFee,
  type SvmFeeWriterChainConfig,
} from './types.js';

export class SvmOffchainQuotedLinearFeeReader implements ArtifactReader<
  OffchainQuotedLinearFeeConfig,
  SvmDeployedFee
> {
  constructor(
    protected readonly rpc: SvmRpc,
    protected readonly salt: Uint8Array,
  ) {}

  async read(
    address: string,
  ): Promise<ArtifactDeployed<OffchainQuotedLinearFeeConfig, SvmDeployedFee>> {
    const programId = parseAddress(address);
    const account = await fetchFeeAccount(this.rpc, programId, this.salt);
    assert(account, `Fee account not found for program: ${programId}`);
    assert(
      account.feeData.kind === FeeDataKind.Leaf,
      `Expected Leaf fee data, got kind ${account.feeData.kind}`,
    );
    assert(
      account.feeData.strategy.kind === FeeStrategyKind.Linear,
      `Expected Linear strategy, got kind ${account.feeData.strategy.kind}`,
    );
    assert(
      account.feeData.signers !== null,
      'Expected signers for offchainQuotedLinear, got null',
    );

    const { address: feeAccountPda } = await deriveFeeAccountPda(
      programId,
      this.salt,
    );
    const { maxFee, halfAmount } = account.feeData.strategy.params;
    const owner: string = account.owner ?? ZERO_ADDRESS_HEX_32;
    const beneficiary: string = account.beneficiary;

    // See SvmLeafFeeReader.read: bps shape with raw values carried for
    // cross-VM comparison stability against user input that came in as bps.
    return {
      artifactState: ArtifactState.DEPLOYED,
      config: {
        type: FeeType.offchainQuotedLinear,
        owner,
        beneficiary,
        params: {
          type: FeeParamsType.bps,
          bps: computeBps(maxFee, halfAmount),
          maxFee: maxFee.toString(),
          halfAmount: halfAmount.toString(),
        },
        quoteSigners: account.feeData.signers,
      },
      deployed: { address: programId, programId, feeAccountPda },
    };
  }
}

export class SvmOffchainQuotedLinearFeeWriter
  extends SvmOffchainQuotedLinearFeeReader
  implements ArtifactWriter<OffchainQuotedLinearFeeConfig, SvmDeployedFee>
{
  constructor(
    private readonly chainConfig: SvmFeeWriterChainConfig,
    rpc: SvmRpc,
    private readonly svmSigner: SvmSigner,
  ) {
    super(rpc, chainConfig.salt);
  }

  async create(
    artifact: ArtifactNew<OffchainQuotedLinearFeeConfig>,
  ): Promise<
    [
      ArtifactDeployed<OffchainQuotedLinearFeeConfig, SvmDeployedFee>,
      SvmReceipt[],
    ]
  > {
    const feeConfig = artifact.config;
    const { programAddress: programId, receipts } = await resolveProgram(
      this.chainConfig.program,
      this.svmSigner,
      this.rpc,
      true,
    );

    const resolved = resolveRawFeeParams(feeConfig.params);
    const initIx = await getInitFeeInstruction(
      programId,
      this.svmSigner.signer,
      {
        salt: this.salt,
        beneficiary: parseAddress(feeConfig.beneficiary),
        feeData: {
          kind: FeeDataKind.Leaf,
          config: {
            strategy: { kind: FeeStrategyKind.Linear, params: resolved },
            signers: feeConfig.quoteSigners,
          },
        },
        domainId: this.chainConfig.domainId,
      },
    );

    receipts.push(
      await this.svmSigner.send({
        instructions: [initIx],
        skipPreflight: true,
      }),
    );

    const { address: feeAccountPda } = await deriveFeeAccountPda(
      programId,
      this.salt,
    );

    // Ensure the beneficiary's ATA exists when the fee config carries the
    // settlement asset. No-op when `token` is undefined (native flows) or
    // when the ATA already exists on chain.
    const initAtaIx = await buildBeneficiaryAtaIx({
      rpc: this.rpc,
      payer: this.svmSigner.signer.address,
      beneficiary: parseAddress(feeConfig.beneficiary),
      feeToken: feeConfig.token,
    });
    if (initAtaIx) {
      receipts.push(await this.svmSigner.send({ instructions: [initAtaIx] }));
    }

    if (
      !eqOptionalAddress(
        this.svmSigner.signer.address,
        feeConfig.owner,
        eqAddressSol,
      )
    ) {
      const newOwner =
        feeConfig.owner && !isZeroishAddress(feeConfig.owner)
          ? parseAddress(feeConfig.owner)
          : null;
      receipts.push(
        await this.svmSigner.send({
          instructions: [
            getTransferFeeOwnershipInstruction(
              programId,
              feeAccountPda,
              this.svmSigner.signer.address,
              newOwner,
            ),
          ],
        }),
      );
    }

    return [
      {
        artifactState: ArtifactState.DEPLOYED,
        config: feeConfig,
        deployed: { address: programId, programId, feeAccountPda },
      },
      receipts,
    ];
  }

  async update(
    artifact: ArtifactDeployed<OffchainQuotedLinearFeeConfig, SvmDeployedFee>,
  ): Promise<SvmTransactionWithMetadata[]> {
    const txs: SvmTransactionWithMetadata[] = [];
    const expected = artifact.config;
    const { programId, feeAccountPda } = artifact.deployed;

    const current = await this.read(programId);
    const currentConfig = current.config;

    assert(
      !isZeroishAddress(currentConfig.owner),
      'Cannot update fee: fee account has no owner',
    );
    const ownerAddress = parseAddress(currentConfig.owner);

    // 1. Diff fee params
    const currentResolved = resolveRawFeeParams(currentConfig.params);
    const expectedResolved = resolveRawFeeParams(expected.params);
    if (
      currentResolved.maxFee !== expectedResolved.maxFee ||
      currentResolved.halfAmount !== expectedResolved.halfAmount
    ) {
      txs.push({
        chain: this.chainConfig.chainName,
        sender: ownerAddress,
        annotation: 'Update offchainQuotedLinear fee params',
        transaction: {
          feePayer: ownerAddress,
          instructions: [
            getUpdateFeeParamsInstruction(
              programId,
              feeAccountPda,
              ownerAddress,
              expectedResolved,
            ),
          ],
        },
      });
    }

    // 2. Diff beneficiary + ensure beneficiary's ATA exists when token is set.
    const expectedBeneficiary = parseAddress(expected.beneficiary);
    // payer = current on-chain owner: every tx generated by the artifact
    // API's update path is paid for and signed by the owner, since the
    // owner is the only authority that can mutate the artifact. The
    // create path uses the deployer as payer because there is no on-chain
    // owner yet — that asymmetry is the design invariant, not a bug.
    const ataIx = await buildBeneficiaryAtaIx({
      rpc: this.rpc,
      payer: ownerAddress,
      beneficiary: expectedBeneficiary,
      feeToken: expected.token,
    });
    const ataAlreadyExists = await beneficiaryAtaExists({
      rpc: this.rpc,
      beneficiary: expectedBeneficiary,
      feeToken: expected.token,
    });
    const beneficiaryChanged = !eqAddressSol(
      currentConfig.beneficiary,
      expected.beneficiary,
    );

    if (beneficiaryChanged) {
      const setBeneficiaryIx = getSetBeneficiaryInstruction(
        programId,
        feeAccountPda,
        ownerAddress,
        expectedBeneficiary,
      );
      txs.push({
        chain: this.chainConfig.chainName,
        sender: ownerAddress,
        annotation: ataIx
          ? 'Update fee beneficiary and create ata'
          : 'Update fee beneficiary',
        transaction: {
          feePayer: ownerAddress,
          instructions: ataIx ? [ataIx, setBeneficiaryIx] : [setBeneficiaryIx],
        },
      });
    } else if (ataIx && !ataAlreadyExists) {
      txs.push({
        chain: this.chainConfig.chainName,
        sender: ownerAddress,
        annotation: 'Create beneficiary ata',
        transaction: {
          feePayer: ownerAddress,
          instructions: [ataIx],
        },
      });
    }

    // 3. Diff quote signers (incremental add/remove)
    const currentSigners = new Set(
      currentConfig.quoteSigners.map((s) => s.toLowerCase()),
    );
    const expectedSigners = new Set(
      expected.quoteSigners.map((s) => s.toLowerCase()),
    );

    for (const signer of expectedSigners) {
      if (!currentSigners.has(signer)) {
        txs.push({
          chain: this.chainConfig.chainName,
          sender: ownerAddress,
          annotation: `Add quote signer ${signer}`,
          transaction: {
            feePayer: ownerAddress,
            instructions: [
              getSetQuoteSignerInstruction(
                programId,
                feeAccountPda,
                ownerAddress,
                SetQuoteSignerOp.Add,
                signer,
              ),
            ],
          },
        });
      }
    }

    for (const signer of currentSigners) {
      if (!expectedSigners.has(signer)) {
        txs.push({
          chain: this.chainConfig.chainName,
          sender: ownerAddress,
          annotation: `Remove quote signer ${signer}`,
          transaction: {
            feePayer: ownerAddress,
            instructions: [
              getSetQuoteSignerInstruction(
                programId,
                feeAccountPda,
                ownerAddress,
                SetQuoteSignerOp.Remove,
                signer,
              ),
            ],
          },
        });
      }
    }

    // 4. Diff owner (always last)
    if (!eqOptionalAddress(currentConfig.owner, expected.owner, eqAddressSol)) {
      const newOwner =
        expected.owner && !isZeroishAddress(expected.owner)
          ? parseAddress(expected.owner)
          : null;
      txs.push({
        chain: this.chainConfig.chainName,
        sender: ownerAddress,
        annotation: 'Transfer fee ownership',
        transaction: {
          feePayer: ownerAddress,
          instructions: [
            getTransferFeeOwnershipInstruction(
              programId,
              feeAccountPda,
              ownerAddress,
              newOwner,
            ),
          ],
        },
      });
    }

    return txs;
  }
}
