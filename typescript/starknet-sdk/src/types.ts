import { AnnotatedTx, TxReceipt } from '@hyperlane-xyz/provider-sdk/module';
import type { ContractType } from '@hyperlane-xyz/starknet-core/runtime';
import {
  Call,
  GetTransactionReceiptResponse,
  RawArgs,
  RawArgsArray,
} from 'starknet';

export type StarknetInvokeCall = Omit<Call, 'calldata'> & {
  calldata: RawArgsArray;
};

export type StarknetInvokeTx = AnnotatedTx & {
  kind: 'invoke';
  contractAddress: Call['contractAddress'];
  entrypoint: Call['entrypoint'];
  calldata: RawArgsArray;
  calls?: StarknetInvokeCall[];
};

export type StarknetDeployTx = AnnotatedTx & {
  kind: 'deploy';
  contractName: string;
  contractType?: ContractType;
  constructorArgs: RawArgs;
};

export type StarknetAnnotatedTx = StarknetInvokeTx | StarknetDeployTx;

/**
 * Chain-scoped data passed as the first constructor parameter of writers.
 */
export type StarknetChainConfig = Readonly<{
  chainName: string;
}>;

export type StarknetTxReceipt = TxReceipt & {
  transactionHash: string;
  receipt?: GetTransactionReceiptResponse;
  contractAddress?: string;
};
