import { BigNumber, ethers } from 'ethers';
import type { PopulatedTransaction } from 'ethers';
import type { Logger } from 'pino';

import { ERC20__factory } from '@hyperlane-xyz/core';
import type { MultiProvider } from '@hyperlane-xyz/sdk';
import {
  TransactionSubmissionError,
  assert,
  eqAddress,
} from '@hyperlane-xyz/utils';

import {
  type ArbitrumOrbitBridgeConfig,
  ArbitrumOrbitBridgeMode,
  type BridgeConfig,
  BridgeStack,
  type HyperlaneHookBridgeDelivery,
  normalizeDecimalAmountString,
  type OpStackBridgeConfig,
  OpStackBridgeMode,
} from '../config/types.js';

import {
  extractBridgeDeliveryRefFromReceipt,
  fetchBlock,
  resolveDestinationMailboxAddress,
} from './BridgeDelivery.js';
import {
  type BridgeStateStore,
  type PersistedBridgeAttempt,
  getUnresolvedOriginNativeSpend,
  reconcilePendingBridgeAttempt,
  withRecipientBridgeLock,
} from './BridgeStateStore.js';

const ERC20_APPROVE_GAS_ESTIMATE = BigNumber.from(65_000);
const ERC20_INBOX_DEPOSIT_GAS_ESTIMATE = BigNumber.from(300_000);

export const BRIDGE_INTERFACES = {
  optimismPortal: new ethers.utils.Interface([
    'function depositTransaction(address _to, uint256 _value, uint64 _gasLimit, bool _isCreation, bytes _data) payable',
  ]),
  l1StandardBridge: new ethers.utils.Interface([
    'function depositETHTo(address _to, uint32 _minGasLimit, bytes _extraData) payable',
  ]),
  arbitrumInbox: new ethers.utils.Interface([
    'function depositEth() payable returns (uint256)',
    'function createRetryableTicket(address to, uint256 l2CallValue, uint256 maxSubmissionCost, address excessFeeRefundAddress, address callValueRefundAddress, uint256 gasLimit, uint256 maxFeePerGas, bytes data) payable returns (uint256)',
  ]),
  arbitrumErc20Inbox: new ethers.utils.Interface([
    'function bridge() view returns (address)',
    'function depositERC20(uint256 _amount) returns (uint256)',
    'function createRetryableTicket(address to, uint256 l2CallValue, uint256 maxSubmissionCost, address excessFeeRefundAddress, address callValueRefundAddress, uint256 gasLimit, uint256 maxFeePerGas, uint256 tokenTotalFeeAmount, bytes data) returns (uint256)',
  ]),
  arbitrumErc20Bridge: new ethers.utils.Interface([
    'function nativeToken() view returns (address)',
    'function nativeTokenDecimals() view returns (uint8)',
  ]),
  hyperlaneMailbox: new ethers.utils.Interface([
    'function dispatch(uint32 destinationDomain, bytes32 recipientAddress, bytes messageBody, bytes customHookMetadata, address customHook) payable returns (bytes32)',
    'function quoteDispatch(uint32 destinationDomain, bytes32 recipientAddress, bytes messageBody, bytes customHookMetadata, address customHook) view returns (uint256)',
  ]),
  hyperlanePostDispatchHook: new ethers.utils.Interface([
    'function quoteDispatch(bytes metadata, bytes message) view returns (uint256)',
  ]),
} as const;

export function formatStandardHookMetadata(params: {
  msgValue: BigNumber;
  gasLimit: number;
  refundAddress: string;
}): string {
  return ethers.utils.solidityPack(
    ['uint16', 'uint256', 'uint256', 'address'],
    [1, params.msgValue, BigNumber.from(params.gasLimit), params.refundAddress],
  );
}

export interface BridgeFundingResult {
  /** Credited amount denominated in destination-chain base units. */
  bridgedAmount: BigNumber;
  txHashes: string[];
}

export function getBridgeDecimals(
  bridge: BridgeConfig,
  destinationDecimals: number,
): number {
  if (
    bridge.stack === BridgeStack.ArbitrumOrbit &&
    bridge.mode === ArbitrumOrbitBridgeMode.Erc20Inbox
  ) {
    return bridge.originGasToken?.decimals ?? destinationDecimals;
  }
  return destinationDecimals;
}

export function scaleUnitsFloor(
  value: BigNumber,
  fromDecimals: number,
  toDecimals: number,
): BigNumber {
  if (fromDecimals === toDecimals || value.isZero()) {
    return value;
  }
  if (toDecimals > fromDecimals) {
    const factor = BigNumber.from(10).pow(toDecimals - fromDecimals);
    return value.mul(factor);
  }
  const factor = BigNumber.from(10).pow(fromDecimals - toDecimals);
  return value.div(factor);
}

export function scaleUnitsCeil(
  value: BigNumber,
  fromDecimals: number,
  toDecimals: number,
): BigNumber {
  if (fromDecimals === toDecimals || value.isZero()) {
    return value;
  }
  if (toDecimals > fromDecimals) {
    const factor = BigNumber.from(10).pow(toDecimals - fromDecimals);
    return value.mul(factor);
  }
  const factor = BigNumber.from(10).pow(fromDecimals - toDecimals);
  return value.add(factor.sub(1)).div(factor);
}

const originSignerLocks = new Map<string, Promise<void>>();

/**
 * Serializes origin balance checks and spending across concurrent destination
 * bridges that share the same (originChain, signer) account.
 */
async function withOriginSignerLock<T>(
  originChain: string,
  signerAddress: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = `${originChain}:${signerAddress.toLowerCase()}`;
  const previous = originSignerLocks.get(key) ?? Promise.resolve();
  const execution = previous.then(operation);
  const settled = execution.then(
    () => undefined,
    () => undefined,
  );
  originSignerLocks.set(key, settled);
  try {
    return await execution;
  } finally {
    if (originSignerLocks.get(key) === settled) {
      originSignerLocks.delete(key);
    }
  }
}

