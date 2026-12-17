/**
 * Squads transaction parser for Hyperlane operations
 * Parses VaultTransaction instructions to verify governance operations
 *
 * Similar to govern-transaction-reader.ts but for SVM/Squads multisigs
 */
import { ComputeBudgetProgram, PublicKey } from '@solana/web3.js';
import { accounts, getTransactionPda, types, utils } from '@sqds/multisig';
import { deserializeUnchecked } from 'borsh';
import chalk from 'chalk';
import fs from 'fs';

import {
  ChainName,
  IsmType,
  MultiProtocolProvider,
  SealevelEnrollRemoteRouterInstruction,
  SealevelEnrollRemoteRouterInstructionSchema,
  SealevelEnrollRemoteRoutersInstruction,
  SealevelEnrollRemoteRoutersInstructionSchema,
  SealevelHypTokenInstruction,
  SealevelHypTokenInstructionName,
  SealevelHypTokenTransferOwnershipInstruction,
  SealevelHypTokenTransferOwnershipInstructionSchema,
  SealevelInstructionWrapper,
  SealevelMailboxInstructionName,
  SealevelMailboxInstructionType,
  SealevelMailboxSetDefaultIsmInstruction,
  SealevelMailboxSetDefaultIsmInstructionSchema,
  SealevelMailboxTransferOwnershipInstruction,
  SealevelMailboxTransferOwnershipInstructionSchema,
  SealevelMultisigIsmInstructionName,
  SealevelMultisigIsmInstructionType,
  SealevelMultisigIsmSetValidatorsInstruction,
  SealevelMultisigIsmSetValidatorsInstructionSchema,
  SealevelMultisigIsmTransferOwnershipInstruction,
  SealevelMultisigIsmTransferOwnershipInstructionSchema,
  SealevelSetDestinationGasConfigsInstruction,
  SealevelSetDestinationGasConfigsInstructionSchema,
  SealevelSetInterchainGasPaymasterInstruction,
  SealevelSetInterchainGasPaymasterInstructionSchema,
  SealevelSetInterchainSecurityModuleInstruction,
  SealevelSetInterchainSecurityModuleInstructionSchema,
  WarpCoreConfig,
  defaultMultisigConfigs,
} from '@hyperlane-xyz/sdk';
import {
  CompositeIsmInstructionKind,
  decodeCompositeIsmInstruction,
} from '@hyperlane-xyz/sealevel-sdk';
import { ProtocolType, rootLogger } from '@hyperlane-xyz/utils';

import { getDomainId } from '../../config/registry.js';
import { DeployEnvironment } from '../config/deploy-environment.js';
import {
  ErrorMessage,
  HYPERLANE_PROGRAM_DISCRIMINATOR_SIZE,
  InstructionType,
  MAILBOX_DISCRIMINATOR_SIZE,
  MAX_SOLANA_ACCOUNTS,
  MAX_SOLANA_ACCOUNT_SIZE,
  ProgramName,
  SYSTEM_PROGRAM_ID,
  SvmMultisigConfigMap,
  WarningMessage,
  diffMultisigIsmConfigs,
  fetchMultisigIsmState,
  formatUnknownInstructionWarning,
  formatUnknownProgramWarning,
  loadCoreProgramIds,
} from '../utils/sealevel.js';
import {
  SQUADS_ACCOUNT_DISCRIMINATOR_SIZE,
  SquadsInstructionName,
  SquadsInstructionType,
  decodePermissions,
  getSquadAndProvider,
  getSquadProposal,
  isConfigTransaction,
  isVaultTransaction,
} from '../utils/squads.js';

import {
  compositeDomainInstructions,
  getCompositeUpdates,
  getDefaultIsmType,
  ismConfigPath,
  SvmIsmType,
} from '../utils/svm-ism.js';

import { GovernTransaction } from './govern-transaction-reader.js';

/**
 * Parsed instruction result with human-readable information
 */
export interface ParsedInstruction {
  programId: PublicKey;
  programName: string;
  instructionType: string;
  data: any;
  accounts: PublicKey[];
  warnings: string[];
  insight?: string; // Add insight here so it's generated during parsing
}

/**
 * Squads transaction result matching GovernTransaction format
 */
export interface SquadsTransaction extends Record<string, any> {
  chain: ChainName;
  proposalPda?: string;
  transactionIndex?: number;
  multisig?: string;
  instructions?: GovernTransaction[];
}

/**
 * Format validator addresses with their aliases from defaultMultisigConfigs
 */
function formatValidatorsWithAliases(
  chain: ChainName,
  validators: string[],
): string[] {
  const config = defaultMultisigConfigs[chain];
  if (!config) {
    return validators;
  }

  // Create a map of address -> alias
  const aliasMap = new Map<string, string>();
  for (const v of config.validators) {
    aliasMap.set(v.address.toLowerCase(), v.alias);
  }

  // Format each validator with alias if available
  return validators.map((addr) => {
    const alias = aliasMap.get(addr.toLowerCase());
    return alias ? `${addr} (${alias})` : addr;
  });
}

/**
 * Warp route metadata for display
 */
interface WarpRouteMetadata {
  symbol: string;
  name: string;
  routeName: string;
}

/**
 * SquadsTransactionReader - Main class for parsing Squads proposals
 *
 * Similar to GovernTransactionReader but for SVM/Squads multisigs
 */
export class SquadsTransactionReader {
  errors: any[] = [];
  private multisigConfigs: Map<ChainName, SvmMultisigConfigMap> = new Map();

  /**
   * Index of known warp route program IDs by chain
   * Maps chain -> lowercase program ID -> metadata
   */
  readonly warpRouteIndex: Map<ChainName, Map<string, WarpRouteMetadata>> =
    new Map();

  constructor(
    readonly environment: DeployEnvironment,
    readonly mpp: MultiProtocolProvider,
  ) {}

  /**
   * Initialize the reader with warp routes from the registry
   * Call this before parsing transactions
   */
  async init(warpRoutes: Record<string, WarpCoreConfig>): Promise<void> {
    for (const [routeName, warpRoute] of Object.entries(warpRoutes)) {
      for (const token of Object.values(warpRoute.tokens)) {
        // Only index Sealevel chains
        const chainProtocol = this.mpp.tryGetProtocol(token.chainName);
        if (chainProtocol !== ProtocolType.Sealevel) {
          continue;
        }

        const address = token.addressOrDenom?.toLowerCase();
        if (!address) {
          continue;
        }

        if (!this.warpRouteIndex.has(token.chainName)) {
          this.warpRouteIndex.set(token.chainName, new Map());
        }

        this.warpRouteIndex.get(token.chainName)!.set(address, {
          symbol: token.symbol ?? 'Unknown',
          name: token.name ?? 'Unknown',
          routeName,
        });
      }
    }

    rootLogger.debug(
      `Indexed ${Array.from(this.warpRouteIndex.values()).reduce((sum, map) => sum + map.size, 0)} Sealevel warp routes`,
    );
  }

