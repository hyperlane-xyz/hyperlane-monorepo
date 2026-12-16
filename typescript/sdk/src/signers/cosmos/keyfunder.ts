import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { fromBech32 } from '@cosmjs/encoding';
import {
  DirectSecp256k1HdWallet,
  DirectSecp256k1Wallet,
  type OfflineDirectSigner,
} from '@cosmjs/proto-signing';
import {
  type BankExtension,
  GasPrice,
  QueryClient,
  SigningStargateClient,
  assertIsDeliverTxSuccess,
  setupBankExtension,
} from '@cosmjs/stargate';
import { type CometClient, connectComet } from '@cosmjs/tendermint-rpc';
import { BigNumber } from 'ethers';

import {
  COSMOS_MODULE_MESSAGE_REGISTRY,
  type PostDispatchExtension,
  getClaimIgpTx,
  setupPostDispatchExtension,
} from '@hyperlane-xyz/cosmos-sdk/runtime';
import { ProtocolType, assert, strip0x } from '@hyperlane-xyz/utils';

import type { ChainMetadata } from '../../metadata/chainMetadataTypes.js';

const HEX_PRIVATE_KEY_REGEX = /^(?:0x)?[0-9a-fA-F]{64}$/;
const COSMOS_NATIVE_IGP_ID_REGEX = /^0x[0-9a-fA-F]{64}$/;

export interface CosmosChainClient {
  getFunderAddress(): string;
  getBalance(address: string): Promise<BigNumber>;
  sendNativeTokens(
    recipient: string,
    amount: BigNumber,
  ): Promise<{ transactionHash: string }>;
  getIgpClaimableBalance(igpAddress: string): Promise<BigNumber>;
  claimIgp(igpAddress: string): Promise<{ transactionHash: string }>;
  disconnect(): void;
}

export function isCosmosProtocol(
  protocol: ProtocolType | undefined,
): protocol is ProtocolType.Cosmos | ProtocolType.CosmosNative {
  return (
    protocol === ProtocolType.Cosmos || protocol === ProtocolType.CosmosNative
  );
}

export function isValidCosmosBech32Address(value: string): boolean {
  try {
    const { prefix, data } = fromBech32(value);
    return prefix.length > 0 && (data.length === 20 || data.length === 32);
  } catch {
    return false;
  }
}

export function assertCosmosAddressPrefix(
  address: string,
  expectedPrefix: string,
  chain: string,
): void {
  let decodedPrefix: string;
  let dataLength: number;
  try {
    const decoded = fromBech32(address);
    decodedPrefix = decoded.prefix;
    dataLength = decoded.data.length;
  } catch {
    throw new Error(
      `Invalid Bech32 address "${address}" for Cosmos chain ${chain}`,
    );
  }
  assert(
    dataLength === 20 || dataLength === 32,
    `Invalid Bech32 address byte length (${dataLength}) for "${address}" on Cosmos chain ${chain}`,
  );
  assert(
    decodedPrefix === expectedPrefix,
    `Address "${address}" has Bech32 prefix "${decodedPrefix}", expected "${expectedPrefix}" for Cosmos chain ${chain}`,
  );
}

async function createCosmosWallet(
  privateKeyOrMnemonic: string,
  bech32Prefix: string,
): Promise<OfflineDirectSigner> {
  const trimmed = privateKeyOrMnemonic.trim();
  if (HEX_PRIVATE_KEY_REGEX.test(trimmed)) {
    return DirectSecp256k1Wallet.fromKey(
      new Uint8Array(Buffer.from(strip0x(trimmed), 'hex')),
      bech32Prefix,
    );
  }
  return DirectSecp256k1HdWallet.fromMnemonic(trimmed, {
    prefix: bech32Prefix,
  });
}

export async function deriveCosmosAddressFromPrivateKey(
  privateKeyOrMnemonic: string,
  bech32Prefix: string,
): Promise<string> {
  assert(bech32Prefix.length > 0, 'Bech32 prefix is required for Cosmos chain');
  const wallet = await createCosmosWallet(privateKeyOrMnemonic, bech32Prefix);
  const [account] = await wallet.getAccounts();
  assert(account, `Failed to derive Cosmos account for prefix ${bech32Prefix}`);
  return account.address;
}

class CosmosNativeChainClient implements CosmosChainClient {
  private readonly queryClient: QueryClient &
    BankExtension &
    PostDispatchExtension;