async function assertDeployedContract(
  provider: ethers.providers.Provider,
  chain: string,
  address: string,
  label: string,
): Promise<void> {
  const code = await provider.getCode(address);
  if (!code || code === '0x' || code === '0x0') {
    throw new Error(
      `Configured ${label} ${address} has no deployed contract code on ${chain}`,
    );
  }
}

async function verifyArbitrumErc20InboxTokenConfig(params: {
  originProvider: ethers.providers.Provider;
  originChain: string;
  inboxAddress: string;
  expectedTokenAddress: string;
  expectedDecimals: number;
}): Promise<void> {
  const {
    originProvider,
    originChain,
    inboxAddress,
    expectedTokenAddress,
    expectedDecimals,
  } = params;

  const rawBridgeAddr = await originProvider.call({
    to: inboxAddress,
    data: BRIDGE_INTERFACES.arbitrumErc20Inbox.encodeFunctionData('bridge'),
  });
  const decodedBridge =
    BRIDGE_INTERFACES.arbitrumErc20Inbox.decodeFunctionResult(
      'bridge',
      rawBridgeAddr,
    );
  const bridgeAddress: unknown = decodedBridge[0];
  assert(
    typeof bridgeAddress === 'string' && ethers.utils.isAddress(bridgeAddress),
    `Arbitrum Orbit ERC20Inbox ${inboxAddress} on ${originChain} returned an invalid bridge address`,
  );

  await assertDeployedContract(
    originProvider,
    originChain,
    bridgeAddress,
    'Arbitrum Orbit ERC20Bridge contract',
  );

  const [rawNativeToken, rawBridgeDecimals, onchainTokenDecimals] =
    await Promise.all([
      originProvider.call({
        to: bridgeAddress,
        data: BRIDGE_INTERFACES.arbitrumErc20Bridge.encodeFunctionData(
          'nativeToken',
        ),
      }),
      originProvider.call({
        to: bridgeAddress,
        data: BRIDGE_INTERFACES.arbitrumErc20Bridge.encodeFunctionData(
          'nativeTokenDecimals',
        ),
      }),
      ERC20__factory.connect(expectedTokenAddress, originProvider).decimals(),
    ]);

  const decodedNativeToken =
    BRIDGE_INTERFACES.arbitrumErc20Bridge.decodeFunctionResult(
      'nativeToken',
      rawNativeToken,
    );
  const onchainNativeToken: unknown = decodedNativeToken[0];
  assert(
    typeof onchainNativeToken === 'string' &&
      eqAddress(onchainNativeToken, expectedTokenAddress),
    `Arbitrum Orbit ERC20Inbox native token mismatch on ${originChain}: configured ${expectedTokenAddress}, bridge reports ${String(onchainNativeToken)}`,
  );

  const decodedBridgeDecimals =
    BRIDGE_INTERFACES.arbitrumErc20Bridge.decodeFunctionResult(
      'nativeTokenDecimals',
      rawBridgeDecimals,
    );
  const onchainBridgeDecimals: unknown = decodedBridgeDecimals[0];
  assert(
    typeof onchainBridgeDecimals === 'number' &&
      onchainBridgeDecimals === expectedDecimals &&
      onchainTokenDecimals === expectedDecimals,
    `Arbitrum Orbit ERC20 gas token decimals mismatch on ${originChain}: configured ${expectedDecimals}, bridge reports ${String(onchainBridgeDecimals)}, token reports ${onchainTokenDecimals}`,
  );
}

async function populateOriginTxWithGasCost(
  multiProvider: MultiProvider,
  originChain: string,
  funderAddress: string,
  tx: PopulatedTransaction,
): Promise<{
  transaction: PopulatedTransaction;
  gasCost: BigNumber;
  feePerGas: BigNumber;
  assignedNonce?: number;
}> {
  const signer = multiProvider.getSigner(originChain);
  const originProvider = multiProvider.getProvider(originChain);
  const prepared = await multiProvider.prepareTx(originChain, tx);
  const populated =
    typeof signer.populateTransaction === 'function'
      ? await signer.populateTransaction(prepared)
      : undefined;

  const gasLimitRaw =
    populated?.gasLimit ??
    tx.gasLimit ??
    (await multiProvider.estimateGas(originChain, tx));
  const feePerGasRaw =
    populated?.maxFeePerGas ??
    populated?.gasPrice ??
    tx.maxFeePerGas ??
    tx.gasPrice ??
    (await originProvider.getGasPrice());

  let assignedNonce: number | undefined;
  const nonceRaw = populated?.nonce ?? tx.nonce;
  if (nonceRaw != null) {
    assignedNonce = BigNumber.from(nonceRaw).toNumber();
  } else if (typeof originProvider.getTransactionCount === 'function') {
    const pendingCount = await originProvider.getTransactionCount(
      funderAddress,
      'pending',
    );
    if (typeof pendingCount === 'number') {
      assignedNonce = pendingCount;
    }
  }
  if (
    assignedNonce === undefined &&
    typeof signer.getTransactionCount === 'function'
  ) {
    const signerPending = await signer.getTransactionCount('pending');
    if (typeof signerPending === 'number') {
      assignedNonce = signerPending;
    }
  }

  const gasLimit = BigNumber.from(gasLimitRaw);
  const feePerGas = BigNumber.from(feePerGasRaw);
  const gasCost = gasLimit.mul(feePerGas);

  const merged: PopulatedTransaction = {
    ...tx,
    gasLimit,
    ...(assignedNonce !== undefined ? { nonce: assignedNonce } : {}),
    ...(populated?.chainId != null ? { chainId: populated.chainId } : {}),
    ...(populated?.type != null ? { type: populated.type } : {}),
    ...(populated?.maxFeePerGas != null
      ? {
          maxFeePerGas: BigNumber.from(populated.maxFeePerGas),
          ...(populated.maxPriorityFeePerGas != null
            ? {
                maxPriorityFeePerGas: BigNumber.from(
                  populated.maxPriorityFeePerGas,
                ),
              }
            : {}),
        }
      : populated?.gasPrice != null
        ? { gasPrice: BigNumber.from(populated.gasPrice) }
        : {}),
  };

  return { transaction: merged, gasCost, feePerGas, assignedNonce };
}

