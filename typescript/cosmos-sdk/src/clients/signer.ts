import {
  type AccountData,
  DirectSecp256k1HdWallet,
  DirectSecp256k1Wallet,
  type EncodeObject,
  type OfflineSigner,
} from '@cosmjs/proto-signing';
import {
  AminoTypes,
  type DeliverTxResponse,
  GasPrice,
  SigningStargateClient,
  type StdFee,
  assertIsDeliverTxSuccess,
} from '@cosmjs/stargate';
import { type CometClient, connectComet } from '@cosmjs/tendermint-rpc';

import { type AltVM } from '@hyperlane-xyz/provider-sdk';
import type { ChainMetadataForAltVM } from '@hyperlane-xyz/provider-sdk/chain';
import { assert, isUrl, strip0x } from '@hyperlane-xyz/utils';

import { COSMOS_MODULE_MESSAGE_REGISTRY as R } from '../registry.js';

import { CosmosNativeProvider } from './provider.js';

const PRIVATE_KEY_REGEX = /(^|\b)(0x)?[0-9a-fA-F]{64}(\b|$)/;

type TxOptions = {
  fee: StdFee | 'auto' | number;
  memo?: string;
};

export class CosmosNativeSigner
  extends CosmosNativeProvider
  implements AltVM.ISigner<EncodeObject, DeliverTxResponse>
{
  private readonly signer: SigningStargateClient;
  private readonly account: AccountData;
  private readonly options: TxOptions;

  static async connectWithSigner(
    metadata: ChainMetadataForAltVM,
    privateKey: string | OfflineSigner,
  ): Promise<CosmosNativeSigner> {
    const rpcUrls = (metadata.rpcUrls ?? []).map((rpc) => rpc.http);
    const [rpcUrl, ...otherRpcUrls] = rpcUrls;
    assert(rpcUrl, `${CosmosNativeSigner.name} got no rpcUrls`);
    assert(
      rpcUrls.every((rpc) => isUrl(rpc)),
      `invalid rpc urls: ${rpcUrls.join(', ')}`,
    );

    assert(metadata.gasPrice, `gasPrice not defined in chain metadata`);

    let wallet: OfflineSigner;

    if (typeof privateKey === 'string') {
      assert(
        metadata.bech32Prefix,
        `bech32Prefix not defined in chain metadata`,
      );

      const isPrivateKey = PRIVATE_KEY_REGEX.test(privateKey);

      if (isPrivateKey) {
        wallet = await DirectSecp256k1Wallet.fromKey(
          new Uint8Array(Buffer.from(strip0x(privateKey), 'hex')),
          metadata.bech32Prefix,
        );
      } else {
        wallet = await DirectSecp256k1HdWallet.fromMnemonic(privateKey, {
          prefix: metadata.bech32Prefix,
        });
      }
    } else {
      wallet = privateKey;
    }

    // register all the custom amino tx types
    const aminoTypes = Object.values(R)
      .filter((r) => !!r.amino?.type) // filter out tx responses which have no amino type
      .reduce(
        (types, { proto, amino }) => ({
          ...types,
          [proto.type]: {
            aminoType: amino?.type,
            toAmino: amino?.converter?.toJSON ?? proto.converter.toJSON,
            fromAmino: amino?.converter?.fromJSON ?? proto.converter.fromJSON,
          },
        }),
        {},
      );

    const signer = await SigningStargateClient.connectWithSigner(
      rpcUrl,
      wallet,
      {
        aminoTypes: new AminoTypes({
          ...aminoTypes,
        }),
        gasPrice: GasPrice.fromString(
          `${metadata.gasPrice.amount}${metadata.gasPrice.denom}`,
        ),
      },
    );

    // register all the custom tx types
    Object.values(R).forEach(({ proto }) => {
      signer.registry.register(proto.type, proto.converter);
    });

    const cometClient = await connectComet(rpcUrl);
    const [account] = await wallet.getAccounts();
    assert(account, 'Expected to retrieve at least one account');

    return new CosmosNativeSigner(
      cometClient,
      signer,
      account,
      [rpcUrl, ...otherRpcUrls],
      metadata,
      {
        fee: 2,
        memo: '',
      },
    );
  }

  protected constructor(
    cometClient: CometClient,
    signer: SigningStargateClient,
    account: AccountData,
    rpcUrls: [string, ...string[]],
    chainMetadata: ChainMetadataForAltVM,
    options: TxOptions,
  ) {
    super(cometClient, rpcUrls, chainMetadata);
    this.signer = signer;
    this.account = account;
    this.options = options;
  }

  getProvider(): AltVM.IProvider<EncodeObject> {
    return this;
  }

  getSignerAddress(): string {
    return this.account.address;
  }

  override disconnect(): void {
    super.disconnect();
    this.signer.disconnect();
  }

  supportsTransactionBatching(): boolean {
    return true;
  }

  async transactionToPrintableJson(transaction: EncodeObject): Promise<object> {
    return transaction;
  }

  async sendAndConfirmTransaction(
    transaction: EncodeObject,
  ): Promise<DeliverTxResponse> {
    const receipt = await this.signer.signAndBroadcast(
      this.account.address,
      [transaction],
      this.options.fee,
      this.options.memo,
    );
    assertIsDeliverTxSuccess(receipt);

    return receipt;
  }

  async sendAndConfirmBatchTransactions(
    transactions: EncodeObject[],
  ): Promise<DeliverTxResponse> {
    const receipt = await this.signer.signAndBroadcast(
      this.account.address,
      transactions,
      this.options.fee,
      this.options.memo,
    );
    assertIsDeliverTxSuccess(receipt);

    return receipt;
  }
}