  constructor(
    private readonly chain: string,
    private readonly bech32Prefix: string,
    private readonly nativeDenom: string,
    private readonly funderAddress: string,
    private readonly cometClient: CometClient,
    private readonly signingClient: SigningStargateClient,
    queryClient?: QueryClient & BankExtension & PostDispatchExtension,
  ) {
    this.queryClient =
      queryClient ??
      QueryClient.withExtensions(
        cometClient,
        setupBankExtension,
        setupPostDispatchExtension,
      );
  }

  getFunderAddress(): string {
    return this.funderAddress;
  }

  async getBalance(address: string): Promise<BigNumber> {
    assertCosmosAddressPrefix(address, this.bech32Prefix, this.chain);
    const coin = await this.queryClient.bank.balance(address, this.nativeDenom);
    return BigNumber.from(coin.amount);
  }

  async sendNativeTokens(
    recipient: string,
    amount: BigNumber,
  ): Promise<{ transactionHash: string }> {
    assertCosmosAddressPrefix(recipient, this.bech32Prefix, this.chain);
    const receipt = await this.signingClient.sendTokens(
      this.funderAddress,
      recipient,
      [{ denom: this.nativeDenom, amount: amount.toString() }],
      'auto',
    );
    assertIsDeliverTxSuccess(receipt);
    return { transactionHash: receipt.transactionHash };
  }

  async getIgpClaimableBalance(igpAddress: string): Promise<BigNumber> {
    assert(
      COSMOS_NATIVE_IGP_ID_REGEX.test(igpAddress),
      `Invalid CosmosNative IGP ID "${igpAddress}" on ${this.chain}: expected 0x-prefixed 32-byte hex ID`,
    );
    const { igp } = await this.queryClient.postDispatch.Igp({ id: igpAddress });
    assert(igp, `IGP hook not found on ${this.chain}: ${igpAddress}`);
    if (igp.denom && igp.denom !== this.nativeDenom) {
      throw new Error(
        `CosmosNative IGP ${igpAddress} on ${this.chain} uses fee denom "${igp.denom}", expected native denom "${this.nativeDenom}"`,
      );
    }
    const feeCoin = igp.claimable_fees.find(
      (coin) => coin.denom === this.nativeDenom,
    );
    return BigNumber.from(feeCoin?.amount ?? '0');
  }

  async claimIgp(igpAddress: string): Promise<{ transactionHash: string }> {
    assert(
      COSMOS_NATIVE_IGP_ID_REGEX.test(igpAddress),
      `Invalid CosmosNative IGP ID "${igpAddress}" on ${this.chain}: expected 0x-prefixed 32-byte hex ID`,
    );
    const claimMsg = getClaimIgpTx(this.funderAddress, igpAddress);
    const receipt = await this.signingClient.signAndBroadcast(
      this.funderAddress,
      [claimMsg],
      'auto',
    );
    assertIsDeliverTxSuccess(receipt);
    return { transactionHash: receipt.transactionHash };
  }

  disconnect(): void {
    this.signingClient.disconnect();
    this.cometClient.disconnect();
  }
}

class CosmWasmChainClient implements CosmosChainClient {
  constructor(
    private readonly chain: string,
    private readonly bech32Prefix: string,
    private readonly denom: string,
    private readonly funderAddress: string,
    private readonly cometClient: CometClient,
    private readonly wasmClient: SigningCosmWasmClient,
  ) {}

  getFunderAddress(): string {
    return this.funderAddress;
  }

  async getBalance(address: string): Promise<BigNumber> {
    assertCosmosAddressPrefix(address, this.bech32Prefix, this.chain);
    const coin = await this.wasmClient.getBalance(address, this.denom);
    return BigNumber.from(coin.amount);
  }

  async sendNativeTokens(
    recipient: string,
    amount: BigNumber,
  ): Promise<{ transactionHash: string }> {
    assertCosmosAddressPrefix(recipient, this.bech32Prefix, this.chain);
    const receipt = await this.wasmClient.sendTokens(
      this.funderAddress,
      recipient,
      [{ denom: this.denom, amount: amount.toString() }],
      'auto',
    );
    assertIsDeliverTxSuccess(receipt);
    return { transactionHash: receipt.transactionHash };
  }