async function assertOriginNativeReserve(params: {
  multiProvider: MultiProvider;
  stateStore?: BridgeStateStore;
  originChain: string;
  funderAddress: string;
  destinationChain?: string;
  recipient?: string;
  requiredValue: BigNumber;
  gasCost: BigNumber;
  reserveBufferStr: string;
}): Promise<number | undefined> {
  const {
    multiProvider,
    stateStore,
    originChain,
    funderAddress,
    destinationChain,
    recipient,
    requiredValue,
    gasCost,
    reserveBufferStr,
  } = params;
  const originProvider = multiProvider.getProvider(originChain);
  const signer = multiProvider.getSigner(originChain);
  const originMetadata = multiProvider.getChainMetadata(originChain);
  const nativeDecimals = originMetadata.nativeToken?.decimals ?? 18;
  const reserveBuffer = ethers.utils.parseUnits(
    normalizeDecimalAmountString(reserveBufferStr),
    nativeDecimals,
  );

  for (let attemptIdx = 0; attemptIdx < 3; attemptIdx += 1) {
    let snapshotBlockNumber: number | undefined;
    let snapshotBlockHash: string | undefined;
    const latestBlock = await fetchBlock(originProvider, 'latest');
    if (latestBlock != null && typeof latestBlock.number === 'number') {
      snapshotBlockNumber = latestBlock.number;
      snapshotBlockHash = latestBlock.hash;
    } else if (typeof originProvider.getBlockNumber === 'function') {
      const rawBlockNumber = await originProvider.getBlockNumber();
      if (typeof rawBlockNumber === 'number') {
        snapshotBlockNumber = rawBlockNumber;
      }
    }

    const [originBalance, unresolvedSpend] = await Promise.all([
      snapshotBlockNumber !== undefined
        ? signer.getBalance(snapshotBlockNumber)
        : signer.getBalance(),
      getUnresolvedOriginNativeSpend({
        multiProvider,
        stateStore,
        originChain,
        funderAddress,
        snapshotBlockNumber,
        snapshotBlockHash,
        excludeDestinationChain: destinationChain,
        excludeRecipient: recipient,
      }),
    ]);

    // Confirm the snapshot block hash did not reorg between reading the balance
    // and checking older receipts so both reads belong to the same canonical fork.
    if (snapshotBlockNumber !== undefined && snapshotBlockHash) {
      const postSnapshotBlock = await fetchBlock(
        originProvider,
        snapshotBlockNumber,
      );
      if (
        postSnapshotBlock != null &&
        postSnapshotBlock.number === snapshotBlockNumber &&
        postSnapshotBlock.hash &&
        postSnapshotBlock.hash.toLowerCase() !== snapshotBlockHash.toLowerCase()
      ) {
        if (attemptIdx < 2) {
          continue;
        }
        throw new Error(
          `Origin chain ${originChain} reorged at snapshot block ${snapshotBlockNumber} during reserve preflight; aborting deposit to preserve reserve`,
        );
      }
    }

    const totalRequired = requiredValue
      .add(gasCost)
      .add(unresolvedSpend)
      .add(reserveBuffer);
    if (originBalance.lt(totalRequired)) {
      throw new Error(
        `Insufficient origin balance on ${originChain}: has ${ethers.utils.formatUnits(originBalance, nativeDecimals)}, needs ${ethers.utils.formatUnits(totalRequired, nativeDecimals)} (including unresolved deposits, gas fees, and reserve buffer)`,
      );
    }

    return snapshotBlockNumber;
  }

  return undefined;
}

interface DepositPersistenceContext {
  stateStore?: BridgeStateStore;
  logger?: Logger;
  destinationChain: string;
  recipient: string;
  funderAddress: string;
  bridge: BridgeConfig;
  destinationMailboxAddress?: string;
  bridgedDestinationAmount: BigNumber;
  baselineDestinationBalance: BigNumber;
}

function extractAttachedTxHash(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  if (
    'txHash' in error &&
    typeof error.txHash === 'string' &&
    error.txHash.length > 0
  ) {
    return error.txHash;
  }
  if (
    'transactionHash' in error &&
    typeof error.transactionHash === 'string' &&
    error.transactionHash.length > 0
  ) {
    return error.transactionHash;
  }
  if (
    'transaction' in error &&
    typeof error.transaction === 'object' &&
    error.transaction !== null &&
    'hash' in error.transaction &&
    typeof error.transaction.hash === 'string' &&
    error.transaction.hash.length > 0
  ) {
    return error.transaction.hash;
  }
  return undefined;
}

