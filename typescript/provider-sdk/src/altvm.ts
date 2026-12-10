import type { ChainMetadataForAltVM } from './chain.js';
import { MinimumRequiredGasByAction } from './mingas.js';
import type { ProtocolType } from './protocolType.js';
import type { WarpArtifactConfig } from './warp.js';

// ### QUERY BASE ###
export type ReqGetBalance = { address: string; denom?: string };

export type ReqGetTotalSupply = { denom?: string };

export type ReqEstimateTransactionFee<T> = {
  transaction: T;
  estimatedGasPrice?: string;
  senderAddress?: string;
  senderPubKey?: string;
};
export type ResEstimateTransactionFee = {
  gasUnits: bigint;
  gasPrice: number;
  fee: bigint;
};

export type ProxyAdmin = {
  owner: string;
  address: string;
};

// ### QUERY CORE ###

export type ReqGetMailbox = { mailboxAddress: string };
export type ResGetMailbox = {
  address: string;
  owner: string;
  localDomain: number;
  defaultIsm: string;
  defaultHook: string;
  requiredHook: string;
  nonce: number;
  proxyAdmin?: {
    owner: string;
    address: string;
  };
};

export type ReqIsMessageDelivered = {
  mailboxAddress: string;
  messageId: string;
};

export enum IsmType {
  CUSTOM = 'custom',
  OP_STACK = 'opStackIsm',
  ROUTING = 'domainRoutingIsm',
  FALLBACK_ROUTING = 'defaultFallbackRoutingIsm',
  AMOUNT_ROUTING = 'amountRoutingIsm',
  INTERCHAIN_ACCOUNT_ROUTING = 'interchainAccountRouting',
  AGGREGATION = 'staticAggregationIsm',
  STORAGE_AGGREGATION = 'storageAggregationIsm',
  MERKLE_ROOT_MULTISIG = 'merkleRootMultisigIsm',
  MESSAGE_ID_MULTISIG = 'messageIdMultisigIsm',
  STORAGE_MERKLE_ROOT_MULTISIG = 'storageMerkleRootMultisigIsm',
  STORAGE_MESSAGE_ID_MULTISIG = 'storageMessageIdMultisigIsm',
  TEST_ISM = 'testIsm',
  PAUSABLE = 'pausableIsm',
  TRUSTED_RELAYER = 'trustedRelayerIsm',
  ARB_L2_TO_L1 = 'arbL2ToL1Ism',
  WEIGHTED_MERKLE_ROOT_MULTISIG = 'weightedMerkleRootMultisigIsm',
  WEIGHTED_MESSAGE_ID_MULTISIG = 'weightedMessageIdMultisigIsm',
  CCIP = 'ccipIsm',
  OFFCHAIN_LOOKUP = 'offchainLookupIsm',
  COMPOSITE = 'compositeIsm',
  ROUTING_MESSAGE_ID_MULTISIG = 'routingMessageIdMultisigIsm',
}

export enum HookType {
  CUSTOM = 'custom',
  MERKLE_TREE = 'merkleTreeHook',
  INTERCHAIN_GAS_PAYMASTER = 'interchainGasPaymaster',
  AGGREGATION = 'aggregationHook',
  PROTOCOL_FEE = 'protocolFee',
  OP_STACK = 'opStackHook',
  ROUTING = 'domainRoutingHook',
  FALLBACK_ROUTING = 'fallbackRoutingHook',
  AMOUNT_ROUTING = 'amountRoutingHook',
  PAUSABLE = 'pausableHook',
  ARB_L2_TO_L1 = 'arbL2ToL1Hook',
  MAILBOX_DEFAULT = 'defaultHook',
  CCIP = 'ccipHook',
}

// ### QUERY WARP ###

export enum TokenType {
  synthetic = 'synthetic',
  syntheticRebase = 'syntheticRebase',
  syntheticUri = 'syntheticUri',
  collateral = 'collateral',
  collateralVault = 'collateralVault',
  collateralVaultRebase = 'collateralVaultRebase',
  XERC20 = 'xERC20',
  XERC20Lockbox = 'xERC20Lockbox',
  collateralFiat = 'collateralFiat',
  collateralUri = 'collateralUri',
  collateralCctp = 'collateralCctp',
  native = 'native',
  nativeOpL2 = 'nativeOpL2',
  nativeOpL1 = 'nativeOpL1',
  nativeScaled = 'nativeScaled',
}

export type ReqGetToken = { tokenAddress: string };
export type ResGetToken = {
  address: string;
  owner: string;
  tokenType: TokenType;
  mailboxAddress: string;
  ismAddress: string;
  hookAddress: string;
  denom: string;
  name: string;
  symbol: string;
  decimals: number;
  proxyAdmin?: ProxyAdmin;
};