  /**
   * Check if a program ID is a known warp route
   */
  private isWarpRouteProgram(
    chain: ChainName,
    programId: PublicKey,
  ): WarpRouteMetadata | undefined {
    const chainIndex = this.warpRouteIndex.get(chain);
    if (!chainIndex) {
      return undefined;
    }
    return chainIndex.get(programId.toBase58().toLowerCase());
  }

  /**
   * Parse a warp route instruction using Borsh schemas
   * Instructions have 8-byte program discriminator + 1-byte enum discriminator + data
   */
  private readWarpRouteInstruction(
    chain: ChainName,
    instructionData: Buffer,
    metadata: WarpRouteMetadata,
  ): Partial<ParsedInstruction> {
    const minLength = HYPERLANE_PROGRAM_DISCRIMINATOR_SIZE + 1; // 8 bytes + 1 byte enum
    if (instructionData.length < minLength) {
      return {
        instructionType: 'WarpRouteInstruction',
        data: {
          routeName: metadata.routeName,
          symbol: metadata.symbol,
          error: 'Instruction data too short',
        },
        insight: `${metadata.symbol} warp route instruction (data too short)`,
        warnings: [],
      };
    }

    // Skip 8-byte program discriminator, read enum discriminator
    const discriminator = instructionData[HYPERLANE_PROGRAM_DISCRIMINATOR_SIZE];

    // Prepare buffer for Borsh deserialization (skip program discriminator)
    const borshData = instructionData.subarray(
      HYPERLANE_PROGRAM_DISCRIMINATOR_SIZE,
    );

    try {
      switch (discriminator) {
        case SealevelHypTokenInstruction.EnrollRemoteRouter: {
          const wrapper = deserializeUnchecked(
            SealevelEnrollRemoteRouterInstructionSchema,
            SealevelInstructionWrapper,
            borshData,
          );
          const instruction =
            wrapper.data as SealevelEnrollRemoteRouterInstruction;
          const config = instruction.config;
          const domain = config.domain;
          const chainName = this.mpp.tryGetChainName(domain);
          const router = config.routerAddress;
          const chainInfo = chainName
            ? `${chainName} (${domain})`
            : `${domain}`;

          return {
            instructionType:
              SealevelHypTokenInstructionName[
                SealevelHypTokenInstruction.EnrollRemoteRouter
              ],
            data: { domain, chainName, router },
            insight: router
              ? `Enroll remote router for ${chainInfo}: ${router}`
              : `Unenroll remote router for ${chainInfo}`,
            warnings: [],
          };
        }

        case SealevelHypTokenInstruction.EnrollRemoteRouters: {
          const wrapper = deserializeUnchecked(
            SealevelEnrollRemoteRoutersInstructionSchema,
            SealevelInstructionWrapper,
            borshData,
          );
          const instruction =
            wrapper.data as SealevelEnrollRemoteRoutersInstruction;
          const routers = instruction.configs.map((config) => ({
            domain: config.domain,
            chainName: this.mpp.tryGetChainName(config.domain) ?? undefined,
            router: config.routerAddress,
          }));
          const count = routers.length;
          const routerSummary = routers
            .map((r) => r.chainName ?? `domain ${r.domain}`)
            .join(', ');

          return {
            instructionType:
              SealevelHypTokenInstructionName[
                SealevelHypTokenInstruction.EnrollRemoteRouters
              ],
            data: { count, routers },
            insight: `Enroll ${count} remote router(s): ${routerSummary}`,
            warnings: [],
          };
        }

        case SealevelHypTokenInstruction.SetDestinationGasConfigs: {
          const wrapper = deserializeUnchecked(
            SealevelSetDestinationGasConfigsInstructionSchema,
            SealevelInstructionWrapper,
            borshData,
          );
          const instruction =
            wrapper.data as SealevelSetDestinationGasConfigsInstruction;
          const configs = instruction.configs.map((config) => ({
            domain: config.domain,
            chainName: this.mpp.tryGetChainName(config.domain) ?? undefined,
            gas: config.gas,
          }));
          const count = configs.length;
          const configSummary = configs
            .map(
              (c) =>
                `${c.chainName ?? `domain ${c.domain}`}: ${c.gas?.toString() ?? 'unset'}`,
            )
            .join(', ');

          return {
            instructionType:
              SealevelHypTokenInstructionName[
                SealevelHypTokenInstruction.SetDestinationGasConfigs
              ],
            data: { count, configs },
            insight: `Set destination gas for ${count} chain(s): ${configSummary}`,
            warnings: [],
          };
        }

        case SealevelHypTokenInstruction.SetInterchainSecurityModule: {
          const wrapper = deserializeUnchecked(
            SealevelSetInterchainSecurityModuleInstructionSchema,
            SealevelInstructionWrapper,
            borshData,
          );
          const instruction =
            wrapper.data as SealevelSetInterchainSecurityModuleInstruction;
          const ism = instruction.ismPubkey?.toBase58() ?? null;

          return {
            instructionType:
              SealevelHypTokenInstructionName[
                SealevelHypTokenInstruction.SetInterchainSecurityModule
              ],
            data: { ism },
            insight: ism ? `Set ISM to ${ism}` : 'Clear ISM (use default)',
            warnings: [],
          };
        }

        case SealevelHypTokenInstruction.SetInterchainGasPaymaster: {
          const wrapper = deserializeUnchecked(
            SealevelSetInterchainGasPaymasterInstructionSchema,
            SealevelInstructionWrapper,
            borshData,
          );
          const instruction =
            wrapper.data as SealevelSetInterchainGasPaymasterInstruction;
          const igpConfig = instruction.igpConfig;
          const igp = igpConfig
            ? {
                program: igpConfig.programIdPubkey?.toBase58() ?? '',
                type: igpConfig.igpTypeName,
                account: igpConfig.igpAccountPubkey?.toBase58() ?? '',
              }
            : null;

          return {
            instructionType:
              SealevelHypTokenInstructionName[
                SealevelHypTokenInstruction.SetInterchainGasPaymaster
              ],
            data: { igp },
            insight: igp
              ? `Set IGP to ${igp.program} (${igp.type})`
              : 'Clear IGP',
            warnings: [],
          };
        }

        case SealevelHypTokenInstruction.TransferOwnership: {
          const wrapper = deserializeUnchecked(
            SealevelHypTokenTransferOwnershipInstructionSchema,
            SealevelInstructionWrapper,
            borshData,
          );
          const instruction =
            wrapper.data as SealevelHypTokenTransferOwnershipInstruction;
          const newOwner = instruction.newOwnerPubkey?.toBase58() ?? null;

          return {
            instructionType:
              SealevelHypTokenInstructionName[
                SealevelHypTokenInstruction.TransferOwnership
              ],
            data: { newOwner },
            insight: newOwner
              ? `Transfer ownership to ${newOwner}`
              : 'Renounce ownership',
            warnings: newOwner
              ? [WarningMessage.OWNERSHIP_TRANSFER]
              : [WarningMessage.OWNERSHIP_RENUNCIATION],
          };
        }

        case SealevelHypTokenInstruction.Init:
        case SealevelHypTokenInstruction.TransferRemote:
        default:
          return {
            instructionType:
              SealevelHypTokenInstructionName[
                discriminator as SealevelHypTokenInstruction
              ] ?? `Unknown (${discriminator})`,
            data: {
              routeName: metadata.routeName,
              symbol: metadata.symbol,
              rawData: instructionData.toString('hex'),
            },
            insight: `${metadata.symbol} ${SealevelHypTokenInstructionName[discriminator as SealevelHypTokenInstruction] ?? 'unknown'} instruction (${metadata.routeName})`,
            warnings: [],
          };
      }
    } catch (error) {
      return {
        instructionType: 'WarpRouteInstruction',
        data: {
          routeName: metadata.routeName,
          symbol: metadata.symbol,
          error: `Failed to deserialize: ${error}`,
          rawData: instructionData.toString('hex'),
        },
        insight: `${metadata.symbol} warp route instruction (parse error)`,
        warnings: [`Borsh deserialization failed: ${error}`],
      };
    }
  }