async function submitTrackedDepositTransaction(params: {
  multiProvider: MultiProvider;
  originChain: string;
  transaction: PopulatedTransaction;
  assignedNonce?: number;
  preflightOriginBlock?: number;
  originNativeValue: BigNumber;
  originGasBudget: BigNumber;
  approvalTxHashes: string[];
  persistence: DepositPersistenceContext;
}): Promise<string> {
  const {
    multiProvider,
    originChain,
    transaction,
    assignedNonce,
    preflightOriginBlock,
    originNativeValue,
    originGasBudget,
    approvalTxHashes,
    persistence,
  } = params;
  const { stateStore } = persistence;

  let createdAtOriginBlock: number | undefined = preflightOriginBlock;
  if (stateStore) {
    const originProvider = multiProvider.getProvider(originChain);
    if (typeof originProvider.getBlockNumber === 'function') {
      try {
        const rawOriginBlock = await originProvider.getBlockNumber();
        if (typeof rawOriginBlock === 'number') {
          createdAtOriginBlock = rawOriginBlock;
        }
      } catch (error) {
        persistence.logger?.warn(
          {
            error,
            originChain,
            destinationChain: persistence.destinationChain,
            fallbackOriginBlock: preflightOriginBlock,
          },
          'Failed to fetch latest origin block before deposit submission; falling back to reserve preflight block',
        );
      }
    }
  }

  const signer = multiProvider.getSigner(originChain);
  let signedTransaction: string | undefined;
  let precomputedHash: string | undefined;
  if (
    typeof signer.signTransaction === 'function' &&
    transaction.nonce !== undefined
  ) {
    try {
      const rawSigned = await signer.signTransaction({
        ...transaction,
        from: persistence.funderAddress,
      });
      if (typeof rawSigned === 'string' && rawSigned.startsWith('0x')) {
        signedTransaction = rawSigned;
        precomputedHash = ethers.utils.keccak256(rawSigned);
      }
    } catch {
      // Signers that delegate signing to a remote RPC or hardware device throw here;
      // TransactionSubmissionOptions still captures the hash on submission attempt.
    }
  }

  const now = Date.now();
  let attempt: PersistedBridgeAttempt = {
    originChain,
    destinationChain: persistence.destinationChain,
    recipient: persistence.recipient,
    funderAddress: persistence.funderAddress,
    stack: persistence.bridge.stack,
    mode: persistence.bridge.mode,
    bridgeConfig: persistence.bridge,
    ...(persistence.destinationMailboxAddress !== undefined
      ? { destinationMailboxAddress: persistence.destinationMailboxAddress }
      : {}),
    ...(typeof transaction.to === 'string'
      ? { depositTarget: transaction.to }
      : {}),
    ...(typeof transaction.data === 'string'
      ? { depositCalldata: transaction.data }
      : {}),
    ...(createdAtOriginBlock !== undefined ? { createdAtOriginBlock } : {}),
    bridgedAmount: persistence.bridgedDestinationAmount.toString(),
    baselineDestinationBalance:
      persistence.baselineDestinationBalance.toString(),
    originNativeValue: originNativeValue.toString(),
    originGasBudget: originGasBudget.toString(),
    ...(assignedNonce !== undefined ? { originNonce: assignedNonce } : {}),
    broadcastStage: 'before_attempt',
    ...(signedTransaction !== undefined ? { signedTransaction } : {}),
    ...(precomputedHash !== undefined
      ? { depositTxHash: precomputedHash }
      : {}),
    approvalTxHashes: [...approvalTxHashes],
    phase: 'prepared',
    createdAtMs: now,
    updatedAtMs: now,
  };

  if (stateStore) {
    await stateStore.set(attempt);
  }

  try {
    const receipt = await multiProvider.sendTransaction(
      originChain,
      transaction,
      {
        onSubmissionAttempt: async (txHash?: string) => {
          attempt = {
            ...attempt,
            broadcastStage: 'attempting',
            depositTxHash: txHash ?? attempt.depositTxHash,
            updatedAtMs: Date.now(),
          };
          if (stateStore) {
            await stateStore.set(attempt);
          }
        },
        onSubmitted: async (txHash: string) => {
          attempt = {
            ...attempt,
            phase: 'submitted',
            broadcastStage: 'submitted',
            depositTxHash: txHash,
            updatedAtMs: Date.now(),
          };
          if (stateStore) {
            await stateStore.set(attempt);
          }
        },
      },
    );

    if (receipt.status === 0) {
      if (stateStore) {
        await stateStore.delete(
          persistence.destinationChain,
          persistence.recipient,
        );
      }
      throw new Error(
        `Origin bridge deposit transaction ${receipt.transactionHash} reverted on ${originChain}`,
      );
    }

    if (stateStore) {
      const destMeta = multiProvider.getChainMetadata(
        persistence.destinationChain,
      );
      const destChainId =
        typeof destMeta.chainId === 'number' ? destMeta.chainId : undefined;
      const deliveryRef = extractBridgeDeliveryRefFromReceipt({
        receipt,
        bridge: persistence.bridge,
        destinationChainId: destChainId,
        destinationMailboxAddress: persistence.destinationMailboxAddress,
      });

      attempt = {
        ...attempt,
        phase: 'confirmed',
        broadcastStage: 'submitted',
        depositTxHash: receipt.transactionHash,
        confirmedOriginBlock: receipt.blockNumber,
        ...(deliveryRef ? { deliveryRef } : {}),
        updatedAtMs: Date.now(),
      };
      await stateStore.set(attempt);
    }

    return receipt.transactionHash;
  } catch (error) {
    if (stateStore) {
      if (error instanceof TransactionSubmissionError) {
        if (error.submissionState === 'not_submitted' && !error.txHash) {
          await stateStore.delete(
            persistence.destinationChain,
            persistence.recipient,
          );
        } else {
          attempt = {
            ...attempt,
            phase:
              error.submissionState === 'submitted'
                ? 'submitted'
                : attempt.phase,
            broadcastStage:
              error.submissionState === 'submitted' ||
              attempt.broadcastStage === 'submitted'
                ? 'submitted'
                : 'attempting',
            depositTxHash: error.txHash ?? attempt.depositTxHash,
            updatedAtMs: Date.now(),
          };
          await stateStore.set(attempt);
        }
      } else {
        const attachedHash = extractAttachedTxHash(error);
        if (attempt.broadcastStage === 'before_attempt' && !attachedHash) {
          await stateStore.delete(
            persistence.destinationChain,
            persistence.recipient,
          );
        } else {
          attempt = {
            ...attempt,
            phase: attachedHash ? 'submitted' : attempt.phase,
            broadcastStage:
              attachedHash || attempt.broadcastStage === 'submitted'
                ? 'submitted'
                : 'attempting',
            depositTxHash: attachedHash ?? attempt.depositTxHash,
            updatedAtMs: Date.now(),
          };
          await stateStore.set(attempt);
        }
      }
    }
    throw error;
  }
}