export type ReqGetRemoteRouters = { tokenAddress: string };
export type ResGetRemoteRouters = {
  address: string;
  remoteRouters: {
    receiverDomainId: number;
    receiverAddress: string;
    gas: string;
  }[];
};

export type ReqGetBridgedSupply = { tokenAddress: string };

export type ReqQuoteRemoteTransfer = {
  tokenAddress: string;
  destinationDomainId: number;
  recipient?: string;
  amount?: string;
  customHookAddress?: string;
  customHookMetadata?: string;
};
export type ResQuoteRemoteTransfer = { denom: string; amount: bigint };

export type ReqTransfer = {
  signer: string;
  recipient: string;
  denom?: string;
  amount: string;
};

export type ReqRemoteTransfer = {
  signer: string;
  tokenAddress: string;
  destinationDomainId: number;
  recipient: string;
  amount: string;
  gasLimit: string;
  maxFee: { denom: string; amount: string };
  customHookAddress?: string;
  customHookMetadata?: string;
};
export type ResRemoteTransfer = {
  tokenAddress: string;
};

export interface IProvider<T = any> {
  // ### QUERY BASE ###

  isHealthy(): Promise<boolean>;

  getRpcUrls(): string[];

  getHeight(): Promise<number>;

  getBalance(req: ReqGetBalance): Promise<bigint>;

  getTotalSupply(req: ReqGetTotalSupply): Promise<bigint>;

  estimateTransactionFee(
    req: ReqEstimateTransactionFee<T>,
  ): Promise<ResEstimateTransactionFee>;

  // ### QUERY CORE ###

  isMessageDelivered(req: ReqIsMessageDelivered): Promise<boolean>;

  // ### QUERY WARP ###

  getToken(req: ReqGetToken): Promise<ResGetToken>;

  getRemoteRouters(req: ReqGetRemoteRouters): Promise<ResGetRemoteRouters>;

  getBridgedSupply(req: ReqGetBridgedSupply): Promise<bigint>;

  quoteRemoteTransfer(
    req: ReqQuoteRemoteTransfer,
  ): Promise<ResQuoteRemoteTransfer>;

  /**
   * Returns the minimum native-token amount (in the chain's native denom)
   * needed to deploy ONE chain's portion of a warp route given its config.
   * Composes the base router deploy cost with additive deltas for detected
   * features (fee program, cross-collateral extras, custom ISM / hook / IGP
   * deploy) and, for gas-metered protocols, multiplies gas units by the
   * chain's gas price.
   */
  getMinGasForWarpDeploy(warpConfig: WarpArtifactConfig): Promise<bigint>;
}

export interface ISigner<T, R> extends IProvider<T> {
  /**
   * Returns a provider that reads through the same connection this signer
   * submits transactions through.
   */
  getProvider(): IProvider<T>;

  getSignerAddress(): string;

  supportsTransactionBatching(): boolean;

  transactionToPrintableJson(transaction: T): Promise<object>;

  sendAndConfirmTransaction(transaction: T): Promise<R>;

  sendAndConfirmBatchTransactions(transactions: T[]): Promise<R>;
}

/**
 * An {@link ISigner} that impersonates an account against a fork (it does not
 * hold the impersonated key and relies on the fork's disabled signature
 * verification). The `impersonatesAccount` marker makes this a nominal subtype,
 * so a submitter that requires impersonation cannot be handed an ordinary live
 * signer.
 */
export interface IImpersonatingSigner<T, R> extends ISigner<T, R> {
  readonly impersonatesAccount: true;
}

export interface IProviderConnect {
  connect(
    _metadata: ChainMetadataForAltVM,
    _extraParams?: Record<string, any>,
  ): Promise<IProvider>;
}

export interface ISignerConnect<T, R> {
  connectWithSigner(
    _metadata: ChainMetadataForAltVM,
    _privateKey: string,
    _extraParams?: Record<string, any>,
  ): Promise<ISigner<T, R>>;
}

export abstract class ISupportedProtocols {
  abstract getSupportedProtocols(): ProtocolType[];

  abstract supports(_protocol: ProtocolType): boolean;

  abstract getMinGas(_protocol: ProtocolType): MinimumRequiredGasByAction;
}

export abstract class IProviderFactory extends ISupportedProtocols {
  abstract get(chain: string): Promise<IProvider>;
}

export abstract class ISignerFactory<T, R> extends ISupportedProtocols {
  abstract get(chain: string): ISigner<T, R>;
}