  /**
   * Check if instruction is for Mailbox program
   */
  private isMailboxInstruction(
    programId: PublicKey,
    corePrograms: { mailbox: PublicKey },
  ): boolean {
    return programId.equals(corePrograms.mailbox);
  }

  /**
   * Read and parse a Mailbox instruction using Borsh schemas
   */
  private readMailboxInstruction(
    instructionData: Buffer,
  ): Partial<ParsedInstruction> {
    if (instructionData.length < MAILBOX_DISCRIMINATOR_SIZE) {
      return {
        instructionType: InstructionType.UNKNOWN,
        data: { error: ErrorMessage.INSTRUCTION_TOO_SHORT },
        warnings: ['Mailbox instruction data too short'],
      };
    }

    // Read discriminator to determine instruction type (Borsh u8 enum)
    const discriminator = instructionData[0];

    try {
      switch (discriminator) {
        // Note: Parsing not implemented for the following Mailbox instructions:
        // - INIT (0): Init(Init)
        // - INBOX_PROCESS (1): InboxProcess(InboxProcess)
        // - INBOX_GET_RECIPIENT_ISM (3): InboxGetRecipientIsm(Pubkey)
        // - OUTBOX_DISPATCH (4): OutboxDispatch(OutboxDispatch)
        // - OUTBOX_GET_COUNT (5): OutboxGetCount
        // - OUTBOX_GET_LATEST_CHECKPOINT (6): OutboxGetLatestCheckpoint
        // - OUTBOX_GET_ROOT (7): OutboxGetRoot
        // - GET_OWNER (8): GetOwner
        // - CLAIM_PROTOCOL_FEES (10): ClaimProtocolFees
        // - SET_PROTOCOL_FEE_CONFIG (11): SetProtocolFeeConfig(ProtocolFee)
        case SealevelMailboxInstructionType.INBOX_SET_DEFAULT_ISM: {
          const wrapper = deserializeUnchecked(
            SealevelMailboxSetDefaultIsmInstructionSchema,
            SealevelInstructionWrapper,
            instructionData,
          );
          const instruction =
            wrapper.data as SealevelMailboxSetDefaultIsmInstruction;
          const ismAddress = instruction.newIsmPubkey.toBase58();

          return {
            instructionType: SealevelMailboxInstructionName[discriminator],
            data: {
              newDefaultIsm: ismAddress,
            },
            insight: `Set default ISM to ${ismAddress}`,
            warnings: [],
          };
        }

        case SealevelMailboxInstructionType.TRANSFER_OWNERSHIP: {
          const wrapper = deserializeUnchecked(
            SealevelMailboxTransferOwnershipInstructionSchema,
            SealevelInstructionWrapper,
            instructionData,
          );
          const instruction =
            wrapper.data as SealevelMailboxTransferOwnershipInstruction;

          if (instruction.newOwnerPubkey) {
            const newOwnerAddress = instruction.newOwnerPubkey.toBase58();
            return {
              instructionType: SealevelMailboxInstructionName[discriminator],
              data: {
                newOwner: newOwnerAddress,
              },
              insight: `Transfer ownership to ${newOwnerAddress}`,
              warnings: [WarningMessage.OWNERSHIP_TRANSFER],
            };
          }

          return {
            instructionType: SealevelMailboxInstructionName[discriminator],
            data: { newOwner: null },
            insight: 'Renounce ownership',
            warnings: [WarningMessage.OWNERSHIP_RENUNCIATION],
          };
        }

        default:
          return {
            instructionType: `Unknown (discriminator: ${discriminator})`,
            data: { rawData: instructionData.toString('hex') },
            warnings: [
              formatUnknownInstructionWarning('Mailbox', discriminator),
            ],
          };
      }
    } catch (error) {
      return {
        instructionType: InstructionType.UNKNOWN,
        data: {
          error: `Failed to deserialize: ${error}`,
          rawData: instructionData.toString('hex'),
        },
        warnings: [`Borsh deserialization failed: ${error}`],
      };
    }
  }