async function dispatchViaHyperlaneHook(params: {
  multiProvider: MultiProvider;
  originChain: string;
  destinationChain: string;
  recipient: string;
  amount: BigNumber;
  reserveBuffer: string;
  hookDelivery: HyperlaneHookBridgeDelivery;
  persistence: DepositPersistenceContext;
}): Promise<string> {
  const {
    multiProvider,
    originChain,
    destinationChain,
    recipient,
    amount,
    reserveBuffer,
    hookDelivery,
    persistence,
  } = params;

  const destinationMetadata = multiProvider.getChainMetadata(destinationChain);
  const expectedDomain =
    typeof destinationMetadata.domainId === 'number'
      ? destinationMetadata.domainId
      : typeof destinationMetadata.chainId === 'number'
        ? destinationMetadata.chainId
        : undefined;
  assert(
    expectedDomain !== undefined &&
      expectedDomain === hookDelivery.destinationDomain,
    `Configured hookDelivery.destinationDomain (${hookDelivery.destinationDomain}) does not match ${destinationChain} domain metadata (${String(expectedDomain)})`,
  );

  const originProvider = multiProvider.getProvider(originChain);
  const destinationProvider = multiProvider.getProvider(destinationChain);

  await Promise.all([
    assertDeployedContract(
      destinationProvider,
      destinationChain,
      hookDelivery.recipientAddress,
      'Hyperlane hook recipient contract',
    ),
    assertDeployedContract(
      originProvider,
      originChain,
      hookDelivery.mailboxAddress,
      'Hyperlane Mailbox contract',
    ),
    assertDeployedContract(
      originProvider,
      originChain,
      hookDelivery.hookAddress,
      'Hyperlane post-dispatch hook contract',
    ),
  ]);

  const resolvedDestinationMailbox = await resolveDestinationMailboxAddress({
    destinationProvider,
    destinationChain,
    hookDelivery,
  });
  const hookPersistence: DepositPersistenceContext = {
    ...persistence,
    destinationMailboxAddress: resolvedDestinationMailbox,
  };

  const funderAddress = await multiProvider.getSignerAddress(originChain);

  return withOriginSignerLock(originChain, funderAddress, async () => {
    const metadata = formatStandardHookMetadata({
      msgValue: amount,
      gasLimit: hookDelivery.gasLimit,
      refundAddress: funderAddress,
    });
    const dispatchRecipientBytes32 = ethers.utils.hexZeroPad(
      hookDelivery.recipientAddress,
      32,
    );
    // Encode the target key address so the payable IMessageRecipient forwarder
    // contract on the destination chain forwards the released funds to the key.
    const messageBody = ethers.utils.hexZeroPad(recipient, 32);

    const quoteData = BRIDGE_INTERFACES.hyperlaneMailbox.encodeFunctionData(
      'quoteDispatch',
      [
        hookDelivery.destinationDomain,
        dispatchRecipientBytes32,
        messageBody,
        metadata,
        hookDelivery.hookAddress,
      ],
    );
    const rawQuote = await originProvider.call({
      from: funderAddress,
      to: hookDelivery.mailboxAddress,
      data: quoteData,
    });
    const decodedQuote =
      BRIDGE_INTERFACES.hyperlaneMailbox.decodeFunctionResult(
        'quoteDispatch',
        rawQuote,
      );
    const quotedFee: unknown = decodedQuote[0];
    assert(
      BigNumber.isBigNumber(quotedFee),
      'Mailbox quoteDispatch returned an invalid fee value',
    );
    assert(
      quotedFee.gte(amount),
      `Mailbox quoteDispatch returned ${quotedFee.toString()}, less than bridged value ${amount.toString()}`,
    );

    const data = BRIDGE_INTERFACES.hyperlaneMailbox.encodeFunctionData(
      'dispatch',
      [
        hookDelivery.destinationDomain,
        dispatchRecipientBytes32,
        messageBody,
        metadata,
        hookDelivery.hookAddress,
      ],
    );

    const {
      transaction: preparedTx,
      gasCost,
      assignedNonce,
    } = await populateOriginTxWithGasCost(
      multiProvider,
      originChain,
      funderAddress,
      {
        to: hookDelivery.mailboxAddress,
        value: quotedFee,
        data,
      },
    );

    const preflightOriginBlock = await assertOriginNativeReserve({
      multiProvider,
      stateStore: hookPersistence.stateStore,
      originChain,
      funderAddress,
      destinationChain,
      recipient,
      requiredValue: quotedFee,
      gasCost,
      reserveBufferStr: reserveBuffer,
    });

    return submitTrackedDepositTransaction({
      multiProvider,
      originChain,
      transaction: preparedTx,
      assignedNonce,
      preflightOriginBlock,
      originNativeValue: quotedFee,
      originGasBudget: gasCost,
      approvalTxHashes: [],
      persistence: hookPersistence,
    });
  });
}

