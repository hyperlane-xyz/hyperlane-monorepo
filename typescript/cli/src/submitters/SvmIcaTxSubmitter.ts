import { AccountRole } from '@solana/kit';
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import { BigNumber, ethers } from 'ethers';

import { InterchainAccountRouter__factory } from '@hyperlane-xyz/core';
import {
  type MultiProvider,
  type SubmitterGetter,
  type ChainMap,
  type TxSubmitterInterface,
  SubmitterMetadataSchema,
  TxSubmitterType,
  deriveSealevelInterchainAccount,
  encodeEvmToSealevelIcaCallRemote,
} from '@hyperlane-xyz/sdk';
import type { AnnotatedSealevelTransaction } from '@hyperlane-xyz/sealevel-sdk';
import {
  ProtocolType,
  addressToBytes32,
  assert,
  formatStandardHookMetadata,
  isAddressEvm,
  isZeroishAddress,
} from '@hyperlane-xyz/utils';

import { EV5FileSubmitter } from './EV5FileSubmitter.js';
import { type ExtendedIcaSubmitterMetadata } from './types.js';

const QUOTE_BUFFER_MULTIPLIER = 2;
// The Sealevel relayer simulates deliveries with at most 1.4m compute units.
// Use that ceiling when the strategy does not specify a tighter gas limit.
const DEFAULT_SVM_ICA_GAS_LIMIT = 1_400_000;
// Leave room in the 1,232-byte delivery transaction for ISM metadata and accounts.
const MAX_INLINE_ICA_BODY_BYTES = 512;
const CALL_REMOTE_WITH_METADATA =
  'callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32,uint256,bytes)[],bytes,bytes32)';
const icaRouterInterface = new ethers.utils.Interface([
  `function ${CALL_REMOTE_WITH_METADATA}`,
]);

export function deriveSvmIcaForStrategy(
  config: ExtendedIcaSubmitterMetadata,
  originDomain: number,
): PublicKey {
  assert(
    isAddressEvm(config.owner),
    'SVM ICA strategy owner must be an EVM address',
  );
  assert(
    config.originInterchainAccountRouter &&
      isAddressEvm(config.originInterchainAccountRouter),
    'SVM ICA strategy requires an EVM originInterchainAccountRouter',
  );
  assert(
    config.destinationInterchainAccountRouter,
    'SVM ICA strategy requires destinationInterchainAccountRouter',
  );
  assert(
    !config.interchainSecurityModule ||
      isZeroishAddress(config.interchainSecurityModule),
    'SVM ICA recipient requires the mailbox default ISM (zero override)',
  );
  return deriveSealevelInterchainAccount({
    programId: new PublicKey(config.destinationInterchainAccountRouter),
    originDomain,
    owner: config.owner,
    originRouter: config.originInterchainAccountRouter,
  });
}

function toLegacyInstruction(
  instruction: AnnotatedSealevelTransaction['instructions'][number],
): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(instruction.programAddress),
    keys: (instruction.accounts ?? []).map(({ address, role }) => ({
      pubkey: new PublicKey(address),
      isSigner:
        role === AccountRole.READONLY_SIGNER ||
        role === AccountRole.WRITABLE_SIGNER,
      isWritable:
        role === AccountRole.WRITABLE || role === AccountRole.WRITABLE_SIGNER,
    })),
    data: Buffer.from(instruction.data ?? []),
  });
}

export function encodeSvmIcaTransactions({
  txs,
  ica,
  destinationDomain,
  destinationRouter,
  hookMetadata,
}: {
  txs: AnnotatedSealevelTransaction[];
  ica: PublicKey;
  destinationDomain: number;
  destinationRouter: PublicKey;
  hookMetadata: string;
}): string {
  const instructions = txs.flatMap((tx) => {
    assert(
      !tx.additionalSigners?.length,
      'SVM ICA cannot forward additional signers',
    );
    assert(
      !tx.waitForSlotAdvance,
      'SVM ICA cannot preserve slot-advance requirements',
    );
    assert(
      tx.heapSize === undefined && tx.loadedAccountsDataSizeLimit === undefined,
      'SVM ICA cannot forward transaction memory budget settings',
    );
    return tx.instructions.map(toLegacyInstruction);
  });
  const data = encodeEvmToSealevelIcaCallRemote({
    destinationDomain,
    destinationRouter,
    ica,
    instructions,
    hookMetadata,
  });
  const calls = icaRouterInterface.decodeFunctionData(
    CALL_REMOTE_WITH_METADATA,
    data,
  )[3];
  const encodedCalls = ethers.utils.defaultAbiCoder.encode(
    ['tuple(bytes32 to,uint256 value,bytes data)[]'],
    [calls],
  );
  const bodyBytes = 97 + ethers.utils.arrayify(encodedCalls).length;
  assert(
    bodyBytes <= MAX_INLINE_ICA_BODY_BYTES,
    `SVM ICA message body is ${bodyBytes} bytes; inline delivery limit is ${MAX_INLINE_ICA_BODY_BYTES}`,
  );
  return data;
}