  /**
   * Read and parse a MultisigIsm instruction using Borsh schemas
   *
   * Note: MultisigIsm instructions MUST have an 8-byte program discriminator prefix
   * that must be handled before Borsh deserialization.
   */
  private readMultisigIsmInstruction(
    chain: ChainName,
    instructionData: Buffer,
  ): Partial<ParsedInstruction> {
    const minLength = HYPERLANE_PROGRAM_DISCRIMINATOR_SIZE + 1; // 8 bytes program discriminator + at least 1 byte for enum
    if (instructionData.length < minLength) {
      return {
        instructionType: InstructionType.UNKNOWN,
        data: { error: ErrorMessage.INSTRUCTION_TOO_SHORT },
        warnings: [ErrorMessage.INVALID_MULTISIG_ISM_DATA],
      };
    }

    // Skip 8-byte program discriminator, read enum discriminator
    const discriminator = instructionData[HYPERLANE_PROGRAM_DISCRIMINATOR_SIZE];

    // Prepare buffer for Borsh deserialization (skip program discriminator)
    const borshData = instructionData.subarray(
      HYPERLANE_PROGRAM_DISCRIMINATOR_SIZE,
    );

    try {
      switch (discriminator) {
        // Note: Parsing not implemented for the following MultisigIsm instructions:
        // - INIT (0): Initialize
        // - GET_OWNER (2): GetOwner
        case SealevelMultisigIsmInstructionType.SET_VALIDATORS_AND_THRESHOLD: {
          const wrapper = deserializeUnchecked(
            SealevelMultisigIsmSetValidatorsInstructionSchema,
            SealevelInstructionWrapper,
            borshData,
          );
          const instruction =
            wrapper.data as SealevelMultisigIsmSetValidatorsInstruction;

          const remoteChain = this.mpp.tryGetChainName(instruction.domain);
          const chainInfo = remoteChain
            ? `${remoteChain} (${instruction.domain})`
            : `${instruction.domain}`;

          const validatorCount = instruction.validators.length;
          const insight = `Set ${validatorCount} validator${validatorCount > 1 ? 's' : ''} with threshold ${instruction.threshold} for ${chainInfo}`;

          return {
            instructionType: SealevelMultisigIsmInstructionName[discriminator],
            data: {
              domain: instruction.domain,
              threshold: instruction.threshold,
              validatorCount,
              validators: instruction.validatorAddresses,
            },
            insight,
            warnings: [],
          };
        }

        case SealevelMultisigIsmInstructionType.TRANSFER_OWNERSHIP: {
          const wrapper = deserializeUnchecked(
            SealevelMultisigIsmTransferOwnershipInstructionSchema,
            SealevelInstructionWrapper,
            borshData,
          );
          const instruction =
            wrapper.data as SealevelMultisigIsmTransferOwnershipInstruction;

          if (instruction.newOwnerPubkey) {
            const newOwnerAddress = instruction.newOwnerPubkey.toBase58();
            return {
              instructionType:
                SealevelMultisigIsmInstructionName[discriminator],
              data: {
                newOwner: newOwnerAddress,
              },
              insight: `Transfer ownership to ${newOwnerAddress}`,
              warnings: [WarningMessage.OWNERSHIP_TRANSFER],
            };
          }

          return {
            instructionType: SealevelMultisigIsmInstructionName[discriminator],
            data: { newOwner: null },
            insight: 'Renounce ownership',
            warnings: [WarningMessage.OWNERSHIP_RENUNCIATION],
          };
        }

        default:
          return {
            instructionType: `Unknown (discriminator: ${discriminator})`,
            data: { rawData: instructionData.toString('hex') },
            warnings: [
              formatUnknownInstructionWarning('MultisigIsm', discriminator),
            ],
          };
      }
    } catch (error) {
      return {
        instructionType: InstructionType.UNKNOWN,
        data: {
          error: `Failed to deserialize: ${error}`,
          rawData: instructionData.toString('hex'),
        },
        warnings: [`Borsh deserialization failed: ${error}`],
      };
    }
  }

  /**
   * Fetch proposal data from chain
   */
  private async fetchProposalData(
    chain: ChainName,
    transactionIndex: number,
  ): Promise<{
    proposal: accounts.Proposal;
    proposalPda: PublicKey;
    multisigPda: PublicKey;
    programId: PublicKey;
  }> {
    const proposalData = await getSquadProposal(
      chain,
      this.mpp,
      transactionIndex,
    );
    if (!proposalData) {
      const error = `Proposal ${transactionIndex} not found on ${chain}`;
      this.errors.push({ chain, transactionIndex, error });
      throw new Error(error);
    }

    const { proposal, proposalPda } = proposalData;
    const { multisigPda, programId } = await getSquadAndProvider(
      chain,
      this.mpp,
    );

    return { proposal, proposalPda, multisigPda, programId };
  }

  /**
   * Fetch transaction account info
   */
  private async fetchTransactionAccount(
    chain: ChainName,
    transactionIndex: number,
    transactionPda: PublicKey,
  ): Promise<any> {
    const { svmProvider } = await getSquadAndProvider(chain, this.mpp);
    const accountInfo = await svmProvider.getAccountInfo(transactionPda);

    if (!accountInfo) {
      throw new Error(
        `Transaction account not found at ${transactionPda.toBase58()}`,
      );
    }

    rootLogger.debug(
      chalk.gray(`Transaction account size: ${accountInfo.data.length} bytes`),
    );

    // Validate account size is reasonable (max ~10KB for a Solana transaction)
    if (accountInfo.data.length > MAX_SOLANA_ACCOUNT_SIZE) {
      rootLogger.warn(
        chalk.yellow(
          `Transaction account is unusually large: ${accountInfo.data.length} bytes`,
        ),
      );
    }

    return accountInfo;
  }

  /**
   * Resolve address lookup table accounts to get all account keys
   * Appends lookup table addresses to the static account keys
   */
  private async resolveAddressLookupTables(
    chain: ChainName,
    vaultTransaction: accounts.VaultTransaction,
  ) {
    const { svmProvider } = await getSquadAndProvider(chain, this.mpp);
    const accountKeys = [...vaultTransaction.message.accountKeys];
    const writableLookups = new Set<number>();
    const lookups = vaultTransaction.message.addressTableLookups;

    if (!lookups || lookups.length === 0) {
      return { accountKeys, writableLookups };
    }

    for (const lookup of lookups) {
      try {
        // Fetch the address lookup table account
        const lookupTableAccount = await svmProvider.getAccountInfo(
          lookup.accountKey,
        );
        if (!lookupTableAccount) {
          rootLogger.warn(
            chalk.yellow(
              `Address lookup table ${lookup.accountKey.toBase58()} not found`,
            ),
          );
          continue;
        }

        // Parse the lookup table data to extract addresses
        // Lookup table format: Authority (32) + deactivation slot (8) + last extended slot (8) + last extended slot start index (1) + padding (7) = 56 bytes
        const data = lookupTableAccount.data;
        const LOOKUP_TABLE_META_SIZE = 56;
        const addresses: PublicKey[] = [];

        for (
          let i = LOOKUP_TABLE_META_SIZE;
          i < data.length;
          i += 32 // Each address is 32 bytes
        ) {
          const addressBytes = data.slice(i, i + 32);
          if (addressBytes.length === 32) {
            addresses.push(new PublicKey(addressBytes));
          }
        }

        // Add writable addresses first, then readonly (matching Solana's order)
        for (const idx of lookup.writableIndexes) {
          if (idx < addresses.length) {
            writableLookups.add(accountKeys.length);
            accountKeys.push(addresses[idx]);
          }
        }
        for (const idx of lookup.readonlyIndexes) {
          if (idx < addresses.length) {
            accountKeys.push(addresses[idx]);
          }
        }
      } catch (error) {
        rootLogger.warn(
          chalk.yellow(
            `Failed to resolve address lookup table ${lookup.accountKey.toBase58()}: ${error}`,
          ),
        );
      }
    }

    return { accountKeys, writableLookups };
  }