  async getIgpClaimableBalance(igpAddress: string): Promise<BigNumber> {
    assertCosmosAddressPrefix(igpAddress, this.bech32Prefix, this.chain);
    const coin = await this.wasmClient.getBalance(igpAddress, this.denom);
    return BigNumber.from(coin.amount);
  }

  async claimIgp(igpAddress: string): Promise<{ transactionHash: string }> {
    assertCosmosAddressPrefix(igpAddress, this.bech32Prefix, this.chain);
    const result = await this.wasmClient.execute(
      this.funderAddress,
      igpAddress,
      { claim: {} },
      'auto',
    );
    return { transactionHash: result.transactionHash };
  }

  disconnect(): void {
    this.wasmClient.disconnect();
    this.cometClient.disconnect();
  }
}

export interface ConnectCosmosChainClientDeps {
  connectCometFn?: typeof connectComet;
  createStargateSigningClient?: typeof SigningStargateClient.createWithSigner;
  createCosmWasmSigningClient?: typeof SigningCosmWasmClient.createWithSigner;
  createNativeQueryClient?: (
    cometClient: CometClient,
  ) => QueryClient & BankExtension & PostDispatchExtension;
}

export async function connectCosmosChainClient(
  metadata: ChainMetadata,
  privateKeyOrMnemonic: string,
  deps: ConnectCosmosChainClientDeps = {},
): Promise<CosmosChainClient> {
  assert(
    isCosmosProtocol(metadata.protocol),
    `Expected Cosmos or CosmosNative protocol for chain ${metadata.name}, got ${metadata.protocol}`,
  );
  assert(
    metadata.rpcUrls.length > 0,
    `No RPC URLs configured for Cosmos chain: ${metadata.name}`,
  );
  assert(
    metadata.bech32Prefix,
    `Missing bech32Prefix in metadata for Cosmos chain: ${metadata.name}`,
  );
  assert(
    metadata.nativeToken?.denom,
    `Missing nativeToken.denom in metadata for Cosmos chain: ${metadata.name}`,
  );
  assert(
    metadata.gasPrice,
    `Missing gasPrice in metadata for Cosmos chain: ${metadata.name}`,
  );

  const rpcUrl = metadata.rpcUrls[0].http;
  const wallet = await createCosmosWallet(
    privateKeyOrMnemonic,
    metadata.bech32Prefix,
  );
  const [account] = await wallet.getAccounts();
  assert(
    account,
    `Failed to derive Cosmos signer account for chain ${metadata.name}`,
  );

  const gasPrice = GasPrice.fromString(
    `${metadata.gasPrice.amount}${metadata.gasPrice.denom}`,
  );
  const connectCometFn = deps.connectCometFn ?? connectComet;
  const createStargateSigningClient =
    deps.createStargateSigningClient ?? SigningStargateClient.createWithSigner;
  const createCosmWasmSigningClient =
    deps.createCosmWasmSigningClient ?? SigningCosmWasmClient.createWithSigner;

  const cometClient = await connectCometFn(rpcUrl);
  try {
    const status = await cometClient.status();
    const rpcChainId = status.nodeInfo.network;
    const expectedChainId = String(metadata.chainId);
    if (rpcChainId !== expectedChainId) {
      throw new Error(
        `Cosmos RPC chain ID mismatch for ${metadata.name} at ${rpcUrl}: expected "${expectedChainId}", got "${rpcChainId}"`,
      );
    }

    if (metadata.protocol === ProtocolType.CosmosNative) {
      const signingClient = await createStargateSigningClient(
        cometClient,
        wallet,
        { gasPrice },
      );
      signingClient.registry.register(
        COSMOS_MODULE_MESSAGE_REGISTRY.MsgClaim.proto.type,
        COSMOS_MODULE_MESSAGE_REGISTRY.MsgClaim.proto.converter,
      );
      return new CosmosNativeChainClient(
        metadata.name,
        metadata.bech32Prefix,
        metadata.nativeToken.denom,
        account.address,
        cometClient,
        signingClient,
        deps.createNativeQueryClient?.(cometClient),
      );
    }

    const wasmClient = await createCosmWasmSigningClient(cometClient, wallet, {
      gasPrice,
    });
    return new CosmWasmChainClient(
      metadata.name,
      metadata.bech32Prefix,
      metadata.nativeToken.denom,
      account.address,
      cometClient,
      wasmClient,
    );
  } catch (error) {
    cometClient.disconnect();
    throw error;
  }
}