async function executeOpStackBridge(params: {
  multiProvider: MultiProvider;
  destinationChain: string;
  bridge: OpStackBridgeConfig;
  recipient: string;
  amount: BigNumber;
  persistence: DepositPersistenceContext;
}): Promise<string[]> {
  const {
    multiProvider,
    destinationChain,
    bridge,
    recipient,
    amount,
    persistence,
  } = params;

  if (bridge.mode === OpStackBridgeMode.HyperlaneHook) {
    assert(bridge.hookDelivery, 'Missing hookDelivery for OP Stack hook mode');
    const txHash = await dispatchViaHyperlaneHook({
      multiProvider,
      originChain: bridge.originChain,
      destinationChain,
      recipient,
      amount,
      reserveBuffer: bridge.originReserveBuffer,
      hookDelivery: bridge.hookDelivery,
      persistence,
    });
    return [txHash];
  }

  const bridgeContract = bridge.bridgeContract;
  assert(
    bridgeContract,
    'Missing bridgeContract for OP Stack canonical bridge mode',
  );
  await assertDeployedContract(
    multiProvider.getProvider(bridge.originChain),
    bridge.originChain,
    bridgeContract,
    'OP Stack bridge contract',
  );

  const funderAddress = await multiProvider.getSignerAddress(
    bridge.originChain,
  );

  const txHash = await withOriginSignerLock(
    bridge.originChain,
    funderAddress,
    async () => {
      const data =
        bridge.mode === OpStackBridgeMode.OptimismPortal
          ? BRIDGE_INTERFACES.optimismPortal.encodeFunctionData(
              'depositTransaction',
              [recipient, amount, bridge.l2GasLimit, false, '0x'],
            )
          : BRIDGE_INTERFACES.l1StandardBridge.encodeFunctionData(
              'depositETHTo',
              [recipient, bridge.l2GasLimit, '0x'],
            );

      const {
        transaction: preparedTx,
        gasCost,
        assignedNonce,
      } = await populateOriginTxWithGasCost(
        multiProvider,
        bridge.originChain,
        funderAddress,
        {
          to: bridgeContract,
          value: amount,
          data,
        },
      );

      const preflightOriginBlock = await assertOriginNativeReserve({
        multiProvider,
        stateStore: persistence.stateStore,
        originChain: bridge.originChain,
        funderAddress,
        destinationChain,
        recipient,
        requiredValue: amount,
        gasCost,
        reserveBufferStr: bridge.originReserveBuffer,
      });
      return submitTrackedDepositTransaction({
        preflightOriginBlock,
        multiProvider,
        originChain: bridge.originChain,
        transaction: preparedTx,
        assignedNonce,
        originNativeValue: amount,
        originGasBudget: gasCost,
        approvalTxHashes: [],
        persistence,
      });
    },
  );

  return [txHash];
}

