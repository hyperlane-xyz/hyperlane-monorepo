import { expect } from 'chai';
import { RpcProvider } from 'starknet';

import { AltVM, ProtocolType } from '@hyperlane-xyz/provider-sdk';
import { assert } from '@hyperlane-xyz/utils';

import { normalizeStarknetAddressSafe } from '../contracts.js';
import { StarknetAnnotatedTx, StarknetTxReceipt } from '../types.js';

import { StarknetSigner } from './signer.js';

const TEST_METADATA = {
  name: 'starknetsepolia',
  protocol: ProtocolType.Starknet,
  chainId: 'SN_SEPOLIA',
  domainId: 421614,
  rpcUrls: [{ http: 'http://localhost:9545' }],
  nativeToken: {
    name: 'Ether',
    symbol: 'ETH',
    decimals: 18,
    denom: '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d',
  },
};

class StarknetSignerTestHarness extends StarknetSigner {
  capturedBatch?: StarknetAnnotatedTx[];
  capturedTx?: StarknetAnnotatedTx;
  capturedRemoteTransferToken?: AltVM.ResGetToken;
  getTokenCalls = 0;
  testTokenType: AltVM.TokenType = AltVM.TokenType.native;
  tokenDenom = TEST_METADATA.nativeToken.denom;

  constructor() {
    super(
      new RpcProvider({ nodeUrl: 'http://localhost:9545' }),
      TEST_METADATA,
      ['http://localhost:9545'],
      '0x123',
      '0x1111111111111111111111111111111111111111111111111111111111111111',
    );
  }

  override async getToken(): Promise<AltVM.ResGetToken> {
    this.getTokenCalls += 1;
    return {
      address: '0xabc',
      owner: this.getSignerAddress(),
      tokenType: this.testTokenType,
      mailboxAddress: '0x1',
      ismAddress: '0x0',
      hookAddress: '0x0',
      denom: this.tokenDenom,
      name: 'Ether',
      symbol: 'ETH',
      decimals: 18,
    };
  }

  protected override async buildRemoteTransferTransaction(
    _req: AltVM.ReqRemoteTransfer,
    tokenInfo?: AltVM.ResGetToken,
  ): Promise<StarknetAnnotatedTx> {
    this.capturedRemoteTransferToken = tokenInfo;
    return {
      kind: 'invoke',
      contractAddress: '0xabc',
      entrypoint: 'transfer_remote',
      calldata: ['0x1'],
    };
  }

  override async sendAndConfirmBatchTransactions(
    transactions: StarknetAnnotatedTx[],
  ): Promise<StarknetTxReceipt> {
    this.capturedBatch = transactions;
    return { transactionHash: '0x1' };
  }

  override async sendAndConfirmTransaction(
    transaction: StarknetAnnotatedTx,
  ): Promise<StarknetTxReceipt> {
    this.capturedTx = transaction;
    return { transactionHash: '0x1', contractAddress: '0xabc' };
  }
}

describe('StarknetSigner getProvider', () => {
  it('returns the signer itself', () => {
    const signer = new StarknetSignerTestHarness();

    expect(signer.getProvider()).to.equal(signer);
  });
});

