import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { Wallet } from 'ethers';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';

import { PartialRegistry } from '@hyperlane-xyz/registry';
import {
  EvmHookModule,
  MultiProtocolProvider,
  MultiProvider,
  TestChainName,
  TxSubmitterType,
  testChainMetadata,
} from '@hyperlane-xyz/sdk';
import { ProtocolType } from '@hyperlane-xyz/utils';

import { type WriteCommandContext } from '../context/types.js';
import { writeYamlOrJson } from '../utils/files.js';

import { runHookApply } from './apply.js';

chai.use(chaiAsPromised);

describe('runHookApply', () => {
  const CHAIN = TestChainName.test1;
  // Deterministic hardhat/anvil accounts 1 and 2.
  const KEY_1 =
    '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
  const KEY_1_ADDRESS = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const KEY_2_ADDRESS = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

  let directory: string;
  let context: WriteCommandContext;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-apply-'));
    const signer = Wallet.createRandom();
    const multiProvider = new MultiProvider(testChainMetadata);
    multiProvider.setSharedSigner(signer);
    context = {
      altVmSigners: {},
      altVmProviders: {},
      chainMetadata: testChainMetadata,
      key: {},
      multiProtocolProvider: new MultiProtocolProvider(testChainMetadata),
      multiProvider,
      registry: new PartialRegistry({ chainMetadata: testChainMetadata }),
      signer,
      skipConfirmation: true,
      supportedProtocols: [ProtocolType.Ethereum],
    };
  });

  afterEach(() => {
    sinon.restore();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('rejects a strategy signer error before reading the hook config or deploying anything', async () => {
    const strategyUrl = path.join(directory, 'strategy.yaml');
    writeYamlOrJson(strategyUrl, {
      [CHAIN]: {
        submitter: {
          type: TxSubmitterType.JSON_RPC,
          privateKey: KEY_1,
          userAddress: KEY_2_ADDRESS,
        },
      },
    });
    const getChainAddresses = sinon.spy(context.registry, 'getChainAddresses');
    const update = sinon.spy(EvmHookModule.prototype, 'update');

    await expect(
      runHookApply({
        context,
        chain: CHAIN,
        address: '0x2222222222222222222222222222222222222222',
        configPath: path.join(directory, 'missing-hook-config.yaml'),
        strategyUrl,
      }),
    ).to.be.rejectedWith(
      `${TxSubmitterType.JSON_RPC} submitter on ${CHAIN} has a privateKey for ${KEY_1_ADDRESS}, but its userAddress is ${KEY_2_ADDRESS}`,
    );
    expect(getChainAddresses.called).to.equal(false);
    expect(update.called).to.equal(false);
  });
});