  /**
   * Parse instructions from a VaultTransaction
   */
  private async parseVaultInstructions(
    chain: ChainName,
    vaultTransaction: accounts.VaultTransaction,
  ): Promise<{ instructions: ParsedInstruction[]; warnings: string[] }> {
    const coreProgramIds = loadCoreProgramIds(this.environment, chain);
    const corePrograms = {
      mailbox: new PublicKey(coreProgramIds.mailbox),
      validatorAnnounce: new PublicKey(coreProgramIds.validator_announce),
      defaultIsm: new PublicKey(coreProgramIds.default_ism),
      igpProgramId: new PublicKey(coreProgramIds.igp_program_id),
    };

    let ismType: IsmType | undefined;
    let expectedUpdates:
      | ReturnType<typeof compositeDomainInstructions>
      | undefined;
    const parsedInstructions: ParsedInstruction[] = [];
    const warnings: string[] = [];

    // Resolve address lookup tables to get complete account keys
    const { accountKeys, writableLookups } =
      await this.resolveAddressLookupTables(chain, vaultTransaction);
    const computeBudgetProgramId = ComputeBudgetProgram.programId;

    // Parse all instructions, skipping compute budget setup instructions
    for (const [
      idx,
      instruction,
    ] of vaultTransaction.message.instructions.entries()) {
      try {
        // Validate programIdIndex
        if (
          instruction.programIdIndex >= accountKeys.length ||
          instruction.programIdIndex < 0
        ) {
          throw new Error(
            `Invalid programIdIndex: ${instruction.programIdIndex}. Account keys length: ${accountKeys.length}`,
          );
        }

        // Validate accountIndexes
        if (
          !instruction.accountIndexes ||
          instruction.accountIndexes.length > MAX_SOLANA_ACCOUNTS
        ) {
          throw new Error(
            `Invalid accountIndexes: length ${instruction.accountIndexes?.length ?? 'undefined'}`,
          );
        }

        const programId = accountKeys[instruction.programIdIndex];
        if (!programId) {
          throw new Error(
            `Program ID not found at index ${instruction.programIdIndex}`,
          );
        }

        // Skip compute budget instructions (setup, not program logic)
        if (programId.equals(computeBudgetProgramId)) {
          rootLogger.debug(
            chalk.gray(`Skipping compute budget instruction at index ${idx}`),
          );
          continue;
        }

        const instructionData = Buffer.from(instruction.data);

        // Map account indexes to account keys
        const accounts: PublicKey[] = [];
        for (let i = 0; i < instruction.accountIndexes.length; i++) {
          const accountIdx = instruction.accountIndexes[i];
          if (accountIdx < accountKeys.length) {
            const key = accountKeys[accountIdx];
            if (key) {
              accounts.push(key);
            }
          }
        }

        // Parse based on program type using if/return pattern
        let parsed: Partial<ParsedInstruction>;
        let programName: string;

        if (this.isMailboxInstruction(programId, corePrograms)) {
          programName = ProgramName.MAILBOX;
          parsed = this.readMailboxInstruction(instructionData);
          parsedInstructions.push({
            programId,
            programName,
            instructionType: parsed.instructionType || InstructionType.UNKNOWN,
            data: parsed.data || {},
            accounts,
            warnings: parsed.warnings || [],
            insight: parsed.insight,
          });
          warnings.push(...(parsed.warnings || []));
          continue;
        }

        if (programId.equals(corePrograms.defaultIsm)) {
          ismType ??= await getDefaultIsmType(
            this.mpp,
            chain,
            coreProgramIds.default_ism,
          );
          if (ismType === IsmType.COMPOSITE) {
            const { kind, args } =
              decodeCompositeIsmInstruction(instructionData);
            programName = ProgramName.COMPOSITE_ISM;
            const name = CompositeIsmInstructionKind[kind];
            let verified = false;
            if (
              kind === CompositeIsmInstructionKind.SetDomainIsm ||
              kind === CompositeIsmInstructionKind.RemoveDomainIsm
            ) {
              expectedUpdates ??= compositeDomainInstructions(
                await getCompositeUpdates(
                  this.mpp,
                  this.environment,
                  chain,
                  coreProgramIds.default_ism,
                ),
              );
              const match = expectedUpdates.findIndex(
                (ix) =>
                  ix.data.equals(instructionData) &&
                  ix.keys.length === instruction.accountIndexes.length &&
                  ix.keys.every(({ pubkey, isSigner, isWritable }, index) => {
                    const key = instruction.accountIndexes[index];
                    const { message } = vaultTransaction;
                    return (
                      accountKeys[key]?.equals(pubkey) &&
                      (!isSigner || utils.isSignerIndex(message, key)) &&
                      (!isWritable ||
                        utils.isStaticWritableIndex(message, key) ||
                        writableLookups.has(key))
                    );
                  }),
              );
              if (match !== -1) {
                expectedUpdates.splice(match, 1);
                verified = true;
              }
            }
            parsed = {
              instructionType: name,
              data: args,
              warnings: verified
                ? []
                : [`Unexpected composite ISM instruction: ${name}`],
            };
          } else {
            programName = ProgramName.MULTISIG_ISM;
            parsed = this.readMultisigIsmInstruction(chain, instructionData);
          }
          parsedInstructions.push({
            programId,
            programName,
            instructionType: parsed.instructionType || InstructionType.UNKNOWN,
            data: parsed.data || {},
            accounts,
            warnings: parsed.warnings || [],
            insight: parsed.insight,
          });
          warnings.push(...(parsed.warnings || []));
          continue;
        }

        if (programId.equals(SYSTEM_PROGRAM_ID)) {
          programName = ProgramName.SYSTEM_PROGRAM;
          parsedInstructions.push({
            programId,
            programName,
            instructionType: InstructionType.SYSTEM_CALL,
            data: {},
            accounts,
            warnings: [],
          });
          continue;
        }

        // Check if it's a known warp route program
        const warpRouteMetadata = this.isWarpRouteProgram(chain, programId);
        if (warpRouteMetadata) {
          programName = ProgramName.WARP_ROUTE;
          const parsed = this.readWarpRouteInstruction(
            chain,
            instructionData,
            warpRouteMetadata,
          );
          parsedInstructions.push({
            programId,
            programName,
            instructionType: parsed.instructionType || 'WarpRouteInstruction',
            data: {
              routeName: warpRouteMetadata.routeName,
              symbol: warpRouteMetadata.symbol,
              ...parsed.data,
            },
            accounts,
            warnings: parsed.warnings || [],
            insight: parsed.insight,
          });
          warnings.push(...(parsed.warnings || []));
          continue;
        }

        // Unknown program - add warning
        programName = ProgramName.UNKNOWN;
        const unknownWarnings = [
          formatUnknownProgramWarning(programId.toBase58()),
          'This instruction could not be verified!',
        ];
        parsedInstructions.push({
          programId,
          programName,
          instructionType: InstructionType.UNKNOWN,
          data: {
            programId: programId.toBase58(),
            rawData: instructionData.toString('hex'),
          },
          accounts,
          warnings: unknownWarnings,
        });
        warnings.push(...unknownWarnings);
      } catch (error) {
        const errorMsg = `Instruction ${idx}: ${error}`;
        rootLogger.error(chalk.red(`Failed to parse instruction: ${errorMsg}`));
        warnings.push(`Failed to parse instruction: ${errorMsg}`);

        // Create a placeholder parsed instruction for failed parsing
        parsedInstructions.push({
          programId: new PublicKey('11111111111111111111111111111111'),
          programName: ProgramName.UNKNOWN,
          instructionType: InstructionType.PARSE_FAILED,
          data: { error: String(error) },
          accounts: [],
          warnings: [`Failed to parse: ${error}`],
        });
      }
    }

    return { instructions: parsedInstructions, warnings };
  }

