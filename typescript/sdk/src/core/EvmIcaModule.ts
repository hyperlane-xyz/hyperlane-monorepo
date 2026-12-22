import { ethers } from 'ethers';

import {
  IERC20__factory,
  InterchainAccountRouter__factory,
} from '@hyperlane-xyz/core';
import {
  Address,
  Domain,
  EvmChainId,
  ProtocolType,
  addressToBytes32,
  bytes32ToAddress,
  difference,
  rootLogger,
} from '@hyperlane-xyz/utils';

import { serializeContracts } from '../contracts/contracts.js';
import { HyperlaneAddresses } from '../contracts/types.js';
import { ContractVerifier } from '../deploy/verify/ContractVerifier.js';
import { EvmIcaRouterReader } from '../ica/EvmIcaReader.js';
import type {
  DerivedIcaRouterConfig,
  FeeTokenApproval,
  IcaRouterConfig as InterchainAccountConfig,
} from '../ica/types.js';
import { InterchainAccountDeployer } from '../middleware/account/InterchainAccountDeployer.js';
import { InterchainAccountFactories } from '../middleware/account/contracts.js';
import { MultiProvider } from '../providers/MultiProvider.js';
import { EV5TransactionWithMetadata } from '../providers/ProviderType.js';
import { ChainName, ChainNameOrId } from '../types.js';

import {
  HyperlaneModule,
  HyperlaneModuleParams,
} from './AbstractHyperlaneModule.js';

export class EvmIcaModule extends HyperlaneModule<
  ProtocolType.Ethereum,
  InterchainAccountConfig,
  HyperlaneAddresses<InterchainAccountFactories>