describe('StarknetSigner remoteTransfer', () => {
  it('batches native token approval before transfer', async () => {
    const signer = new StarknetSignerTestHarness();

    await signer.remoteTransfer({
      tokenAddress: '0xabc',
      destinationDomainId: 1234,
      recipient: '0x456',
      amount: '1',
      gasLimit: '200000',
      maxFee: {
        denom: TEST_METADATA.nativeToken.denom,
        amount: '2',
      },
    });

    expect(signer.capturedTx).to.equal(undefined);
    expect(signer.capturedBatch).to.have.length(2);
    expect(signer.capturedBatch?.[0]?.kind).to.equal('invoke');
    expect(signer.capturedBatch?.[0]?.contractAddress).to.equal(
      TEST_METADATA.nativeToken.denom,
    );
    expect(signer.capturedBatch?.[0]?.entrypoint).to.equal('approve');
    expect(signer.capturedBatch?.[1]).to.deep.equal({
      kind: 'invoke',
      contractAddress: '0xabc',
      entrypoint: 'transfer_remote',
      calldata: ['0x1'],
    });
    expect(signer.getTokenCalls).to.equal(1);
    expect(signer.capturedRemoteTransferToken?.tokenType).to.equal(
      AltVM.TokenType.native,
    );
  });

  it('batches collateral token approval before transfer', async () => {
    const signer = new StarknetSignerTestHarness();
    signer.testTokenType = AltVM.TokenType.collateral;
    signer.tokenDenom =
      '0x999999999999999999999999999999999999999999999999999999999999999';

    await signer.remoteTransfer({
      tokenAddress: '0xabc',
      destinationDomainId: 1234,
      recipient: '0x456',
      amount: '1',
      gasLimit: '200000',
      maxFee: {
        denom: TEST_METADATA.nativeToken.denom,
        amount: '2',
      },
    });

    expect(signer.capturedTx).to.equal(undefined);
    expect(signer.capturedBatch).to.have.length(3);
    expect(signer.capturedBatch?.[0]?.kind).to.equal('invoke');
    expect(signer.capturedBatch?.[0]?.contractAddress).to.equal(
      normalizeStarknetAddressSafe(signer.tokenDenom),
    );
    expect(signer.capturedBatch?.[0]?.entrypoint).to.equal('approve');
    expect(signer.capturedBatch?.[1]?.kind).to.equal('invoke');
    expect(signer.capturedBatch?.[1]?.contractAddress).to.equal(
      TEST_METADATA.nativeToken.denom,
    );
    expect(signer.capturedBatch?.[1]?.entrypoint).to.equal('approve');
    expect(signer.getTokenCalls).to.equal(1);
    expect(signer.capturedRemoteTransferToken?.denom).to.equal(
      signer.tokenDenom,
    );
  });

  it('batches fee token approval before synthetic transfer', async () => {
    const signer = new StarknetSignerTestHarness();
    signer.testTokenType = AltVM.TokenType.synthetic;

    await signer.remoteTransfer({
      tokenAddress: '0xabc',
      destinationDomainId: 1234,
      recipient: '0x456',
      amount: '1',
      gasLimit: '200000',
      maxFee: {
        denom: TEST_METADATA.nativeToken.denom,
        amount: '2',
      },
    });

    expect(signer.capturedTx).to.equal(undefined);
    expect(signer.capturedBatch).to.have.length(2);
    expect(signer.capturedBatch?.[0]?.kind).to.equal('invoke');
    expect(signer.capturedBatch?.[0]?.contractAddress).to.equal(
      TEST_METADATA.nativeToken.denom,
    );
    expect(signer.capturedBatch?.[0]?.entrypoint).to.equal('approve');
    expect(signer.getTokenCalls).to.equal(1);
    expect(signer.capturedRemoteTransferToken?.tokenType).to.equal(
      AltVM.TokenType.synthetic,
    );
  });

  it('merges collateral and fee approvals when both use the same token', async () => {
    const signer = new StarknetSignerTestHarness();
    signer.testTokenType = AltVM.TokenType.collateral;
    signer.tokenDenom = TEST_METADATA.nativeToken.denom;

    await signer.remoteTransfer({
      tokenAddress: '0xabc',
      destinationDomainId: 1234,
      recipient: '0x456',
      amount: '1',
      gasLimit: '200000',
      maxFee: {
        denom: TEST_METADATA.nativeToken.denom,
        amount: '2',
      },
    });

    expect(signer.capturedTx).to.equal(undefined);
    expect(signer.capturedBatch).to.have.length(2);
    expect(signer.capturedBatch?.[0]?.kind).to.equal('invoke');
    expect(signer.capturedBatch?.[0]?.contractAddress).to.equal(
      TEST_METADATA.nativeToken.denom,
    );
    expect(signer.capturedBatch?.[0]?.entrypoint).to.equal('approve');
    expect(signer.capturedBatch?.[1]).to.deep.equal({
      kind: 'invoke',
      contractAddress: '0xabc',
      entrypoint: 'transfer_remote',
      calldata: ['0x1'],
    });
    expect(signer.getTokenCalls).to.equal(1);
    expect(signer.capturedRemoteTransferToken?.denom).to.equal(
      TEST_METADATA.nativeToken.denom,
    );
  });
});

describe('StarknetSigner sendAndConfirmTransaction', () => {
  class ReceiptCheckingSigner extends StarknetSigner {
    constructor() {
      super(
        new RpcProvider({ nodeUrl: 'http://localhost:9545' }),
        TEST_METADATA,
        ['http://localhost:9545'],
        '0x123',
        '0x1111111111111111111111111111111111111111111111111111111111111111',
      );
    }
  }

  it('throws when Starknet returns a reverted receipt', async () => {
    const signer = new ReceiptCheckingSigner();
    Reflect.set(signer as object, 'account', {
      execute: async () => ({ transaction_hash: '0xdead' }),
      waitForTransaction: async () => ({
        statusReceipt: 'reverted',
        value: { revert_reason: 'boom' },
        isSuccess: () => false,
        isReverted: () => true,
        isError: () => false,
      }),
    });

    let error: unknown;
    try {
      await signer.sendAndConfirmTransaction({
        kind: 'invoke',
        contractAddress: '0xabc',
        entrypoint: 'transfer',
        calldata: [],
      });
    } catch (caughtError) {
      error = caughtError;
    }

    expect(String(error)).to.include('reverted');
    expect(String(error)).to.include('boom');
  });

  it('rejects a v0.8 transaction with REJECTED finality immediately', async () => {
    const signer = await StarknetSigner.connectWithSigner(
      {
        ...TEST_METADATA,
        rpcUrls: [{ http: 'https://rpc.example/rpc/v0_8' }],
      },
      '0x1',
      { accountAddress: '0x123' },
    );
    const account = Reflect.get(signer, 'account') as {
      channel: object;
    };
    Reflect.set(account, 'execute', async () => ({
      transaction_hash: '0xdead',
    }));
    Reflect.set(account.channel, 'transactionRetryIntervalFallback', 0);
    Reflect.set(account.channel, 'getTransactionStatus', async () => ({
      finality_status: 'REJECTED',
    }));

    let error: unknown;
    try {
      await signer.sendAndConfirmTransaction({
        kind: 'invoke',
        contractAddress: '0xabc',
        entrypoint: 'transfer',
        calldata: [],
      });
    } catch (caughtError) {
      error = caughtError;
    }

    expect(signer.getRawProvider().readSpecVersion()).to.equal('0.8.1');
    expect(String(error)).to.include('REJECTED');
    expect(String(error)).not.to.include('timed-out');
  });
});