async function executeArbitrumOrbitBridge(params: {
  multiProvider: MultiProvider;
  destinationChain: string;
  bridge: ArbitrumOrbitBridgeConfig;
  recipient: string;
  amount: BigNumber;
  originDecimals: number;
  persistence: DepositPersistenceContext;
}): Promise<string[]> {
  const {
    multiProvider,
    destinationChain,
    bridge,
    recipient,
    amount,
    originDecimals,
    persistence,
  } = params;

  if (bridge.mode === ArbitrumOrbitBridgeMode.HyperlaneHook) {
    assert(
      bridge.hookDelivery,
      'Missing hookDelivery for Arbitrum Orbit hook mode',
    );
    const txHash = await dispatchViaHyperlaneHook({
      multiProvider,
      originChain: bridge.originChain,
      destinationChain,
      recipient,
      amount,
      reserveBuffer: bridge.originReserveBuffer,
      hookDelivery: bridge.hookDelivery,
      persistence,
    });
    return [txHash];
  }

  const inboxAddress = bridge.inboxAddress;
  assert(
    inboxAddress,
    'Missing inboxAddress for Arbitrum Orbit canonical Inbox mode',
  );
  const originProvider = multiProvider.getProvider(bridge.originChain);
  await assertDeployedContract(
    originProvider,
    bridge.originChain,
    inboxAddress,
    'Arbitrum Orbit Inbox contract',
  );

  const funderAddress = await multiProvider.getSignerAddress(
    bridge.originChain,
  );

  if (bridge.mode === ArbitrumOrbitBridgeMode.Erc20Inbox) {
    const originGasToken = bridge.originGasToken;
    assert(
      originGasToken,
      'Missing originGasToken for Arbitrum Orbit erc20Inbox mode',
    );
    await assertDeployedContract(
      originProvider,
      bridge.originChain,
      originGasToken.address,
      'Arbitrum Orbit origin ERC20 gas token',
    );
    await verifyArbitrumErc20InboxTokenConfig({
      originProvider,
      originChain: bridge.originChain,
      inboxAddress,
      expectedTokenAddress: originGasToken.address,
      expectedDecimals: originGasToken.decimals,
    });

    return withOriginSignerLock(bridge.originChain, funderAddress, async () => {
      const isSelfDeposit = eqAddress(recipient, funderAddress);
      const l2CallValue18 = scaleUnitsFloor(amount, originDecimals, 18);
      const maxSubmissionCost = BigNumber.from(bridge.maxSubmissionCostWei);
      const maxFeePerGas = BigNumber.from(bridge.maxFeePerGasWei);
      const l2TotalFee18 = l2CallValue18
        .add(maxSubmissionCost)
        .add(BigNumber.from(bridge.l2GasLimit).mul(maxFeePerGas));

      const requiredTokenAmount = isSelfDeposit
        ? amount
        : scaleUnitsCeil(l2TotalFee18, 18, originDecimals);

      const token = ERC20__factory.connect(
        originGasToken.address,
        originProvider,
      );
      const tokenBalance = await token.balanceOf(funderAddress);
      if (tokenBalance.lt(requiredTokenAmount)) {
        throw new Error(
          `Insufficient ERC20 gas token balance on ${bridge.originChain}: has ${ethers.utils.formatUnits(tokenBalance, originDecimals)}, needs ${ethers.utils.formatUnits(requiredTokenAmount, originDecimals)}`,
        );
      }

      const approvalTxHashes: string[] = [];
      const allowance = await token.allowance(funderAddress, inboxAddress);
      if (allowance.lt(requiredTokenAmount)) {
        if (!allowance.isZero()) {
          const resetRawTx = await token.populateTransaction.approve(
            inboxAddress,
            BigNumber.from(0),
          );
          const {
            transaction: resetPreparedTx,
            gasCost: resetGasCost,
            feePerGas: resetFeePerGas,
          } = await populateOriginTxWithGasCost(
            multiProvider,
            bridge.originChain,
            funderAddress,
            resetRawTx,
          );
          const preflightGasBudget = resetGasCost
            .add(ERC20_APPROVE_GAS_ESTIMATE.mul(resetFeePerGas))
            .add(ERC20_INBOX_DEPOSIT_GAS_ESTIMATE.mul(resetFeePerGas));

          await assertOriginNativeReserve({
            multiProvider,
            stateStore: persistence.stateStore,
            originChain: bridge.originChain,
            funderAddress,
            destinationChain,
            recipient,
            requiredValue: BigNumber.from(0),
            gasCost: preflightGasBudget,
            reserveBufferStr: bridge.originReserveBuffer,
          });

          const resetReceipt = await multiProvider.sendTransaction(
            bridge.originChain,
            resetPreparedTx,
          );
          approvalTxHashes.push(resetReceipt.transactionHash);
        }

        const approveRawTx = await token.populateTransaction.approve(
          inboxAddress,
          requiredTokenAmount,
        );
        const {
          transaction: approvePreparedTx,
          gasCost: approveGasCost,
          feePerGas: approveFeePerGas,
        } = await populateOriginTxWithGasCost(
          multiProvider,
          bridge.originChain,
          funderAddress,
          approveRawTx,
        );

        await assertOriginNativeReserve({
          multiProvider,
          stateStore: persistence.stateStore,
          originChain: bridge.originChain,
          funderAddress,
          destinationChain,
          recipient,
          requiredValue: BigNumber.from(0),
          gasCost: approveGasCost.add(
            ERC20_INBOX_DEPOSIT_GAS_ESTIMATE.mul(approveFeePerGas),
          ),
          reserveBufferStr: bridge.originReserveBuffer,
        });

        const approveReceipt = await multiProvider.sendTransaction(
          bridge.originChain,
          approvePreparedTx,
        );
        approvalTxHashes.push(approveReceipt.transactionHash);
      }

      const depositData = isSelfDeposit
        ? BRIDGE_INTERFACES.arbitrumErc20Inbox.encodeFunctionData(
            'depositERC20',
            [amount],
          )
        : BRIDGE_INTERFACES.arbitrumErc20Inbox.encodeFunctionData(
            'createRetryableTicket',
            [
              recipient,
              l2CallValue18,
              maxSubmissionCost,
              funderAddress,
              funderAddress,
              bridge.l2GasLimit,
              maxFeePerGas,
              requiredTokenAmount,
              '0x',
            ],
          );

      const {
        transaction: depositPreparedTx,
        gasCost: depositGasCost,
        assignedNonce,
      } = await populateOriginTxWithGasCost(
        multiProvider,
        bridge.originChain,
        funderAddress,
        {
          to: inboxAddress,
          value: BigNumber.from(0),
          data: depositData,
        },
      );

      const preflightOriginBlock = await assertOriginNativeReserve({
        multiProvider,
        stateStore: persistence.stateStore,
        originChain: bridge.originChain,
        funderAddress,
        destinationChain,
        recipient,
        requiredValue: BigNumber.from(0),
        gasCost: depositGasCost,
        reserveBufferStr: bridge.originReserveBuffer,
      });

      const depositTxHash = await submitTrackedDepositTransaction({
        multiProvider,
        originChain: bridge.originChain,
        transaction: depositPreparedTx,
        assignedNonce,
        preflightOriginBlock,
        originNativeValue: BigNumber.from(0),
        originGasBudget: depositGasCost,
        approvalTxHashes,
        persistence,
      });

      return [...approvalTxHashes, depositTxHash];
    });
  }

  return withOriginSignerLock(bridge.originChain, funderAddress, async () => {
    if (
      bridge.mode === ArbitrumOrbitBridgeMode.EthInbox &&
      eqAddress(recipient, funderAddress)
    ) {
      const data =
        BRIDGE_INTERFACES.arbitrumInbox.encodeFunctionData('depositEth');
      const {
        transaction: preparedTx,
        gasCost,
        assignedNonce,
      } = await populateOriginTxWithGasCost(
        multiProvider,
        bridge.originChain,
        funderAddress,
        {
          to: inboxAddress,
          value: amount,
          data,
        },
      );

      const preflightOriginBlock = await assertOriginNativeReserve({
        multiProvider,
        stateStore: persistence.stateStore,
        originChain: bridge.originChain,
        funderAddress,
        destinationChain,
        recipient,
        requiredValue: amount,
        gasCost,
        reserveBufferStr: bridge.originReserveBuffer,
      });
      const txHash = await submitTrackedDepositTransaction({
        preflightOriginBlock,
        multiProvider,
        originChain: bridge.originChain,
        transaction: preparedTx,
        assignedNonce,
        originNativeValue: amount,
        originGasBudget: gasCost,
        approvalTxHashes: [],
        persistence,
      });
      return [txHash];
    }

    // Direct recipient funding (or ethInbox when recipient differs from origin signer)
    // uses createRetryableTicket so L2 value lands directly at the recipient address.
    const maxSubmissionCost = BigNumber.from(bridge.maxSubmissionCostWei);
    const maxFeePerGas = BigNumber.from(bridge.maxFeePerGasWei);
    const totalCallValue = amount
      .add(maxSubmissionCost)
      .add(BigNumber.from(bridge.l2GasLimit).mul(maxFeePerGas));

    const data = BRIDGE_INTERFACES.arbitrumInbox.encodeFunctionData(
      'createRetryableTicket',
      [
        recipient,
        amount,
        maxSubmissionCost,
        funderAddress,
        funderAddress,
        bridge.l2GasLimit,
        maxFeePerGas,
        '0x',
      ],
    );

    const {
      transaction: preparedTx,
      gasCost,
      assignedNonce,
    } = await populateOriginTxWithGasCost(
      multiProvider,
      bridge.originChain,
      funderAddress,
      {
        to: inboxAddress,
        value: totalCallValue,
        data,
      },
    );

    const preflightOriginBlock = await assertOriginNativeReserve({
      multiProvider,
      stateStore: persistence.stateStore,
      originChain: bridge.originChain,
      funderAddress,
      destinationChain,
      recipient,
      requiredValue: totalCallValue,
      gasCost,
      reserveBufferStr: bridge.originReserveBuffer,
    });
    const txHash = await submitTrackedDepositTransaction({
      preflightOriginBlock,
      multiProvider,
      originChain: bridge.originChain,
      transaction: preparedTx,
      assignedNonce,
      originNativeValue: totalCallValue,
      originGasBudget: gasCost,
      approvalTxHashes: [],
      persistence,
    });
    return [txHash];
  });
}