> {
  protected logger = rootLogger.child({ module: 'EvmIcaModule' });
  protected icaRouterReader: EvmIcaRouterReader;
  public readonly chainName: ChainName;
  public readonly domainId: Domain;
  public readonly chainId: EvmChainId;

  constructor(
    protected readonly multiProvider: MultiProvider,
    args: HyperlaneModuleParams<
      InterchainAccountConfig,
      HyperlaneAddresses<InterchainAccountFactories>
    >,
  ) {
    super(args);
    this.icaRouterReader = new EvmIcaRouterReader(
      multiProvider,
      this.args.chain,
    );
    this.chainName = multiProvider.getChainName(args.chain);
    this.domainId = multiProvider.getDomainId(args.chain);
    this.chainId = multiProvider.getEvmChainId(args.chain);
  }

  public async read(): Promise<DerivedIcaRouterConfig> {
    return this.icaRouterReader.deriveConfig(
      this.args.addresses.interchainAccountRouter,
    );
  }

  public async update(
    expectedConfig: InterchainAccountConfig,
  ): Promise<EV5TransactionWithMetadata[]> {
    const actualConfig = await this.read();

    const transactions: EV5TransactionWithMetadata[] = [
      ...(await this.updateRemoteRoutersEnrollment(
        actualConfig.remoteRouters,
        expectedConfig.remoteRouters,
        actualConfig.owner,
      )),
      ...(await this.getFeeTokenApprovalTxs(
        expectedConfig.feeTokenApprovals,
        actualConfig.owner,
      )),
    ];

    return transactions;
  }

  private async updateRemoteRoutersEnrollment(
    actualConfig: DerivedIcaRouterConfig['remoteRouters'],
    expectedConfig: InterchainAccountConfig['remoteRouters'] = {},
    routerOwner: Address,
  ): Promise<EV5TransactionWithMetadata[]> {
    const transactions: EV5TransactionWithMetadata[] = [
      ...(await this.getEnrollRemoteRoutersTxs(
        actualConfig,
        expectedConfig,
        routerOwner,
      )),
      ...(await this.getUnenrollRemoteRoutersTxs(
        actualConfig,
        expectedConfig,
        routerOwner,
      )),
    ];

    return transactions;
  }

  /**
   * Generates transactions to approve fee tokens for hooks.
   * Only generates transactions for approvals that are not already set to max.
   */
  private async getFeeTokenApprovalTxs(
    feeTokenApprovals: FeeTokenApproval[] = [],
    routerOwner: Address,
  ): Promise<EV5TransactionWithMetadata[]> {
    if (feeTokenApprovals.length === 0) {
      return [];
    }

    const transactions: EV5TransactionWithMetadata[] = [];
    const routerAddress = this.args.addresses.interchainAccountRouter;
    const provider = this.multiProvider.getProvider(this.args.chain);

    for (const approval of feeTokenApprovals) {
      // Check if approval is already set to max
      const token = IERC20__factory.connect(approval.feeToken, provider);
      const currentAllowance = await token.allowance(
        routerAddress,
        approval.hook,
      );

      if (
        currentAllowance.toBigInt() !== ethers.constants.MaxUint256.toBigInt()
      ) {
        this.logger.debug(
          `Generating approval tx for fee token ${approval.feeToken} to hook ${approval.hook}`,
        );
        transactions.push({
          chain: this.chainName,
          sender: routerOwner,
          annotation: `Approving hook ${approval.hook} to spend fee token ${approval.feeToken} on behalf of ICA router ${routerAddress}`,
          transaction: {
            chainId: this.chainId,
            to: routerAddress,
            data: InterchainAccountRouter__factory.createInterface().encodeFunctionData(
              'approveFeeTokenForHook',
              [approval.feeToken, approval.hook],
            ),
          },
        });
      }
    }

    return transactions;
  }

  private async getEnrollRemoteRoutersTxs(
    actualConfig: Readonly<DerivedIcaRouterConfig['remoteRouters']>,
    expectedConfig: Readonly<InterchainAccountConfig['remoteRouters']> = {},
    routerOwner: Address,
  ): Promise<EV5TransactionWithMetadata[]> {
    if (!actualConfig) {
      return [];
    }

    const transactions: EV5TransactionWithMetadata[] = [];

    const routesToEnroll = Array.from(
      difference(
        new Set(Object.keys(expectedConfig)),
        new Set(Object.keys(actualConfig)),
      ),
    );

    if (routesToEnroll.length === 0) {
      return transactions;
    }

    const domainsToEnroll: string[] = [];
    const remoteDomainIca: string[] = [];
    const remoteIsm: string[] = [];

    for (const domainId of routesToEnroll) {
      domainsToEnroll.push(domainId);
      remoteDomainIca.push(addressToBytes32(expectedConfig[domainId].address));
      remoteIsm.push(ethers.utils.hexZeroPad('0x', 32));
    }

    const remoteTransactions: EV5TransactionWithMetadata[] =
      domainsToEnroll.map((domainId) => ({
        chain: this.multiProvider.getChainName(domainId),
        sender: undefined,
        annotation: `Enrolling InterchainAccountRouter on domain ${this.domainId} on InterchainAccountRouter at ${expectedConfig[domainId].address} on domain ${domainId}`,
        transaction: {
          chainId: this.multiProvider.getEvmChainId(domainId),
          to: expectedConfig[domainId].address,
          data: InterchainAccountRouter__factory.createInterface().encodeFunctionData(
            'enrollRemoteRouter(uint32,bytes32)',
            [
              this.domainId,
              addressToBytes32(this.args.addresses.interchainAccountRouter),
            ],
          ),
        },
      }));

    transactions.push({
      chain: this.chainName,
      sender: routerOwner,
      annotation: `Enrolling remote InterchainAccountRouters on domain ${this.domainId}`,
      transaction: {
        chainId: this.chainId,
        to: this.args.addresses.interchainAccountRouter,
        data: InterchainAccountRouter__factory.createInterface().encodeFunctionData(
          'enrollRemoteRouterAndIsms(uint32[],bytes32[],bytes32[])',
          [domainsToEnroll, remoteDomainIca, remoteIsm],
        ),
      },
    });

    transactions.push(...remoteTransactions);

    return transactions;
  }

  private async getUnenrollRemoteRoutersTxs(
    actualConfig: Readonly<DerivedIcaRouterConfig['remoteRouters']>,
    expectedConfig: Readonly<InterchainAccountConfig['remoteRouters']> = {},
    routerOwner: Address,
  ): Promise<EV5TransactionWithMetadata[]> {
    if (!actualConfig) {
      return [];
    }

    const transactions: EV5TransactionWithMetadata[] = [];

    const routesToUnenroll = Array.from(
      difference(
        new Set(Object.keys(actualConfig)),
        new Set(Object.keys(expectedConfig)),
      ),
    );

    if (routesToUnenroll.length === 0) {
      return transactions;
    }

    transactions.push({
      chain: this.chainName,
      sender: routerOwner,
      annotation: `Unenrolling remote InterchainAccountRouters from chain ${this.domainId}`,
      transaction: {
        chainId: this.chainId,
        to: this.args.addresses.interchainAccountRouter,
        data: InterchainAccountRouter__factory.createInterface().encodeFunctionData(
          'unenrollRemoteRouters(uint32[])',
          [routesToUnenroll],
        ),
      },
    });

    const remoteTransactions: EV5TransactionWithMetadata[] =
      routesToUnenroll.map((domainId) => ({
        chain: this.multiProvider.getChainName(domainId),
        sender: undefined,
        annotation: `Removing InterchainAccountRouter on domain ${this.domainId} from InterchainAccountRouter at ${actualConfig[domainId].address} on domain ${domainId}`,
        transaction: {
          chainId: this.multiProvider.getEvmChainId(domainId),
          to: bytes32ToAddress(actualConfig[domainId].address),
          data: InterchainAccountRouter__factory.createInterface().encodeFunctionData(
            'unenrollRemoteRouter(uint32)',
            [this.domainId],
          ),
        },
      }));

    transactions.push(...remoteTransactions);

    return transactions;
  }

  /**
   * Creates a new EvmIcaModule instance by deploying an ICA with an ICA ISM.
   *
   * @param chain - The chain on which to deploy the ICA.
   * @param config - The configuration for the ICA.
   * @param multiProvider - The MultiProvider instance to use for deployment.
   * @returns {Promise<EvmIcaModule>} - A new EvmIcaModule instance.
   */
  public static async create({
    chain,
    config,
    multiProvider,
    contractVerifier,
  }: {
    chain: ChainNameOrId;
    config: InterchainAccountConfig;
    multiProvider: MultiProvider;
    contractVerifier?: ContractVerifier;
  }): Promise<EvmIcaModule> {
    const interchainAccountDeployer = new InterchainAccountDeployer(
      multiProvider,
      contractVerifier,
    );
    const deployedContracts = await interchainAccountDeployer.deployContracts(
      multiProvider.getChainName(chain),
      config,
    );

    return new EvmIcaModule(multiProvider, {
      addresses: serializeContracts(deployedContracts),
      chain,
      config,
    });
  }
}