  /**
   * Read and format a ConfigTransaction
   */
  private async readConfigTransaction(
    chain: ChainName,
    proposalData: {
      proposal: accounts.Proposal;
      proposalPda: PublicKey;
      multisigPda: PublicKey;
    },
    accountInfo: any,
  ): Promise<SquadsTransaction> {
    rootLogger.info(
      chalk.gray(
        `${chain} proposal ${proposalData.proposal.transactionIndex}: ConfigTransaction (parsing multisig configuration changes)`,
      ),
    );

    const [configTx] = accounts.ConfigTransaction.fromAccountInfo(
      accountInfo,
      0,
    );

    const instructions: GovernTransaction[] = [];
    for (const action of configTx.actions) {
      const instruction = this.formatConfigAction(chain, action);
      if (instruction) {
        instructions.push(instruction);
      }
    }

    return {
      chain,
      proposalPda: proposalData.proposalPda.toBase58(),
      transactionIndex: Number(proposalData.proposal.transactionIndex),
      multisig: proposalData.multisigPda.toBase58(),
      instructions,
    };
  }

  /**
   * Read and format a VaultTransaction
   */
  private async readVaultTransaction(
    chain: ChainName,
    transactionIndex: number,
    proposalData: {
      proposal: accounts.Proposal;
      proposalPda: PublicKey;
      multisigPda: PublicKey;
    },
    transactionPda: PublicKey,
  ): Promise<SquadsTransaction> {
    const { svmProvider } = await getSquadAndProvider(chain, this.mpp);

    let vaultTransaction: accounts.VaultTransaction;
    try {
      vaultTransaction = await accounts.VaultTransaction.fromAccountAddress(
        // @ts-ignore - Connection type mismatch
        svmProvider,
        transactionPda,
      );
    } catch (error) {
      if (
        error instanceof RangeError &&
        error.message.includes('out of range')
      ) {
        const errorMsg = `VaultTransaction at ${transactionPda.toBase58()} has incompatible structure (likely different Squads V4 version). This chain may require Squads SDK update.`;
        rootLogger.warn(chalk.yellow(errorMsg));
        this.errors.push({ chain, transactionIndex, error: errorMsg });
        throw new Error(errorMsg);
      }

      const errorMsg = `Failed to fetch VaultTransaction at ${transactionPda.toBase58()}: ${error}`;
      rootLogger.error(chalk.red(errorMsg));
      this.errors.push({ chain, transactionIndex, error: errorMsg });
      throw new Error(errorMsg);
    }

    const { instructions: parsedInstructions, warnings } =
      await this.parseVaultInstructions(chain, vaultTransaction);

    if (warnings.length > 0) {
      this.errors.push({ chain, transactionIndex, warnings });
    }

    return {
      chain,
      proposalPda: proposalData.proposalPda.toBase58(),
      transactionIndex: Number(proposalData.proposal.transactionIndex),
      multisig: proposalData.multisigPda.toBase58(),
      instructions: await Promise.all(
        parsedInstructions.map((inst) => this.formatInstruction(chain, inst)),
      ),
    };
  }

  /**
   * Read and parse a Squads proposal
   *
   * @param chain - Chain name
   * @param transactionIndex - Proposal transaction index
   * @returns SquadsTransaction formatted for output
   */
  async read(
    chain: ChainName,
    transactionIndex: number,
  ): Promise<SquadsTransaction> {
    try {
      // Fetch proposal and related PDAs
      const proposalData = await this.fetchProposalData(
        chain,
        transactionIndex,
      );

      // Get transaction PDA
      const [transactionPda] = getTransactionPda({
        multisigPda: proposalData.multisigPda,
        index: BigInt(proposalData.proposal.transactionIndex.toString()),
        programId: proposalData.programId,
      });

      // Fetch transaction account
      const accountInfo = await this.fetchTransactionAccount(
        chain,
        transactionIndex,
        transactionPda,
      );

      // Check transaction type and delegate to appropriate handler
      if (isConfigTransaction(accountInfo.data)) {
        return this.readConfigTransaction(chain, proposalData, accountInfo);
      }

      // Warn if unknown transaction type
      if (!isVaultTransaction(accountInfo.data)) {
        const discriminator = accountInfo.data.slice(
          0,
          SQUADS_ACCOUNT_DISCRIMINATOR_SIZE,
        );
        rootLogger.warn(
          chalk.yellow(
            `Unknown transaction discriminator: ${discriminator.toString()}. Expected VaultTransaction or ConfigTransaction`,
          ),
        );
      }

      // Handle as VaultTransaction
      return this.readVaultTransaction(
        chain,
        transactionIndex,
        proposalData,
        transactionPda,
      );
    } catch (error) {
      this.errors.push({ chain, transactionIndex, error: String(error) });
      throw error;
    }
  }

  /**
   * Load multisig config for a chain
   */
  private loadMultisigConfig(chain: ChainName): SvmMultisigConfigMap | null {
    if (this.multisigConfigs.has(chain)) {
      return this.multisigConfigs.get(chain)!;
    }

    try {
      const configPath = ismConfigPath(
        this.environment,
        chain,
        SvmIsmType.Multisig,
      );
      if (!fs.existsSync(configPath)) {
        rootLogger.warn(
          chalk.yellow(`No multisig config found at ${configPath}`),
        );
        return null;
      }

      const config = JSON.parse(
        fs.readFileSync(configPath, 'utf-8'),
      ) as SvmMultisigConfigMap;
      this.multisigConfigs.set(chain, config);
      return config;
    } catch (error) {
      rootLogger.warn(
        chalk.yellow(`Failed to load multisig config for ${chain}: ${error}`),
      );
      return null;
    }
  }

