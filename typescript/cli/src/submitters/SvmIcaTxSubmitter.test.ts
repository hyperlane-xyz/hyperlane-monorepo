import { AccountRole, address } from '@solana/kit';
import { PublicKey } from '@solana/web3.js';
import { expect } from 'chai';
import { ethers } from 'ethers';

import { TxSubmitterType } from '@hyperlane-xyz/sdk';
import type { AnnotatedSealevelTransaction } from '@hyperlane-xyz/sealevel-sdk';
import { ProtocolType } from '@hyperlane-xyz/utils';

import { createAltVMSigners } from '../context/altvm.js';

import {
  deriveSvmIcaForStrategy,
  encodeSvmIcaTransactions,
} from './SvmIcaTxSubmitter.js';
import {
  type ExtendedIcaSubmitterMetadata,
  ExtendedChainSubmissionStrategySchema,
} from './types.js';

const programId = 'Gcw7tUvAuDorWFEFeiRHW5t7HZKY5WyvuZuTTZj3CR1w';
const owner = '0x3965AC3D295641E452E0ea896a086A9cD7C6C5b6';
const config: ExtendedIcaSubmitterMetadata = {
  type: TxSubmitterType.INTERCHAIN_ACCOUNT,
  chain: 'sepolia',
  destinationChain: 'solanatestnet',
  owner,
  originInterchainAccountRouter: '0x17f00da3De4398418aB701131Fd19627A322D729',
  destinationInterchainAccountRouter: programId,
  internalSubmitter: {
    type: 'file',
    chain: 'sepolia',
    filepath: '/tmp/svm-ica-safe.json',
  },
};

describe('SVM ICA strategy', () => {
  it('rejects a base58 router ID that is not a Solana public key', () => {
    expect(() =>
      ExtendedChainSubmissionStrategySchema.parse({
        solanatestnet: {
          submitter: {
            ...config,
            destinationInterchainAccountRouter: '2'.repeat(32),
          },
        },
      }),
    ).to.throw();
  });

  it('accepts a Solana router address and plans with the ICA PDA', async () => {
    const parsed = ExtendedChainSubmissionStrategySchema.parse({
      solanatestnet: { submitter: config },
    });
    const parsedSubmitter = parsed.solanatestnet.submitter;
    expect(parsedSubmitter.type).to.equal(TxSubmitterType.INTERCHAIN_ACCOUNT);
    if (parsedSubmitter.type === TxSubmitterType.INTERCHAIN_ACCOUNT) {
      expect(parsedSubmitter.destinationInterchainAccountRouter).to.equal(
        programId,
      );
      expect(parsedSubmitter.gasLimit).to.equal(undefined);
    }

    const signers = await createAltVMSigners(
      {
        getChainMetadata: (chain) => ({
          name: chain,
          protocol:
            chain === 'sepolia' ? ProtocolType.Ethereum : ProtocolType.Sealevel,
          chainId: chain === 'sepolia' ? 11155111 : 1399811150,
          domainId: chain === 'sepolia' ? 11155111 : 1399811150,
          rpcUrls: [{ http: 'http://localhost:8899' }],
        }),
      },
      ['solanatestnet'],
      {},
      { solanatestnet: { submitter: config } },
      {
        hasProtocol: () => true,
        getProtocolProvider: () => {
          throw new Error('Planner must not require a local SVM key');
        },
      },
    );
    expect(signers.solanatestnet.getSignerAddress()).to.equal(
      deriveSvmIcaForStrategy(config, 11155111).toBase58(),
    );
  });

  it('encodes a Kit instruction as one EVM ICA message', () => {
    const ica = deriveSvmIcaForStrategy(config, 11155111);
    const txs: AnnotatedSealevelTransaction[] = [
      {
        instructions: [
          {
            programAddress: address('11111111111111111111111111111111'),
            accounts: [
              {
                address: address(ica.toBase58()),
                role: AccountRole.READONLY_SIGNER,
              },
              { address: address(programId), role: AccountRole.WRITABLE },
            ],
            data: new Uint8Array([1, 2]),
          },
        ],
      },
    ];
    const calldata = encodeSvmIcaTransactions({
      txs,
      ica,
      destinationDomain: 1399811150,
      destinationRouter: new PublicKey(programId),
      hookMetadata: '0x1234',
    });
    const router = new ethers.utils.Interface([
      'function callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32 to,uint256 value,bytes data)[],bytes,bytes32)',
    ]);
    const decoded = router.decodeFunctionData(
      'callRemoteWithOverrides',
      calldata,
    );
    expect(decoded[0]).to.equal(1399811150);
    expect(decoded[1]).to.equal(
      ethers.utils.hexlify(new PublicKey(programId).toBuffer()),
    );
    expect(decoded[2]).to.equal(ethers.constants.HashZero);
    expect(decoded[3]).to.have.length(1);
    expect(decoded[4]).to.equal('0x1234');
    expect(decoded[5]).to.equal(ethers.constants.HashZero);
    const borsh = Buffer.from(ethers.utils.arrayify(decoded[3][0].data));
    expect(borsh.readUInt32LE(0)).to.equal(2);
    expect(borsh.subarray(4, 36)).to.deep.equal(ica.toBuffer());
    expect([...borsh.subarray(36, 38)]).to.deep.equal([1, 0]);
  });

  it('rejects a batch larger than the current inline delivery envelope', () => {
    const ica = deriveSvmIcaForStrategy(config, 11155111);
    const txs: AnnotatedSealevelTransaction[] = [
      {
        instructions: [
          {
            programAddress: address(programId),
            accounts: [],
            data: new Uint8Array(512),
          },
        ],
      },
    ];
    expect(() =>
      encodeSvmIcaTransactions({
        txs,
        ica,
        destinationDomain: 1399811150,
        destinationRouter: new PublicKey(programId),
        hookMetadata: '0x',
      }),
    ).to.throw('inline delivery limit');
  });

  it('rejects instructions needing a foreign signer', () => {
    const ica = deriveSvmIcaForStrategy(config, 11155111);
    const txs: AnnotatedSealevelTransaction[] = [
      {
        instructions: [
          {
            programAddress: address(programId),
            accounts: [
              {
                address: address(programId),
                role: AccountRole.READONLY_SIGNER,
              },
            ],
          },
        ],
      },
    ];
    expect(() =>
      encodeSvmIcaTransactions({
        txs,
        ica,
        destinationDomain: 1399811150,
        destinationRouter: new PublicKey(programId),
        hookMetadata: '0x',
      }),
    ).to.throw('Only the ICA may sign');
  });
});
