import { address as parseAddress, type Address } from '@solana/kit';
import { keccak_256 } from '@noble/hashes/sha3';

import { HookType } from '@hyperlane-xyz/provider-sdk/altvm';
import {
  type ArtifactDeployed,
  type ArtifactNew,
  type ArtifactReader,
  ArtifactState,
  type ArtifactWriter,
} from '@hyperlane-xyz/provider-sdk/artifact';
import type { IgpHookConfig } from '@hyperlane-xyz/provider-sdk/hook';
import {
  assert,
  difference,
  isNullish,
  isZeroishAddress,
  ZERO_ADDRESS_HEX_32,
} from '@hyperlane-xyz/utils';

import { SetQuoteSignerOp } from '../codecs/fee.js';
import type { IgpFeeConfig } from '../codecs/igp.js';
import type { GasOracleConfig, GasOverheadConfig } from '../codecs/shared.js';
import { prepareProgramUpgrade } from '../deploy/program-upgrade.js';
import { resolveProgram } from '../deploy/resolve-program.js';
import {
  getInitIgpInstruction,
  getInitIgpProgramInstruction,
  getInitOverheadIgpInstruction,
  getSetDestinationGasOverheadsInstruction,
  getSetGasOracleConfigsInstruction,
  getSetIgpQuoteConfigInstruction,
  getSetIgpQuoteSignerInstruction,
} from '../instructions/igp.js';
import { deriveIgpAccountPda, deriveOverheadIgpAccountPda } from '../pda.js';
import {
  queryProgramVersion,
  supportsFeeConfig,
} from '../version/version-query.js';
import type { SvmSigner } from '../clients/signer.js';
import {
  hasProgramBytes,
  type SvmChainConfig,
  type SvmDeployedIgpHook,
  type SvmProgramTarget,
  type SvmReceipt,
  type SvmRpc,
  type SvmTransactionWithMetadata,
} from '../types.js';

import {
  fetchIgpAccount,
  fetchIgpProgramData,
  fetchIgpProgramVersion,
  fetchOverheadIgpAccount,
  remoteGasDataToConfig,
} from './hook-query.js';

/**
 * Deployment-time configuration for the SVM IGP hook writer.
 * Passed to the writer constructor; separate from the on-chain artifact config.
 */
export type SvmHookWriterChainConfig = SvmChainConfig &
  Readonly<{
    /** How to obtain the deployed program: fresh bytes or pre-existing ID. */
    program: SvmProgramTarget;
    /**
     * Local Hyperlane domain this IGP serves (the origin chain for outbound
     * messages). Written into IgpFeeConfig.domain_id at init and matched
     * against it on every fee-config update. Not a remote-fee or
     * destination domain.
     */
    domainId: number;
    /** Salt for the IGP account PDA derivation. */
    salt: Uint8Array;
  }>;

export function deriveIgpSalt(context: string): Uint8Array {
  return keccak_256(new TextEncoder().encode(context));
}

/** Zero salt — matches mainnet IGP deployments (H256::zero() in Rust). */
export const DEFAULT_IGP_SALT = new Uint8Array(32);

export class SvmIgpHookReader implements ArtifactReader<
  IgpHookConfig,
  SvmDeployedIgpHook