  /**
   * Verify if the parsed configuration matches the expected config
   */
  private verifyConfiguration(
    originChain: ChainName,
    remoteDomain: number,
    threshold: number,
    validators: string[],
  ): { matches: boolean; issues: string[] } {
    const issues: string[] = [];
    const remoteChain = this.mpp.tryGetChainName(remoteDomain);

    if (!remoteChain) {
      issues.push(`Unknown domain ${remoteDomain}`);
      return { matches: false, issues };
    }

    const config = this.loadMultisigConfig(originChain);
    if (!config) {
      issues.push(`No expected config found for ${originChain}`);
      return { matches: false, issues };
    }

    const expectedConfig = config[remoteChain];
    if (!expectedConfig) {
      issues.push(
        `No expected config for route ${originChain} -> ${remoteChain}`,
      );
      return { matches: false, issues };
    }

    // Check threshold
    if (expectedConfig.threshold !== threshold) {
      issues.push(
        `Threshold mismatch: expected ${expectedConfig.threshold}, got ${threshold}`,
      );
    }

    // Check validator count
    if (expectedConfig.validators.length !== validators.length) {
      issues.push(
        `Validator count mismatch: expected ${expectedConfig.validators.length}, got ${validators.length}`,
      );
    }

    // Check validators match (normalize to lowercase for comparison)
    const expectedValidatorsSet = new Set(
      expectedConfig.validators.map((v) => v.toLowerCase()),
    );
    const actualValidatorsSet = new Set(validators.map((v) => v.toLowerCase()));

    const missingValidators = expectedConfig.validators.filter(
      (v) => !actualValidatorsSet.has(v.toLowerCase()),
    );
    const unexpectedValidators = validators.filter(
      (v) => !expectedValidatorsSet.has(v.toLowerCase()),
    );

    if (missingValidators.length > 0) {
      issues.push(`Missing validators: ${missingValidators.join(', ')}`);
    }

    if (unexpectedValidators.length > 0) {
      issues.push(`Unexpected validators: ${unexpectedValidators.join(', ')}`);
    }

    return { matches: issues.length === 0, issues };
  }

  /**
   * Verify the default ISM being set matches expected per-domain config.
   * Verify the configured program ID, then compare the on-chain ISM to its type-specific config.
   */
  private async verifyDefaultIsm(
    chain: ChainName,
    ismAddress: string,
  ): Promise<{ insight: string; issues: string[] } | null> {
    const { default_ism } = loadCoreProgramIds(this.environment, chain);
    if (ismAddress !== default_ism) {
      return {
        insight: `Unexpected default ISM ${ismAddress} on ${chain}`,
        issues: [`Expected ${default_ism}, got ${ismAddress}`],
      };
    }
    const type = await getDefaultIsmType(this.mpp, chain, ismAddress);
    if (type === IsmType.COMPOSITE) {
      const changes = await getCompositeUpdates(
        this.mpp,
        this.environment,
        chain,
        ismAddress,
      );
      const issues = changes.map(
        (tx) => tx.annotation ?? 'Unexpected composite ISM configuration',
      );
      return {
        insight: issues.length
          ? `Composite ISM ${ismAddress} differs from the expected configuration`
          : `Composite ISM ${ismAddress} matches expected configuration and Squads authorities`,
        issues,
      };
    }
    const expectedConfig = this.loadMultisigConfig(chain);
    if (!expectedConfig) {
      return {
        insight: `Set default ISM to ${ismAddress} ❌ could not verify: missing expected config for ${chain}`,
        issues: [`Missing expected ISM config for ${chain}`],
      };
    }

    const connection = this.mpp.getSolanaWeb3Provider(chain);
    const ismProgramId = new PublicKey(ismAddress);
    const issues: string[] = [];

    for (const [remoteChainName, expected] of Object.entries(expectedConfig)) {
      const remoteDomain = getDomainId(remoteChainName);

      const onChainState = await fetchMultisigIsmState(
        connection,
        ismProgramId,
        remoteDomain,
      );

      const actual = onChainState
        ? {
            type: expected.type,
            validators: onChainState.validators,
            threshold: onChainState.threshold,
          }
        : undefined;

      if (!diffMultisigIsmConfigs(expected, actual)) {
        const actualDesc = actual
          ? `threshold=${actual.threshold}, validators=${actual.validators.length}`
          : 'not configured';
        issues.push(
          `${remoteChainName}: expected threshold=${expected.threshold}, validators=${expected.validators.length}; got ${actualDesc}`,
        );
      }
    }

    if (issues.length === 0) {
      return {
        insight: `Set default ISM to ${ismAddress} ✅ matches expected config (${Object.keys(expectedConfig).length} domains verified)`,
        issues: [],
      };
    }

    rootLogger.error(
      chalk.bold.red(
        `Mismatch of default ISM config for ${chain}: ${issues.length} domain(s) differ`,
      ),
    );
    return {
      insight: `Set default ISM to ${ismAddress} ❌ fatal mismatch of ISM config (${issues.length} domain mismatches)`,
      issues,
    };
  }

  /**
   * Format a ConfigAction as a GovernTransaction for display
   */
  private formatConfigAction(
    chain: ChainName,
    action: types.ConfigAction,
  ): GovernTransaction | null {
    let type: string;
    let args: Record<string, any>;
    let insight: string;

    if (types.isConfigActionAddMember(action)) {
      const member = action.newMember.key.toBase58();
      const permissionsMask = action.newMember.permissions.mask;
      const permissionsStr = decodePermissions(permissionsMask);

      type = SquadsInstructionName[SquadsInstructionType.ADD_MEMBER];
      args = {
        member: member,
        permissions: {
          mask: permissionsMask,
          decoded: permissionsStr,
        },
      };
      insight = `Add member ${member} with ${permissionsStr} permissions`;
    } else if (types.isConfigActionRemoveMember(action)) {
      const member = action.oldMember.toBase58();
      type = SquadsInstructionName[SquadsInstructionType.REMOVE_MEMBER];
      args = {
        member: member,
      };
      insight = `Remove member ${member}`;
    } else if (types.isConfigActionChangeThreshold(action)) {
      type = SquadsInstructionName[SquadsInstructionType.CHANGE_THRESHOLD];
      args = {
        threshold: action.newThreshold,
      };
      insight = `Change threshold to ${action.newThreshold}`;
    } else if (types.isConfigActionSetTimeLock(action)) {
      type = 'SetTimeLock';
      args = {
        timeLock: action.newTimeLock,
      };
      insight = `Set time lock to ${action.newTimeLock}s`;
    } else if (types.isConfigActionAddSpendingLimit(action)) {
      type = 'AddSpendingLimit';
      args = {
        vaultIndex: action.vaultIndex,
        mint: action.mint.toBase58(),
        amount: action.amount.toString(),
        members: action.members.map((m) => m.toBase58()),
        destinations: action.destinations.map((d) => d.toBase58()),
      };
      insight = `Add spending limit for vault ${action.vaultIndex}`;
    } else if (types.isConfigActionRemoveSpendingLimit(action)) {
      type = 'RemoveSpendingLimit';
      args = {
        spendingLimit: action.spendingLimit.toBase58(),
      };
      insight = `Remove spending limit ${action.spendingLimit.toBase58()}`;
    } else {
      // Unknown action type
      return null;
    }

    return {
      chain,
      to: 'Squads Multisig Configuration',
      type,
      args,
      insight,
    };
  }