describe('StarknetSigner sendAndConfirmBatchTransactions', () => {
  /** Records the multicalls and the deploys it sends, in order. */
  class SendRecordingSigner extends StarknetSigner {
    readonly sent: string[] = [];

    constructor() {
      super(
        new RpcProvider({ nodeUrl: 'http://localhost:9545' }),
        TEST_METADATA,
        ['http://localhost:9545'],
        '0x123',
        '0x1111111111111111111111111111111111111111111111111111111111111111',
      );
      Reflect.set(this, 'account', {
        execute: async (calls: Array<{ entrypoint: string }>) => {
          this.sent.push(
            `invoke:${calls.map(({ entrypoint }) => entrypoint).join(',')}`,
          );
          return { transaction_hash: `0x${this.sent.length}` };
        },
        waitForTransaction: async () => ({ isSuccess: () => true }),
      });
    }

    override async sendAndConfirmTransaction(
      transaction: StarknetAnnotatedTx,
    ): Promise<StarknetTxReceipt> {
      assert(transaction.kind === 'deploy', 'Expected only deploys here');
      this.sent.push(`deploy:${transaction.contractName}`);
      return { transactionHash: `0x${this.sent.length}` };
    }
  }

  function invoke(entrypoint: string): StarknetAnnotatedTx {
    return {
      kind: 'invoke',
      contractAddress: '0xabc',
      entrypoint,
      calldata: [],
    };
  }

  function deploy(contractName: string): StarknetAnnotatedTx {
    return { kind: 'deploy', contractName, constructorArgs: [] };
  }

  interface Case {
    name: string;
    transactions: StarknetAnnotatedTx[];
    sent: string[];
  }

  const cases: Case[] = [
    {
      name: 'sends a single deploy on its own',
      transactions: [deploy('mailbox')],
      sent: ['deploy:mailbox'],
    },
    {
      name: 'sends the invokes around a deploy in order',
      transactions: [
        invoke('a'),
        invoke('b'),
        deploy('ism'),
        invoke('c'),
        deploy('hook'),
      ],
      sent: ['invoke:a,b', 'deploy:ism', 'invoke:c', 'deploy:hook'],
    },
    {
      name: 'sends invokes only as one multicall',
      transactions: [invoke('a'), invoke('b'), invoke('c')],
      sent: ['invoke:a,b,c'],
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const signer = new SendRecordingSigner();

      const receipt = await signer.sendAndConfirmBatchTransactions(
        c.transactions,
      );

      expect(signer.sent).to.deep.equal(c.sent);
      expect(receipt.transactionHash).to.equal(`0x${c.sent.length}`);
    });
  }

  it('rejects a batch with a transaction of another kind before sending any', async () => {
    const signer = new SendRecordingSigner();
    const declare = JSON.parse('{"kind":"declare","contractName":"mailbox"}');

    let error: unknown;
    try {
      await signer.sendAndConfirmBatchTransactions([invoke('a'), declare]);
    } catch (caughtError) {
      error = caughtError;
    }

    assert(error instanceof Error, 'Expected the batch to be rejected');
    expect(error.message).to.equal(
      'Unsupported Starknet transaction kind "declare"',
    );
    expect(signer.sent).to.deep.equal([]);
  });

  it('rejects an empty batch', async () => {
    const signer = new SendRecordingSigner();

    let error: unknown;
    try {
      await signer.sendAndConfirmBatchTransactions([]);
    } catch (caughtError) {
      error = caughtError;
    }

    assert(error instanceof Error, 'Expected the empty batch to be rejected');
    expect(error.message).to.equal(
      'Expected at least one Starknet transaction to send',
    );
    expect(signer.sent).to.deep.equal([]);
  });
});