> {
  constructor(
    protected readonly rpc: SvmRpc,
    protected readonly salt: Uint8Array,
  ) {}

  async read(
    address: string,
  ): Promise<ArtifactDeployed<IgpHookConfig, SvmDeployedIgpHook>> {
    const programId = parseAddress(address);
    const igp = await fetchIgpAccount(this.rpc, programId, this.salt);
    if (!igp) {
      throw new Error(`IGP account not found for program: ${programId}`);
    }

    const overheadIgp = await fetchOverheadIgpAccount(
      this.rpc,
      programId,
      this.salt,
    );

    const oracleConfig: Record<
      number,
      { gasPrice: string; tokenExchangeRate: string; tokenDecimals?: number }
    > = {};
    for (const [domain, oracle] of igp.gasOracles.entries()) {
      oracleConfig[domain] = remoteGasDataToConfig(oracle);
    }

    const overhead: Record<number, number> = {};
    if (overheadIgp) {
      for (const [domain, gas] of overheadIgp.gasOverheads.entries()) {
        overhead[domain] = Number(gas);
      }
    }

    const owner = igp.owner;
    const beneficiary = igp.beneficiary;

    const contractVersion = await fetchIgpProgramVersion(
      this.rpc,
      programId,
      owner ?? null,
    );

    const { address: igpPda } = await deriveIgpAccountPda(programId, this.salt);
    const { address: overheadIgpPda } = await deriveOverheadIgpAccountPda(
      programId,
      this.salt,
    );

    return {
      artifactState: ArtifactState.DEPLOYED,
      config: {
        type: HookType.INTERCHAIN_GAS_PAYMASTER,
        // FIXME: address provider sdk type in a separate pr
        owner: owner ?? ZERO_ADDRESS_HEX_32,
        beneficiary,
        // FIXME: address provider sdk type in a separate pr
        oracleKey: owner ?? ZERO_ADDRESS_HEX_32,
        overhead,
        oracleConfig,
        contractVersion: contractVersion ?? undefined,
        quoteSigners: igp.feeConfig?.signers,
      },
      deployed: {
        address: programId,
        programId,
        igpPda,
        overheadIgpPda: overheadIgp ? overheadIgpPda : undefined,
        feeConfig: igp.feeConfig,
      },
    };
  }
}