  /**
   * Format a single instruction as a GovernTransaction
   */
  private async formatInstruction(
    chain: ChainName,
    inst: ParsedInstruction,
  ): Promise<GovernTransaction> {
    const to = `${inst.programName} (${inst.programId.toBase58()})`;
    const insight = inst.insight || `${inst.instructionType} instruction`;

    // Base transaction
    const tx: GovernTransaction = {
      chain,
      to,
      type: inst.instructionType,
      insight,
    };

    if (inst.programName === ProgramName.COMPOSITE_ISM) {
      tx.args = inst.data;
      return tx;
    }

    // Add args for important instructions
    switch (inst.instructionType) {
      case SealevelMultisigIsmInstructionName[
        SealevelMultisigIsmInstructionType.SET_VALIDATORS_AND_THRESHOLD
      ]: {
        // Get remote chain for aliases
        const remoteChain = this.mpp.tryGetChainName(inst.data.domain);

        // Format validators with aliases for display
        const validatorsWithAliases = remoteChain
          ? formatValidatorsWithAliases(remoteChain, inst.data.validators)
          : inst.data.validators;

        tx.args = {
          domain: inst.data.domain,
          threshold: inst.data.threshold,
          validators: validatorsWithAliases, // Display with aliases
        };

        // Verify configuration matches expected values (using plain validators)
        const verification = this.verifyConfiguration(
          chain,
          inst.data.domain,
          inst.data.threshold,
          inst.data.validators, // Use plain validators for verification
        );

        const chainInfo = remoteChain
          ? `${remoteChain} (${inst.data.domain})`
          : `${inst.data.domain}`;

        if (verification.matches) {
          tx.insight = `✅ matches expected config for ${chainInfo}`;
        } else {
          tx.insight = `❌ fatal mismatch: ${verification.issues.join(', ')}`;
          // Add warning
          if (!inst.warnings) {
            inst.warnings = [];
          }
          inst.warnings.push(
            `Configuration mismatch for ${chainInfo}: ${verification.issues.join(', ')}`,
          );
        }
        break;
      }

      case SealevelMailboxInstructionName[
        SealevelMailboxInstructionType.INBOX_SET_DEFAULT_ISM
      ]: {
        tx.args = {
          module: inst.data.newDefaultIsm,
        };

        // Verify the ISM being set matches expected config
        const ismVerification = await this.verifyDefaultIsm(
          chain,
          inst.data.newDefaultIsm,
        );
        if (ismVerification) {
          tx.insight = ismVerification.insight;
          if (ismVerification.issues.length > 0) {
            this.errors.push({
              chain,
              module: inst.data.newDefaultIsm,
              info: 'Incorrect default ISM being set',
              issues: ismVerification.issues,
            });
          }
        }
        break;
      }

      case SealevelMailboxInstructionName[
        SealevelMailboxInstructionType.TRANSFER_OWNERSHIP
      ]:
      // falls through
      case SealevelMultisigIsmInstructionName[
        SealevelMultisigIsmInstructionType.TRANSFER_OWNERSHIP
      ]: {
        tx.args = {
          newOwner: inst.data.newOwner || null,
        };
        break;
      }

      case SquadsInstructionName[SquadsInstructionType.ADD_MEMBER]: {
        // Decode permissions bitmask into human-readable string
        const permissionsStr = decodePermissions(inst.data.permissions.mask);

        tx.args = {
          member: inst.data.newMember,
          permissions: {
            mask: inst.data.permissions.mask,
            decoded: permissionsStr,
          },
        };

        // Update insight to include decoded permissions
        tx.insight = `${inst.insight} with ${permissionsStr} permissions`;
        break;
      }

      case SquadsInstructionName[SquadsInstructionType.REMOVE_MEMBER]: {
        tx.args = {
          member: inst.data.memberToRemove,
        };
        break;
      }

      case SquadsInstructionName[SquadsInstructionType.CHANGE_THRESHOLD]: {
        tx.args = {
          newThreshold: inst.data.newThreshold,
        };
        break;
      }

      // Warp Route instructions
      case SealevelHypTokenInstructionName[
        SealevelHypTokenInstruction.EnrollRemoteRouter
      ]: {
        const chainName = inst.data.chainName || `domain ${inst.data.domain}`;
        tx.args = {
          [chainName]: inst.data.router || 'unenrolled',
        };
        break;
      }

      case SealevelHypTokenInstructionName[
        SealevelHypTokenInstruction.EnrollRemoteRouters
      ]: {
        // Build a map of chainName -> router address
        const routers: Record<string, string> = {};
        if (inst.data.routers && Array.isArray(inst.data.routers)) {
          for (const r of inst.data.routers) {
            const key = r.chainName || `domain ${r.domain}`;
            routers[key] = r.router || 'unenrolled';
          }
        }
        tx.args = routers;
        break;
      }

      case SealevelHypTokenInstructionName[
        SealevelHypTokenInstruction.SetDestinationGasConfigs
      ]: {
        // Build a map of chainName -> gas value
        const gasConfigs: Record<string, string> = {};
        if (inst.data.configs && Array.isArray(inst.data.configs)) {
          for (const c of inst.data.configs) {
            const key = c.chainName || `domain ${c.domain}`;
            gasConfigs[key] = c.gas?.toString() ?? 'unset';
          }
        }
        tx.args = gasConfigs;
        break;
      }

      case SealevelHypTokenInstructionName[
        SealevelHypTokenInstruction.SetInterchainSecurityModule
      ]: {
        tx.args = {
          ism: inst.data.ism || null,
        };
        break;
      }

      case SealevelHypTokenInstructionName[
        SealevelHypTokenInstruction.SetInterchainGasPaymaster
      ]: {
        tx.args = inst.data.igp || { igp: null };
        break;
      }

      case SealevelHypTokenInstructionName[
        SealevelHypTokenInstruction.TransferOwnership
      ]: {
        tx.args = {
          newOwner: inst.data.newOwner || null,
        };
        break;
      }
    }

    return tx;
  }
}
