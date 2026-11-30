import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from '@solana/web3.js';
import { expect } from 'chai';
import { ethers } from 'ethers';

import {
  buildSealevelIcaCall,
  buildSealevelToEvmIcaInstruction,
  deriveSealevelInterchainAccount,
  encodeEvmToSealevelIcaCallRemote,
} from './SealevelInterchainAccount.js';

const programId = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const owner = '0x1Cfd6A81E98dE59e3EeB3Ae35c3cb13fCB586e1e';
const originRouter = '0xC00b94c115742f711a6F9EA90373c33e9B72A4A9';
const identity = { programId, originDomain: 1, owner, originRouter };

describe('Sealevel ICA call builders', () => {
  const ica = deriveSealevelInterchainAccount(identity);

  it('derives the router PDA using origin big-endian and zero ISM/salt', () => {
    const [expected] = PublicKey.findProgramAddressSync(
      [
        Buffer.from('ica'),
        Buffer.from([0, 0, 0, 1]),
        Buffer.from(ethers.utils.arrayify(ethers.utils.hexZeroPad(owner, 32))),
        Buffer.from(
          ethers.utils.arrayify(ethers.utils.hexZeroPad(originRouter, 32)),
        ),
        Buffer.alloc(32),
        Buffer.alloc(32),
      ],
      programId,
    );
    expect(ica.toBase58()).to.equal(expected.toBase58());
    expect(
      deriveSealevelInterchainAccount({
        ...identity,
        originDomain: 2,
      }).toBase58(),
    ).not.to.equal(ica.toBase58());
  });

  it('rejects a nonzero destination ISM that the SVM router cannot handle', () => {
    expect(() =>
      deriveSealevelInterchainAccount({
        ...identity,
        ism: ethers.utils.hexZeroPad('0x01', 32),
      }),
    ).to.throw('requires the zero ISM');
    expect(
      deriveSealevelInterchainAccount({
        ...identity,
        ism: ethers.constants.AddressZero,
      }).equals(ica),
    ).to.equal(true);
  });

  it('encodes a native instruction as Borsh and Solidity CALLS calldata', () => {
    const recipient = new PublicKey(
      'SysvarRent111111111111111111111111111111111',
    );
    const instruction = SystemProgram.transfer({
      fromPubkey: ica,
      toPubkey: recipient,
      lamports: 5,
    });
    const call = buildSealevelIcaCall(ica, instruction);
    const borsh = Buffer.from(ethers.utils.arrayify(call.data));
    expect(call.to).to.equal(
      ethers.utils.hexlify(SystemProgram.programId.toBuffer()),
    );
    expect(call.value).to.equal(0);
    expect(borsh.readUInt32LE(0)).to.equal(2);
    expect(borsh.subarray(4, 36)).to.deep.equal(ica.toBuffer());
    expect([...borsh.subarray(36, 38)]).to.deep.equal([1, 1]);
    expect(borsh.subarray(38, 70)).to.deep.equal(recipient.toBuffer());
    expect([...borsh.subarray(70, 72)]).to.deep.equal([0, 1]);
    expect(borsh.readUInt32LE(72)).to.equal(instruction.data.length);
    expect(borsh.subarray(76)).to.deep.equal(instruction.data);

    const calldata = encodeEvmToSealevelIcaCallRemote({
      destinationDomain: 1399811149,
      destinationRouter: programId,
      ica,
      instructions: [instruction],
    });
    const router = new ethers.utils.Interface([
      'function callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32 to,uint256 value,bytes data)[])',
    ]);
    const decoded = router.decodeFunctionData(
      'callRemoteWithOverrides',
      calldata,
    );
    expect(decoded[0]).to.equal(1399811149);
    expect(decoded[1]).to.equal(ethers.utils.hexlify(programId.toBuffer()));
    expect(decoded[2]).to.equal(ethers.constants.HashZero);
    expect(decoded[3][0].to).to.equal(call.to);
    expect(decoded[3][0].value.toNumber()).to.equal(0);
    expect(decoded[3][0].data).to.equal(call.data);
  });

  it('rejects a foreign signer before creating EVM calldata', () => {
    const instruction = new TransactionInstruction({
      programId: SystemProgram.programId,
      keys: [{ pubkey: PublicKey.default, isSigner: true, isWritable: false }],
      data: Buffer.alloc(0),
    });
    expect(() => buildSealevelIcaCall(ica, instruction)).to.throw(
      'Only the ICA may sign',
    );
  });

  it('uses the salted EVM overload when the ICA has a user salt', () => {
    const salt = ethers.utils.hexZeroPad('0x05', 32);
    const saltedIca = deriveSealevelInterchainAccount({ ...identity, salt });
    expect(saltedIca.equals(ica)).to.equal(false);
    const instruction = new TransactionInstruction({
      programId: SystemProgram.programId,
      keys: [],
      data: Buffer.alloc(0),
    });
    const calldata = encodeEvmToSealevelIcaCallRemote({
      destinationDomain: 1399811149,
      destinationRouter: programId,
      ica: saltedIca,
      instructions: [instruction],
      salt,
    });
    const router = new ethers.utils.Interface([
      'function callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32 to,uint256 value,bytes data)[],bytes32)',
    ]);
    const decoded = router.decodeFunctionData(
      'callRemoteWithOverrides',
      calldata,
    );
    expect(decoded[4]).to.equal(salt);
  });

  it('uses the six-argument EVM overload for hook metadata with zero salt', () => {
    const instruction = new TransactionInstruction({
      programId: SystemProgram.programId,
      keys: [],
      data: Buffer.alloc(0),
    });
    const calldata = encodeEvmToSealevelIcaCallRemote({
      destinationDomain: 1,
      destinationRouter: programId,
      ica,
      instructions: [instruction],
      hookMetadata: '0x1234',
    });
    const router = new ethers.utils.Interface([
      'function callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32 to,uint256 value,bytes data)[],bytes,bytes32)',
    ]);
    const decoded = router.decodeFunctionData(
      'callRemoteWithOverrides',
      calldata,
    );
    expect(decoded[4]).to.equal('0x1234');
    expect(decoded[5]).to.equal(ethers.constants.HashZero);
  });

  it('builds the SVM dispatch instruction with Rust Borsh layout and mailbox accounts', () => {
    const ownerKey = new PublicKey(
      'SysvarRent111111111111111111111111111111111',
    );
    const mailbox = SystemProgram.programId;
    const uniqueMessage = PublicKey.default;
    const instruction = buildSealevelToEvmIcaInstruction({
      programId,
      mailbox,
      owner: ownerKey,
      payer: ownerKey,
      uniqueMessage,
      destinationDomain: 11155111,
      destinationRouter: originRouter,
      calls: [{ to: owner, value: 5, data: '0x1234' }],
    });
    const data = instruction.data;
    expect(data[0]).to.equal(1);
    expect(data.readUInt32LE(1)).to.equal(11155111);
    expect(data.subarray(5, 37)).to.deep.equal(
      Buffer.from(
        ethers.utils.arrayify(ethers.utils.hexZeroPad(originRouter, 32)),
      ),
    );
    expect(data.subarray(37, 69)).to.deep.equal(Buffer.alloc(32));
    expect(data.readUInt32LE(69)).to.equal(1);
    expect(data.subarray(73, 105)).to.deep.equal(
      Buffer.from(ethers.utils.arrayify(ethers.utils.hexZeroPad(owner, 32))),
    );
    expect(data[105]).to.equal(5);
    expect(data.subarray(106, 137)).to.deep.equal(Buffer.alloc(31));
    expect(data.readUInt32LE(137)).to.equal(2);
    expect(data.subarray(141, 143)).to.deep.equal(Buffer.from([0x12, 0x34]));
    expect(data.subarray(143)).to.deep.equal(Buffer.alloc(32));
    expect(instruction.keys).to.have.length(10);
    expect(instruction.keys[1].pubkey.equals(ownerKey)).to.equal(true);
    expect(instruction.keys[1].isSigner).to.equal(true);
    expect(instruction.keys[7].isWritable).to.equal(true);
    expect(instruction.keys[8].pubkey.equals(uniqueMessage)).to.equal(true);
    expect(instruction.keys[8].isSigner).to.equal(true);
    expect(
      buildSealevelToEvmIcaInstruction({
        programId,
        mailbox,
        owner: ownerKey,
        payer: ownerKey,
        uniqueMessage,
        destinationDomain: 11155111,
        destinationRouter: originRouter,
        ism: ethers.constants.AddressZero,
        calls: [{ to: owner, data: '0x' }],
      }).data.subarray(37, 69),
    ).to.deep.equal(Buffer.alloc(32));
  });
});