export class SvmIgpHookWriter
  extends SvmIgpHookReader
  implements ArtifactWriter<IgpHookConfig, SvmDeployedIgpHook>
{
  constructor(
    private readonly chainConfig: SvmHookWriterChainConfig,
    rpc: SvmRpc,
    private readonly svmSigner: SvmSigner,
  ) {
    super(rpc, chainConfig.salt);
  }

  async create(
    artifact: ArtifactNew<IgpHookConfig>,
  ): Promise<
    [ArtifactDeployed<IgpHookConfig, SvmDeployedIgpHook>, SvmReceipt[]]
  > {
    const config = artifact.config;
    const { programAddress: programId, receipts } = await resolveProgram(
      this.chainConfig.program,
      this.svmSigner,
      this.rpc,
    );

    // Phase 1: Initialize program data PDA if not yet created
    const programData = await fetchIgpProgramData(this.rpc, programId);
    if (!programData) {
      const initProgramIx = await getInitIgpProgramInstruction(
        programId,
        this.svmSigner.signer,
      );
      const initProgramReceipt = await this.svmSigner.send({
        instructions: [initProgramIx],
        skipPreflight: true,
      });
      receipts.push(initProgramReceipt);
    }

    // Phase 2: Initialize specific IGP account
    let igp = await fetchIgpAccount(this.rpc, programId, this.salt);

    if (!igp) {
      const initIgpIx = await getInitIgpInstruction(
        programId,
        this.svmSigner.signer,
        {
          salt: this.salt,
          owner: config.owner ? parseAddress(config.owner) : null,
          beneficiary: parseAddress(config.beneficiary),
        },
      );

      const initReceipt = await this.svmSigner.send({
        instructions: [initIgpIx],
        skipPreflight: true,
      });
      receipts.push(initReceipt);

      igp = await fetchIgpAccount(this.rpc, programId, this.salt);
      assert(igp, 'IGP account not found after init');
    }

    const { address: igpPda } = await deriveIgpAccountPda(programId, this.salt);

    const overheadIgp = await fetchOverheadIgpAccount(
      this.rpc,
      programId,
      this.salt,
    );

    let overheadIgpPda: Address | undefined;

    if (!overheadIgp && Object.keys(config.overhead).length > 0) {
      const initOverheadIx = await getInitOverheadIgpInstruction(
        programId,
        this.svmSigner.signer,
        {
          salt: this.salt,
          owner: config.owner ? parseAddress(config.owner) : null,
          inner: igpPda,
        },
      );

      const initOverheadReceipt = await this.svmSigner.send({
        instructions: [initOverheadIx],
        skipPreflight: true,
      });
      receipts.push(initOverheadReceipt);
    }

    const oracleConfigs: GasOracleConfig[] = Object.entries(
      config.oracleConfig,
    ).map(([domainStr, oracleData]) => {
      const domain = Number(domainStr);
      assert(
        Number.isInteger(domain) && domain >= 0,
        `Invalid domain: '${domainStr}'`,
      );
      return {
        domain,
        gasOracle: {
          kind: 0 as const,
          value: {
            gasPrice: BigInt(oracleData.gasPrice),
            tokenExchangeRate: BigInt(oracleData.tokenExchangeRate),
            tokenDecimals: oracleData.tokenDecimals ?? 9,
          },
        },
      };
    });

    if (oracleConfigs.length > 0) {
      const setOracleIx = await getSetGasOracleConfigsInstruction(
        programId,
        this.svmSigner.signer.address,
        igpPda,
        oracleConfigs,
      );

      const oracleReceipt = await this.svmSigner.send({
        instructions: [setOracleIx],
      });
      receipts.push(oracleReceipt);
    }

    const overheadConfigs: GasOverheadConfig[] = Object.entries(
      config.overhead,
    ).map(([domainStr, gas]) => {
      const domain = Number(domainStr);
      assert(
        Number.isInteger(domain) && domain >= 0,
        `Invalid domain: '${domainStr}'`,
      );
      return {
        destinationDomain: domain,
        gasOverhead: BigInt(gas),
      };
    });

    if (overheadConfigs.length > 0) {
      const derivedOverheadPda = await deriveOverheadIgpAccountPda(
        programId,
        this.salt,
      );
      overheadIgpPda = derivedOverheadPda.address;

      const setOverheadIx = await getSetDestinationGasOverheadsInstruction(
        programId,
        this.svmSigner.signer.address,
        overheadIgpPda,
        overheadConfigs,
      );

      const overheadReceipt = await this.svmSigner.send({
        instructions: [setOverheadIx],
      });
      receipts.push(overheadReceipt);
    }

    if (!isNullish(config.quoteSigners)) {
      const ownerAddress = this.svmSigner.signer.address;
      // Deployer just deployed the program and is funded, so probe strictly
      // with it as payer; infra failures propagate as themselves.
      const contractVersion = await queryProgramVersion(
        this.rpc,
        programId,
        ownerAddress,
      );

      const feeConfigTxs = await computeIgpFeeConfigUpdate({
        chain: this.chainConfig.chainName,
        programId,
        igpPda,
        ownerAddress,
        domainId: this.chainConfig.domainId,
        expectedQuoteSigners: config.quoteSigners,
        currentFeeConfig: undefined,
        effectiveContractVersion: contractVersion ?? undefined,
      });
      for (const tx of feeConfigTxs) {
        receipts.push(
          await this.svmSigner.send({
            instructions: tx.transaction.instructions,
          }),
        );
      }
    }

    return [
      {
        artifactState: ArtifactState.DEPLOYED,
        config: config,
        deployed: {
          address: programId,
          programId,
          igpPda,
          overheadIgpPda,
        },
      },
      receipts,
    ];
  }

  async update(
    artifact: ArtifactDeployed<IgpHookConfig, SvmDeployedIgpHook>,
  ): Promise<SvmTransactionWithMetadata[]> {
    const txs: SvmTransactionWithMetadata[] = [];
    const config = artifact.config;
    const programId = artifact.deployed.programId;

    const current = await this.read(programId);
    assert(
      !isZeroishAddress(current.config.owner),
      `Cannot update IGP ${programId}: IGP has no owner`,
    );
    const ownerAddress = parseAddress(current.config.owner);
    const igpPda = current.deployed.igpPda;

    let upgradingToVersion: string | undefined;
    if (hasProgramBytes(this.chainConfig.program)) {
      const upgradeResult = await prepareProgramUpgrade(
        this.chainConfig.chainName,
        programId,
        current.config.contractVersion,
        config.contractVersion,
        this.chainConfig.program.programBytes,
        this.svmSigner,
        this.rpc,
        `igp ${programId}`,
      );

      txs.push(...(upgradeResult?.authorityTransactions ?? []));
      upgradingToVersion = !isNullish(upgradeResult)
        ? config.contractVersion
        : undefined;
    }

    // Gate against the version the fee-config txs will execute under:
    // post-upgrade when an upgrade is queued earlier in this batch,
    // current on-chain version otherwise.
    // If the queued upgrade tx fails at submit time, the fee-config txs
    // in the same batch fail on-chain with a "version does not support
    // fee config" error rather than surfacing in the pre-submit diff.
    let effectiveContractVersion =
      upgradingToVersion ?? current.config.contractVersion;
    // The read-path probe collapses infra failures into null. When
    // fee-config txs are requested and no version is known, re-probe with
    // allowFailure disabled so an RPC failure surfaces as itself instead
    // of a misleading "does not support fee config" error.
    if (
      !isNullish(config.quoteSigners) &&
      isNullish(effectiveContractVersion)
    ) {
      effectiveContractVersion =
        (await fetchIgpProgramVersion(this.rpc, programId, ownerAddress, {
          allowFailure: false,
        })) ?? undefined;
    }

    txs.push(
      ...(await computeIgpFeeConfigUpdate({
        chain: this.chainConfig.chainName,
        programId,
        igpPda,
        ownerAddress,
        domainId: this.chainConfig.domainId,
        expectedQuoteSigners: config.quoteSigners,
        currentFeeConfig: current.deployed.feeConfig,
        effectiveContractVersion,
      })),
    );

    const oracleConfigsToUpdate: GasOracleConfig[] = [];
    for (const [domainStr, oracleData] of Object.entries(config.oracleConfig)) {
      const domain = Number(domainStr);
      assert(
        Number.isInteger(domain) && domain >= 0,
        `Invalid domain: '${domainStr}'`,
      );
      const existingOracle = current.config.oracleConfig[domain];

      const newGasPrice = BigInt(oracleData.gasPrice);
      const newTokenExchangeRate = BigInt(oracleData.tokenExchangeRate);
      const newTokenDecimals = oracleData.tokenDecimals ?? 9;

      let needsUpdate = false;
      if (!existingOracle) {
        needsUpdate = true;
      } else if (
        BigInt(existingOracle.gasPrice) !== newGasPrice ||
        BigInt(existingOracle.tokenExchangeRate) !== newTokenExchangeRate ||
        (existingOracle.tokenDecimals ?? 9) !== newTokenDecimals
      ) {
        needsUpdate = true;
      }

      if (needsUpdate) {
        oracleConfigsToUpdate.push({
          domain,
          gasOracle: {
            kind: 0,
            value: {
              gasPrice: newGasPrice,
              tokenExchangeRate: newTokenExchangeRate,
              tokenDecimals: newTokenDecimals,
            },
          },
        });
      }
    }

    if (oracleConfigsToUpdate.length > 0) {
      const setOracleIx = await getSetGasOracleConfigsInstruction(
        programId,
        ownerAddress,
        igpPda,
        oracleConfigsToUpdate,
      );

      txs.push({
        chain: this.chainConfig.chainName,
        sender: ownerAddress,
        annotation: `Update gas oracles for ${oracleConfigsToUpdate.length} domains`,
        transaction: {
          feePayer: ownerAddress,
          instructions: [setOracleIx],
        },
      });
    }

    const overheadConfigsToUpdate: GasOverheadConfig[] = [];
    for (const [domainStr, gas] of Object.entries(config.overhead)) {
      const domain = Number(domainStr);
      assert(
        Number.isInteger(domain) && domain >= 0,
        `Invalid domain: '${domainStr}'`,
      );
      const existingOverhead = current.config.overhead[domain];
      const newOverhead = BigInt(gas);

      if (
        existingOverhead === undefined ||
        BigInt(existingOverhead) !== newOverhead
      ) {
        overheadConfigsToUpdate.push({
          destinationDomain: domain,
          gasOverhead: newOverhead,
        });
      }
    }

    if (overheadConfigsToUpdate.length > 0) {
      const overheadIgpPda = current.deployed.overheadIgpPda;
      assert(
        overheadIgpPda,
        `Cannot update overheads for IGP ${programId}: overhead PDA not initialized.`,
      );

      const setOverheadIx = await getSetDestinationGasOverheadsInstruction(
        programId,
        ownerAddress,
        overheadIgpPda,
        overheadConfigsToUpdate,
      );

      txs.push({
        chain: this.chainConfig.chainName,
        sender: ownerAddress,
        annotation: `Update gas overheads for ${overheadConfigsToUpdate.length} domains`,
        transaction: {
          feePayer: ownerAddress,
          instructions: [setOverheadIx],
        },
      });
    }

    return txs;
  }
}