export class SvmIcaTxSubmitter {
  readonly txSubmitterType = TxSubmitterType.INTERCHAIN_ACCOUNT;

  private constructor(
    private readonly config: ExtendedIcaSubmitterMetadata,
    private readonly multiProvider: MultiProvider,
    private readonly internalSubmitter: TxSubmitterInterface<ProtocolType.Ethereum>,
  ) {}

  static async fromConfig(
    config: ExtendedIcaSubmitterMetadata,
    multiProvider: MultiProvider,
    coreAddressesByChain: ChainMap<Record<string, string>>,
    getSubmitterFn: SubmitterGetter,
  ): Promise<SvmIcaTxSubmitter> {
    const originProtocol = multiProvider.getProtocol(config.chain);
    assert(
      originProtocol === ProtocolType.Ethereum,
      'SVM ICA strategy requires an EVM origin chain',
    );
    assert(
      config.gasLimit === undefined || BigNumber.from(config.gasLimit).gt(0),
      'SVM ICA strategy gasLimit must be positive',
    );
    deriveSvmIcaForStrategy(config, multiProvider.getDomainId(config.chain));
    assert(
      config.internalSubmitter.chain === config.chain,
      'SVM ICA internalSubmitter must use the EVM origin chain',
    );
    const internalSubmitter =
      config.internalSubmitter.type === 'file'
        ? new EV5FileSubmitter(config.internalSubmitter)
        : await getSubmitterFn<ProtocolType.Ethereum>(
            multiProvider,
            SubmitterMetadataSchema.parse(config.internalSubmitter),
            coreAddressesByChain,
          );
    return new SvmIcaTxSubmitter(config, multiProvider, internalSubmitter);
  }

  async submit(...txs: AnnotatedSealevelTransaction[]): Promise<unknown> {
    if (txs.length === 0) return [];
    const origin = this.config.chain;
    const destination = this.config.destinationChain;
    const originDomain = this.multiProvider.getDomainId(origin);
    const originChainId = Number(this.multiProvider.getChainId(origin));
    assert(Number.isSafeInteger(originChainId), 'Invalid EVM origin chain ID');
    const destinationDomain = this.multiProvider.getDomainId(destination);
    const ica = deriveSvmIcaForStrategy(this.config, originDomain);
    const originRouterAddress = this.config.originInterchainAccountRouter;
    const destinationRouterAddress =
      this.config.destinationInterchainAccountRouter;
    const gasLimit = BigNumber.from(
      this.config.gasLimit ?? DEFAULT_SVM_ICA_GAS_LIMIT,
    );
    assert(
      originRouterAddress && destinationRouterAddress,
      'Missing ICA router',
    );
    const router = InterchainAccountRouter__factory.connect(
      originRouterAddress,
      this.multiProvider.getProvider(origin),
    );
    const hookMetadata = formatStandardHookMetadata({
      refundAddress: this.config.owner,
      gasLimit: gasLimit.toBigInt(),
    });
    const data = encodeSvmIcaTransactions({
      txs,
      ica,
      destinationDomain,
      destinationRouter: new PublicKey(destinationRouterAddress),
      hookMetadata,
    });
    let quote: BigNumber;
    try {
      quote = await router['quoteGasPayment(uint32,uint256)'](
        destinationDomain,
        gasLimit,
      );
    } catch {
      const mailboxAddress = await router.mailbox();
      const mailbox = new ethers.Contract(
        mailboxAddress,
        [
          'function quoteDispatch(uint32,bytes32,bytes,bytes,address) view returns (uint256)',
          'function defaultHook() view returns (address)',
        ],
        this.multiProvider.getProvider(origin),
      );
      const decoded = icaRouterInterface.decodeFunctionData(
        CALL_REMOTE_WITH_METADATA,
        data,
      );
      const calls = ethers.utils.defaultAbiCoder.encode(
        ['tuple(bytes32 to,uint256 value,bytes data)[]'],
        [decoded[3]],
      );
      const messageBody = ethers.utils.hexConcat([
        '0x00',
        addressToBytes32(this.config.owner),
        ethers.constants.HashZero,
        ethers.constants.HashZero,
        calls,
      ]);
      quote = await mailbox[
        'quoteDispatch(uint32,bytes32,bytes,bytes,address)'
      ](
        destinationDomain,
        ethers.utils.hexlify(
          new PublicKey(destinationRouterAddress).toBuffer(),
        ),
        messageBody,
        hookMetadata,
        await mailbox.defaultHook(),
      );
    }
    const evmTx = {
      chainId: originChainId,
      from: this.config.owner,
      to: originRouterAddress,
      data,
      value: quote.mul(QUOTE_BUFFER_MULTIPLIER),
      annotation: txs
        .map((tx) => tx.annotation)
        .filter(Boolean)
        .join('; '),
    };
    return this.internalSubmitter.submit(evmTx);
  }
}
