import { type Wallet, ethers } from 'ethers';
import {
  type KeyPairSigner,
  createSignableMessage,
  getTransactionDecoder,
  getTransactionEncoder,
} from '@solana/kit';

import {
  HttpServer,
  type TransactionSignerBackend,
} from '@hyperlane-xyz/http-registry-server';
import { FileSystemRegistry } from '@hyperlane-xyz/registry/fs';
import { ProtocolType, assert } from '@hyperlane-xyz/utils';

const transactionDecoder = getTransactionDecoder();
const transactionEncoder = getTransactionEncoder();

/** Signs EVM transactions with a local wallet, counting its signatures. */
export class LocalWalletSignerBackend implements TransactionSignerBackend {
  signCount = 0;

  constructor(private readonly wallet: Wallet) {}

  async getAccount(): ReturnType<TransactionSignerBackend['getAccount']> {
    return { address: this.wallet.address, curve: 'secp256k1' };
  }

  async healthCheck(): Promise<void> {}

  async signTransaction(
    protocol: ProtocolType,
    unsignedTransaction: Uint8Array,
  ) {
    assert(protocol === ProtocolType.Ethereum, 'Expected Ethereum transaction');
    const parsed = ethers.utils.parseTransaction(unsignedTransaction);
    const transaction: ethers.providers.TransactionRequest = {
      type: parsed.type ?? undefined,
      chainId: parsed.chainId,
      nonce: parsed.nonce,
      gasLimit: parsed.gasLimit,
      gasPrice: parsed.gasPrice,
      maxFeePerGas: parsed.maxFeePerGas,
      maxPriorityFeePerGas: parsed.maxPriorityFeePerGas,
      to: parsed.to ?? undefined,
      value: parsed.value,
      data: parsed.data,
      accessList: parsed.accessList,
    };
    const signedTransaction = await this.wallet.signTransaction(transaction);
    this.signCount += 1;
    return {
      signedTransaction: ethers.utils.arrayify(signedTransaction),
    };
  }
}

/** Signs Sealevel transactions with a local keypair, counting its signatures. */
export class LocalKitSignerBackend implements TransactionSignerBackend {
  signCount = 0;

  constructor(private readonly signer: KeyPairSigner) {}

  async getAccount(): ReturnType<TransactionSignerBackend['getAccount']> {
    return { address: this.signer.address, curve: 'ed25519' };
  }

  async healthCheck(): Promise<void> {}

  async signTransaction(
    protocol: ProtocolType,
    unsignedTransaction: Uint8Array,
  ) {
    assert(protocol === ProtocolType.Sealevel, 'Expected Sealevel transaction');
    const transaction = transactionDecoder.decode(unsignedTransaction);
    const [signature] = await this.signer.signMessages([
      createSignableMessage(Uint8Array.from(transaction.messageBytes)),
    ]);
    this.signCount += 1;
    return {
      signedTransaction: Uint8Array.from(
        transactionEncoder.encode({
          messageBytes: transaction.messageBytes,
          signatures: { ...transaction.signatures, ...signature },
        }),
      ),
    };
  }
}

/**
 * Starts an HTTP signer server for one protocol on an ephemeral loopback
 * port, serving the registry at `registryPath`.
 */
export async function startSignerServer({
  registryPath,
  token,
  protocol,
  backend,
}: {
  registryPath: string;
  token: string;
  protocol: ProtocolType;
  backend: TransactionSignerBackend;
}): Promise<{ server: HttpServer; url: string }> {
  const registry = new FileSystemRegistry({ uri: registryPath });
  const server = await HttpServer.create(async () => registry, {
    signerToken: token,
    signers: { [protocol]: backend },
  });
  const listener = await server.start('0');
  const address = listener.address();
  assert(
    typeof address === 'object' && address !== null,
    'Expected signer server TCP address',
  );
  return { server, url: `http://127.0.0.1:${address.port}` };
}