export async function bridgeKeyFunding(params: {
  multiProvider: MultiProvider;
  destinationChain: string;
  bridge: BridgeConfig;
  recipient: string;
  shortfallAmount: BigNumber;
  destinationDecimals: number;
  baselineDestinationBalance?: BigNumber;
  stateStore?: BridgeStateStore;
  recipientLockHeld?: boolean;
  logger: Logger;
}): Promise<BridgeFundingResult | null> {
  const {
    multiProvider,
    destinationChain,
    bridge,
    recipient,
    shortfallAmount,
    destinationDecimals,
    baselineDestinationBalance,
    stateStore,
    recipientLockHeld,
    logger,
  } = params;

  const run = async (): Promise<BridgeFundingResult | null> => {
    const currentDestBalance =
      baselineDestinationBalance ??
      (await multiProvider.getProvider(destinationChain).getBalance(recipient));

    if (stateStore) {
      let activeAttempt: PersistedBridgeAttempt | undefined;
      try {
        activeAttempt = await reconcilePendingBridgeAttempt({
          multiProvider,
          stateStore,
          destinationChain,
          recipient,
          bridge,
          logger,
        });
      } catch (error) {
        logger.warn(
          { error, destinationChain, recipient },
          'Failed to reconcile pending bridge attempt in bridgeKeyFunding; retaining stored attempt',
        );
        activeAttempt = await stateStore.get(destinationChain, recipient);
      }

      if (activeAttempt) {
        logger.info(
          {
            originChain: activeAttempt.originChain,
            destinationChain,
            depositTxHash: activeAttempt.depositTxHash,
            phase: activeAttempt.phase,
          },
          'Pending bridge transfer still in transit for recipient, skipping duplicate bridge',
        );
        return null;
      }
    }

    const originDecimals = getBridgeDecimals(bridge, destinationDecimals);
    const minThresholdOrigin = ethers.utils.parseUnits(
      normalizeDecimalAmountString(bridge.minBridgeThreshold),
      originDecimals,
    );

    const commonDecimals = Math.max(destinationDecimals, originDecimals);
    const shortfallCommon = scaleUnitsFloor(
      shortfallAmount,
      destinationDecimals,
      commonDecimals,
    );
    const minThresholdCommon = scaleUnitsFloor(
      minThresholdOrigin,
      originDecimals,
      commonDecimals,
    );

    if (shortfallCommon.lt(minThresholdCommon)) {
      logger.warn(
        {
          shortfall: ethers.utils.formatUnits(
            shortfallAmount,
            destinationDecimals,
          ),
          minBridgeThreshold: bridge.minBridgeThreshold,
        },
        'Bridge shortfall below minBridgeThreshold, skipping cross-chain bridge',
      );
      return null;
    }

    const maxAmountOrigin = ethers.utils.parseUnits(
      normalizeDecimalAmountString(bridge.maxBridgeAmount),
      originDecimals,
    );
    const shortfallOrigin = scaleUnitsCeil(
      shortfallAmount,
      destinationDecimals,
      originDecimals,
    );
    const bridgedOriginAmount = shortfallOrigin.gt(maxAmountOrigin)
      ? maxAmountOrigin
      : shortfallOrigin;
    const bridgedDestinationAmount = scaleUnitsFloor(
      bridgedOriginAmount,
      originDecimals,
      destinationDecimals,
    );

    if (bridgedOriginAmount.isZero() || bridgedDestinationAmount.isZero()) {
      logger.warn(
        {
          destinationChain,
          recipient,
          maxBridgeAmount: bridge.maxBridgeAmount,
        },
        'Computed bridged credit is zero after applying maxBridgeAmount, skipping deposit',
      );
      return null;
    }

    const funderAddress = await multiProvider.getSignerAddress(
      bridge.originChain,
    );

    logger.info(
      {
        originChain: bridge.originChain,
        destinationChain,
        stack: bridge.stack,
        mode: bridge.mode,
        recipient,
        bridgedAmount: ethers.utils.formatUnits(
          bridgedOriginAmount,
          originDecimals,
        ),
      },
      'Bridging funds from origin chain',
    );

    const persistence: DepositPersistenceContext = {
      stateStore,
      destinationChain,
      recipient,
      funderAddress,
      bridge,
      bridgedDestinationAmount,
      baselineDestinationBalance: currentDestBalance,
    };

    const txHashes =
      bridge.stack === BridgeStack.OpStack
        ? await executeOpStackBridge({
            multiProvider,
            destinationChain,
            bridge,
            recipient,
            amount: bridgedOriginAmount,
            persistence,
          })
        : await executeArbitrumOrbitBridge({
            multiProvider,
            destinationChain,
            bridge,
            recipient,
            amount: bridgedOriginAmount,
            originDecimals,
            persistence,
          });

    logger.info(
      {
        originChain: bridge.originChain,
        destinationChain,
        txHashes,
      },
      'Cross-chain bridge funding submitted',
    );

    return { bridgedAmount: bridgedDestinationAmount, txHashes };
  };

  return recipientLockHeld
    ? run()
    : withRecipientBridgeLock(destinationChain, recipient, run);
}