/**
 * Computes the IGP fee-config update transactions to reconcile
 * `currentFeeConfig` (read from chain) with `expectedQuoteSigners`,
 * mirroring EvmHookModule.updateIgpHook's "only diff when explicitly
 * specified" semantics:
 *
 *   - undefined ⇒ no-op (leave on-chain fee_config untouched).
 *   - []        ⇒ initialize fee_config Some(empty) if currently absent,
 *                  or remove all on-chain signers while keeping Some.
 *   - [...]     ⇒ initialize fee_config Some + Add each when currently
 *                  absent, or diff signer set (Add missing, Remove extra).
 *
 * Clearing fee_config back to None is intentionally not exposed through
 * the declarative diff and must be performed via an explicit instruction.
 *
 * Throws if the on-chain `domainId` differs from the writer's configured
 * domain — these are not allowed to mutate.
 */
export async function computeIgpFeeConfigUpdate(args: {
  chain: string;
  programId: Address;
  igpPda: Address;
  ownerAddress: Address;
  domainId: number;
  expectedQuoteSigners: string[] | undefined;
  currentFeeConfig: IgpFeeConfig | undefined;
  effectiveContractVersion: string | undefined;
}): Promise<SvmTransactionWithMetadata[]> {
  const {
    chain,
    programId,
    igpPda,
    ownerAddress,
    domainId,
    expectedQuoteSigners,
    currentFeeConfig,
    effectiveContractVersion,
  } = args;

  // Mirror EvmHookModule.updateIgpHook: when quoteSigners is omitted from
  // the expected config, leave the on-chain fee config untouched. Clearing
  // signers requires an explicit empty array; clearing the fee_config
  // entirely is intentionally not exposed through the diff.
  if (isNullish(expectedQuoteSigners)) {
    return [];
  }

  assert(
    supportsFeeConfig(effectiveContractVersion),
    `Cannot manage IGP ${programId} fee config: program version ${effectiveContractVersion ?? 'pre-PackageVersioned'} does not support fee config. Set contractVersion in the expected config and provide program bytes to upgrade first.`,
  );

  // expected set, currently absent → init empty fee_config then Add each.
  if (isNullish(currentFeeConfig)) {
    const txs: SvmTransactionWithMetadata[] = [
      {
        chain,
        sender: ownerAddress,
        annotation: `Init IGP fee config for ${programId}`,
        transaction: {
          feePayer: ownerAddress,
          instructions: [
            await getSetIgpQuoteConfigInstruction(
              programId,
              ownerAddress,
              igpPda,
              {
                signers: [],
                domainId,
                minIssuedAt: 0n,
              },
            ),
          ],
        },
      },
    ];

    for (const signer of expectedQuoteSigners) {
      txs.push({
        chain,
        sender: ownerAddress,
        annotation: `Add IGP quote signer ${signer}`,
        transaction: {
          feePayer: ownerAddress,
          instructions: [
            await getSetIgpQuoteSignerInstruction(
              programId,
              ownerAddress,
              igpPda,
              SetQuoteSignerOp.Add,
              signer,
            ),
          ],
        },
      });
    }
    return txs;
  }

  assert(
    currentFeeConfig.domainId === domainId,
    `IGP ${programId} fee_config domain mismatch: configured ${domainId}, on-chain ${currentFeeConfig.domainId}`,
  );

  // Both present → diff signer set (case-insensitive on hex).
  const currentSet = new Set(
    currentFeeConfig.signers.map((s) => s.toLowerCase()),
  );
  const expectedSet = new Set(expectedQuoteSigners.map((s) => s.toLowerCase()));
  const toAdd = difference(expectedSet, currentSet);
  const toRemove = difference(currentSet, expectedSet);

  const txs: SvmTransactionWithMetadata[] = [];
  for (const signer of toRemove) {
    txs.push({
      chain,
      sender: ownerAddress,
      annotation: `Remove IGP quote signer ${signer}`,
      transaction: {
        feePayer: ownerAddress,
        instructions: [
          await getSetIgpQuoteSignerInstruction(
            programId,
            ownerAddress,
            igpPda,
            SetQuoteSignerOp.Remove,
            signer,
          ),
        ],
      },
    });
  }

  for (const signer of toAdd) {
    txs.push({
      chain,
      sender: ownerAddress,
      annotation: `Add IGP quote signer ${signer}`,
      transaction: {
        feePayer: ownerAddress,
        instructions: [
          await getSetIgpQuoteSignerInstruction(
            programId,
            ownerAddress,
            igpPda,
            SetQuoteSignerOp.Add,
            signer,
          ),
        ],
      },
    });
  }
  return txs;
}
